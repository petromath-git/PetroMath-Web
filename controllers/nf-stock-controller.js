// controllers/nf-stock-controller.js — Lube Room & Rack (tkt #510)
// Purchase invoice -> GRN -> Oil Room -> move -> Display Rack -> sales.
const moment = require('moment');
const dao = require('../dao/nf-stock-dao');
const security = require('../utils/app-security');
const { getLocationConfigValue } = require('../utils/location-config');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const STORE_CODES = Object.keys(dao.STORES);
const MAX_QTY = 100000;

const todayIST = () => moment().utcOffset('+05:30').format('YYYY-MM-DD');
const fmtDate = (d) => (d ? moment(String(d).slice(0, 10), 'YYYY-MM-DD').format('DD-MMM-YYYY').toUpperCase() : '');
const fmtQty = (v) => {
    if (v === null || v === undefined || v === '') return '';
    const n = Math.round(parseFloat(v) * 1000) / 1000;
    return Number.isInteger(n) ? String(n) : n.toFixed(3).replace(/0+$/, '');
};
const isValidDate = (d) => typeof d === 'string' && DATE_RE.test(d) && moment(d, 'YYYY-MM-DD', true).isValid();
const toQty = (v) => {
    if (v === undefined || v === null || String(v).trim() === '') return 0;
    const n = Number(v);
    return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : NaN;
};
const canDelete = (user) => security.isAdminChk(user);   // Manager / Admin / PowerUser / SuperUser

function sendError(res, e, what) {
    if (e instanceof dao.UserError) return res.status(400).json({ success: false, error: e.message });
    console.error(`nf-stock ${what}:`, e);
    return res.status(500).json({ success: false, error: `Could not ${what}. Please try again.` });
}

// Common values for every page
function viewBase(req, title, active) {
    return {
        title, user: req.user, mobileReady: true, active,
        startDate: req.nf.startDate, incharge: req.nf.incharge, today: todayIST(),
        fmtDate, fmtQty, stores: dao.STORES, canDelete: canDelete(req.user),
        messages: req.flash(),
    };
}

async function currentHolder(loc) {
    const last = await dao.getLastConfirmedHandover(loc);
    return last ? { person_id: last.to_person_id, person_name: last.to_person_name, since: last.confirmed_at_str,
        handover_date: last.handover_date_str, closing_id: last.closing_id } : null;
}

