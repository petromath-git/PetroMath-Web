const db = require("../db/db-connection");
const CashFlowClosing = db.cashflow_closing;
const CashFlowTxn = db.txn_cashflow;
const ClosingTxn = db.txn_closing;
const CashFlowDenoms = db.cashflow_denoms;
const config = require("../config/app-config");
const { Sequelize, Op } = require("sequelize");

// tkt #525: generate_cashflow and the Day Close CLOSE must never overlap.
// SAVE posts receipts / employee entries, each followed by a regenerate that
// takes several seconds; a CLOSE landing in that window let after_cashflow_close
// stamp cashflow_date on the claimed receipts / ledger rows, and the regenerate
// then deleted their lines and skipped the now-stamped rows - money in the
// customer / employee ledger but missing from Day Close (MME 05-Dec, KAF
// 04-Dec 2026). Every regenerate, Day Close entry save/delete, close and reopen
// runs through a per-Day Close queue. Prod runs one Node process (pm2 fork).
const cashflowLocks = new Map();
function withCashflowLock(cashflowId, fn) {
    const key = String(cashflowId);
    const prev = cashflowLocks.get(key) || Promise.resolve();
    const run = prev.then(fn);
    const tail = run.catch(() => {});
    cashflowLocks.set(key, tail);
    tail.then(() => { if (cashflowLocks.get(key) === tail) cashflowLocks.delete(key); });
    return run;
}

async function getClosingStatus(cashflowId) {
    const rows = await db.sequelize.query(
        'SELECT closing_status FROM t_cashflow_closing WHERE cashflow_id = :cashflowId',
        { replacements: { cashflowId }, type: Sequelize.QueryTypes.SELECT });
    return rows[0] ? rows[0].closing_status : null;
}

// Entries can only be added to / removed from a DRAFT Day Close.
async function assertDraft(cashflowId) {
    if (await getClosingStatus(cashflowId) !== 'DRAFT') {
        const err = new Error('This Day Close is already closed. Reopen it to change its entries.');
        err.code = 'DAY_CLOSE_NOT_DRAFT';
        throw err;
    }
}

// Regenerates only a DRAFT Day Close: on a CLOSED one generate_cashflow would
// drop the lines of rows the close already stamped. Call inside the lock.
async function generateIfDraft(cashflowId) {
    if (await getClosingStatus(cashflowId) !== 'DRAFT') return;
    await db.sequelize.query('CALL generate_cashflow(:cashflowId)', { replacements: { cashflowId } });
}

// tkt #554: the same entry posted again within this window is a repeated SAVE
// (double tap, or a retry after the reply was lost), not a second payment.
const REPEAT_SAVE_SECONDS = 120;

// Rows of this SAVE that an earlier SAVE has just stored. Checked before any row
// is inserted, so two identical lines within one SAVE are both kept. Call inside
// the lock, which makes a repeat wait for the first SAVE to commit.
async function findRepeatedRows(rows, sql, toReplacements, transaction) {
    const repeated = new Set();
    for (const row of rows) {
        const found = await db.sequelize.query(sql, {
            replacements: { ...toReplacements(row), seconds: REPEAT_SAVE_SECONDS },
            type: Sequelize.QueryTypes.SELECT,
            transaction
        });
        if (found.length > 0) repeated.add(row);
    }
    return repeated;
}

