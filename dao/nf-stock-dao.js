// dao/nf-stock-dao.js — non-fuel stock by store: Oil Room / Display Rack (tkt #510)
//
// Nothing stores a balance. From the bunk's start date S (config
// NONFUEL_STOCK_START_DATE) up to a date D:
//   Oil Room = book stock on S-1 (get_closing_product_stock_balance)
//              + GRN received into the Oil Room + moves in - moves out
//              + stock adjustments with store NULL / OIL_ROOM
//   Rack     = GRN received into the Rack + moves in - moves out
//              - sales (cash + credit + 2T) + adjustments with store DISPLAY_RACK
// Book stock (Stock Summary) counts invoices on the invoice date, so
//   Book - (Oil Room + Rack) = billed but not yet received (pending GRN, short, damaged).
const db = require('../db/db-connection');
const { QueryTypes } = require('sequelize');

const STORES = { OIL_ROOM: 'Oil Room', DISPLAY_RACK: 'Display Rack' };

const q = (sql, replacements, transaction) =>
    db.sequelize.query(sql, { replacements, type: QueryTypes.SELECT, transaction });

const num = (v) => {
    const n = parseFloat(v);
    return Number.isFinite(n) ? n : 0;
};
const r3 = (n) => Math.round(n * 1000) / 1000;

// Lube products sold over the counter (metered lubes are dispensed by pump)
const PRODUCT_FILTER = `p.location_code = :loc AND p.is_lube_product = 1 AND COALESCE(p.is_tank_product, 0) = 0`;

