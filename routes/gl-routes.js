// routes/gl-routes.js
const express = require('express');
const router = express.Router();
const login = require('connect-ensure-login');
const isLoginEnsured = login.ensureLoggedIn({});
const security = require('../utils/app-security');
const db = require('../db/db-connection');
const createAccountingService = require('../services/create-accounting-service');
const glBatchService = require('../services/gl-batch-service');
const stockValuationService = require('../services/stock-valuation-service');
const glAccountingSetupService = require('../services/gl-accounting-setup-service');
const { getLocationConfigValue } = require('../utils/location-config');

// GET /gl/api/ledgers/search?location=&group=&q=
// Returns [{ledger_id, ledger_name}] — used by Select2 ajax typeahead on product ledger fields
router.get('/api/ledgers/search', [isLoginEnsured, security.hasPermission('VIEW_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.query.location || req.user.location_code;
    const group = req.query.group || null;
    const q = req.query.q || null;

    try {
        const rows = await db.sequelize.query(`
            SELECT l.ledger_id, l.ledger_name
            FROM gl_ledgers l
            JOIN gl_ledger_groups g ON g.group_id = l.group_id
            WHERE l.location_code = :locationCode
              AND l.active_flag = 'Y'
              AND (:group IS NULL OR g.group_name = :group)
              AND (:q IS NULL OR l.ledger_name LIKE :qLike)
            ORDER BY l.ledger_name
            LIMIT 30
        `, {
            replacements: {
                locationCode,
                group,
                q,
                qLike: q ? `%${q}%` : null
            },
            type: db.Sequelize.QueryTypes.SELECT
        });

        res.json(rows);
    } catch (error) {
        console.error('Error searching ledgers:', error);
        res.status(500).json({ error: 'Failed to search ledgers' });
    }
});

// POST /gl/api/create-accounting
// Body: { from_date, to_date, reprocess }
// Runs Create Accounting wrapped in a gl_batch_requests record.
router.post('/api/create-accounting', [isLoginEnsured, security.isAdminOrPermission('MANAGE_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const processedBy  = req.user.username || String(req.user.Person_id);
    const { from_date, to_date, reprocess } = req.body;

    if (!from_date || !to_date) {
        return res.status(400).json({ error: 'from_date and to_date are required' });
    }

    const isReprocess = reprocess === true || reprocess === 'true';
    const requestType = isReprocess ? 'REPROCESS_ACCOUNTING' : 'CREATE_ACCOUNTING';

    try {
        const requestId = await glBatchService.submitRequest(
            requestType, locationCode, from_date, to_date,
            isReprocess ? { reprocess: true } : null,
            processedBy
        );

        const { summary } = await glBatchService.runRequest(requestId, locationCode, async (logger) => {
            const fn = isReprocess
                ? createAccountingService.reprocessEvents
                : createAccountingService.processEvents;
            return fn(locationCode, from_date, to_date, processedBy, logger);
        });

        res.json({ success: true, summary, request_id: requestId });
    } catch (err) {
        console.error('Create Accounting error:', err);
        res.status(500).json({ error: err.message });
    }
});

// GET /gl/api/accounting-events?from_date=&to_date=&status=&source_type=&search=
// Returns event queue for a date range — used by admin dashboard.
router.get('/api/accounting-events', [isLoginEnsured, security.hasPermission('VIEW_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const { from_date, to_date, status, source_type, search } = req.query;

    try {
        const rows = await db.sequelize.query(`
            SELECT
                e.event_id, e.source_type, e.source_id, e.event_type,
                e.event_status, e.event_date, e.error_message,
                e.processed_at, e.processed_by, e.voucher_id
            FROM gl_accounting_events e
            WHERE e.location_code = :locationCode
              AND (:from_date   IS NULL OR e.event_date   >= :from_date)
              AND (:to_date     IS NULL OR e.event_date   <= :to_date)
              AND (:status      IS NULL OR e.event_status  = :status)
              AND (:source_type IS NULL OR e.source_type   = :source_type)
              AND (:search      IS NULL OR e.source_id     LIKE :searchLike
                                       OR e.error_message  LIKE :searchLike
                                       OR e.processed_by   LIKE :searchLike)
            ORDER BY e.event_date DESC, e.event_id DESC
            LIMIT 2001
        `, {
            replacements: {
                locationCode,
                from_date:   from_date   || null,
                to_date:     to_date     || null,
                status:      status      || null,
                source_type: source_type || null,
                search:      search      || null,
                searchLike:  search      ? `%${search}%` : null
            },
            type: db.Sequelize.QueryTypes.SELECT
        });
        const hasMore = rows.length > 2000;
        if (hasMore) rows.splice(2000);
        res.json({ rows, hasMore });
    } catch (err) {
        console.error('Accounting events fetch error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ── Day Book ──────────────────────────────────────────────────────────────────
// GET /gl/day-book?from_date=&to_date=&voucher_type=

const VOUCHER_TYPES = ['SALES', 'PURCHASE', 'PAYMENT', 'RECEIPT', 'JOURNAL', 'CONTRA'];

router.get('/day-book', [isLoginEnsured, security.hasPermission('VIEW_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const today    = new Date().toISOString().substring(0, 10);
    const fromDate = req.query.from_date    || today;
    const toDate   = req.query.to_date      || today;
    const selectedType = req.query.voucher_type || null;

    try {
        const rows = await db.sequelize.query(`
            SELECT
                h.voucher_id,
                DATE_FORMAT(h.voucher_date, '%d-%b-%Y') AS voucher_date,
                h.voucher_no,
                h.voucher_type,
                h.narration,
                h.source_type,
                h.is_reversal,
                l.line_no,
                gl.ledger_name,
                l.dr_amount,
                l.cr_amount,
                l.narration AS line_narration
            FROM gl_journal_headers h
            JOIN gl_journal_lines l  ON l.voucher_id = h.voucher_id
            JOIN gl_ledgers gl       ON gl.ledger_id  = l.ledger_id
            WHERE h.location_code = :locationCode
              AND h.voucher_date  BETWEEN :fromDate AND :toDate
              AND (:selectedType IS NULL OR h.voucher_type = :selectedType)
            ORDER BY h.voucher_date, h.voucher_id, l.line_no
        `, {
            replacements: { locationCode, fromDate, toDate, selectedType },
            type: db.Sequelize.QueryTypes.SELECT
        });

        // Group lines under their voucher header
        const voucherMap = new Map();
        for (const row of rows) {
            if (!voucherMap.has(row.voucher_id)) {
                voucherMap.set(row.voucher_id, {
                    voucher_id:   row.voucher_id,
                    voucher_date: row.voucher_date,
                    voucher_no:   row.voucher_no,
                    voucher_type: row.voucher_type,
                    narration:    row.narration,
                    source_type:  row.source_type,
                    is_reversal:  row.is_reversal,
                    total_dr:     0,
                    total_cr:     0,
                    lines:        []
                });
            }
            const v    = voucherMap.get(row.voucher_id);
            const dr   = parseFloat(row.dr_amount || 0);
            const cr   = parseFloat(row.cr_amount || 0);
            v.total_dr += dr;
            v.total_cr += cr;
            v.lines.push({ line_no: row.line_no, ledger_name: row.ledger_name, dr_amount: dr, cr_amount: cr });
        }

        const vouchers      = [...voucherMap.values()];
        const grandTotalDr  = vouchers.reduce((s, v) => s + v.total_dr, 0);
        const grandTotalCr  = vouchers.reduce((s, v) => s + v.total_cr, 0);

        res.render('gl-day-book', {
            title:       'Day Book',
            user:        req.user,
            config:      require('../config/app-config').APP_CONFIGS,
            fromDate,
            toDate,
            selectedType,
            vouchers,
            grandTotalDr,
            grandTotalCr,
            VOUCHER_TYPES
        });
    } catch (err) {
        console.error('Day Book error:', err);
        req.flash('error', 'Failed to load Day Book: ' + err.message);
        res.redirect('/home');
    }
});

// ── Statement balances for a ledger (audit cross-check) ───────────────────────
// Finds the uploaded statement (t_bank_statement_actual) behind a GL ledger,
// using the same mapping the accounting engine posts with: BANK ledger ->
// m_bank.bank_id, SUPPLIER ledger -> the oil-company account with that
// supplier_id. Returns null when there is no single statement to compare.
//
// Files are uploaded oldest-first or newest-first, so each file's direction is
// detected from how its balances chain. Balances are returned in book terms
// (Dr positive): a bank balance is money held (Dr); an oil-company SOA balance
// is what we owe (Cr), so it is negated.
async function loadStatementBook(ledger, locationCode) {
    let banks = [];
    if (ledger.source_type === 'BANK' && ledger.source_id) {
        banks = await db.sequelize.query(`
            SELECT bank_id, account_nickname, is_oil_company FROM m_bank
            WHERE bank_id = :id AND location_code = :locationCode
        `, { replacements: { id: ledger.source_id, locationCode }, type: db.Sequelize.QueryTypes.SELECT });
    } else if (ledger.source_type === 'SUPPLIER' && ledger.source_id) {
        banks = await db.sequelize.query(`
            SELECT bank_id, account_nickname, is_oil_company FROM m_bank
            WHERE supplier_id = :id AND location_code = :locationCode AND is_oil_company = 'Y'
        `, { replacements: { id: ledger.source_id, locationCode }, type: db.Sequelize.QueryTypes.SELECT });
    }
    if (!banks.length) return null;

    const rows = await db.sequelize.query(`
        SELECT actual_stmt_id, bank_id, DATE_FORMAT(txn_date, '%Y-%m-%d') AS d,
               COALESCE(credit_amount, 0) AS cr, COALESCE(debit_amount, 0) AS dr,
               balance_amount AS bal, COALESCE(source_file, '') AS f, description
        FROM t_bank_statement_actual
        WHERE bank_id IN (:ids) AND balance_amount IS NOT NULL
        ORDER BY actual_stmt_id
    `, { replacements: { ids: banks.map(b => b.bank_id) }, type: db.Sequelize.QueryTypes.SELECT });

    const withData = banks.filter(b => rows.some(r => r.bank_id === b.bank_id));
    if (withData.length !== 1) return withData.length ? { ambiguous: withData.map(b => b.account_nickname) } : null;
    const bank = withData[0];
    const isOil = bank.is_oil_company === 'Y';
    // Movement that a row adds to the statement balance, in statement terms
    const move = (r) => isOil ? (+r.dr - +r.cr) : (+r.cr - +r.dr);

    // Group by file, put each file in statement (chronological) order
    const files = {};
    for (const r of rows) {
        if (r.bank_id !== bank.bank_id) continue;
        (files[r.f] = files[r.f] || []).push(r);
    }
    // Per date, the closing balance from the most recently uploaded file covering it
    const dayClose = {};
    const dayRows = {};   // per date, that file's rows in statement order (daily drill-down)
    const fileList = Object.values(files).sort((a, b) => a[a.length - 1].actual_stmt_id - b[b.length - 1].actual_stmt_id);
    let first = null;   // earliest row in statement order (to back out an opening)
    for (const list of fileList) {
        let fwd = 0, back = 0;
        for (let i = 1; i < list.length; i++) {
            if (Math.abs(+list[i - 1].bal + move(list[i]) - +list[i].bal) < 0.01) fwd++;
            if (Math.abs(+list[i].bal + move(list[i - 1]) - +list[i - 1].bal) < 0.01) back++;
        }
        const ordered = back > fwd ? list.slice().reverse() : list;
        const fileDays = {};
        for (const r of ordered) (fileDays[r.d] = fileDays[r.d] || []).push(r);
        Object.assign(dayRows, fileDays);
        for (const r of ordered) dayClose[r.d] = +r.bal;   // last row of a day wins
        const f0 = ordered[0];
        if (!first || f0.d < first.d) first = f0;
    }
    const dates = Object.keys(dayClose).sort();
    const toBook = (bal) => isOil ? -bal : bal;

    // Statement balance at the end of `ymd` (book terms), or null if before the statement starts
    const closingAt = (ymd) => {
        let lo = 0, hi = dates.length - 1, idx = -1;
        while (lo <= hi) { const mid = (lo + hi) >> 1; if (dates[mid] <= ymd) { idx = mid; lo = mid + 1; } else hi = mid - 1; }
        if (idx >= 0) return toBook(dayClose[dates[idx]]);
        // Before the first statement date: back out the first row's movement
        return toBook(+first.bal - move(first));
    };
    return {
        nickname: bank.account_nickname,
        firstDate: dates[0],
        lastDate: dates[dates.length - 1],
        closingAt,
        // Statement rows on `ymd` in book terms: a statement credit is a book Dr for
        // both a bank (money in) and an oil-company SOA (we owe less), and vice versa
        rowsOn: (ymd) => (dayRows[ymd] || []).map(r => ({
            description: r.description,
            dr: +r.cr,
            cr: +r.dr,
            balance: toBook(+r.bal)
        }))
    };
}

// ── Ledger Report ─────────────────────────────────────────────────────────────
// GET /gl/ledger?ledger_id=&from_date=&to_date=

router.get('/ledger', [isLoginEnsured, security.hasPermission('VIEW_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const today    = new Date().toISOString().substring(0, 10);
    const fromDate = req.query.from_date || today;
    const toDate   = req.query.to_date   || today;
    const ledgerId = req.query.ledger_id ? parseInt(req.query.ledger_id) : null;

    let ledger = null, entries = [], obNet = 0, periodDr = 0, periodCr = 0;
    let allowManualOb = false, systemObNet = null, monthRows = [], stmt = null;
    // Audit aid: an opening balance typed on screen (e.g. from the SAP / bank
    // statement) replaces the system opening for this view only — not saved.
    const manualObRaw  = (req.query.manual_ob || '').toString().replace(/,/g, '').trim();
    const manualObSide = req.query.manual_ob_side === 'CR' ? 'CR' : 'DR';

    try {
        allowManualOb = (await getLocationConfigValue(locationCode, 'GL_LEDGER_MANUAL_OPENING', 'N')) === 'Y';

        if (ledgerId) {
            // Fetch ledger meta
            const ledgerRows = await db.sequelize.query(`
                SELECT l.ledger_id, l.ledger_name, l.source_type, l.source_id, g.group_name, g.group_nature
                FROM gl_ledgers l
                JOIN gl_ledger_groups g ON g.group_id = l.group_id
                WHERE l.ledger_id = :ledgerId AND l.location_code = :locationCode
            `, { replacements: { ledgerId, locationCode }, type: db.Sequelize.QueryTypes.SELECT });

            if (!ledgerRows.length) throw new Error(`Ledger not found: ${ledgerId}`);
            ledger = ledgerRows[0];

            // Opening balance = all entries before fromDate
            const obRows = await db.sequelize.query(`
                SELECT
                    COALESCE(SUM(l.dr_amount), 0) AS ob_dr,
                    COALESCE(SUM(l.cr_amount), 0) AS ob_cr
                FROM gl_journal_lines l
                JOIN gl_journal_headers h ON h.voucher_id = l.voucher_id
                WHERE l.ledger_id      = :ledgerId
                  AND h.location_code  = :locationCode
                  AND h.voucher_date   < :fromDate
            `, { replacements: { ledgerId, locationCode, fromDate }, type: db.Sequelize.QueryTypes.SELECT });

            obNet = parseFloat(obRows[0].ob_dr) - parseFloat(obRows[0].ob_cr);

            const manualAmt = parseFloat(manualObRaw);
            if (allowManualOb && manualObRaw !== '' && !isNaN(manualAmt)) {
                systemObNet = obNet;
                obNet = manualObSide === 'CR' ? -Math.abs(manualAmt) : Math.abs(manualAmt);
            }

            // Period entries
            const rows = await db.sequelize.query(`
                SELECT
                    DATE_FORMAT(h.voucher_date, '%d-%b-%Y') AS voucher_date,
                    DATE_FORMAT(h.voucher_date, '%Y-%m') AS voucher_ym,
                    h.voucher_no,
                    h.voucher_type,
                    h.is_reversal,
                    COALESCE(l.narration, h.narration) AS narration,
                    l.dr_amount,
                    l.cr_amount
                FROM gl_journal_lines l
                JOIN gl_journal_headers h ON h.voucher_id = l.voucher_id
                WHERE l.ledger_id     = :ledgerId
                  AND h.location_code = :locationCode
                  AND h.voucher_date  BETWEEN :fromDate AND :toDate
                ORDER BY h.voucher_date, h.voucher_id, l.line_no
            `, { replacements: { ledgerId, locationCode, fromDate, toDate }, type: db.Sequelize.QueryTypes.SELECT });

            // Month buckets covering [fromDate, toDate]
            const MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
            const fmtD = (ymd) => `${ymd.substring(8, 10)}-${MON[parseInt(ymd.substring(5, 7)) - 1]}-${ymd.substring(0, 4)}`;
            const monthTotals = {};
            for (let y = parseInt(fromDate.substring(0, 4)), mo = parseInt(fromDate.substring(5, 7));
                 `${y}-${String(mo).padStart(2, '0')}` <= toDate.substring(0, 7);
                 mo === 12 ? (y++, mo = 1) : mo++) {
                const ym = `${y}-${String(mo).padStart(2, '0')}`;
                const monthEnd = `${ym}-${String(new Date(y, mo, 0).getDate()).padStart(2, '0')}`;
                const start = fromDate > `${ym}-01` ? fromDate : `${ym}-01`;
                const end   = toDate < monthEnd ? toDate : monthEnd;
                const full  = start === `${ym}-01` && end === monthEnd;
                monthRows.push({ ym, start, end, label: full ? `${MON[mo - 1]}-${y}` : `${fmtD(start)} to ${fmtD(end)}` });
                monthTotals[ym] = { dr: 0, cr: 0 };
            }

            // Compute running balance
            let running = obNet;
            for (const row of rows) {
                const dr  = parseFloat(row.dr_amount || 0);
                const cr  = parseFloat(row.cr_amount || 0);
                running  += dr - cr;
                periodDr += dr;
                periodCr += cr;
                entries.push({
                    voucher_date: row.voucher_date,
                    voucher_no:   row.voucher_no,
                    voucher_type: row.voucher_type,
                    is_reversal:  row.is_reversal,
                    narration:    row.narration,
                    dr_amount:    dr,
                    cr_amount:    cr,
                    balance:      running
                });
                if (monthTotals[row.voucher_ym]) {
                    monthTotals[row.voucher_ym].dr += dr;
                    monthTotals[row.voucher_ym].cr += cr;
                }
            }

            // Month-wise closing (audit cross-check against SAP / bank statements).
            // First/last rows are clipped to the selected range, so a range shorter
            // than a month is a single row with its actual dates.
            let bal = obNet;
            for (const m of monthRows) {
                const t = monthTotals[m.ym];
                m.opening = bal;
                m.dr = t.dr;
                m.cr = t.cr;
                bal += t.dr - t.cr;
                m.closing = bal;
            }

            // Statement side of the Monthly Balances popup
            if (allowManualOb) {
                const sb = await loadStatementBook(ledger, locationCode);
                if (sb && sb.ambiguous) {
                    stmt = { ambiguous: sb.ambiguous.join(', ') };
                } else if (sb) {
                    const dayBefore = new Date(Date.UTC(+fromDate.substring(0, 4), +fromDate.substring(5, 7) - 1, +fromDate.substring(8, 10) - 1))
                        .toISOString().substring(0, 10);
                    stmt = {
                        nickname:  sb.nickname,
                        firstDate: fmtD(sb.firstDate),
                        lastDate:  fmtD(sb.lastDate),
                        opening:   sb.closingAt(dayBefore)
                    };
                    for (const m of monthRows) {
                        if (m.end < sb.firstDate) continue;    // statement not started yet
                        m.stmtClosing = sb.closingAt(m.end);
                        m.stmtPartial = m.end > sb.lastDate;   // statement ends before this row's end
                        m.diff = Math.round((m.closing - m.stmtClosing) * 100) / 100;
                    }
                }
            }
        }

        res.render('gl-ledger-report', {
            title:       'Ledger Report',
            user:        req.user,
            config:      require('../config/app-config').APP_CONFIGS,
            fromDate,
            toDate,
            ledgerId,
            ledger,
            obNet,
            entries,
            periodDr,
            periodCr,
            closingBalance: obNet + periodDr - periodCr,
            allowManualOb,
            manualOb:     allowManualOb ? manualObRaw : '',
            manualObSide,
            systemObNet,
            monthRows,
            stmt,
            VOUCHER_TYPES
        });
    } catch (err) {
        console.error('Ledger report error:', err);
        req.flash('error', 'Failed to load Ledger Report: ' + err.message);
        res.redirect('/gl/day-book');
    }
});

// ── Ledger Report: one month day by day vs the statement ─────────────────────
// GET /gl/ledger/daily?ledger_id=&start=&end=&opening=
// Drill-down from a Monthly Balances row. `opening` is that row's opening (book
// terms, Dr +), so the days add up to the row exactly. Returns every day with its
// closing and statement closing; days where the difference changes carry their
// GL and statement entries so the cause can be read off directly.
router.get('/ledger/daily', [isLoginEnsured, security.hasPermission('VIEW_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const ledgerId = parseInt(req.query.ledger_id);
    const start    = String(req.query.start || '');
    const end      = String(req.query.end || '');
    const opening  = parseFloat(req.query.opening);
    const ymdRe    = /^\d{4}-\d{2}-\d{2}$/;

    try {
        if ((await getLocationConfigValue(locationCode, 'GL_LEDGER_MANUAL_OPENING', 'N')) !== 'Y') {
            return res.status(403).json({ error: 'Not enabled for this location' });
        }
        if (!ledgerId || !ymdRe.test(start) || !ymdRe.test(end) || start > end || isNaN(opening)) {
            return res.status(400).json({ error: 'Invalid parameters' });
        }

        const ledgerRows = await db.sequelize.query(`
            SELECT ledger_id, ledger_name, source_type, source_id
            FROM gl_ledgers WHERE ledger_id = :ledgerId AND location_code = :locationCode
        `, { replacements: { ledgerId, locationCode }, type: db.Sequelize.QueryTypes.SELECT });
        if (!ledgerRows.length) return res.status(404).json({ error: 'Ledger not found' });

        const lines = await db.sequelize.query(`
            SELECT DATE_FORMAT(h.voucher_date, '%Y-%m-%d') AS d, h.voucher_no, h.voucher_type,
                   COALESCE(l.narration, h.narration) AS narration, l.dr_amount, l.cr_amount
            FROM gl_journal_lines l
            JOIN gl_journal_headers h ON h.voucher_id = l.voucher_id
            WHERE l.ledger_id = :ledgerId AND h.location_code = :locationCode
              AND h.voucher_date BETWEEN :start AND :end
            ORDER BY h.voucher_date, h.voucher_id, l.line_no
        `, { replacements: { ledgerId, locationCode, start, end }, type: db.Sequelize.QueryTypes.SELECT });
        const byDay = {};
        for (const l of lines) (byDay[l.d] = byDay[l.d] || []).push({
            voucher_no: l.voucher_no, voucher_type: l.voucher_type, narration: l.narration,
            dr: parseFloat(l.dr_amount || 0), cr: parseFloat(l.cr_amount || 0)
        });

        const sb = await loadStatementBook(ledgerRows[0], locationCode);
        const hasStmt = !!(sb && !sb.ambiguous);
        const addDay = (ymd, n) => new Date(Date.UTC(+ymd.substring(0, 4), +ymd.substring(5, 7) - 1, +ymd.substring(8, 10) + n))
            .toISOString().substring(0, 10);

        const r2 = (n) => Math.round(n * 100) / 100;
        let bal = opening;
        let prevDiff = hasStmt ? r2(opening - sb.closingAt(addDay(start, -1))) : null;
        const days = [];
        for (let d = start; d <= end; d = addDay(d, 1)) {
            const gl = byDay[d] || [];
            const dr = gl.reduce((s, x) => s + x.dr, 0);
            const cr = gl.reduce((s, x) => s + x.cr, 0);
            bal += dr - cr;
            const day = { date: d, dr, cr, closing: bal };
            if (hasStmt && d >= sb.firstDate) {
                day.stmtClosing = sb.closingAt(d);
                day.diff = r2(bal - day.stmtClosing);
                day.change = r2(day.diff - prevDiff);
                prevDiff = day.diff;
                if (Math.abs(day.change) >= 0.005) {
                    day.glEntries = gl;
                    day.stmtEntries = sb.rowsOn(d);
                }
            }
            days.push(day);
        }
        res.json({ hasStmt, stmtLastDate: hasStmt ? sb.lastDate : null, days });
    } catch (err) {
        console.error('Ledger daily error:', err);
        res.status(500).json({ error: 'Failed to load daily balances' });
    }
});

// ── Trial Balance ─────────────────────────────────────────────────────────────
// GET /gl/trial-balance?as_of_date=&show_zero=1

const NATURE_ORDER = { ASSETS: 1, LIABILITIES: 2, INCOME: 3, EXPENSES: 4 };

router.get('/trial-balance', [isLoginEnsured, security.hasPermission('VIEW_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const today     = new Date().toISOString().substring(0, 10);
    const asOfDate  = req.query.as_of_date || today;
    const showZero  = req.query.show_zero === '1';

    try {
        const rows = await db.sequelize.query(`
            SELECT
                g.group_name,
                g.group_nature,
                l.ledger_id,
                CONCAT(l.ledger_name, IF(l.active_flag = 'Y', '', ' (inactive)')) AS ledger_name,
                COALESCE(b.total_dr, 0) AS total_dr,
                COALESCE(b.total_cr, 0) AS total_cr
            FROM gl_ledgers l
            JOIN gl_ledger_groups g ON g.group_id = l.group_id
            LEFT JOIN (
                SELECT jl.ledger_id,
                       SUM(jl.dr_amount) AS total_dr,
                       SUM(jl.cr_amount) AS total_cr
                FROM gl_journal_lines jl
                JOIN gl_journal_headers jh ON jh.voucher_id = jl.voucher_id
                WHERE jh.location_code = :locationCode
                  AND jh.voucher_date  <= :asOfDate
                GROUP BY jl.ledger_id
            ) b ON b.ledger_id = l.ledger_id
            WHERE l.location_code = :locationCode
              AND (l.active_flag = 'Y' OR b.ledger_id IS NOT NULL)
            ORDER BY
                FIELD(g.group_nature, 'ASSETS', 'LIABILITIES', 'INCOME', 'EXPENSES'),
                g.group_name,
                l.ledger_name
        `, { replacements: { locationCode, asOfDate }, type: db.Sequelize.QueryTypes.SELECT });

        // Group ledgers and compute net DR/CR balance per ledger
        const groupMap = new Map();
        let grandDr = 0, grandCr = 0;

        for (const row of rows) {
            const net   = parseFloat(row.total_dr) - parseFloat(row.total_cr);
            const drBal = net > 0 ?  net : 0;
            const crBal = net < 0 ? -net : 0;

            if (!showZero && drBal === 0 && crBal === 0) continue;

            if (!groupMap.has(row.group_name)) {
                groupMap.set(row.group_name, {
                    group_name:   row.group_name,
                    group_nature: row.group_nature,
                    rows:         [],
                    subtotal_dr:  0,
                    subtotal_cr:  0
                });
            }
            const g = groupMap.get(row.group_name);
            g.rows.push({ ledger_id: row.ledger_id, ledger_name: row.ledger_name, dr_balance: drBal, cr_balance: crBal });
            g.subtotal_dr += drBal;
            g.subtotal_cr += crBal;
            grandDr       += drBal;
            grandCr       += crBal;
        }

        // Sort groups by nature order
        const groups = [...groupMap.values()].sort((a, b) =>
            (NATURE_ORDER[a.group_nature] || 9) - (NATURE_ORDER[b.group_nature] || 9)
        );

        res.render('gl-trial-balance', {
            title:      'Trial Balance',
            user:       req.user,
            config:     require('../config/app-config').APP_CONFIGS,
            asOfDate,
            showZero,
            groups,
            grandDr,
            grandCr,
            isBalanced: Math.abs(grandDr - grandCr) < 0.01
        });
    } catch (err) {
        console.error('Trial Balance error:', err);
        req.flash('error', 'Failed to load Trial Balance: ' + err.message);
        res.redirect('/gl/day-book');
    }
});

// ── Profit & Loss ─────────────────────────────────────────────────────────────
// GET /gl/profit-loss?from_date=&to_date=

router.get('/profit-loss', [isLoginEnsured, security.hasPermission('VIEW_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const today  = new Date();
    const fyYear = today.getMonth() >= 3 ? today.getFullYear() : today.getFullYear() - 1;
    const fromDate = req.query.from_date || `${fyYear}-04-01`;
    const toDate   = req.query.to_date   || `${fyYear + 1}-03-31`;

    try {
        const rows = await db.sequelize.query(`
            SELECT
                g.group_name,
                g.group_nature,
                l.ledger_id,
                CONCAT(l.ledger_name, IF(l.active_flag = 'Y', '', ' (inactive)')) AS ledger_name,
                COALESCE(b.total_dr, 0) AS total_dr,
                COALESCE(b.total_cr, 0) AS total_cr
            FROM gl_ledgers l
            JOIN gl_ledger_groups g ON g.group_id = l.group_id
            LEFT JOIN (
                SELECT jl.ledger_id,
                       SUM(jl.dr_amount) AS total_dr,
                       SUM(jl.cr_amount) AS total_cr
                FROM gl_journal_lines jl
                JOIN gl_journal_headers jh ON jh.voucher_id = jl.voucher_id
                WHERE jh.location_code = :locationCode
                  AND jh.voucher_date  BETWEEN :fromDate AND :toDate
                GROUP BY jl.ledger_id
            ) b ON b.ledger_id = l.ledger_id
            WHERE l.location_code = :locationCode
              AND g.group_nature  IN ('INCOME', 'EXPENSES')
              AND (b.total_dr IS NOT NULL OR b.total_cr IS NOT NULL)
            ORDER BY g.group_nature DESC, g.group_name, l.ledger_name
        `, { replacements: { locationCode, fromDate, toDate }, type: db.Sequelize.QueryTypes.SELECT });

        const incomeGroupMap  = new Map();
        const expenseGroupMap = new Map();
        let totalIncome = 0, totalExpenses = 0;

        for (const row of rows) {
            const dr  = parseFloat(row.total_dr);
            const cr  = parseFloat(row.total_cr);

            if (row.group_nature === 'INCOME') {
                const net = cr - dr;
                if (!incomeGroupMap.has(row.group_name))
                    incomeGroupMap.set(row.group_name, { group_name: row.group_name, rows: [], subtotal: 0 });
                const g = incomeGroupMap.get(row.group_name);
                g.rows.push({ ledger_id: row.ledger_id, ledger_name: row.ledger_name, amount: net });
                g.subtotal  += net;
                totalIncome += net;
            } else {
                const net = dr - cr;
                if (!expenseGroupMap.has(row.group_name))
                    expenseGroupMap.set(row.group_name, { group_name: row.group_name, rows: [], subtotal: 0 });
                const g = expenseGroupMap.get(row.group_name);
                g.rows.push({ ledger_id: row.ledger_id, ledger_name: row.ledger_name, amount: net });
                g.subtotal    += net;
                totalExpenses += net;
            }
        }

        // Stock-adjusted COGS — only for products with a gl_stock_opening_balance
        // seed for the FY covering fromDate. Never changes the per-ledger figures
        // above (those still match the trial balance); adds one visible
        // adjustment line per group instead, so the swap from raw invoiced
        // purchases to actual COGS (opening + purchases - closing) is auditable,
        // not a silent number change. See services/stock-valuation-service.js.
        const [fy] = await db.sequelize.query(`
            SELECT fy_id FROM gl_financial_years
            WHERE location_code = :locationCode AND :fromDate BETWEEN start_date AND end_date
            LIMIT 1
        `, { replacements: { locationCode, fromDate }, type: db.Sequelize.QueryTypes.SELECT });

        if (fy) {
            const stockResults = await stockValuationService.computeStockCOGS(locationCode, fy.fy_id, fromDate, toDate);

            if (stockResults.length) {
                const productLedgers = await db.sequelize.query(`
                    SELECT product_id, ledger_id FROM gl_product_ledger_map
                    WHERE location_code = :locationCode AND map_type = 'PURCHASE'
                `, { replacements: { locationCode }, type: db.Sequelize.QueryTypes.SELECT });
                const ledgerByProduct = new Map(productLedgers.map(r => [r.product_id, r.ledger_id]));

                // Multiple products can share one purchase ledger (e.g. MS and
                // HSD both post to "PURCHASE DIESEL EBMS" for SFS) — aggregate
                // computed COGS by ledger before comparing against that
                // ledger's raw total, or a shared ledger gets compared against
                // itself twice and produces nonsense.
                const stockCogsByLedger = new Map();
                for (const r of stockResults) {
                    const ledgerId = ledgerByProduct.get(r.productId);
                    if (!ledgerId) continue;
                    stockCogsByLedger.set(ledgerId, (stockCogsByLedger.get(ledgerId) || 0) + r.cogs);
                }

                let totalAdjustment = 0;
                for (const [ledgerId, cogs] of stockCogsByLedger) {
                    const rawRow = rows.find(row => row.ledger_id === ledgerId);
                    const rawAmount = rawRow ? (parseFloat(rawRow.total_dr) - parseFloat(rawRow.total_cr)) : 0;
                    totalAdjustment += (cogs - rawAmount);
                }

                if (Math.abs(totalAdjustment) > 0.01 && expenseGroupMap.has('Purchase Accounts')) {
                    const g = expenseGroupMap.get('Purchase Accounts');
                    g.rows.push({
                        ledger_id: null,
                        ledger_name: 'Stock Adjustment (Opening + Purchases − Closing vs. Invoiced)',
                        amount: totalAdjustment
                    });
                    g.subtotal    += totalAdjustment;
                    totalExpenses += totalAdjustment;
                }
            }
        }

        res.render('gl-profit-loss', {
            title:          'Profit & Loss',
            user:           req.user,
            config:         require('../config/app-config').APP_CONFIGS,
            fromDate,
            toDate,
            incomeGroups:   [...incomeGroupMap.values()],
            expenseGroups:  [...expenseGroupMap.values()],
            totalIncome,
            totalExpenses,
            netPL:          totalIncome - totalExpenses
        });
    } catch (err) {
        console.error('P&L error:', err);
        req.flash('error', 'Failed to load P&L: ' + err.message);
        res.redirect('/gl/day-book');
    }
});

// ── Balance Sheet ─────────────────────────────────────────────────────────────
// GET /gl/balance-sheet?as_of_date=

router.get('/balance-sheet', [isLoginEnsured, security.hasPermission('VIEW_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const today    = new Date().toISOString().substring(0, 10);
    const asOfDate = req.query.as_of_date || today;

    try {
        // Asset and liability balances cumulative up to asOfDate
        const rows = await db.sequelize.query(`
            SELECT
                g.group_name,
                g.group_nature,
                l.ledger_id,
                CONCAT(l.ledger_name, IF(l.active_flag = 'Y', '', ' (inactive)')) AS ledger_name,
                COALESCE(b.total_dr, 0) AS total_dr,
                COALESCE(b.total_cr, 0) AS total_cr
            FROM gl_ledgers l
            JOIN gl_ledger_groups g ON g.group_id = l.group_id
            LEFT JOIN (
                SELECT jl.ledger_id,
                       SUM(jl.dr_amount) AS total_dr,
                       SUM(jl.cr_amount) AS total_cr
                FROM gl_journal_lines jl
                JOIN gl_journal_headers jh ON jh.voucher_id = jl.voucher_id
                WHERE jh.location_code = :locationCode
                  AND jh.voucher_date  <= :asOfDate
                GROUP BY jl.ledger_id
            ) b ON b.ledger_id = l.ledger_id
            WHERE l.location_code = :locationCode
              AND g.group_nature  IN ('ASSETS', 'LIABILITIES')
              AND (b.total_dr IS NOT NULL OR b.total_cr IS NOT NULL)
            ORDER BY g.group_nature, g.group_name, l.ledger_name
        `, { replacements: { locationCode, asOfDate }, type: db.Sequelize.QueryTypes.SELECT });

        // Net P&L from inception to asOfDate — rolled into equity on liabilities side
        const plRows = await db.sequelize.query(`
            SELECT
                COALESCE(SUM(CASE WHEN g.group_nature = 'INCOME'   THEN jl.cr_amount - jl.dr_amount ELSE 0 END), 0) AS total_income,
                COALESCE(SUM(CASE WHEN g.group_nature = 'EXPENSES' THEN jl.dr_amount - jl.cr_amount ELSE 0 END), 0) AS total_expenses
            FROM gl_journal_lines jl
            JOIN gl_journal_headers jh ON jh.voucher_id = jl.voucher_id
            JOIN gl_ledgers l          ON l.ledger_id   = jl.ledger_id
            JOIN gl_ledger_groups g    ON g.group_id    = l.group_id
            WHERE jh.location_code = :locationCode
              AND jh.voucher_date  <= :asOfDate
              AND g.group_nature   IN ('INCOME', 'EXPENSES')
        `, { replacements: { locationCode, asOfDate }, type: db.Sequelize.QueryTypes.SELECT });

        const netPL = parseFloat(plRows[0].total_income) - parseFloat(plRows[0].total_expenses);

        const assetGroupMap     = new Map();
        const liabilityGroupMap = new Map();
        let totalAssets = 0, totalLiabilities = 0;

        for (const row of rows) {
            const dr  = parseFloat(row.total_dr);
            const cr  = parseFloat(row.total_cr);

            if (row.group_nature === 'ASSETS') {
                const net = dr - cr;
                if (!assetGroupMap.has(row.group_name))
                    assetGroupMap.set(row.group_name, { group_name: row.group_name, rows: [], subtotal: 0 });
                const g = assetGroupMap.get(row.group_name);
                g.rows.push({ ledger_id: row.ledger_id, ledger_name: row.ledger_name, amount: net });
                g.subtotal   += net;
                totalAssets  += net;
            } else {
                const net = cr - dr;
                if (!liabilityGroupMap.has(row.group_name))
                    liabilityGroupMap.set(row.group_name, { group_name: row.group_name, rows: [], subtotal: 0 });
                const g = liabilityGroupMap.get(row.group_name);
                g.rows.push({ ledger_id: row.ledger_id, ledger_name: row.ledger_name, amount: net });
                g.subtotal        += net;
                totalLiabilities  += net;
            }
        }

        const totalLiabilitiesAndPL = totalLiabilities + netPL;

        res.render('gl-balance-sheet', {
            title:                  'Balance Sheet',
            user:                   req.user,
            config:                 require('../config/app-config').APP_CONFIGS,
            asOfDate,
            assetGroups:            [...assetGroupMap.values()],
            liabilityGroups:        [...liabilityGroupMap.values()],
            totalAssets,
            totalLiabilities,
            netPL,
            totalLiabilitiesAndPL,
            isBalanced:             Math.abs(totalAssets - totalLiabilitiesAndPL) < 0.01
        });
    } catch (err) {
        console.error('Balance Sheet error:', err);
        req.flash('error', 'Failed to load Balance Sheet: ' + err.message);
        res.redirect('/gl/day-book');
    }
});

// ── Manual Journal ────────────────────────────────────────────────────────────

const MANUAL_JOURNAL_TYPES = ['JOURNAL', 'PAYMENT', 'RECEIPT', 'CONTRA'];
const VOUCHER_PREFIXES_MAP  = { JOURNAL:'JNL', PAYMENT:'PMT', RECEIPT:'RCT', CONTRA:'CNT' };

async function getFyId(locationCode, date) {
    const rows = await db.sequelize.query(`
        SELECT fy_id FROM gl_financial_years
        WHERE location_code = :locationCode
          AND :date BETWEEN start_date AND end_date
        LIMIT 1
    `, { replacements: { locationCode, date }, type: db.Sequelize.QueryTypes.SELECT });
    return rows[0] ? rows[0].fy_id : null;
}

async function nextVoucherNo(locationCode, fyId, vType) {
    const prefix  = VOUCHER_PREFIXES_MAP[vType] || 'JNL';
    const seqRows = await db.sequelize.query(`
        SELECT COALESCE(MAX(
            CAST(SUBSTRING(voucher_no, LOCATE('-', voucher_no) + 1) AS UNSIGNED)
        ), 0) + 1 AS next_no
        FROM gl_journal_headers
        WHERE location_code = :locationCode
          AND fy_id         = :fyId
          AND voucher_type  = :vType
          AND voucher_no IS NOT NULL
    `, { replacements: { locationCode, fyId, vType }, type: db.Sequelize.QueryTypes.SELECT });
    return `${prefix}-${String(seqRows[0].next_no).padStart(4, '0')}`;
}

// GET /gl/journal — list
router.get('/journal', [isLoginEnsured, security.hasPermission('VIEW_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const today    = new Date().toISOString().substring(0, 10);
    const fromDate = req.query.from_date || today.substring(0, 8) + '01';
    const toDate   = req.query.to_date   || today;

    try {
        const journals = await db.sequelize.query(`
            SELECT
                h.voucher_id,
                DATE_FORMAT(h.voucher_date, '%d-%b-%Y') AS voucher_date,
                h.voucher_no,
                h.voucher_type,
                h.narration,
                h.is_reversal,
                h.posted_by,
                SUM(l.dr_amount) AS total_amount
            FROM gl_journal_headers h
            JOIN gl_journal_lines l ON l.voucher_id = h.voucher_id
            WHERE h.location_code = :locationCode
              AND h.source_type   = 'MANUAL_JOURNAL'
              AND h.voucher_date  BETWEEN :fromDate AND :toDate
            GROUP BY h.voucher_id
            ORDER BY h.voucher_date DESC, h.voucher_id DESC
            LIMIT 200
        `, { replacements: { locationCode, fromDate, toDate }, type: db.Sequelize.QueryTypes.SELECT });

        res.render('gl-journal-list', {
            title:    'Manual Journals',
            user:     req.user,
            config:   require('../config/app-config').APP_CONFIGS,
            fromDate,
            toDate,
            journals,
            messages: req.flash()
        });
    } catch (err) {
        console.error('Journal list error:', err);
        req.flash('error', err.message);
        res.redirect('/gl/day-book');
    }
});

// GET /gl/journal/new — blank form
router.get('/journal/new', [isLoginEnsured, security.isAdminOrPermission('MANAGE_GL_ACCOUNTING')], function(req, res) {
    const today = new Date().toISOString().substring(0, 10);
    res.render('gl-journal-form', {
        title:        'New Manual Journal',
        user:         req.user,
        config:       require('../config/app-config').APP_CONFIGS,
        voucher:      null,
        lines:        [],
        readOnly:     false,
        voucherDate:  today,
        MANUAL_JOURNAL_TYPES,
        messages:     req.flash()
    });
});

// GET /gl/journal/:id — view
router.get('/journal/:id', [isLoginEnsured, security.hasPermission('VIEW_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const voucherId    = parseInt(req.params.id);

    try {
        const [hRows, lines] = await Promise.all([
            db.sequelize.query(`
                SELECT h.*,
                       DATE_FORMAT(h.voucher_date, '%d-%b-%Y')    AS fmt_date,
                       DATE_FORMAT(h.voucher_date, '%Y-%m-%d')    AS raw_date,
                       rv.voucher_no                              AS reversal_of_no
                FROM gl_journal_headers h
                LEFT JOIN gl_journal_headers rv ON rv.voucher_id = h.reversal_of_voucher_id
                WHERE h.voucher_id    = :voucherId
                  AND h.location_code = :locationCode
            `, { replacements: { voucherId, locationCode }, type: db.Sequelize.QueryTypes.SELECT }),
            db.sequelize.query(`
                SELECT l.line_no, l.ledger_id, gl.ledger_name, l.dr_amount, l.cr_amount, l.narration
                FROM gl_journal_lines l
                JOIN gl_ledgers gl ON gl.ledger_id = l.ledger_id
                WHERE l.voucher_id = :voucherId
                ORDER BY l.line_no
            `, { replacements: { voucherId }, type: db.Sequelize.QueryTypes.SELECT })
        ]);

        if (!hRows.length) {
            req.flash('error', 'Journal not found');
            return res.redirect('/gl/journal');
        }

        res.render('gl-journal-form', {
            title:        `Journal ${hRows[0].voucher_no}`,
            user:         req.user,
            config:       require('../config/app-config').APP_CONFIGS,
            voucher:      hRows[0],
            lines,
            readOnly:     true,
            voucherDate:  hRows[0].raw_date,
            MANUAL_JOURNAL_TYPES,
            messages:     req.flash()
        });
    } catch (err) {
        console.error('Journal view error:', err);
        req.flash('error', err.message);
        res.redirect('/gl/journal');
    }
});

// POST /gl/api/journal — save new journal
router.post('/api/journal', [isLoginEnsured, security.isAdminOrPermission('MANAGE_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const postedBy     = req.user.username || String(req.user.Person_id);
    const { voucher_type, voucher_date, narration, lines } = req.body;

    try {
        if (!voucher_date) throw new Error('Voucher date is required');
        if (!Array.isArray(lines) || lines.length < 2) throw new Error('At least 2 journal lines are required');

        const totalDr = lines.reduce((s, l) => s + parseFloat(l.dr_amount || 0), 0);
        const totalCr = lines.reduce((s, l) => s + parseFloat(l.cr_amount || 0), 0);
        if (Math.abs(totalDr - totalCr) > 0.005)
            throw new Error(`Journal does not balance: DR ${totalDr.toFixed(2)} vs CR ${totalCr.toFixed(2)}`);

        const vType = MANUAL_JOURNAL_TYPES.includes(voucher_type) ? voucher_type : 'JOURNAL';
        const fyId  = await getFyId(locationCode, voucher_date);
        if (!fyId) throw new Error(`No financial year found for date ${voucher_date}`);

        const voucherNo = await nextVoucherNo(locationCode, fyId, vType);

        const [voucherId] = await db.sequelize.query(`
            INSERT INTO gl_journal_headers
                (location_code, fy_id, voucher_type, voucher_date, voucher_no,
                 narration, source_type, source_id, is_reversal, is_exported, posted_by, created_by)
            VALUES
                (:locationCode, :fyId, :vType, :voucher_date, :voucherNo,
                 :narration, 'MANUAL_JOURNAL', NULL, 'N', 'N', :postedBy, :postedBy)
        `, {
            replacements: { locationCode, fyId, vType, voucher_date, voucherNo, narration: narration || '', postedBy },
            type: db.Sequelize.QueryTypes.INSERT
        });

        for (let i = 0; i < lines.length; i++) {
            const { ledger_id, dr_amount, cr_amount, narration: ln } = lines[i];
            await db.sequelize.query(`
                INSERT INTO gl_journal_lines
                    (voucher_id, line_no, ledger_id, dr_amount, cr_amount, narration, created_by)
                VALUES (:voucherId, :lineNo, :ledgerId, :drAmount, :crAmount, :lineNarration, :postedBy)
            `, {
                replacements: {
                    voucherId, lineNo: i + 1, ledgerId: parseInt(ledger_id),
                    drAmount: parseFloat(dr_amount || 0), crAmount: parseFloat(cr_amount || 0),
                    lineNarration: ln || null, postedBy
                },
                type: db.Sequelize.QueryTypes.INSERT
            });
        }

        res.json({ success: true, voucher_id: voucherId, voucher_no: voucherNo });
    } catch (err) {
        console.error('Journal save error:', err);
        res.status(400).json({ success: false, error: err.message });
    }
});

// POST /gl/api/journal/:id/reverse — create reversal voucher
router.post('/api/journal/:id/reverse', [isLoginEnsured, security.isAdminOrPermission('MANAGE_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const postedBy     = req.user.username || String(req.user.Person_id);
    const voucherId    = parseInt(req.params.id);

    try {
        const [hRows, lines] = await Promise.all([
            db.sequelize.query(`SELECT * FROM gl_journal_headers WHERE voucher_id = :voucherId AND location_code = :locationCode`,
                { replacements: { voucherId, locationCode }, type: db.Sequelize.QueryTypes.SELECT }),
            db.sequelize.query(`SELECT * FROM gl_journal_lines WHERE voucher_id = :voucherId ORDER BY line_no`,
                { replacements: { voucherId }, type: db.Sequelize.QueryTypes.SELECT })
        ]);

        if (!hRows.length) throw new Error('Journal not found');
        const orig = hRows[0];

        const today  = new Date().toISOString().substring(0, 10);
        const fyId   = await getFyId(locationCode, today);
        if (!fyId) throw new Error(`No financial year found for today (${today})`);

        const voucherNo = await nextVoucherNo(locationCode, fyId, orig.voucher_type);

        const [reversalId] = await db.sequelize.query(`
            INSERT INTO gl_journal_headers
                (location_code, fy_id, voucher_type, voucher_date, voucher_no,
                 narration, source_type, source_id, is_reversal, reversal_of_voucher_id,
                 is_exported, posted_by, created_by)
            VALUES
                (:locationCode, :fyId, :vType, :today, :voucherNo,
                 :narration, 'MANUAL_JOURNAL', NULL, 'Y', :origId,
                 'N', :postedBy, :postedBy)
        `, {
            replacements: {
                locationCode, fyId, vType: orig.voucher_type, today, voucherNo,
                narration: `REVERSAL of ${orig.voucher_no} — ${orig.narration || ''}`,
                origId: voucherId, postedBy
            },
            type: db.Sequelize.QueryTypes.INSERT
        });

        for (let i = 0; i < lines.length; i++) {
            const l = lines[i];
            await db.sequelize.query(`
                INSERT INTO gl_journal_lines
                    (voucher_id, line_no, ledger_id, dr_amount, cr_amount, narration, created_by)
                VALUES (:reversalId, :lineNo, :ledgerId, :drAmount, :crAmount, :lineNarration, :postedBy)
            `, {
                replacements: {
                    reversalId, lineNo: i + 1, ledgerId: l.ledger_id,
                    drAmount: parseFloat(l.cr_amount || 0),
                    crAmount: parseFloat(l.dr_amount || 0),
                    lineNarration: l.narration, postedBy
                },
                type: db.Sequelize.QueryTypes.INSERT
            });
        }

        res.json({ success: true, voucher_id: reversalId, voucher_no: voucherNo });
    } catch (err) {
        console.error('Journal reversal error:', err);
        res.status(400).json({ success: false, error: err.message });
    }
});

// ── Ledger Groups ─────────────────────────────────────────────────────────────
// GET /gl/ledger-groups

router.get('/ledger-groups', [isLoginEnsured, security.hasPermission('VIEW_GL_ACCOUNTING')], function(req, res) {
    res.redirect('/gl/ledgers#tab-groups');
});

router.post('/api/ledger-groups', [isLoginEnsured, security.isAdminOrPermission('MANAGE_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const { group_name, group_nature } = req.body;
    const NATURES = ['ASSETS', 'LIABILITIES', 'INCOME', 'EXPENSES'];
    if (!group_name || !NATURES.includes(group_nature))
        return res.status(400).json({ success: false, error: 'group_name and valid group_nature are required' });
    try {
        const [[exists]] = await db.sequelize.query(
            `SELECT group_id FROM gl_ledger_groups WHERE location_code=:locationCode AND group_name=:group_name LIMIT 1`,
            { replacements: { locationCode, group_name }, type: db.Sequelize.QueryTypes.SELECT }
        );
        if (exists) return res.status(400).json({ success: false, error: 'A group with this name already exists' });

        const [groupId] = await db.sequelize.query(`
            INSERT INTO gl_ledger_groups (location_code, group_name, group_nature, created_by, updated_by)
            VALUES (:locationCode, :group_name, :group_nature, :user, :user)
        `, { replacements: { locationCode, group_name, group_nature, user: req.user.username || String(req.user.Person_id) }, type: db.Sequelize.QueryTypes.INSERT });
        res.json({ success: true, group_id: groupId });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

router.put('/api/ledger-groups/:id', [isLoginEnsured, security.isAdminOrPermission('MANAGE_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const groupId = parseInt(req.params.id);
    const { group_name, group_nature } = req.body;
    const NATURES = ['ASSETS', 'LIABILITIES', 'INCOME', 'EXPENSES'];
    if (!group_name || !NATURES.includes(group_nature))
        return res.status(400).json({ success: false, error: 'group_name and valid group_nature are required' });
    try {
        await db.sequelize.query(`
            UPDATE gl_ledger_groups SET group_name=:group_name, group_nature=:group_nature, updated_by=:user
            WHERE group_id=:groupId AND location_code=:locationCode
        `, { replacements: { groupId, locationCode, group_name, group_nature, user: req.user.username || String(req.user.Person_id) }, type: db.Sequelize.QueryTypes.UPDATE });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

router.delete('/api/ledger-groups/:id', [isLoginEnsured, security.isAdminOrPermission('MANAGE_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const groupId = parseInt(req.params.id);
    try {
        const [rows] = await db.sequelize.query(
            `SELECT COUNT(*) AS cnt FROM gl_ledgers WHERE group_id=:groupId`,
            { replacements: { groupId }, type: db.Sequelize.QueryTypes.SELECT }
        );
        if (rows.cnt > 0)
            return res.status(400).json({ success: false, error: `Cannot delete — ${rows.cnt} ledger(s) assigned to this group` });
        await db.sequelize.query(
            `DELETE FROM gl_ledger_groups WHERE group_id=:groupId AND location_code=:locationCode`,
            { replacements: { groupId, locationCode }, type: db.Sequelize.QueryTypes.DELETE }
        );
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// ── Ledgers ───────────────────────────────────────────────────────────────────
// GET /gl/ledgers

router.get('/ledgers', [isLoginEnsured, security.hasPermission('VIEW_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    try {
        const [ledgers, groups] = await Promise.all([
            db.sequelize.query(`
                SELECT l.ledger_id, l.ledger_name, l.tally_ledger_name, l.active_flag,
                       g.group_id, g.group_name, g.group_nature,
                       l.source_type, l.source_id,
                       cl.Company_Name AS linked_customer_name
                FROM gl_ledgers l
                JOIN gl_ledger_groups g ON g.group_id = l.group_id
                LEFT JOIN m_credit_list cl ON cl.creditlist_id = l.source_id AND l.source_type IN ('CUSTOMER','CREDIT')
                WHERE l.location_code = :locationCode
                ORDER BY FIELD(g.group_nature,'ASSETS','LIABILITIES','INCOME','EXPENSES'), g.group_name, l.ledger_name
            `, { replacements: { locationCode }, type: db.Sequelize.QueryTypes.SELECT }),
            db.sequelize.query(`
                SELECT g.group_id, g.group_name, g.group_nature,
                       COUNT(l.ledger_id) AS ledger_count
                FROM gl_ledger_groups g
                LEFT JOIN gl_ledgers l ON l.group_id = g.group_id AND l.active_flag = 'Y'
                WHERE g.location_code = :locationCode
                GROUP BY g.group_id
                ORDER BY FIELD(g.group_nature,'ASSETS','LIABILITIES','INCOME','EXPENSES'), g.group_name
            `, { replacements: { locationCode }, type: db.Sequelize.QueryTypes.SELECT })
        ]);

        const activeTallyBatch = await getActiveTallyBatchSummary(locationCode);

        res.render('gl-ledgers', {
            title:    'Ledger Master',
            user:     req.user,
            config:   require('../config/app-config').APP_CONFIGS,
            ledgers,
            groups,
            activeTallyBatch,
            messages: req.flash()
        });
    } catch (err) {
        console.error('Ledgers error:', err);
        req.flash('error', err.message);
        res.redirect('/gl/day-book');
    }
});

// ── Setup Check ──────────────────────────────────────────────────────────────
// GET /gl/setup-check — checklist of everything that must be in place before
// GL accounting is actually usable for a location: FY, the enable flag,
// product ledger mapping, static ledger map review, and CREDIT/SUPPLIER/BANK
// ledger master coverage.

const ENGINE_REQUIRED_LEDGERS = [
    'Unclassified Bank Transaction', 'Unclassified Cashflow', 'General Adjustment',
    'Opening Balance Equity', 'Digital Vendor Charges', 'POS Rental Charges',
];

async function buildSetupCheck(locationCode) {
    const [fyRows, enabledRows, salesMissing, purchaseMissing,
           outputCgstMissing, outputSgstMissing, inputCgstMissing, inputSgstMissing,
           staticUnreviewed, creditMissing, supplierMissing, bankMissing, tallyMappedRows,
           systemLedgerRows, headsNoMap, stockNotSeeded] = await Promise.all([

        db.sequelize.query(
            `SELECT fy_id, fy_name, start_date, end_date, is_current, is_closed
             FROM gl_financial_years WHERE location_code = :locationCode ORDER BY start_date DESC`,
            { replacements: { locationCode }, type: db.Sequelize.QueryTypes.SELECT }),

        db.sequelize.query(
            `SELECT is_gl_accounting_enabled(:locationCode) AS enabled`,
            { replacements: { locationCode }, type: db.Sequelize.QueryTypes.SELECT }),

        // SALES ledger — required for every product sold at this location
        db.sequelize.query(
            `SELECT p.product_id, p.product_name
             FROM m_product p
             WHERE p.location_code = :locationCode
             AND NOT EXISTS (SELECT 1 FROM gl_product_ledger_map m
                 WHERE m.location_code = p.location_code AND m.product_id = p.product_id AND m.map_type = 'SALES')
             ORDER BY p.product_name`,
            { replacements: { locationCode }, type: db.Sequelize.QueryTypes.SELECT }),

        // PURCHASE ledger — only products actually bought via tank/lubes invoices
        db.sequelize.query(
            `SELECT p.product_id, p.product_name
             FROM m_product p
             WHERE p.location_code = :locationCode AND (p.is_tank_product = 1 OR p.is_lube_product = 1)
             AND NOT EXISTS (SELECT 1 FROM gl_product_ledger_map m
                 WHERE m.location_code = p.location_code AND m.product_id = p.product_id AND m.map_type = 'PURCHASE')
             ORDER BY p.product_name`,
            { replacements: { locationCode }, type: db.Sequelize.QueryTypes.SELECT }),

        // GST output ledgers — only for products actually taxed
        db.sequelize.query(
            `SELECT p.product_id, p.product_name, p.cgst_percent
             FROM m_product p
             WHERE p.location_code = :locationCode AND p.cgst_percent > 0
             AND NOT EXISTS (SELECT 1 FROM gl_product_ledger_map m
                 WHERE m.location_code = p.location_code AND m.product_id = p.product_id AND m.map_type = 'OUTPUT_CGST')
             ORDER BY p.product_name`,
            { replacements: { locationCode }, type: db.Sequelize.QueryTypes.SELECT }),
        db.sequelize.query(
            `SELECT p.product_id, p.product_name, p.sgst_percent
             FROM m_product p
             WHERE p.location_code = :locationCode AND p.sgst_percent > 0
             AND NOT EXISTS (SELECT 1 FROM gl_product_ledger_map m
                 WHERE m.location_code = p.location_code AND m.product_id = p.product_id AND m.map_type = 'OUTPUT_SGST')
             ORDER BY p.product_name`,
            { replacements: { locationCode }, type: db.Sequelize.QueryTypes.SELECT }),

        // GST input ledgers — only for taxed products that are also purchased
        db.sequelize.query(
            `SELECT p.product_id, p.product_name, p.cgst_percent
             FROM m_product p
             WHERE p.location_code = :locationCode AND p.cgst_percent > 0 AND (p.is_tank_product = 1 OR p.is_lube_product = 1)
             AND NOT EXISTS (SELECT 1 FROM gl_product_ledger_map m
                 WHERE m.location_code = p.location_code AND m.product_id = p.product_id AND m.map_type = 'INPUT_CGST')
             ORDER BY p.product_name`,
            { replacements: { locationCode }, type: db.Sequelize.QueryTypes.SELECT }),
        db.sequelize.query(
            `SELECT p.product_id, p.product_name, p.sgst_percent
             FROM m_product p
             WHERE p.location_code = :locationCode AND p.sgst_percent > 0 AND (p.is_tank_product = 1 OR p.is_lube_product = 1)
             AND NOT EXISTS (SELECT 1 FROM gl_product_ledger_map m
                 WHERE m.location_code = p.location_code AND m.product_id = p.product_id AND m.map_type = 'INPUT_SGST')
             ORDER BY p.product_name`,
            { replacements: { locationCode }, type: db.Sequelize.QueryTypes.SELECT }),

        // Static ledger map — rows still awaiting a reviewed POST/SKIP decision
        db.sequelize.query(
            `SELECT map_id, ledger_name FROM gl_static_ledger_map
             WHERE location_code = :locationCode AND treatment IS NULL
             ORDER BY ledger_name`,
            { replacements: { locationCode }, type: db.Sequelize.QueryTypes.SELECT }),

        // CREDIT / SUPPLIER / BANK master rows with no linked gl_ledgers row
        db.sequelize.query(
            `SELECT cl.creditlist_id, cl.Company_Name AS name
             FROM m_credit_list cl
             LEFT JOIN gl_ledgers l ON l.source_type = 'CREDIT' AND l.source_id = cl.creditlist_id AND l.location_code = cl.location_code
             WHERE cl.location_code = :locationCode AND l.ledger_id IS NULL
             ORDER BY cl.Company_Name`,
            { replacements: { locationCode }, type: db.Sequelize.QueryTypes.SELECT }),
        db.sequelize.query(
            `SELECT s.supplier_id, s.supplier_name AS name
             FROM m_supplier s
             LEFT JOIN gl_ledgers l ON l.source_type = 'SUPPLIER' AND l.source_id = s.supplier_id AND l.location_code = s.location_code
             WHERE s.location_code = :locationCode AND l.ledger_id IS NULL
             ORDER BY s.supplier_name`,
            { replacements: { locationCode }, type: db.Sequelize.QueryTypes.SELECT }),
        db.sequelize.query(
            `SELECT b.bank_id, b.bank_name AS name
             FROM m_bank b
             LEFT JOIN gl_ledgers l ON l.source_type = 'BANK' AND l.source_id = b.bank_id AND l.location_code = b.location_code
             WHERE b.location_code = :locationCode AND b.is_oil_company <> 'Y' AND l.ledger_id IS NULL
             ORDER BY b.bank_name`,
            { replacements: { locationCode }, type: db.Sequelize.QueryTypes.SELECT }),

        // Any ledger with tally_ledger_name set means the Tally Import screen
        // was used at least once for this location (that's the only place
        // which writes to that column). Zero rows = the Tally master file has
        // never been uploaded and matched here.
        db.sequelize.query(
            `SELECT COUNT(*) AS c FROM gl_ledgers WHERE location_code = :locationCode AND active_flag = 'Y' AND tally_ledger_name IS NOT NULL`,
            { replacements: { locationCode }, type: db.Sequelize.QueryTypes.SELECT }),

        // Ledgers the engine resolves by name and errors without
        db.sequelize.query(
            `SELECT ledger_name FROM gl_ledgers WHERE location_code = :locationCode AND ledger_name IN (:names)`,
            { replacements: { locationCode, names: ENGINE_REQUIRED_LEDGERS }, type: db.Sequelize.QueryTypes.SELECT }),

        // Active heads with no map row post to Unclassified, and the Static
        // Ledger Map screen can only edit rows, so they can't be reviewed there.
        db.sequelize.query(
            `SELECT ah.account_head_name AS name FROM m_account_heads ah
             WHERE ah.location_code = :locationCode AND ah.active_flag = 'Y'
             AND NOT EXISTS (SELECT 1 FROM gl_static_ledger_map m
                 WHERE m.location_code = ah.location_code AND m.ledger_name = ah.account_head_name)
             ORDER BY ah.account_head_name`,
            { replacements: { locationCode }, type: db.Sequelize.QueryTypes.SELECT }),

        // Product Master opening inside a financial year with no P&L row for that year
        db.sequelize.query(
            `SELECT p.product_name AS name
             FROM t_lubes_stock_adjustment a
             JOIN m_product p ON p.product_id = a.product_id
             JOIN gl_financial_years fy ON fy.location_code = a.location_code
                  AND a.adjustment_date BETWEEN fy.start_date AND fy.end_date
             WHERE a.location_code = :locationCode AND a.adjustment_type = 'OPENING' AND a.qty > 0
             AND NOT EXISTS (SELECT 1 FROM gl_stock_opening_balance s
                 WHERE s.location_code = a.location_code AND s.product_id = a.product_id AND s.fy_id = fy.fy_id)
             ORDER BY p.product_name`,
            { replacements: { locationCode }, type: db.Sequelize.QueryTypes.SELECT }),
    ]);

    const foundSystemLedgers = new Set(systemLedgerRows.map(r => r.ledger_name.toLowerCase()));
    const systemMissing = ENGINE_REQUIRED_LEDGERS.filter(n => !foundSystemLedgers.has(n.toLowerCase()));

    const currentFy = fyRows.find(r => r.is_current === 'Y') || null;
    const glEnabled = !!(enabledRows[0] && enabledRows[0].enabled);
    const tallyMapped = tallyMappedRows[0] ? tallyMappedRows[0].c : 0;

    const productMappingItems = [
        { label: 'Sales ledger',          rows: salesMissing },
        { label: 'Purchase ledger',       rows: purchaseMissing },
        { label: 'Output CGST ledger',    rows: outputCgstMissing },
        { label: 'Output SGST ledger',    rows: outputSgstMissing },
        { label: 'Input CGST ledger',     rows: inputCgstMissing },
        { label: 'Input SGST ledger',     rows: inputSgstMissing },
    ];
    const productMappingMissingCount = productMappingItems.reduce((sum, i) => sum + i.rows.length, 0);

    const checks = [
        {
            key: 'fy', label: 'Financial Year',
            pass: !!currentFy,
            detail: currentFy
                ? `Current FY: ${currentFy.fy_name} (${currentFy.start_date} to ${currentFy.end_date})${currentFy.is_closed === 'Y' ? ' — CLOSED' : ''}`
                : 'No current financial year found for this location.'
        },
        {
            key: 'enabled', label: 'Automatic Accounting', severity: 'warning',
            pass: glEnabled,
            // This flag only gates the DB triggers that raise events in real
            // time as transactions happen (GL_ACCOUNTING_TRIGGER_ENABLED).
            // Generate Missing Events / Create Accounting in GL Control don't
            // check it and work either way — so "off" here means new activity
            // won't auto-queue, not that GL can't be run manually for this location.
            // Not a blocker: warning severity, not the default (fail = red/ATTENTION).
            detail: glEnabled
                ? 'GL_ACCOUNTING_TRIGGER_ENABLED = Y — new transactions automatically queue GL events for this location'
                : 'Automatic Accounting is disabled for this location — new transactions will NOT auto-queue GL events. Manual Create Accounting / Generate Missing Events in GL Control still work regardless of this setting.'
        },
        {
            key: 'tally_import', label: 'Tally Master Mapping', severity: 'warning',
            pass: tallyMapped > 0,
            detail: tallyMapped > 0
                ? `${tallyMapped} ledger(s) matched via Tally Import for this location.`
                : 'The Tally master file has never been uploaded and matched for this location (Tally Import). Exports will use PetroMath\'s own ledger names until this is done.'
        },
        {
            key: 'product_map', label: 'Product Ledger Mapping',
            pass: productMappingMissingCount === 0,
            detail: productMappingMissingCount === 0 ? 'All required product mappings are present.' : `${productMappingMissingCount} mapping(s) missing across ${productMappingItems.filter(i => i.rows.length).length} category(ies).`,
            items: productMappingItems
        },
        {
            key: 'static_map', label: 'Static Ledger Map',
            pass: staticUnreviewed.length === 0,
            detail: staticUnreviewed.length === 0 ? 'No unreviewed static labels.' : `${staticUnreviewed.length} label(s) awaiting review.`,
            rows: staticUnreviewed.map(r => ({ name: r.ledger_name }))
        },
        {
            key: 'credit_ledgers', label: 'Credit Party Ledgers',
            pass: creditMissing.length === 0,
            detail: creditMissing.length === 0 ? 'Every credit party has a ledger.' : `${creditMissing.length} credit part(y/ies) with no ledger.`,
            rows: creditMissing
        },
        {
            key: 'supplier_ledgers', label: 'Supplier Ledgers',
            pass: supplierMissing.length === 0,
            detail: supplierMissing.length === 0 ? 'Every supplier has a ledger.' : `${supplierMissing.length} supplier(s) with no ledger.`,
            rows: supplierMissing
        },
        {
            key: 'bank_ledgers', label: 'Bank Account Ledgers',
            pass: bankMissing.length === 0,
            detail: bankMissing.length === 0 ? 'Every bank account has a ledger.' : `${bankMissing.length} bank account(s) with no ledger.`,
            rows: bankMissing
        },
        {
            key: 'system_ledgers', label: 'System Ledgers',
            pass: systemMissing.length === 0,
            detail: systemMissing.length === 0 ? 'All ledgers the engine looks up by name are present.' : `${systemMissing.length} ledger(s) missing. Accounting will error until they exist.`,
            rows: systemMissing.map(name => ({ name }))
        },
        {
            key: 'heads_no_map', label: 'Account Heads Missing from Static Ledger Map',
            pass: headsNoMap.length === 0,
            detail: headsNoMap.length === 0 ? 'Every active account head is on the Static Ledger Map.' : `${headsNoMap.length} head(s) will post to Unclassified and cannot be reviewed yet.`,
            rows: headsNoMap
        },
        {
            key: 'stock_opening', label: 'Opening Stock for P&L', severity: 'warning',
            pass: stockNotSeeded.length === 0,
            detail: stockNotSeeded.length === 0 ? 'Product opening stock has reached the P&L.' : `${stockNotSeeded.length} product(s) have opening stock in Product Master that the P&L cannot see. Without it the P&L shows purchases, not cost of goods sold.`,
            rows: stockNotSeeded
        },
    ];

    const blockerCount = checks.filter(c => !c.pass && c.severity !== 'warning').length;
    const warningCount = checks.filter(c => !c.pass && c.severity === 'warning').length;
    return { checks, blockerCount, warningCount, ready: blockerCount === 0 };
}

router.get('/setup-check', [isLoginEnsured, security.hasPermission('VIEW_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    try {
        const result = await buildSetupCheck(locationCode);
        res.render('gl-setup-check', {
            title:        'Accounting Setup Check',
            user:         req.user,
            config:       require('../config/app-config').APP_CONFIGS,
            checks:       result.checks,
            ready:        result.ready,
            blockerCount: result.blockerCount,
            warningCount: result.warningCount,
            messages:     req.flash()
        });
    } catch (err) {
        console.error('Setup check error:', err);
        req.flash('error', err.message);
        res.redirect('/gl/control');
    }
});

// ── Accounting Setup ─────────────────────────────────────────────────────────
// GET /gl/accounting-setup — preview of what a location is missing, plus opening
// stock built from Product Master. Onboarding runs the same setup automatically;
// this page is for locations onboarded before that, and for filling later gaps.

router.get('/accounting-setup', [isLoginEnsured, security.hasPermission('VIEW_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    try {
        const [plan, stockRows] = await Promise.all([
            glAccountingSetupService.buildPlan(locationCode),
            glAccountingSetupService.buildStockPlan(locationCode),
        ]);
        res.render('gl-accounting-setup', {
            title:    'Accounting Setup',
            user:     req.user,
            config:   require('../config/app-config').APP_CONFIGS,
            plan,
            stockRows,
            canEdit:  require('../config/app-config').APP_CONFIGS.adminRoles.includes(req.user.Role)
                      || await security.userHasPermission(req.user, 'MANAGE_GL_ACCOUNTING'),
            messages: req.flash()
        });
    } catch (err) {
        console.error('Accounting setup error:', err);
        req.flash('error', err.message);
        res.redirect('/gl/setup-check');
    }
});

router.post('/api/accounting-setup/apply', [isLoginEnsured, security.isAdminOrPermission('MANAGE_GL_ACCOUNTING')], async function(req, res) {
    const user = req.user.username || String(req.user.Person_id);
    try {
        const plan = await glAccountingSetupService.applyPlan(req.user.location_code, user);
        res.json({ success: true, todo: plan.todo, manual: plan.staticManual.length });
    } catch (err) {
        console.error('Accounting setup apply error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

router.post('/api/accounting-setup/stock', [isLoginEnsured, security.isAdminOrPermission('MANAGE_GL_ACCOUNTING')], async function(req, res) {
    const user = req.user.username || String(req.user.Person_id);
    const rows = Array.isArray(req.body.rows) ? req.body.rows : [];
    if (!rows.length) return res.status(400).json({ success: false, error: 'Select at least one product' });
    try {
        const result = await glAccountingSetupService.saveStockRows(req.user.location_code, user, rows);
        res.json({ success: true, ...result });
    } catch (err) {
        console.error('Accounting setup stock error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ── Accounting Health Check ──────────────────────────────────────────────────
// GET /gl/health-check?fy_id=&run=1 — period checks from the GL audit runbook
// (pre-flight on source data, post-accounting, reconciliation). Setup Check
// above covers masters; this covers a financial year's data. Read-only.
// &period=month&month=1-12&year=YYYY runs one month instead, inside the FY that holds it.

const healthCheckService = require('../services/accounting-health-check-service');
const moment = require('moment');

// DD-MON-YYYY for every date cell (Date objects and 'YYYY-MM-DD…' strings).
function formatHealthRows(rows) {
    return rows.map(r => {
        const out = {};
        Object.keys(r).forEach(k => {
            const v = r[k];
            if (v instanceof Date) out[k] = moment(v).format('DD-MMM-YYYY');
            else if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}( |T|$)/.test(v)) out[k] = moment(v.slice(0, 10)).format('DD-MMM-YYYY');
            else out[k] = v;
        });
        return out;
    });
}

router.get('/health-check', [isLoginEnsured, security.hasPermission('VIEW_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    try {
        const years = await healthCheckService.getFinancialYears(locationCode);
        const fyId  = parseInt(req.query.fy_id, 10);
        let fy      = years.find(y => y.fy_id === fyId) || years.find(y => y.is_current) || years[0] || null;

        // Period = From / To dates (the shared Period dropdown fills them). Older links still work:
        // period=month&month=&year= is that month, period=fy&fy_id= is that whole year.
        const isoDate = s => (/^\d{4}-\d{2}-\d{2}$/.test(s || '') && moment(s, 'YYYY-MM-DD', true).isValid()) ? s : null;
        let from = isoDate(req.query.from_date), to = isoDate(req.query.to_date);
        let range = ['month_year', 'this_month', 'last_month', 'this_fy', 'last_fy', 'custom'].includes(req.query.range) ? req.query.range : null;
        if ((!from || !to) && req.query.period === 'month') {
            const lastMonth = moment().subtract(1, 'month');
            const mStart = moment.utc({ year: parseInt(req.query.year, 10) || lastMonth.year(), month: (parseInt(req.query.month, 10) || (lastMonth.month() + 1)) - 1, day: 1 });
            from = mStart.format('YYYY-MM-DD');
            to = mStart.clone().endOf('month').format('YYYY-MM-DD');
            range = 'month_year';
        }
        if ((!from || !to) && fy) {
            // Whole FY when a year was picked; otherwise this FY up to today, since later months have no data yet.
            const today = moment().format('YYYY-MM-DD');
            from = fy.start_date;
            to = (req.query.period === 'fy' || today > fy.end_date) ? fy.end_date : today;
            range = range || (to === fy.end_date ? 'custom' : 'this_fy');
        }
        range = range || 'custom';

        let period = null, periodError = null;
        if (from && to) {
            const rangeFy = years.find(y => y.start_date <= from && y.end_date >= to);
            if (from > to) {
                periodError = 'From Date is after To Date.';
            } else if (!rangeFy) {
                periodError = `${moment(from).format('DD-MMM-YYYY')} to ${moment(to).format('DD-MMM-YYYY')} is not inside one financial year set up for ${locationCode}. Pick dates within a single year (01-Apr to 31-Mar).`;
            } else {
                fy = rangeFy;
                period = { from, to };
            }
        }
        const isMonth = !!period && from.slice(0, 7) === to.slice(0, 7);
        const isFullMonth = isMonth && from.endsWith('-01') && to === moment(from).endOf('month').format('YYYY-MM-DD');

        let report = null;
        if (fy && req.query.run === '1' && !periodError) {
            report = await healthCheckService.runChecks(locationCode, fy, period);
            report.results.forEach(r => { r.rows = formatHealthRows(r.rows); });
            report.ranAt = moment().format('DD-MMM-YYYY HH:mm');
        }

        const span = (from && to) ? `${moment(from).format('DD-MMM-YYYY')} to ${moment(to).format('DD-MMM-YYYY')}` : '';
        res.render('gl-health-check', {
            title:    'Accounting Health Check',
            user:     req.user,
            config:   require('../config/app-config').APP_CONFIGS,
            years,
            fy,
            fyLabel:  fy ? `${span} (${fy.fy_name})` : span,
            periodLabel: isFullMonth ? moment(from).format('MMM-YYYY') : span,
            fromDate: from || '', toDate: to || '', range,
            isMonth, periodError,
            report,
            messages: req.flash()
        });
    } catch (err) {
        console.error('Health check error:', err);
        req.flash('error', err.message);
        res.redirect('/gl/control');
    }
});

// GET /gl/health-check/drill?fy_id=&code=A04&mon=YYYY-MM&key=&day= — a check row's
// days (mon) or bills (mon + day), as JSON for the drill-down modal.
router.get('/health-check/drill', [isLoginEnsured, security.hasPermission('VIEW_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    try {
        if (req.query.code !== healthCheckService.SALES_GST_CODE) return res.status(400).json({ error: 'This check has no drill-down' });
        const years = await healthCheckService.getFinancialYears(locationCode);
        const fy = years.find(y => y.fy_id === parseInt(req.query.fy_id, 10));
        if (!fy) return res.status(400).json({ error: 'Financial year not found' });
        const out = await healthCheckService.drillSalesGst(locationCode, fy, req.query);
        out.rows = formatHealthRows(out.rows);
        res.json(out);
    } catch (err) {
        console.error('Health check drill error:', err);
        res.status(400).json({ error: err.message });
    }
});

// ── Financial Years ──────────────────────────────────────────────────────────
// gl_journal_headers.fy_id has a hard FK to gl_financial_years, so a FY with
// vouchers can't be deleted -- checked here first for a friendly message.
// is_closed / locked_upto_date are metadata only today: nothing in create-
// accounting-service.js reads them yet, so closing a FY does not currently
// block posting into it -- shown here for record-keeping, not enforcement.

router.get('/financial-years', [isLoginEnsured, security.hasPermission('VIEW_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    try {
        const years = await db.sequelize.query(`
            SELECT fy.fy_id, fy.fy_name, fy.start_date, fy.end_date, fy.is_current, fy.is_closed,
                   fy.locked_upto_date, fy.closed_at, fy.closed_by,
                   (SELECT COUNT(*) FROM gl_journal_headers h WHERE h.fy_id = fy.fy_id) AS voucher_count
            FROM gl_financial_years fy
            WHERE fy.location_code = :locationCode
            ORDER BY fy.start_date DESC
        `, { replacements: { locationCode }, type: db.Sequelize.QueryTypes.SELECT });

        res.render('gl-financial-years', {
            title:    'Financial Years',
            user:     req.user,
            config:   require('../config/app-config').APP_CONFIGS,
            years,
            messages: req.flash()
        });
    } catch (err) {
        console.error('Financial years error:', err);
        req.flash('error', err.message);
        res.redirect('/gl/control');
    }
});

router.post('/api/financial-years', [isLoginEnsured, security.isAdminOrPermission('MANAGE_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const user = req.user.username || String(req.user.Person_id);
    const { fy_name, start_date, end_date } = req.body;

    if (!fy_name || !start_date || !end_date) {
        return res.status(400).json({ success: false, error: 'fy_name, start_date and end_date are required' });
    }
    if (new Date(end_date) <= new Date(start_date)) {
        return res.status(400).json({ success: false, error: 'end_date must be after start_date' });
    }

    try {
        const dup = await db.sequelize.query(
            `SELECT fy_id FROM gl_financial_years WHERE location_code = :locationCode AND fy_name = :fy_name LIMIT 1`,
            { replacements: { locationCode, fy_name }, type: db.Sequelize.QueryTypes.SELECT }
        );
        if (dup.length) {
            return res.status(400).json({ success: false, error: `A financial year named "${fy_name}" already exists for this location` });
        }

        const overlap = await db.sequelize.query(`
            SELECT fy_id FROM gl_financial_years
            WHERE location_code = :locationCode AND start_date <= :end_date AND end_date >= :start_date
            LIMIT 1
        `, { replacements: { locationCode, start_date, end_date }, type: db.Sequelize.QueryTypes.SELECT });
        if (overlap.length) {
            return res.status(400).json({ success: false, error: 'This date range overlaps an existing financial year' });
        }

        const [{ c: existingCount }] = await db.sequelize.query(
            `SELECT COUNT(*) AS c FROM gl_financial_years WHERE location_code = :locationCode`,
            { replacements: { locationCode }, type: db.Sequelize.QueryTypes.SELECT }
        );

        const [fyId] = await db.sequelize.query(`
            INSERT INTO gl_financial_years (location_code, fy_name, start_date, end_date, is_current, created_by, updated_by)
            VALUES (:locationCode, :fy_name, :start_date, :end_date, :isCurrent, :user, :user)
        `, {
            replacements: { locationCode, fy_name, start_date, end_date, isCurrent: existingCount === 0 ? 'Y' : 'N', user },
            type: db.Sequelize.QueryTypes.INSERT
        });

        res.json({ success: true, fy_id: fyId });
    } catch (err) {
        console.error('Create financial year error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

router.post('/api/financial-years/:id/set-current', [isLoginEnsured, security.isAdminOrPermission('MANAGE_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const fyId = parseInt(req.params.id);
    const t = await db.sequelize.transaction();

    try {
        await db.sequelize.query(
            `UPDATE gl_financial_years SET is_current = 'N' WHERE location_code = :locationCode`,
            { replacements: { locationCode }, type: db.Sequelize.QueryTypes.UPDATE, transaction: t }
        );
        const [, affectedRows] = await db.sequelize.query(
            `UPDATE gl_financial_years SET is_current = 'Y' WHERE fy_id = :fyId AND location_code = :locationCode`,
            { replacements: { fyId, locationCode }, type: db.Sequelize.QueryTypes.UPDATE, transaction: t }
        );
        if (!affectedRows) {
            await t.rollback();
            return res.status(404).json({ success: false, error: 'Financial year not found' });
        }
        await t.commit();
        res.json({ success: true });
    } catch (err) {
        await t.rollback();
        console.error('Set current FY error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

router.get('/api/financial-years/:id/stock-carry-forward', [isLoginEnsured, security.isAdminOrPermission('MANAGE_GL_ACCOUNTING')], async function(req, res) {
    try {
        const plan = await glAccountingSetupService.buildStockCarryForward(req.user.location_code, parseInt(req.params.id));
        if (!plan) return res.status(404).json({ success: false, error: 'Financial year not found' });
        res.json({ success: true, ...plan });
    } catch (err) {
        console.error('Stock carry forward preview error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

router.post('/api/financial-years/:id/stock-carry-forward', [isLoginEnsured, security.isAdminOrPermission('MANAGE_GL_ACCOUNTING')], async function(req, res) {
    const user = req.user.username || String(req.user.Person_id);
    try {
        const result = await glAccountingSetupService.saveStockCarryForward(req.user.location_code, parseInt(req.params.id), user);
        if (!result) return res.status(404).json({ success: false, error: 'Financial year not found' });
        res.json({ success: true, ...result });
    } catch (err) {
        console.error('Stock carry forward error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

router.post('/api/financial-years/:id/close', [isLoginEnsured, security.isAdminOrPermission('MANAGE_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const fyId = parseInt(req.params.id);
    const user = req.user.username || String(req.user.Person_id);

    try {
        const [rowExists] = await db.sequelize.query(
            `SELECT 1 FROM gl_financial_years WHERE fy_id = :fyId AND location_code = :locationCode`,
            { replacements: { fyId, locationCode }, type: db.Sequelize.QueryTypes.SELECT }
        );
        if (!rowExists) return res.status(404).json({ success: false, error: 'Financial year not found' });

        await db.sequelize.query(`
            UPDATE gl_financial_years
            SET is_closed = 'Y', closed_at = NOW(), closed_by = :user, updated_by = :user
            WHERE fy_id = :fyId AND location_code = :locationCode
        `, { replacements: { fyId, locationCode, user }, type: db.Sequelize.QueryTypes.UPDATE });

        res.json({ success: true });
    } catch (err) {
        console.error('Close FY error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

router.post('/api/financial-years/:id/reopen', [isLoginEnsured, security.isAdminOrPermission('MANAGE_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const fyId = parseInt(req.params.id);
    const user = req.user.username || String(req.user.Person_id);

    try {
        const [rowExists] = await db.sequelize.query(
            `SELECT 1 FROM gl_financial_years WHERE fy_id = :fyId AND location_code = :locationCode`,
            { replacements: { fyId, locationCode }, type: db.Sequelize.QueryTypes.SELECT }
        );
        if (!rowExists) return res.status(404).json({ success: false, error: 'Financial year not found' });

        await db.sequelize.query(`
            UPDATE gl_financial_years
            SET is_closed = 'N', closed_at = NULL, closed_by = NULL, updated_by = :user
            WHERE fy_id = :fyId AND location_code = :locationCode
        `, { replacements: { fyId, locationCode, user }, type: db.Sequelize.QueryTypes.UPDATE });

        res.json({ success: true });
    } catch (err) {
        console.error('Reopen FY error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

router.delete('/api/financial-years/:id', [isLoginEnsured, security.isAdminOrPermission('MANAGE_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const fyId = parseInt(req.params.id);

    try {
        const [{ c: voucherCount }] = await db.sequelize.query(
            `SELECT COUNT(*) AS c FROM gl_journal_headers WHERE fy_id = :fyId`,
            { replacements: { fyId }, type: db.Sequelize.QueryTypes.SELECT }
        );
        if (voucherCount > 0) {
            return res.status(400).json({ success: false, error: `Cannot delete — ${voucherCount} voucher(s) already posted in this financial year` });
        }

        await db.sequelize.query(
            `DELETE FROM gl_financial_years WHERE fy_id = :fyId AND location_code = :locationCode`,
            { replacements: { fyId, locationCode }, type: db.Sequelize.QueryTypes.DELETE }
        );
        res.json({ success: true });
    } catch (err) {
        console.error('Delete FY error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

router.post('/api/ledger', [isLoginEnsured, security.isAdminOrPermission('MANAGE_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const { ledger_name, group_id } = req.body;
    if (!ledger_name || !group_id) return res.status(400).json({ success: false, error: 'ledger_name and group_id are required' });
    try {
        const [exists] = await db.sequelize.query(
            `SELECT ledger_id FROM gl_ledgers WHERE location_code=:locationCode AND ledger_name=:ledger_name LIMIT 1`,
            { replacements: { locationCode, ledger_name }, type: db.Sequelize.QueryTypes.SELECT }
        );
        if (exists) return res.status(400).json({ success: false, error: 'A ledger with this name already exists' });

        const [ledgerId] = await db.sequelize.query(`
            INSERT INTO gl_ledgers (location_code, ledger_name, group_id, active_flag, created_by, updated_by)
            VALUES (:locationCode, :ledger_name, :group_id, 'Y', :user, :user)
        `, { replacements: { locationCode, ledger_name, group_id: parseInt(group_id), user: req.user.username || String(req.user.Person_id) }, type: db.Sequelize.QueryTypes.INSERT });
        res.json({ success: true, ledger_id: ledgerId });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

router.put('/api/ledger/:id', [isLoginEnsured, security.isAdminOrPermission('MANAGE_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const ledgerId = parseInt(req.params.id);
    const { ledger_name, group_id, active_flag, tally_ledger_name } = req.body;
    if (!ledger_name || !group_id) return res.status(400).json({ success: false, error: 'ledger_name and group_id are required' });
    try {
        // Ask before switching off a ledger that has entries. It stays in the books either way.
        if (active_flag !== 'Y' && !req.body.confirm_inactive) {
            const [used] = await db.sequelize.query(`
                SELECT COUNT(*) AS entries, l.active_flag
                FROM gl_ledgers l
                LEFT JOIN gl_journal_lines jl ON jl.ledger_id = l.ledger_id
                WHERE l.ledger_id = :ledgerId AND l.location_code = :locationCode
                  AND jl.ledger_id IS NOT NULL
                GROUP BY l.active_flag
            `, { replacements: { ledgerId, locationCode }, type: db.Sequelize.QueryTypes.SELECT });
            if (used && used.active_flag === 'Y') {
                return res.json({ success: false, needs_confirm: true, error: `"${ledger_name}" has ${used.entries} accounting entries. They stay in the books and in the reports, shown as inactive. Switch it off anyway?` });
            }
        }
        await db.sequelize.query(`
            UPDATE gl_ledgers SET ledger_name=:ledger_name, group_id=:group_id, active_flag=:active_flag,
                tally_ledger_name=:tally_ledger_name, updated_by=:user
            WHERE ledger_id=:ledgerId AND location_code=:locationCode
        `, {
            replacements: {
                ledgerId, locationCode, ledger_name, group_id: parseInt(group_id),
                active_flag: active_flag === 'Y' ? 'Y' : 'N',
                tally_ledger_name: tally_ledger_name || null,
                user: req.user.username || String(req.user.Person_id)
            },
            type: db.Sequelize.QueryTypes.UPDATE
        });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// ── Static Ledger Map ───────────────────────────────────────────────────────
// GET /gl/static-ledger-map
// Review screen for Static bank/SOA ledger_name labels (see resolveStaticLedger
// in create-accounting-service.js) — an accountant marks each label POST
// (pick the real GL ledger) or SKIP (with a reason), instead of the engine
// guessing off an exact-name match.

router.get('/static-ledger-map', [isLoginEnsured, security.hasPermission('VIEW_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    try {
        const [rows, ledgers] = await Promise.all([
            db.sequelize.query(`
                SELECT m.map_id, m.ledger_name, m.treatment, m.gl_ledger_id, m.skip_reason,
                       m.updated_by, m.updation_date,
                       l.ledger_name AS target_ledger_name,
                       g.group_name  AS target_group_name,
                       (SELECT COUNT(*) FROM t_bank_transaction tbt
                          JOIN m_bank mb ON mb.bank_id = tbt.bank_id
                         WHERE mb.location_code = m.location_code
                           AND tbt.ledger_name = m.ledger_name) AS txn_count,
                       (SELECT MAX(tbt.trans_date) FROM t_bank_transaction tbt
                          JOIN m_bank mb ON mb.bank_id = tbt.bank_id
                         WHERE mb.location_code = m.location_code
                           AND tbt.ledger_name = m.ledger_name) AS last_txn_date
                FROM gl_static_ledger_map m
                LEFT JOIN gl_ledgers l ON l.ledger_id = m.gl_ledger_id
                LEFT JOIN gl_ledger_groups g ON g.group_id = l.group_id
                WHERE m.location_code = :locationCode
                ORDER BY (m.treatment IS NULL) DESC, txn_count DESC, m.ledger_name
            `, { replacements: { locationCode }, type: db.Sequelize.QueryTypes.SELECT }),
            db.sequelize.query(`
                SELECT l.ledger_id, l.ledger_name, g.group_name
                FROM gl_ledgers l
                JOIN gl_ledger_groups g ON g.group_id = l.group_id
                WHERE l.location_code = :locationCode AND l.active_flag = 'Y'
                ORDER BY l.ledger_name
            `, { replacements: { locationCode }, type: db.Sequelize.QueryTypes.SELECT })
        ]);

        rows.forEach(r => {
            r.last_txn_date_display = r.last_txn_date
                ? String(r.last_txn_date).substring(0, 10)
                : null;
        });

        res.render('gl-static-ledger-map', {
            title:  'Static Ledger Map',
            user:   req.user,
            config: require('../config/app-config').APP_CONFIGS,
            rows,
            ledgers,
            messages: req.flash()
        });
    } catch (err) {
        console.error('Static ledger map error:', err);
        req.flash('error', err.message);
        res.redirect('/gl/control');
    }
});

router.put('/api/static-ledger-map/:id', [isLoginEnsured, security.isAdminOrPermission('MANAGE_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const mapId = parseInt(req.params.id);
    const { treatment, gl_ledger_id, skip_reason } = req.body;
    const user = req.user.username || String(req.user.Person_id);

    if (treatment !== 'POST' && treatment !== 'SKIP') {
        return res.status(400).json({ success: false, error: "treatment must be 'POST' or 'SKIP'" });
    }
    if (treatment === 'POST' && !gl_ledger_id) {
        return res.status(400).json({ success: false, error: 'gl_ledger_id is required when treatment=POST' });
    }
    if (treatment === 'SKIP' && !skip_reason?.trim()) {
        return res.status(400).json({ success: false, error: 'skip_reason is required when treatment=SKIP' });
    }

    try {
        const [existing] = await db.sequelize.query(`
            SELECT ledger_name FROM gl_static_ledger_map WHERE map_id = :mapId AND location_code = :locationCode
        `, { replacements: { mapId, locationCode }, type: db.Sequelize.QueryTypes.SELECT });
        if (!existing) return res.status(404).json({ success: false, error: 'Not found' });

        const newLedgerId = treatment === 'POST' ? parseInt(gl_ledger_id) : null;
        const newReason    = treatment === 'SKIP' ? skip_reason.trim() : null;

        // trg_static_ledger_map_gl_update logs any stale-voucher fallout from
        // this write directly — capture a DB-clock timestamp first so we can
        // report back how many rows it just queued (UI feedback only; the
        // trigger is the source of truth regardless of who calls this route).
        const [{ ts: beforeTs }] = await db.sequelize.query(`SELECT NOW(6) AS ts`, { type: db.Sequelize.QueryTypes.SELECT });

        await db.sequelize.query(`
            UPDATE gl_static_ledger_map
            SET treatment    = :treatment,
                gl_ledger_id = :gl_ledger_id,
                skip_reason  = :skip_reason,
                updated_by   = :user
            WHERE map_id = :mapId AND location_code = :locationCode
        `, {
            replacements: { mapId, locationCode, treatment, user, gl_ledger_id: newLedgerId, skip_reason: newReason },
            type: db.Sequelize.QueryTypes.UPDATE
        });

        const [{ cnt: queuedCount }] = await db.sequelize.query(`
            SELECT COUNT(*) AS cnt FROM gl_correction_queue
            WHERE location_code = :locationCode AND mapping_key = :ledgerName AND creation_date >= :beforeTs
        `, { replacements: { locationCode, ledgerName: existing.ledger_name, beforeTs }, type: db.Sequelize.QueryTypes.SELECT });

        res.json({ success: true, queuedCorrections: queuedCount });
    } catch (err) {
        console.error('Static ledger map update error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ── Correction Queue ──────────────────────────────────────────────────────────
// GET /gl/correction-queue — vouchers that went stale because a mapping
// changed after they were posted (see gl_correction_queue). Reprocessing
// here only touches the specific events listed, not a date range.

router.get('/correction-queue', [isLoginEnsured, security.hasPermission('VIEW_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    try {
        const rows = await db.sequelize.query(`
            SELECT queue_id, mapping_source, mapping_key, old_description, new_description,
                   source_type, source_id, voucher_id, status, created_by, creation_date,
                   resolved_by, resolved_date
            FROM gl_correction_queue
            WHERE location_code = :locationCode
            ORDER BY (status = 'PENDING') DESC, creation_date DESC
        `, { replacements: { locationCode }, type: db.Sequelize.QueryTypes.SELECT });

        res.render('gl-correction-queue', {
            title:  'Correction Queue',
            user:   req.user,
            config: require('../config/app-config').APP_CONFIGS,
            rows,
            messages: req.flash()
        });
    } catch (err) {
        console.error('Correction queue error:', err);
        req.flash('error', err.message);
        res.redirect('/gl/control');
    }
});

router.post('/api/correction-queue/reprocess', [isLoginEnsured, security.isAdminOrPermission('MANAGE_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const user = req.user.username || String(req.user.Person_id);
    const { queue_ids } = req.body;

    if (!Array.isArray(queue_ids) || !queue_ids.length) {
        return res.status(400).json({ success: false, error: 'queue_ids is required' });
    }

    try {
        // Scope to this location — belt and suspenders against a stray id
        const owned = await db.sequelize.query(`
            SELECT queue_id FROM gl_correction_queue
            WHERE queue_id IN (:queueIds) AND location_code = :locationCode AND status = 'PENDING'
        `, { replacements: { queueIds: queue_ids.map(Number), locationCode }, type: db.Sequelize.QueryTypes.SELECT });

        if (!owned.length) return res.json({ success: true, summary: { processed: 0, errors: 0 } });

        const summary = await createAccountingService.reprocessQueuedCorrections(
            owned.map(o => o.queue_id), user
        );
        res.json({ success: true, summary });
    } catch (err) {
        console.error('Correction queue reprocess error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ── Tally Import ──────────────────────────────────────────────────────────────
// GET  /gl/tally-import  — upload page
// POST /gl/tally-import/parse — parse file, stage it in gl_tally_import_batch/row, return reconcile data
//
// The parsed file and every match/override are persisted to
// gl_tally_import_batch/gl_tally_import_row as the admin works (autosaved via
// POST /tally-import/row/:row_id), so logging off mid-reconcile and coming back
// later resumes exactly where they left off instead of forcing a re-upload.
// Only one IN_PROGRESS batch is kept per location — see /tally-import/discard.

const multer  = require('multer');
const upload  = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

function parseTallyMasterTxt(buf) {
    const isUtf16 = buf[0] === 0xFF && buf[1] === 0xFE;
    const content = buf.toString(isUtf16 ? 'utf16le' : 'utf8');
    const names = [];
    const re = /"([^"]+)"/g;
    let m;
    while ((m = re.exec(content)) !== null) {
        const name = m[1].trim();
        if (name) names.push(name);
    }
    return names;
}

async function loadLedgersAndGroups(locationCode) {
    return Promise.all([
        db.sequelize.query(`
            SELECT l.ledger_id, l.ledger_name, l.tally_ledger_name, l.active_flag,
                   g.group_name
            FROM gl_ledgers l
            JOIN gl_ledger_groups g ON g.group_id = l.group_id
            WHERE l.location_code = :locationCode
            ORDER BY l.ledger_name
        `, { replacements: { locationCode }, type: db.Sequelize.QueryTypes.SELECT }),
        db.sequelize.query(`
            SELECT group_id, group_name, group_nature FROM gl_ledger_groups
            WHERE location_code = :locationCode
            ORDER BY FIELD(group_nature,'ASSETS','LIABILITIES','INCOME','EXPENSES'), group_name
        `, { replacements: { locationCode }, type: db.Sequelize.QueryTypes.SELECT })
    ]);
}

async function getActiveTallyBatchSummary(locationCode) {
    const [batch] = await db.sequelize.query(`
        SELECT batch_id, file_name, created_by, creation_date
        FROM gl_tally_import_batch
        WHERE location_code = :locationCode AND status = 'IN_PROGRESS'
        ORDER BY batch_id DESC LIMIT 1
    `, { replacements: { locationCode }, type: db.Sequelize.QueryTypes.SELECT });
    if (!batch) return null;

    const [counts] = await db.sequelize.query(`
        SELECT COUNT(*) AS total,
               SUM(CASE WHEN match_status != 'UNRESOLVED' THEN 1 ELSE 0 END) AS resolved
        FROM gl_tally_import_row WHERE batch_id = :batchId
    `, { replacements: { batchId: batch.batch_id }, type: db.Sequelize.QueryTypes.SELECT });

    return {
        batch_id:      batch.batch_id,
        file_name:     batch.file_name,
        created_by:    batch.created_by,
        creation_date: batch.creation_date,
        total:         Number(counts.total) || 0,
        resolved:      Number(counts.resolved) || 0
    };
}

router.get('/tally-import', [isLoginEnsured, security.isAdminOrPermission('MANAGE_GL_ACCOUNTING')], function(req, res) {
    res.redirect('/gl/ledgers#tab-tally');
});

router.post('/tally-import/parse', [isLoginEnsured, security.isAdminOrPermission('MANAGE_GL_ACCOUNTING')], upload.single('tally_file'), async function(req, res) {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    const locationCode = req.user.location_code;
    const user = req.user.username || String(req.user.Person_id);
    const force = req.body.force === 'true' || req.body.force === true;

    try {
        if (!force) {
            const existing = await getActiveTallyBatchSummary(locationCode);
            if (existing) return res.status(409).json({ error: 'unfinished_import', existing });
        }

        const tallyNames = parseTallyMasterTxt(req.file.buffer);
        const [ledgers, groups] = await loadLedgersAndGroups(locationCode);

        const groupByName = new Map(groups.map(g => [g.group_name.toLowerCase(), g]));
        const groupNames  = new Set(groupByName.keys());

        // Build lookup maps: by ledger_name and by tally_ledger_name
        const ledgerByName      = new Map();
        const ledgerByTallyName = new Map();
        for (const l of ledgers) {
            ledgerByName.set(l.ledger_name.toLowerCase(), l);
            if (l.tally_ledger_name) ledgerByTallyName.set(l.tally_ledger_name.toLowerCase(), l);
        }

        // Walk names in order, tracking current Tally group for context
        const seen = new Set();
        const rows = [];
        let currentTallyGroup = null;

        for (const tallyName of tallyNames) {
            const key = tallyName.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);

            if (groupNames.has(key)) {
                currentTallyGroup = tallyName; // update group context
                continue;                      // don't emit group rows
            }

            const matched = ledgerByName.get(key) || ledgerByTallyName.get(key) || null;
            const pmGroup = currentTallyGroup ? (groupByName.get(currentTallyGroup.toLowerCase()) || null) : null;

            rows.push({
                tally_name:         tallyName,
                tally_group_name:   currentTallyGroup,
                suggested_group_id: pmGroup ? pmGroup.group_id : null,
                ledger_id:          matched ? matched.ledger_id   : null,
                ledger_name:        matched ? matched.ledger_name : null,
                match_status:       matched ? 'AUTO' : 'UNRESOLVED'
            });
        }

        // Retire any prior unfinished batch for this location, then stage the new one
        await db.sequelize.query(`
            UPDATE gl_tally_import_batch SET status = 'DISCARDED', updated_by = :user
            WHERE location_code = :locationCode AND status = 'IN_PROGRESS'
        `, { replacements: { locationCode, user }, type: db.Sequelize.QueryTypes.UPDATE });

        const [batchId] = await db.sequelize.query(`
            INSERT INTO gl_tally_import_batch (location_code, file_name, created_by, updated_by)
            VALUES (:locationCode, :fileName, :user, :user)
        `, { replacements: { locationCode, fileName: req.file.originalname, user }, type: db.Sequelize.QueryTypes.INSERT });

        if (rows.length) {
            const replacements = { batchId };
            const valuesSql = rows.map((r, i) => {
                replacements[`ord_${i}`] = i;
                replacements[`tn_${i}`]  = r.tally_name;
                replacements[`tg_${i}`]  = r.tally_group_name;
                replacements[`sg_${i}`]  = r.suggested_group_id;
                replacements[`lid_${i}`] = r.ledger_id;
                replacements[`st_${i}`]  = r.match_status;
                return `(:batchId, :ord_${i}, :tn_${i}, :tg_${i}, :sg_${i}, :lid_${i}, :st_${i})`;
            }).join(',');

            await db.sequelize.query(`
                INSERT INTO gl_tally_import_row
                    (batch_id, row_order, tally_name, tally_group_name, suggested_group_id, ledger_id, match_status)
                VALUES ${valuesSql}
            `, { replacements, type: db.Sequelize.QueryTypes.INSERT });

            const staged = await db.sequelize.query(`
                SELECT row_id, row_order FROM gl_tally_import_row WHERE batch_id = :batchId ORDER BY row_order
            `, { replacements: { batchId }, type: db.Sequelize.QueryTypes.SELECT });
            staged.forEach((s, i) => { rows[i].row_id = s.row_id; });
        }

        res.json({ batch_id: batchId, rows, ledgers, groups });
    } catch (err) {
        console.error('Tally import parse error:', err);
        res.status(500).json({ error: err.message });
    }
});

// GET /gl/tally-import/batch/active — resume the location's in-progress import, if any
router.get('/tally-import/batch/active', [isLoginEnsured, security.isAdminOrPermission('MANAGE_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    try {
        const [batch] = await db.sequelize.query(`
            SELECT batch_id, file_name FROM gl_tally_import_batch
            WHERE location_code = :locationCode AND status = 'IN_PROGRESS'
            ORDER BY batch_id DESC LIMIT 1
        `, { replacements: { locationCode }, type: db.Sequelize.QueryTypes.SELECT });
        if (!batch) return res.json({ batch: null });

        const [rows, [ledgers, groups]] = await Promise.all([
            db.sequelize.query(`
                SELECT row_id, tally_name, tally_group_name, suggested_group_id, ledger_id, match_status
                FROM gl_tally_import_row WHERE batch_id = :batchId ORDER BY row_order
            `, { replacements: { batchId: batch.batch_id }, type: db.Sequelize.QueryTypes.SELECT }),
            loadLedgersAndGroups(locationCode)
        ]);

        res.json({ batch, rows, ledgers, groups });
    } catch (err) {
        console.error('Tally import active-batch error:', err);
        res.status(500).json({ error: err.message });
    }
});

// POST /gl/tally-import/row/:row_id — autosave a single row's match as the admin works
router.post('/tally-import/row/:row_id', [isLoginEnsured, security.isAdminOrPermission('MANAGE_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const user = req.user.username || String(req.user.Person_id);
    const rowId = parseInt(req.params.row_id);
    const { ledger_id, match_status } = req.body;
    const validStatuses = ['AUTO', 'MANUAL', 'CREATED', 'SKIPPED', 'UNRESOLVED'];

    if (!rowId || !validStatuses.includes(match_status)) {
        return res.status(400).json({ error: 'Invalid row_id or match_status' });
    }

    try {
        await db.sequelize.query(`
            UPDATE gl_tally_import_row r
            JOIN gl_tally_import_batch b ON b.batch_id = r.batch_id
            SET r.ledger_id = :ledgerId, r.match_status = :matchStatus, r.updated_by = :user
            WHERE r.row_id = :rowId AND b.location_code = :locationCode AND b.status = 'IN_PROGRESS'
        `, {
            replacements: {
                rowId, locationCode, user, matchStatus: match_status,
                ledgerId: ledger_id ? parseInt(ledger_id) : null
            },
            type: db.Sequelize.QueryTypes.UPDATE
        });
        res.json({ success: true });
    } catch (err) {
        console.error('Tally import row autosave error:', err);
        res.status(500).json({ error: err.message });
    }
});

// POST /gl/tally-import/discard — abandon the location's in-progress import (wrong file uploaded, etc.)
router.post('/tally-import/discard', [isLoginEnsured, security.isAdminOrPermission('MANAGE_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const user = req.user.username || String(req.user.Person_id);
    try {
        await db.sequelize.query(`
            UPDATE gl_tally_import_batch SET status = 'DISCARDED', updated_by = :user
            WHERE location_code = :locationCode AND status = 'IN_PROGRESS'
        `, { replacements: { locationCode, user }, type: db.Sequelize.QueryTypes.UPDATE });
        res.json({ success: true });
    } catch (err) {
        console.error('Tally import discard error:', err);
        res.status(500).json({ error: err.message });
    }
});

router.post('/tally-import/save', [isLoginEnsured, security.isAdminOrPermission('MANAGE_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const user = req.user.username || String(req.user.Person_id);
    const { mappings } = req.body; // [{ row_id, ledger_id, tally_name }]

    if (!Array.isArray(mappings) || !mappings.length) {
        return res.status(400).json({ error: 'No mappings provided' });
    }

    try {
        // Build a single batch UPDATE using CASE
        const valid = mappings
            .map(m => ({
                row_id:     m.row_id ? parseInt(m.row_id) : null,
                ledger_id:  parseInt(m.ledger_id),
                tally_name: (m.tally_name || '').trim() || null
            }))
            .filter(m => m.ledger_id);

        if (!valid.length) return res.json({ success: true, updated: 0 });

        const replacements = { locationCode, user };
        const cases = valid.map((m, i) => {
            replacements[`lid_${i}`]  = m.ledger_id;
            replacements[`tn_${i}`]   = m.tally_name;
            return `WHEN :lid_${i} THEN :tn_${i}`;
        }).join(' ');
        const ids = valid.map((_, i) => `:lid_${i}`).join(',');

        await db.sequelize.query(`
            UPDATE gl_ledgers
            SET tally_ledger_name = CASE ledger_id ${cases} END,
                updated_by = :user
            WHERE ledger_id IN (${ids}) AND location_code = :locationCode
        `, { replacements, type: db.Sequelize.QueryTypes.UPDATE });

        const rowIds = valid.map(m => m.row_id).filter(Boolean);
        if (rowIds.length) {
            await db.sequelize.query(`
                UPDATE gl_tally_import_row SET applied_flag = 'Y' WHERE row_id IN (:rowIds)
            `, { replacements: { rowIds }, type: db.Sequelize.QueryTypes.UPDATE });
        }

        res.json({ success: true, updated: valid.length });
    } catch (err) {
        console.error('Tally import save error:', err);
        res.status(500).json({ error: err.message });
    }
});

// POST /gl/tally-import/create — create a new GL ledger from an unmatched Tally name
router.post('/tally-import/create', [isLoginEnsured, security.isAdminOrPermission('MANAGE_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const user = req.user.username || String(req.user.Person_id);
    const { tally_name, group_id } = req.body;

    if (!tally_name || !group_id) {
        return res.status(400).json({ error: 'tally_name and group_id are required' });
    }

    try {
        const [exists] = await db.sequelize.query(
            `SELECT ledger_id FROM gl_ledgers WHERE location_code=:locationCode AND ledger_name=:tally_name LIMIT 1`,
            { replacements: { locationCode, tally_name }, type: db.Sequelize.QueryTypes.SELECT }
        );
        if (exists) return res.status(400).json({ error: 'A ledger with this name already exists' });

        const [ledgerId] = await db.sequelize.query(`
            INSERT INTO gl_ledgers (location_code, ledger_name, tally_ledger_name, group_id, source_type, active_flag, created_by, updated_by)
            VALUES (:locationCode, :tally_name, :tally_name, :group_id, 'STATIC', 'Y', :user, :user)
        `, {
            replacements: { locationCode, tally_name, group_id: parseInt(group_id), user },
            type: db.Sequelize.QueryTypes.INSERT
        });
        res.json({ success: true, ledger_id: ledgerId, ledger_name: tally_name });
    } catch (err) {
        console.error('Tally import create error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ── Delete Accounting Data ───────────────────────────────────────────────────
// Hard-delete tool for the GL engine (it has never run end-to-end on real
// production data) — removes gl_accounting_events + gl_journal_headers/lines
// for a date range, or the whole location. FK checks are disabled for the
// duration because a reversal voucher and the original it reverses
// (gl_journal_headers.reversal_of_voucher_id) must be removed together, and
// the NO ACTION constraints on gl_journal_headers/gl_accounting_events don't
// allow ordering a single statement around that.
// Correction Queue entries for the deleted vouchers/events go too: a delete is
// always followed by a fresh run, so they would only point at vouchers that no
// longer exist (whole-location wipe clears every entry for the location).

const CORRECTION_QUEUE_IN_SCOPE = `
    q.location_code = :locationCode
    AND (:fromDate IS NULL
         OR EXISTS (SELECT 1 FROM gl_journal_headers h
                    WHERE h.voucher_id = q.voucher_id AND h.location_code = :locationCode
                      AND h.voucher_date BETWEEN :fromDate AND :toDate
                      AND (:includeManual = 1 OR h.source_type != 'MANUAL_JOURNAL'))
         OR EXISTS (SELECT 1 FROM gl_accounting_events e
                    WHERE e.source_type = q.source_type AND e.source_id = q.source_id
                      AND e.location_code = :locationCode
                      AND e.event_date BETWEEN :fromDate AND :toDate))`;

async function countDeletableAccounting(locationCode, fromDate, toDate, includeManual) {
    const params = { locationCode, fromDate: fromDate || null, toDate: toDate || null, includeManual: includeManual ? 1 : 0 };

    const [{ headers }] = await db.sequelize.query(`
        SELECT COUNT(*) AS headers FROM gl_journal_headers h
        WHERE h.location_code = :locationCode
          AND (:fromDate IS NULL OR h.voucher_date BETWEEN :fromDate AND :toDate)
          AND (:includeManual = 1 OR h.source_type != 'MANUAL_JOURNAL')
    `, { replacements: params, type: db.Sequelize.QueryTypes.SELECT });

    const [{ line_count }] = await db.sequelize.query(`
        SELECT COUNT(*) AS line_count FROM gl_journal_lines l
        JOIN gl_journal_headers h ON h.voucher_id = l.voucher_id
        WHERE h.location_code = :locationCode
          AND (:fromDate IS NULL OR h.voucher_date BETWEEN :fromDate AND :toDate)
          AND (:includeManual = 1 OR h.source_type != 'MANUAL_JOURNAL')
    `, { replacements: params, type: db.Sequelize.QueryTypes.SELECT });

    const [{ events }] = await db.sequelize.query(`
        SELECT COUNT(*) AS events FROM (
            SELECT e.event_id FROM gl_accounting_events e
            LEFT JOIN gl_journal_headers h ON h.voucher_id = e.voucher_id
            WHERE (e.location_code = :locationCode
                   AND (:fromDate IS NULL OR e.event_date BETWEEN :fromDate AND :toDate))
               OR (h.voucher_id IS NOT NULL AND h.location_code = :locationCode
                   AND (:fromDate IS NULL OR h.voucher_date BETWEEN :fromDate AND :toDate)
                   AND (:includeManual = 1 OR h.source_type != 'MANUAL_JOURNAL'))
        ) x
    `, { replacements: params, type: db.Sequelize.QueryTypes.SELECT });

    const [{ queue }] = await db.sequelize.query(`
        SELECT COUNT(*) AS queue FROM gl_correction_queue q WHERE ${CORRECTION_QUEUE_IN_SCOPE}
    `, { replacements: params, type: db.Sequelize.QueryTypes.SELECT });

    return { headers: parseInt(headers), lines: parseInt(line_count), events: parseInt(events), queue: parseInt(queue) };
}

async function deleteAccounting(locationCode, fromDate, toDate, includeManual) {
    const params = { locationCode, fromDate: fromDate || null, toDate: toDate || null, includeManual: includeManual ? 1 : 0 };
    const t = await db.sequelize.transaction();

    try {
        await db.sequelize.query('SET FOREIGN_KEY_CHECKS=0', { transaction: t });

        // Before the events/headers it matches on are gone
        await db.sequelize.query(`
            DELETE q FROM gl_correction_queue q WHERE ${CORRECTION_QUEUE_IN_SCOPE}
        `, { replacements: params, transaction: t, type: db.Sequelize.QueryTypes.DELETE });

        await db.sequelize.query(`
            DELETE e FROM gl_accounting_events e
            LEFT JOIN gl_journal_headers h ON h.voucher_id = e.voucher_id
            WHERE (e.location_code = :locationCode
                   AND (:fromDate IS NULL OR e.event_date BETWEEN :fromDate AND :toDate))
               OR (h.voucher_id IS NOT NULL AND h.location_code = :locationCode
                   AND (:fromDate IS NULL OR h.voucher_date BETWEEN :fromDate AND :toDate)
                   AND (:includeManual = 1 OR h.source_type != 'MANUAL_JOURNAL'))
        `, { replacements: params, transaction: t, type: db.Sequelize.QueryTypes.DELETE });

        await db.sequelize.query(`
            DELETE l FROM gl_journal_lines l
            JOIN gl_journal_headers h ON h.voucher_id = l.voucher_id
            WHERE h.location_code = :locationCode
              AND (:fromDate IS NULL OR h.voucher_date BETWEEN :fromDate AND :toDate)
              AND (:includeManual = 1 OR h.source_type != 'MANUAL_JOURNAL')
        `, { replacements: params, transaction: t, type: db.Sequelize.QueryTypes.DELETE });

        await db.sequelize.query(`
            DELETE h FROM gl_journal_headers h
            WHERE h.location_code = :locationCode
              AND (:fromDate IS NULL OR h.voucher_date BETWEEN :fromDate AND :toDate)
              AND (:includeManual = 1 OR h.source_type != 'MANUAL_JOURNAL')
        `, { replacements: params, transaction: t, type: db.Sequelize.QueryTypes.DELETE });

        // Reset before commit — this session's connection returns to the pool
        // right after, and FOREIGN_KEY_CHECKS is a session variable that
        // outlives the transaction (SET is not rolled back), so the pooled
        // connection must not go back with checks left off either way.
        await db.sequelize.query('SET FOREIGN_KEY_CHECKS=1', { transaction: t });
        await t.commit();
    } catch (err) {
        try { await db.sequelize.query('SET FOREIGN_KEY_CHECKS=1', { transaction: t }); } catch (_) {}
        await t.rollback();
        throw err;
    }
}

// GET /gl/api/delete-accounting/preview?from_date=&to_date=&include_manual=0|1
// Omit from_date/to_date for a full-location count (used by the "wipe everything" preview).
router.get('/api/delete-accounting/preview', [isLoginEnsured, security.isAdminOrPermission('MANAGE_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const { from_date, to_date, include_manual } = req.query;
    try {
        const counts = await countDeletableAccounting(locationCode, from_date || null, to_date || null, include_manual === '1');
        res.json(counts);
    } catch (err) {
        console.error('Delete-accounting preview error:', err);
        res.status(500).json({ error: err.message });
    }
});

// POST /gl/api/delete-accounting — hard-delete events + journals for a date range
router.post('/api/delete-accounting', [isLoginEnsured, security.isAdminOrPermission('MANAGE_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const { from_date, to_date, include_manual, confirm } = req.body;

    if (!from_date || !to_date) return res.status(400).json({ success: false, error: 'from_date and to_date are required' });
    if (confirm !== 'DELETE') return res.status(400).json({ success: false, error: 'Confirmation text did not match' });

    try {
        const counts = await countDeletableAccounting(locationCode, from_date, to_date, !!include_manual);
        await deleteAccounting(locationCode, from_date, to_date, !!include_manual);
        res.json({ success: true, ...counts });
    } catch (err) {
        console.error('Delete-accounting error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// POST /gl/api/wipe-accounting — hard-delete ALL events + journals for this location
router.post('/api/wipe-accounting', [isLoginEnsured, security.isAdminOrPermission('MANAGE_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const { include_manual, confirm_location } = req.body;

    if (confirm_location !== locationCode) return res.status(400).json({ success: false, error: 'Location code did not match' });

    try {
        const counts = await countDeletableAccounting(locationCode, null, null, !!include_manual);
        await deleteAccounting(locationCode, null, null, !!include_manual);
        res.json({ success: true, ...counts });
    } catch (err) {
        console.error('Wipe-accounting error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ── GL Control ────────────────────────────────────────────────────────────────
// GET /gl/control — admin dashboard: events monitor + create accounting + generate events

router.get('/control', [isLoginEnsured, security.hasPermission('VIEW_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const today    = new Date().toISOString().substring(0, 10);
    const fromDate = today.substring(0, 8) + '01';
    try {
        await glBatchService.recoverStaleRequests(locationCode);
        const recentRequests = await glBatchService.getRecentRequests(locationCode, 10);
        const allowTallyExcludeMasters = (await getLocationConfigValue(locationCode, 'ALLOW_TALLY_EXCLUDE_MASTERS', 'N')) === 'Y';
        res.render('gl-control', {
            title:    'GL Control',
            user:     req.user,
            config:   require('../config/app-config').APP_CONFIGS,
            fromDate,
            toDate:   today,
            recentRequests,
            allowTallyExcludeMasters,
            messages: req.flash()
        });
    } catch (err) {
        console.error('GL Control error:', err);
        res.render('gl-control', {
            title:    'GL Control',
            user:     req.user,
            config:   require('../config/app-config').APP_CONFIGS,
            fromDate,
            toDate:   today,
            recentRequests: [],
            allowTallyExcludeMasters: false,
            messages: req.flash()
        });
    }
});

// GET /gl/api/event-summary?from_date=&to_date=
router.get('/api/event-summary', [isLoginEnsured, security.hasPermission('VIEW_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const { from_date, to_date } = req.query;

    try {
        const [summary, byType] = await Promise.all([
            db.sequelize.query(`
                SELECT
                    COUNT(*) AS total,
                    SUM(event_status = 'UNPROCESSED') AS unprocessed,
                    SUM(event_status = 'PROCESSED')   AS processed,
                    SUM(event_status = 'ERROR')        AS errors
                FROM gl_accounting_events
                WHERE location_code = :locationCode
                  AND (:from_date IS NULL OR event_date >= :from_date)
                  AND (:to_date   IS NULL OR event_date <= :to_date)
            `, {
                replacements: { locationCode, from_date: from_date || null, to_date: to_date || null },
                type: db.Sequelize.QueryTypes.SELECT
            }),
            db.sequelize.query(`
                SELECT source_type,
                       COUNT(*) AS total,
                       SUM(event_status = 'UNPROCESSED') AS unprocessed,
                       SUM(event_status = 'PROCESSED')   AS processed,
                       SUM(event_status = 'ERROR')        AS errors
                FROM gl_accounting_events
                WHERE location_code = :locationCode
                  AND (:from_date IS NULL OR event_date >= :from_date)
                  AND (:to_date   IS NULL OR event_date <= :to_date)
                GROUP BY source_type
                ORDER BY source_type
            `, {
                replacements: { locationCode, from_date: from_date || null, to_date: to_date || null },
                type: db.Sequelize.QueryTypes.SELECT
            })
        ]);

        res.json({ ...summary[0], byType });
    } catch (err) {
        console.error('Event summary error:', err);
        res.status(500).json({ error: err.message });
    }
});

// POST /gl/api/retry-event/:id — reset a single ERROR event back to UNPROCESSED
router.post('/api/retry-event/:id', [isLoginEnsured, security.isAdminOrPermission('MANAGE_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const eventId = parseInt(req.params.id);

    try {
        const [, affectedRows] = await db.sequelize.query(`
            UPDATE gl_accounting_events
            SET event_status  = 'UNPROCESSED',
                error_message = NULL,
                processed_at  = NULL,
                processed_by  = NULL
            WHERE event_id      = :eventId
              AND location_code = :locationCode
              AND event_status  = 'ERROR'
        `, { replacements: { eventId, locationCode }, type: db.Sequelize.QueryTypes.UPDATE });

        if (!affectedRows) {
            return res.status(404).json({ success: false, error: 'Event not found or not in ERROR status' });
        }
        res.json({ success: true });
    } catch (err) {
        console.error('Retry event error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// POST /gl/api/retry-events — bulk reset ERROR events back to UNPROCESSED
router.post('/api/retry-events', [isLoginEnsured, security.isAdminOrPermission('MANAGE_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const { event_ids } = req.body;

    if (!Array.isArray(event_ids) || !event_ids.length) {
        return res.status(400).json({ success: false, error: 'event_ids array required' });
    }

    const ids = event_ids.map(id => parseInt(id)).filter(id => !isNaN(id));
    if (!ids.length) {
        return res.status(400).json({ success: false, error: 'No valid event IDs provided' });
    }

    try {
        const placeholders = ids.map((_, i) => `:id${i}`).join(', ');
        const replacements = { locationCode };
        ids.forEach((id, i) => { replacements[`id${i}`] = id; });

        const [, affectedRows] = await db.sequelize.query(`
            UPDATE gl_accounting_events
            SET event_status  = 'UNPROCESSED',
                error_message = NULL,
                processed_at  = NULL,
                processed_by  = NULL
            WHERE event_id      IN (${placeholders})
              AND location_code = :locationCode
              AND event_status  = 'ERROR'
        `, { replacements, type: db.Sequelize.QueryTypes.UPDATE });

        res.json({ success: true, updated: affectedRows || 0 });
    } catch (err) {
        console.error('Bulk retry events error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// POST /gl/api/generate-events — backfill missing events wrapped in a batch request record
router.post('/api/generate-events', [isLoginEnsured, security.isAdminOrPermission('MANAGE_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const createdBy    = req.user.username || String(req.user.Person_id);
    const { from_date, to_date } = req.body;

    if (!from_date || !to_date) {
        return res.status(400).json({ error: 'from_date and to_date are required' });
    }

    try {
        const requestId = await glBatchService.submitRequest(
            'GENERATE_EVENTS', locationCode, from_date, to_date, null, createdBy
        );

        const { summary: result } = await glBatchService.runRequest(requestId, locationCode, async (logger) => {
            return createAccountingService.generateMissingEvents(locationCode, from_date, to_date, createdBy, logger);
        });

        res.json({ success: true, ...result, request_id: requestId });
    } catch (err) {
        console.error('Generate events error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// GET /gl/api/batch-requests — recent batch requests for this location
router.get('/api/batch-requests', [isLoginEnsured, security.hasPermission('VIEW_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    try {
        const requests = await glBatchService.getRecentRequests(locationCode, 20);
        res.json(requests);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// GET /gl/api/batch-requests/:id/log — full log for a single request
router.get('/api/batch-requests/:id/log', [isLoginEnsured, security.hasPermission('VIEW_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    const requestId    = parseInt(req.params.id);
    try {
        const row = await glBatchService.getRequestLog(requestId, locationCode);
        if (!row) return res.status(404).json({ error: 'Request not found' });
        res.json(row);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── Event Source Detail (drill-down, info only) ───────────────────────────────
// GET /gl/api/events/:eventId/source
// Returns the source transaction details for a given accounting event.
// All errors are caught and returned as { success: false, error } — never throws.
router.get('/api/events/:eventId/source', [isLoginEnsured, security.hasPermission('VIEW_GL_ACCOUNTING')], async (req, res) => {
    const locationCode = req.user.location_code;
    const eventId      = parseInt(req.params.eventId);
    try {
        const [event] = await db.sequelize.query(
            `SELECT event_id, source_type, source_id, event_date, event_status, event_type, error_message
             FROM gl_accounting_events
             WHERE event_id = :eventId AND location_code = :locationCode`,
            { replacements: { eventId, locationCode }, type: db.Sequelize.QueryTypes.SELECT }
        );
        if (!event) return res.status(404).json({ success: false, error: 'Event not found' });

        let detail = null;

        if (event.source_type === 'CREDIT_SALE') {
            const rows = await db.sequelize.query(`
                SELECT tc.tcredit_id, tc.bill_no, tc.qty, tc.amount, tc.base_amount,
                       tc.cgst_amount, tc.sgst_amount, tc.cdate AS txn_date,
                       p.product_name, cl.Company_Name AS customer_name
                FROM t_credits tc
                JOIN m_product p      ON p.product_id     = tc.product_id
                JOIN m_credit_list cl ON cl.creditlist_id = tc.creditlist_id
                WHERE tc.tcredit_id = :sid`,
                { replacements: { sid: event.source_id }, type: db.Sequelize.QueryTypes.SELECT }
            );
            if (rows[0]) {
                const r = rows[0];
                detail = {
                    title: 'Credit Sale',
                    fields: [
                        { label: 'Bill No',     value: r.bill_no },
                        { label: 'Date',        value: r.txn_date ? String(r.txn_date).substring(0,10) : '' },
                        { label: 'Customer',    value: r.customer_name },
                        { label: 'Product',     value: r.product_name },
                        { label: 'Qty',         value: r.qty },
                        { label: 'Amount',      value: r.amount },
                        { label: 'Base Amount', value: r.base_amount },
                        { label: 'CGST',        value: r.cgst_amount },
                        { label: 'SGST',        value: r.sgst_amount },
                    ]
                };
            }
        } else if (event.source_type === 'CASH_SALE') {
            const rows = await db.sequelize.query(`
                SELECT cs.cashsales_id, cs.qty, cs.amount, cs.base_amount,
                       cs.cgst_amount, cs.sgst_amount, cs.bill_no,
                       p.product_name,
                       c.closing_date AS txn_date
                FROM t_cashsales cs
                JOIN m_product p  ON p.product_id  = cs.product_id
                JOIN t_closing c  ON c.closing_id  = cs.closing_id
                WHERE cs.cashsales_id = :sid`,
                { replacements: { sid: event.source_id }, type: db.Sequelize.QueryTypes.SELECT }
            );
            if (rows[0]) {
                const r = rows[0];
                detail = {
                    title: 'Cash Sale',
                    fields: [
                        { label: 'Bill No',     value: r.bill_no },
                        { label: 'Date',        value: r.txn_date ? String(r.txn_date).substring(0,10) : '' },
                        { label: 'Product',     value: r.product_name },
                        { label: 'Qty',         value: r.qty },
                        { label: 'Amount',      value: r.amount },
                        { label: 'Base Amount', value: r.base_amount },
                        { label: 'CGST',        value: r.cgst_amount },
                        { label: 'SGST',        value: r.sgst_amount },
                    ]
                };
            }
        } else if (event.source_type === 'TANK_INVOICE') {
            const rows = await db.sequelize.query(`
                SELECT ti.id, ti.invoice_number, ti.invoice_date, ti.total_invoice_amount,
                       s.supplier_name
                FROM t_tank_invoice ti
                JOIN m_supplier s ON s.supplier_id = ti.supplier_id
                WHERE ti.id = :sid`,
                { replacements: { sid: event.source_id }, type: db.Sequelize.QueryTypes.SELECT }
            );
            const lines = await db.sequelize.query(`
                SELECT p.product_name, d.quantity, d.rate_per_kl, d.total_line_amount
                FROM t_tank_invoice_dtl d
                JOIN m_product p ON p.product_id = d.product_id
                WHERE d.invoice_id = :sid`,
                { replacements: { sid: event.source_id }, type: db.Sequelize.QueryTypes.SELECT }
            );
            const charges = await db.sequelize.query(`
                SELECT c.charge_type, SUM(c.charge_amount) AS charge_amount
                FROM t_tank_invoice_charges c
                JOIN t_tank_invoice_dtl d ON d.id = c.invoice_dtl_id
                WHERE d.invoice_id = :sid AND c.charge_amount > 0
                GROUP BY c.charge_type`,
                { replacements: { sid: event.source_id }, type: db.Sequelize.QueryTypes.SELECT }
            );
            if (rows[0]) {
                const r = rows[0];
                detail = {
                    title: 'Tank Invoice',
                    fields: [
                        { label: 'Invoice No',    value: r.invoice_number },
                        { label: 'Date',          value: r.invoice_date ? String(r.invoice_date).substring(0,10) : '' },
                        { label: 'Supplier',      value: r.supplier_name },
                        { label: 'Total Amount',  value: r.total_invoice_amount },
                    ],
                    tables: [
                        {
                            heading: 'Products',
                            cols: ['Product', 'Qty', 'Rate/KL', 'Amount'],
                            rows: lines.map(l => [l.product_name, l.quantity, l.rate_per_kl, l.total_line_amount])
                        },
                        ...(charges.length ? [{
                            heading: 'Charges',
                            cols: ['Charge Type', 'Amount'],
                            rows: charges.map(c => [c.charge_type, c.charge_amount])
                        }] : [])
                    ]
                };
            }
        } else if (event.source_type === 'BANK_TXN') {
            const rows = await db.sequelize.query(`
                SELECT bt.t_bank_id, bt.trans_date, bt.credit_amount, bt.debit_amount,
                       bt.remarks, bt.external_source, bt.external_id, bt.accounting_type,
                       ba.bank_name, ba.account_number, ba.account_nickname
                FROM t_bank_transaction bt
                JOIN m_bank ba ON ba.bank_id = bt.bank_id
                WHERE bt.t_bank_id = :sid`,
                { replacements: { sid: event.source_id }, type: db.Sequelize.QueryTypes.SELECT }
            );
            if (rows[0]) {
                const r = rows[0];
                const amt = parseFloat(r.credit_amount) > 0
                    ? `₹${parseFloat(r.credit_amount).toFixed(2)} (Credit)`
                    : `₹${parseFloat(r.debit_amount).toFixed(2)} (Debit)`;
                detail = {
                    title: 'Bank Transaction',
                    fields: [
                        { label: 'Date',             value: r.trans_date ? String(r.trans_date).substring(0,10) : '' },
                        { label: 'Bank',             value: `${r.bank_name} — ${r.account_nickname || r.account_number}` },
                        { label: 'Amount',           value: amt },
                        { label: 'Remarks',          value: r.remarks },
                        { label: 'Accounting Type',  value: r.accounting_type },
                        { label: 'Counterpart Type', value: r.external_source },
                        { label: 'Counterpart ID',   value: r.external_id },
                    ]
                };
            }
        } else if (event.source_type === 'DAY_BILL') {
            const rows = await db.sequelize.query(`
                SELECT db.day_bill_id, db.bill_date, db.total_cash_amount,
                       db.total_digital_amount, db.status
                FROM t_day_bill db
                WHERE db.day_bill_id = :sid`,
                { replacements: { sid: event.source_id }, type: db.Sequelize.QueryTypes.SELECT }
            );
            if (rows[0]) {
                const r = rows[0];
                detail = {
                    title: 'Day Bill',
                    fields: [
                        { label: 'Date',            value: r.bill_date ? String(r.bill_date).substring(0,10) : '' },
                        { label: 'Cash Amount',     value: r.total_cash_amount },
                        { label: 'Digital Amount',  value: r.total_digital_amount },
                        { label: 'Status',          value: r.status },
                    ]
                };
            }
        } else if (event.source_type === 'LUBES_INVOICE') {
            const rows = await db.sequelize.query(`
                SELECT li.invoice_id, li.invoice_no, li.invoice_date,
                       li.total_amount, s.supplier_name
                FROM t_lubes_invoice li
                JOIN m_supplier s ON s.supplier_id = li.supplier_id
                WHERE li.invoice_id = :sid`,
                { replacements: { sid: event.source_id }, type: db.Sequelize.QueryTypes.SELECT }
            );
            if (rows[0]) {
                const r = rows[0];
                detail = {
                    title: 'Lubes Invoice',
                    fields: [
                        { label: 'Invoice No',   value: r.invoice_no },
                        { label: 'Date',         value: r.invoice_date ? String(r.invoice_date).substring(0,10) : '' },
                        { label: 'Supplier',     value: r.supplier_name },
                        { label: 'Total Amount', value: r.total_amount },
                    ]
                };
            }
        } else if (event.source_type === 'CREDIT_RECEIPT') {
            const rows = await db.sequelize.query(`
                SELECT tr.receipt_no, tr.receipt_date, tr.receipt_type, tr.amount, tr.notes,
                       tr.source_txn_id, cl.Company_Name AS customer_name, dcl.Company_Name AS vendor_name
                FROM t_receipts tr
                JOIN m_credit_list cl       ON cl.creditlist_id  = tr.creditlist_id
                LEFT JOIN m_credit_list dcl ON dcl.creditlist_id = tr.digital_creditlist_id
                WHERE tr.treceipt_id = :sid`,
                { replacements: { sid: event.source_id }, type: db.Sequelize.QueryTypes.SELECT }
            );
            if (rows[0]) {
                const r = rows[0];
                detail = {
                    title: 'Credit Receipt',
                    fields: [
                        { label: 'Receipt No',     value: r.receipt_no },
                        { label: 'Date',           value: r.receipt_date ? String(r.receipt_date).substring(0,10) : '' },
                        { label: 'Customer',       value: r.customer_name },
                        { label: 'Type',           value: r.receipt_type },
                        { label: 'Digital Vendor', value: r.vendor_name },
                        { label: 'Amount',         value: r.amount },
                        { label: 'Bank Txn',       value: r.source_txn_id },
                        { label: 'Notes',          value: r.notes },
                    ]
                };
            }
        } else if (event.source_type === 'RENTAL_INVOICE') {
            const rows = await db.sequelize.query(`
                SELECT ri.invoice_no, ri.invoice_date, ri.status, ri.description, ri.taxable_value,
                       ri.cgst_amount, ri.sgst_amount, ri.total_amount, ri.tds_amount,
                       COALESCE(ri.tenant_name, t.tenant_name) AS tenant_name
                FROM t_rental_invoice ri
                JOIN m_rental_tenant t ON t.tenant_id = ri.tenant_id
                WHERE ri.invoice_id = :sid`,
                { replacements: { sid: event.source_id }, type: db.Sequelize.QueryTypes.SELECT }
            );
            if (!rows[0]) {
                // Deleted from Rental Invoices: show it from the archive
                const deleted = await db.sequelize.query(`
                    SELECT invoice_no, DATE_FORMAT(invoice_date, '%Y-%m-%d') AS invoice_date, CONCAT('DELETED (', delete_reason, ')') AS status,
                           JSON_UNQUOTE(JSON_EXTRACT(invoice_data, '$.description')) AS description,
                           taxable_value, cgst_amount, sgst_amount, total_amount, tds_amount, tenant_name
                    FROM t_rental_invoice_deleted WHERE invoice_id = :sid
                    ORDER BY deleted_id DESC LIMIT 1`,
                    { replacements: { sid: event.source_id }, type: db.Sequelize.QueryTypes.SELECT }
                );
                rows.push(...deleted);
            }
            if (rows[0]) {
                const r = rows[0];
                detail = {
                    title: 'Rental Invoice',
                    fields: [
                        { label: 'Invoice No',  value: r.invoice_no },
                        { label: 'Date',        value: r.invoice_date ? String(r.invoice_date).substring(0,10) : '' },
                        { label: 'Tenant',      value: r.tenant_name },
                        { label: 'Description', value: r.description },
                        { label: 'Taxable',     value: r.taxable_value },
                        { label: 'CGST',        value: r.cgst_amount },
                        { label: 'SGST',        value: r.sgst_amount },
                        { label: 'Total',       value: r.total_amount },
                        { label: 'TDS',         value: r.tds_amount },
                        { label: 'Status',      value: r.status },
                    ]
                };
            }
        } else if (event.source_type === 'TT_INVOICE') {
            const rows = await db.sequelize.query(`
                SELECT ti.bill_no, ti.bill_date, ti.vehicles, ti.trip_count, ti.taxable_value, ti.tds_amount,
                       ti.net_receivable, ti.recipient_name, 'Active' AS status
                FROM t_tt_invoice ti
                WHERE ti.invoice_id = :sid`,
                { replacements: { sid: event.source_id }, type: db.Sequelize.QueryTypes.SELECT }
            );
            if (!rows[0]) {
                // Deleted from Tank Truck Freight: show it from the archive
                const deleted = await db.sequelize.query(`
                    SELECT bill_no, DATE_FORMAT(bill_date, '%Y-%m-%d') AS bill_date,
                           JSON_UNQUOTE(JSON_EXTRACT(invoice_data, '$.vehicles')) AS vehicles,
                           JSON_EXTRACT(invoice_data, '$.trip_count') AS trip_count,
                           taxable_value, tds_amount, net_receivable,
                           JSON_UNQUOTE(JSON_EXTRACT(invoice_data, '$.recipient_name')) AS recipient_name,
                           CONCAT('DELETED (', COALESCE(delete_reason, ''), ')') AS status
                    FROM t_tt_invoice_deleted WHERE invoice_id = :sid
                    ORDER BY deleted_id DESC LIMIT 1`,
                    { replacements: { sid: event.source_id }, type: db.Sequelize.QueryTypes.SELECT }
                );
                rows.push(...deleted);
            }
            if (rows[0]) {
                const r = rows[0];
                detail = {
                    title: 'Tank Truck Freight Bill',
                    fields: [
                        { label: 'Bill No',        value: r.bill_no },
                        { label: 'Date',           value: r.bill_date ? String(r.bill_date).substring(0,10) : '' },
                        { label: 'Billed to',      value: r.recipient_name },
                        { label: 'Truck',          value: r.vehicles },
                        { label: 'Trips',          value: r.trip_count },
                        { label: 'Taxable',        value: r.taxable_value },
                        { label: 'TDS',            value: r.tds_amount },
                        { label: 'Net receivable', value: r.net_receivable },
                        { label: 'Status',         value: r.status },
                    ]
                };
            }
        } else if (event.source_type === 'TT_CARD_STATEMENT') {
            const rows = await db.sequelize.query(`
                SELECT c.customer_id, DATE_FORMAT(s.period_from, '%Y-%m-%d') AS period_from, DATE_FORMAT(s.period_to, '%Y-%m-%d') AS period_to,
                       s.ccms_opening, s.ccms_recharge, s.ccms_sale, s.ccms_closing, s.pts_award, s.pts_tds,
                       (SELECT COUNT(*) FROM t_tt_card_txn x WHERE x.statement_id = s.statement_id) AS txn_count
                FROM t_tt_card_statement s JOIN m_tt_fleet_card c ON c.card_id = s.card_id
                WHERE s.statement_id = :sid`,
                { replacements: { sid: event.source_id }, type: db.Sequelize.QueryTypes.SELECT }
            );
            const r = rows[0];
            detail = {
                title: 'XTRAPOWER Card Statement',
                fields: r ? [
                    { label: 'Customer ID',  value: r.customer_id },
                    { label: 'Period',       value: `${r.period_from} to ${r.period_to}` },
                    { label: 'Opening',      value: r.ccms_opening },
                    { label: 'Recharge',     value: r.ccms_recharge },
                    { label: 'Sales',        value: r.ccms_sale },
                    { label: 'Closing',      value: r.ccms_closing },
                    { label: 'Loyalty pts',  value: `${r.pts_award} awarded, ${r.pts_tds} TDS` },
                    { label: 'Transactions', value: r.txn_count },
                ] : [{ label: 'Status', value: 'Deleted from Tank Truck Freight' }]
            };
        }

        res.json({
            success: true,
            event: {
                event_id:      event.event_id,
                source_type:   event.source_type,
                source_id:     event.source_id,
                event_date:    event.event_date,
                event_status:  event.event_status,
                event_type:    event.event_type,
                error_message: event.error_message
            },
            detail: detail || { title: event.source_type, fields: [], note: 'No detail query available for this source type.' }
        });
    } catch (err) {
        console.error('Event source detail error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ── Tally Export ──────────────────────────────────────────────────────────────

const tallyExportService = require('../services/gl-tally-export-service');

// GET /gl/api/tally-export/preview?from_date=&to_date=&include_exported=0
router.get('/api/tally-export/preview', [isLoginEnsured, security.hasPermission('VIEW_GL_ACCOUNTING')], async function(req, res) {
    const locationCode    = req.user.location_code;
    const { from_date, to_date, include_exported } = req.query;
    if (!from_date || !to_date) return res.status(400).json({ error: 'from_date and to_date are required' });
    try {
        const result = await tallyExportService.preview(locationCode, from_date, to_date, include_exported === '1');
        res.json(result);
    } catch (err) {
        console.error('Tally export preview error:', err);
        res.status(500).json({ error: err.message });
    }
});

// POST /gl/api/tally-export
// Body: { from_date, to_date, include_exported, exclude_masters }
// exclude_masters only takes effect when ALLOW_TALLY_EXCLUDE_MASTERS is Y for this location.
// Returns XML file as download; marks vouchers as is_exported='Y'.
router.post('/api/tally-export', [isLoginEnsured, security.isAdminOrPermission('MANAGE_GL_ACCOUNTING')], async function(req, res) {
    const locationCode   = req.user.location_code;
    const exportedBy     = req.user.username || String(req.user.Person_id);
    const { from_date, to_date, include_exported, exclude_masters } = req.body;
    if (!from_date || !to_date) return res.status(400).json({ error: 'from_date and to_date are required' });
    try {
        const allowExcludeMasters = (await getLocationConfigValue(locationCode, 'ALLOW_TALLY_EXCLUDE_MASTERS', 'N')) === 'Y';
        const excludeMasters      = allowExcludeMasters && !!exclude_masters;
        const result = await tallyExportService.generateAndExport(
            locationCode, from_date, to_date, !!include_exported, exportedBy, excludeMasters
        );
        if (!result.xml) return res.status(400).json({ error: 'No vouchers found for this date range.' });

        res.setHeader('Content-Type', 'text/xml; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${result.fileName}"`);
        res.send(result.xml);
    } catch (err) {
        console.error('Tally export error:', err);
        res.status(500).json({ error: err.message });
    }
});

// GET /gl/api/tally-export/history — recent export batches for this location
router.get('/api/tally-export/history', [isLoginEnsured, security.hasPermission('VIEW_GL_ACCOUNTING')], async function(req, res) {
    const locationCode = req.user.location_code;
    try {
        const rows = await db.sequelize.query(`
            SELECT batch_id, from_date, to_date, voucher_count, exported_at, exported_by, file_name
            FROM gl_export_batches
            WHERE location_code = :locationCode
            ORDER BY batch_id DESC
            LIMIT 20
        `, { replacements: { locationCode }, type: db.Sequelize.QueryTypes.SELECT });
        res.json(rows);
    } catch (err) {
        console.error('Tally export history error:', err);
        res.status(500).json({ error: err.message });
    }
});

module.exports = router;

// Exported helper — used by products route to populate ledger dropdowns server-side
module.exports.getLedgersByGroup = async function(locationCode, groupName) {
    const rows = await db.sequelize.query(`
        SELECT l.ledger_id, l.ledger_name
        FROM gl_ledgers l
        JOIN gl_ledger_groups g ON g.group_id = l.group_id
        WHERE l.location_code = :locationCode
          AND l.active_flag = 'Y'
          AND g.group_name = :groupName
        ORDER BY l.ledger_name
    `, {
        replacements: { locationCode, groupName },
        type: db.Sequelize.QueryTypes.SELECT
    });
    return rows;
};
