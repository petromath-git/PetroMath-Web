// services/create-accounting-service.js
// GL accounting engine — processes gl_accounting_events → gl_journal_headers + gl_journal_lines
//
// Event types handled:
//   CREDIT_SALE         (source_id = tcredit_id)       — Customer DR / Sales CR + Output CGST/SGST CR
//   CASH_SALE           (source_id = cashsales_id)     — Cash DR / Sales CR + Output CGST/SGST CR
//   DAY_BILL            (source_id = day_bill_id)      — Cash/Digital DR / Sales CR + GST CRs per line
//   BANK_TXN            (source_id = t_bank_id)        — bank statement / oil-company SOA line
//   BOWSER_CREDIT_SALE  (source_id = credit_id)        — Customer DR / Sales CR (no GST, HSD 0%)
//   BOWSER_CASH_SALE    (source_id = cashsale_id)      — Cash DR / Sales CR
//   BOWSER_DIGITAL_SALE (source_id = digital_id)       — Vendor DR / Sales CR
//   LUBES_INVOICE       (source_id = lubes_hdr_id)     — Purchase DR + Input CGST/SGST DR / Supplier CR
//   TANK_INVOICE        (source_id = t_tank_invoice.id)— Purchase DR + Charges DR / Supplier CR
//   CASHFLOW_TXN        (source_id = transaction_id)   — all cashflow-close lines, system-generated
//                                                         (calc_flag='Y') and manually typed (calc_flag='N')
//                                                         alike; calc_flag is a data-source signal only,
//                                                         not a GL gate. Direction comes from entry_type on
//                                                         the row itself; ledger resolution goes through the
//                                                         linked Account Head's name -> resolveStaticLedger
//                                                         (shared with BANK_TXN's Static labels), so each
//                                                         cashflow type's POST/SKIP treatment is reviewed
//                                                         per-type in gl_static_ledger_map. Never blocks
//                                                         processing; unmapped labels fall back to
//                                                         "Unclassified Cashflow".
//   ADJUSTMENT          (source_id = adjustment_id)    — customer/vendor/bank corrections + opening
//                                                         balances (adjustment_type=201 → "Opening Balance
//                                                         Equity", off the P&L; other types resolve by
//                                                         their own lookup name, else "General Adjustment").
//   CREDIT_RECEIPT      (source_id = treceipt_id)      — credit-customer receipt: digital vendor DR (if
//                                                         digital_creditlist_id set) or Cash-in-Hand DR
//                                                         (receipt_type 'Cash') / Customer CR. Bank-type
//                                                         receipts post from their BANK_TXN instead.
//   RENTAL_INVOICE      (source_id = t_rental_invoice.invoice_id) — final rent invoice: Tenant DR (net of
//                                                         TDS) + TDS Receivable DR / Rent Received CR +
//                                                         Output CGST/SGST CR. Cancelling a posted invoice
//                                                         raises a DELETE event (rental-dao cancelInvoice).
//                                                         Rent received posts from the rent bank's BANK_TXN
//                                                         (Static label "RENT - <tenant>" → tenant ledger).
//   TT_INVOICE          (source_id = t_tt_invoice.invoice_id) — tank truck freight bill raised by the oil company
//                                                         in the dealer's name: Oil-co TT debtor DR (taxable - TDS)
//                                                         + TDS Receivable DR / TT freight income CR (taxable).
//                                                         No GST lines: reverse charge, the oil company pays it.
//                                                         Deleting a posted bill raises a DELETE event. The bank
//                                                         part of the payment posts from BANK_TXN (Static label
//                                                         "TT FREIGHT - <oil company>" → debtor).
//   TT_CARD_STATEMENT   (source_id = t_tt_card_statement.statement_id) — XTRAPOWER fleet card month, one
//                                                         voucher per card recharge (card DR / oil-co TT debtor
//                                                         CR), per diesel sale (TANK TRUCK DIESEL DR / card CR)
//                                                         and per points-to-card credit (card DR / points CR),
//                                                         plus one for the month's loyalty (points DR / loyalty
//                                                         income CR, TDS Receivable DR / points CR).
//
// Raised automatically by DB triggers on source tables.
// UPDATE events reverse existing vouchers and regenerate fresh ones.
// DELETE events reverse only.

const db = require('../db/db-connection');
const { QueryTypes } = require('sequelize');
const { AsyncLocalStorage } = require('async_hooks');

// One engine run (processEvents / reprocessQueuedCorrections). Events are written in batches of
// EVENTS_PER_COMMIT per transaction — one disk flush per batch — and their PROCESSED marks go in one
// UPDATE at commit. processEvents runs a batch with no savepoints; if any event fails, the batch is
// rolled back and redone with a savepoint per event, so only the failing event is undone. Voucher
// numbers and ledger lookups are remembered for the run instead of re-read for every voucher. A crash
// mid-batch loses only that batch: its events stay UNPROCESSED for the next run.
const runContext = new AsyncLocalStorage();
const EVENTS_PER_COMMIT = 200;

function newRunContext() {
    return { transaction: null, eventsInBatch: 0, pendingMarks: [], voucherNos: new Map(), lookups: new Map() };
}

// Every query in this file goes through here, so it joins the event's transaction when there is one.
function query(sql, options) {
    const ctx = runContext.getStore();
    return db.sequelize.query(sql, ctx && ctx.transaction ? { ...options, transaction: ctx.transaction } : options);
}

// Another writer (a manual journal, a second run) can take the voucher number this run counted up to.
function isVoucherNoClash(err) {
    const parent = err && err.parent;
    return !!parent && parent.code === 'ER_DUP_ENTRY' && /uniq_voucher_no/.test(parent.sqlMessage || '');
}

// Call inside runContext.run(ctx, …): every query of the event, and the error mark when it fails,
// then joins the batch's transaction.
async function processEventInBatch(ctx, event, processedBy) {
    if (!ctx.transaction) ctx.transaction = await db.sequelize.transaction();
    for (let attempt = 1; ; attempt++) {
        const savepoint = `gl_event_${event.event_id}_${attempt}`;
        const marksBefore = ctx.pendingMarks.length;
        await query(`SAVEPOINT ${savepoint}`);
        try {
            const result = await processEvent(event, processedBy);
            await query(`RELEASE SAVEPOINT ${savepoint}`);
            return result;
        } catch (err) {
            await query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
            // Marks, numbers handed out and ledgers created after the savepoint are gone with it.
            ctx.pendingMarks.length = marksBefore;
            ctx.voucherNos.clear();
            ctx.lookups.clear();
            if (attempt === 1 && isVoucherNoClash(err)) {
                // A fresh transaction, so the retry sees the other writer's voucher number.
                await commitBatch(ctx);
                ctx.transaction = await db.sequelize.transaction();
                continue;
            }
            throw err;
        }
    }
}

// One batch of processEvents. Fast path: the whole batch in one transaction, no savepoints. If an
// event fails, the batch is rolled back and redone the careful way, a savepoint per event.
async function processBatch(ctx, events, processedBy, record) {
    ctx.transaction = await db.sequelize.transaction();
    const results = [];
    try {
        for (const event of events) results.push(await processEvent(event, processedBy));
        await commitBatch(ctx);
    } catch (fastErr) {
        await rollbackBatch(ctx);
        ctx.voucherNos.clear();
        ctx.lookups.clear();
        for (const event of events) {
            try {
                record(event, await processEventInBatch(ctx, event, processedBy));
            } catch (err) {
                await markEventError(event.event_id, err.message);
                record(event, null, err);
            }
        }
        await commitBatch(ctx);
        return;
    }
    events.forEach((event, i) => record(event, results[i]));
}

async function commitBatchIfFull(ctx) {
    if (ctx.transaction && ++ctx.eventsInBatch >= EVENTS_PER_COMMIT) await commitBatch(ctx);
}

async function commitBatch(ctx) {
    if (ctx.transaction) await flushProcessedMarks(ctx);
    const t = ctx.transaction;
    ctx.transaction = null;
    ctx.eventsInBatch = 0;
    if (t) await t.commit();
}

async function rollbackBatch(ctx) {
    const t = ctx.transaction;
    ctx.transaction = null;
    ctx.eventsInBatch = 0;
    ctx.pendingMarks = [];
    if (t) await t.rollback();
}

// The batch's PROCESSED marks in one UPDATE per processedBy, inside the batch's transaction.
async function flushProcessedMarks(ctx) {
    const marks = ctx.pendingMarks;
    ctx.pendingMarks = [];
    const byUser = new Map();
    for (const m of marks) {
        if (!byUser.has(m.processedBy)) byUser.set(m.processedBy, []);
        byUser.get(m.processedBy).push(m);
    }
    for (const [processedBy, group] of byUser) {
        const replacements = { processedBy, eventIds: group.map(m => m.eventId) };
        const cases = group.map((m, i) => {
            replacements[`e${i}`] = m.eventId;
            replacements[`v${i}`] = m.voucherId;
            return `WHEN :e${i} THEN :v${i}`;
        });
        await query(`
            UPDATE gl_accounting_events
            SET event_status  = 'PROCESSED',
                voucher_id    = CASE event_id ${cases.join(' ')} END,
                processed_at  = NOW(),
                processed_by  = :processedBy
            WHERE event_id IN (:eventIds)
        `, { replacements, type: QueryTypes.UPDATE });
    }
}

// Remembers a found ledger for the run. A miss is not remembered: the ledger may be created later in the run.
async function cachedLookup(key, lookup) {
    const ctx = runContext.getStore();
    if (ctx && ctx.lookups.has(key)) return ctx.lookups.get(key);
    const value = await lookup();
    if (ctx && value != null) ctx.lookups.set(key, value);
    return value;
}

const VOUCHER_PREFIXES = {
    SALES:    'SAL',
    PURCHASE: 'PUR',
    PAYMENT:  'PMT',
    RECEIPT:  'RCT',
    JOURNAL:  'JNL',
    CONTRA:   'CNT'
};

// Source types that belong to a shift — blocked if t_closing is still DRAFT.
// BANK_TXN / PURCHASE_INVOICE / MANUAL_JOURNAL are not shift-bound and always process.
const SHIFT_BOUND_TYPES  = new Set(['CREDIT_SALE', 'CASH_SALE', 'DAY_BILL', 'CREDIT_RECEIPT']);

// Source types that belong to a bowser closing — blocked if t_bowser_closing is still DRAFT.
const BOWSER_BOUND_TYPES = new Set(['BOWSER_CREDIT_SALE', 'BOWSER_CASH_SALE', 'BOWSER_DIGITAL_SALE']);

// ─── Public API ───────────────────────────────────────────────────────────────

async function processEvents(locationCode, fromDate, toDate, processedBy, logger) {
    const log = logger || { info: () => {}, debug: () => {}, error: () => {} };

    const [events, openShiftDates, openBowserDates] = await Promise.all([
        query(`
            SELECT * FROM gl_accounting_events
            WHERE location_code = :locationCode
              AND event_date BETWEEN :fromDate AND :toDate
              AND event_status = 'UNPROCESSED'
            ORDER BY event_date, event_id
        `, { replacements: { locationCode, fromDate, toDate }, type: QueryTypes.SELECT }),
        getOpenShiftDates(locationCode, fromDate, toDate),
        getOpenBowserDates(locationCode, fromDate, toDate)
    ]);

    log.info(`Create Accounting started: ${locationCode} ${fromDate} → ${toDate}, ${events.length} unprocessed events`);

    const summary = { processed: 0, errors: 0, skipped: 0, blocked: 0, blockedDates: [], details: [] };
    const ctx = newRunContext();

    const record = (event, result, err) => {
        if (err) {
            summary.errors++;
            log.error(`ERROR event_id=${event.event_id} ${event.source_type}#${event.source_id}: ${err.message}`);
            summary.details.push({ event_id: event.event_id, status: 'ERROR', message: err.message });
            return;
        }
        summary.processed += result.voucherCount;
        log.debug(`PROCESSED event_id=${event.event_id} ${event.source_type}#${event.source_id} → ${result.voucherCount} voucher(s)`);
        summary.details.push({ event_id: event.event_id, status: 'PROCESSED', vouchers: result.voucherCount });
    };

    await runContext.run(ctx, async () => {
        try {
            let batch = [];
            for (const event of events) {
                const eventDate = typeof event.event_date === 'string'
                    ? event.event_date.substring(0, 10)
                    : event.event_date.toISOString().substring(0, 10);

                if (SHIFT_BOUND_TYPES.has(event.source_type) && openShiftDates.has(eventDate)) {
                    summary.blocked++;
                    if (!summary.blockedDates.includes(eventDate)) summary.blockedDates.push(eventDate);
                    log.debug(`BLOCKED event_id=${event.event_id} ${event.source_type}#${event.source_id} — shift on ${eventDate} is DRAFT`);
                    summary.details.push({ event_id: event.event_id, status: 'BLOCKED', reason: `Shift on ${eventDate} is still DRAFT` });
                    continue;
                }

                if (BOWSER_BOUND_TYPES.has(event.source_type) && openBowserDates.has(eventDate)) {
                    summary.blocked++;
                    if (!summary.blockedDates.includes(eventDate)) summary.blockedDates.push(eventDate);
                    log.debug(`BLOCKED event_id=${event.event_id} ${event.source_type}#${event.source_id} — bowser on ${eventDate} is DRAFT`);
                    summary.details.push({ event_id: event.event_id, status: 'BLOCKED', reason: `Bowser closing on ${eventDate} is still DRAFT` });
                    continue;
                }

                batch.push(event);
                if (batch.length >= EVENTS_PER_COMMIT) {
                    await processBatch(ctx, batch, processedBy, record);
                    batch = [];
                }
            }
            if (batch.length) await processBatch(ctx, batch, processedBy, record);
        } catch (err) {
            await rollbackBatch(ctx);
            throw err;
        }
    });

    log.info(`Create Accounting done — processed=${summary.processed} blocked=${summary.blocked} errors=${summary.errors} skipped=${summary.skipped}`);
    if (summary.blockedDates.length) log.info(`Blocked dates (DRAFT shifts): ${summary.blockedDates.join(', ')}`);

    return summary;
}

async function reprocessEvents(locationCode, fromDate, toDate, processedBy, logger) {
    const log = logger || { info: () => {}, debug: () => {}, error: () => {} };

    const [, affectedRows] = await query(`
        UPDATE gl_accounting_events
        SET event_status  = 'UNPROCESSED',
            event_type    = 'UPDATE',
            voucher_id    = NULL,
            error_message = NULL,
            processed_at  = NULL,
            processed_by  = NULL
        WHERE location_code = :locationCode
          AND event_date BETWEEN :fromDate AND :toDate
          AND event_status IN ('PROCESSED', 'ERROR')
    `, {
        replacements: { locationCode, fromDate, toDate },
        type: QueryTypes.UPDATE
    });

    log.info(`Reprocess: reset ${affectedRows || 0} events to UNPROCESSED for ${fromDate} → ${toDate}`);

    return await processEvents(locationCode, fromDate, toDate, processedBy, log);
}

