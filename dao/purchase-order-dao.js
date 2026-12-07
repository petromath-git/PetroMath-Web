// dao/purchase-order-dao.js — Purchase Orders for non-fuel products (tkt #507)
//
// Suggested quantity per product ("days of cover"):
//   sale_per_day = cash + credit + 2T sales over the last N days / N
//   need         = sale_per_day x cover days
//   suggested    = need - book stock today - qty on approved POs not yet invoiced
// rounded up to a whole number, never below 0.
// Rate / GST % / supplier come from the product's last lube purchase invoice.
const db = require('../db/db-connection');
const { QueryTypes } = require('sequelize');
const nfDao = require('./nf-stock-dao');

class UserError extends Error {}

const q = (sql, replacements, transaction) =>
    db.sequelize.query(sql, { replacements, type: QueryTypes.SELECT, transaction });
const exec = (sql, replacements, transaction, type = QueryTypes.UPDATE) =>
    db.sequelize.query(sql, { replacements, type, transaction });

const num = (v) => {
    const n = parseFloat(v);
    return Number.isFinite(n) ? n : 0;
};
const r3 = (n) => Math.round(n * 1000) / 1000;
const r2 = (n) => Math.round(n * 100) / 100;

// Lube / non-fuel products sold over the counter (same set as Lube Room & Rack)
const PRODUCT_FILTER = `p.location_code = :loc AND p.is_lube_product = 1 AND COALESCE(p.is_tank_product, 0) = 0`;

const HDR_SELECT = `
    SELECT po.*, DATE_FORMAT(po.po_date, '%Y-%m-%d') AS po_date_str,
           DATE_FORMAT(po.approved_at, '%Y-%m-%d %H:%i') AS approved_at_str,
           s.supplier_name, s.gstin AS supplier_gstin, s.address AS supplier_address
      FROM t_purchase_order po
      LEFT JOIN m_supplier s ON s.supplier_id = po.supplier_id`;

