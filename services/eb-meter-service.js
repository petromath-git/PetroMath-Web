// services/eb-meter-service.js — EB Meter Readings (tkt #544, MME).
//
// The bunk's TNPDCL connection also powers the gas distributor's CNG equipment. A submeter on
// the CNG panel measures what that equipment uses; the distributor pays the bunk back for it once
// per TNPDCL billing period, on its own statement (readings, units, energy + fixed charges, tax).
//
//   daily view     each day's units on the main meter, on the CNG submeter, and the rest (the bunk's own)
//   reconciliation each statement against our own submeter readings for the same period: units,
//                  the statement's own arithmetic, readings carried on from the last statement,
//                  and how much of it has been received
const dateFormat = require('dateformat');
const EbMeterDao = require('../dao/eb-meter-dao');

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const num = (v) => (v == null || v === '' ? null : Number(v));
const DAY_MS = 86400000;
const toDate = (iso) => new Date(`${iso}T00:00:00Z`);
const isoAdd = (iso, days) => new Date(toDate(iso).getTime() + days * DAY_MS).toISOString().substring(0, 10);
const daysBetween = (a, b) => Math.round((toDate(b) - toDate(a)) / DAY_MS);

// Our reading used for a statement's opening / closing reading may be this many days off
// the statement's date (readings are not always taken every day).
const MATCH_DAYS = 3;
// Units on the statement may differ from our submeter by this much before it is flagged
// (the readings are taken at different times of the day).
const UNITS_TOLERANCE_PCT = 1;
const UNITS_TOLERANCE_MIN = 5;

// Each reading with the units since the reading before it.
function buildDaily(readings, fromDate) {
    const rows = [];
    let prev = null;
    for (const r of readings) {
        const main = Number(r.main_reading), sub = Number(r.sub_reading);
        if (r.reading_date >= fromDate) {
            const row = { ...r, main_reading: main, sub_reading: sub, main_units: null, sub_units: null, own_units: null, days: null, flags: [] };
            if (prev) {
                row.days = daysBetween(prev.reading_date, r.reading_date);
                row.main_units = round2(main - prev.main_reading);
                row.sub_units = round2(sub - prev.sub_reading);
                row.own_units = round2(row.main_units - row.sub_units);
                if (row.main_units < 0) row.flags.push('Main meter reading is lower than the previous one');
                if (row.sub_units < 0) row.flags.push('CNG submeter reading is lower than the previous one');
                if (row.main_units >= 0 && row.sub_units > row.main_units) row.flags.push('CNG used more than the main meter recorded');
            }
            rows.push(row);
        }
        prev = { reading_date: r.reading_date, main_reading: main, sub_reading: sub };
    }
    const counted = rows.filter(r => r.main_units != null);
    const totals = {
        readings: rows.length,
        main_units: round2(counted.reduce((s, r) => s + r.main_units, 0)),
        sub_units: round2(counted.reduce((s, r) => s + r.sub_units, 0)),
        own_units: round2(counted.reduce((s, r) => s + r.own_units, 0)),
        flagged: rows.filter(r => r.flags.length).length,
    };
    totals.cng_share = totals.main_units > 0 ? round2(totals.sub_units / totals.main_units * 100) : null;
    return { rows: rows.reverse(), totals };   // newest first
}

// The reading nearest to a date, within MATCH_DAYS (on the day wins; then the earlier day on a tie).
function nearestReading(readings, iso) {
    let best = null, bestGap = null;
    for (const r of readings) {
        const gap = Math.abs(daysBetween(iso, r.reading_date));
        if (gap > MATCH_DAYS) continue;
        if (best == null || gap < bestGap || (gap === bestGap && r.reading_date < best.reading_date)) {
            best = r; bestGap = gap;
        }
    }
    return best;
}

// Main-meter units between two of our readings (for the CNG share of the bill period).
function unitsBetween(start, end, field) {
    if (!start || !end) return null;
    return round2(Number(end[field]) - Number(start[field]));
}

