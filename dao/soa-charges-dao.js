// dao/soa-charges-dao.js — SOA Charges report (tkt #523).
//
// The charges an oil company debits to the dealer's account (its SOA, kept in PetroMath as an
// oil company "bank": m_bank.is_oil_company = 'Y'): license fee (LFR), e-lock, card commission,
// POS rental, interest on delayed payment ... Every SOA line carries the ledger it was tagged with
// (t_bank_transaction.ledger_name, an account head), and the narration is often only "Invoice",
// so a line is told apart by its ledger: a debit is a CHARGE unless its ledger is a purchase
// (product invoice) or TDS one.
const db = require('../db/db-connection');
const { QueryTypes } = require('sequelize');

const select = (sql, replacements) => db.sequelize.query(sql, { replacements, type: QueryTypes.SELECT });

// A SOA line's ledger, with the GL group of its account head (Purchase Accounts, Duties & Taxes ...).
const LEDGER_JOIN = `
    LEFT JOIN m_account_heads ah ON tb.external_source = 'Static' AND ah.account_head_id = tb.external_id
    LEFT JOIN gl_ledger_groups g ON g.group_id = ah.gl_group_id`;
// a product purchase (fuel / CNG / lube invoice) — matched against Tank Receipts, not a charge.
// IOCL's product invoice narration counts too, whatever ledger it was tagged to (some bunks tag it OTHERS).
const IS_PURCHASE = `(UPPER(IFNULL(tb.ledger_name, '')) LIKE '%PURCHASE%' OR IFNULL(g.group_name, '') = 'Purchase Accounts'
    OR UPPER(IFNULL(tb.remarks, '')) LIKE '%PRODUCT SUPPLY INVOICE%')`;
// TDS lines are tax, not a charge
const IS_TAX = `(UPPER(IFNULL(tb.ledger_name, '')) LIKE 'TDS%' OR IFNULL(g.group_name, '') = 'Duties & Taxes')`;
// license fee recovery, by ledger or narration
const IS_LFR = `(UPPER(CONCAT(IFNULL(tb.ledger_name, ''), ' ', IFNULL(tb.remarks, ''))) REGEXP 'LFR|LICEN[CS]E FEE')`;