module.exports = {
    UserError,

    getSuppliers: (loc) => q(
        `SELECT supplier_id, supplier_name, gstin, address
           FROM m_supplier
          WHERE location_code = :loc
            AND (effective_end_date IS NULL OR effective_end_date > CURDATE())
          ORDER BY supplier_name`, { loc }),

    getSupplier: async (loc, supplierId) => {
        const rows = await q(
            `SELECT supplier_id, supplier_name, gstin, address FROM m_supplier
              WHERE supplier_id = :id AND location_code = :loc`, { id: supplierId, loc });
        return rows[0] || null;
    },

    // ---------------------------------------------------------------
    // Suggestions
    // ---------------------------------------------------------------
    // Every lube product with stock, sale rate, last purchase and on-order qty.
    // salesFrom..salesTo is the look-back window (inclusive), days = its length.
    getProductPlanning: async (loc, today, salesFrom, salesTo, days, excludePoId = 0) => {
        const [products, stock, sales, last, onOrder] = await Promise.all([
            q(`SELECT p.product_id, p.product_name, p.unit, p.hsn_code, p.price,
                      COALESCE(p.cgst_percent, 0) + COALESCE(p.sgst_percent, 0) AS product_gst
                 FROM m_product p WHERE ${PRODUCT_FILTER} ORDER BY p.product_name`, { loc }),
            q(`SELECT p.product_id, get_closing_product_stock_balance(p.product_id, :loc, :d) AS qty
                 FROM m_product p WHERE ${PRODUCT_FILTER}`, { loc, d: today }),
            nfDao.getSalesByProduct(loc, salesFrom, salesTo),
            // Last purchase line per product (latest invoice date, then latest line)
            q(`SELECT x.product_id, x.supplier_id, x.supplier_name, x.invoice_date, x.rate, x.gst_pct FROM (
                   SELECT li.product_id, h.supplier_id, s.supplier_name,
                          DATE_FORMAT(h.invoice_date, '%Y-%m-%d') AS invoice_date,
                          CASE WHEN li.qty > 0 THEN COALESCE(li.taxable_value, li.amount) / li.qty END AS rate,
                          COALESCE(li.igst_pct, COALESCE(li.cgst_pct, 0) + COALESCE(li.sgst_pct, 0)) AS gst_pct,
                          ROW_NUMBER() OVER (PARTITION BY li.product_id
                                             ORDER BY h.invoice_date DESC, li.lubes_line_id DESC) AS rn
                     FROM t_lubes_inv_lines li
                     JOIN t_lubes_inv_hdr h ON h.lubes_hdr_id = li.lubes_hdr_id
                     JOIN m_product p ON p.product_id = li.product_id AND ${PRODUCT_FILTER}
                     LEFT JOIN m_supplier s ON s.supplier_id = h.supplier_id
                    WHERE h.location_code = :loc AND li.qty > 0
               ) x WHERE x.rn = 1`, { loc }),
            module.exports.getOnOrder(loc, excludePoId),
        ]);

        const stockBy = new Map(stock.map(s => [s.product_id, s.qty === null ? null : num(s.qty)]));
        const salesBy = new Map(sales.map(s => [s.product_id, num(s.qty)]));
        const lastBy = new Map(last.map(l => [l.product_id, l]));
        const onOrderBy = new Map(onOrder.map(o => [o.product_id, num(o.qty)]));

        return products.map(p => {
            const sold = salesBy.get(p.product_id) || 0;
            const perDay = days > 0 ? sold / days : 0;
            const l = lastBy.get(p.product_id);
            return {
                product_id: p.product_id, product_name: p.product_name, unit: p.unit, hsn_code: p.hsn_code,
                stock: stockBy.has(p.product_id) ? stockBy.get(p.product_id) : null,
                sold: r3(sold), sale_per_day: r3(perDay),
                on_order: r3(onOrderBy.get(p.product_id) || 0),
                last_supplier_id: l ? l.supplier_id : null,
                last_supplier_name: l ? l.supplier_name : null,
                last_invoice_date: l ? l.invoice_date : null,
                rate: l && l.rate !== null ? r2(num(l.rate)) : null,
                gst_pct: l ? num(l.gst_pct) : num(p.product_gst),
            };
        });
    },

    // Qty on approved POs not yet covered by linked invoices, per product.
    // An invoice linked to a PO counts against that PO's lines (capped at the PO qty).
    getOnOrder: (loc, excludePoId = 0) => q(
        `SELECT pl.product_id, SUM(GREATEST(pl.qty - COALESCE(rc.qty, 0), 0)) AS qty
           FROM t_purchase_order po
           JOIN t_purchase_order_lines pl ON pl.po_id = po.po_id
           LEFT JOIN (SELECT pi.po_id, li.product_id, SUM(li.qty) AS qty
                        FROM t_purchase_order_invoice pi
                        JOIN t_lubes_inv_lines li ON li.lubes_hdr_id = pi.lubes_hdr_id
                       GROUP BY pi.po_id, li.product_id) rc
                  ON rc.po_id = po.po_id AND rc.product_id = pl.product_id
          WHERE po.location_code = :loc AND po.status = 'APPROVED' AND po.po_id <> :ex
          GROUP BY pl.product_id`, { loc, ex: excludePoId }),

    // ---------------------------------------------------------------
    // PO list / read
    // ---------------------------------------------------------------
    getList: (loc, fromDate, toDate) => q(
        `SELECT po.po_id, po.po_no, DATE_FORMAT(po.po_date, '%Y-%m-%d') AS po_date, po.status,
                po.made_by_name, po.approved_by_name, s.supplier_name,
                (SELECT COUNT(*) FROM t_purchase_order_lines l WHERE l.po_id = po.po_id) AS line_count,
                (SELECT SUM(l.qty * COALESCE(l.rate, 0) * (1 + COALESCE(l.gst_pct, 0) / 100))
                   FROM t_purchase_order_lines l WHERE l.po_id = po.po_id) AS total,
                (SELECT COUNT(*) FROM t_purchase_order_invoice pi WHERE pi.po_id = po.po_id) AS invoice_count
           FROM t_purchase_order po
           LEFT JOIN m_supplier s ON s.supplier_id = po.supplier_id
          WHERE po.location_code = :loc AND po.po_date BETWEEN :f AND :t
          ORDER BY po.po_date DESC, po.po_no DESC`, { loc, f: fromDate, t: toDate }),

    getPo: async (loc, poId) => {
        const hdr = await q(`${HDR_SELECT} WHERE po.po_id = :id AND po.location_code = :loc`, { id: poId, loc });
        if (!hdr.length) return null;
        const [lines, invoices, received] = await Promise.all([
            q(`SELECT * FROM t_purchase_order_lines WHERE po_id = :id ORDER BY sort_order, po_line_id`, { id: poId }),
            q(`SELECT pi.lubes_hdr_id, pi.linked_by, h.invoice_number,
                      DATE_FORMAT(h.invoice_date, '%Y-%m-%d') AS invoice_date, h.invoice_amount, h.closing_status
                 FROM t_purchase_order_invoice pi
                 JOIN t_lubes_inv_hdr h ON h.lubes_hdr_id = pi.lubes_hdr_id
                WHERE pi.po_id = :id ORDER BY h.invoice_date, h.lubes_hdr_id`, { id: poId }),
            q(`SELECT li.product_id, p.product_name, p.unit, SUM(li.qty) AS qty
                 FROM t_purchase_order_invoice pi
                 JOIN t_lubes_inv_lines li ON li.lubes_hdr_id = pi.lubes_hdr_id
                 JOIN m_product p ON p.product_id = li.product_id
                WHERE pi.po_id = :id GROUP BY li.product_id, p.product_name, p.unit`, { id: poId }),
        ]);
        return { ...hdr[0], lines, invoices, received };
    },

    // Supplier's invoices from the PO date on, not yet linked to this PO
    getLinkableInvoices: (loc, supplierId, fromDate, poId) => q(
        `SELECT h.lubes_hdr_id, h.invoice_number, DATE_FORMAT(h.invoice_date, '%Y-%m-%d') AS invoice_date,
                h.invoice_amount, h.closing_status,
                (SELECT GROUP_CONCAT(po.po_no ORDER BY po.po_no)
                   FROM t_purchase_order_invoice pi JOIN t_purchase_order po ON po.po_id = pi.po_id
                  WHERE pi.lubes_hdr_id = h.lubes_hdr_id) AS other_pos
           FROM t_lubes_inv_hdr h
          WHERE h.location_code = :loc AND h.supplier_id = :sid AND DATE(h.invoice_date) >= :f
            AND NOT EXISTS (SELECT 1 FROM t_purchase_order_invoice pi
                             WHERE pi.po_id = :po AND pi.lubes_hdr_id = h.lubes_hdr_id)
          ORDER BY h.invoice_date DESC, h.lubes_hdr_id DESC
          LIMIT 50`, { loc, sid: supplierId, f: fromDate, po: poId }),

    // ---------------------------------------------------------------
    // Writes
    // ---------------------------------------------------------------
    // header: { location_code, po_date, supplier_id, cover_days, lookback_days, remarks, made_by, made_by_name }
    // lines:  [{ product_id, product_name, unit, hsn_code, qty, rate, gst_pct, sale_per_day, stock_qty, suggested_qty }]
    createPo: (header, lines) => db.sequelize.transaction(async (t) => {
        const [{ next_no }] = await q(
            `SELECT COALESCE(MAX(po_no), 0) + 1 AS next_no FROM t_purchase_order WHERE location_code = :loc FOR UPDATE`,
            { loc: header.location_code }, t);
        const [poId] = await exec(
            `INSERT INTO t_purchase_order (location_code, po_no, po_date, supplier_id, status, cover_days, lookback_days,
                                           remarks, made_by, made_by_name, created_by, updated_by)
             VALUES (:location_code, :po_no, :po_date, :supplier_id, 'DRAFT', :cover_days, :lookback_days,
                     :remarks, :made_by, :made_by_name, :made_by, :made_by)`,
            { ...header, po_no: next_no }, t, QueryTypes.INSERT);
        await insertLines(poId, lines, t);
        return { po_id: poId, po_no: next_no };
    }),

    updateDraft: (loc, poId, header, lines, user) => db.sequelize.transaction(async (t) => {
        const rows = await q(`SELECT status FROM t_purchase_order WHERE po_id = :id AND location_code = :loc FOR UPDATE`,
            { id: poId, loc }, t);
        if (!rows.length) throw new UserError('Purchase order not found.');
        if (rows[0].status !== 'DRAFT') throw new UserError('Only a draft can be changed.');
        await exec(
            `UPDATE t_purchase_order
                SET po_date = :po_date, supplier_id = :supplier_id, cover_days = :cover_days,
                    lookback_days = :lookback_days, remarks = :remarks, updated_by = :user
              WHERE po_id = :id`, { ...header, id: poId, user }, t);
        await exec(`DELETE FROM t_purchase_order_lines WHERE po_id = :id`, { id: poId }, t, QueryTypes.DELETE);
        await insertLines(poId, lines, t);
    }),

    approve: (loc, poId, user, userName) => db.sequelize.transaction(async (t) => {
        const rows = await q(`SELECT status FROM t_purchase_order WHERE po_id = :id AND location_code = :loc FOR UPDATE`,
            { id: poId, loc }, t);
        if (!rows.length) throw new UserError('Purchase order not found.');
        if (rows[0].status !== 'DRAFT') throw new UserError('This purchase order is not a draft.');
        const [{ n }] = await q(`SELECT COUNT(*) AS n FROM t_purchase_order_lines WHERE po_id = :id`, { id: poId }, t);
        if (!Number(n)) throw new UserError('Add at least one product before approving.');
        await exec(
            `UPDATE t_purchase_order SET status = 'APPROVED', approved_by = :user, approved_by_name = :name,
                    approved_at = NOW(), updated_by = :user WHERE po_id = :id`,
            { id: poId, user, name: userName }, t);
    }),

    cancel: (loc, poId, user, reason) => db.sequelize.transaction(async (t) => {
        const rows = await q(`SELECT status FROM t_purchase_order WHERE po_id = :id AND location_code = :loc FOR UPDATE`,
            { id: poId, loc }, t);
        if (!rows.length) throw new UserError('Purchase order not found.');
        if (rows[0].status !== 'APPROVED') throw new UserError('Only an approved purchase order can be cancelled.');
        await exec(
            `UPDATE t_purchase_order SET status = 'CANCELLED', cancelled_by = :user, cancelled_at = NOW(),
                    cancel_reason = :reason, updated_by = :user WHERE po_id = :id`,
            { id: poId, user, reason }, t);
    }),

    deleteDraft: (loc, poId) => db.sequelize.transaction(async (t) => {
        const rows = await q(`SELECT status FROM t_purchase_order WHERE po_id = :id AND location_code = :loc FOR UPDATE`,
            { id: poId, loc }, t);
        if (!rows.length) throw new UserError('Purchase order not found.');
        if (rows[0].status !== 'DRAFT') throw new UserError('Only a draft can be deleted. Cancel an approved one instead.');
        await exec(`DELETE FROM t_purchase_order_lines WHERE po_id = :id`, { id: poId }, t, QueryTypes.DELETE);
        await exec(`DELETE FROM t_purchase_order WHERE po_id = :id`, { id: poId }, t, QueryTypes.DELETE);
    }),

    linkInvoice: async (poId, lubesHdrId, user) => {
        await exec(
            `INSERT IGNORE INTO t_purchase_order_invoice (po_id, lubes_hdr_id, linked_by) VALUES (:po, :hdr, :user)`,
            { po: poId, hdr: lubesHdrId, user }, undefined, QueryTypes.INSERT);
    },

    unlinkInvoice: (poId, lubesHdrId) => exec(
        `DELETE FROM t_purchase_order_invoice WHERE po_id = :po AND lubes_hdr_id = :hdr`,
        { po: poId, hdr: lubesHdrId }, undefined, QueryTypes.DELETE),

    getInvoiceForLink: async (loc, lubesHdrId) => {
        const rows = await q(
            `SELECT lubes_hdr_id, supplier_id, DATE_FORMAT(invoice_date, '%Y-%m-%d') AS invoice_date
               FROM t_lubes_inv_hdr WHERE lubes_hdr_id = :id AND location_code = :loc`, { id: lubesHdrId, loc });
        return rows[0] || null;
    },
};

async function insertLines(poId, lines, t) {
    let i = 0;
    for (const l of lines) {
        await exec(
            `INSERT INTO t_purchase_order_lines (po_id, product_id, product_name, unit, hsn_code, qty, rate, gst_pct,
                                                 sale_per_day, stock_qty, suggested_qty, sort_order)
             VALUES (:po, :product_id, :product_name, :unit, :hsn_code, :qty, :rate, :gst_pct,
                     :sale_per_day, :stock_qty, :suggested_qty, :sort)`,
            { po: poId, ...l, sort: i++ }, t, QueryTypes.INSERT);
    }
}