function reconcileStatement(s, readings, previous) {
    const st = {
        ...s,
        prev_reading: Number(s.prev_reading), present_reading: Number(s.present_reading),
        billed_units: Number(s.billed_units), contracted_load_kw: num(s.contracted_load_kw),
        energy_charges: Number(s.energy_charges), fixed_charges: Number(s.fixed_charges),
        penalty: Number(s.penalty), tax_amount: Number(s.tax_amount), total_amount: Number(s.total_amount),
        received_amount: num(s.received_amount),
    };
    const checks = [];   // { level: 'danger'|'warning'|'ok', text }

    // The statement's own readings and arithmetic
    const readingUnits = round2(st.present_reading - st.prev_reading);
    if (Math.abs(readingUnits - st.billed_units) > 0.5) {
        checks.push({ level: 'warning', text: `Units on the statement (${st.billed_units}) are not present − previous reading (${readingUnits}).` });
    }
    const subTotal = round2(st.energy_charges + st.fixed_charges + st.penalty);
    st.tax_pct = subTotal > 0 ? round2(st.tax_amount / subTotal * 100) : null;
    const computedTotal = round2(subTotal + st.tax_amount);
    if (Math.abs(computedTotal - st.total_amount) > 1) {
        checks.push({ level: 'warning', text: `Charges + tax add up to ₹${computedTotal.toLocaleString('en-IN')}, but the statement total is ₹${st.total_amount.toLocaleString('en-IN')}.` });
    }
    st.rate = st.billed_units > 0 ? round2(st.energy_charges / st.billed_units) : null;

    // Carried on from the last statement
    if (previous) {
        const gap = daysBetween(previous.period_to, st.period_from);
        if (gap > 1) checks.push({ level: 'warning', text: `${gap - 1} day(s) between the last statement (${previous.bill_no}, to ${fmt(previous.period_to)}) and this one are not on any statement.` });
        if (gap < 1) checks.push({ level: 'warning', text: `This period overlaps the last statement (${previous.bill_no}, to ${fmt(previous.period_to)}).` });
        const prevPresent = Number(previous.present_reading);
        if (Math.abs(prevPresent - st.prev_reading) > 0.5) {
            const missed = round2(st.prev_reading - prevPresent);
            checks.push({
                level: missed > 0 ? 'danger' : 'warning',
                text: `Previous reading ${st.prev_reading} is not the last statement's present reading ${prevPresent}`
                    + (missed > 0 ? ` — ${missed} units between them are on neither statement.` : '.'),
            });
        }
    }

    // Our own submeter for the same period: opening on the first day, closing the day after the last
    const ourStart = nearestReading(readings, st.period_from);
    const ourEnd = nearestReading(readings, isoAdd(st.period_to, 1));
    st.our = { start: ourStart, end: ourEnd, units: null, main_units: null, diff: null, share: null };
    if (ourStart && ourEnd && ourEnd.reading_date > ourStart.reading_date) {
        st.our.units = unitsBetween(ourStart, ourEnd, 'sub_reading');
        st.our.main_units = unitsBetween(ourStart, ourEnd, 'main_reading');
        st.our.share = st.our.main_units > 0 ? round2(st.our.units / st.our.main_units * 100) : null;
        st.our.diff = round2(st.billed_units - st.our.units);
        const tolerance = Math.max(UNITS_TOLERANCE_MIN, st.our.units * UNITS_TOLERANCE_PCT / 100);
        if (st.our.diff < -tolerance) {
            const lost = st.rate ? round2(-st.our.diff * st.rate) : null;
            checks.push({ level: 'danger', text: `Our submeter shows ${st.our.units} units, ${-st.our.diff} more than the statement`
                + (lost ? ` — about ₹${lost.toLocaleString('en-IN')} of energy charges not claimed.` : '.') });
        } else if (st.our.diff > tolerance) {
            checks.push({ level: 'warning', text: `The statement has ${st.our.diff} units more than our submeter (${st.our.units}). Check the readings.` });
        } else {
            checks.push({ level: 'ok', text: `Units match our submeter (${st.our.units}).` });
        }
    } else {
        checks.push({ level: 'warning', text: `No reading of ours within ${MATCH_DAYS} days of ${!ourStart ? fmt(st.period_from) : fmt(isoAdd(st.period_to, 1))}, so the units can't be checked.` });
    }
    // The statement's readings against ours on the same days
    if (ourStart) st.our.start_diff = round2(st.prev_reading - Number(ourStart.sub_reading));
    if (ourEnd) st.our.end_diff = round2(st.present_reading - Number(ourEnd.sub_reading));

    // Received
    st.balance = round2(st.total_amount - (st.received_amount || 0));
    if (st.received_amount == null) {
        st.payment = 'PENDING';
        const age = daysBetween(st.bill_date, dateFormat(new Date(), 'yyyy-mm-dd'));
        if (age > 30) checks.push({ level: 'danger', text: `Not received ${age} days after the bill date.` });
    } else if (st.balance > 1) {
        st.payment = 'SHORT';
        checks.push({ level: 'danger', text: `Received ₹${st.received_amount.toLocaleString('en-IN')}, ₹${st.balance.toLocaleString('en-IN')} short of the statement.` });
    } else {
        st.payment = 'RECEIVED';
    }

    st.checks = checks;
    st.status = checks.some(c => c.level === 'danger') ? 'danger' : checks.some(c => c.level === 'warning') ? 'warning' : 'ok';
    return st;
}

function fmt(iso) {
    return iso ? dateFormat(`${iso}T00:00:00`, 'dd-mmm-yyyy') : '';
}

const EbMeterService = {
    MATCH_DAYS,
    isoAdd,

    getDaily: async (locationCode, fromDate, toDate) => {
        const readings = await EbMeterDao.getReadings(locationCode, fromDate, toDate);
        return buildDaily(readings, fromDate);
    },

    // Statements overlapping the period, each checked against our readings and the statement before it.
    getReconciliation: async (locationCode, fromDate, toDate) => {
        const statements = await EbMeterDao.getStatements(locationCode, fromDate, toDate);   // newest first
        if (!statements.length) return { statements: [], totals: null };
        const first = statements[statements.length - 1].period_from;
        const last = statements[0].period_to;
        const readings = await EbMeterDao.getReadingsBetween(locationCode, isoAdd(first, -MATCH_DAYS), isoAdd(last, MATCH_DAYS + 1));
        const before = await EbMeterDao.getStatementBefore(locationCode, first);

        const out = [];
        for (let i = 0; i < statements.length; i++) {
            const previous = i + 1 < statements.length ? statements[i + 1] : before;
            out.push(reconcileStatement(statements[i], readings, previous));
        }
        const totals = {
            billed_units: round2(out.reduce((s, r) => s + r.billed_units, 0)),
            our_units: round2(out.reduce((s, r) => s + (r.our.units || 0), 0)),
            total_amount: round2(out.reduce((s, r) => s + r.total_amount, 0)),
            received: round2(out.reduce((s, r) => s + (r.received_amount || 0), 0)),
            flagged: out.filter(r => r.status === 'danger').length,
        };
        totals.balance = round2(totals.total_amount - totals.received);
        return { statements: out, totals };
    },
};

module.exports = EbMeterService;