// Reprocesses exactly the events named by a set of gl_correction_queue rows
// (a mapping changed after they were posted) — not a date range, so
// everything else already correct in that window is left untouched. Same
// reverse-then-repost mechanics as reprocessEvents, just targeted.
async function reprocessQueuedCorrections(queueIds, processedBy, logger) {
    const log = logger || { info: () => {}, debug: () => {}, error: () => {} };
    const summary = { processed: 0, errors: 0, details: [] };

    const queueRows = await query(`
        SELECT queue_id, source_type, source_id
        FROM gl_correction_queue
        WHERE queue_id IN (:queueIds) AND status = 'PENDING'
    `, { replacements: { queueIds }, type: QueryTypes.SELECT });

    if (!queueRows.length) return summary;

    const uniqueEvents = [...new Map(queueRows.map(r => [`${r.source_type}#${r.source_id}`, r])).values()];
    log.info(`Reprocessing ${uniqueEvents.length} queued correction(s) from ${queueRows.length} queue entr(y/ies)`);
    const ctx = newRunContext();

    await runContext.run(ctx, async () => {
        try {
            for (const { source_type, source_id } of uniqueEvents) {
                await query(`
                    UPDATE gl_accounting_events
                    SET event_status  = 'UNPROCESSED',
                        event_type    = 'UPDATE',
                        voucher_id    = NULL,
                        error_message = NULL,
                        processed_at  = NULL,
                        processed_by  = NULL
                    WHERE source_type = :source_type AND source_id = :source_id
                      AND event_status IN ('PROCESSED', 'ERROR')
                `, { replacements: { source_type, source_id }, type: QueryTypes.UPDATE });

                const [event] = await query(`
                    SELECT * FROM gl_accounting_events
                    WHERE source_type = :source_type AND source_id = :source_id AND event_status = 'UNPROCESSED'
                    ORDER BY event_id DESC LIMIT 1
                `, { replacements: { source_type, source_id }, type: QueryTypes.SELECT });

                if (!event) continue;

                try {
                    const result = await processEventInBatch(ctx, event, processedBy);
                    summary.processed += result.voucherCount;
                    log.debug(`REPROCESSED ${source_type}#${source_id} → ${result.voucherCount} voucher(s)`);
                    summary.details.push({ source_type, source_id, status: 'PROCESSED' });
                } catch (err) {
                    await markEventError(event.event_id, err.message);
                    summary.errors++;
                    log.error(`ERROR reprocessing ${source_type}#${source_id}: ${err.message}`);
                    summary.details.push({ source_type, source_id, status: 'ERROR', message: err.message });
                }
                await commitBatchIfFull(ctx);
            }
            await commitBatch(ctx);
        } catch (err) {
            await rollbackBatch(ctx);
            throw err;
        }
    });

    await query(`
        UPDATE gl_correction_queue
        SET status = 'REPROCESSED', resolved_by = :processedBy, resolved_date = NOW()
        WHERE queue_id IN (:queueIds) AND status = 'PENDING'
    `, { replacements: { processedBy, queueIds }, type: QueryTypes.UPDATE });

    log.info(`Reprocess queued corrections done — processed=${summary.processed} errors=${summary.errors}`);
    return summary;
}

module.exports = { processEvents, reprocessEvents, reprocessQueuedCorrections, generateMissingEvents };

// ─── Generate Missing Events ──────────────────────────────────────────────────
// Backfill tool: scan each source table for records with no event and INSERT them.
// Safe to run multiple times — NOT EXISTS guard prevents duplicates.

async function generateMissingEvents(locationCode, fromDate, toDate, createdBy, logger) {
    const log = logger || { info: () => {}, debug: () => {}, error: () => {} };
    const counts = {};
    let total = 0;

    log.info(`Generate Events started: ${locationCode} ${fromDate} → ${toDate}`);

    const run = async (sourceType, sql) => {
        const [, meta] = await query(sql, {
            replacements: { locationCode, fromDate, toDate, createdBy },
            type: QueryTypes.INSERT
        });
        const n = (typeof meta === 'object' ? meta?.affectedRows : meta) || 0;
        counts[sourceType] = n;
        total += n;
        log.debug(`${sourceType}: inserted ${n} missing event(s)`);
    };

    await run('CREDIT_SALE', `
        INSERT INTO gl_accounting_events
            (location_code, fy_id, source_type, source_id, event_type, event_date, event_status, created_by)
        SELECT cl.location_code, fy.fy_id, 'CREDIT_SALE', tc.tcredit_id, 'CREATE',
               DATE(cl.closing_date), 'UNPROCESSED', :createdBy
        FROM t_credits tc
        JOIN t_closing cl ON cl.closing_id = tc.closing_id
        JOIN gl_financial_years fy ON fy.location_code = cl.location_code
            AND DATE(cl.closing_date) BETWEEN fy.start_date AND fy.end_date
        WHERE cl.location_code = :locationCode
          AND DATE(cl.closing_date) BETWEEN :fromDate AND :toDate
          AND NOT EXISTS (
              SELECT 1 FROM gl_accounting_events e
              WHERE e.source_type = 'CREDIT_SALE' AND e.source_id = tc.tcredit_id
          )
    `);

    await run('CASH_SALE', `
        INSERT INTO gl_accounting_events
            (location_code, fy_id, source_type, source_id, event_type, event_date, event_status, created_by)
        SELECT cl.location_code, fy.fy_id, 'CASH_SALE', cs.cashsales_id, 'CREATE',
               DATE(cl.closing_date), 'UNPROCESSED', :createdBy
        FROM t_cashsales cs
        JOIN t_closing cl ON cl.closing_id = cs.closing_id
        JOIN gl_financial_years fy ON fy.location_code = cl.location_code
            AND DATE(cl.closing_date) BETWEEN fy.start_date AND fy.end_date
        WHERE cl.location_code = :locationCode
          AND DATE(cl.closing_date) BETWEEN :fromDate AND :toDate
          AND NOT EXISTS (
              SELECT 1 FROM gl_accounting_events e
              WHERE e.source_type = 'CASH_SALE' AND e.source_id = cs.cashsales_id
          )
    `);

    await run('DAY_BILL', `
        INSERT INTO gl_accounting_events
            (location_code, fy_id, source_type, source_id, event_type, event_date, event_status, created_by)
        SELECT db.location_code, fy.fy_id, 'DAY_BILL', db.day_bill_id, 'CREATE',
               db.bill_date, 'UNPROCESSED', :createdBy
        FROM t_day_bill db
        JOIN gl_financial_years fy ON fy.location_code = db.location_code
            AND db.bill_date BETWEEN fy.start_date AND fy.end_date
        WHERE db.location_code = :locationCode
          AND db.bill_date BETWEEN :fromDate AND :toDate
          AND NOT EXISTS (
              SELECT 1 FROM gl_accounting_events e
              WHERE e.source_type = 'DAY_BILL' AND e.source_id = db.day_bill_id
          )
    `);

    await run('BANK_TXN', `
        INSERT INTO gl_accounting_events
            (location_code, fy_id, source_type, source_id, event_type, event_date, event_status, created_by)
        SELECT mb.location_code, fy.fy_id, 'BANK_TXN', tbt.t_bank_id, 'CREATE',
               DATE(tbt.trans_date), 'UNPROCESSED', :createdBy
        FROM t_bank_transaction tbt
        JOIN m_bank mb ON mb.bank_id = tbt.bank_id
        JOIN gl_financial_years fy ON fy.location_code = mb.location_code
            AND DATE(tbt.trans_date) BETWEEN fy.start_date AND fy.end_date
        WHERE mb.location_code = :locationCode
          AND DATE(tbt.trans_date) BETWEEN :fromDate AND :toDate
          AND NOT EXISTS (
              SELECT 1 FROM gl_accounting_events e
              WHERE e.source_type = 'BANK_TXN' AND e.source_id = tbt.t_bank_id
          )
    `);

    await run('BOWSER_CREDIT_SALE', `
        INSERT INTO gl_accounting_events
            (location_code, fy_id, source_type, source_id, event_type, event_date, event_status, created_by)
        SELECT tbc.location_code, fy.fy_id, 'BOWSER_CREDIT_SALE', bc.credit_id, 'CREATE',
               DATE(tbc.closing_date), 'UNPROCESSED', :createdBy
        FROM t_bowser_credits bc
        JOIN t_bowser_closing tbc ON tbc.bowser_closing_id = bc.bowser_closing_id
        JOIN gl_financial_years fy ON fy.location_code = tbc.location_code
            AND DATE(tbc.closing_date) BETWEEN fy.start_date AND fy.end_date
        WHERE tbc.location_code = :locationCode
          AND DATE(tbc.closing_date) BETWEEN :fromDate AND :toDate
          AND NOT EXISTS (
              SELECT 1 FROM gl_accounting_events e
              WHERE e.source_type = 'BOWSER_CREDIT_SALE' AND e.source_id = bc.credit_id
          )
    `);

    await run('BOWSER_CASH_SALE', `
        INSERT INTO gl_accounting_events
            (location_code, fy_id, source_type, source_id, event_type, event_date, event_status, created_by)
        SELECT tbc.location_code, fy.fy_id, 'BOWSER_CASH_SALE', bcs.cashsale_id, 'CREATE',
               DATE(tbc.closing_date), 'UNPROCESSED', :createdBy
        FROM t_bowser_cashsales bcs
        JOIN t_bowser_closing tbc ON tbc.bowser_closing_id = bcs.bowser_closing_id
        JOIN gl_financial_years fy ON fy.location_code = tbc.location_code
            AND DATE(tbc.closing_date) BETWEEN fy.start_date AND fy.end_date
        WHERE tbc.location_code = :locationCode
          AND DATE(tbc.closing_date) BETWEEN :fromDate AND :toDate
          AND NOT EXISTS (
              SELECT 1 FROM gl_accounting_events e
              WHERE e.source_type = 'BOWSER_CASH_SALE' AND e.source_id = bcs.cashsale_id
          )
    `);

    await run('BOWSER_DIGITAL_SALE', `
        INSERT INTO gl_accounting_events
            (location_code, fy_id, source_type, source_id, event_type, event_date, event_status, created_by)
        SELECT tbc.location_code, fy.fy_id, 'BOWSER_DIGITAL_SALE', bds.digital_id, 'CREATE',
               DATE(tbc.closing_date), 'UNPROCESSED', :createdBy
        FROM t_bowser_digital_sales bds
        JOIN t_bowser_closing tbc ON tbc.bowser_closing_id = bds.bowser_closing_id
        JOIN gl_financial_years fy ON fy.location_code = tbc.location_code
            AND DATE(tbc.closing_date) BETWEEN fy.start_date AND fy.end_date
        WHERE tbc.location_code = :locationCode
          AND DATE(tbc.closing_date) BETWEEN :fromDate AND :toDate
          AND NOT EXISTS (
              SELECT 1 FROM gl_accounting_events e
              WHERE e.source_type = 'BOWSER_DIGITAL_SALE' AND e.source_id = bds.digital_id
          )
    `);

    await run('LUBES_INVOICE', `
        INSERT INTO gl_accounting_events
            (location_code, fy_id, source_type, source_id, event_type, event_date, event_status, created_by)
        SELECT lh.location_code, fy.fy_id, 'LUBES_INVOICE', lh.lubes_hdr_id, 'CREATE',
               DATE(lh.invoice_date), 'UNPROCESSED', :createdBy
        FROM t_lubes_inv_hdr lh
        JOIN gl_financial_years fy ON fy.location_code = lh.location_code
            AND DATE(lh.invoice_date) BETWEEN fy.start_date AND fy.end_date
        WHERE lh.location_code = :locationCode
          AND DATE(lh.invoice_date) BETWEEN :fromDate AND :toDate
          AND NOT EXISTS (
              SELECT 1 FROM gl_accounting_events e
              WHERE e.source_type = 'LUBES_INVOICE' AND e.source_id = lh.lubes_hdr_id
          )
    `);

    await run('TANK_INVOICE', `
        INSERT INTO gl_accounting_events
            (location_code, fy_id, source_type, source_id, event_type, event_date, event_status, created_by)
        SELECT ti.location_id, fy.fy_id, 'TANK_INVOICE', ti.id, 'CREATE',
               ti.invoice_date, 'UNPROCESSED', :createdBy
        FROM t_tank_invoice ti
        JOIN gl_financial_years fy ON fy.location_code = ti.location_id
            AND ti.invoice_date BETWEEN fy.start_date AND fy.end_date
        WHERE ti.location_id = :locationCode
          AND ti.invoice_date BETWEEN :fromDate AND :toDate
          AND NOT EXISTS (
              SELECT 1 FROM gl_accounting_events e
              WHERE e.source_type = 'TANK_INVOICE' AND e.source_id = ti.id
          )
    `);

    await run('CASHFLOW_TXN', `
        INSERT INTO gl_accounting_events
            (location_code, fy_id, source_type, source_id, event_type, event_date, event_status, created_by)
        SELECT tcc.location_code, fy.fy_id, 'CASHFLOW_TXN', tct.transaction_id, 'CREATE',
               tcc.cashflow_date, 'UNPROCESSED', :createdBy
        FROM t_cashflow_transaction tct
        JOIN t_cashflow_closing tcc ON tcc.cashflow_id = tct.cashflow_id
        JOIN gl_financial_years fy ON fy.location_code = tcc.location_code
            AND tcc.cashflow_date BETWEEN fy.start_date AND fy.end_date
        WHERE tcc.location_code = :locationCode
          AND tcc.cashflow_date BETWEEN :fromDate AND :toDate
          AND NOT EXISTS (
              SELECT 1 FROM gl_accounting_events e
              WHERE e.source_type = 'CASHFLOW_TXN' AND e.source_id = tct.transaction_id
          )
    `);

    await run('ADJUSTMENT', `
        INSERT INTO gl_accounting_events
            (location_code, fy_id, source_type, source_id, event_type, event_date, event_status, created_by)
        SELECT adj.location_code, fy.fy_id, 'ADJUSTMENT', adj.adjustment_id, 'CREATE',
               adj.adjustment_date, 'UNPROCESSED', :createdBy
        FROM t_adjustments adj
        JOIN gl_financial_years fy ON fy.location_code = adj.location_code
            AND adj.adjustment_date BETWEEN fy.start_date AND fy.end_date
        WHERE adj.location_code = :locationCode
          AND adj.status = 'ACTIVE'
          AND adj.adjustment_date BETWEEN :fromDate AND :toDate
          -- refunds made from a bank line post via BANK_TXN already (#515)
          AND NOT (adj.source_table <=> 'BANK_TXN')
          AND NOT EXISTS (
              SELECT 1 FROM gl_accounting_events e
              WHERE e.source_type = 'ADJUSTMENT' AND e.source_id = adj.adjustment_id
          )
    `);

    await run('CREDIT_RECEIPT', `
        INSERT INTO gl_accounting_events
            (location_code, fy_id, source_type, source_id, event_type, event_date, event_status, created_by)
        SELECT tr.location_code, fy.fy_id, 'CREDIT_RECEIPT', tr.treceipt_id, 'CREATE',
               tr.receipt_date, 'UNPROCESSED', :createdBy
        FROM t_receipts tr
        JOIN gl_financial_years fy ON fy.location_code = tr.location_code
            AND tr.receipt_date BETWEEN fy.start_date AND fy.end_date
        WHERE tr.location_code = :locationCode
          AND tr.receipt_date BETWEEN :fromDate AND :toDate
          AND NOT EXISTS (
              SELECT 1 FROM gl_accounting_events e
              WHERE e.source_type = 'CREDIT_RECEIPT' AND e.source_id = tr.treceipt_id
          )
    `);

    // Final rent invoices only (drafts aren't issued; cancelled-before-posting never post)
    await run('RENTAL_INVOICE', `
        INSERT INTO gl_accounting_events
            (location_code, fy_id, source_type, source_id, event_type, event_date, event_status, created_by)
        SELECT ri.location_code, fy.fy_id, 'RENTAL_INVOICE', ri.invoice_id, 'CREATE',
               ri.invoice_date, 'UNPROCESSED', :createdBy
        FROM t_rental_invoice ri
        JOIN gl_financial_years fy ON fy.location_code = ri.location_code
            AND ri.invoice_date BETWEEN fy.start_date AND fy.end_date
        WHERE ri.location_code = :locationCode
          AND ri.status = 'FINAL'
          AND ri.invoice_date BETWEEN :fromDate AND :toDate
          AND NOT EXISTS (
              SELECT 1 FROM gl_accounting_events e
              WHERE e.source_type = 'RENTAL_INVOICE' AND e.source_id = ri.invoice_id
          )
    `);

    await run('TT_INVOICE', `
        INSERT INTO gl_accounting_events
            (location_code, fy_id, source_type, source_id, event_type, event_date, event_status, created_by)
        SELECT ti.location_code, fy.fy_id, 'TT_INVOICE', ti.invoice_id, 'CREATE',
               ti.bill_date, 'UNPROCESSED', :createdBy
        FROM t_tt_invoice ti
        JOIN gl_financial_years fy ON fy.location_code = ti.location_code
            AND ti.bill_date BETWEEN fy.start_date AND fy.end_date
        WHERE ti.location_code = :locationCode
          AND ti.bill_date BETWEEN :fromDate AND :toDate
          AND NOT EXISTS (
              SELECT 1 FROM gl_accounting_events e
              WHERE e.source_type = 'TT_INVOICE' AND e.source_id = ti.invoice_id
          )
    `);

    await run('TT_CARD_STATEMENT', `
        INSERT INTO gl_accounting_events
            (location_code, fy_id, source_type, source_id, event_type, event_date, event_status, created_by)
        SELECT cs.location_code, fy.fy_id, 'TT_CARD_STATEMENT', cs.statement_id, 'CREATE',
               cs.period_to, 'UNPROCESSED', :createdBy
        FROM t_tt_card_statement cs
        JOIN gl_financial_years fy ON fy.location_code = cs.location_code
            AND cs.period_to BETWEEN fy.start_date AND fy.end_date
        WHERE cs.location_code = :locationCode
          AND cs.period_to BETWEEN :fromDate AND :toDate
          AND NOT EXISTS (
              SELECT 1 FROM gl_accounting_events e
              WHERE e.source_type = 'TT_CARD_STATEMENT' AND e.source_id = cs.statement_id
          )
    `);

    log.info(`Generate Events done — total inserted=${total}` +
        (total > 0 ? (' (' + Object.entries(counts).filter(([,v])=>v>0).map(([k,v])=>`${k}:${v}`).join(' ') + ')') : ''));

    return { counts, total };
}

