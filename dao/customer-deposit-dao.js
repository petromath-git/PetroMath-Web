// dao/customer-deposit-dao.js
//
// Customer security deposits (ticket #515).
//
// A deposit is kept in its own customer ledger (e.g. "MOTHER TRANSPORT
// DEPOSIT") whose m_credit_list.deposit_of_creditlist_id points at the
// customer it belongs to. Money received or refunded through the bank is
// tagged to the deposit ledger as usual, so the deposit never touches the
// customer's running balance. The customer's statement shows the deposit
// held beside the balance.
//
// When the account is closed, "Settle deposit" moves part or all of the
// deposit onto the customer's dues: two General Adjustment (208) rows, one
// debit on the deposit ledger and one credit on the customer, tied together
// by source_table = 'DEPOSIT_SETTLEMENT' and source_id = the deposit-side
// adjustment_id. source_table also stops either half being deleted alone on
// the Adjustments screen; Undo here removes both.
const db = require("../db/db-connection");
const { Sequelize } = require("sequelize");
const moment = require('moment');

const QT = Sequelize.QueryTypes;
const SETTLEMENT_SOURCE = 'DEPOSIT_SETTLEMENT';
const GENERAL_ADJUSTMENT = '208';

// Balance of a customer ledger at the end of a date: positive = owes us,
// negative = we hold their money
async function closingBalance(creditlistId, date, transaction) {
    const rows = await db.sequelize.query(
        'SELECT get_closing_credit_balance(:creditlistId, :date) AS bal',
        { replacements: { creditlistId, date }, type: QT.SELECT, transaction }
    );
    return Math.round(Number(rows[0] && rows[0].bal || 0) * 100) / 100;
}

async function findCustomer(creditlistId, transaction) {
    const rows = await db.sequelize.query(`
        SELECT creditlist_id, location_code, TRIM(Company_Name) AS name,
               deposit_of_creditlist_id, card_flag
        FROM   m_credit_list WHERE creditlist_id = :creditlistId
    `, { replacements: { creditlistId }, type: QT.SELECT, transaction });
    return rows[0] || null;
}