module.exports = {
    findCashflow: (locationCode, cashflowId) => {
        return CashFlowClosing.findOne({
            where: {
                cashflow_id: cashflowId,
                location_code: locationCode
            }
        });
    },
    // Location-less lookup, for callers (e.g. PowerUser) who need to discover
    // a cashflow's actual location before checking whether they can access it.
    findCashflowById: (cashflowId) => {
        return CashFlowClosing.findOne({
            where: { cashflow_id: cashflowId }
        });
    },
    findCashflowClosings: (locationCode, fromDate, toDate) => {
        return CashFlowClosing.findAll({
            where: { [Op.and]: [
                    { location_code: locationCode },
                    {
                        closing_date: Sequelize.where(
                            Sequelize.fn("date_format", Sequelize.col("cashflow_date"), '%Y-%m-%d'), ">=",  fromDate)
                    },
                    {
                        closing_date: Sequelize.where(
                            Sequelize.fn("date_format", Sequelize.col("cashflow_date"), '%Y-%m-%d'), "<=",  toDate)
                    }
                ] },
            order: [Sequelize.literal('cashflow_date')]
        });
    },

    // Inflow/outflow per CLOSED day close, using the same entry_type rule as the
    // Cashflow report (reports-cashflow) so the numbers always agree with it.
    findClosedCashflowTotals: (locationCode, fromDate, toDate) => {
        return db.sequelize.query(
            `SELECT tcc.cashflow_id,
                    COALESCE(SUM(CASE WHEN tct.entry_type = 'CREDIT' THEN tct.amount END), 0) AS inflow,
                    COALESCE(SUM(CASE WHEN tct.entry_type = 'DEBIT'  THEN tct.amount END), 0) AS outflow
             FROM t_cashflow_closing tcc
             LEFT JOIN t_cashflow_transaction tct ON tct.cashflow_id = tcc.cashflow_id
             WHERE tcc.location_code = :locationCode
               AND tcc.closing_status = 'CLOSED'
               AND DATE(tcc.cashflow_date) BETWEEN :fromDate AND :toDate
             GROUP BY tcc.cashflow_id`,
            {
                replacements: { locationCode, fromDate, toDate },
                type: Sequelize.QueryTypes.SELECT
            }
        );
    },

    // Most recent day close (any status) — drives the "next day close" card.
    findLatestCashflowClosing: (locationCode) => {
        return db.sequelize.query(
            `SELECT cashflow_id,
                    DATE_FORMAT(cashflow_date, '%Y-%m-%d') AS cashflow_date,
                    closing_status
             FROM t_cashflow_closing
             WHERE location_code = :locationCode
             ORDER BY cashflow_date DESC, cashflow_id DESC
             LIMIT 1`,
            {
                replacements: { locationCode },
                type: Sequelize.QueryTypes.SELECT
            }
        );
    },

    findLatestCashflowDate: (locationCode) => {
        return db.sequelize.query(
            `SELECT DATE_FORMAT(MAX(cashflow_date), '%Y-%m-%d') as latest_date 
            FROM t_cashflow_closing 
            WHERE location_code = :locationCode`,
            {
                replacements: { locationCode },
                type: Sequelize.QueryTypes.SELECT
            }
        );
    },
    // check if cash flow for a specific date is available
    findCashflowClosingsWithSpecificDate: (locationCode, cashflowDate) => {
        return CashFlowClosing.findAll({
                where: { [Op.and]: [
                    { location_code: locationCode },
                    {
                        cashflow_date: Sequelize.where(
                                Sequelize.fn("date_format", Sequelize.col("cashflow_date"), '%Y-%m-%d'), "=",  cashflowDate)
                    }
                    ] }
        });
    },
    // TODO: fix below API, query is getting data, but not sequelize!
    findCashflowClosings_old: (locationCode, fromDate, toDate) => {
        return CashFlowClosing.findAll({
            where: { [Op.and]: [
                    { location_code: locationCode },
                    {
                        cashflow_date: Sequelize.where(
                            Sequelize.fn("date_format", Sequelize.col("cashflow_date"), '%Y-%m-%d'), ">=",  fromDate)
                    },
                    {
                        cashflow_date: Sequelize.where(
                            Sequelize.fn("date_format", Sequelize.col("cashflow_date"), '%Y-%m-%d'), "<=",  toDate)
                    }
                ] },
            order: [ ['cashflow_date', 'DESC']],
            include: [
                {
                    model: ClosingTxn,
                    where: {
                        location_code: locationCode,
                    },
                    required: false
                }],
        });
    },
    addNew: (cashflowClosing) => {
        return CashFlowClosing.create(cashflowClosing)
    },
    // Dropdown options + existing entries for one flow direction (Credit/InFlow
    // or Debit/OutFlow) of a cashflow. Options come from Account Heads that
    // have a cashflow-scoped Ledger Rule (applies_to_cashflow='Y') for this
    // direction; existing entries come straight off t_cashflow_transaction.entry_type
    // (set at insert time — see trg_cashflow_txn_account_head_insert).
    // Day Close types (Account Heads with a cashflow Ledger Rule) for one
    // direction - 'CREDIT' (InFlow) or 'DEBIT' (OutFlow).
    getCashflowTypeOptions: (location, entryType) => {
        return db.sequelize.query(`
            SELECT DISTINCT ah.account_head_id AS id, ah.account_head_name AS name,
                   ah.requires_digital_vendor_link AS requiresDigitalVendor,
                   ah.requires_credit_customer_link AS requiresCustomer,
                   ah.employee_ledger_txn_type AS employeeTxnType,
                   mlr.max_amount AS maxAmount
            FROM m_account_heads ah
            INNER JOIN m_ledger_rules mlr
                ON  mlr.location_code = ah.location_code
                AND mlr.external_id   = ah.account_head_id
                AND mlr.source_type   = 'Static'
                AND mlr.applies_to_cashflow = 'Y'
                AND mlr.allowed_entry_type IN (:entryType, 'BOTH')
            WHERE ah.location_code = :location AND ah.active_flag = 'Y'
            ORDER BY COALESCE(mlr.display_sequence, 999999), ah.account_head_name
        `, { replacements: { location, entryType }, type: Sequelize.QueryTypes.SELECT });
    },
    // account_head_id -> Max Amount per line, from the head's cashflow Ledger
    // Rule (Account Heads > Ledger Rules). Heads without a limit are left out.
    getCashflowMaxAmounts: async (location, accountHeadIds) => {
        if (!accountHeadIds || accountHeadIds.length === 0) return new Map();
        const rows = await db.sequelize.query(`
            SELECT external_id AS account_head_id, MIN(max_amount) AS max_amount
            FROM m_ledger_rules
            WHERE location_code = :location AND source_type = 'Static'
              AND applies_to_cashflow = 'Y' AND max_amount IS NOT NULL
              AND external_id IN (:accountHeadIds)
            GROUP BY external_id
        `, { replacements: { location, accountHeadIds }, type: Sequelize.QueryTypes.SELECT });
        return new Map(rows.map(r => [r.account_head_id, parseFloat(r.max_amount)]));
    },
    findCashflowTxnById: async (location, id, type) => {
        const entryType = type === 'IN' ? 'CREDIT' : 'DEBIT';

        const options = await module.exports.getCashflowTypeOptions(location, entryType);

        const transactions = await db.sequelize.query(`
            SELECT tct.transaction_id, tct.description, tct.amount, tct.type, tct.calc_flag AS calcFlag,
                   tct.account_head_id AS accountHeadId,
                   tct.digital_vendor_id AS digitalVendorId,
                   tr.treceipt_id AS originReceiptId,
                   el.ledger_id AS originLedgerId
            FROM t_cashflow_transaction tct
            LEFT JOIN t_receipts tr
                ON  tct.source_table = 't_receipts'
                AND tr.treceipt_id = tct.source_id
                AND tr.origin_cashflow_id = tct.cashflow_id
            LEFT JOIN t_employee_ledger el
                ON  tct.source_table = 't_employee_ledger'
                AND el.ledger_id = tct.source_id
                AND el.origin_cashflow_id = tct.cashflow_id
            LEFT JOIN m_ledger_rules mlr
                ON  mlr.location_code = :location
                AND mlr.external_id   = tct.account_head_id
                AND mlr.source_type   = 'Static'
                AND mlr.applies_to_cashflow = 'Y'
            WHERE tct.cashflow_id = :id AND tct.entry_type = :entryType
            ORDER BY COALESCE(mlr.display_sequence, 999999), tct.type, tct.transaction_id
        `, { replacements: { location, id, entryType }, type: Sequelize.QueryTypes.SELECT });

        return { options, transactions };
    },
    // Which of the given Account Heads require a digital-vendor picker
    // (m_account_heads.requires_digital_vendor_link='Y') — used to reject a
    // save server-side if the cashier's vendor selection got bypassed client-side.
    getAccountHeadsRequiringVendorLink: async (accountHeadIds) => {
        if (!accountHeadIds || accountHeadIds.length === 0) return [];
        const rows = await db.sequelize.query(`
            SELECT account_head_id
            FROM m_account_heads
            WHERE account_head_id IN (:accountHeadIds) AND requires_digital_vendor_link = 'Y'
        `, { replacements: { accountHeadIds }, type: Sequelize.QueryTypes.SELECT });
        return rows.map(r => r.account_head_id);
    },
    // Which of the given Account Heads must carry a credit customer
    // (m_account_heads.requires_credit_customer_link='Y', i.e. "Cash Receipt") -
    // such lines become t_receipts rows, never free-text cashflow lines.
    getAccountHeadsRequiringCustomerLink: async (accountHeadIds) => {
        if (!accountHeadIds || accountHeadIds.length === 0) return [];
        const rows = await db.sequelize.query(`
            SELECT account_head_id
            FROM m_account_heads
            WHERE account_head_id IN (:accountHeadIds) AND requires_credit_customer_link = 'Y'
        `, { replacements: { accountHeadIds }, type: Sequelize.QueryTypes.SELECT });
        return rows.map(r => r.account_head_id);
    },
    // account_head_id -> account_head_name for the given heads (validates the
    // head the client sent rather than trusting the type text).
    getAccountHeadNames: async (accountHeadIds) => {
        if (!accountHeadIds || accountHeadIds.length === 0) return new Map();
        const rows = await db.sequelize.query(`
            SELECT account_head_id, account_head_name
            FROM m_account_heads
            WHERE account_head_id IN (:accountHeadIds)
        `, { replacements: { accountHeadIds }, type: Sequelize.QueryTypes.SELECT });
        return new Map(rows.map(r => [r.account_head_id, r.account_head_name]));
    },
    // True when no earlier Day Close exists for the location - the day whose
    // opening cash is entered by hand as Balance B/F.
    isFirstDayClose: async (cashflowId) => {
        const rows = await db.sequelize.query(`
            SELECT COUNT(prev.cashflow_id) AS cnt
            FROM t_cashflow_closing cur
            LEFT JOIN t_cashflow_closing prev
                ON  prev.location_code = cur.location_code
                AND prev.cashflow_date < cur.cashflow_date
            WHERE cur.cashflow_id = :cashflowId
        `, { replacements: { cashflowId }, type: Sequelize.QueryTypes.SELECT });
        return rows.length > 0 && Number(rows[0].cnt) === 0;
    },
    // A cashflow line with its Day Close, for reclassify.
    findCashflowTxnForReclassify: (transactionId) => {
        return db.sequelize.query(`
            SELECT tct.transaction_id, tct.cashflow_id, tct.type, tct.account_head_id, tct.entry_type, tct.amount,
                   tct.calc_flag, tct.source_table, tct.digital_vendor_id,
                   tct.recon_match_id, tct.manual_recon_flag,
                   tcc.location_code, tcc.cashflow_date, tcc.closing_status
            FROM t_cashflow_transaction tct
            JOIN t_cashflow_closing tcc ON tcc.cashflow_id = tct.cashflow_id
            WHERE tct.transaction_id = :transactionId
        `, { replacements: { transactionId }, type: Sequelize.QueryTypes.SELECT })
            .then(rows => rows[0] || null);
    },
    // Moves a manual cashflow line to another Account Head. The update trigger
    // re-derives account_head_id / entry_type from the new type. If GL has
    // already posted the line, it is queued on the GL Correction Queue so the
    // voucher can be reversed and re-posted to the new head's ledger.
    reclassifyCashflowTxn: async ({ transactionId, locationCode, oldType, newHeadId, newType, username }) => {
        await db.sequelize.transaction(async (t) => {
            await db.sequelize.query(`
                UPDATE t_cashflow_transaction
                SET type = :newType, account_head_id = :newHeadId, updated_by = :username
                WHERE transaction_id = :transactionId
            `, { replacements: { transactionId, newType, newHeadId, username }, transaction: t });

            await db.sequelize.query(`
                INSERT INTO gl_correction_queue
                    (location_code, mapping_source, mapping_key, old_description, new_description,
                     source_type, source_id, voucher_id, fy_id, status, created_by)
                SELECT ge.location_code, 'CASHFLOW_RECLASSIFY', :newType,
                       CONCAT('Type: ', :oldType), CONCAT('Type: ', :newType),
                       ge.source_type, ge.source_id, ge.voucher_id, ge.fy_id, 'PENDING', :username
                FROM gl_accounting_events ge
                WHERE ge.source_type = 'CASHFLOW_TXN' AND ge.source_id = :transactionId
                  AND ge.location_code = :locationCode AND ge.event_status = 'PROCESSED'
                ORDER BY ge.event_id DESC
                LIMIT 1
            `, { replacements: { transactionId, locationCode, oldType, newType, username }, transaction: t });
        });
    },
    // Active, non-digital credit customers of a location, for the Day Close
    // Cash Receipt picker and for validating what it posts.
    findCashReceiptCustomers: (locationCode) => {
        return db.sequelize.query(`
            SELECT creditlist_id, Company_Name
            FROM m_credit_list
            WHERE location_code = :locationCode
              AND type = 'Credit'
              AND COALESCE(card_flag, 'N') <> 'Y'
              AND (effective_end_date IS NULL OR effective_end_date >= CURDATE())
            ORDER BY Company_Name
        `, { replacements: { locationCode }, type: Sequelize.QueryTypes.SELECT });
    },
    // Creates Cash credit receipts entered on a DRAFT Day Close, dated on the
    // Day Close and tagged with origin_cashflow_id, then regenerates the Day
    // Close so they show up as its linked "Cash Receipt" lines. A row may
    // replace an old free-text Cash Receipt line (replacesTxnId), which is
    // removed in the same transaction. Returns how many rows were skipped as a
    // repeated SAVE.
    createDayCloseReceipts: (cashflow, rows, username) => withCashflowLock(cashflow.cashflowId, async () => {
        await assertDraft(cashflow.cashflowId);
        let skipped = 0;
        await db.sequelize.transaction(async (t) => {
            const repeated = await findRepeatedRows(rows, `
                SELECT treceipt_id FROM t_receipts
                WHERE origin_cashflow_id = :cashflowId AND creditlist_id = :creditlistId
                  AND amount = :amount AND notes <=> :notes
                  AND creation_date >= NOW() - INTERVAL :seconds SECOND
                LIMIT 1
            `, (row) => ({
                cashflowId: cashflow.cashflowId,
                creditlistId: row.creditlistId,
                amount: row.amount,
                notes: row.notes || null
            }), t);
            skipped = repeated.size;
            for (const row of rows) {
                if (!repeated.has(row)) await db.sequelize.query(`
                    INSERT INTO t_receipts
                        (receipt_no, creditlist_id, receipt_type, amount, notes, receipt_date,
                         location_code, origin_cashflow_id, created_by, updated_by)
                    SELECT 0, :creditlistId, 'Cash', :amount, :notes, tcc.cashflow_date,
                           tcc.location_code, tcc.cashflow_id, :username, :username
                    FROM t_cashflow_closing tcc
                    WHERE tcc.cashflow_id = :cashflowId
                `, {
                    replacements: {
                        creditlistId: row.creditlistId,
                        amount: row.amount,
                        notes: row.notes || null,
                        cashflowId: cashflow.cashflowId,
                        username
                    },
                    transaction: t
                });
                if (row.replacesTxnId) {
                    await db.sequelize.query(`
                        DELETE FROM t_cashflow_transaction
                        WHERE transaction_id = :txnId AND cashflow_id = :cashflowId
                          AND COALESCE(calc_flag, 'N') <> 'Y'
                    `, { replacements: { txnId: row.replacesTxnId, cashflowId: cashflow.cashflowId }, transaction: t });
                }
            }
        });
        await generateIfDraft(cashflow.cashflowId);
        return skipped;
    }),
    findDayCloseReceipt: (receiptId) => {
        return db.sequelize.query(`
            SELECT treceipt_id, origin_cashflow_id, location_code, recon_match_id, manual_recon_flag
            FROM t_receipts WHERE treceipt_id = :receiptId
        `, { replacements: { receiptId }, type: Sequelize.QueryTypes.SELECT })
            .then(rows => rows[0] || null);
    },
    // Removes a receipt entered from a DRAFT Day Close, then regenerates the
    // Day Close so its linked line disappears too.
    deleteDayCloseReceipt: (receiptId, cashflowId) => withCashflowLock(cashflowId, async () => {
        await assertDraft(cashflowId);
        await db.sequelize.query(`
            DELETE FROM t_receipts WHERE treceipt_id = :receiptId AND origin_cashflow_id = :cashflowId
        `, { replacements: { receiptId, cashflowId } });
        await generateIfDraft(cashflowId);
    }),
    // Account Heads whose Day Close line is an employee ledger entry
    // (m_account_heads.employee_ledger_txn_type: Salary Advance -> ADVANCE,
    // Salary Payout -> PAYMENT, Salary Advance Recovery -> ADVANCE_RECOVERY),
    // as a Map of account_head_id -> txn_type.
    getAccountHeadEmployeeTxnTypes: async (accountHeadIds) => {
        if (!accountHeadIds || accountHeadIds.length === 0) return new Map();
        const rows = await db.sequelize.query(`
            SELECT account_head_id, employee_ledger_txn_type
            FROM m_account_heads
            WHERE account_head_id IN (:accountHeadIds) AND employee_ledger_txn_type IS NOT NULL
        `, { replacements: { accountHeadIds }, type: Sequelize.QueryTypes.SELECT });
        return new Map(rows.map(r => [r.account_head_id, r.employee_ledger_txn_type]));
    },
    // Active employees of a location, for the Day Close salary-line picker
    // and for validating what it posts.
    findCashflowEmployees: (locationCode) => {
        return db.sequelize.query(`
            SELECT employee_id, name
            FROM m_employee
            WHERE location_code = :locationCode AND is_active = 'Y'
            ORDER BY name
        `, { replacements: { locationCode }, type: Sequelize.QueryTypes.SELECT });
    },
    // Creates employee ledger entries entered on a DRAFT Day Close (Salary
    // Advance / Payout / Advance Recovery lines), dated on the Day Close and
    // tagged with origin_cashflow_id, then regenerates the Day Close so they
    // show up as its linked lines. A row may replace an old free-text salary
    // line (replacesTxnId), removed in the same transaction. Returns how many
    // rows were skipped as a repeated SAVE.
    createDayCloseEmployeeEntries: (cashflow, rows, username) => withCashflowLock(cashflow.cashflowId, async () => {
        await assertDraft(cashflow.cashflowId);
        let skipped = 0;
        await db.sequelize.transaction(async (t) => {
            const repeated = await findRepeatedRows(rows, `
                SELECT ledger_id FROM t_employee_ledger
                WHERE origin_cashflow_id = :cashflowId AND employee_id = :employeeId
                  AND txn_type = :txnType AND credit_amount + debit_amount = :amount
                  AND description = :description
                  AND creation_date >= NOW() - INTERVAL :seconds SECOND
                LIMIT 1
            `, (row) => ({
                cashflowId: cashflow.cashflowId,
                employeeId: row.employeeId,
                txnType: row.txnType,
                amount: row.amount,
                description: row.notes || 'Day Close'
            }), t);
            skipped = repeated.size;
            for (const row of rows) {
                const isCredit = row.txnType === 'ADVANCE_RECOVERY';
                if (!repeated.has(row)) await db.sequelize.query(`
                    INSERT INTO t_employee_ledger
                        (employee_id, location_code, txn_date, txn_type, credit_amount, debit_amount,
                         description, origin_cashflow_id, created_by)
                    SELECT :employeeId, tcc.location_code, tcc.cashflow_date, :txnType, :credit, :debit,
                           :description, tcc.cashflow_id, :username
                    FROM t_cashflow_closing tcc
                    WHERE tcc.cashflow_id = :cashflowId
                `, {
                    replacements: {
                        employeeId: row.employeeId,
                        txnType: row.txnType,
                        credit: isCredit ? row.amount : 0,
                        debit: isCredit ? 0 : row.amount,
                        description: row.notes || 'Day Close',
                        cashflowId: cashflow.cashflowId,
                        username
                    },
                    transaction: t
                });
                if (row.replacesTxnId) {
                    await db.sequelize.query(`
                        DELETE FROM t_cashflow_transaction
                        WHERE transaction_id = :txnId AND cashflow_id = :cashflowId
                          AND COALESCE(calc_flag, 'N') <> 'Y'
                    `, { replacements: { txnId: row.replacesTxnId, cashflowId: cashflow.cashflowId }, transaction: t });
                }
            }
        });
        await generateIfDraft(cashflow.cashflowId);
        return skipped;
    }),
    findDayCloseEmployeeEntry: (ledgerId) => {
        return db.sequelize.query(`
            SELECT ledger_id, origin_cashflow_id, location_code
            FROM t_employee_ledger WHERE ledger_id = :ledgerId
        `, { replacements: { ledgerId }, type: Sequelize.QueryTypes.SELECT })
            .then(rows => rows[0] || null);
    },
    // Removes an employee ledger entry entered from a DRAFT Day Close (the
    // before_employee_ledger_delete trigger logs it to history), then
    // regenerates the Day Close so its linked line disappears too.
    deleteDayCloseEmployeeEntry: (ledgerId, cashflowId, username) => withCashflowLock(cashflowId, async () => {
        await assertDraft(cashflowId);
        await db.sequelize.transaction(async (t) => {
            await db.sequelize.query('SET @ledger_action_by = :username', { replacements: { username }, transaction: t });
            await db.sequelize.query(`
                DELETE FROM t_employee_ledger WHERE ledger_id = :ledgerId AND origin_cashflow_id = :cashflowId
            `, { replacements: { ledgerId, cashflowId }, transaction: t });
        });
        await generateIfDraft(cashflowId);
    }),
    triggerGenerateCashflow : (cashflowId) => withCashflowLock(cashflowId, () => generateIfDraft(cashflowId)),
    saveCashflowTxns: (data) => {
        const txns = CashFlowTxn.bulkCreate(data, {returning: true,
            updateOnDuplicate: ["description", "type", "account_head_id", "entry_type", "digital_vendor_id", "amount", "updated_by", "updation_date"]});
        return txns;
    },
    delete: (id) => {
        const txn = CashFlowTxn.destroy({ where: { transaction_id: id } });
        return txn;
    },
    // closedByName is only passed when the location captures it (tkt #496);
    // otherwise the column is left untouched.
    // Queued behind any running regenerate / entry save (tkt #525).
    finishClosing: (cashflowId, closedByName) => withCashflowLock(cashflowId, () => {
        const values = { status: 'CLOSED' };
        if (closedByName !== undefined) values.closed_by_name = closedByName;
        return CashFlowClosing.update(
            values,
            { where: { cashflowId: cashflowId } }
        );
    }),
    deleteCashFlow: (cashflowId) => {
        return db.sequelize.query(
            'CALL delete_cashflow(' + cashflowId + ');', null, { raw: true }
        );
    },
    getDenomsByCashFlowId: (cashFlowId) => {
        return CashFlowDenoms.findAll({
            where: {'cashflow_id': cashFlowId}
        });
    },
    saveDenoms: (data) => {
        const denomTxn = CashFlowDenoms.bulkCreate(data, {returning: true,
            updateOnDuplicate: ["denomcount", "updated_by", "updation_date"]});
        return denomTxn;
    },

    NewBunk: (locationCode) => {
        return CashFlowClosing.findAll({
            where: { location_code: locationCode }
        });
    },

    findClosingsByCashflowId: (locationCode, cashflowId) => {
        return new Promise((resolve, reject) => {
            const query = `
                SELECT 
                    c.closing_id,
                    c.closing_date,
                    c.cashier_id,
                    c.cash,
                    c.notes,
                    c.closing_status,
                    c.cashflow_id,
                    p.Person_Name as cashier_name,
                    get_closing_collection(c.closing_id, c.location_code) as total_collection
                FROM t_closing c
                LEFT JOIN m_persons p ON c.cashier_id = p.Person_id
                WHERE c.location_code = ? 
                AND c.cashflow_id = ?
                ORDER BY c.closing_date ASC
            `;
            
            db.sequelize.query(query, {
                replacements: [locationCode, cashflowId],
                type: db.sequelize.QueryTypes.SELECT
            }).then(results => {
                resolve(results);
            }).catch(err => {
                console.error('Error fetching closings by cashflow_id:', err);
                reject(err);
            });
        });
    },

    // Add these methods to module.exports in dao/cashflow-closing-dao.js

// Check if cashflow can be reopened (no future cashflows)
canReopenCashflow: async (cashflowId, locationCode) => {
    const result = await db.sequelize.query(
        `SELECT 
            cf1.cashflow_id,
            cf1.cashflow_date,
            cf1.closing_status,
            (SELECT COUNT(*) 
             FROM t_cashflow_closing cf2 
             WHERE cf2.location_code = cf1.location_code 
             AND cf2.cashflow_date > cf1.cashflow_date
             AND cf2.closing_status = 'CLOSED') as future_cashflows_count
        FROM t_cashflow_closing cf1
        WHERE cf1.cashflow_id = :cashflowId
        AND cf1.location_code = :locationCode
        AND cf1.closing_status = 'CLOSED'`,
        {
            replacements: { cashflowId, locationCode },
            type: Sequelize.QueryTypes.SELECT
        }
    );
    
    if (result.length === 0) {
        return { canReopen: false, reason: 'Cashflow not found or not closed' };
    }
    
    if (result[0].future_cashflows_count > 0) {
        return { canReopen: false, reason: 'Future cashflows exist. Cannot reopen this cashflow.' };
    }
    
    return { canReopen: true };
},

// Reopen cashflow (update status to DRAFT)
reopenCashflow: (cashflowId, locationCode, userId) => withCashflowLock(cashflowId, () => {
    return db.sequelize.transaction(async (t) => {
        const result = await db.sequelize.query(
            `UPDATE t_cashflow_closing
            SET closing_status = 'DRAFT',
                closed_by_name = NULL,
                updated_by = :userId,
                updation_date = NOW()
            WHERE cashflow_id = :cashflowId
            AND location_code = :locationCode
            AND closing_status = 'CLOSED'`,
            {
                replacements: { cashflowId, locationCode, userId },
                type: Sequelize.QueryTypes.UPDATE,
                transaction: t
            }
        );

        // The after_cashflow_close trigger stamps t_receipts.cashflow_date on close
        // for every receipt this cashflow claimed (source_table/source_id on
        // t_cashflow_transaction still identifies them, since the next
        // generate_cashflow call - which deletes these calc_flag='Y' rows - hasn't
        // run yet). generate_cashflow's cursor only picks up cashflow_date IS NULL
        // rows, so without this reset, reopening and regenerating permanently loses
        // those credit receipts instead of re-claiming them.
        await db.sequelize.query(
            `UPDATE t_receipts tr
             JOIN t_cashflow_transaction tct
               ON tct.source_table = 't_receipts' AND tct.source_id = tr.treceipt_id
             SET tr.cashflow_date = NULL
             WHERE tct.cashflow_id = :cashflowId`,
            { replacements: { cashflowId }, transaction: t }
        );

        // Same for employee ledger cash entries (Salary Advance / Payout /
        // Advance Recovery lines) - after_cashflow_close stamps them too.
        await db.sequelize.query(
            `UPDATE t_employee_ledger el
             JOIN t_cashflow_transaction tct
               ON tct.source_table = 't_employee_ledger' AND tct.source_id = el.ledger_id
             SET el.cashflow_date = NULL
             WHERE tct.cashflow_id = :cashflowId`,
            { replacements: { cashflowId }, transaction: t }
        );

        return result[1]; // returns number of rows affected
    });
}),
};
