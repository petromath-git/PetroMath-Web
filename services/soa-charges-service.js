// services/soa-charges-service.js — SOA Charges report (tkt #523).
//
// Charges: the debits on the oil company account that are not product purchases or TDS, by ledger.
// LFR check: for an oil company that debits the license fee per load (on the day of the fuel
// invoice), each fuel invoice in Tank Receipts is paired with
//   - its invoice debit on the SOA (same amount, nearest date within SOA_DAYS), and
//   - its LFR debit (same day first, then the nearest within LFR_DAYS).
// An LFR debit left over is a load charged by the oil company that is not in Tank Receipts.
const SoaChargesDao = require('../dao/soa-charges-dao');

const SOA_DAYS = 5;
const LFR_DAYS = 3;

const dayNo = (iso) => Math.round(Date.parse(`${iso}T00:00:00Z`) / 86400000);
const isoAddDays = (iso, n) => new Date((dayNo(iso) + n) * 86400000).toISOString().slice(0, 10);

async function getAccounts(locationCode) {
    return SoaChargesDao.getAccounts(locationCode);
}

// IOCL charges LFR once a month on one invoice (checked in IOCL Invoices > LFR Check), not per load.
const isIocl = (accounts) => accounts.some(a => /INDIAN\s*OIL/i.test(String(a.supplier_name || '')));

// Charges tab: rows (newest first) and a summary per ledger (largest first).
async function getCharges(accounts, fromDate, toDate) {
    const bankIds = accounts.map(a => a.bank_id);
    const [rows, untagged] = await Promise.all([
        SoaChargesDao.getCharges(bankIds, fromDate, toDate),
        SoaChargesDao.countUntagged(bankIds, fromDate, toDate),
    ]);
    const byLedger = new Map();
    rows.forEach(r => {
        r.debit_amount = Number(r.debit_amount);
        const s = byLedger.get(r.ledger_name) || { ledger_name: r.ledger_name, count: 0, amount: 0 };
        s.count++;
        s.amount += r.debit_amount;
        byLedger.set(r.ledger_name, s);
    });
    const summary = Array.from(byLedger.values()).sort((a, b) => b.amount - a.amount);
    // a stable key per ledger for the tile filter
    summary.forEach((s, i) => { s.key = `L${i}`; });
    const keyOf = new Map(summary.map(s => [s.ledger_name, s.key]));
    rows.forEach(r => { r.key = keyOf.get(r.ledger_name); });
    const total = summary.reduce((t, s) => t + s.amount, 0);
    return { rows, summary, total, untagged };
}

// Pairs each item of `items` (sorted) with the nearest free candidate within `days` days that
// `fits`; same day first for every item, only then the wider window. Returns Map(item -> candidate).
function pairByDate(items, itemDate, candidates, candDate, days, fits, prefer) {
    const used = new Set();
    const out = new Map();
    for (const window of [0, days]) {
        for (const it of items) {
            if (out.has(it)) continue;
            const d = dayNo(itemDate(it));
            let best = null, bestDiff = null;
            for (const c of candidates) {
                if (used.has(c) || !fits(it, c)) continue;
                const diff = Math.abs(dayNo(candDate(c)) - d);
                if (diff > window) continue;
                if (best === null || diff < bestDiff || (diff === bestDiff && prefer(c, best) < 0)) { best = c; bestDiff = diff; }
            }
            if (best) { used.add(best); out.set(it, best); }
        }
    }
    return out;
}

// LFR Check tab.
async function getLfrCheck(locationCode, accounts, fromDate, toDate) {
    const bankIds = accounts.map(a => a.bank_id);
    const supplierIds = Array.from(new Set(accounts.map(a => a.supplier_id).filter(Boolean)));
    if (!supplierIds.length) return { receipts: [], strayLfr: [], totals: null, noSupplier: true };

    // a little either side, so a receipt at the edge of the period still finds its debits
    const [tank, lfr, purchases] = await Promise.all([
        SoaChargesDao.getTankInvoices(locationCode, supplierIds, fromDate, toDate),
        SoaChargesDao.getLfrDebits(bankIds, isoAddDays(fromDate, -LFR_DAYS), isoAddDays(toDate, LFR_DAYS)),
        SoaChargesDao.getPurchaseDebits(bankIds, isoAddDays(fromDate, -SOA_DAYS), isoAddDays(toDate, SOA_DAYS)),
    ]);
    tank.forEach(t => { t.kl = Number(t.kl || 0); t.total_invoice_amount = Number(t.total_invoice_amount || 0); });
    lfr.forEach(l => { l.debit_amount = Number(l.debit_amount); });
    purchases.forEach(p => { p.debit_amount = Number(p.debit_amount); });

    // bigger loads first on a day, so on a day with two loads the bigger one takes the bigger LFR
    const ordered = tank.slice().sort((a, b) => a.invoice_date.localeCompare(b.invoice_date) || b.kl - a.kl);
    const soaOf = pairByDate(ordered, t => t.invoice_date, purchases, p => p.trans_date, SOA_DAYS,
        (t, p) => Math.abs(p.debit_amount - t.total_invoice_amount) < 1, () => 0);
    const lfrOf = pairByDate(ordered, t => t.invoice_date, lfr, l => l.trans_date, LFR_DAYS,
        () => true, (a, b) => b.debit_amount - a.debit_amount);

    const receipts = tank.map(t => {
        const soa = soaOf.get(t) || null;
        const l = lfrOf.get(t) || null;
        return { ...t, soa, lfr: l, per_kl: l && t.kl ? l.debit_amount / t.kl : null,
            status: !l ? 'NO_LFR' : (!soa ? 'NO_SOA' : 'OK') };
    }).reverse();   // newest first

    // LFR debits in the period that no Tank Receipt took: a load not entered in Tank Receipts?
    const taken = new Set(Array.from(lfrOf.values()));
    const strayLfr = lfr.filter(l => !taken.has(l) && l.trans_date >= fromDate && l.trans_date <= toDate).reverse();

    const withLfr = receipts.filter(r => r.lfr);
    const kl = withLfr.reduce((s, r) => s + r.kl, 0);
    const lfrAmount = withLfr.reduce((s, r) => s + r.lfr.debit_amount, 0);
    const totals = {
        receipts: receipts.length, withLfr: withLfr.length,
        noLfr: receipts.filter(r => r.status === 'NO_LFR').length,
        noSoa: receipts.filter(r => !r.soa).length,
        stray: strayLfr.length, strayAmount: strayLfr.reduce((s, l) => s + l.debit_amount, 0),
        lfrAmount, kl, perKl: kl ? lfrAmount / kl : null,
    };
    return { receipts, strayLfr, totals, lfrDays: LFR_DAYS, soaDays: SOA_DAYS };
}

module.exports = { getAccounts, isIocl, getCharges, getLfrCheck, pairByDate };