module.exports = {
    // Loads the bunk's start date; pages show a "not turned on" note without it
    loadConfig: async (req, res, next) => {
        try {
            const loc = req.user.location_code;
            const start = await getLocationConfigValue(loc, 'NONFUEL_STOCK_START_DATE', '');
            req.nf = {
                startDate: isValidDate(start) ? start : null,
                incharge: await getLocationConfigValue(loc, 'NONFUEL_OIL_ROOM_INCHARGE', ''),
            };
            if (!req.nf.startDate) {
                if (req.method !== 'GET') return res.status(400).json({ success: false, error: 'Lube Room & Rack is not turned on for this bunk.' });
                return res.render('nf-stock/not-enabled', { title: 'Lube Room & Rack', user: req.user, mobileReady: true, messages: req.flash() });
            }
            next();
        } catch (e) { next(e); }
    },

    // ---------------------------------------------------------------
    // Stock position
    // ---------------------------------------------------------------
    getPositionPage: async (req, res, next) => {
        try {
            const loc = req.user.location_code;
            const today = todayIST();
            let asOf = isValidDate(req.query.date) ? req.query.date : today;
            if (asOf > today) asOf = today;
            if (asOf < req.nf.startDate) asOf = req.nf.startDate;
            const [positions, holder] = await Promise.all([
                dao.getPositions(loc, req.nf.startDate, asOf),
                currentHolder(loc),
            ]);
            const showAll = req.query.all === '1';
            const rows = showAll ? positions : positions.filter(p => p.room || p.rack || p.not_received);
            const totals = rows.reduce((t, r) => ({
                room: t.room + r.room, rack: t.rack + r.rack, not_received: t.not_received + (r.not_received || 0),
            }), { room: 0, rack: 0, not_received: 0 });
            res.render('nf-stock/position', {
                ...viewBase(req, 'Lube Room & Rack', 'position'),
                asOf, rows, totals, showAll, holder,
                negatives: rows.filter(r => r.room < 0 || r.rack < 0).length,
            });
        } catch (e) { next(e); }
    },

    // ---------------------------------------------------------------
    // GRN
    // ---------------------------------------------------------------
    getGrnPage: async (req, res, next) => {
        try {
            const loc = req.user.location_code;
            const [invoices, grns] = await Promise.all([
                dao.getInvoicesForGrn(loc, req.nf.startDate),
                dao.getGrnList(loc, req.nf.startDate),
            ]);
            const withStatus = invoices.map(inv => {
                const billed = parseFloat(inv.billed) || 0;
                const shortDamaged = (parseFloat(inv.short_qty) || 0) + (parseFloat(inv.damaged) || 0);
                let status;
                if (Number(inv.grn_count) === 0) status = 'PENDING';
                else if (Number(inv.open_products) > 0) status = 'PARTIAL';
                else status = shortDamaged > 0.0005 ? 'SHORT' : 'RECEIVED';
                return { ...inv, billed, status };
            });
            const filter = ['PENDING', 'PARTIAL', 'SHORT', 'RECEIVED'].includes(req.query.status) ? req.query.status : 'OPEN';
            const shown = withStatus.filter(i => filter === 'OPEN' ? i.status !== 'RECEIVED' : i.status === filter);
            res.render('nf-stock/grn-list', {
                ...viewBase(req, 'Lube Room & Rack', 'grn'),
                invoices: shown, grns, filter,
                counts: withStatus.reduce((c, i) => { c[i.status] = (c[i.status] || 0) + 1; return c; }, {}),
            });
        } catch (e) { next(e); }
    },

    getGrnNewPage: async (req, res, next) => {
        try {
            const loc = req.user.location_code;
            const invoiceId = parseInt(req.query.invoice, 10) || 0;
            const invoice = await dao.getInvoiceHeader(loc, invoiceId);
            if (!invoice) { req.flash('error', 'Invoice not found.'); return res.redirect('/nf-stock/grn'); }
            const [balance, persons] = await Promise.all([
                dao.getInvoiceProductBalance(invoiceId),
                dao.getPersons(loc),
            ]);
            const lines = balance.map(b => {
                const done = (parseFloat(b.received) || 0) + (parseFloat(b.short_qty) || 0) + (parseFloat(b.damaged) || 0);
                return { ...b, left: Math.max(0, Math.round(((parseFloat(b.billed) || 0) - done) * 1000) / 1000) };
            });
            res.render('nf-stock/grn-form', {
                ...viewBase(req, 'Lube Room & Rack', 'grn'),
                invoice, lines, persons,
                blocked: invoice.invoice_date < req.nf.startDate
                    ? `This invoice is dated before ${fmtDate(req.nf.startDate)}, when Oil Room / Rack tracking started. Its stock is already in the opening.`
                    : invoice.closing_status !== 'CLOSED'
                        ? 'Finish (close) the purchase invoice first, so the billed quantities are final.'
                        : (lines.every(l => l.left <= 0) ? 'Everything on this invoice is already accounted for.' : null),
                defaultPersonId: req.user.Person_id,
            });
        } catch (e) { next(e); }
    },

    createGrn: async (req, res) => {
        try {
            const loc = req.user.location_code;
            const b = req.body || {};
            const invoiceId = parseInt(b.lubes_hdr_id, 10) || 0;
            const invoice = await dao.getInvoiceHeader(loc, invoiceId);
            if (!invoice) return res.status(404).json({ success: false, error: 'Invoice not found.' });
            if (invoice.closing_status !== 'CLOSED') return res.status(400).json({ success: false, error: 'Finish (close) the purchase invoice first.' });
            if (invoice.invoice_date < req.nf.startDate) return res.status(400).json({ success: false, error: 'This invoice is dated before Oil Room / Rack tracking started.' });

            const grnDate = b.grn_date;
            if (!isValidDate(grnDate)) return res.status(400).json({ success: false, error: 'Enter the date the goods were received.' });
            if (grnDate > todayIST()) return res.status(400).json({ success: false, error: 'The received date cannot be in the future.' });
            if (grnDate < invoice.invoice_date) return res.status(400).json({ success: false, error: `Goods can't be received before the invoice date (${fmtDate(invoice.invoice_date)}).` });

            const store = STORE_CODES.includes(b.store_code) ? b.store_code : 'OIL_ROOM';
            const persons = await dao.getPersons(loc);
            const receiver = persons.find(p => String(p.person_id) === String(b.received_by_id));
            if (!receiver) return res.status(400).json({ success: false, error: 'Pick who received the goods.' });

            const lines = [];
            for (const l of Array.isArray(b.lines) ? b.lines : []) {
                const line = {
                    product_id: parseInt(l.product_id, 10) || 0,
                    received_qty: toQty(l.received_qty), short_qty: toQty(l.short_qty), damaged_qty: toQty(l.damaged_qty),
                    reason: String(l.reason || '').trim().slice(0, 200),
                };
                for (const k of ['received_qty', 'short_qty', 'damaged_qty']) {
                    if (!Number.isFinite(line[k]) || line[k] < 0 || line[k] > MAX_QTY) {
                        return res.status(400).json({ success: false, error: 'Quantities must be numbers, 0 or more.' });
                    }
                }
                if (line.received_qty + line.short_qty + line.damaged_qty <= 0) continue;
                if ((line.short_qty > 0 || line.damaged_qty > 0) && !line.reason) {
                    return res.status(400).json({ success: false, error: 'Give a reason for every short or damaged quantity.' });
                }
                lines.push(line);
            }
            if (!lines.length) return res.status(400).json({ success: false, error: 'Enter at least one quantity.' });
            if (new Set(lines.map(l => l.product_id)).size !== lines.length) {
                return res.status(400).json({ success: false, error: 'A product appears twice.' });
            }

            const result = await dao.createGrn({
                location_code: loc, lubes_hdr_id: invoiceId, grn_date: grnDate,
                received_by_id: receiver.person_id, received_by_name: receiver.person_name,
                store_code: store, remarks: String(b.remarks || '').trim().slice(0, 500) || null,
                created_by: req.user.User_Name,
            }, lines);
            res.json({ success: true, ...result });
        } catch (e) { sendError(res, e, 'save the GRN'); }
    },

    getGrnView: async (req, res, next) => {
        try {
            const grn = await dao.getGrn(req.user.location_code, parseInt(req.params.id, 10) || 0);
            if (!grn) { req.flash('error', 'GRN not found.'); return res.redirect('/nf-stock/grn'); }
            res.render('nf-stock/grn-view', { ...viewBase(req, 'Lube Room & Rack', 'grn'), grn });
        } catch (e) { next(e); }
    },

    deleteGrn: async (req, res) => {
        try {
            if (!canDelete(req.user)) return res.status(403).json({ success: false, error: 'Only a Manager or Admin can delete a GRN.' });
            const ok = await dao.deleteGrn(req.user.location_code, parseInt(req.params.id, 10) || 0);
            if (!ok) return res.status(404).json({ success: false, error: 'GRN not found.' });
            res.json({ success: true });
        } catch (e) { sendError(res, e, 'delete the GRN'); }
    },

    // ---------------------------------------------------------------
    // Moves
    // ---------------------------------------------------------------
    getMovesPage: async (req, res, next) => {
        try {
            const loc = req.user.location_code;
            const today = todayIST();
            const to = isValidDate(req.query.to) ? req.query.to : today;
            let from = isValidDate(req.query.from) ? req.query.from : moment(today).subtract(6, 'days').format('YYYY-MM-DD');
            if (from < req.nf.startDate) from = req.nf.startDate;
            const [moves, positions, persons] = await Promise.all([
                dao.getMoves(loc, from, to),
                dao.getPositions(loc, req.nf.startDate, today),
                dao.getPersons(loc),
            ]);
            res.render('nf-stock/moves', {
                ...viewBase(req, 'Lube Room & Rack', 'moves'),
                moves, from, to, persons, defaultPersonId: req.user.Person_id,
                products: positions.map(p => ({ product_id: p.product_id, product_name: p.product_name, unit: p.unit, room: p.room, rack: p.rack })),
            });
        } catch (e) { next(e); }
    },

    createMoves: async (req, res) => {
        try {
            const loc = req.user.location_code;
            const b = req.body || {};
            const today = todayIST();
            if (!isValidDate(b.move_date) || b.move_date > today) return res.status(400).json({ success: false, error: 'Enter a valid date, not in the future.' });
            if (b.move_date < req.nf.startDate) return res.status(400).json({ success: false, error: `The date can't be before ${fmtDate(req.nf.startDate)}.` });
            const dir = b.direction === 'TO_ROOM' ? { from_store: 'DISPLAY_RACK', to_store: 'OIL_ROOM' } : { from_store: 'OIL_ROOM', to_store: 'DISPLAY_RACK' };

            const persons = await dao.getPersons(loc);
            const mover = persons.find(p => String(p.person_id) === String(b.moved_by_id));
            if (!mover) return res.status(400).json({ success: false, error: 'Pick who moved the stock.' });

            const rows = [];
            for (const r of Array.isArray(b.rows) ? b.rows : []) {
                const row = { product_id: parseInt(r.product_id, 10) || 0, qty: toQty(r.qty) };
                if (!row.product_id) continue;
                if (!Number.isFinite(row.qty) || row.qty <= 0 || row.qty > MAX_QTY) return res.status(400).json({ success: false, error: 'Each quantity must be more than 0.' });
                rows.push(row);
            }
            if (!rows.length) return res.status(400).json({ success: false, error: 'Add at least one product.' });
            if (new Set(rows.map(r => r.product_id)).size !== rows.length) return res.status(400).json({ success: false, error: 'A product appears twice.' });

            // Warn (don't block) when the source store doesn't have that much as per the books
            const positions = await dao.getPositions(loc, req.nf.startDate, b.move_date);
            const byId = new Map(positions.map(p => [p.product_id, p]));
            const short = [];
            for (const r of rows) {
                const p = byId.get(r.product_id);
                if (!p) return res.status(400).json({ success: false, error: 'Unknown product.' });
                const avail = dir.from_store === 'OIL_ROOM' ? p.room : p.rack;
                if (r.qty > avail + 0.0005) short.push(`${p.product_name}: moving ${fmtQty(r.qty)}, books show ${fmtQty(avail)}`);
            }
            if (short.length && !b.confirm_short) {
                return res.status(409).json({ success: false, needConfirm: true,
                    error: `${dao.STORES[dir.from_store]} doesn't have this much as per the books:\n${short.join('\n')}\n\nSave anyway?` });
            }

            const n = await dao.createMoves({
                location_code: loc, move_date: b.move_date, ...dir,
                moved_by_id: mover.person_id, moved_by_name: mover.person_name,
                remarks: String(b.remarks || '').trim().slice(0, 300) || null, created_by: req.user.User_Name,
            }, rows);
            res.json({ success: true, count: n });
        } catch (e) { sendError(res, e, 'save the move'); }
    },

    deleteMove: async (req, res) => {
        try {
            const loc = req.user.location_code;
            const move = await dao.getMove(loc, parseInt(req.params.id, 10) || 0);
            if (!move) return res.status(404).json({ success: false, error: 'Move not found.' });
            const own = move.created_by === req.user.User_Name && move.created_on === todayIST();
            if (!canDelete(req.user) && !own) {
                return res.status(403).json({ success: false, error: 'You can delete only your own moves, on the day you entered them. Ask the Manager.' });
            }
            await dao.deleteMove(loc, move.move_id);
            res.json({ success: true });
        } catch (e) { sendError(res, e, 'delete the move'); }
    },

    // ---------------------------------------------------------------
    // Rack handover
    // ---------------------------------------------------------------
    getHandoverPage: async (req, res, next) => {
        try {
            const loc = req.user.location_code;
            const [list, holder, persons] = await Promise.all([
                dao.getHandoverList(loc), currentHolder(loc), dao.getPersons(loc),
            ]);
            const draft = list.find(h => h.status === 'DRAFT') || null;
            const holderShifts = holder
                ? await dao.getHolderShiftsSince(loc, holder.person_id, holder.handover_date, holder.closing_id)
                : [];
            const fromShifts = holder ? await dao.getRecentShifts(loc, holder.person_id) : [];
            res.render('nf-stock/handover-list', {
                ...viewBase(req, 'Lube Room & Rack', 'handover'),
                list, holder, persons, draft, holderShifts, fromShifts,
            });
        } catch (e) { next(e); }
    },

    createHandover: async (req, res) => {
        try {
            const loc = req.user.location_code;
            const b = req.body || {};
            const holder = await currentHolder(loc);
            const persons = await dao.getPersons(loc);
            const to = persons.find(p => String(p.person_id) === String(b.to_person_id));
            if (!to) return res.status(400).json({ success: false, error: 'Pick who is taking over the Rack.' });
            if (holder && String(holder.person_id) === String(to.person_id)) {
                return res.status(400).json({ success: false, error: `${to.person_name} already holds the Rack.` });
            }
            let closingId = null;
            if (b.closing_id && holder) {
                const shifts = await dao.getRecentShifts(loc, holder.person_id);
                const s = shifts.find(x => String(x.closing_id) === String(b.closing_id));
                if (!s) return res.status(400).json({ success: false, error: 'That shift is not one of the Rack holder\'s recent shifts.' });
                closingId = s.closing_id;
            }
            const today = todayIST();
            const result = await dao.createHandover({
                location_code: loc, handover_date: today, closing_id: closingId,
                from_person_id: holder ? holder.person_id : null, from_person_name: holder ? holder.person_name : null,
                to_person_id: to.person_id, to_person_name: to.person_name,
                remarks: String(b.remarks || '').trim().slice(0, 500) || null, created_by: req.user.User_Name,
            }, req.nf.startDate, today);
            res.json({ success: true, ...result });
        } catch (e) { sendError(res, e, 'start the handover'); }
    },

    getHandoverView: async (req, res, next) => {
        try {
            const loc = req.user.location_code;
            const h = await dao.getHandover(loc, parseInt(req.params.id, 10) || 0);
            if (!h) { req.flash('error', 'Handover not found.'); return res.redirect('/nf-stock/handover'); }
            const products = h.status === 'DRAFT' ? await dao.getProducts(loc) : [];
            const onRack = new Set(h.lines.map(l => l.product_id));
            res.render('nf-stock/handover', {
                ...viewBase(req, 'Lube Room & Rack', 'handover'), h,
                extraProducts: products.filter(p => !onRack.has(p.product_id)),
            });
        } catch (e) { next(e); }
    },

    saveHandoverCounts: async (req, res) => {
        try {
            const loc = req.user.location_code;
            const id = parseInt(req.params.id, 10) || 0;
            const counts = parseCounts(req.body);
            if (counts.error) return res.status(400).json({ success: false, error: counts.error });
            const today = todayIST();
            await dao.saveHandoverCounts(loc, id, counts.map, req.nf.startDate, today, req.user.User_Name);
            if (req.body && req.body.confirm) {
                const result = await dao.confirmHandover(loc, id, today, req.user.User_Name);
                return res.json({ success: true, confirmed: true, ...result });
            }
            res.json({ success: true });
        } catch (e) { sendError(res, e, 'save the handover'); }
    },

    deleteHandover: async (req, res) => {
        try {
            await dao.deleteHandoverDraft(req.user.location_code, parseInt(req.params.id, 10) || 0);
            res.json({ success: true });
        } catch (e) { sendError(res, e, 'delete the handover'); }
    },
};

// body.counts: [{ product_id, counted_qty }] (blank = not counted)
function parseCounts(body) {
    const map = new Map();
    for (const c of Array.isArray(body && body.counts) ? body.counts : []) {
        const pid = parseInt(c.product_id, 10) || 0;
        if (!pid) continue;
        const raw = c.counted_qty === undefined || c.counted_qty === null ? '' : String(c.counted_qty).trim();
        if (raw === '') { map.set(pid, null); continue; }
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 0 || n > MAX_QTY) return { error: 'Counts must be numbers, 0 or more.' };
        map.set(pid, Math.round(n * 1000) / 1000);
    }
    return { map };
}