// ─── Event Dispatcher ─────────────────────────────────────────────────────────

async function processEvent(event, processedBy) {
    if (event.event_type === 'UPDATE' || event.event_type === 'DELETE') {
        await reverseExistingVouchers(event.location_code, event.source_type, event.source_id, processedBy);
    }

    if (event.event_type === 'DELETE') {
        await markEventProcessed(event.event_id, null, processedBy);
        return { voucherCount: 0 };
    }

    switch (event.source_type) {
        case 'CREDIT_SALE':         return await processCreditSaleEvent(event, processedBy);
        case 'CASH_SALE':           return await processCashSaleEvent(event, processedBy);
        case 'DAY_BILL':            return await processDayBillEvent(event, processedBy);
        case 'BANK_TXN':            return await processBankTxnEvent(event, processedBy);
        case 'BOWSER_CREDIT_SALE':  return await processBowserCreditSaleEvent(event, processedBy);
        case 'BOWSER_CASH_SALE':    return await processBowserCashSaleEvent(event, processedBy);
        case 'BOWSER_DIGITAL_SALE': return await processBowserDigitalSaleEvent(event, processedBy);
        case 'LUBES_INVOICE':       return await processLubesInvoiceEvent(event, processedBy);
        case 'TANK_INVOICE':        return await processTankInvoiceEvent(event, processedBy);
        case 'CASHFLOW_TXN':        return await processCashflowTxnEvent(event, processedBy);
        case 'ADJUSTMENT':          return await processAdjustmentEvent(event, processedBy);
        case 'CREDIT_RECEIPT':      return await processCreditReceiptEvent(event, processedBy);
        case 'RENTAL_INVOICE':      return await processRentalInvoiceEvent(event, processedBy);
        case 'TT_INVOICE':          return await processTtInvoiceEvent(event, processedBy);
        case 'TT_CARD_STATEMENT':   return await processTtCardStatementEvent(event, processedBy);
        default:
            throw new Error(`Unhandled source_type: ${event.source_type}`);
    }
}

// ─── CREDIT_SALE Handler ──────────────────────────────────────────────────────
// Source tables (t_cashsales, t_credits, t_day_bill_items) carry 3-decimal
// precision, but journal columns are DECIMAL(15,2). A value ending on a .xx5
// boundary (e.g. 26.085) can round inconsistently between lines that are each
// rounded independently — deriving base = total - cgst - sgst in full JS
// precision isn't enough on its own once each line is separately truncated to
// paisa at storage time. Rounds every line first, then absorbs any leftover
// remainder into the last non-zero CR line so DR always equals what's actually
// stored. lines[0] must be the single DR line; the rest must be CR-only.
function balanceLinesForRounding(lines) {
    for (const line of lines) {
        line.dr_amount = Math.round(line.dr_amount * 100) / 100;
        line.cr_amount = Math.round(line.cr_amount * 100) / 100;
    }
    const crTotal = lines.slice(1).reduce((s, l) => s + l.cr_amount, 0);
    const diff = Math.round((lines[0].dr_amount - crTotal) * 100) / 100;
    if (diff !== 0) {
        for (let i = lines.length - 1; i >= 1; i--) {
            if (lines[i].cr_amount > 0) {
                lines[i].cr_amount = Math.round((lines[i].cr_amount + diff) * 100) / 100;
                break;
            }
        }
    }
}

// Fuel = a pump product that is not a lube (as the GST Summary and A04 decide it).
// Needs :locationCode and the bill's product as p.
const IS_FUEL_SQL = `(COALESCE(p.is_lube_product, 0) = 0
            AND p.product_name IN (SELECT mp.product_code FROM m_pump mp WHERE mp.location_code = :locationCode))`;

const FUEL_DISCOUNT_LEDGER = 'DISCOUNT ON FUEL SALES';

// Fuel bills post Sales at litres × pump price, the meter value the GST Summary
// and the GST return carry, so fuel sales tie to the meter. What the bill was
// charged below the pump price is a discount: DR DISCOUNT ON FUEL SALES (CR when
// billed above, i.e. paise rounding). Only bills with no GST (lines = party DR +
// Sales CR); call after balanceLinesForRounding, on paise values.
async function postFuelAtPumpPrice(lines, row, locationCode, narration, processedBy) {
    if (!Number(row.is_fuel) || lines.length !== 2) return;
    const atPumpPrice = Math.round(parseFloat(row.qty) * parseFloat(row.price) * 100) / 100;
    if (!(atPumpPrice > 0)) return;
    const diff = Math.round((atPumpPrice - lines[1].cr_amount) * 100) / 100;
    if (diff === 0) return;
    const ledgerId = await resolveFuelDiscountLedger(locationCode, processedBy);
    lines[1].cr_amount = atPumpPrice;
    lines.push({ ledger_id: ledgerId, dr_amount: diff > 0 ? diff : 0, cr_amount: diff < 0 ? -diff : 0, narration });
}

// Created in the location's Indirect Expenses group the first time a fuel bill needs it.
async function resolveFuelDiscountLedger(locationCode, processedBy) {
    const found = await resolveLedgerByName(locationCode, FUEL_DISCOUNT_LEDGER);
    if (found) return found.ledger_id;
    const [group] = await query(`
        SELECT group_id FROM gl_ledger_groups
        WHERE location_code = :locationCode AND group_name = 'Indirect Expenses'
        LIMIT 1
    `, { replacements: { locationCode }, type: QueryTypes.SELECT });
    if (!group) throw new Error(`No 'Indirect Expenses' ledger group for location ${locationCode} — needed for ${FUEL_DISCOUNT_LEDGER}`);
    await query(`
        INSERT IGNORE INTO gl_ledgers (location_code, ledger_name, group_id, source_type, active_flag, created_by, updated_by)
        VALUES (:locationCode, :ledgerName, :groupId, 'SYSTEM', 'Y', :user, :user)
    `, { replacements: { locationCode, ledgerName: FUEL_DISCOUNT_LEDGER, groupId: group.group_id, user: processedBy || 'system' } });
    const created = await resolveLedgerByName(locationCode, FUEL_DISCOUNT_LEDGER);
    if (!created) throw new Error(`Could not create ledger ${FUEL_DISCOUNT_LEDGER} for location ${locationCode}`);
    return created.ledger_id;
}

// Customer DR (total) → Sales CR (base) + Output CGST CR + Output SGST CR

async function processCreditSaleEvent(event, processedBy) {
    const { location_code, fy_id, source_id: tcreditId, event_date } = event;

    const rows = await query(`
        SELECT
            tc.tcredit_id,
            tc.product_id,
            p.product_name,
            tc.creditlist_id,
            cl.Company_Name AS customer_name,
            tc.qty,
            tc.price,
            tc.amount,
            tc.base_amount,
            tc.cgst_amount,
            tc.sgst_amount,
            tc.bill_no,
            ${IS_FUEL_SQL} AS is_fuel
        FROM t_credits tc
        JOIN m_product p       ON p.product_id     = tc.product_id
        JOIN m_credit_list cl  ON cl.creditlist_id  = tc.creditlist_id
        WHERE tc.tcredit_id = :tcreditId
    `, {
        replacements: { tcreditId, locationCode: location_code },
        type: QueryTypes.SELECT
    });

    if (!rows.length) throw new Error(`Credit entry not found: tcredit_id=${tcreditId}`);
    const row = rows[0];

    const salesLedgerId = await resolveProductLedger(location_code, row.product_id, 'SALES');
    if (!salesLedgerId) throw new Error(`Sales ledger not configured for product ${row.product_name} (id:${row.product_id})`);

    const customerLedgerId = await resolveLedger(location_code, 'CREDIT', row.creditlist_id);
    if (!customerLedgerId) throw new Error(`GL ledger not found for customer ${row.customer_name} (creditlist_id:${row.creditlist_id})`);

    const totalAmount = parseFloat(row.amount);
    const cgstAmount  = parseFloat(row.cgst_amount  || 0);
    const sgstAmount  = parseFloat(row.sgst_amount  || 0);
    // Derive base from total so DR always equals CR (stored base_amount may be independently rounded)
    const baseAmount  = totalAmount - cgstAmount - sgstAmount;
    const qty         = parseFloat(row.qty).toFixed(3);
    const narration   = `${qty} ${row.product_name} | ₹${totalAmount.toFixed(2)} | ${row.customer_name} | Bill: ${row.bill_no}`;

    const lines = [
        { ledger_id: customerLedgerId, dr_amount: totalAmount, cr_amount: 0,           narration },
        { ledger_id: salesLedgerId,    dr_amount: 0,           cr_amount: baseAmount,  narration }
    ];

    if (cgstAmount > 0) {
        const cgstLedgerId = await resolveProductLedger(location_code, row.product_id, 'OUTPUT_CGST');
        if (!cgstLedgerId) throw new Error(`OUTPUT_CGST ledger not mapped for product ${row.product_name} at ${location_code}`);
        lines.push({ ledger_id: cgstLedgerId, dr_amount: 0, cr_amount: cgstAmount, narration });
    }
    if (sgstAmount > 0) {
        const sgstLedgerId = await resolveProductLedger(location_code, row.product_id, 'OUTPUT_SGST');
        if (!sgstLedgerId) throw new Error(`OUTPUT_SGST ledger not mapped for product ${row.product_name} at ${location_code}`);
        lines.push({ ledger_id: sgstLedgerId, dr_amount: 0, cr_amount: sgstAmount, narration });
    }

    balanceLinesForRounding(lines);
    await postFuelAtPumpPrice(lines, row, location_code, narration, processedBy);

    const vid = await createVoucher({
        locationCode: location_code,
        fyId:         fy_id,
        voucherType:  'SALES',
        voucherDate:  event_date,
        sourceType:   'CREDIT_SALE',
        sourceId:     tcreditId,
        narration,
        lines,
        postedBy: processedBy
    });

    await markEventProcessed(event.event_id, vid, processedBy);
    return { voucherCount: 1 };
}

// ─── CASH_SALE Handler ────────────────────────────────────────────────────────
// Cash DR (total) → Sales CR (base) + Output CGST CR + Output SGST CR

async function processCashSaleEvent(event, processedBy) {
    const { location_code, fy_id, source_id: cashsalesId, event_date } = event;

    const rows = await query(`
        SELECT
            cs.cashsales_id,
            cs.product_id,
            p.product_name,
            cs.qty,
            cs.price,
            cs.amount,
            cs.base_amount,
            cs.cgst_amount,
            cs.sgst_amount,
            cs.bill_no,
            ${IS_FUEL_SQL} AS is_fuel
        FROM t_cashsales cs
        JOIN m_product p ON p.product_id = cs.product_id
        WHERE cs.cashsales_id = :cashsalesId
    `, {
        replacements: { cashsalesId, locationCode: location_code },
        type: QueryTypes.SELECT
    });

    if (!rows.length) throw new Error(`Cash sale not found: cashsales_id=${cashsalesId}`);
    const row = rows[0];

    if (parseFloat(row.amount) <= 0) {
        await markEventProcessed(event.event_id, null, processedBy);
        return { voucherCount: 0 };
    }

    const salesLedgerId = await resolveProductLedger(location_code, row.product_id, 'SALES');
    if (!salesLedgerId) throw new Error(`Sales ledger not configured for product ${row.product_name} (id:${row.product_id})`);

    const cashLedgerId = await resolveCashLedger(location_code);
    if (!cashLedgerId) throw new Error(`Cash-in-Hand ledger not found for location ${location_code}`);

    const totalAmount = parseFloat(row.amount);
    const cgstAmount  = parseFloat(row.cgst_amount  || 0);
    const sgstAmount  = parseFloat(row.sgst_amount  || 0);
    // Derive base from total so DR always equals CR (stored base_amount may be independently rounded)
    const baseAmount  = totalAmount - cgstAmount - sgstAmount;
    const qty         = parseFloat(row.qty).toFixed(3);
    const narration   = `${qty} ${row.product_name} | ₹${totalAmount.toFixed(2)} | Bill: ${row.bill_no}`;

    const lines = [
        { ledger_id: cashLedgerId,  dr_amount: totalAmount, cr_amount: 0,          narration },
        { ledger_id: salesLedgerId, dr_amount: 0,           cr_amount: baseAmount, narration }
    ];

    if (cgstAmount > 0) {
        const cgstLedgerId = await resolveProductLedger(location_code, row.product_id, 'OUTPUT_CGST');
        if (!cgstLedgerId) throw new Error(`OUTPUT_CGST ledger not mapped for product ${row.product_name} at ${location_code}`);
        lines.push({ ledger_id: cgstLedgerId, dr_amount: 0, cr_amount: cgstAmount, narration });
    }
    if (sgstAmount > 0) {
        const sgstLedgerId = await resolveProductLedger(location_code, row.product_id, 'OUTPUT_SGST');
        if (!sgstLedgerId) throw new Error(`OUTPUT_SGST ledger not mapped for product ${row.product_name} at ${location_code}`);
        lines.push({ ledger_id: sgstLedgerId, dr_amount: 0, cr_amount: sgstAmount, narration });
    }

    balanceLinesForRounding(lines);
    await postFuelAtPumpPrice(lines, row, location_code, narration, processedBy);

    const vid = await createVoucher({
        locationCode: location_code,
        fyId:         fy_id,
        voucherType:  'SALES',
        voucherDate:  event_date,
        sourceType:   'CASH_SALE',
        sourceId:     cashsalesId,
        narration,
        lines,
        postedBy: processedBy
    });

    await markEventProcessed(event.event_id, vid, processedBy);
    return { voucherCount: 1 };
}

