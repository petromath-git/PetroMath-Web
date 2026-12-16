// utils/pdf-statement-parsers.js
//
// Bank statements that only come as PDF are turned into the same row/column
// grid the Excel uploads produce, so the template-driven parsing in
// transaction-upload-controller.js handles them unchanged.
//
// PDF layout is bank-specific, so each bank gets its own parser, picked by
// the template's bank_name (see PARSERS below). Every parser returns rows
// laid out as:
//   A = Txn Date (DD/MM/YYYY), B = Description, C = Value Date (DD/MM/YYYY),
//   D = Reference, E = Debit, F = Credit, G = Balance
// under a header row, so every PDF template uses header_row 1,
// data_start_row 2, date_format DD/MM/YYYY and those column letters.
//
// Every parser checks each row's balance against the previous one and
// refuses the file on a mismatch — a misread layout must never import
// wrong amounts.

// pdf.js as bundled with pdf-parse — used directly because pdf-parse itself
// can't pass a password for protected statements (e.g. HDFC).
const PDFJS = require('pdf-parse/lib/pdf.js/v1.10.100/build/pdf.js');

const GRID_HEADER = ['Txn Date', 'Description', 'Value Date', 'Reference', 'Debit', 'Credit', 'Balance'];

const AMOUNT_RE = /^-?[\d,]+\.\d{2}$/;

class PdfPasswordError extends Error {
    constructor(errorType, message) {
        super(message);
        this.errorType = errorType;
    }
}

function isPdfFile(buffer) {
    return buffer.length >= 5 && buffer.slice(0, 5).toString('latin1') === '%PDF-';
}

function toNumber(s) {
    return parseFloat(String(s).replace(/,/g, '')) || 0;
}

function plainAmount(s) {
    return String(s).replace(/,/g, '').trim();
}

// Returns pages → lines → cells. Text items on the same y position form one
// line, in content-stream order (the same grouping pdf-parse uses). Cell
// strings are left untrimmed: some banks hard-wrap mid-word and the trailing
// space is what tells a word break apart.
async function loadPdfPages(buffer, password) {
    let doc;
    try {
        doc = await PDFJS.getDocument({ data: new Uint8Array(buffer), password: password || '' });
    } catch (e) {
        if (e && e.name === 'PasswordException') {
            if (!password) {
                throw new PdfPasswordError('PASSWORD_REQUIRED',
                    'This file is password-protected. Please enter the file password and try again.');
            }
            throw new PdfPasswordError('PASSWORD_INCORRECT',
                'The file password is incorrect. Please check it and try again.');
        }
        throw e;
    }

    const pages = [];
    for (let p = 1; p <= doc.numPages; p++) {
        const page = await doc.getPage(p);
        const content = await page.getTextContent();
        const lines = [];
        let lastY;
        for (const item of content.items) {
            const y = item.transform[5];
            if (lastY === undefined || y !== lastY) lines.push([]);
            lines[lines.length - 1].push(item.str);
            lastY = y;
        }
        pages.push(lines);
    }
    doc.destroy();
    return pages;
}

// Splits one amount into debit/credit by how it moved the running balance.
// Used for banks whose PDF text doesn't say which column the amount sat in.
function splitByBalance(amount, balance, prevBalance, context) {
    const amt = toNumber(amount);
    const bal = toNumber(balance);
    if (Math.abs(prevBalance - amt - bal) < 0.005) return { debit: plainAmount(amount), credit: '' };
    if (Math.abs(prevBalance + amt - bal) < 0.005) return { debit: '', credit: plainAmount(amount) };
    throw new Error(`Running balance does not reconcile on ${context}: previous ${prevBalance.toFixed(2)}, amount ${amt.toFixed(2)}, statement shows ${bal.toFixed(2)}`);
}

function assertBalanceChain(rows, openingBalance) {
    let prev = openingBalance;
    for (const r of rows) {
        const balance = toNumber(r[6]);
        if (prev !== null) {
            const expected = prev - toNumber(r[4]) + toNumber(r[5]);
            if (Math.abs(expected - balance) > 0.005) {
                throw new Error(`Running balance does not reconcile on ${r[0]} (${r[1]}): expected ${expected.toFixed(2)}, statement shows ${balance.toFixed(2)}`);
            }
        }
        prev = balance;
    }
}

