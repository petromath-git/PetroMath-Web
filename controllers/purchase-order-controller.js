// controllers/purchase-order-controller.js — Purchase Orders for non-fuel products (tkt #507)
// New PO (suggested by days of cover) -> Draft -> Approve -> PDF to supplier
// -> link the supplier's lube purchase invoice(s) -> ordered vs received.
const moment = require('moment');
const pug = require('pug');
const path = require('path');
const fs = require('fs');
const dao = require('../dao/purchase-order-dao');
const reportDao = require('../dao/report-dao');
const security = require('../utils/app-security');
const { getLocationConfigValue } = require('../utils/location-config');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const LOOKBACKS = [30, 60, 90];
const MAX_QTY = 1000000;
const MAX_RATE = 10000000;

const todayIST = () => moment().utcOffset('+05:30').format('YYYY-MM-DD');
const fmtDate = (d) => (d ? moment(String(d).slice(0, 10), 'YYYY-MM-DD').format('DD-MMM-YYYY').toUpperCase() : '');
const fmtQty = (v) => {
    if (v === null || v === undefined || v === '') return '';
    const n = Math.round(parseFloat(v) * 1000) / 1000;
    return Number.isInteger(n) ? String(n) : n.toFixed(3).replace(/0+$/, '');
};
const num = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };
const inr = (v) => new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(num(v));
const isValidDate = (d) => typeof d === 'string' && DATE_RE.test(d) && moment(d, 'YYYY-MM-DD', true).isValid();
const toNum = (v) => {
    if (v === undefined || v === null || String(v).trim() === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
};
const canApprove = (user) => security.isAdminChk(user);   // Manager / Admin / PowerUser / SuperUser
const personName = (user) => user.Person_Name || user.User_Name || user.username;

// Line value before GST, GST and total
function lineValues(l) {
    const value = num(l.qty) * num(l.rate);
    const gst = value * num(l.gst_pct) / 100;
    return { value, gst, total: value + gst };
}
function poTotals(lines) {
    return lines.reduce((t, l) => {
        const v = lineValues(l);
        return { value: t.value + v.value, gst: t.gst + v.gst, total: t.total + v.total };
    }, { value: 0, gst: 0, total: 0 });
}

// Ordered vs received per product (received = sum of linked invoice lines)
function compareLines(po) {
    const rec = new Map(po.received.map(r => [r.product_id, r]));
    const rows = po.lines.map(l => {
        const got = rec.has(l.product_id) ? num(rec.get(l.product_id).qty) : 0;
        rec.delete(l.product_id);
        return { product_name: l.product_name, unit: l.unit, ordered: num(l.qty), received: got, diff: got - num(l.qty) };
    });
    // Items invoiced that were not on the PO
    for (const r of rec.values()) {
        rows.push({ product_name: r.product_name, unit: r.unit, ordered: 0, received: num(r.qty), diff: num(r.qty), extra: true });
    }
    return rows;
}

// Status shown to the user: approved POs move on as invoices are linked
function displayStatus(po, compare) {
    if (po.status !== 'APPROVED') return po.status;
    if (!po.invoices || !po.invoices.length) return 'APPROVED';
    return compare.every(c => c.extra || c.received + 0.0005 >= c.ordered) ? 'RECEIVED' : 'PART RECEIVED';
}
const STATUS_BADGE = {
    DRAFT: 'secondary', APPROVED: 'primary', 'PART RECEIVED': 'warning', RECEIVED: 'success', CANCELLED: 'dark',
};

function sendError(res, e, what) {
    if (e instanceof dao.UserError) return res.status(400).json({ success: false, error: e.message });
    console.error(`purchase-order ${what}:`, e);
    return res.status(500).json({ success: false, error: `Could not ${what}. Please try again.` });
}

function viewBase(req, title) {
    return {
        title, user: req.user, mobileReady: true, today: todayIST(),
        fmtDate, fmtQty, inr, canApprove: canApprove(req.user), statusBadge: STATUS_BADGE,
        messages: req.flash(),
    };
}

// Oil-company logo as a data URI for the PDF (page.setContent has no base URL)
const logoCache = {};
function companyLogo(companyName) {
    const key = companyName || 'default';
    if (key in logoCache) return logoCache[key];
    let uri = null;
    for (const name of [`${key}.png`, 'default.png']) {
        const p = path.join(__dirname, '..', 'public', 'images', 'company-logos', name);
        if (fs.existsSync(p)) { uri = `data:image/png;base64,${fs.readFileSync(p).toString('base64')}`; break; }
    }
    logoCache[key] = uri;
    return uri;
}

async function coverDaysDefault(loc) {
    const v = parseInt(await getLocationConfigValue(loc, 'PO_COVER_DAYS', '30'), 10);
    return v > 0 && v <= 365 ? v : 30;
}

// Builds the product rows for the PO form. existing = saved lines of a draft being edited.
async function planningRows(loc, coverDays, lookback, excludePoId) {
    const today = todayIST();
    const to = moment(today).subtract(1, 'day').format('YYYY-MM-DD');
    const from = moment(today).subtract(lookback, 'days').format('YYYY-MM-DD');
    const rows = await dao.getProductPlanning(loc, today, from, to, lookback, excludePoId);
    for (const r of rows) {
        const need = r.sale_per_day * coverDays;
        // Negative book stock is a data gap (sales without purchases entered), not demand:
        // count it as 0, and never suggest a product that didn't sell in the look-back.
        const have = Math.max(0, r.stock === null ? 0 : r.stock) + r.on_order;
        r.need = Math.round(need * 1000) / 1000;
        r.suggested = r.sale_per_day > 0 ? Math.max(0, Math.ceil(need - have - 0.0005)) : 0;
        r.days_left = r.sale_per_day > 0 && r.stock !== null ? Math.floor(Math.max(0, r.stock) / r.sale_per_day) : null;
    }
    return { rows, salesFrom: from, salesTo: to };
}

// Validates the posted PO body against the bunk's products and suppliers
async function parseBody(req) {
    const loc = req.user.location_code;
    const b = req.body || {};
    if (!isValidDate(b.po_date)) return { error: 'Enter the PO date.' };
    if (b.po_date > todayIST()) return { error: 'The PO date cannot be in the future.' };
    const supplier = await dao.getSupplier(loc, parseInt(b.supplier_id, 10) || 0);
    if (!supplier) return { error: 'Pick the supplier.' };
    const coverDays = parseInt(b.cover_days, 10);
    const lookback = parseInt(b.lookback_days, 10);

    const { rows } = await planningRows(loc, coverDays > 0 ? coverDays : 30, LOOKBACKS.includes(lookback) ? lookback : 60,
        parseInt(req.params.id, 10) || 0);
    const byId = new Map(rows.map(r => [r.product_id, r]));

    const lines = [];
    for (const l of Array.isArray(b.lines) ? b.lines : []) {
        const pid = parseInt(l.product_id, 10) || 0;
        const qty = toNum(l.qty);
        if (!pid || qty === null || qty === 0) continue;
        const p = byId.get(pid);
        if (!p) return { error: 'A product on this PO is not a lube product of this bunk.' };
        if (!Number.isFinite(qty) || qty < 0 || qty > MAX_QTY) return { error: `${p.product_name}: enter a valid quantity.` };
        const rate = toNum(l.rate);
        if (rate !== null && (!Number.isFinite(rate) || rate < 0 || rate > MAX_RATE)) return { error: `${p.product_name}: enter a valid rate.` };
        const gst = toNum(l.gst_pct);
        if (gst !== null && (!Number.isFinite(gst) || gst < 0 || gst > 40)) return { error: `${p.product_name}: GST % must be between 0 and 40.` };
        lines.push({
            product_id: pid, product_name: p.product_name, unit: p.unit || null, hsn_code: p.hsn_code || null,
            qty: Math.round(qty * 1000) / 1000,
            rate: rate === null ? null : Math.round(rate * 100) / 100,
            gst_pct: gst === null ? null : Math.round(gst * 100) / 100,
            sale_per_day: p.sale_per_day, stock_qty: p.stock, suggested_qty: p.suggested,
        });
    }
    if (!lines.length) return { error: 'Enter a quantity for at least one product.' };
    if (new Set(lines.map(l => l.product_id)).size !== lines.length) return { error: 'A product appears twice.' };

    return {
        header: {
            location_code: loc, po_date: b.po_date, supplier_id: supplier.supplier_id,
            cover_days: coverDays > 0 && coverDays <= 365 ? coverDays : null,
            lookback_days: LOOKBACKS.includes(lookback) ? lookback : null,
            remarks: String(b.remarks || '').trim().slice(0, 500) || null,
        },
        lines,
    };
}

async function renderForm(req, res, po) {
    const loc = req.user.location_code;
    const defCover = await coverDaysDefault(loc);
    const qCover = parseInt(req.query.days, 10);
    const qLook = parseInt(req.query.lookback, 10);
    const coverDays = qCover > 0 && qCover <= 365 ? qCover : (po && po.cover_days) || defCover;
    const lookback = LOOKBACKS.includes(qLook) ? qLook : (po && LOOKBACKS.includes(po.lookback_days) ? po.lookback_days : 60);

    const [suppliers, plan] = await Promise.all([
        dao.getSuppliers(loc),
        planningRows(loc, coverDays, lookback, po ? po.po_id : 0),
    ]);
    // A draft's saved qty / rate / GST win over the fresh suggestion
    if (po) {
        const saved = new Map(po.lines.map(l => [l.product_id, l]));
        for (const r of plan.rows) {
            const s = saved.get(r.product_id);
            if (s) { r.po_qty = num(s.qty); r.rate = s.rate === null ? r.rate : num(s.rate); r.gst_pct = s.gst_pct === null ? r.gst_pct : num(s.gst_pct); }
        }
    }
    const qSupplier = parseInt(req.query.supplier, 10) || 0;
    const supplierId = qSupplier || (po ? po.supplier_id : 0);

    res.render('purchase-order/form', {
        ...viewBase(req, po ? `Edit PO ${po.po_no}` : 'New Purchase Order'),
        po, suppliers, supplierId, coverDays, lookback, lookbacks: LOOKBACKS,
        rows: plan.rows, salesFrom: plan.salesFrom, salesTo: plan.salesTo,
        poDate: po ? po.po_date_str : todayIST(),
        remarks: po ? (po.remarks || '') : '',
    });
}

module.exports = {
    getListPage: async (req, res, next) => {
        try {
            const loc = req.user.location_code;
            const today = todayIST();
            const to = isValidDate(req.query.to) ? req.query.to : today;
            const from = isValidDate(req.query.from) ? req.query.from : moment(today).subtract(3, 'months').format('YYYY-MM-DD');
            const list = await dao.getList(loc, from, to);
            for (const p of list) {
                p.shown_status = p.status === 'APPROVED' && Number(p.invoice_count) > 0 ? 'INVOICED' : p.status;
            }
            res.render('purchase-order/list', {
                ...viewBase(req, 'Purchase Orders'),
                list, from, to, statusBadge: { ...STATUS_BADGE, INVOICED: 'info' },
            });
        } catch (e) { next(e); }
    },

    getNewPage: async (req, res, next) => {
        try { await renderForm(req, res, null); } catch (e) { next(e); }
    },

    getEditPage: async (req, res, next) => {
        try {
            const po = await dao.getPo(req.user.location_code, parseInt(req.params.id, 10) || 0);
            if (!po) { req.flash('error', 'Purchase order not found.'); return res.redirect('/purchase-orders'); }
            if (po.status !== 'DRAFT') return res.redirect(`/purchase-orders/${po.po_id}`);
            await renderForm(req, res, po);
        } catch (e) { next(e); }
    },

    create: async (req, res) => {
        try {
            const parsed = await parseBody(req);
            if (parsed.error) return res.status(400).json({ success: false, error: parsed.error });
            const result = await dao.createPo({
                ...parsed.header, made_by: req.user.User_Name, made_by_name: personName(req.user),
            }, parsed.lines);
            res.json({ success: true, ...result });
        } catch (e) { sendError(res, e, 'save the purchase order'); }
    },

    update: async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10) || 0;
            const parsed = await parseBody(req);
            if (parsed.error) return res.status(400).json({ success: false, error: parsed.error });
            await dao.updateDraft(req.user.location_code, id, parsed.header, parsed.lines, req.user.User_Name);
            res.json({ success: true, po_id: id });
        } catch (e) { sendError(res, e, 'save the purchase order'); }
    },

    getView: async (req, res, next) => {
        try {
            const loc = req.user.location_code;
            const po = await dao.getPo(loc, parseInt(req.params.id, 10) || 0);
            if (!po) { req.flash('error', 'Purchase order not found.'); return res.redirect('/purchase-orders'); }
            const compare = compareLines(po);
            const linkable = po.status === 'APPROVED'
                ? await dao.getLinkableInvoices(loc, po.supplier_id, po.po_date_str, po.po_id) : [];
            res.render('purchase-order/view', {
                ...viewBase(req, `PO ${po.po_no}`),
                po, compare, linkable, totals: poTotals(po.lines), lineValues,
                shownStatus: displayStatus(po, compare),
                canEdit: po.status === 'DRAFT' && (canApprove(req.user) || po.made_by === req.user.User_Name),
            });
        } catch (e) { next(e); }
    },

    approve: async (req, res) => {
        try {
            if (!canApprove(req.user)) return res.status(403).json({ success: false, error: 'Only a Manager or Admin can approve a purchase order.' });
            await dao.approve(req.user.location_code, parseInt(req.params.id, 10) || 0, req.user.User_Name, personName(req.user));
            res.json({ success: true });
        } catch (e) { sendError(res, e, 'approve the purchase order'); }
    },

    cancel: async (req, res) => {
        try {
            if (!canApprove(req.user)) return res.status(403).json({ success: false, error: 'Only a Manager or Admin can cancel a purchase order.' });
            const reason = String((req.body && req.body.reason) || '').trim().slice(0, 300);
            if (!reason) return res.status(400).json({ success: false, error: 'Give a reason for cancelling.' });
            await dao.cancel(req.user.location_code, parseInt(req.params.id, 10) || 0, req.user.User_Name, reason);
            res.json({ success: true });
        } catch (e) { sendError(res, e, 'cancel the purchase order'); }
    },

    deleteDraft: async (req, res) => {
        try {
            const loc = req.user.location_code;
            const po = await dao.getPo(loc, parseInt(req.params.id, 10) || 0);
            if (!po) return res.status(404).json({ success: false, error: 'Purchase order not found.' });
            if (!canApprove(req.user) && po.made_by !== req.user.User_Name) {
                return res.status(403).json({ success: false, error: 'You can delete only drafts you made.' });
            }
            await dao.deleteDraft(loc, po.po_id);
            res.json({ success: true });
        } catch (e) { sendError(res, e, 'delete the purchase order'); }
    },

    linkInvoice: async (req, res) => {
        try {
            const loc = req.user.location_code;
            const po = await dao.getPo(loc, parseInt(req.params.id, 10) || 0);
            if (!po) return res.status(404).json({ success: false, error: 'Purchase order not found.' });
            if (po.status !== 'APPROVED') return res.status(400).json({ success: false, error: 'Invoices can be linked only to an approved purchase order.' });
            const inv = await dao.getInvoiceForLink(loc, parseInt(req.body && req.body.lubes_hdr_id, 10) || 0);
            if (!inv) return res.status(404).json({ success: false, error: 'Invoice not found.' });
            if (String(inv.supplier_id) !== String(po.supplier_id)) return res.status(400).json({ success: false, error: 'This invoice is from a different supplier.' });
            if (inv.invoice_date < po.po_date_str) return res.status(400).json({ success: false, error: 'This invoice is dated before the PO.' });
            await dao.linkInvoice(po.po_id, inv.lubes_hdr_id, req.user.User_Name);
            res.json({ success: true });
        } catch (e) { sendError(res, e, 'link the invoice'); }
    },

    unlinkInvoice: async (req, res) => {
        try {
            const loc = req.user.location_code;
            const po = await dao.getPo(loc, parseInt(req.params.id, 10) || 0);
            if (!po) return res.status(404).json({ success: false, error: 'Purchase order not found.' });
            await dao.unlinkInvoice(po.po_id, parseInt(req.params.hdrId, 10) || 0);
            res.json({ success: true });
        } catch (e) { sendError(res, e, 'remove the invoice'); }
    },

    // GET /purchase-orders/:id/pdf
    getPdf: async (req, res) => {
        let page = null;
        try {
            const loc = req.user.location_code;
            const po = await dao.getPo(loc, parseInt(req.params.id, 10) || 0);
            if (!po) return res.status(404).send('Purchase order not found');
            const location = await reportDao.getLocationDetails(loc);
            const html = pug.renderFile(path.join(__dirname, '..', 'views', 'purchase-order', 'print.pug'), {
                po, location, logo: companyLogo(location.company_name),
                totals: poTotals(po.lines), lineValues, fmtDate, fmtQty, inr,
            });
            const { getBrowser } = require('../utils/browserHelper');
            const browser = await getBrowser();
            page = await browser.newPage();
            await page.setJavaScriptEnabled(false);
            await page.setContent(html, { waitUntil: 'load', timeout: 15000 });
            const pdf = await page.pdf({
                format: 'A4', printBackground: true,
                margin: { top: '12mm', right: '10mm', bottom: '14mm', left: '10mm' },
                displayHeaderFooter: true,
                headerTemplate: '<div></div>',
                footerTemplate: `<div style="font-size:8px;color:#666;width:100%;padding:0 10mm;display:flex;justify-content:space-between;">
                    <span>Computer-generated purchase order · petromath.co.in</span>
                    <span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>`,
            });
            await page.close();
            page = null;
            const supplier = String(po.supplier_name || 'Supplier').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '');
            res.writeHead(200, {
                'Content-Type': 'application/pdf',
                'Content-Disposition': `inline; filename="PO_${po.po_no}_${supplier}_${fmtDate(po.po_date_str)}.pdf"`,
                'Content-Length': pdf.length,
                'Cache-Control': 'no-store',
            });
            res.end(pdf);
        } catch (e) {
            console.error('purchase-order pdf:', e);
            if (page) { try { await page.close(); } catch (x) { /* ignore */ } }
            res.status(500).send('Could not create the purchase order PDF');
        }
    },
};