// ─── DAY_BILL Handler ─────────────────────────────────────────────────────────
// One voucher per day bill header:
//   CASH header   → Cash DR          → Product Sales CR (per product line)
//   DIGITAL header → Vendor (creditlist card_flag=Y) DR → Product Sales CR (per product line)

async function processDayBillEvent(event, processedBy) {
    const { location_code, fy_id, source_id: dayBillId, event_date } = event;
    const voucherIds = [];

    // Fetch all headers for this day bill
    const headers = await query(`
        SELECT
            dbh.header_id,
            dbh.bill_type,
            dbh.vendor_id,
            dbh.total_amount,
            CASE WHEN dbh.bill_type = 'DIGITAL' THEN cl.Company_Name ELSE 'CASH' END AS party_name
        FROM t_day_bill_header dbh
        LEFT JOIN m_credit_list cl ON cl.creditlist_id = dbh.vendor_id
        WHERE dbh.day_bill_id = :dayBillId
        ORDER BY dbh.bill_type, dbh.header_id
    `, {
        replacements: { dayBillId },
        type: QueryTypes.SELECT
    });

    if (!headers.length) {
        // Day bill exists but has no headers yet (regeneration in progress) — skip silently
        await markEventProcessed(event.event_id, null, processedBy);
        return { voucherCount: 0 };
    }

    const cashLedgerId = await resolveCashLedger(location_code);
    if (!cashLedgerId) throw new Error(`Cash-in-Hand ledger not found for location ${location_code}`);

    for (const header of headers) {
        if (parseFloat(header.total_amount) <= 0) continue;

        // Resolve the debit ledger
        let drLedgerId;
        if (header.bill_type === 'CASH') {
            drLedgerId = cashLedgerId;
        } else {
            // Digital vendor — creditlist with card_flag=Y
            drLedgerId = await resolveLedger(location_code, 'CREDIT', header.vendor_id);
            if (!drLedgerId) throw new Error(`GL ledger not found for digital vendor ${header.party_name} (creditlist_id:${header.vendor_id})`);
        }

        // Fetch line items for this header
        const items = await query(`
            SELECT
                dbi.product_id,
                p.product_name,
                dbi.quantity,
                dbi.total_amount,
                dbi.taxable_amount,
                dbi.cgst_amount,
                dbi.sgst_amount
            FROM t_day_bill_items dbi
            JOIN m_product p ON p.product_id = dbi.product_id
            WHERE dbi.header_id = :headerId
              AND dbi.total_amount > 0
        `, {
            replacements: { headerId: header.header_id },
            type: QueryTypes.SELECT
        });

        if (!items.length) continue;

        // Build journal lines — one DR line (payment method) + Sales/GST CR lines per product
        const lines = [];
        const totalAmount = parseFloat(header.total_amount);
        const headerNarration = `Day Bill ${header.bill_type}${header.bill_type === 'DIGITAL' ? ' — ' + header.party_name : ''} | ₹${totalAmount.toFixed(2)} | ${event_date}`;

        // Debit: payment method (Cash or Digital vendor) for total
        lines.push({ ledger_id: drLedgerId, dr_amount: totalAmount, cr_amount: 0, narration: headerNarration });

        // Credit: Sales (base) + Output CGST + Output SGST per product
        for (const item of items) {
            const salesLedgerId = await resolveProductLedger(location_code, item.product_id, 'SALES');
            if (!salesLedgerId) throw new Error(`Sales ledger not configured for product ${item.product_name} (id:${item.product_id})`);

            const itemTotal   = parseFloat(item.total_amount);
            const itemBase    = parseFloat(item.taxable_amount || itemTotal);
            const itemCgst    = parseFloat(item.cgst_amount  || 0);
            const itemSgst    = parseFloat(item.sgst_amount  || 0);
            const itemNarration = `${parseFloat(item.quantity).toFixed(3)} ${item.product_name} | ₹${itemTotal.toFixed(2)} | ${headerNarration}`;

            lines.push({ ledger_id: salesLedgerId, dr_amount: 0, cr_amount: itemBase, narration: itemNarration });

            if (itemCgst > 0) {
                const cgstLedgerId = await resolveProductLedger(location_code, item.product_id, 'OUTPUT_CGST');
                if (!cgstLedgerId) throw new Error(`OUTPUT_CGST ledger not mapped for product ${item.product_name} at ${location_code}`);
                lines.push({ ledger_id: cgstLedgerId, dr_amount: 0, cr_amount: itemCgst, narration: itemNarration });
            }
            if (itemSgst > 0) {
                const sgstLedgerId = await resolveProductLedger(location_code, item.product_id, 'OUTPUT_SGST');
                if (!sgstLedgerId) throw new Error(`OUTPUT_SGST ledger not mapped for product ${item.product_name} at ${location_code}`);
                lines.push({ ledger_id: sgstLedgerId, dr_amount: 0, cr_amount: itemSgst, narration: itemNarration });
            }
        }

        balanceLinesForRounding(lines);

        const vid = await createVoucher({
            locationCode: location_code,
            fyId:         fy_id,
            voucherType:  'SALES',
            voucherDate:  event_date,
            sourceType:   'DAY_BILL',
            sourceId:     dayBillId,
            narration:    headerNarration,
            lines,
            postedBy:     processedBy
        });
        voucherIds.push(vid);
    }

    await markEventProcessed(event.event_id, voucherIds[voucherIds.length - 1] || null, processedBy);
    return { voucherCount: voucherIds.length };
}

// ─── BANK_TXN Handler ────────────────────────────────────────────────────────
// One voucher per classified bank transaction (real bank or oil company SOA line).
// Voucher type derived from context: PAYMENT / RECEIPT / CONTRA / JOURNAL (oil co SOA).
//
// Skip conditions:
//   • ledger_name IS NULL              — not yet classified; mark PROCESSED 0 vouchers
//   • amount = 0                       — nothing to journal
//   • is_oil_company='Y' + external_source='Bank' — SOA payment receipt line;
//                                        the real bank statement row already journals it
//   • is_oil_company='N' + external_source='Bank' + credit_amount>0
//                                      — receiving side of a contra; the paying bank's
//                                        debit row journals the transfer
//   • external_source='Static' + ledger in 'Purchase Accounts' group
//                                      — purchase invoice handler covers this
//
// Direction logic:
//   Real bank:       credit_amount>0 → Bank DR, counterpart CR
//                    debit_amount>0  → counterpart DR, Bank CR
//   Oil company SOA: credit_amount>0 → Sundry Creditor CR (charge, we owe more), counterpart DR
//                    debit_amount>0  → Sundry Creditor DR (rebate, we owe less), counterpart CR

async function processBankTxnEvent(event, processedBy) {
    const { location_code, fy_id, source_id: tBankId, event_date } = event;

    const rows = await query(`
        SELECT
            tbt.t_bank_id,
            tbt.bank_id,
            tbt.trans_date,
            tbt.credit_amount,
            tbt.debit_amount,
            tbt.ledger_name,
            tbt.external_id,
            tbt.external_source,
            tbt.is_split,
            tbt.remarks,
            mb.is_oil_company,
            mb.supplier_id,
            mb.bank_name,
            mb.location_code AS bank_location
        FROM t_bank_transaction tbt
        JOIN m_bank mb ON mb.bank_id = tbt.bank_id
        WHERE tbt.t_bank_id = :tBankId
    `, { replacements: { tBankId }, type: QueryTypes.SELECT });

    if (!rows.length) throw new Error(`Bank transaction not found: t_bank_id=${tBankId}`);
    const txn = rows[0];

    // Skip: not yet classified (no ledger) or placeholder 'Others' — reclassify to reprocess
    if (!txn.ledger_name || txn.ledger_name === 'Others') {
        await markEventProcessed(event.event_id, null, processedBy);
        return { voucherCount: 0 };
    }

    const creditAmt = parseFloat(txn.credit_amount || 0);
    const debitAmt  = parseFloat(txn.debit_amount  || 0);
    const txnAmount = creditAmt > 0 ? creditAmt : debitAmt;

    if (txnAmount <= 0) {
        await markEventProcessed(event.event_id, null, processedBy);
        return { voucherCount: 0 };
    }

    const isOilCo = txn.is_oil_company === 'Y';
    const extSrc   = txn.external_source ? txn.external_source.toLowerCase() : null;

    // Skip: all external_source='Bank' lines on oil-company SOA (our payment receipt lines —
    // the real bank statement already journals the payment)
    if (isOilCo && extSrc === 'bank') {
        await markEventProcessed(event.event_id, null, processedBy);
        return { voucherCount: 0 };
    }

    // Skip: receiving side of a contra between real banks
    if (!isOilCo && extSrc === 'bank' && creditAmt > 0) {
        await markEventProcessed(event.event_id, null, processedBy);
        return { voucherCount: 0 };
    }

    // Resolve the bank's own GL ledger
    let bankLedgerId;
    if (isOilCo) {
        if (!txn.supplier_id) throw new Error(`Oil company bank '${txn.bank_name}' (bank_id:${txn.bank_id}) has no supplier_id linked — update m_bank.supplier_id`);
        bankLedgerId = await resolveLedger(location_code, 'SUPPLIER', txn.supplier_id);
        if (!bankLedgerId) throw new Error(`SUPPLIER GL ledger not found for bank '${txn.bank_name}' (supplier_id:${txn.supplier_id})`);
    } else {
        bankLedgerId = await resolveLedger(location_code, 'BANK', txn.bank_id);
        if (!bankLedgerId) throw new Error(`BANK GL ledger not found for bank '${txn.bank_name}' (bank_id:${txn.bank_id})`);
    }

    // credit_amount → bank ledger is DR; debit_amount → bank ledger is CR.
    // Same rule for a real bank passbook and an oil-company SOA: a Credit line
    // reduces what's owed to the counterparty (SOA) / increases our balance
    // (passbook) — either way it debits our ledger for that account.
    // The "bankSide" determines where the bank ledger goes in the journal lines.
    const bankIsDr = creditAmt > 0;

    const narration = txn.remarks
        ? txn.remarks
        : `${txn.bank_name} | ${txn.ledger_name} | ₹${txnAmount.toFixed(2)} | ${event_date}`;

    let lines;

    if (txn.is_split === 'Y') {
        lines = await buildSplitLines(tBankId, bankLedgerId, bankIsDr, txnAmount, narration, location_code);
    } else {
        const counterLedgerId = await resolveCounterpartLedger(txn, location_code, event.event_id, processedBy);
        if (counterLedgerId === null) {
            // resolveCounterpartLedger already called markEventProcessed for skip cases
            return { voucherCount: 0 };
        }
        lines = buildTwoLineJournal(bankLedgerId, counterLedgerId, bankIsDr, txnAmount, narration);
    }

    const voucherType = deriveBankVoucherType(txn, bankIsDr);

    const vid = await createVoucher({
        locationCode: location_code,
        fyId:         fy_id,
        voucherType,
        voucherDate:  event_date,
        sourceType:   'BANK_TXN',
        sourceId:     tBankId,
        narration,
        lines,
        postedBy:     processedBy
    });

    await markEventProcessed(event.event_id, vid, processedBy);
    return { voucherCount: 1 };
}

// ─── BOWSER_CREDIT_SALE Handler ───────────────────────────────────────────────
// Customer DR → HSD Sales CR
// No GST split — HSD is 0% GST.

async function processBowserCreditSaleEvent(event, processedBy) {
    const { location_code, fy_id, source_id: creditId, event_date } = event;

    const rows = await query(`
        SELECT
            bc.credit_id,
            bc.product_id,
            p.product_name,
            bc.creditlist_id,
            cl.Company_Name AS customer_name,
            bc.quantity,
            bc.amount,
            bc.bill_no
        FROM t_bowser_credits bc
        JOIN m_product    p  ON p.product_id    = bc.product_id
        JOIN m_credit_list cl ON cl.creditlist_id = bc.creditlist_id
        WHERE bc.credit_id = :creditId
    `, { replacements: { creditId }, type: QueryTypes.SELECT });

    if (!rows.length) throw new Error(`Bowser credit sale not found: credit_id=${creditId}`);
    const row = rows[0];

    const salesLedgerId = await resolveProductLedger(location_code, row.product_id, 'SALES');
    if (!salesLedgerId) throw new Error(`Sales ledger not configured for product ${row.product_name} (id:${row.product_id})`);

    const customerLedgerId = await resolveLedger(location_code, 'CREDIT', row.creditlist_id);
    if (!customerLedgerId) throw new Error(`GL ledger not found for customer ${row.customer_name} (creditlist_id:${row.creditlist_id})`);

    const amount = parseFloat(row.amount);
    const qty    = parseFloat(row.quantity).toFixed(3);
    const narration = `${qty} ${row.product_name} | ₹${amount.toFixed(2)} | ${row.customer_name} | Bill: ${row.bill_no || '-'}`;

    const vid = await createVoucher({
        locationCode: location_code,
        fyId:         fy_id,
        voucherType:  'SALES',
        voucherDate:  event_date,
        sourceType:   'BOWSER_CREDIT_SALE',
        sourceId:     creditId,
        narration,
        lines: [
            { ledger_id: customerLedgerId, dr_amount: amount, cr_amount: 0,      narration },
            { ledger_id: salesLedgerId,    dr_amount: 0,      cr_amount: amount, narration }
        ],
        postedBy: processedBy
    });

    await markEventProcessed(event.event_id, vid, processedBy);
    return { voucherCount: 1 };
}

// ─── BOWSER_CASH_SALE Handler ─────────────────────────────────────────────────
// Cash DR → HSD Sales CR

async function processBowserCashSaleEvent(event, processedBy) {
    const { location_code, fy_id, source_id: cashsaleId, event_date } = event;

    const rows = await query(`
        SELECT
            bcs.cashsale_id,
            bcs.product_id,
            p.product_name,
            bcs.amount
        FROM t_bowser_cashsales bcs
        JOIN m_product p ON p.product_id = bcs.product_id
        WHERE bcs.cashsale_id = :cashsaleId
    `, { replacements: { cashsaleId }, type: QueryTypes.SELECT });

    if (!rows.length) throw new Error(`Bowser cash sale not found: cashsale_id=${cashsaleId}`);
    const row = rows[0];

    if (parseFloat(row.amount) <= 0) {
        await markEventProcessed(event.event_id, null, processedBy);
        return { voucherCount: 0 };
    }

    const salesLedgerId = await resolveProductLedger(location_code, row.product_id, 'SALES');
    if (!salesLedgerId) throw new Error(`Sales ledger not configured for product ${row.product_name} (id:${row.product_id})`);

    const cashLedgerId = await resolveCashLedger(location_code);
    if (!cashLedgerId) throw new Error(`Cash-in-Hand ledger not found for location ${location_code}`);

    const amount    = parseFloat(row.amount);
    const narration = `${row.product_name} Cash Sale | ₹${amount.toFixed(2)} | ${event_date}`;

    const vid = await createVoucher({
        locationCode: location_code,
        fyId:         fy_id,
        voucherType:  'SALES',
        voucherDate:  event_date,
        sourceType:   'BOWSER_CASH_SALE',
        sourceId:     cashsaleId,
        narration,
        lines: [
            { ledger_id: cashLedgerId,  dr_amount: amount, cr_amount: 0,      narration },
            { ledger_id: salesLedgerId, dr_amount: 0,      cr_amount: amount, narration }
        ],
        postedBy: processedBy
    });

    await markEventProcessed(event.event_id, vid, processedBy);
    return { voucherCount: 1 };
}

