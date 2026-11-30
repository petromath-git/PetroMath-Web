// services/cng-recon-service.js — CNG reconciliation (tkt #508).
//
// IOCL does not weigh CNG at delivery. It bills the bunk every day a fixed quantity (the sale on the 1st
// or the 15th), and every 15 days compares what it billed with what the bunk actually sold: a short
// fall is billed as an extra invoice, an excess is credited as a "CANCELLATION OF INVOICE" document
// (a credit note for the difference, it does not cancel a particular invoice).
//
// This report puts the three side by side, per day and per 15-day cycle (1-15, 16-month end):
//   Sold      = CNG nozzle meters (closing - opening - testing), from the shift closings
//   Billed    = IOCL invoices: SAP statement debits, kg from the invoice PDF (Purchases > CNG Invoices)
//   Credited  = SAP "CANCELLATION OF INVOICE" credits
//   Over/(under) billed = Billed - Credited - Sold; the running total shows whether IOCL's
//   true-ups leave the bunk square.
//
// Which SAP rows are CNG is decided by document number, not by the ledger the row is tagged to:
// staff tag rows by hand and an MS/HSD invoice tagged to the CNG ledger would otherwise count as CNG.
//   - a debit whose number is a CNG invoice PDF                         -> CNG
//   - a debit whose number is another (MS/HSD) invoice                  -> not CNG (listed if tagged CNG)
//   - any other "PRODUCT SUPPLY INVOICE" debit tagged to the CNG ledger -> CNG without a PDF (kg from rate)
//   - a "CANCELLATION OF INVOICE" credit tagged to the CNG ledger, or of the
//     same amount as a CNG invoice of the last 45 days                  -> CNG credit
// Days after the last SAP row of the period use the invoice PDFs, so a statement not yet uploaded
// does not show as under-billing.
const db = require('../db/db-connection');
const { findCngProduct } = require('./cng-invoice-service');

const q = (sql, replacements) =>
    db.sequelize.query(sql, { replacements, type: db.Sequelize.QueryTypes.SELECT });