const SoaChargesDao = {
    // The location's oil company accounts (usually one), with the oil company (supplier).
    getAccounts: (locationCode) => select(`
        SELECT b.bank_id, b.bank_name, b.account_number, b.supplier_id, s.supplier_name
        FROM m_bank b
        LEFT JOIN m_supplier s ON s.supplier_id = b.supplier_id
        WHERE b.location_code = :locationCode AND b.is_oil_company = 'Y' AND b.active_flag = 'Y'
        ORDER BY b.bank_id
    `, { locationCode }),

    // Charge debits on the accounts in the period: every debit that is not a purchase or TDS.
    getCharges: (bankIds, fromDate, toDate) => select(`
        SELECT tb.t_bank_id, tb.bank_id, DATE_FORMAT(tb.trans_date, '%Y-%m-%d') AS trans_date,
               tb.remarks, tb.user_remark, tb.debit_amount, tb.ledger_name, g.group_name
        FROM t_bank_transaction tb
        ${LEDGER_JOIN}
        WHERE tb.bank_id IN (:bankIds) AND tb.debit_amount > 0
          AND tb.trans_date >= :fromDate AND tb.trans_date < DATE_ADD(:toDate, INTERVAL 1 DAY)
          AND tb.ledger_name IS NOT NULL AND tb.ledger_name <> ''
          AND NOT ${IS_PURCHASE} AND NOT ${IS_TAX}
        ORDER BY tb.trans_date DESC, tb.t_bank_id DESC
    `, { bankIds, fromDate, toDate }),

    // Debits in the period with no ledger: can't be told apart, so they are left out and counted.
    countUntagged: async (bankIds, fromDate, toDate) => {
        const [r] = await select(`
            SELECT COUNT(*) AS n, IFNULL(SUM(tb.debit_amount), 0) AS amount
            FROM t_bank_transaction tb
            WHERE tb.bank_id IN (:bankIds) AND tb.debit_amount > 0
              AND tb.trans_date >= :fromDate AND tb.trans_date < DATE_ADD(:toDate, INTERVAL 1 DAY)
              AND (tb.ledger_name IS NULL OR tb.ledger_name = '')
        `, { bankIds, fromDate, toDate });
        return { count: Number(r.n), amount: Number(r.amount) };
    },

    // ── LFR check (a license fee debited per load, on the day of the fuel invoice) ──
    getLfrDebits: (bankIds, fromDate, toDate) => select(`
        SELECT tb.t_bank_id, DATE_FORMAT(tb.trans_date, '%Y-%m-%d') AS trans_date, tb.debit_amount, tb.remarks, tb.ledger_name
        FROM t_bank_transaction tb
        ${LEDGER_JOIN}
        WHERE tb.bank_id IN (:bankIds) AND tb.debit_amount > 0
          AND tb.trans_date >= :fromDate AND tb.trans_date < DATE_ADD(:toDate, INTERVAL 1 DAY)
          AND ${IS_LFR} AND NOT ${IS_PURCHASE} AND NOT ${IS_TAX}
        ORDER BY tb.trans_date, tb.t_bank_id
    `, { bankIds, fromDate, toDate }),

    // Purchase debits (product invoices) on the SOA, to find each Tank Receipt's invoice on it.
    getPurchaseDebits: (bankIds, fromDate, toDate) => select(`
        SELECT tb.t_bank_id, DATE_FORMAT(tb.trans_date, '%Y-%m-%d') AS trans_date, tb.debit_amount, tb.remarks, tb.ledger_name
        FROM t_bank_transaction tb
        ${LEDGER_JOIN}
        WHERE tb.bank_id IN (:bankIds) AND tb.debit_amount > 0
          AND tb.trans_date >= :fromDate AND tb.trans_date < DATE_ADD(:toDate, INTERVAL 1 DAY)
          AND ${IS_PURCHASE}
        ORDER BY tb.trans_date, tb.t_bank_id
    `, { bankIds, fromDate, toDate }),

    // Fuel invoices from the oil company in Tank Receipts (MS/HSD; no LFR on CNG, tkt #509). Old CNG
    // invoices have no fuel_category, so a CNG product line also leaves the invoice out.
    getTankInvoices: (locationCode, supplierIds, fromDate, toDate) => select(`
        SELECT ti.id, DATE_FORMAT(ti.invoice_date, '%Y-%m-%d') AS invoice_date, ti.invoice_number, ti.total_invoice_amount,
               (SELECT SUM(d.quantity) FROM t_tank_invoice_dtl d WHERE d.invoice_id = ti.id) AS kl,
               (SELECT GROUP_CONCAT(CONCAT(d.product_name, ' ', TRIM(TRAILING '.' FROM TRIM(TRAILING '0' FROM d.quantity)))
                                    ORDER BY d.product_name SEPARATOR ', ')
                  FROM t_tank_invoice_dtl d WHERE d.invoice_id = ti.id) AS products
        FROM t_tank_invoice ti
        WHERE ti.location_id = :locationCode AND ti.supplier_id IN (:supplierIds)
          AND IFNULL(ti.fuel_category, '') <> 'CNG'
          AND NOT EXISTS (SELECT 1 FROM t_tank_invoice_dtl d WHERE d.invoice_id = ti.id AND UPPER(d.product_name) LIKE '%CNG%')
          AND ti.invoice_date BETWEEN :fromDate AND :toDate
        ORDER BY ti.invoice_date, ti.invoice_number
    `, { locationCode, supplierIds, fromDate, toDate }),
};

module.exports = SoaChargesDao;