// ─── BOWSER_DIGITAL_SALE Handler ──────────────────────────────────────────────
// Digital vendor DR → HSD Sales CR
// Product resolved from m_bowser (via t_bowser_closing) since t_bowser_digital_sales
// has no product_id column.

async function processBowserDigitalSaleEvent(event, processedBy) {
    const { location_code, fy_id, source_id: digitalId, event_date } = event;

    const rows = await query(`
        SELECT
            bds.digital_id,
            bds.digital_vendor_id,
            bds.amount,
            mb.product_id,
            p.product_name,
            cl.Company_Name AS vendor_name
        FROM t_bowser_digital_sales bds
        JOIN t_bowser_closing tbc ON tbc.bowser_closing_id = bds.bowser_closing_id
        JOIN m_bowser         mb  ON mb.bowser_id          = tbc.bowser_id
        JOIN m_product        p   ON p.product_id          = mb.product_id
        JOIN m_credit_list    cl  ON cl.creditlist_id      = bds.digital_vendor_id
        WHERE bds.digital_id = :digitalId
    `, { replacements: { digitalId }, type: QueryTypes.SELECT });

    if (!rows.length) throw new Error(`Bowser digital sale not found: digital_id=${digitalId}`);
    const row = rows[0];

    if (parseFloat(row.amount) <= 0) {
        await markEventProcessed(event.event_id, null, processedBy);
        return { voucherCount: 0 };
    }

    const salesLedgerId = await resolveProductLedger(location_code, row.product_id, 'SALES');
    if (!salesLedgerId) throw new Error(`Sales ledger not configured for product ${row.product_name} (id:${row.product_id})`);

    const vendorLedgerId = await resolveLedger(location_code, 'CREDIT', row.digital_vendor_id);
    if (!vendorLedgerId) throw new Error(`GL ledger not found for digital vendor ${row.vendor_name} (creditlist_id:${row.digital_vendor_id})`);

    const amount    = parseFloat(row.amount);
    const narration = `${row.product_name} Digital Sale | ₹${amount.toFixed(2)} | ${row.vendor_name} | ${event_date}`;

    const vid = await createVoucher({
        locationCode: location_code,
        fyId:         fy_id,
        voucherType:  'SALES',
        voucherDate:  event_date,
        sourceType:   'BOWSER_DIGITAL_SALE',
        sourceId:     digitalId,
        narration,
        lines: [
            { ledger_id: vendorLedgerId, dr_amount: amount, cr_amount: 0,      narration },
            { ledger_id: salesLedgerId,  dr_amount: 0,      cr_amount: amount, narration }
        ],
        postedBy: processedBy
    });

    await markEventProcessed(event.event_id, vid, processedBy);
    return { voucherCount: 1 };
}

// ─── LUBES_INVOICE Handler ────────────────────────────────────────────────────
// Supplier CR (sum of all line amounts) → Purchase DR + Input CGST DR + Input SGST DR per line.
// Skips silently if invoice is still DRAFT — UPDATE trigger fires again when it transitions to CLOSED.

async function processLubesInvoiceEvent(event, processedBy) {
    const { location_code, fy_id, source_id: lubesHdrId, event_date } = event;

    const hdrs = await query(`
        SELECT
            h.lubes_hdr_id,
            h.closing_status,
            h.invoice_date,
            h.invoice_number,
            h.round_off,
            s.supplier_name,
            h.supplier_id
        FROM t_lubes_inv_hdr h
        JOIN m_supplier s ON s.supplier_id = h.supplier_id
        WHERE h.lubes_hdr_id = :lubesHdrId
    `, { replacements: { lubesHdrId }, type: QueryTypes.SELECT });

    if (!hdrs.length) throw new Error(`Lubes invoice not found: lubes_hdr_id=${lubesHdrId}`);
    const hdr = hdrs[0];

    // DRAFT gate — engine will re-run when UPDATE trigger fires on DRAFT→CLOSED transition
    if (hdr.closing_status === 'DRAFT') {
        await markEventProcessed(event.event_id, null, processedBy);
        return { voucherCount: 0 };
    }

    // Prefer the GST breakdown captured on the invoice line itself (the rate actually
    // charged at the time). Falls back to reverse-calculating from the product master's
    // CURRENT rate only for older lines saved before GST capture existed (taxable_value
    // IS NULL) -- unchanged from the previous behavior for that historical data.
    const lines_rows = await query(`
        SELECT
            l.lubes_line_id,
            l.product_id,
            p.product_name,
            COALESCE(l.taxable_value, ROUND(l.amount / (1 + (COALESCE(p.cgst_percent,0) + COALESCE(p.sgst_percent,0)) / 100), 2)) AS taxable_value,
            COALESCE(l.cgst_amount, ROUND(l.amount / (1 + (COALESCE(p.cgst_percent,0) + COALESCE(p.sgst_percent,0)) / 100) * COALESCE(p.cgst_percent,0) / 100, 2)) AS cgst_amount,
            COALESCE(l.sgst_amount, ROUND(l.amount / (1 + (COALESCE(p.cgst_percent,0) + COALESCE(p.sgst_percent,0)) / 100) * COALESCE(p.sgst_percent,0) / 100, 2)) AS sgst_amount,
            COALESCE(l.igst_amount, 0) AS igst_amount
        FROM t_lubes_inv_lines l
        JOIN m_product p ON p.product_id = l.product_id
        WHERE l.lubes_hdr_id = :lubesHdrId
          AND l.amount > 0
    `, { replacements: { lubesHdrId }, type: QueryTypes.SELECT });

    if (!lines_rows.length) throw new Error(`No lines found for lubes invoice lubes_hdr_id=${lubesHdrId}`);

    const supplierLedgerId = await resolveLedger(location_code, 'SUPPLIER', hdr.supplier_id);
    if (!supplierLedgerId) throw new Error(`Supplier GL ledger not found for ${hdr.supplier_name} (supplier_id:${hdr.supplier_id})`);

    const narration = `Lubes Invoice ${hdr.invoice_number || lubesHdrId} | ${hdr.supplier_name} | ${event_date}`;
    const journalLines = [];
    let totalCr = 0;

    // Round-off (≤ ₹1, invoices from the redesigned screen) is landed cost on the
    // largest line, so the supplier is credited exactly the printed invoice total.
    const roundOff = parseFloat(hdr.round_off) || 0;
    let roundOffLineId = null;
    if (roundOff) {
        roundOffLineId = lines_rows.reduce((best, ln) =>
            (!best || parseFloat(ln.taxable_value) > parseFloat(best.taxable_value)) ? ln : best, null).lubes_line_id;
    }

    for (const ln of lines_rows) {
        const taxable = Math.round((parseFloat(ln.taxable_value) + (ln.lubes_line_id === roundOffLineId ? roundOff : 0)) * 100) / 100;
        const cgst    = parseFloat(ln.cgst_amount || 0);
        const sgst    = parseFloat(ln.sgst_amount || 0);
        const igst    = parseFloat(ln.igst_amount || 0);
        totalCr      += taxable + cgst + sgst + igst;

        const purchaseLedgerId = await resolveProductLedger(location_code, ln.product_id, 'PURCHASE');
        if (!purchaseLedgerId) throw new Error(`PURCHASE ledger not configured for product ${ln.product_name} (id:${ln.product_id})`);

        const lineNarration = `${ln.product_name} | ₹${taxable.toFixed(2)} + GST | ${narration}`;
        journalLines.push({ ledger_id: purchaseLedgerId, dr_amount: taxable, cr_amount: 0, narration: lineNarration });

        if (igst > 0) {
            const igstLedgerId = await resolveProductLedger(location_code, ln.product_id, 'INPUT_IGST');
            if (!igstLedgerId) throw new Error(`INPUT_IGST ledger not mapped for product ${ln.product_name} — configure it at /products/ledger-map`);
            journalLines.push({ ledger_id: igstLedgerId, dr_amount: igst, cr_amount: 0, narration: lineNarration });
        }

        if (cgst > 0) {
            const cgstLedgerId = await resolveProductLedger(location_code, ln.product_id, 'INPUT_CGST');
            if (!cgstLedgerId) throw new Error(`INPUT_CGST ledger not mapped for product ${ln.product_name} — configure it at /products/ledger-map`);
            journalLines.push({ ledger_id: cgstLedgerId, dr_amount: cgst, cr_amount: 0, narration: lineNarration });
        }
        if (sgst > 0) {
            const sgstLedgerId = await resolveProductLedger(location_code, ln.product_id, 'INPUT_SGST');
            if (!sgstLedgerId) throw new Error(`INPUT_SGST ledger not mapped for product ${ln.product_name} — configure it at /products/ledger-map`);
            journalLines.push({ ledger_id: sgstLedgerId, dr_amount: sgst, cr_amount: 0, narration: lineNarration });
        }
    }

    // Supplier CR — sum of all line amounts (guarantees balance regardless of header rounding)
    totalCr = Math.round(totalCr * 100) / 100;
    journalLines.push({ ledger_id: supplierLedgerId, dr_amount: 0, cr_amount: totalCr, narration });

    const vid = await createVoucher({
        locationCode: location_code,
        fyId:         fy_id,
        voucherType:  'PURCHASE',
        voucherDate:  event_date,
        sourceType:   'LUBES_INVOICE',
        sourceId:     lubesHdrId,
        narration,
        lines:        journalLines,
        postedBy:     processedBy
    });

    await markEventProcessed(event.event_id, vid, processedBy);
    return { voucherCount: 1 };
}

// ─── TANK_INVOICE Handler ─────────────────────────────────────────────────────
// Supplier CR → DR Product Purchase per t_tank_invoice_dtl, total_line_amount
// plus every t_tank_invoice_charges row for that line folded straight in
// (VAT, ADDITIONAL_VAT, DELIVERY_CHARGE, and any future charge_type) — none
// of them are separately recoverable, so they're landed cost, not a distinct
// ledger. No charge-type-to-ledger mapping needed at all.

async function processTankInvoiceEvent(event, processedBy) {
    const { location_code, fy_id, source_id: invoiceId, event_date } = event;

    const hdrs = await query(`
        SELECT
            ti.id,
            ti.invoice_number,
            ti.invoice_date,
            ti.supplier_id,
            s.supplier_name
        FROM t_tank_invoice ti
        JOIN m_supplier s ON s.supplier_id = ti.supplier_id
        WHERE ti.id = :invoiceId
    `, { replacements: { invoiceId }, type: QueryTypes.SELECT });

    if (!hdrs.length) throw new Error(`Tank invoice not found: id=${invoiceId}`);
    const hdr = hdrs[0];

    const supplierLedgerId = await resolveLedger(location_code, 'SUPPLIER', hdr.supplier_id);
    if (!supplierLedgerId) throw new Error(`Supplier GL ledger not found for ${hdr.supplier_name} (supplier_id:${hdr.supplier_id})`);

    const narration = `Tank Invoice ${hdr.invoice_number || invoiceId} | ${hdr.supplier_name} | ${event_date}`;
    const journalLines = [];
    let totalCr = 0;

    // All charges (VAT, ADDITIONAL_VAT, DELIVERY_CHARGE, ...) per line — folded into that line's purchase amount
    const chargeRows = await query(`
        SELECT c.invoice_dtl_id, SUM(c.charge_amount) AS charge_amount
        FROM t_tank_invoice_charges c
        JOIN t_tank_invoice_dtl d ON d.id = c.invoice_dtl_id
        WHERE d.invoice_id = :invoiceId
          AND c.charge_amount > 0
        GROUP BY c.invoice_dtl_id
    `, { replacements: { invoiceId }, type: QueryTypes.SELECT });
    const chargesByDtl = new Map(chargeRows.map(r => [r.invoice_dtl_id, parseFloat(r.charge_amount)]));

    // Product purchase lines
    const dtlRows = await query(`
        SELECT
            d.id AS dtl_id,
            d.product_id,
            p.product_name,
            d.total_line_amount
        FROM t_tank_invoice_dtl d
        JOIN m_product p ON p.product_id = d.product_id
        WHERE d.invoice_id = :invoiceId
          AND d.total_line_amount > 0
    `, { replacements: { invoiceId }, type: QueryTypes.SELECT });

    for (const dtl of dtlRows) {
        const chargeAmt = chargesByDtl.get(dtl.dtl_id) || 0;
        const lineAmt   = parseFloat(dtl.total_line_amount) + chargeAmt;
        totalCr        += lineAmt;

        const purchaseLedgerId = await resolveProductLedger(location_code, dtl.product_id, 'PURCHASE');
        if (!purchaseLedgerId) throw new Error(`PURCHASE ledger not configured for product ${dtl.product_name} (id:${dtl.product_id})`);

        const chargeNote = chargeAmt > 0 ? ` (incl. charges ₹${chargeAmt.toFixed(2)})` : '';
        journalLines.push({
            ledger_id:  purchaseLedgerId,
            dr_amount:  lineAmt,
            cr_amount:  0,
            narration:  `${dtl.product_name} | ₹${lineAmt.toFixed(2)}${chargeNote} | ${narration}`
        });
    }

    if (!journalLines.length) throw new Error(`Tank invoice id=${invoiceId} has no product lines or charges to journal`);

    // Supplier CR — sum of all DR lines (guarantees balance regardless of header rounding)
    journalLines.push({ ledger_id: supplierLedgerId, dr_amount: 0, cr_amount: totalCr, narration });

    const vid = await createVoucher({
        locationCode: location_code,
        fyId:         fy_id,
        voucherType:  'PURCHASE',
        voucherDate:  event_date,
        sourceType:   'TANK_INVOICE',
        sourceId:     invoiceId,
        narration,
        lines:        journalLines,
        postedBy:     processedBy
    });

    await markEventProcessed(event.event_id, vid, processedBy);
    return { voucherCount: 1 };
}

// ─── CASHFLOW_TXN Handler ─────────────────────────────────────────────────────
// Runs for every cashflow-close line, calc_flag='Y' (system-generated rollups
// like Collection/Balance B/F/2T Oil) and calc_flag='N' (manually typed) alike
// — calc_flag is a data-source signal only, not a GL gate; whether a given
// cashflow type actually posts is decided per-type below via resolveStaticLedger,
// same mechanism as BANK_TXN. Direction comes straight off
// t_cashflow_transaction.entry_type (resolved before processing time by the
// account-head trigger, or by the entry UI once that ships). Ledger resolution
// goes through the Account Head's name -> resolveStaticLedger -> gl_static_ledger_map,
// same as BANK_TXN. The engine never joins m_ledger_rules or m_account_heads for
// direction — allowed_entry_type there is a data-entry-time constraint, not a
// per-row fact.