module.exports = {
    STORES,

    getProducts: (loc) => q(
        `SELECT p.product_id, p.product_name, p.unit, p.price
           FROM m_product p
          WHERE ${PRODUCT_FILTER}
          ORDER BY p.product_name`, { loc }),

    // Cashiers / managers who can receive goods or hold the Rack
    getPersons: (loc) => q(
        `SELECT Person_id AS person_id, Person_Name AS person_name, Role AS role
           FROM m_persons
          WHERE location_code = :loc
            AND Role IN ('Cashier', 'Manager', 'Admin')
            AND (effective_end_date IS NULL OR effective_end_date > CURDATE())
          ORDER BY Person_Name`, { loc }),

    // ---------------------------------------------------------------
    // Stock position
    // ---------------------------------------------------------------
    // Returns [{ product_id, product_name, unit, room, rack, not_received, book }]
    getPositions: async (loc, startDate, asOfDate, transaction) => {
        const p = { loc, s: startDate, d: asOfDate };

        const [products, open, book, grn, billed, moves, sales, adj] = await Promise.all([
            module.exports.getProducts(loc),
            q(`SELECT p.product_id, get_closing_product_stock_balance(p.product_id, :loc, DATE_SUB(:s, INTERVAL 1 DAY)) AS qty
                 FROM m_product p WHERE ${PRODUCT_FILTER}`, p, transaction),
            q(`SELECT p.product_id, get_closing_product_stock_balance(p.product_id, :loc, :d) AS qty
                 FROM m_product p WHERE ${PRODUCT_FILTER}`, p, transaction),
            q(`SELECT l.product_id, g.store_code, SUM(l.received_qty) AS qty
                 FROM t_nf_grn g JOIN t_nf_grn_lines l ON l.grn_id = g.grn_id
                WHERE g.location_code = :loc AND g.grn_date BETWEEN :s AND :d
                GROUP BY l.product_id, g.store_code`, p, transaction),
            q(`SELECT li.product_id, SUM(li.qty) AS qty
                 FROM t_lubes_inv_lines li JOIN t_lubes_inv_hdr h ON h.lubes_hdr_id = li.lubes_hdr_id
                WHERE h.location_code = :loc AND DATE(h.invoice_date) BETWEEN :s AND :d
                GROUP BY li.product_id`, p, transaction),
            q(`SELECT product_id, from_store, to_store, SUM(qty) AS qty
                 FROM t_nf_stock_move
                WHERE location_code = :loc AND move_date BETWEEN :s AND :d
                GROUP BY product_id, from_store, to_store`, p, transaction),
            module.exports.getSalesByProduct(loc, startDate, asOfDate, transaction),
            q(`SELECT product_id, COALESCE(store_code, 'OIL_ROOM') AS store_code,
                      SUM(CASE WHEN adjustment_type = 'OUT' THEN -qty ELSE qty END) AS qty
                 FROM t_lubes_stock_adjustment
                WHERE location_code = :loc AND DATE(adjustment_date) BETWEEN :s AND :d
                GROUP BY product_id, COALESCE(store_code, 'OIL_ROOM')`, p, transaction),
        ]);

        const rows = new Map(products.map(pr => [pr.product_id, {
            product_id: pr.product_id, product_name: pr.product_name, unit: pr.unit,
            room: 0, rack: 0, billed: 0, book: null,
        }]));
        const get = (id) => rows.get(id);

        for (const o of open) if (get(o.product_id)) get(o.product_id).room += num(o.qty);
        for (const b of book) if (get(b.product_id)) get(b.product_id).book = b.qty === null ? null : num(b.qty);
        for (const g of grn) {
            const r = get(g.product_id); if (!r) continue;
            if (g.store_code === 'DISPLAY_RACK') r.rack += num(g.qty); else r.room += num(g.qty);
        }
        for (const b of billed) if (get(b.product_id)) get(b.product_id).billed += num(b.qty);
        for (const m of moves) {
            const r = get(m.product_id); if (!r) continue;
            const qty = num(m.qty);
            if (m.from_store === 'OIL_ROOM') r.room -= qty;
            if (m.from_store === 'DISPLAY_RACK') r.rack -= qty;
            if (m.to_store === 'OIL_ROOM') r.room += qty;
            if (m.to_store === 'DISPLAY_RACK') r.rack += qty;
        }
        for (const s of sales) if (get(s.product_id)) get(s.product_id).rack -= num(s.qty);
        for (const a of adj) {
            const r = get(a.product_id); if (!r) continue;
            if (a.store_code === 'DISPLAY_RACK') r.rack += num(a.qty); else r.room += num(a.qty);
        }

        return [...rows.values()].map(r => {
            const room = r3(r.room), rack = r3(r.rack);
            return {
                ...r, room, rack,
                // billed but not received: what the Stock Summary counts that isn't on the shelf
                not_received: r.book === null ? null : r3(r.book - room - rack),
                book: r.book === null ? null : r3(r.book),
            };
        });
    },

    // Cash + credit + 2T sales per product between two dates (all shifts, as the Stock Summary does)
    getSalesByProduct: (loc, fromDate, toDate, transaction) => q(
        `SELECT x.product_id, SUM(x.qty) AS qty FROM (
            SELECT cs.product_id, cs.qty
              FROM t_cashsales cs JOIN t_closing c ON c.closing_id = cs.closing_id
             WHERE c.location_code = :loc AND DATE(c.closing_date) BETWEEN :s AND :d
            UNION ALL
            SELECT cr.product_id, cr.qty
              FROM t_credits cr JOIN t_closing c ON c.closing_id = cr.closing_id
             WHERE c.location_code = :loc AND DATE(c.closing_date) BETWEEN :s AND :d
            UNION ALL
            SELECT o.product_id, (o.given_qty - o.returned_qty)
              FROM t_2toil o JOIN t_closing c ON c.closing_id = o.closing_id
             WHERE c.location_code = :loc AND DATE(c.closing_date) BETWEEN :s AND :d
         ) x
         JOIN m_product p ON p.product_id = x.product_id AND ${PRODUCT_FILTER}
         GROUP BY x.product_id`, { loc, s: fromDate, d: toDate }, transaction),

    // ---------------------------------------------------------------
    // GRN
    // ---------------------------------------------------------------
    // Invoices dated on/after the start date with billed vs accounted (received+short+damaged)
    getInvoicesForGrn: (loc, startDate) => q(
        `SELECT h.lubes_hdr_id, h.invoice_number, DATE_FORMAT(h.invoice_date, '%Y-%m-%d') AS invoice_date,
                h.closing_status, h.invoice_amount, s.supplier_name,
                COALESCE(b.billed, 0) AS billed,
                COALESCE(g.received, 0) AS received,
                COALESCE(g.short_qty, 0) AS short_qty,
                COALESCE(g.damaged, 0) AS damaged,
                COALESCE(g.grn_count, 0) AS grn_count,
                COALESCE(b.open_products, 0) AS open_products
           FROM t_lubes_inv_hdr h
           LEFT JOIN m_supplier s ON s.supplier_id = h.supplier_id
           LEFT JOIN (
                SELECT bl.lubes_hdr_id, SUM(bl.qty) AS billed,
                       SUM(CASE WHEN bl.qty > COALESCE(ga.done, 0) + 0.0005 THEN 1 ELSE 0 END) AS open_products
                  FROM (SELECT lubes_hdr_id, product_id, SUM(qty) AS qty
                          FROM t_lubes_inv_lines GROUP BY lubes_hdr_id, product_id) bl
                  LEFT JOIN (SELECT g.lubes_hdr_id, l.product_id,
                                    SUM(l.received_qty + l.short_qty + l.damaged_qty) AS done
                               FROM t_nf_grn g JOIN t_nf_grn_lines l ON l.grn_id = g.grn_id
                              GROUP BY g.lubes_hdr_id, l.product_id) ga
                         ON ga.lubes_hdr_id = bl.lubes_hdr_id AND ga.product_id = bl.product_id
                 GROUP BY bl.lubes_hdr_id
           ) b ON b.lubes_hdr_id = h.lubes_hdr_id
           LEFT JOIN (
                SELECT g.lubes_hdr_id, COUNT(DISTINCT g.grn_id) AS grn_count,
                       SUM(l.received_qty) AS received, SUM(l.short_qty) AS short_qty, SUM(l.damaged_qty) AS damaged
                  FROM t_nf_grn g JOIN t_nf_grn_lines l ON l.grn_id = g.grn_id
                 GROUP BY g.lubes_hdr_id
           ) g ON g.lubes_hdr_id = h.lubes_hdr_id
          WHERE h.location_code = :loc AND DATE(h.invoice_date) >= :s
          ORDER BY h.invoice_date DESC, h.lubes_hdr_id DESC`, { loc, s: startDate }),

    getInvoiceHeader: async (loc, lubesHdrId) => {
        const rows = await q(
            `SELECT h.lubes_hdr_id, h.invoice_number, DATE_FORMAT(h.invoice_date, '%Y-%m-%d') AS invoice_date,
                    h.closing_status, h.invoice_amount, h.supplier_id, s.supplier_name
               FROM t_lubes_inv_hdr h LEFT JOIN m_supplier s ON s.supplier_id = h.supplier_id
              WHERE h.lubes_hdr_id = :id AND h.location_code = :loc`, { id: lubesHdrId, loc });
        return rows[0] || null;
    },

    // Per product on one invoice: billed and what earlier GRNs already accounted for
    getInvoiceProductBalance: (lubesHdrId, transaction, excludeGrnId = 0) => q(
        `SELECT bl.product_id, p.product_name, p.unit, bl.billed,
                COALESCE(ga.received, 0) AS received, COALESCE(ga.short_qty, 0) AS short_qty,
                COALESCE(ga.damaged, 0) AS damaged
           FROM (SELECT product_id, SUM(qty) AS billed FROM t_lubes_inv_lines
                  WHERE lubes_hdr_id = :id GROUP BY product_id) bl
           JOIN m_product p ON p.product_id = bl.product_id
           LEFT JOIN (SELECT l.product_id, SUM(l.received_qty) AS received, SUM(l.short_qty) AS short_qty,
                             SUM(l.damaged_qty) AS damaged
                        FROM t_nf_grn g JOIN t_nf_grn_lines l ON l.grn_id = g.grn_id
                       WHERE g.lubes_hdr_id = :id AND g.grn_id <> :ex
                       GROUP BY l.product_id) ga ON ga.product_id = bl.product_id
          ORDER BY p.product_name`, { id: lubesHdrId, ex: excludeGrnId }, transaction),

    countGrnsForInvoice: async (lubesHdrId) => {
        const rows = await q(`SELECT COUNT(*) AS n FROM t_nf_grn WHERE lubes_hdr_id = :id`, { id: lubesHdrId });
        return Number(rows[0].n);
    },

    // header: { location_code, lubes_hdr_id, grn_date, received_by_id, received_by_name, store_code, remarks, created_by }
    // lines:  [{ product_id, received_qty, short_qty, damaged_qty, reason }]
    createGrn: (header, lines) => db.sequelize.transaction(async (t) => {
        // Lock the invoice row so two GRNs for the same invoice can't both pass the balance check
        await q(`SELECT lubes_hdr_id FROM t_lubes_inv_hdr WHERE lubes_hdr_id = :id FOR UPDATE`,
            { id: header.lubes_hdr_id }, t);
        const balance = await module.exports.getInvoiceProductBalance(header.lubes_hdr_id, t);
        const byProduct = new Map(balance.map(b => [b.product_id, b]));
        for (const l of lines) {
            const b = byProduct.get(l.product_id);
            if (!b) throw new UserError('A product on this GRN is not on the invoice.');
            const left = num(b.billed) - num(b.received) - num(b.short_qty) - num(b.damaged);
            const entered = l.received_qty + l.short_qty + l.damaged_qty;
            if (entered > left + 0.0005) {
                throw new UserError(`${b.product_name}: only ${r3(left)} is left to receive on this invoice, but ${r3(entered)} was entered.`);
            }
        }
        const [{ next_no }] = await q(
            `SELECT COALESCE(MAX(grn_no), 0) + 1 AS next_no FROM t_nf_grn WHERE location_code = :loc FOR UPDATE`,
            { loc: header.location_code }, t);
        const [grnId] = await db.sequelize.query(
            `INSERT INTO t_nf_grn (location_code, grn_no, lubes_hdr_id, grn_date, received_by_id, received_by_name,
                                   store_code, remarks, created_by, updated_by)
             VALUES (:location_code, :grn_no, :lubes_hdr_id, :grn_date, :received_by_id, :received_by_name,
                     :store_code, :remarks, :created_by, :created_by)`,
            { replacements: { ...header, grn_no: next_no }, type: QueryTypes.INSERT, transaction: t });
        for (const l of lines) {
            await db.sequelize.query(
                `INSERT INTO t_nf_grn_lines (grn_id, product_id, received_qty, short_qty, damaged_qty, reason)
                 VALUES (:grnId, :product_id, :received_qty, :short_qty, :damaged_qty, :reason)`,
                { replacements: { grnId, ...l, reason: l.reason || null }, type: QueryTypes.INSERT, transaction: t });
        }
        return { grn_id: grnId, grn_no: next_no };
    }),

    getGrn: async (loc, grnId) => {
        const hdr = await q(
            `SELECT g.*, DATE_FORMAT(g.grn_date, '%Y-%m-%d') AS grn_date_str,
                    h.invoice_number, DATE_FORMAT(h.invoice_date, '%Y-%m-%d') AS invoice_date, s.supplier_name
               FROM t_nf_grn g
               JOIN t_lubes_inv_hdr h ON h.lubes_hdr_id = g.lubes_hdr_id
               LEFT JOIN m_supplier s ON s.supplier_id = h.supplier_id
              WHERE g.grn_id = :id AND g.location_code = :loc`, { id: grnId, loc });
        if (!hdr.length) return null;
        const lines = await q(
            `SELECT l.*, p.product_name, p.unit,
                    (SELECT SUM(li.qty) FROM t_lubes_inv_lines li
                      WHERE li.lubes_hdr_id = :inv AND li.product_id = l.product_id) AS billed
               FROM t_nf_grn_lines l JOIN m_product p ON p.product_id = l.product_id
              WHERE l.grn_id = :id ORDER BY p.product_name`, { id: grnId, inv: hdr[0].lubes_hdr_id });
        return { ...hdr[0], lines };
    },

    getGrnList: (loc, startDate) => q(
        `SELECT g.grn_id, g.grn_no, DATE_FORMAT(g.grn_date, '%Y-%m-%d') AS grn_date, g.received_by_name,
                g.store_code, g.lubes_hdr_id, h.invoice_number, s.supplier_name, g.created_by,
                SUM(l.received_qty) AS received, SUM(l.short_qty) AS short_qty, SUM(l.damaged_qty) AS damaged
           FROM t_nf_grn g
           JOIN t_lubes_inv_hdr h ON h.lubes_hdr_id = g.lubes_hdr_id
           LEFT JOIN m_supplier s ON s.supplier_id = h.supplier_id
           LEFT JOIN t_nf_grn_lines l ON l.grn_id = g.grn_id
          WHERE g.location_code = :loc AND g.grn_date >= :s
          GROUP BY g.grn_id
          ORDER BY g.grn_date DESC, g.grn_no DESC`, { loc, s: startDate }),

    deleteGrn: (loc, grnId) => db.sequelize.transaction(async (t) => {
        const found = await q(`SELECT grn_id FROM t_nf_grn WHERE grn_id = :id AND location_code = :loc FOR UPDATE`,
            { id: grnId, loc }, t);
        if (!found.length) return false;
        await db.sequelize.query(`DELETE FROM t_nf_grn_lines WHERE grn_id = :id`, { replacements: { id: grnId }, transaction: t });
        await db.sequelize.query(`DELETE FROM t_nf_grn WHERE grn_id = :id`, { replacements: { id: grnId }, transaction: t });
        return true;
    }),

    // ---------------------------------------------------------------
    // Moves
    // ---------------------------------------------------------------
    getMoves: (loc, fromDate, toDate) => q(
        `SELECT m.move_id, DATE_FORMAT(m.move_date, '%Y-%m-%d') AS move_date, m.product_id, p.product_name, p.unit,
                m.qty, m.from_store, m.to_store, m.moved_by_name, m.remarks, m.created_by,
                DATE_FORMAT(m.creation_date, '%Y-%m-%d') AS created_on
           FROM t_nf_stock_move m JOIN m_product p ON p.product_id = m.product_id
          WHERE m.location_code = :loc AND m.move_date BETWEEN :f AND :t
          ORDER BY m.move_date DESC, m.move_id DESC`, { loc, f: fromDate, t: toDate }),

    getMove: async (loc, moveId) => {
        const rows = await q(`SELECT *, DATE_FORMAT(creation_date, '%Y-%m-%d') AS created_on
                                FROM t_nf_stock_move WHERE move_id = :id AND location_code = :loc`, { id: moveId, loc });
        return rows[0] || null;
    },

    // rows: [{ product_id, qty }] — header: { location_code, move_date, from_store, to_store, moved_by_id, moved_by_name, remarks, created_by }
    createMoves: (header, rows) => db.sequelize.transaction(async (t) => {
        for (const r of rows) {
            await db.sequelize.query(
                `INSERT INTO t_nf_stock_move (location_code, move_date, product_id, qty, from_store, to_store,
                                              moved_by_id, moved_by_name, remarks, created_by)
                 VALUES (:location_code, :move_date, :product_id, :qty, :from_store, :to_store,
                         :moved_by_id, :moved_by_name, :remarks, :created_by)`,
                { replacements: { ...header, ...r }, type: QueryTypes.INSERT, transaction: t });
        }
        return rows.length;
    }),

    deleteMove: async (loc, moveId) => {
        if (!(await module.exports.getMove(loc, moveId))) return false;
        await db.sequelize.query(`DELETE FROM t_nf_stock_move WHERE move_id = :id AND location_code = :loc`,
            { replacements: { id: moveId, loc } });
        return true;
    },

    // ---------------------------------------------------------------
    // Rack handover
    // ---------------------------------------------------------------
    getLastConfirmedHandover: async (loc, transaction) => {
        const rows = await q(
            // confirmed_at as text: a JS Date would be re-zoned by Sequelize when passed back in
            `SELECT *, DATE_FORMAT(confirmed_at, '%Y-%m-%d %H:%i:%s') AS confirmed_at_str,
                    DATE_FORMAT(handover_date, '%Y-%m-%d') AS handover_date_str FROM t_nf_rack_handover
              WHERE location_code = :loc AND status = 'CONFIRMED'
              ORDER BY confirmed_at DESC, handover_id DESC LIMIT 1`, { loc }, transaction);
        return rows[0] || null;
    },

    getHandoverList: (loc) => q(
        `SELECT h.handover_id, h.handover_no, DATE_FORMAT(h.handover_date, '%Y-%m-%d') AS handover_date,
                h.from_person_name, h.to_person_name, h.status, h.closing_id,
                DATE_FORMAT(h.confirmed_at, '%Y-%m-%d %H:%i') AS confirmed_at,
                SUM(CASE WHEN l.counted_qty IS NOT NULL AND ABS(l.counted_qty - l.expected_qty) > 0.0005 THEN 1 ELSE 0 END) AS diff_count,
                SUM(CASE WHEN l.counted_qty IS NOT NULL THEN l.counted_qty - l.expected_qty ELSE 0 END) AS diff_qty
           FROM t_nf_rack_handover h LEFT JOIN t_nf_rack_handover_lines l ON l.handover_id = h.handover_id
          WHERE h.location_code = :loc
          GROUP BY h.handover_id
          ORDER BY h.handover_id DESC LIMIT 200`, { loc }),

    getHandover: async (loc, handoverId, transaction) => {
        const hdr = await q(
            `SELECT h.*, DATE_FORMAT(h.handover_date, '%Y-%m-%d') AS handover_date_str,
                    DATE_FORMAT(h.confirmed_at, '%Y-%m-%d %H:%i') AS confirmed_at_str,
                    DATE_FORMAT(c.closing_date, '%Y-%m-%d') AS closing_date_str
               FROM t_nf_rack_handover h LEFT JOIN t_closing c ON c.closing_id = h.closing_id
              WHERE h.handover_id = :id AND h.location_code = :loc`, { id: handoverId, loc }, transaction);
        if (!hdr.length) return null;
        const lines = await q(
            `SELECT l.*, p.product_name, p.unit FROM t_nf_rack_handover_lines l
               JOIN m_product p ON p.product_id = l.product_id
              WHERE l.handover_id = :id ORDER BY p.product_name`, { id: handoverId }, transaction);
        return { ...hdr[0], lines };
    },

    // Rack movement since the last confirmed handover, per product
    // -> [{ product_id, product_name, unit, opening_qty, moved_in_qty, moved_out_qty, sold_qty, expected_qty }]
    buildHandoverSnapshot: async (loc, startDate, today, transaction) => {
        const last = await module.exports.getLastConfirmedHandover(loc, transaction);
        const positions = await module.exports.getPositions(loc, startDate, today, transaction);

        const opening = new Map();
        if (last) {
            const lines = await q(
                `SELECT product_id, COALESCE(counted_qty, expected_qty) AS qty
                   FROM t_nf_rack_handover_lines WHERE handover_id = :id`, { id: last.handover_id }, transaction);
            for (const l of lines) opening.set(l.product_id, num(l.qty));
        }
        // Moves keyed on when they were entered (several handovers can fall on one day)
        // (a GRN received straight onto the Rack counts as "in")
        const moves = await q(
            `SELECT product_id, SUM(moved_in) AS moved_in, SUM(moved_out) AS moved_out FROM (
                SELECT product_id,
                       CASE WHEN to_store = 'DISPLAY_RACK' THEN qty ELSE 0 END AS moved_in,
                       CASE WHEN from_store = 'DISPLAY_RACK' THEN qty ELSE 0 END AS moved_out
                  FROM t_nf_stock_move
                 WHERE location_code = :loc AND move_date >= :s
                   AND (:since IS NULL OR creation_date > :since)
                UNION ALL
                SELECT l.product_id, l.received_qty, 0
                  FROM t_nf_grn g JOIN t_nf_grn_lines l ON l.grn_id = g.grn_id
                 WHERE g.location_code = :loc AND g.store_code = 'DISPLAY_RACK' AND g.grn_date >= :s
                   AND (:since IS NULL OR g.creation_date > :since)
             ) x GROUP BY product_id`, { loc, s: startDate, since: last ? last.confirmed_at_str : null }, transaction);
        const mv = new Map(moves.map(m => [m.product_id, m]));

        return positions
            .map(p => {
                const o = opening.get(p.product_id) || 0;
                const mi = num(mv.get(p.product_id)?.moved_in);
                const mo = num(mv.get(p.product_id)?.moved_out);
                const expected = p.rack;
                return {
                    product_id: p.product_id, product_name: p.product_name, unit: p.unit,
                    opening_qty: r3(o), moved_in_qty: r3(mi), moved_out_qty: r3(mo),
                    // whatever else left the Rack: sales, plus any manual adjustment
                    sold_qty: r3(o + mi - mo - expected),
                    expected_qty: r3(expected),
                };
            })
            // keep products that have or had anything on the Rack
            .filter(l => l.opening_qty || l.moved_in_qty || l.moved_out_qty || l.sold_qty || l.expected_qty);
    },

    createHandover: (header, startDate, today) => db.sequelize.transaction(async (t) => {
        const drafts = await q(`SELECT handover_id FROM t_nf_rack_handover
                                 WHERE location_code = :loc AND status = 'DRAFT' FOR UPDATE`,
            { loc: header.location_code }, t);
        if (drafts.length) throw new UserError(`Handover draft #${drafts[0].handover_id} is still open. Confirm or delete it first.`);
        const [{ next_no }] = await q(
            `SELECT COALESCE(MAX(handover_no), 0) + 1 AS next_no FROM t_nf_rack_handover WHERE location_code = :loc FOR UPDATE`,
            { loc: header.location_code }, t);
        const [id] = await db.sequelize.query(
            `INSERT INTO t_nf_rack_handover (location_code, handover_no, handover_date, closing_id, from_person_id, from_person_name,
                                             to_person_id, to_person_name, status, remarks, created_by, updated_by)
             VALUES (:location_code, :no, :handover_date, :closing_id, :from_person_id, :from_person_name,
                     :to_person_id, :to_person_name, 'DRAFT', :remarks, :created_by, :created_by)`,
            { replacements: { ...header, no: next_no }, type: QueryTypes.INSERT, transaction: t });
        const lines = await module.exports.buildHandoverSnapshot(header.location_code, startDate, today, t);
        await module.exports._insertHandoverLines(id, lines, new Map(), t);
        return { handover_id: id, handover_no: next_no };
    }),

    _insertHandoverLines: async (handoverId, lines, counts, t) => {
        for (const l of lines) {
            const c = counts.has(l.product_id) ? counts.get(l.product_id) : null;
            await db.sequelize.query(
                `INSERT INTO t_nf_rack_handover_lines (handover_id, product_id, opening_qty, moved_in_qty, moved_out_qty,
                                                       sold_qty, expected_qty, counted_qty)
                 VALUES (:handoverId, :product_id, :opening_qty, :moved_in_qty, :moved_out_qty, :sold_qty, :expected_qty, :c)`,
                { replacements: { handoverId, ...l, c }, type: QueryTypes.INSERT, transaction: t });
        }
    },

    // counts: Map(product_id -> number|null). Re-takes the snapshot so sales
    // entered after the draft was opened are counted.
    saveHandoverCounts: (loc, handoverId, counts, startDate, today, userName) => db.sequelize.transaction(async (t) => {
        const h = await q(`SELECT status FROM t_nf_rack_handover WHERE handover_id = :id AND location_code = :loc FOR UPDATE`,
            { id: handoverId, loc }, t);
        if (!h.length) throw new UserError('Handover not found.');
        if (h[0].status !== 'DRAFT') throw new UserError('This handover is already confirmed.');
        const lines = await module.exports.buildHandoverSnapshot(loc, startDate, today, t);
        // keep counted products even if their Rack line would now be all zeros
        const have = new Set(lines.map(l => l.product_id));
        for (const [pid, c] of counts) {
            if (!have.has(pid) && c !== null) {
                const pr = (await module.exports.getProducts(loc)).find(p => p.product_id === pid);
                if (pr) lines.push({ product_id: pid, product_name: pr.product_name, unit: pr.unit,
                    opening_qty: 0, moved_in_qty: 0, moved_out_qty: 0, sold_qty: 0, expected_qty: 0 });
            }
        }
        await db.sequelize.query(`DELETE FROM t_nf_rack_handover_lines WHERE handover_id = :id`,
            { replacements: { id: handoverId }, transaction: t });
        await module.exports._insertHandoverLines(handoverId, lines, counts, t);
        await db.sequelize.query(`UPDATE t_nf_rack_handover SET updated_by = :u WHERE handover_id = :id`,
            { replacements: { id: handoverId, u: userName }, transaction: t });
    }),

    // Lock the handover and post count differences as Rack stock adjustments.
    // Products without an opening stock are skipped (an adjustment would become their start date).
    confirmHandover: (loc, handoverId, adjDate, userName) => db.sequelize.transaction(async (t) => {
        const h = await module.exports.getHandover(loc, handoverId, t);
        if (!h) throw new UserError('Handover not found.');
        if (h.status !== 'DRAFT') throw new UserError('This handover is already confirmed.');
        const withOpening = new Set((await q(
            `SELECT DISTINCT product_id FROM t_lubes_stock_adjustment
              WHERE location_code = :loc AND adjustment_type = 'OPENING' AND DATE(adjustment_date) <= :d`,
            { loc, d: adjDate }, t)).map(r => r.product_id));
        const posted = [], skipped = [];
        for (const l of h.lines) {
            if (l.counted_qty === null) continue;
            const diff = r3(num(l.counted_qty) - num(l.expected_qty));
            if (Math.abs(diff) < 0.0005) continue;
            if (!withOpening.has(l.product_id)) { skipped.push(l.product_name); continue; }
            await db.sequelize.query(
                `INSERT INTO t_lubes_stock_adjustment (adjustment_date, product_id, adjustment_type, qty, remarks,
                                                       store_code, location_code, created_by)
                 VALUES (:d, :pid, :type, :qty, :remarks, 'DISPLAY_RACK', :loc, :u)`,
                { replacements: {
                    d: adjDate, pid: l.product_id, type: diff > 0 ? 'IN' : 'OUT', qty: Math.abs(diff),
                    remarks: `Rack handover #${h.handover_no}: count ${diff > 0 ? 'excess' : 'short'} (${h.from_person_name || '-'} to ${h.to_person_name || '-'})`.slice(0, 500),
                    loc, u: userName,
                }, transaction: t });
            posted.push({ product_name: l.product_name, diff });
        }
        await db.sequelize.query(
            `UPDATE t_nf_rack_handover SET status = 'CONFIRMED', confirmed_by = :u, confirmed_at = NOW(), updated_by = :u
              WHERE handover_id = :id`, { replacements: { id: handoverId, u: userName }, transaction: t });
        return { posted, skipped };
    }),

    deleteHandoverDraft: (loc, handoverId) => db.sequelize.transaction(async (t) => {
        const h = await q(`SELECT status FROM t_nf_rack_handover WHERE handover_id = :id AND location_code = :loc FOR UPDATE`,
            { id: handoverId, loc }, t);
        if (!h.length) throw new UserError('Handover not found.');
        if (h[0].status !== 'DRAFT') throw new UserError('A confirmed handover cannot be deleted.');
        await db.sequelize.query(`DELETE FROM t_nf_rack_handover_lines WHERE handover_id = :id`, { replacements: { id: handoverId }, transaction: t });
        await db.sequelize.query(`DELETE FROM t_nf_rack_handover WHERE handover_id = :id`, { replacements: { id: handoverId }, transaction: t });
    }),

    // Recent shifts of a cashier (to tie a handover to the outgoing shift)
    getRecentShifts: (loc, personId) => q(
        `SELECT c.closing_id, DATE_FORMAT(c.closing_date, '%Y-%m-%d') AS closing_date, c.closing_status
           FROM t_closing c
          WHERE c.location_code = :loc AND c.cashier_id = :pid
          ORDER BY c.closing_date DESC, c.closing_id DESC LIMIT 10`, { loc, pid: personId }),

    // Shifts of the Rack holder closed since the last handover (the handover reminder)
    getHolderShiftsSince: (loc, personId, sinceDate, lastClosingId) => q(
        `SELECT c.closing_id, DATE_FORMAT(c.closing_date, '%Y-%m-%d') AS closing_date
           FROM t_closing c
          WHERE c.location_code = :loc AND c.cashier_id = :pid AND c.closing_status = 'CLOSED'
            AND DATE(c.closing_date) >= :since AND c.closing_id > :lastId
          ORDER BY c.closing_id DESC LIMIT 5`,
        { loc, pid: personId, since: sinceDate, lastId: lastClosingId || 0 }),
};

// Error whose message is safe to show to the user
class UserError extends Error {}
module.exports.UserError = UserError;
