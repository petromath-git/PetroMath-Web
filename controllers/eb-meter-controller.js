// controllers/eb-meter-controller.js — EB Meter Readings (/eb-meter), tkt #544 (MME).
//
// Tabs:
//   readings    daily entry of the main EB meter and the CNG submeter, with each day's units
//   statements  the gas distributor's reimbursement statements (with the signed copy attached)
//   recon       each statement checked against our submeter readings and what was received
const dateFormat = require('dateformat');
const gstUtils = require('../utils/gst-utils');
const EbMeterDao = require('../dao/eb-meter-dao');
const EbMeterService = require('../services/eb-meter-service');
const EbStatementReader = require('../services/eb-statement-reader');
const DocumentStoreDao = require('../dao/document-store-dao');
const attachmentUpload = require('../utils/attachment-upload');

const ATTACHMENT_ENTITY = 'EB_REIMBURSEMENT';
const ATTACHMENT_MAX_FILES = 1;
const ATTACHMENT_COUNT_ERROR = 'Attach one file (the signed statement)';
const TABS = [['readings', 'Daily Readings'], ['statements', 'CNG Statements'], ['recon', 'Reconciliation']];

const isIsoDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
const fmtAmt = (n) => Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtNum = (n, dp = 1) => (n == null ? '' : Number(n).toLocaleString('en-IN', { minimumFractionDigits: dp, maximumFractionDigits: dp }));
const fmtDate = (d) => d ? dateFormat(`${String(d).substring(0, 10)}T00:00:00`, 'dd-mmm-yyyy') : '';
const today = () => dateFormat(new Date(), 'yyyy-mm-dd');
const clean = (v) => {
    const s = String(v == null ? '' : v).trim().replace(/\s+/g, ' ');
    return s === '' ? null : s;
};
// A number from the form; '' -> null, anything not a number -> NaN
const numOrNull = (v) => {
    const s = String(v == null ? '' : v).trim().replace(/,/g, '');
    return s === '' ? null : Number(s);
};

function fyRange(d) {
    const fy = gstUtils.getFinancialYear(d || new Date());
    const start = Number(fy.split('-')[0]);
    return { from: `${start}-04-01`, to: `${start + 1}-03-31` };
}

function defaultPeriod(tab) {
    if (tab === 'readings') {
        const t = new Date();
        return { from: dateFormat(new Date(t.getFullYear(), t.getMonth() - 1, 1), 'yyyy-mm-dd'), to: today() };
    }
    return fyRange(new Date());
}

const userName = (req) => req.user.User_Name;
const loc = (req) => req.user.location_code;

function validateReading(body) {
    const d = {
        reading_date: clean(body.reading_date),
        reading_time: clean(body.reading_time),
        main_reading: numOrNull(body.main_reading),
        sub_reading: numOrNull(body.sub_reading),
        remarks: clean(body.remarks),
    };
    if (!isIsoDate(d.reading_date)) return { error: 'Reading date is required.' };
    if (d.reading_date > today()) return { error: 'Reading date cannot be in the future.' };
    if (d.reading_time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(d.reading_time)) return { error: 'Time must be HH:MM.' };
    if (d.main_reading == null || !(d.main_reading >= 0)) return { error: 'Main EB meter reading is required (a number).' };
    if (d.sub_reading == null || !(d.sub_reading >= 0)) return { error: 'CNG submeter reading is required (a number).' };
    if (d.main_reading > 9999999999 || d.sub_reading > 9999999999) return { error: 'Reading is too large.' };
    if (d.remarks && d.remarks.length > 255) return { error: 'Remarks must be 255 characters or less.' };
    d.main_reading = Math.round(d.main_reading * 100) / 100;
    d.sub_reading = Math.round(d.sub_reading * 100) / 100;
    return { data: d };
}

