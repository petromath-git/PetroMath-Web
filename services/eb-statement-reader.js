// services/eb-statement-reader.js — reads Adani's "Electricity Bill for CNG Facility" PDF
// (tkt #544, MME) so the CNG Statement form fills itself.
//
// The statement is a one-page table. Its text comes out in one of two shapes:
//   by label   (OCR of a scan)          "Bill No Muthumani/08 Bill Date 1/12/2026 ... Previous Reading (kWh) 1335 ..."
//   by column  (a scanner's text layer)  every label first, then the values in the same order:
//              <name> <consumer no> <bill no> <bill date> <from-to> <prev> <present> <units> <load>
//              [Amount] <energy> <fixed> <tax> [<penalty>] <total>
// Both are tried and the fuller result is kept. A blank cell (usually the excess-demand
// penalty) leaves no value at all, so in the column shape the charges are placed by their
// arithmetic, not only by position. Whatever is read, the user checks it before saving.
const { extractText } = require('./invoice-parser-service');

const round2 = (n) => Math.round(n * 100) / 100;
const close = (a, b, tol) => Math.abs(a - b) <= tol;
const DATE = String.raw`(\d{1,2})\s*[\/.\-]\s*(\d{1,2})\s*[\/.\-]\s*(\d{4}|\d{2})`;
const NUM = String.raw`(\d[\d,]*(?:\.\d+)?)`;

function isoDate(d, m, y) {
    d = Number(d); m = Number(m); y = Number(y);
    if (y < 100) y += 2000;
    if (!(d >= 1 && d <= 31 && m >= 1 && m <= 12 && y >= 2000 && y <= 2099)) return null;
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCDate() !== d) return null;   // 31/11 and the like
    return dt.toISOString().substring(0, 10);
}

const toNum = (s) => Number(String(s).replace(/,/g, ''));
const NUM_TOKEN = /^\d[\d,]*(\.\d+)?$/;
// words that may sit between the values without ending them
const FILLER = /^(amount|rs\.?|inr|₹|\||:|-)$/i;

const FIELD_NAMES = ['bill_no', 'bill_date', 'period_from', 'period_to', 'prev_reading', 'present_reading',
    'billed_units', 'contracted_load_kw', 'energy_charges', 'fixed_charges', 'penalty', 'tax_amount', 'total_amount'];
const countFields = (f) => FIELD_NAMES.filter(k => f[k] != null).length;

function readPeriod(text) {
    const m = new RegExp(`${DATE}\\s*(?:-|–|to)\\s*${DATE}`, 'i').exec(text);
    if (!m) return null;
    return { index: m.index, end: m.index + m[0].length, from: isoDate(m[1], m[2], m[3]), to: isoDate(m[4], m[5], m[6]) };
}

function taxPercent(text) {
    const m = /tax\s*@\s*(\d+(?:\.\d+)?)\s*%/i.exec(text);
    return m ? Number(m[1]) : 5;
}

// "Label value" pairs, as OCR of a scan reads the table.
function readByLabel(text) {
    const f = {};
    // a label, an optional unit / separator, then the value; OCR sometimes puts a stray "-" before it
    const val = (labelRe) => {
        const m = new RegExp(`${labelRe}\\s*(?:\\((?:kwh|kw)\\))?\\s*[:\\-–]?\\s*${NUM}`, 'i').exec(text);
        return m ? toNum(m[1]) : null;
    };
    const billNo = /bill\s*no\.?\s*[:\-]?\s*([A-Za-z][A-Za-z.&\-]*\s*\/\s*\d{1,6})\b/i.exec(text);
    if (billNo) f.bill_no = billNo[1].replace(/\s+/g, '');
    const billDate = new RegExp(`bill\\s*date\\s*[:\\-]?\\s*${DATE}`, 'i').exec(text);
    if (billDate) f.bill_date = isoDate(billDate[1], billDate[2], billDate[3]);
    const period = new RegExp(`billing\\s*period\\s*[:\\-]?\\s*${DATE}\\s*(?:-|–|to)\\s*${DATE}`, 'i').exec(text);
    if (period) {
        f.period_from = isoDate(period[1], period[2], period[3]);
        f.period_to = isoDate(period[4], period[5], period[6]);
    }
    f.prev_reading = val(String.raw`previous\s*reading`);
    f.present_reading = val(String.raw`present\s*reading`);
    f.billed_units = val(String.raw`billable\s*units?`);
    f.contracted_load_kw = val(String.raw`contracted\s*load`);
    f.energy_charges = val(String.raw`energy\s*charges`);
    f.fixed_charges = val(String.raw`fixed\s*charges(?:\s*for\s*contr(?:acted|\.)?\s*load)?`);
    f.tax_amount = val(String.raw`tax\s*@\s*\d+(?:\.\d+)?\s*%`);
    f.total_amount = val(String.raw`total\s*bill\s*amount`);
    // a blank or "O"-for-zero penalty
    const pen = new RegExp(`penalty\\s*[:\\-]?\\s*(?:${NUM}|[Oo0](?=\\s|$))`, 'i').exec(text);
    if (pen) f.penalty = pen[1] ? toNum(pen[1]) : 0;
    else if (f.total_amount != null) f.penalty = 0;
    Object.keys(f).forEach(k => { if (f[k] == null) delete f[k]; });
    return f;
}