const r3 = n => Math.round((Number(n) || 0) * 1000) / 1000;
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const ymd = d => {
    if (!d) return null;
    if (typeof d === 'string') return d.slice(0, 10);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const docNo = remarks => {
    const m = String(remarks || '').trim().match(/^(\d{6,})/);
    return m ? m[1] : null;
};

function addDays(dateStr, n) {
    const d = new Date(dateStr + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
}

// '2026-11-03' -> { key: '2026-11-A', from: '2026-11-01', to: '2026-11-15' }
function cycleOf(dateStr) {
    const [y, m, d] = dateStr.split('-').map(Number);
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const mm = String(m).padStart(2, '0');
    return Number(d) <= 15
        ? { key: `${y}-${mm}-A`, from: `${y}-${mm}-01`, to: `${y}-${mm}-15` }
        : { key: `${y}-${mm}-B`, from: `${y}-${mm}-16`, to: `${y}-${mm}-${last}` };
}

async function getReconciliation(locationCode, fromDate, toDate) {
    const product = await findCngProduct(locationCode);
    if (!product) return { product: null };

    // Look back for amount matching of credits and for the rate on the first days.
    const lookFrom = addDays(fromDate, -45);

    const [sales, pdfs, otherInvoices, oilBanks] = await Promise.all([
        q(`SELECT DATE(c.closing_date) AS d,
                  SUM(r.closing_reading - r.opening_reading - IFNULL(r.testing, 0)) AS kg,
                  SUM((r.closing_reading - r.opening_reading - IFNULL(r.testing, 0)) * IFNULL(r.price, 0)) AS amount,
                  SUM(c.closing_status <> 'CLOSED') AS open_shifts
             FROM t_reading r
             JOIN t_closing c ON c.closing_id = r.closing_id
             JOIN m_pump p ON p.pump_id = r.pump_id
            WHERE c.location_code = :loc AND p.location_code = :loc
              AND UPPER(TRIM(p.product_code)) = UPPER(TRIM(:prod))
              AND c.closing_date >= :fromDate AND c.closing_date < DATE_ADD(:toDate, INTERVAL 1 DAY)
            GROUP BY DATE(c.closing_date)`,
          { loc: locationCode, prod: product.product_name, fromDate, toDate }),
        q(`SELECT ti.id, ti.invoice_number, ti.invoice_date, ti.total_invoice_amount AS amount,
                  SUM(d.quantity) AS kg, MAX(d.rate_per_kl) AS rate
             FROM t_tank_invoice ti
             JOIN t_tank_invoice_dtl d ON d.invoice_id = ti.id
            WHERE ti.location_id = :loc AND ti.fuel_category = 'CNG'
              AND ti.invoice_date >= :lookFrom AND ti.invoice_date <= :toDate
            GROUP BY ti.id, ti.invoice_number, ti.invoice_date, ti.total_invoice_amount
            ORDER BY ti.invoice_date, ti.invoice_number`,
          { loc: locationCode, lookFrom, toDate }),
        q(`SELECT invoice_number, IFNULL(fuel_category, 'MS_HSD') AS fuel_category
             FROM t_tank_invoice
            WHERE location_id = :loc AND IFNULL(fuel_category, '') <> 'CNG'
              AND invoice_date >= :lookFrom AND invoice_date <= DATE_ADD(:toDate, INTERVAL 30 DAY)`,
          { loc: locationCode, lookFrom, toDate }),
        q(`SELECT bank_id, account_nickname, bank_name FROM m_bank
            WHERE location_code = :loc AND is_oil_company = 'Y'`, { loc: locationCode })
    ]);

    const bankIds = oilBanks.map(b => b.bank_id);
    const sapRows = bankIds.length ? await q(
        `SELECT t_bank_id, trans_date, remarks, debit_amount, credit_amount, ledger_name
           FROM t_bank_transaction
          WHERE bank_id IN (:bankIds) AND trans_date >= :lookFrom AND trans_date <= :toDate
          ORDER BY trans_date, t_bank_id`,
        { bankIds, lookFrom, toDate }) : [];

    pdfs.forEach(p => {
        p.invoice_date = ymd(p.invoice_date);
        p.kg = Number(p.kg) || 0;
        p.amount = Number(p.amount) || 0;
        p.kgRate = p.kg ? p.amount / p.kg : null; // rupees per kg incl. VAT
    });
    const pdfByNo = new Map(pdfs.map(p => [String(p.invoice_number).trim(), p]));
    const otherByNo = new Map(otherInvoices.map(o => [String(o.invoice_number).trim(), o.fuel_category]));

    // The CNG ledger = the ledger most SAP rows of CNG PDF numbers are tagged to.
    const ledgerCount = {};
    sapRows.forEach(s => {
        if (s.debit_amount && pdfByNo.has(docNo(s.remarks)) && s.ledger_name) {
            ledgerCount[s.ledger_name] = (ledgerCount[s.ledger_name] || 0) + 1;
        }
    });
    const cngLedger = Object.keys(ledgerCount).sort((a, b) => ledgerCount[b] - ledgerCount[a])[0] || null;

    // Rupees per kg on a date = the latest CNG PDF on or before it (else the earliest after).
    const rateOn = dateStr => {
        let best = null;
        for (const p of pdfs) {
            if (!p.kgRate) continue;
            if (p.invoice_date <= dateStr) best = p;
            else { if (!best) best = p; break; }
        }
        return best ? best.kgRate : null;
    };

    const debits = [];      // CNG billed via SAP
    const credits = [];     // CNG credits
    const mistagged = [];   // non-CNG invoices tagged to the CNG ledger
    const sapNos = new Set();
    let lastSapDate = null;

    for (const s of sapRows) {
        const date = ymd(s.trans_date);
        if (!lastSapDate || date > lastSapDate) lastSapDate = date;
        const no = docNo(s.remarks);
        const text = String(s.remarks || '').toUpperCase();
        const debit = Number(s.debit_amount) || 0;
        const credit = Number(s.credit_amount) || 0;
        if (no) sapNos.add(no);

        if (debit > 0) {
            const pdf = no && pdfByNo.get(no);
            if (pdf) {
                debits.push({ date, doc: no, amount: debit, kg: pdf.kg, kgSource: 'PDF', ledger: s.ledger_name });
            } else if (no && otherByNo.has(no)) {
                if (cngLedger && s.ledger_name === cngLedger) {
                    mistagged.push({ date, doc: no, amount: debit, ledger: s.ledger_name, fuel: otherByNo.get(no) });
                }
            } else if (cngLedger && s.ledger_name === cngLedger && text.includes('PRODUCT SUPPLY INVOICE')) {
                const rate = rateOn(date);
                debits.push({ date, doc: no, amount: debit, kg: rate ? debit / rate : 0, kgSource: 'RATE', ledger: s.ledger_name });
            }
        } else if (credit > 0 && text.includes('CANCELLATION OF INVOICE')) {
            // kg: the CNG invoice of the same amount in the 45 days before, else amount / rate
            const from = addDays(date, -45);
            const same = pdfs.filter(p => p.invoice_date >= from && p.invoice_date <= date && Math.abs(p.amount - credit) < 0.5);
            const tagged = cngLedger && s.ledger_name === cngLedger;
            if (!same.length && !tagged) continue;
            if (same.length) {
                const m = same[same.length - 1];
                credits.push({ date, doc: no, amount: credit, kg: m.kg, kgSource: 'INVOICE', matchedInvoice: m.invoice_number, ledger: s.ledger_name });
            } else {
                const rate = rateOn(date);
                credits.push({ date, doc: no, amount: credit, kg: rate ? credit / rate : 0, kgSource: 'RATE', ledger: s.ledger_name });
            }
        }
    }

    // PDFs with no SAP row: after the last SAP date they count as billed (statement not uploaded yet);
    // up to it they are listed only, because IOCL never debited them.
    const pdfOnlyBilled = [];
    const pdfNotInSap = [];
    for (const p of pdfs) {
        if (sapNos.has(String(p.invoice_number).trim())) continue;
        if (!lastSapDate || p.invoice_date > lastSapDate) {
            pdfOnlyBilled.push({ date: p.invoice_date, doc: p.invoice_number, amount: p.amount, kg: p.kg, kgSource: 'PDF' });
        } else if (p.invoice_date >= fromDate) {
            pdfNotInSap.push({ date: p.invoice_date, doc: p.invoice_number, amount: p.amount, kg: p.kg });
        }
    }
    const billed = debits.concat(pdfOnlyBilled.map(b => ({ ...b, fromPdfOnly: true })));

    // ---- Days ----
    const days = [];
    for (let d = fromDate; d <= toDate; d = addDays(d, 1)) {
        days.push({ date: d, soldKg: 0, soldAmt: 0, billedKg: 0, billedAmt: 0, creditKg: 0, creditAmt: 0, docs: [], openShifts: 0, hasSale: false });
    }
    const dayMap = new Map(days.map(x => [x.date, x]));
    sales.forEach(s => {
        const x = dayMap.get(ymd(s.d));
        if (!x) return;
        x.soldKg = r3(s.kg); x.soldAmt = r2(s.amount); x.openShifts = Number(s.open_shifts) || 0; x.hasSale = true;
    });
    billed.forEach(b => {
        const x = dayMap.get(b.date);
        if (!x) return;
        x.billedKg += b.kg; x.billedAmt += b.amount;
        x.docs.push({ type: 'INV', doc: b.doc, kg: r3(b.kg), amount: b.amount, kgSource: b.kgSource, fromPdfOnly: !!b.fromPdfOnly });
    });
    credits.forEach(c => {
        const x = dayMap.get(c.date);
        if (!x) return;
        x.creditKg += c.kg; x.creditAmt += c.amount;
        x.docs.push({ type: 'CR', doc: c.doc, kg: r3(c.kg), amount: c.amount, kgSource: c.kgSource, matchedInvoice: c.matchedInvoice });
    });

    // ---- Cycles + running totals ----
    const cycles = [];
    let cyc = null;
    let runKg = 0, runAmt = 0;
    for (const x of days) {
        x.billedKg = r3(x.billedKg); x.creditKg = r3(x.creditKg);
        x.netKg = r3(x.billedKg - x.creditKg);
        x.diffKg = r3(x.netKg - x.soldKg);
        x.netAmt = r2(x.billedAmt - x.creditAmt);
        runKg = r3(runKg + x.diffKg);
        x.runKg = runKg;
        const c = cycleOf(x.date);
        if (!cyc || cyc.key !== c.key) {
            cyc = { ...c, days: [], soldKg: 0, soldAmt: 0, billedKg: 0, billedAmt: 0, creditKg: 0, creditAmt: 0, invCount: 0, crCount: 0, missingSaleDays: 0, openShifts: 0 };
            cycles.push(cyc);
        }
        cyc.days.push(x);
        cyc.soldKg += x.soldKg; cyc.soldAmt += x.soldAmt;
        cyc.billedKg += x.billedKg; cyc.billedAmt += x.billedAmt;
        cyc.creditKg += x.creditKg; cyc.creditAmt += x.creditAmt;
        cyc.invCount += x.docs.filter(dd => dd.type === 'INV').length;
        cyc.crCount += x.docs.filter(dd => dd.type === 'CR').length;
        if (!x.hasSale) cyc.missingSaleDays++;
        cyc.openShifts += x.openShifts;
    }
    cycles.forEach(c => {
        ['soldKg', 'billedKg', 'creditKg'].forEach(k => { c[k] = r3(c[k]); });
        ['soldAmt', 'billedAmt', 'creditAmt'].forEach(k => { c[k] = r2(c[k]); });
        c.netKg = r3(c.billedKg - c.creditKg);
        c.netAmt = r2(c.billedAmt - c.creditAmt);
        c.diffKg = r3(c.netKg - c.soldKg);
        const rate = rateOn(c.to);
        c.diffAmt = rate ? r2(c.diffKg * rate) : null;
        runAmt = r2(runAmt + (c.diffAmt || 0));
        c.runKg = c.days[c.days.length - 1].runKg;
        c.runAmt = runAmt;
        c.complete = c.to <= toDate && c.from >= fromDate;
    });

    const totals = cycles.reduce((t, c) => {
        t.soldKg += c.soldKg; t.billedKg += c.billedKg; t.creditKg += c.creditKg;
        t.billedAmt += c.billedAmt; t.creditAmt += c.creditAmt; t.soldAmt += c.soldAmt;
        return t;
    }, { soldKg: 0, billedKg: 0, creditKg: 0, billedAmt: 0, creditAmt: 0, soldAmt: 0 });
    totals.netKg = r3(totals.billedKg - totals.creditKg);
    totals.diffKg = r3(totals.netKg - totals.soldKg);
    totals.netAmt = r2(totals.billedAmt - totals.creditAmt);
    totals.diffAmt = cycles.length ? cycles[cycles.length - 1].runAmt : 0;
    ['soldKg', 'billedKg', 'creditKg'].forEach(k => { totals[k] = r3(totals[k]); });
    ['billedAmt', 'creditAmt', 'soldAmt'].forEach(k => { totals[k] = r2(totals[k]); });

    const inPeriod = r => r.date >= fromDate && r.date <= toDate;
    return {
        product,
        fromDate, toDate,
        oilAccounts: oilBanks,
        cngLedger,
        lastSapDate,
        cycles,
        totals,
        checks: {
            pdfNotInSap,
            sapNoPdf: debits.filter(b => b.kgSource === 'RATE' && inPeriod(b)),
            pdfOnlyBilled: pdfOnlyBilled.filter(inPeriod),
            mistagged: mistagged.filter(inPeriod),
            creditsByRate: credits.filter(c => c.kgSource === 'RATE' && inPeriod(c))
        }
    };
}

module.exports = { getReconciliation, cycleOf };