module.exports = {

    SETTLEMENT_SOURCE,

    // Deposit ledgers linked to a customer
    getDepositLedgers: async (creditlistId) => {
        return db.sequelize.query(`
            SELECT creditlist_id, TRIM(Company_Name) AS name
            FROM   m_credit_list
            WHERE  deposit_of_creditlist_id = :creditlistId
            ORDER  BY Company_Name
        `, { replacements: { creditlistId }, type: QT.SELECT });
    },

    // What a statement should say about deposits, as at the statement's end date.
    //   customer with deposit ledgers -> { kind: 'CUSTOMER', held, ledgers: [{ name, held }] }
    //   a deposit ledger itself       -> { kind: 'DEPOSIT_LEDGER', customerName }
    //   neither                       -> null
    getStatementInfo: async (creditlistId, toDate) => {
        const customer = await findCustomer(creditlistId);
        if (!customer) return null;

        if (customer.deposit_of_creditlist_id) {
            const owner = await findCustomer(customer.deposit_of_creditlist_id);
            return { kind: 'DEPOSIT_LEDGER', customerName: owner ? owner.name : '' };
        }

        const ledgers = await module.exports.getDepositLedgers(creditlistId);
        if (!ledgers.length) return null;
        let held = 0;
        for (const ledger of ledgers) {
            // A deposit sits on the credit side, so held = -balance
            ledger.held = -(await closingBalance(ledger.creditlist_id, toDate));
            held += ledger.held;
        }
        return { kind: 'CUSTOMER', held: Math.round(held * 100) / 100, ledgers };
    },

    // Checks a "Security deposit of" choice for a ledger; returns an error
    // message or null. depositOfId '' / null clears the link.
    validateLink: async (ledgerId, depositOfId, locationCode) => {
        if (!depositOfId) return null;
        if (String(depositOfId) === String(ledgerId)) return 'A customer cannot hold its own security deposit.';
        const owner = await findCustomer(depositOfId);
        if (!owner || owner.location_code !== locationCode || owner.card_flag === 'Y') return 'Pick a customer of this bunk.';
        if (owner.deposit_of_creditlist_id) return `${owner.name} is itself a deposit ledger. Pick the customer the deposit belongs to.`;
        const ownLedgers = await module.exports.getDepositLedgers(ledgerId);
        if (ownLedgers.length) return `Other deposit ledgers point at this customer (${ownLedgers.map(l => l.name).join(', ')}), so it cannot be a deposit ledger itself.`;
        return null;
    },

    // Everything the Settle deposit window shows, as at today
    getSettleInfo: async (depositLedgerId, locationCode) => {
        const deposit = await findCustomer(depositLedgerId);
        if (!deposit || deposit.location_code !== locationCode || !deposit.deposit_of_creditlist_id) return null;
        const customer = await findCustomer(deposit.deposit_of_creditlist_id);
        if (!customer) return null;
        const today = moment().format('YYYY-MM-DD');

        const settlements = await db.sequelize.query(`
            SELECT d.adjustment_id AS settlement_id,
                   DATE_FORMAT(d.adjustment_date, '%Y-%m-%d') AS settle_date,
                   d.debit_amount AS amount, d.description, d.created_by,
                   DATE_FORMAT(d.creation_date, '%Y-%m-%d') AS created_on
            FROM   t_adjustments d
            WHERE  d.source_table = :src AND d.source_id = d.adjustment_id
              AND  d.external_source = 'CUSTOMER' AND d.external_id = :depositLedgerId
              AND  d.status = 'ACTIVE'
            ORDER  BY d.adjustment_date DESC, d.adjustment_id DESC
        `, { replacements: { src: SETTLEMENT_SOURCE, depositLedgerId }, type: QT.SELECT });

        return {
            today,
            deposit: { id: deposit.creditlist_id, name: deposit.name, held: -(await closingBalance(deposit.creditlist_id, today)) },
            customer: { id: customer.creditlist_id, name: customer.name, balance: await closingBalance(customer.creditlist_id, today) },
            settlements
        };
    },

    // Apply amount from the deposit ledger to the customer's dues on date.
    // Returns the settlement id (the deposit-side adjustment_id).
    settle: async ({ depositLedgerId, locationCode, date, amount, note, userName }) => {
        const t = await db.sequelize.transaction();
        try {
            // Lock the deposit ledger so two settlements can't both use the same money
            const [deposit] = await db.sequelize.query(`
                SELECT creditlist_id, location_code, TRIM(Company_Name) AS name, deposit_of_creditlist_id
                FROM   m_credit_list WHERE creditlist_id = :depositLedgerId FOR UPDATE
            `, { replacements: { depositLedgerId }, type: QT.SELECT, transaction: t });
            if (!deposit || deposit.location_code !== locationCode || !deposit.deposit_of_creditlist_id) {
                throw Object.assign(new Error('This is not a security deposit ledger of your bunk.'), { userFacing: true });
            }
            const customer = await findCustomer(deposit.deposit_of_creditlist_id, t);

            // Held on the settlement date and today: a later refund may already have used it
            const heldOnDate = -(await closingBalance(depositLedgerId, date, t));
            const heldToday = -(await closingBalance(depositLedgerId, moment().format('YYYY-MM-DD'), t));
            const available = Math.min(heldOnDate, heldToday);
            if (amount > available + 0.001) {
                throw Object.assign(new Error(`Only ₹${Math.max(available, 0).toLocaleString('en-IN', { minimumFractionDigits: 2 })} of deposit is held${heldOnDate < heldToday ? ' on that date' : ''}.`), { userFacing: true });
            }

            const extra = (note || '').trim().slice(0, 300);
            const depositDesc = `Security deposit applied to ${customer.name}${extra ? ' - ' + extra : ''}`.slice(0, 500);
            const customerDesc = `Adjusted from security deposit (${deposit.name})${extra ? ' - ' + extra : ''}`.slice(0, 500);

            const insert = (creditlistId, debit, credit, description) => db.sequelize.query(`
                INSERT INTO t_adjustments
                    (adjustment_date, location_code, description, external_id, external_source,
                     debit_amount, credit_amount, adjustment_type, status, source_table, created_by, updated_by)
                VALUES (:date, :locationCode, :description, :creditlistId, 'CUSTOMER',
                        :debit, :credit, :type, 'ACTIVE', :src, :userName, :userName)
            `, {
                replacements: { date, locationCode, description, creditlistId, debit, credit, type: GENERAL_ADJUSTMENT, src: SETTLEMENT_SOURCE, userName },
                type: QT.INSERT, transaction: t
            });

            const [settlementId] = await insert(depositLedgerId, amount, null, depositDesc);
            const [customerSideId] = await insert(customer.creditlist_id, null, amount, customerDesc);
            await db.sequelize.query(
                'UPDATE t_adjustments SET source_id = :settlementId WHERE adjustment_id IN (:ids)',
                { replacements: { settlementId, ids: [settlementId, customerSideId] }, transaction: t }
            );

            await t.commit();
            return settlementId;
        } catch (error) {
            await t.rollback();
            throw error;
        }
    },

    // Remove both halves of a settlement (archived to t_adjustments_deleted,
    // as the Adjustments screen does). Returns an error message or null.
    undo: async ({ settlementId, depositLedgerId, locationCode, userName }) => {
        const t = await db.sequelize.transaction();
        try {
            const rows = await db.sequelize.query(`
                SELECT adjustment_id, external_id, location_code, recon_match_id, manual_recon_flag
                FROM   t_adjustments
                WHERE  source_table = :src AND source_id = :settlementId AND status = 'ACTIVE'
                FOR UPDATE
            `, { replacements: { src: SETTLEMENT_SOURCE, settlementId }, type: QT.SELECT, transaction: t });

            const depositSide = rows.find(r => r.adjustment_id === Number(settlementId));
            if (rows.length !== 2 || !depositSide || String(depositSide.external_id) !== String(depositLedgerId)
                || rows.some(r => r.location_code !== locationCode)) {
                await t.rollback();
                return 'Settlement not found.';
            }
            if (rows.some(r => r.recon_match_id || r.manual_recon_flag)) {
                await t.rollback();
                return 'This settlement is bank-reconciled; remove the reconciliation first.';
            }

            const colRows = await db.sequelize.query(`
                SELECT column_name AS name FROM information_schema.columns
                WHERE table_schema = DATABASE() AND table_name = 't_adjustments'
                ORDER BY ordinal_position
            `, { type: QT.SELECT, transaction: t });
            const cols = colRows.map(r => '`' + r.name + '`').join(', ');
            const ids = rows.map(r => r.adjustment_id);

            await db.sequelize.query(`
                INSERT INTO t_adjustments_deleted (${cols}, deleted_by, deleted_date, delete_reason)
                SELECT ${cols}, :userName, NOW(), 'Deposit settlement undone'
                FROM t_adjustments WHERE adjustment_id IN (:ids)
            `, { replacements: { ids, userName }, transaction: t });
            await db.sequelize.query('DELETE FROM t_adjustments WHERE adjustment_id IN (:ids)',
                { replacements: { ids }, transaction: t });

            await t.commit();
            return null;
        } catch (error) {
            await t.rollback();
            throw error;
        }
    }
};
