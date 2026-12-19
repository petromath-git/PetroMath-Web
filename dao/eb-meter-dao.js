// dao/eb-meter-dao.js — EB Meter Readings (tkt #544).
//
//   t_eb_meter_reading   one row per day per location: main EB meter + CNG submeter (kWh)
//   t_eb_reimbursement   the gas distributor's statements for the CNG electricity
const db = require('../db/db-connection');
const { QueryTypes } = require('sequelize');

const select = (sql, replacements) => db.sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
const run = (sql, replacements, type) => db.sequelize.query(sql, { replacements, type });

const READING_COLS = `reading_id, DATE_FORMAT(reading_date, '%Y-%m-%d') AS reading_date,
    TIME_FORMAT(reading_time, '%H:%i') AS reading_time, main_reading, sub_reading, remarks,
    created_by, updated_by`;

const REIMB_COLS = `reimb_id, bill_no, DATE_FORMAT(bill_date, '%Y-%m-%d') AS bill_date,
    DATE_FORMAT(period_from, '%Y-%m-%d') AS period_from, DATE_FORMAT(period_to, '%Y-%m-%d') AS period_to,
    prev_reading, present_reading, billed_units, contracted_load_kw,
    energy_charges, fixed_charges, penalty, tax_amount, total_amount,
    DATE_FORMAT(received_date, '%Y-%m-%d') AS received_date, received_amount, remarks, created_by, updated_by`;

