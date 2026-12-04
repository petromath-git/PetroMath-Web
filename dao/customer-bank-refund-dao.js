// dao/customer-bank-refund-dao.js
//
// Money paid OUT of the bank to a credit customer (a refund, or a deposit
// returned) — ticket #515.
//
// A bank CREDIT tagged to a customer becomes an "Auto from Bank" receipt. A
// bank DEBIT tagged to a customer used to create nothing, so the customer's
// balance and statement never saw the refund. This keeps one customer debit
// adjustment per refund:
//   source_table = 'BANK_TXN', source_id = t_bank_id
//   (split rows: one adjustment per Credit split, reference_no = 'SPLIT-<id>')
//
// sync() rebuilds them from the bank line's current state, so every path
// that saves, splits, unsplits, reclassifies or deletes a bank line just
// calls it inside its own transaction. Only debits tagged to a credit
// customer (external_source = 'Credit', not a digital vendor) create anything.
//
// GL skips these adjustments — the BANK_TXN voucher already posts the
// refund against the customer ledger.
const db = require("../db/db-connection");
const { Sequelize } = require("sequelize");

const QT = Sequelize.QueryTypes;
const SOURCE = 'BANK_TXN';
const GENERAL_ADJUSTMENT = '208';

function isCustomer(source) {
    return !!source && String(source).toUpperCase() === 'CREDIT';
}

async function insertRefund(t, { date, locationCode, creditlistId, amount, remarks, tBankId, splitId, userName }) {
    // Credit customers only — digital vendors (card_flag = 'Y') are left alone
    const [cust] = await db.sequelize.query(
        `SELECT COALESCE(card_flag, 'N') AS card_flag FROM m_credit_list WHERE creditlist_id = :creditlistId`,
        { replacements: { creditlistId }, type: QT.SELECT, transaction: t }
    );
    if (!cust || cust.card_flag === 'Y') return;

    const description = remarks ? `Refund via bank - ${remarks}` : 'Refund via bank';
    await db.sequelize.query(`
        INSERT INTO t_adjustments
            (adjustment_date, location_code, description, external_id, external_source,
             debit_amount, credit_amount, adjustment_type, status, reference_no,
             source_table, source_id, created_by, updated_by)
        VALUES (:date, :locationCode, :description, :creditlistId, 'CUSTOMER',
                :amount, NULL, :type, 'ACTIVE', :referenceNo,
                :src, :tBankId, :userName, :userName)
    `, {
        replacements: {
            date, locationCode, description: description.substring(0, 250), creditlistId, amount,
            type: GENERAL_ADJUSTMENT, referenceNo: splitId ? `SPLIT-${splitId}` : null,
            src: SOURCE, tBankId, userName: userName || 'system'
        },
        type: QT.INSERT, transaction: t
    });
}

module.exports = {
    SOURCE,

    // Rebuild the refund adjustments of one bank line. Safe to call after the
    // line is deleted (it just removes them).
    sync: async (tBankId, t, userName) => {
        await db.sequelize.query(
            `DELETE FROM t_adjustments WHERE source_table = :src AND source_id = :tBankId`,
            { replacements: { src: SOURCE, tBankId }, type: QT.DELETE, transaction: t }
        );

        const [txn] = await db.sequelize.query(`
            SELECT tbt.t_bank_id, tbt.trans_date, tbt.debit_amount, tbt.remarks,
                   tbt.external_id, tbt.external_source, tbt.is_split, mb.location_code
            FROM t_bank_transaction tbt
            JOIN m_bank mb ON mb.bank_id = tbt.bank_id AND COALESCE(mb.is_oil_company, 'N') <> 'Y'
            WHERE tbt.t_bank_id = :tBankId
        `, { replacements: { tBankId }, type: QT.SELECT, transaction: t });

        if (!txn || !(parseFloat(txn.debit_amount) > 0)) return;

        const base = { date: txn.trans_date, locationCode: txn.location_code, tBankId, userName };

        if (txn.is_split === 'Y') {
            const splits = await db.sequelize.query(`
                SELECT split_id, amount, external_id, external_source, remarks
                FROM t_bank_transaction_splits WHERE t_bank_id = :tBankId
            `, { replacements: { tBankId }, type: QT.SELECT, transaction: t });

            for (const s of splits) {
                if (!isCustomer(s.external_source) || !s.external_id || !(parseFloat(s.amount) > 0)) continue;
                await insertRefund(t, { ...base, creditlistId: s.external_id, amount: s.amount,
                                        remarks: s.remarks || txn.remarks, splitId: s.split_id });
            }
            return;
        }

        if (isCustomer(txn.external_source) && txn.external_id) {
            await insertRefund(t, { ...base, creditlistId: txn.external_id, amount: txn.debit_amount,
                                    remarks: txn.remarks });
        }
    }
};