// A reading lower than the one before (or higher than the one after) is usually a typing
// mistake, but can be a meter change: ask before saving it.
async function readingWarnings(locationCode, d, excludeId) {
    const { prev, next } = await EbMeterDao.getNeighbours(locationCode, d.reading_date, excludeId);
    const w = [];
    if (prev) {
        if (d.main_reading < Number(prev.main_reading)) w.push(`Main reading ${d.main_reading} is lower than ${prev.main_reading} on ${fmtDate(prev.reading_date)}.`);
        if (d.sub_reading < Number(prev.sub_reading)) w.push(`CNG reading ${d.sub_reading} is lower than ${prev.sub_reading} on ${fmtDate(prev.reading_date)}.`);
        const mainUnits = d.main_reading - Number(prev.main_reading), subUnits = d.sub_reading - Number(prev.sub_reading);
        if (mainUnits >= 0 && subUnits > mainUnits) w.push(`CNG used ${subUnits.toFixed(1)} units since ${fmtDate(prev.reading_date)}, more than the main meter's ${mainUnits.toFixed(1)}.`);
    }
    if (next) {
        if (d.main_reading > Number(next.main_reading)) w.push(`Main reading ${d.main_reading} is higher than ${next.main_reading} on ${fmtDate(next.reading_date)}.`);
        if (d.sub_reading > Number(next.sub_reading)) w.push(`CNG reading ${d.sub_reading} is higher than ${next.sub_reading} on ${fmtDate(next.reading_date)}.`);
    }
    return w;
}

function validateStatement(body) {
    const d = {
        bill_no: clean(body.bill_no),
        bill_date: clean(body.bill_date),
        period_from: clean(body.period_from),
        period_to: clean(body.period_to),
        prev_reading: numOrNull(body.prev_reading),
        present_reading: numOrNull(body.present_reading),
        billed_units: numOrNull(body.billed_units),
        contracted_load_kw: numOrNull(body.contracted_load_kw),
        energy_charges: numOrNull(body.energy_charges) || 0,
        fixed_charges: numOrNull(body.fixed_charges) || 0,
        penalty: numOrNull(body.penalty) || 0,
        tax_amount: numOrNull(body.tax_amount) || 0,
        total_amount: numOrNull(body.total_amount),
        received_date: clean(body.received_date),
        received_amount: numOrNull(body.received_amount),
        remarks: clean(body.remarks),
    };
    if (!d.bill_no) return { error: 'Bill No is required.' };
    if (d.bill_no.length > 50) return { error: 'Bill No must be 50 characters or less.' };
    if (!isIsoDate(d.bill_date)) return { error: 'Bill date is required.' };
    if (!isIsoDate(d.period_from) || !isIsoDate(d.period_to)) return { error: 'Billing period (from and to) is required.' };
    if (d.period_to < d.period_from) return { error: 'Billing period "to" must be on or after "from".' };
    if (d.prev_reading == null || !(d.prev_reading >= 0)) return { error: 'Previous reading is required.' };
    if (d.present_reading == null || !(d.present_reading >= 0)) return { error: 'Present reading is required.' };
    if (d.billed_units == null) d.billed_units = Math.round((d.present_reading - d.prev_reading) * 100) / 100;
    if (!(d.billed_units >= 0)) return { error: 'Total billable units must be zero or more.' };
    for (const k of ['contracted_load_kw', 'energy_charges', 'fixed_charges', 'penalty', 'tax_amount']) {
        if (d[k] != null && !(d[k] >= 0)) return { error: 'Charges must be numbers, zero or more.' };
    }
    if (d.total_amount == null) d.total_amount = Math.round((d.energy_charges + d.fixed_charges + d.penalty + d.tax_amount) * 100) / 100;
    if (!(d.total_amount >= 0)) return { error: 'Total bill amount must be a number.' };
    if (d.received_amount != null && !(d.received_amount >= 0)) return { error: 'Amount received must be a number.' };
    if (d.received_date && !isIsoDate(d.received_date)) return { error: 'Received date is not valid.' };
    if (d.received_amount != null && !d.received_date) return { error: 'Enter the date the amount was received.' };
    if (d.received_date && d.received_amount == null) return { error: 'Enter the amount received.' };
    if (d.remarks && d.remarks.length > 255) return { error: 'Remarks must be 255 characters or less.' };
    return { data: d };
}

async function saveAttachment(req, reimbId, replace) {
    const existing = await DocumentStoreDao.findByEntity(ATTACHMENT_ENTITY, reimbId);
    const upload = attachmentUpload.checkFiles(req, replace ? 0 : existing.length, ATTACHMENT_MAX_FILES, ATTACHMENT_COUNT_ERROR);
    if (upload.error) return upload;
    if (!upload.files.length) return {};
    if (replace) await Promise.all(existing.map(doc => DocumentStoreDao.deleteById(doc.doc_id)));
    const f = upload.files[0];
    await DocumentStoreDao.create({
        entity_type: ATTACHMENT_ENTITY, entity_id: reimbId, doc_category: 'ATTACHMENT',
        file_name: f.file_name, mime_type: f.mime_type, file_size: f.buffer.length, file_data: f.buffer,
        capture_source: req.body.capture_source === 'CAMERA' ? 'CAMERA' : 'UPLOAD',
        location_code: loc(req), created_by: userName(req),
    });
    return {};
}