// Every label first, then the values in the same order, as a scanner's text layer reads it.
function readByColumn(text) {
    const f = {};
    const period = readPeriod(text);
    if (!period) return f;
    f.period_from = period.from;
    f.period_to = period.to;

    // Bill date: the last date before the period. Bill No: the "Name/NN" just before that.
    const before = text.substring(0, period.index);
    const dates = [...before.matchAll(new RegExp(DATE, 'g'))];
    let billNoArea = before;
    if (dates.length) {
        const bd = dates[dates.length - 1];
        f.bill_date = isoDate(bd[1], bd[2], bd[3]);
        billNoArea = before.substring(0, bd.index);
    }
    const billNos = [...billNoArea.matchAll(/([A-Za-z][A-Za-z.&\-]*)\s*\/\s*(\d{1,6})\b/g)];
    if (billNos.length) {
        const b = billNos[billNos.length - 1];
        f.bill_no = `${b[1]}/${b[2]}`;
    }

    // The values after the period: readings, units, load, then the charges.
    const nums = [];
    for (const tok of text.substring(period.end).split(' ')) {
        if (NUM_TOKEN.test(tok)) nums.push(toNum(tok));
        else if (FILLER.test(tok) || tok === '') continue;
        else break;
    }
    if (nums.length >= 3) [f.prev_reading, f.present_reading, f.billed_units] = nums;
    if (nums.length >= 4) f.contracted_load_kw = nums[3];

    const charges = nums.slice(4);
    const pct = taxPercent(text);
    // tax is a percent of the charges before it (with or without the penalty)
    const taxFits = (tax, base) => base > 0 && close(tax, base * pct / 100, Math.max(2, base * 0.002));
    if (charges.length >= 5) {
        // energy, fixed, then tax and penalty (in either order), total
        const [e, fx, a, b, total] = charges;
        let tax = a, penalty = b;
        if (!taxFits(a, e + fx + b) && taxFits(b, e + fx + a)) { tax = b; penalty = a; }
        Object.assign(f, { energy_charges: e, fixed_charges: fx, tax_amount: tax, penalty, total_amount: total });
    } else if (charges.length === 4) {
        // the penalty cell was blank
        const [e, fx, tax, total] = charges;
        Object.assign(f, { energy_charges: e, fixed_charges: fx, tax_amount: tax, penalty: 0, total_amount: total });
    } else if (charges.length === 3) {
        Object.assign(f, { energy_charges: charges[0], fixed_charges: charges[1], total_amount: charges[2] });
    } else if (charges.length) {
        f.energy_charges = charges[0];
        if (charges.length === 2) f.fixed_charges = charges[1];
    }
    return f;
}

function parseStatementText(rawText) {
    const text = String(rawText || '').replace(/\s+/g, ' ').trim();
    if (!/electricity\s*bill\s*for\s*cng/i.test(text) && !/adani/i.test(text)) {
        return { error: "This doesn't look like Adani's \"Electricity Bill for CNG Facility\". Enter the figures by hand." };
    }

    const byLabel = readByLabel(text), byColumn = readByColumn(text);
    const [main, other] = countFields(byLabel) >= countFields(byColumn) ? [byLabel, byColumn] : [byColumn, byLabel];
    const fields = { ...other, ...main };
    if (!countFields(fields)) return { error: 'Could not read the statement. Enter the figures by hand.' };

    const warnings = [];
    if (fields.prev_reading != null && fields.present_reading != null && fields.billed_units != null
        && !close(fields.present_reading - fields.prev_reading, fields.billed_units, 1)) {
        warnings.push(`Present − previous (${round2(fields.present_reading - fields.prev_reading)}) is not the ${fields.billed_units} units printed: check the readings.`);
    }
    if (fields.total_amount != null && fields.energy_charges != null && fields.tax_amount != null) {
        const sum = round2(fields.energy_charges + (fields.fixed_charges || 0) + (fields.penalty || 0) + fields.tax_amount);
        // the statement rounds each figure to the rupee, so a rupee or two either way is normal
        if (!close(sum, fields.total_amount, 2)) {
            warnings.push(`Charges + tax add up to ₹${sum}, not the ₹${fields.total_amount} total printed: check the charges.`);
        }
    }
    if (fields.period_from && fields.period_to && fields.period_to < fields.period_from) {
        warnings.push('The billing period reads backwards: check the dates.');
    }
    const labels = {
        bill_no: 'Bill No', bill_date: 'Bill date', period_from: 'Period from', period_to: 'Period to',
        prev_reading: 'Previous reading', present_reading: 'Present reading', billed_units: 'Units',
        energy_charges: 'Energy charges', tax_amount: 'Tax', total_amount: 'Total bill amount',
    };
    const missing = Object.keys(labels).filter(k => fields[k] == null).map(k => labels[k]);
    if (missing.length) warnings.push(`Not read from the PDF: ${missing.join(', ')}.`);

    const out = {};
    FIELD_NAMES.forEach(k => { if (fields[k] != null) out[k] = fields[k]; });
    return { fields: out, warnings };
}

// buffer: the uploaded PDF. Returns { fields, warnings } or { error }.
async function readStatementPdf(buffer) {
    let text;
    try {
        text = await extractText(buffer);
    } catch (err) {
        console.error('EB statement PDF read error:', err.message);
        return { error: 'Could not read the PDF. Enter the figures by hand.' };
    }
    if (!text || !text.trim()) return { error: 'No text found in the PDF. Enter the figures by hand.' };
    return parseStatementText(text);
}

module.exports = { readStatementPdf, parseStatementText };