// ========== Dhanlaxmi Bank ==========
// Each transaction is emitted as:
//   <description, one or more lines>
//   DD/MM/YYYY            (txn date)
//   DD/MM/YYYY            (value date)
//   <RefNo, zero or more lines — long refs wrap, "0" means none>
//   Balance :  48,887.61
//    5.90 Dr
// Every page repeats the column header ending in "Txn Amount"; the page
// footer and closing summary follow the last transaction on a page and are
// dropped when the next header or date pair starts.
function parseDhanlaxmi(pages) {
    const lines = pages.flat().map(cells => cells.join('').trim()).filter(Boolean);
    const dateRe = /^\d{2}\/\d{2}\/\d{4}$/;
    const balanceRe = /^Balance\s*:\s*(-?[\d,]+\.\d{2})$/;
    const amountRe = /^([\d,]+\.\d{2})\s*(Dr|Cr)$/;

    const rows = [];
    let descLines = [];
    let collecting = false;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];

        if (line === 'Txn Amount') {
            descLines = [];
            collecting = true;
            continue;
        }

        if (collecting && dateRe.test(line) && dateRe.test(lines[i + 1] || '')) {
            const txnDate = line;
            const valueDate = lines[i + 1];
            let j = i + 2;
            const refParts = [];
            while (j < lines.length && !balanceRe.test(lines[j])) {
                refParts.push(lines[j]);
                j++;
            }
            const balMatch = balanceRe.exec(lines[j] || '');
            const amtMatch = amountRe.exec(lines[j + 1] || '');
            if (!balMatch || !amtMatch || refParts.length > 3) {
                throw new Error(`Unrecognised transaction layout near "${txnDate} — ${descLines.join(' ')}"`);
            }

            const ref = refParts.join('');
            const amount = plainAmount(amtMatch[1]);
            rows.push([
                txnDate,
                descLines.join(' '),
                valueDate,
                ref === '0' ? '' : ref,
                amtMatch[2] === 'Dr' ? amount : '',
                amtMatch[2] === 'Cr' ? amount : '',
                plainAmount(balMatch[1])
            ]);

            descLines = [];
            i = j + 1;
            continue;
        }

        if (collecting) descLines.push(line);
    }

    const openingIdx = lines.indexOf('Opening Balance');
    const opening = openingIdx >= 0 && AMOUNT_RE.test(lines[openingIdx + 1] || '')
        ? toNumber(lines[openingIdx + 1])
        : null;
    assertBalanceChain(rows, opening);
    return rows;
}

// ========== HDFC Bank ==========
// Each transaction starts with one line of cells:
//   DD/MM/YY | narration | Chq./Ref.No. | DD/MM/YY | amount | closing balance
// followed by narration continuation lines (hard-wrapped mid-word, so they
// are joined without a separator — this can carry over a page break). The
// line only has one amount and no Dr/Cr marker, so the direction comes from
// the balance movement, starting at the STATEMENT SUMMARY opening balance.
// Everything on a page from "Page No" / "STATEMENT SUMMARY" onwards is the
// address block or summary, not table text.
function parseHdfc(pages) {
    const dateRe = /^\d{2}\/\d{2}\/\d{2}$/;
    const toYyyy = d => `${d.slice(0, 6)}20${d.slice(6)}`;

    let opening = null;
    const txns = [];
    let current = null;

    for (const lines of pages) {
        let inTable = true;
        for (let i = 0; i < lines.length; i++) {
            const cells = lines[i];
            const first = cells[0].trim();

            if (first.startsWith('Opening Balance')) {
                const next = lines[i + 1] || [];
                if (AMOUNT_RE.test((next[0] || '').trim())) opening = toNumber(next[0]);
            }
            if (first.startsWith('Page No') || first.startsWith('STATEMENT SUMMARY')) inTable = false;
            if (!inTable || first === 'Date') continue;

            if (dateRe.test(first)) {
                const c = cells.map(s => s.trim());
                if (c.length !== 6 || !dateRe.test(c[3]) || !AMOUNT_RE.test(c[4]) || !AMOUNT_RE.test(c[5])) {
                    throw new Error(`Unrecognised transaction layout on ${first}: "${c.join(' | ')}"`);
                }
                current = { date: toYyyy(c[0]), narration: cells[1], ref: c[2], valueDate: toYyyy(c[3]), amount: c[4], balance: c[5] };
                txns.push(current);
            } else if (current) {
                current.narration += cells.join('');
            }
        }
    }

    if (opening === null) throw new Error('Opening balance not found in the statement summary');

    let prev = opening;
    return txns.map(t => {
        const { debit, credit } = splitByBalance(t.amount, t.balance, prev, `${t.date} (${t.narration.trim()})`);
        prev = toNumber(t.balance);
        return [t.date, t.narration.replace(/\s+/g, ' ').trim(), t.valueDate, t.ref, debit, credit, plainAmount(t.balance)];
    });
}