module.exports = {
    getPage: async (req, res, next) => {
        try {
            const locationCode = loc(req);
            const tab = TABS.some(t => t[0] === req.query.tab) ? req.query.tab : 'readings';
            const def = defaultPeriod(tab);
            let fromDate = isIsoDate(req.query.from) ? req.query.from : def.from;
            let toDate = isIsoDate(req.query.to) ? req.query.to : def.to;
            if (fromDate > toDate) [fromDate, toDate] = [toDate, fromDate];

            const data = { title: 'EB Meter Readings', user: req.user, mobileReady: true, fmtAmt, fmtNum, fmtDate,
                tabs: TABS, tab, fromDate, toDate, today: today(), matchDays: EbMeterService.MATCH_DAYS };

            if (tab === 'readings') {
                const [daily, last] = await Promise.all([
                    EbMeterService.getDaily(locationCode, fromDate, toDate),
                    EbMeterDao.getLastReading(locationCode),
                ]);
                return res.render('eb-meter/home', { ...data, daily, last });
            }
            if (tab === 'statements') {
                const statements = await EbMeterDao.getStatements(locationCode, fromDate, toDate);
                const docs = statements.length
                    ? await DocumentStoreDao.findByEntities(ATTACHMENT_ENTITY, statements.map(s => s.reimb_id)) : [];
                const docBy = {};
                docs.forEach(d => { if (!docBy[d.entity_id]) docBy[d.entity_id] = d; });
                statements.forEach(s => { s.doc = docBy[s.reimb_id] || null; });
                const lastStatement = await EbMeterDao.getStatementBefore(locationCode, '9999-12-31');
                return res.render('eb-meter/home', { ...data, statements, lastStatement });
            }
            const recon = await EbMeterService.getReconciliation(locationCode, fromDate, toDate);
            return res.render('eb-meter/home', { ...data, recon });
        } catch (err) {
            next(err);
        }
    },

    // ── Readings ──
    saveReading: async (req, res) => {
        try {
            const locationCode = loc(req);
            const id = req.params.id ? Number(req.params.id) : null;
            const v = validateReading(req.body);
            if (v.error) return res.status(400).json({ success: false, error: v.error });
            if (id && !(await EbMeterDao.getReading(locationCode, id))) {
                return res.status(404).json({ success: false, error: 'Reading not found.' });
            }
            const same = await EbMeterDao.getReadingByDate(locationCode, v.data.reading_date);
            if (same && same.reading_id !== id) {
                return res.status(400).json({ success: false, error: `There is already a reading for ${fmtDate(v.data.reading_date)}. Edit that one instead.` });
            }
            if (!req.body.confirm) {
                const warnings = await readingWarnings(locationCode, v.data, id);
                if (warnings.length) return res.json({ success: false, needsConfirm: true, warnings });
            }
            if (id) await EbMeterDao.updateReading(locationCode, id, v.data, userName(req));
            else await EbMeterDao.insertReading(locationCode, v.data, userName(req));
            res.json({ success: true });
        } catch (err) {
            console.error('EB meter reading save error:', err);
            res.status(500).json({ success: false, error: 'Could not save the reading.' });
        }
    },

    deleteReading: async (req, res) => {
        try {
            const id = Number(req.params.id);
            if (!(await EbMeterDao.getReading(loc(req), id))) return res.status(404).json({ success: false, error: 'Reading not found.' });
            await EbMeterDao.deleteReading(loc(req), id);
            res.json({ success: true });
        } catch (err) {
            console.error('EB meter reading delete error:', err);
            res.status(500).json({ success: false, error: 'Could not delete the reading.' });
        }
    },

    // ── Statements ──
    saveStatement: async (req, res) => {
        try {
            const locationCode = loc(req);
            const id = req.params.id ? Number(req.params.id) : null;
            if (req.uploadError) return res.status(400).json({ success: false, error: req.uploadError });
            const v = validateStatement(req.body);
            if (v.error) return res.status(400).json({ success: false, error: v.error });
            if (id && !(await EbMeterDao.getStatement(locationCode, id))) {
                return res.status(404).json({ success: false, error: 'Statement not found.' });
            }
            const dup = await EbMeterDao.findStatementByBillNo(locationCode, v.data.bill_no);
            if (dup && dup.reimb_id !== id) {
                return res.status(400).json({ success: false, error: `Bill No ${v.data.bill_no} is already entered.` });
            }
            // check the file before saving the statement, so a bad file saves nothing
            const pre = attachmentUpload.checkFiles(req, 0, ATTACHMENT_MAX_FILES, ATTACHMENT_COUNT_ERROR);
            if (pre.error) return res.status(400).json({ success: false, error: pre.error });

            let reimbId = id;
            if (id) await EbMeterDao.updateStatement(locationCode, id, v.data, userName(req));
            else reimbId = await EbMeterDao.insertStatement(locationCode, v.data, userName(req));
            const att = await saveAttachment(req, reimbId, true);
            if (att.error) return res.status(400).json({ success: false, error: `Statement saved, but the file was not attached: ${att.error}` });
            res.json({ success: true, id: reimbId });
        } catch (err) {
            console.error('EB statement save error:', err);
            res.status(500).json({ success: false, error: 'Could not save the statement.' });
        }
    },

    // Reads Adani's statement PDF and returns its figures for the form; saves nothing.
    readStatementPdf: async (req, res) => {
        try {
            const upload = attachmentUpload.checkFiles(req, 0, ATTACHMENT_MAX_FILES, ATTACHMENT_COUNT_ERROR);
            if (upload.error) return res.status(400).json({ success: false, error: upload.error });
            const f = upload.files[0];
            if (!f) return res.status(400).json({ success: false, error: 'Choose the statement PDF.' });
            if (f.mime_type !== 'application/pdf') {
                return res.json({ success: false, error: 'Only a PDF can be read. A photo is attached as it is: enter the figures by hand.' });
            }
            const result = await EbStatementReader.readStatementPdf(f.buffer);
            if (result.error) return res.json({ success: false, error: result.error });
            res.json({ success: true, fields: result.fields, warnings: result.warnings });
        } catch (err) {
            console.error('EB statement PDF read error:', err);
            res.status(500).json({ success: false, error: 'Could not read the PDF. Enter the figures by hand.' });
        }
    },

    deleteStatement: async (req, res) => {
        try {
            const id = Number(req.params.id);
            if (!(await EbMeterDao.getStatement(loc(req), id))) return res.status(404).json({ success: false, error: 'Statement not found.' });
            const docs = await DocumentStoreDao.findByEntity(ATTACHMENT_ENTITY, id);
            await Promise.all(docs.map(d => DocumentStoreDao.deleteById(d.doc_id)));
            await EbMeterDao.deleteStatement(loc(req), id);
            res.json({ success: true });
        } catch (err) {
            console.error('EB statement delete error:', err);
            res.status(500).json({ success: false, error: 'Could not delete the statement.' });
        }
    },

    // The signed statement, only for a statement of the user's location.
    getAttachment: async (req, res) => {
        try {
            const id = Number(req.params.id);
            if (!(await EbMeterDao.getStatement(loc(req), id))) return res.status(404).send('Not found');
            const doc = await DocumentStoreDao.findById(Number(req.params.docId));
            if (!doc || doc.entity_type !== ATTACHMENT_ENTITY || Number(doc.entity_id) !== id) return res.status(404).send('Not found');
            attachmentUpload.sendDocument(res, doc, req.query.download === '1');
        } catch (err) {
            console.error('EB statement attachment error:', err);
            res.status(500).send('Failed to load the file');
        }
    },

    removeAttachment: async (req, res) => {
        try {
            const id = Number(req.params.id);
            if (!(await EbMeterDao.getStatement(loc(req), id))) return res.status(404).json({ success: false, error: 'Statement not found.' });
            const docs = await DocumentStoreDao.findByEntity(ATTACHMENT_ENTITY, id);
            await Promise.all(docs.map(d => DocumentStoreDao.deleteById(d.doc_id)));
            res.json({ success: true });
        } catch (err) {
            console.error('EB statement attachment remove error:', err);
            res.status(500).json({ success: false, error: 'Could not remove the file.' });
        }
    },
};