async function processCashflowTxnEvent(event, processedBy) {
    const { location_code, fy_id, source_id: transactionId, event_date } = event;

    const rows = await query(`
        SELECT tct.transaction_id, tct.type, tct.description, tct.amount, tct.calc_flag,
               tct.entry_type, mah.account_head_name
        FROM t_cashflow_transaction tct
        LEFT JOIN m_account_heads mah ON mah.account_head_id = tct.account_head_id
        WHERE tct.transaction_id = :transactionId
    `, { replacements: { transactionId }, type: QueryTypes.SELECT });

    if (!rows.length) throw new Error(`Cashflow transaction not found: transaction_id=${transactionId}`);
    const row = rows[0];

    const amount = parseFloat(row.amount || 0);
    if (amount <= 0) {
        await markEventProcessed(event.event_id, null, processedBy);
        return { voucherCount: 0 };
    }

    if (row.entry_type !== 'CREDIT' && row.entry_type !== 'DEBIT') {
        throw new Error(`Cashflow transaction ${transactionId} (type '${row.type}') has no entry_type set — cannot determine direction`);
    }
    const tag = row.entry_type === 'CREDIT' ? 'IN' : 'OUT';

    const cashLedgerId = await resolveCashLedger(location_code);
    if (!cashLedgerId) throw new Error(`Cash-in-Hand ledger not found for location ${location_code}`);

    const staticLedgerName = row.account_head_name || row.type;
    const { treatment, ledgerId: counterLedgerId, isContra } =
        await resolveStaticLedger(location_code, staticLedgerName, true, 'Unclassified Cashflow');

    if (treatment === 'SKIP') {
        await markEventProcessed(event.event_id, null, processedBy);
        return { voucherCount: 0 };
    }

    const narration = `${row.type}${row.description ? ' | ' + row.description : ''} | ₹${amount.toFixed(2)} | ${event_date}`;
    const voucherType = isContra ? 'CONTRA' : 'JOURNAL';

    const lines = tag === 'OUT'
        ? [ { ledger_id: counterLedgerId, dr_amount: amount, cr_amount: 0,      narration },
            { ledger_id: cashLedgerId,    dr_amount: 0,      cr_amount: amount, narration } ]
        : [ { ledger_id: cashLedgerId,    dr_amount: amount, cr_amount: 0,      narration },
            { ledger_id: counterLedgerId, dr_amount: 0,      cr_amount: amount, narration } ];

    const vid = await createVoucher({
        locationCode: location_code,
        fyId:         fy_id,
        voucherType,
        voucherDate:  event_date,
        sourceType:   'CASHFLOW_TXN',
        sourceId:     transactionId,
        narration,
        lines,
        postedBy:     processedBy
    });

    await markEventProcessed(event.event_id, vid, processedBy);
    return { voucherCount: 1 };
}

// ─── ADJUSTMENT Handler ───────────────────────────────────────────────────────
// t_adjustments carries its own debit_amount/credit_amount — the "counterpart"
// side (customer/vendor/bank) resolves via external_source, the "type" side
// resolves via adjustment_type (see resolveAdjustmentTypeLedger). Two-line
// voucher, direction taken straight from whichever amount column is set.

async function processAdjustmentEvent(event, processedBy) {
    const { location_code, fy_id, source_id: adjustmentId, event_date } = event;

    const rows = await query(`
        SELECT adjustment_id, description, external_id, external_source, ledger_name,
               debit_amount, credit_amount, adjustment_type, status, reference_no, source_table
        FROM t_adjustments
        WHERE adjustment_id = :adjustmentId
    `, { replacements: { adjustmentId }, type: QueryTypes.SELECT });

    if (!rows.length) throw new Error(`Adjustment not found: adjustment_id=${adjustmentId}`);
    const row = rows[0];

    // Bank refund to a customer: the BANK_TXN voucher already posts it (#515)
    if (row.status !== 'ACTIVE' || row.source_table === 'BANK_TXN') {
        await markEventProcessed(event.event_id, null, processedBy);
        return { voucherCount: 0 };
    }

    const debitAmt  = parseFloat(row.debit_amount  || 0);
    const creditAmt = parseFloat(row.credit_amount || 0);
    const amount    = debitAmt > 0 ? debitAmt : creditAmt;

    if (amount <= 0) {
        await markEventProcessed(event.event_id, null, processedBy);
        return { voucherCount: 0 };
    }

    const counterLedgerId = await resolveAdjustmentCounterpartLedger(row, location_code);
    const typeLedgerId    = await resolveAdjustmentTypeLedger(row.adjustment_type, location_code, row.reference_no);

    const narration = `Adjustment #${adjustmentId}${row.description ? ' | ' + row.description : ''} | ₹${amount.toFixed(2)} | ${event_date}`;

    // debit_amount set → counterpart is DR, type ledger is CR. credit_amount set → reverse.
    const lines = debitAmt > 0
        ? [ { ledger_id: counterLedgerId, dr_amount: amount, cr_amount: 0,      narration },
            { ledger_id: typeLedgerId,    dr_amount: 0,      cr_amount: amount, narration } ]
        : [ { ledger_id: typeLedgerId,    dr_amount: amount, cr_amount: 0,      narration },
            { ledger_id: counterLedgerId, dr_amount: 0,      cr_amount: amount, narration } ];

    const vid = await createVoucher({
        locationCode: location_code,
        fyId:         fy_id,
        voucherType:  'JOURNAL',
        voucherDate:  event_date,
        sourceType:   'ADJUSTMENT',
        sourceId:     adjustmentId,
        narration,
        lines,
        postedBy:     processedBy
    });

    await markEventProcessed(event.event_id, vid, processedBy);
    return { voucherCount: 1 };
}

// ─── CREDIT_RECEIPT Handler ───────────────────────────────────────────────────
// One voucher per credit-customer receipt in t_receipts. The customer side is
// always a CR to the customer's own ledger; the DR side depends on how the
// money came in:
//   digital_creditlist_id set -> the digital vendor (Paytm, fleet card, ...),
//                                whose later bank settlement credits it back
//   receipt_type 'Cash'       -> Cash-in-Hand (the cashflow "Cash Receipt"
//                                line is SKIP in gl_static_ledger_map, so
//                                this is the only place cash receipts post)
// Everything else posts nothing here: bank-type receipts (Cheque, RTGS/NEFT,
// Bank Deposit, or anything with source_txn_id) are journaled from the linked
// BANK_TXN, and 'others' has no known DR side.

async function processCreditReceiptEvent(event, processedBy) {
    const { location_code, fy_id, source_id: receiptId, event_date } = event;

    const rows = await query(`
        SELECT tr.treceipt_id, tr.receipt_no, tr.receipt_type, tr.amount,
               tr.creditlist_id, tr.digital_creditlist_id, tr.source_txn_id, tr.source_split_id,
               cl.Company_Name  AS customer_name,
               dcl.Company_Name AS vendor_name
        FROM t_receipts tr
        JOIN m_credit_list cl       ON cl.creditlist_id  = tr.creditlist_id
        LEFT JOIN m_credit_list dcl ON dcl.creditlist_id = tr.digital_creditlist_id
        WHERE tr.treceipt_id = :receiptId
    `, { replacements: { receiptId }, type: QueryTypes.SELECT });

    if (!rows.length) throw new Error(`Receipt not found: treceipt_id=${receiptId}`);
    const row = rows[0];

    const amount = Math.round(parseFloat(row.amount || 0) * 100) / 100;
    const isCash    = (row.receipt_type || '').toLowerCase() === 'cash';
    const isDigital = !!row.digital_creditlist_id;
    const fromBank  = !!row.source_txn_id || !!row.source_split_id;

    if (amount <= 0 || fromBank || (!isCash && !isDigital)) {
        await markEventProcessed(event.event_id, null, processedBy);
        return { voucherCount: 0 };
    }

    const customerLedgerId = await resolveLedger(location_code, 'CREDIT', row.creditlist_id);
    if (!customerLedgerId) throw new Error(`CREDIT GL ledger not found for creditlist_id=${row.creditlist_id} (${row.customer_name}, receipt no ${row.receipt_no})`);

    let drLedgerId;
    if (isDigital) {
        drLedgerId = await resolveLedger(location_code, 'CREDIT', row.digital_creditlist_id);
        if (!drLedgerId) throw new Error(`Digital vendor GL ledger not found for creditlist_id=${row.digital_creditlist_id} (${row.vendor_name}, receipt no ${row.receipt_no})`);
    } else {
        drLedgerId = await resolveCashLedger(location_code);
        if (!drLedgerId) throw new Error(`Cash-in-Hand ledger not found for location ${location_code}`);
    }

    const narration = `Receipt No ${row.receipt_no} | ${row.customer_name}` +
        (isDigital ? ` via ${row.vendor_name}` : ' | Cash') + ` | ₹${amount.toFixed(2)} | ${event_date}`;

    const vid = await createVoucher({
        locationCode: location_code,
        fyId:         fy_id,
        voucherType:  isDigital ? 'JOURNAL' : 'RECEIPT',
        voucherDate:  event_date,
        sourceType:   'CREDIT_RECEIPT',
        sourceId:     receiptId,
        narration,
        lines: [
            { ledger_id: drLedgerId,       dr_amount: amount, cr_amount: 0,      narration },
            { ledger_id: customerLedgerId, dr_amount: 0,      cr_amount: amount, narration }
        ],
        postedBy:     processedBy
    });

    await markEventProcessed(event.event_id, vid, processedBy);
    return { voucherCount: 1 };
}

// ─── RENTAL_INVOICE Handler ───────────────────────────────────────────────────
// Tenant DR (total - TDS) + TDS Receivable DR (TDS) → Rent Received CR (taxable)
// + Output CGST CR + Output SGST CR. Only FINAL invoices post; an invoice cancelled
// before its CREATE event was processed is marked processed with no voucher.

async function processRentalInvoiceEvent(event, processedBy) {
    const { location_code, fy_id, source_id: invoiceId, event_date } = event;

    const rows = await query(`
        SELECT ri.invoice_id, ri.invoice_no, ri.status, ri.description, ri.tenant_name,
               ri.taxable_value, ri.cgst_amount, ri.sgst_amount, ri.total_amount, ri.tds_amount,
               t.ledger_id AS tenant_ledger_id, t.tenant_name AS master_name,
               s.income_ledger_id, s.tds_ledger_id
        FROM t_rental_invoice ri
        JOIN m_rental_tenant t   ON t.tenant_id     = ri.tenant_id
        JOIN m_rental_settings s ON s.location_code = ri.location_code
        WHERE ri.invoice_id = :invoiceId
    `, { replacements: { invoiceId }, type: QueryTypes.SELECT });

    if (!rows.length) throw new Error(`Rental invoice not found: invoice_id=${invoiceId}`);
    const row = rows[0];

    if (row.status !== 'FINAL') {
        await markEventProcessed(event.event_id, null, processedBy);
        return { voucherCount: 0 };
    }

    const tenantName = row.tenant_name || row.master_name;
    if (!row.tenant_ledger_id) throw new Error(`GL ledger not linked for tenant ${tenantName}`);
    if (!row.income_ledger_id) throw new Error(`Rent income ledger not set in m_rental_settings for ${location_code}`);

    const total = parseFloat(row.total_amount);
    const cgst  = parseFloat(row.cgst_amount || 0);
    const sgst  = parseFloat(row.sgst_amount || 0);
    const tds   = parseFloat(row.tds_amount || 0);
    const base  = total - cgst - sgst;
    const narration = `Rent Invoice ${row.invoice_no} | ${tenantName} | ${row.description} | ₹${total.toFixed(2)}`;

    const lines = [{ ledger_id: row.tenant_ledger_id, dr_amount: total - tds, cr_amount: 0, narration }];
    if (tds > 0) {
        if (!row.tds_ledger_id) throw new Error(`TDS Receivable ledger not set in m_rental_settings for ${location_code}`);
        lines.push({ ledger_id: row.tds_ledger_id, dr_amount: tds, cr_amount: 0, narration });
    }
    lines.push({ ledger_id: row.income_ledger_id, dr_amount: 0, cr_amount: base, narration });

    if (cgst > 0) {
        const cgstLedger = await resolveLedgerByName(location_code, 'OUTPUT CGST');
        if (!cgstLedger) throw new Error(`OUTPUT CGST ledger not found for ${location_code}`);
        lines.push({ ledger_id: cgstLedger.ledger_id, dr_amount: 0, cr_amount: cgst, narration });
    }
    if (sgst > 0) {
        const sgstLedger = await resolveLedgerByName(location_code, 'OUTPUT SGST');
        if (!sgstLedger) throw new Error(`OUTPUT SGST ledger not found for ${location_code}`);
        lines.push({ ledger_id: sgstLedger.ledger_id, dr_amount: 0, cr_amount: sgst, narration });
    }

    for (const line of lines) {
        line.dr_amount = Math.round(line.dr_amount * 100) / 100;
        line.cr_amount = Math.round(line.cr_amount * 100) / 100;
    }

    const vid = await createVoucher({
        locationCode: location_code,
        fyId:         fy_id,
        voucherType:  'SALES',
        voucherDate:  event_date,
        sourceType:   'RENTAL_INVOICE',
        sourceId:     invoiceId,
        narration,
        lines,
        postedBy:     processedBy
    });

    await markEventProcessed(event.event_id, vid, processedBy);
    return { voucherCount: 1 };
}

// ─── TT_INVOICE Handler ───────────────────────────────────────────────────────
// Oil-co TT debtor DR (taxable - TDS) + TDS Receivable DR (TDS) → TT freight income CR (taxable).
// A toll bill (BPCL DOC YB, no TDS) credits the vendor's toll ledger instead, if one is set.
// GST is under reverse charge (the oil company pays it), so it is not in the dealer's books.

async function processTtInvoiceEvent(event, processedBy) {
    const { location_code, fy_id, source_id: invoiceId, event_date } = event;

    const rows = await query(`
        SELECT ti.bill_no, ti.bill_type, ti.taxable_value, ti.tds_amount, ti.net_receivable, ti.trip_count, ti.total_kl,
               ti.vehicles, ti.period_from, ti.period_to,
               v.oil_company, v.debtor_ledger_id, v.tds_ledger_id,
               CASE WHEN ti.bill_type = 'TOLL' THEN COALESCE(v.toll_ledger_id, v.income_ledger_id)
                    ELSE v.income_ledger_id END AS income_ledger_id
        FROM t_tt_invoice ti
        JOIN m_tt_vendor v ON v.vendor_id = ti.vendor_id
        WHERE ti.invoice_id = :invoiceId
    `, { replacements: { invoiceId }, type: QueryTypes.SELECT });

    if (!rows.length) throw new Error(`Tank truck freight bill not found: invoice_id=${invoiceId}`);
    const row = rows[0];
    if (!row.debtor_ledger_id) throw new Error(`Debtor ledger not set for the ${row.oil_company} transporter at ${location_code} (Tank Truck Master)`);
    if (!row.income_ledger_id) throw new Error(`Freight income ledger not set for the ${row.oil_company} transporter at ${location_code} (Tank Truck Master)`);

    const taxable = Math.round(parseFloat(row.taxable_value) * 100) / 100;
    const tds = Math.round(parseFloat(row.tds_amount || 0) * 100) / 100;
    const fmt = (d) => d ? String(d instanceof Date ? d.toISOString() : d).substring(0, 10) : '';
    const narration = `TT ${row.bill_type === 'TOLL' ? 'toll' : 'freight'} bill ${row.bill_no} | ${row.oil_company} | ${row.vehicles || ''} | ` +
        `${row.trip_count} trips ${fmt(row.period_from)} to ${fmt(row.period_to)} | ₹${taxable.toFixed(2)}`;

    const lines = [{ ledger_id: row.debtor_ledger_id, dr_amount: Math.round((taxable - tds) * 100) / 100, cr_amount: 0, narration }];
    if (tds > 0) {
        if (!row.tds_ledger_id) throw new Error(`TDS Receivable ledger not set for the ${row.oil_company} transporter at ${location_code} (Tank Truck Master)`);
        lines.push({ ledger_id: row.tds_ledger_id, dr_amount: tds, cr_amount: 0, narration });
    }
    lines.push({ ledger_id: row.income_ledger_id, dr_amount: 0, cr_amount: taxable, narration });

    const vid = await createVoucher({
        locationCode: location_code,
        fyId:         fy_id,
        voucherType:  'SALES',
        voucherDate:  event_date,
        sourceType:   'TT_INVOICE',
        sourceId:     invoiceId,
        narration,
        lines,
        postedBy:     processedBy
    });

    await markEventProcessed(event.event_id, vid, processedBy);
    return { voucherCount: 1 };
}