const EbMeterDao = {
    // ── Readings ──
    // Readings in the period, plus the one just before it (to work out the first day's consumption).
    getReadings: (locationCode, fromDate, toDate) => select(`
        SELECT ${READING_COLS} FROM t_eb_meter_reading
        WHERE location_code = :locationCode AND reading_date BETWEEN :fromDate AND :toDate
        UNION ALL
        SELECT * FROM (
            SELECT ${READING_COLS} FROM t_eb_meter_reading
            WHERE location_code = :locationCode AND reading_date < :fromDate
            ORDER BY reading_date DESC LIMIT 1
        ) prev
        ORDER BY reading_date
    `, { locationCode, fromDate, toDate }),

    getReading: async (locationCode, readingId) => (await select(`
        SELECT ${READING_COLS} FROM t_eb_meter_reading WHERE location_code = :locationCode AND reading_id = :readingId
    `, { locationCode, readingId }))[0] || null,

    getReadingByDate: async (locationCode, readingDate) => (await select(`
        SELECT ${READING_COLS} FROM t_eb_meter_reading WHERE location_code = :locationCode AND reading_date = :readingDate
    `, { locationCode, readingDate }))[0] || null,

    // The readings either side of a date (other than the reading being edited), to check the new one fits.
    getNeighbours: async (locationCode, readingDate, excludeId) => {
        const [prev] = await select(`
            SELECT ${READING_COLS} FROM t_eb_meter_reading
            WHERE location_code = :locationCode AND reading_date < :readingDate AND reading_id <> :excludeId
            ORDER BY reading_date DESC LIMIT 1
        `, { locationCode, readingDate, excludeId: excludeId || 0 });
        const [next] = await select(`
            SELECT ${READING_COLS} FROM t_eb_meter_reading
            WHERE location_code = :locationCode AND reading_date > :readingDate AND reading_id <> :excludeId
            ORDER BY reading_date LIMIT 1
        `, { locationCode, readingDate, excludeId: excludeId || 0 });
        return { prev: prev || null, next: next || null };
    },

    getLastReading: async (locationCode) => (await select(`
        SELECT ${READING_COLS} FROM t_eb_meter_reading WHERE location_code = :locationCode
        ORDER BY reading_date DESC LIMIT 1
    `, { locationCode }))[0] || null,

    insertReading: (locationCode, d, user) => run(`
        INSERT INTO t_eb_meter_reading
            (location_code, reading_date, reading_time, main_reading, sub_reading, remarks, created_by, updated_by, creation_date, updation_date)
        VALUES (:locationCode, :reading_date, :reading_time, :main_reading, :sub_reading, :remarks, :user, :user, NOW(), NOW())
    `, { locationCode, ...d, user }, QueryTypes.INSERT),

    updateReading: (locationCode, readingId, d, user) => run(`
        UPDATE t_eb_meter_reading
        SET reading_date = :reading_date, reading_time = :reading_time, main_reading = :main_reading,
            sub_reading = :sub_reading, remarks = :remarks, updated_by = :user, updation_date = NOW()
        WHERE location_code = :locationCode AND reading_id = :readingId
    `, { locationCode, readingId, ...d, user }, QueryTypes.UPDATE),

    deleteReading: (locationCode, readingId) => run(`
        DELETE FROM t_eb_meter_reading WHERE location_code = :locationCode AND reading_id = :readingId
    `, { locationCode, readingId }, QueryTypes.DELETE),

    // Every reading from a few days before the first statement to after the last one (for the reconciliation).
    getReadingsBetween: (locationCode, fromDate, toDate) => select(`
        SELECT ${READING_COLS} FROM t_eb_meter_reading
        WHERE location_code = :locationCode AND reading_date BETWEEN :fromDate AND :toDate
        ORDER BY reading_date
    `, { locationCode, fromDate, toDate }),

    // ── Distributor statements ──
    getStatements: (locationCode, fromDate, toDate) => select(`
        SELECT ${REIMB_COLS} FROM t_eb_reimbursement
        WHERE location_code = :locationCode AND period_to >= :fromDate AND period_from <= :toDate
        ORDER BY period_from DESC, reimb_id DESC
    `, { locationCode, fromDate, toDate }),

    // The statement just before each one shown, to check the readings carry on.
    getStatementBefore: async (locationCode, periodFrom) => (await select(`
        SELECT ${REIMB_COLS} FROM t_eb_reimbursement
        WHERE location_code = :locationCode AND period_from < :periodFrom
        ORDER BY period_from DESC LIMIT 1
    `, { locationCode, periodFrom }))[0] || null,

    getStatement: async (locationCode, reimbId) => (await select(`
        SELECT ${REIMB_COLS} FROM t_eb_reimbursement WHERE location_code = :locationCode AND reimb_id = :reimbId
    `, { locationCode, reimbId }))[0] || null,

    findStatementByBillNo: async (locationCode, billNo) => (await select(`
        SELECT reimb_id FROM t_eb_reimbursement WHERE location_code = :locationCode AND bill_no = :billNo
    `, { locationCode, billNo }))[0] || null,

    insertStatement: async (locationCode, d, user) => {
        const [id] = await run(`
            INSERT INTO t_eb_reimbursement
                (location_code, bill_no, bill_date, period_from, period_to, prev_reading, present_reading, billed_units,
                 contracted_load_kw, energy_charges, fixed_charges, penalty, tax_amount, total_amount,
                 received_date, received_amount, remarks, created_by, updated_by, creation_date, updation_date)
            VALUES (:locationCode, :bill_no, :bill_date, :period_from, :period_to, :prev_reading, :present_reading, :billed_units,
                 :contracted_load_kw, :energy_charges, :fixed_charges, :penalty, :tax_amount, :total_amount,
                 :received_date, :received_amount, :remarks, :user, :user, NOW(), NOW())
        `, { locationCode, ...d, user }, QueryTypes.INSERT);
        return id;
    },

    updateStatement: (locationCode, reimbId, d, user) => run(`
        UPDATE t_eb_reimbursement
        SET bill_no = :bill_no, bill_date = :bill_date, period_from = :period_from, period_to = :period_to,
            prev_reading = :prev_reading, present_reading = :present_reading, billed_units = :billed_units,
            contracted_load_kw = :contracted_load_kw, energy_charges = :energy_charges, fixed_charges = :fixed_charges,
            penalty = :penalty, tax_amount = :tax_amount, total_amount = :total_amount,
            received_date = :received_date, received_amount = :received_amount, remarks = :remarks,
            updated_by = :user, updation_date = NOW()
        WHERE location_code = :locationCode AND reimb_id = :reimbId
    `, { locationCode, reimbId, ...d, user }, QueryTypes.UPDATE),

    deleteStatement: (locationCode, reimbId) => run(`
        DELETE FROM t_eb_reimbursement WHERE location_code = :locationCode AND reimb_id = :reimbId
    `, { locationCode, reimbId }, QueryTypes.DELETE),
};

module.exports = EbMeterDao;