// ========== SBI (account statement PDF, e.g. EDFS dealer finance) ==========
// Each transaction starts with a line "DD/MM/YYYY | DD/MM/YYYY | description…"
// and runs over several lines (description and Ref No. text interleave line
// by line). It ends on the line whose last cell is the balance:
//   … | branch code | debit | credit | balance
// where the empty side is a blank cell. Balances can be negative (OD/loan
// accounts). Direction comes from the balance movement, starting at
// "Opening Balance as on <date> : <amount>". Page header/footer lines only
// appear between transactions and are ignored there.
// Dates come as DD/MM/YYYY (internet banking) or "26 Oct 2026" (YONO export);
// both are emitted as DD/MM/YYYY.
// The corporate "Account Statement Report" layout goes to parseSbiReport.
const MONTHS = { JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06',
                 JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12' };

function sbiDate(s) {
    if (/^\d{2}\/\d{2}\/\d{4}$/.test(s)) return s;
    const m = /^(\d{1,2}) ([A-Za-z]{3}) (\d{4})$/.exec(s);
    const mm = m && MONTHS[m[2].toUpperCase()];
    return mm ? `${m[1].padStart(2, '0')}/${mm}/${m[3]}` : null;
}

// SBI corporate "Account Statement Report" (e.g. EDFC dealer finance, AACBE,
// tkt #535). Columns: Txn Date | Value Date | Amount | Balance | narration…
// A trailing '-' marks a debit amount or a negative (overdrawn) balance.
// There is no opening balance, so it is worked back from the first row, and
// every later row must move the balance by its amount. Narration lines that
// wrap (e.g. "INDIAN OIL CORPORATION") follow on their own line.
const SBI_REPORT_AMOUNT_RE = /^[\d,]+\.\d{2}-?$/;

function sbiReportNumber(s) {
    const neg = s.endsWith('-');
    const n = toNumber(s.replace(/-$/, ''));
    return neg ? -n : n;
}

function parseSbiReport(pages) {
    const dateRe = /^\d{2}\/\d{2}\/\d{4}$/;
    const txns = [];

    for (const cells of pages.flat()) {
        const c = cells.map(s => s.trim()).filter(Boolean);
        if (c.length === 0) continue;

        // The row usually starts at cell 0, but a wrapped narration cell can
        // come first in the text order (seen just before a page break), so
        // the date pair is looked for anywhere and those cells go to the end.
        const i = c.findIndex((s, k) => dateRe.test(s) && dateRe.test(c[k + 1] || '')
            && SBI_REPORT_AMOUNT_RE.test(c[k + 2] || '') && SBI_REPORT_AMOUNT_RE.test(c[k + 3] || ''));
        if (i >= 0) {
            txns.push({ date: c[i], valueDate: c[i + 1], amount: sbiReportNumber(c[i + 2]), balance: sbiReportNumber(c[i + 3]),
                        text: [...c.slice(i + 4), ...c.slice(0, i)] });
        } else if (dateRe.test(c[0])) {
            throw new Error(`Unrecognised transaction layout on ${c[0]}: "${c.join(' | ')}"`);
        } else if (txns.length && !/^Account Statement Report/i.test(c[0]) && c[0] !== 'Today Date') {
            txns[txns.length - 1].text.push(...c);
        }
    }

    if (txns.length === 0) return [];
    let prev = txns[0].balance - txns[0].amount;
    return txns.map(t => {
        const description = t.text.join(' ').replace(/\s+/g, ' ').trim();
        if (Math.abs(prev + t.amount - t.balance) > 0.005) {
            throw new Error(`Running balance does not reconcile on ${t.date} (${description}): previous ${prev.toFixed(2)}, amount ${t.amount.toFixed(2)}, statement shows ${t.balance.toFixed(2)}`);
        }
        prev = t.balance;
        const amt = Math.abs(t.amount).toFixed(2);
        return [t.date, description, t.valueDate, '', t.amount < 0 ? amt : '', t.amount < 0 ? '' : amt, t.balance.toFixed(2)];
    });
}

function parseSbi(pages) {
    const lines = pages.flat();

    const firstText = ((lines.find(cells => cells.some(s => s.trim())) || []).join('')).trim();
    if (/^Account Statement Report/i.test(firstText)) return parseSbiReport(pages);

    let opening = null;
    const txns = [];
    let current = null;

    for (const cells of lines) {
        const c = cells.map(s => s.trim()).filter(Boolean);
        if (c.length === 0) continue;

        if (opening === null && /^Opening Balance as on/i.test(c[0])) {
            const m = /(-?[\d,]+\.\d{2})\s*$/.exec(c.join(' '));
            if (m) opening = toNumber(m[1]);
            continue;
        }

        if (!current) {
            const date = sbiDate(c[0]);
            const valueDate = sbiDate(c[1] || '');
            if (date && valueDate) {
                current = { date, valueDate, text: [] };
                c.splice(0, 2);
            } else {
                continue; // header/footer text between transactions
            }
        }

        const last = c[c.length - 1];
        if (c.length >= 2 && AMOUNT_RE.test(last) && AMOUNT_RE.test(c[c.length - 2])) {
            // Closing line: [text…, branch code, amount, balance]
            current.amount = c[c.length - 2];
            current.balance = last;
            current.text.push(...c.slice(0, -3));
            txns.push(current);
            current = null;
        } else {
            current.text.push(...c);
        }
    }

    if (current) throw new Error(`Transaction on ${current.date} has no balance line`);
    if (opening === null) throw new Error('"Opening Balance as on" not found in the statement');

    let prev = opening;
    return txns.map(t => {
        const description = t.text.filter(s => s !== '/').join(' ').replace(/\s+/g, ' ').trim();
        const { debit, credit } = splitByBalance(t.amount, t.balance, prev, `${t.date} (${description})`);
        prev = toNumber(t.balance);
        return [t.date, description, t.valueDate, '', debit, credit, plainAmount(t.balance)];
    });
}

// ========== Indian Overseas Bank (internet banking statement PDF) ==========
// Columns: DATE | CHQ NO | NARRATION | COD | DEBIT | CREDIT | BALANCE.
// Each transaction starts with a line "DD-MON-YYYY | [chq no] | narration…",
// the narration wraps over further lines, and it ends on the line whose last
// two cells are the amount and balance:
//   [narration…] | TRF/CSH/CLR | amount | balance
// (a one-line transaction has all of it on the date line). The text gives
// no debit/credit marker and there is no opening balance, so the opening is
// worked back from the "Total Debit: … Total Credit: …" summary and the
// closing balance, and direction comes from the balance movement. The
// summary totals are checked against the parsed rows too.
// Narration wraps either after '-' or '/' (joined as-is, which matches the
// Excel download, e.g. "NEFT-…-PAYTM PAYM-…") or at a space (joined with
// one space). A name hard-broken mid-word gets a stray space — the bank's
// text doesn't say which kind of break it was.
function iobDate(s) {
    const m = /^(\d{2})-([A-Za-z]{3})-(\d{4})$/.exec(s);
    const mm = m && MONTHS[m[2].toUpperCase()];
    return mm ? `${m[1]}/${mm}/${m[3]}` : null;
}

function parseIob(pages) {
    const lines = pages.flat();
    const totalsRe = /Total Debit:\s*(-?[\d,]+\.\d{2})\s*Total Credit:\s*(-?[\d,]+\.\d{2})/i;

    let totals = null;
    const txns = [];
    let current = null;

    for (const cells of lines) {
        const c = cells.map(s => s.trim()).filter(Boolean);
        if (c.length === 0) continue;

        const totalsMatch = totalsRe.exec(c.join(' '));
        if (totalsMatch) {
            totals = { debit: toNumber(totalsMatch[1]), credit: toNumber(totalsMatch[2]) };
            continue;
        }

        if (!current) {
            const date = iobDate(c[0]);
            if (!date) continue; // header/footer text between transactions
            current = { date, chq: '', text: [] };
            c.shift();
            if (c.length > 1 && /^\d+$/.test(c[0])) current.chq = c.shift();
        }

        if (c.length >= 2 && AMOUNT_RE.test(c[c.length - 1]) && AMOUNT_RE.test(c[c.length - 2])) {
            // Closing line: [narration…, code, amount, balance]
            current.amount = c[c.length - 2];
            current.balance = c[c.length - 1];
            const rest = c.slice(0, -2);
            if (rest.length && /^[A-Z]{2,4}$/.test(rest[rest.length - 1])) rest.pop();
            current.text.push(...rest);
            txns.push(current);
            current = null;
        } else {
            current.text.push(...c);
        }
    }

    if (current) throw new Error(`Transaction on ${current.date} has no balance line`);
    if (txns.length === 0) return [];
    if (!totals) throw new Error('"Total Debit / Total Credit" summary not found in the statement');

    const closing = toNumber(txns[txns.length - 1].balance);
    let prev = closing - totals.credit + totals.debit;
    let sumDebit = 0;
    let sumCredit = 0;
    const rows = txns.map(t => {
        const description = t.text.reduce((acc, part) =>
            !acc ? part : (/[-/]$/.test(acc) ? acc + part : `${acc} ${part}`), '');
        const { debit, credit } = splitByBalance(t.amount, t.balance, prev, `${t.date} (${description})`);
        prev = toNumber(t.balance);
        sumDebit += toNumber(debit);
        sumCredit += toNumber(credit);
        return [t.date, description, t.date, t.chq, debit, credit, plainAmount(t.balance)];
    });

    if (Math.abs(sumDebit - totals.debit) > 0.005 || Math.abs(sumCredit - totals.credit) > 0.005) {
        throw new Error(`Parsed totals (debit ${sumDebit.toFixed(2)}, credit ${sumCredit.toFixed(2)}) do not match the statement (debit ${totals.debit.toFixed(2)}, credit ${totals.credit.toFixed(2)})`);
    }
    return rows;
}

// Keyed by m_bank_statement_template.bank_name (upper-cased).
const PARSERS = {
    'DHANLAXMI': parseDhanlaxmi,
    'HDFC PDF': parseHdfc,
    'SBI PDF': parseSbi,
    'IOB PDF': parseIob
};

function getPdfParser(bankName) {
    return PARSERS[String(bankName || '').trim().toUpperCase()] || null;
}

// Returns the grid (header row + one row per transaction).
// Throws PdfPasswordError (with errorType) for a missing/wrong password, or a
// plain Error if the bank has no PDF parser or the layout can't be read.
async function parsePdfStatementToData(buffer, bankName, password) {
    const parser = getPdfParser(bankName);
    if (!parser) {
        throw new Error(`PDF statements are not supported for ${bankName}. Please upload the Excel statement.`);
    }
    const pages = await loadPdfPages(buffer, password);
    const rows = parser(pages);
    if (rows.length === 0) {
        throw new Error(`No transactions could be read from this ${bankName} PDF. The statement layout may have changed. Please raise a support ticket with the file attached.`);
    }
    return [GRID_HEADER, ...rows];
}

module.exports = { isPdfFile, getPdfParser, parsePdfStatementToData, PdfPasswordError };