// ─── TT_CARD_STATEMENT Handler ────────────────────────────────────────────────
// One XTRAPOWER monthly statement. Loyalty is in points (points_per_rupee, 100 = Rs 1); the
// LOYALTY_REDEEM rows are the points side of a points-to-card credit and are not booked again.

async function processTtCardStatementEvent(event, processedBy) {
    const { location_code, fy_id, source_id: statementId } = event;

    const heads = await query(`
        SELECT cs.statement_id, cs.period_from, cs.period_to, c.customer_id, c.program, c.points_per_rupee,
               c.wallet_ledger_id, c.points_ledger_id, c.diesel_ledger_id, c.loyalty_income_ledger_id, c.tds_ledger_id,
               v.oil_company, v.debtor_ledger_id
        FROM t_tt_card_statement cs
        JOIN m_tt_fleet_card c ON c.card_id = cs.card_id
        LEFT JOIN m_tt_vendor v ON v.vendor_id = c.vendor_id
        WHERE cs.statement_id = :statementId
    `, { replacements: { statementId }, type: QueryTypes.SELECT });
    if (!heads.length) throw new Error(`Fleet card statement not found: statement_id=${statementId}`);
    const h = heads[0];
    const txns = await query(`
        SELECT kind, txn_date, txn_ref, merchant, vehicle_no, product, amount, rupees
        FROM t_tt_card_txn WHERE statement_id = :statementId ORDER BY sno
    `, { replacements: { statementId }, type: QueryTypes.SELECT });

    const need = (id, what) => { if (!id) throw new Error(`${what} ledger not set for fleet card ${h.customer_id} at ${location_code} (Tank Truck Master > Fleet Cards)`); return id; };
    const r2v = (n) => Math.round(parseFloat(n || 0) * 100) / 100;
    const ymd = (d) => String(d instanceof Date ? d.toISOString() : d).substring(0, 10);
    // SmartFleet statements carry no loyalty rows (Petromiles are kept as points only), so only
    // recharges and diesel post for them
    const card = `Fleet card ${h.customer_id}`;
    let count = 0, lastVid = null;
    const post = async (date, narration, lines) => {
        lastVid = await createVoucher({
            locationCode: location_code, fyId: fy_id, voucherType: 'JOURNAL', voucherDate: ymd(date),
            sourceType: 'TT_CARD_STATEMENT', sourceId: statementId, narration, lines, postedBy: processedBy
        });
        count++;
    };

    for (const t of txns) {
        const amt = r2v(t.amount);
        if (!amt) continue;
        if (t.kind === 'RECHARGE') {
            if (!h.debtor_ledger_id) throw new Error(`Fleet card ${h.customer_id} is not linked to an oil company vendor with a debtor ledger (Tank Truck Master > Fleet Cards)`);
            const n = `${card} recharge ${t.txn_ref || ''} by ${t.merchant || h.oil_company} | TT freight paid onto card | ₹${amt.toFixed(2)}`;
            await post(t.txn_date, n, [
                { ledger_id: need(h.wallet_ledger_id, 'Card'), dr_amount: amt, cr_amount: 0, narration: n },
                { ledger_id: h.debtor_ledger_id, dr_amount: 0, cr_amount: amt, narration: n }
            ]);
        } else if (t.kind === 'SALE' || t.kind === 'SALE_COMPLETE' || t.kind === 'REVERSAL') {
            const n = `${card} ${t.kind === 'REVERSAL' ? 'reversal' : 'diesel'} ${t.vehicle_no || ''} at ${t.merchant || ''} | ${t.product || ''} | ₹${amt.toFixed(2)}`;
            const diesel = need(h.diesel_ledger_id, 'Diesel'), wallet = need(h.wallet_ledger_id, 'Card');
            const [dr, cr] = t.kind === 'REVERSAL' ? [wallet, diesel] : [diesel, wallet];
            await post(t.txn_date, n, [
                { ledger_id: dr, dr_amount: amt, cr_amount: 0, narration: n },
                { ledger_id: cr, dr_amount: 0, cr_amount: amt, narration: n }
            ]);
        } else if (t.kind === 'POINTS_TO_CARD') {
            const n = `${card} loyalty points turned into card money | ₹${amt.toFixed(2)}`;
            await post(t.txn_date, n, [
                { ledger_id: need(h.wallet_ledger_id, 'Card'), dr_amount: amt, cr_amount: 0, narration: n },
                { ledger_id: need(h.points_ledger_id, 'Loyalty points'), dr_amount: 0, cr_amount: amt, narration: n }
            ]);
        }
    }

    // Loyalty for the month: awards as income, IOCL's TDS on them to TDS Receivable. Points are
    // added up first and converted once, so the rupees match the statement's summary line.
    const ppr = parseFloat(h.points_per_rupee) || 100;
    const pts = (kind) => r2v(txns.filter(t => t.kind === kind).reduce((s, t) => s + parseFloat(t.amount || 0), 0) / ppr);
    const award = pts('LOYALTY_AWARD'), tds = pts('LOYALTY_TDS'), expiry = pts('LOYALTY_EXPIRY');
    if (award || tds || expiry) {
        const points = need(h.points_ledger_id, 'Loyalty points');
        const n = `${card} loyalty ${ymd(h.period_from)} to ${ymd(h.period_to)} | award ₹${award.toFixed(2)} | TDS ₹${tds.toFixed(2)}` +
            (expiry ? ` | expired ₹${expiry.toFixed(2)}` : '');
        const lines = [];
        if (award) {
            lines.push({ ledger_id: points, dr_amount: award, cr_amount: 0, narration: n });
            lines.push({ ledger_id: need(h.loyalty_income_ledger_id, 'Loyalty income'), dr_amount: 0, cr_amount: award, narration: n });
        }
        if (tds) {
            lines.push({ ledger_id: need(h.tds_ledger_id, 'TDS'), dr_amount: tds, cr_amount: 0, narration: n });
            lines.push({ ledger_id: points, dr_amount: 0, cr_amount: tds, narration: n });
        }
        if (expiry) {
            lines.push({ ledger_id: need(h.loyalty_income_ledger_id, 'Loyalty income'), dr_amount: expiry, cr_amount: 0, narration: n });
            lines.push({ ledger_id: points, dr_amount: 0, cr_amount: expiry, narration: n });
        }
        await post(h.period_to, n, lines);
    }

    await markEventProcessed(event.event_id, lastVid, processedBy);
    return { voucherCount: count };
}

async function resolveAdjustmentCounterpartLedger(row, locationCode) {
    const src = (row.external_source || '').toUpperCase();

    if (src === 'CUSTOMER' || src === 'DIGITAL_VENDOR') {
        const id = await resolveLedger(locationCode, 'CREDIT', row.external_id);
        if (!id) throw new Error(`CREDIT GL ledger not found for ${src.toLowerCase()} creditlist_id=${row.external_id} (adjustment_id:${row.adjustment_id})`);
        return id;
    }
    if (src === 'SUPPLIER') {
        const id = await resolveLedger(locationCode, 'SUPPLIER', row.external_id);
        if (!id) throw new Error(`SUPPLIER GL ledger not found for supplier_id=${row.external_id} (adjustment_id:${row.adjustment_id})`);
        return id;
    }
    if (src === 'BANK') {
        const id = await resolveLedger(locationCode, 'BANK', row.external_id);
        if (!id) throw new Error(`BANK GL ledger not found for bank_id=${row.external_id} (adjustment_id:${row.adjustment_id})`);
        return id;
    }
    if (src === 'EXPENSE') {
        if (!row.ledger_name) throw new Error(`Adjustment id=${row.adjustment_id} has external_source=EXPENSE but no ledger_name set`);
        const info = await resolveLedgerByName(locationCode, row.ledger_name);
        if (!info) throw new Error(`GL ledger '${row.ledger_name}' not found for location ${locationCode} (adjustment_id:${row.adjustment_id})`);
        return info.ledger_id;
    }
    throw new Error(`Cannot resolve adjustment counterpart: external_source='${row.external_source}' (adjustment_id:${row.adjustment_id})`);
}

// adjustment_type=201 ("Opening Balance Entry") always goes to the dedicated
// equity ledger, off the P&L. Every other type resolves by its own m_lookup
// description (matches the ADJUSTMENT_TYPE lookup name to a same-named
// ledger — e.g. 205 "Digital Vendor Charges", 207 "POS Rental Charges").
// adjustment_type='REVERSAL' (adjustments-dao createReversalEntry) posts against
// the same ledger as the entry it reverses, found via reference_no 'REV-<id>';
// otherwise the reversal would leave the original expense/income in place and
// park the offset in General Adjustment.
// Anything that can't resolve falls back to "General Adjustment" — never blocks.
async function resolveAdjustmentTypeLedger(adjustmentType, locationCode, referenceNo) {
    if (adjustmentType === 'REVERSAL') {
        const m = /^REV-(\d+)$/.exec(referenceNo || '');
        if (m) {
            const orig = await query(`
                SELECT adjustment_type FROM t_adjustments WHERE adjustment_id = :originalId
            `, { replacements: { originalId: parseInt(m[1], 10) }, type: QueryTypes.SELECT });

            if (orig.length && orig[0].adjustment_type !== 'REVERSAL') {
                return resolveAdjustmentTypeLedger(orig[0].adjustment_type, locationCode);
            }
        }
    } else if (adjustmentType === '201') {
        const info = await resolveLedgerByName(locationCode, 'Opening Balance Equity');
        if (info) return info.ledger_id;
    } else if (/^\d+$/.test(adjustmentType)) {
        const lookupRows = await query(`
            SELECT description FROM m_lookup WHERE lookup_type = 'ADJUSTMENT_TYPE' AND lookup_id = :adjustmentType LIMIT 1
        `, { replacements: { adjustmentType }, type: QueryTypes.SELECT });

        if (lookupRows.length) {
            const info = await resolveLedgerByName(locationCode, lookupRows[0].description);
            if (info) return info.ledger_id;
        }
    }

    const fallback = await resolveLedgerByName(locationCode, 'General Adjustment');
    if (!fallback) throw new Error(`No 'General Adjustment' ledger set up for location ${locationCode} — run db/migrations/gl-cashflow-adjustments-triggers.sql`);
    return fallback.ledger_id;
}

// Derives the Tally voucher type from bank transaction context.
//   CONTRA  — inter-bank transfer (external_source='Bank', debit/paying side)
//   PAYMENT — money leaves the bank (bank is CR side)
//   RECEIPT — money enters the bank (bank is DR side)
//   JOURNAL — oil company SOA entries (supplier account adjustments)
function deriveBankVoucherType(txn, bankIsDr) {
    if (txn.is_oil_company === 'Y') return 'JOURNAL';
    if (txn.external_source?.toLowerCase() === 'bank') return 'CONTRA';
    return bankIsDr ? 'RECEIPT' : 'PAYMENT';
}

// Returns counterpart ledger_id, or null if the event was already marked PROCESSED (skip).
// Throws on unresolvable ledger.
// Employee bank lines/splits carry ledger_name "<purpose> - <name> [<code>]"
// (fn_employee_bank_ledger_name). They post through the purpose's Static
// mapping - the same Account Head the Day Close salary lines use - so one GL
// Control mapping covers cash and bank alike.
const EMPLOYEE_BANK_PURPOSES = ['Salary Advance Recovery', 'Salary Advance', 'Salary Payout'];
function employeeBankPurpose(ledgerName) {
    const purpose = EMPLOYEE_BANK_PURPOSES.find(p => (ledgerName || '').startsWith(p + ' - '));
    if (!purpose) throw new Error(`Cannot resolve employee bank purpose from ledger_name='${ledgerName}'`);
    return purpose;
}

async function resolveCounterpartLedger(txn, locationCode, eventId, processedBy) {
    const { external_id, ledger_name } = txn;
    const external_source = txn.external_source ? txn.external_source.toLowerCase() : null;

    if (external_source === 'static' || (!external_source && ledger_name)) {
        const { treatment, ledgerId } = await resolveStaticLedger(locationCode, ledger_name);
        if (treatment === 'SKIP') {
            await markEventProcessed(eventId, null, processedBy);
            return null;
        }
        return ledgerId;
    }

    if (external_source === 'credit') {
        // external_id=0 means unlinked placeholder (e.g. IOCL SOA 'Others') — skip
        if (!external_id) {
            await markEventProcessed(eventId, null, processedBy);
            return null;
        }
        const id = await resolveLedger(locationCode, 'CREDIT', external_id);
        if (!id) throw new Error(`CREDIT GL ledger not found for creditlist_id=${external_id}`);
        return id;
    }

    if (external_source === 'supplier') {
        const id = await resolveLedger(locationCode, 'SUPPLIER', external_id);
        if (!id) throw new Error(`SUPPLIER GL ledger not found for supplier_id=${external_id}`);
        return id;
    }

    if (external_source === 'employee') {
        const { treatment, ledgerId } = await resolveStaticLedger(locationCode, employeeBankPurpose(ledger_name));
        if (treatment === 'SKIP') {
            await markEventProcessed(eventId, null, processedBy);
            return null;
        }
        return ledgerId;
    }

    if (external_source === 'bank') {
        // Debit-side of a real-bank contra (credit side was already skipped above)
        const id = await resolveLedger(locationCode, 'BANK', external_id);
        if (!id) throw new Error(`BANK GL ledger not found for contra bank_id=${external_id}`);
        return id;
    }

    throw new Error(`Cannot resolve counterpart ledger: external_source='${txn.external_source}', external_id=${external_id}, ledger_name='${ledger_name}'`);
}

async function buildSplitLines(tBankId, bankLedgerId, bankIsDr, txnAmount, narration, locationCode) {
    const splits = await query(`
        SELECT split_id, amount, ledger_name, external_id, external_source, remarks
        FROM t_bank_transaction_splits
        WHERE t_bank_id = :tBankId
        ORDER BY split_id
    `, { replacements: { tBankId }, type: QueryTypes.SELECT });

    if (!splits.length) throw new Error(`Split transaction t_bank_id=${tBankId} has no split rows`);

    const lines = [];
    // Bank line covers the total
    lines.push(bankIsDr
        ? { ledger_id: bankLedgerId, dr_amount: txnAmount, cr_amount: 0,         narration }
        : { ledger_id: bankLedgerId, dr_amount: 0,         cr_amount: txnAmount, narration }
    );

    for (const split of splits) {
        const splitAmt = parseFloat(split.amount);
        const splitNarration = split.remarks || narration;
        const counterLedgerId = await resolveSplitCounterLedger(split, locationCode);
        lines.push(bankIsDr
            ? { ledger_id: counterLedgerId, dr_amount: 0,        cr_amount: splitAmt, narration: splitNarration }
            : { ledger_id: counterLedgerId, dr_amount: splitAmt, cr_amount: 0,        narration: splitNarration }
        );
    }

    return lines;
}

async function resolveSplitCounterLedger(split, locationCode) {
    const { external_source, external_id, ledger_name, split_id } = split;
    const errCtx = `split_id=${split_id}`;

    if (external_source === 'Static') {
        // allowSkip=false — a split leg is one piece of a multi-line voucher that
        // must balance against the bank total, so it can never be silently
        // dropped the way a whole (non-split) transaction can; a SKIP-mapped
        // label still lands in Unclassified here instead.
        const { ledgerId } = await resolveStaticLedger(locationCode, ledger_name, false);
        return ledgerId;
    }
    if (external_source === 'Credit') {
        const id = await resolveLedger(locationCode, 'CREDIT', external_id);
        if (!id) throw new Error(`CREDIT GL ledger not found for creditlist_id=${external_id} (${errCtx})`);
        return id;
    }
    if (external_source === 'Supplier') {
        const id = await resolveLedger(locationCode, 'SUPPLIER', external_id);
        if (!id) throw new Error(`SUPPLIER GL ledger not found for supplier_id=${external_id} (${errCtx})`);
        return id;
    }
    if (external_source === 'Bank') {
        const id = await resolveLedger(locationCode, 'BANK', external_id);
        if (!id) throw new Error(`BANK GL ledger not found for bank_id=${external_id} (${errCtx})`);
        return id;
    }
    if (external_source === 'Employee') {
        const { ledgerId } = await resolveStaticLedger(locationCode, employeeBankPurpose(ledger_name), false);
        return ledgerId;
    }
    throw new Error(`Cannot resolve split ledger: source='${external_source}', id=${external_id} (${errCtx})`);
}

function buildTwoLineJournal(bankLedgerId, counterLedgerId, bankIsDr, amount, narration) {
    if (bankIsDr) {
        return [
            { ledger_id: bankLedgerId,    dr_amount: amount, cr_amount: 0,      narration },
            { ledger_id: counterLedgerId, dr_amount: 0,      cr_amount: amount, narration }
        ];
    } else {
        return [
            { ledger_id: counterLedgerId, dr_amount: amount, cr_amount: 0,      narration },
            { ledger_id: bankLedgerId,    dr_amount: 0,      cr_amount: amount, narration }
        ];
    }
}

// ─── Voucher Utilities ────────────────────────────────────────────────────────

async function createVoucher({ locationCode, fyId, voucherType, voucherDate, sourceType, sourceId, narration, lines, postedBy }) {
    const totalDr = lines.reduce((s, l) => s + (l.dr_amount || 0), 0);
    const totalCr = lines.reduce((s, l) => s + (l.cr_amount || 0), 0);
    if (Math.abs(totalDr - totalCr) > 0.005) {
        throw new Error(`Voucher does not balance: DR ${totalDr.toFixed(2)} vs CR ${totalCr.toFixed(2)}`);
    }

    const voucherNo = await generateVoucherNo(locationCode, fyId, voucherType);

    const [voucherId] = await query(`
        INSERT INTO gl_journal_headers
            (location_code, fy_id, voucher_type, voucher_date, voucher_no,
             narration, source_type, source_id, is_reversal, is_exported,
             posted_by, created_by)
        VALUES
            (:locationCode, :fyId, :voucherType, :voucherDate, :voucherNo,
             :narration, :sourceType, :sourceId, 'N', 'N',
             :postedBy, :postedBy)
    `, {
        replacements: { locationCode, fyId, voucherType, voucherDate, voucherNo, narration, sourceType, sourceId, postedBy },
        type: QueryTypes.INSERT
    });

    await insertJournalLines(voucherId, lines, postedBy);

    return voucherId;
}

// All of a voucher's lines in one INSERT, numbered 1..n in the order given.
async function insertJournalLines(voucherId, lines, createdBy) {
    if (!lines.length) return;
    const replacements = { voucherId, createdBy };
    const values = lines.map((line, i) => {
        replacements[`ledgerId${i}`]  = line.ledger_id;
        replacements[`drAmount${i}`]  = line.dr_amount || 0;
        replacements[`crAmount${i}`]  = line.cr_amount || 0;
        replacements[`narration${i}`] = line.narration || null;
        return `(:voucherId, ${i + 1}, :ledgerId${i}, :drAmount${i}, :crAmount${i}, :narration${i}, :createdBy)`;
    });
    await query(`
        INSERT INTO gl_journal_lines
            (voucher_id, line_no, ledger_id, dr_amount, cr_amount, narration, created_by)
        VALUES ${values.join(',\n               ')}
    `, { replacements, type: QueryTypes.INSERT });
}

async function reverseExistingVouchers(locationCode, sourceType, sourceId, reversedBy) {
    const existing = await query(`
        SELECT voucher_id, voucher_type, voucher_date, fy_id, narration
        FROM gl_journal_headers
        WHERE location_code = :locationCode
          AND source_type   = :sourceType
          AND source_id     = :sourceId
          AND is_reversal   = 'N'
    `, {
        replacements: { locationCode, sourceType, sourceId },
        type: QueryTypes.SELECT
    });

    for (const v of existing) {
        const lines = await query(`
            SELECT ledger_id, cr_amount AS dr_amount, dr_amount AS cr_amount
            FROM gl_journal_lines
            WHERE voucher_id = :voucherId
        `, {
            replacements: { voucherId: v.voucher_id },
            type: QueryTypes.SELECT
        });

        const voucherNo = await generateVoucherNo(locationCode, v.fy_id, v.voucher_type);

        const [reversalId] = await query(`
            INSERT INTO gl_journal_headers
                (location_code, fy_id, voucher_type, voucher_date, voucher_no,
                 narration, source_type, source_id, is_reversal, reversal_of_voucher_id,
                 is_exported, posted_by, created_by)
            VALUES
                (:locationCode, :fyId, :voucherType, :voucherDate, :voucherNo,
                 :narration, :sourceType, :sourceId, 'Y', :originalId,
                 'N', :reversedBy, :reversedBy)
        `, {
            replacements: {
                locationCode,
                fyId:        v.fy_id,
                voucherType: v.voucher_type,
                voucherDate: v.voucher_date,
                voucherNo,
                narration:   `REVERSAL of ${v.voucher_type} — ${v.narration || ''}`,
                sourceType,
                sourceId,
                originalId:  v.voucher_id,
                reversedBy
            },
            type: QueryTypes.INSERT
        });

        await insertJournalLines(reversalId, lines, reversedBy);
    }
}

// Reads the highest number once per run and series, then counts up from it.
async function generateVoucherNo(locationCode, fyId, voucherType) {
    const prefix = VOUCHER_PREFIXES[voucherType] || 'JNL';
    const ctx = runContext.getStore();
    const key = `${locationCode}|${fyId}|${voucherType}`;
    let nextNo = ctx ? ctx.voucherNos.get(key) : undefined;
    if (nextNo === undefined) {
        const result = await query(`
            SELECT COALESCE(MAX(
                CAST(SUBSTRING(voucher_no, LOCATE('-', voucher_no) + 1) AS UNSIGNED)
            ), 0) + 1 AS next_no
            FROM gl_journal_headers
            WHERE location_code = :locationCode
              AND fy_id         = :fyId
              AND voucher_type  = :voucherType
              AND voucher_no IS NOT NULL
        `, {
            replacements: { locationCode, fyId, voucherType },
            type: QueryTypes.SELECT
        });
        nextNo = Number(result[0].next_no);
    }
    if (ctx) ctx.voucherNos.set(key, nextNo + 1);
    return `${prefix}-${String(nextNo).padStart(4, '0')}`;
}

// ─── Ledger Resolvers ─────────────────────────────────────────────────────────

async function resolveLedger(locationCode, sourceType, sourceId) {
    return cachedLookup(`ledger|${locationCode}|${sourceType}|${sourceId}`, async () => {
        const rows = await query(`
            SELECT ledger_id FROM gl_ledgers
            WHERE location_code = :locationCode
              AND source_type   = :sourceType
              AND source_id     = :sourceId
            LIMIT 1
        `, {
            replacements: { locationCode, sourceType, sourceId },
            type: QueryTypes.SELECT
        });
        return rows[0] ? rows[0].ledger_id : null;
    });
}

async function resolveProductLedger(locationCode, productId, mapType) {
    return cachedLookup(`product|${locationCode}|${productId}|${mapType}`, async () => {
        const rows = await query(`
            SELECT ledger_id FROM gl_product_ledger_map
            WHERE location_code = :locationCode
              AND product_id    = :productId
              AND map_type      = :mapType
            LIMIT 1
        `, {
            replacements: { locationCode, productId, mapType },
            type: QueryTypes.SELECT
        });
        return rows[0] ? rows[0].ledger_id : null;
    });
}

async function resolveLedgerByName(locationCode, ledgerName) {
    return cachedLookup(`name|${locationCode}|${ledgerName}`, async () => {
        const rows = await query(`
            SELECT l.ledger_id, g.group_name
            FROM gl_ledgers l
            JOIN gl_ledger_groups g ON g.group_id = l.group_id
            WHERE l.location_code = :locationCode
              AND l.ledger_name   = :ledgerName
              AND l.active_flag   = 'Y'
            LIMIT 1
        `, {
            replacements: { locationCode, ledgerName },
            type: QueryTypes.SELECT
        });
        return rows[0] || null;
    });
}

// Resolves a Static (free-text) bank-transaction ledger_name via the explicit
// gl_static_ledger_map — deliberately does NOT match ledger_name against
// gl_ledgers by name. These labels are typed by whoever sets up a bank
// "ledger rule" (a feature that predates the GL engine), so two labels can
// mean the same real ledger, or a label can coincidentally collide with an
// unrelated GL ledger name — exact-name matching would silently post to the
// wrong place with no review. Unmapped/unreviewed labels never block and
// never guess: they land in "Unclassified Bank Transaction" until reviewed.
// allowSkip=false (used for split legs) treats a SKIP-mapped label as
// Unclassified instead, since one leg of a split can't be silently dropped
// without unbalancing the voucher.
//
// Does NOT auto-register an unmapped label into gl_static_ledger_map — that
// used to happen here, but it meant any free-text ledger_name a bank
// transaction happened to carry (including an unlinked customer/supplier
// name — a data-entry gap, not a real Static category) would silently show
// up looking identical to a deliberately-defined Static ledger. The only
// legitimate way into gl_static_ledger_map now is via a real Account Head
// (see AccountHeadsDao.createAccountHead) — an unmapped label here is a
// genuine gap to go fix at the source, not something to paper over.
async function resolveStaticLedger(locationCode, ledgerName, allowSkip = true, fallbackLedgerName = 'Unclassified Bank Transaction') {
    const mapped = await cachedLookup(`static|${locationCode}|${ledgerName}`, async () => {
        const rows = await query(`
            SELECT treatment, gl_ledger_id, bank_id FROM gl_static_ledger_map
            WHERE location_code = :locationCode AND ledger_name = :ledgerName
            LIMIT 1
        `, { replacements: { locationCode, ledgerName }, type: QueryTypes.SELECT });
        return rows[0] || null;
    });
    if (allowSkip && mapped?.treatment === 'SKIP') return { treatment: 'SKIP', ledgerId: null, isContra: false };

    if (mapped?.treatment === 'CONTRA' && mapped.bank_id) {
        const ledgerId = await resolveLedger(locationCode, 'BANK', mapped.bank_id);
        if (!ledgerId) throw new Error(`gl_static_ledger_map for '${ledgerName}' points at bank_id=${mapped.bank_id}, but that bank has no GL ledger`);
        return { treatment: 'CONTRA', ledgerId, isContra: true };
    }

    if (mapped?.treatment === 'POST' && mapped.gl_ledger_id) return { treatment: 'POST', ledgerId: mapped.gl_ledger_id, isContra: false };

    const fallback = await resolveLedgerByName(locationCode, fallbackLedgerName);
    if (!fallback) throw new Error(`No '${fallbackLedgerName}' ledger set up for location ${locationCode} — run db/migrations/gl-static-ledger-map.sql`);
    return { treatment: 'POST', ledgerId: fallback.ledger_id, isContra: false };
}

async function resolveCashLedger(locationCode) {
    return cachedLookup(`cash|${locationCode}`, async () => {
        const rows = await query(`
            SELECT l.ledger_id FROM gl_ledgers l
            JOIN gl_ledger_groups g ON g.group_id = l.group_id
            WHERE l.location_code = :locationCode
              AND g.group_name    = 'Cash-in-Hand'
              AND l.active_flag   = 'Y'
            LIMIT 1
        `, {
            replacements: { locationCode },
            type: QueryTypes.SELECT
        });
        return rows[0] ? rows[0].ledger_id : null;
    });
}

// ─── Shift Gate ───────────────────────────────────────────────────────────────
// Returns a Set of 'YYYY-MM-DD' dates within the range where t_closing rows
// are still in DRAFT status.  Shift-bound event types (CREDIT_SALE, CASH_SALE,
// DAY_BILL) are skipped for these dates — left UNPROCESSED until the shift closes.

async function getOpenShiftDates(locationCode, fromDate, toDate) {
    const rows = await query(`
        SELECT DISTINCT DATE_FORMAT(closing_date, '%Y-%m-%d') AS blocked_date
        FROM t_closing
        WHERE location_code  = :locationCode
          AND closing_date   BETWEEN :fromDate AND :toDate
          AND closing_status = 'DRAFT'
    `, {
        replacements: { locationCode, fromDate, toDate },
        type: QueryTypes.SELECT
    });
    return new Set(rows.map(r => r.blocked_date));
}

async function getOpenBowserDates(locationCode, fromDate, toDate) {
    const rows = await query(`
        SELECT DISTINCT DATE_FORMAT(closing_date, '%Y-%m-%d') AS blocked_date
        FROM t_bowser_closing
        WHERE location_code = :locationCode
          AND closing_date  BETWEEN :fromDate AND :toDate
          AND status        = 'DRAFT'
    `, {
        replacements: { locationCode, fromDate, toDate },
        type: QueryTypes.SELECT
    });
    return new Set(rows.map(r => r.blocked_date));
}

// ─── Event Status Helpers ─────────────────────────────────────────────────────

// Inside a batch the mark waits for the batch's commit (flushProcessedMarks); outside one it is written now.
async function markEventProcessed(eventId, voucherId, processedBy) {
    const ctx = runContext.getStore();
    if (ctx && ctx.transaction) {
        ctx.pendingMarks.push({ eventId, voucherId, processedBy });
        return;
    }
    await query(`
        UPDATE gl_accounting_events
        SET event_status  = 'PROCESSED',
            voucher_id    = :voucherId,
            processed_at  = NOW(),
            processed_by  = :processedBy
        WHERE event_id = :eventId
    `, {
        replacements: { eventId, voucherId, processedBy },
        type: QueryTypes.UPDATE
    });
}

async function markEventError(eventId, errorMessage) {
    await query(`
        UPDATE gl_accounting_events
        SET event_status  = 'ERROR',
            error_message = :errorMessage,
            processed_at  = NOW()
        WHERE event_id = :eventId
    `, {
        replacements: { eventId, errorMessage: String(errorMessage).substring(0, 1000) },
        type: QueryTypes.UPDATE
    });
}
