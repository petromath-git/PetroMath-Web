const db = require('../db/db-connection');
const { Op } = require('sequelize');
const TankInvoiceDao = require('../dao/tank-invoice-dao');
const SupplierDao = require('../dao/supplier-dao');
const locationConfig = require('../utils/location-config');
const utils = require('../utils/app-utils');
const dateFormat = require('dateformat');
const DocumentStoreDao = require('../dao/document-store-dao');
const { tempInvoiceStore } = require('./tank-receipt-controller');
const CngInvoiceService = require('../services/cng-invoice-service');
const CngReconService = require('../services/cng-recon-service');

module.exports = {

    getList: async (req, res, next) => {
        try {
            const locationCode = req.user.location_code;
            const today = utils.currentDate();
            const firstOfMonth = today.substring(0, 7) + '-01';
            const fromDate = req.query.fromDate || firstOfMonth;
            const toDate   = req.query.toDate   || today;
            const typeFilter = req.query.type   || '';

            const [fuelInvoices, lubeInvoices] = await Promise.all([
                TankInvoiceDao.findAll(locationCode, fromDate, toDate),
                db.t_lubes_inv_hdr.findAll({
                    where: {
                        location_code: locationCode,
                        invoice_date: { [Op.between]: [fromDate, toDate] }
                    },
                    include: [{ model: db.m_supplier, as: 'Supplier', attributes: ['supplier_name'] }],
                    order: [['invoice_date', 'DESC'], ['lubes_hdr_id', 'DESC']]
                })
            ]);

            const rows = [];

            if (!typeFilter || typeFilter === 'FUEL') {
                fuelInvoices.forEach(f => {
                    const qty = (f.lines || []).reduce((s, l) => s + (parseFloat(l.quantity) || 0), 0);
                    rows.push({
                        type: 'FUEL',
                        id: f.id,
                        invoice_date: f.invoice_date,
                        invoice_date_fmt: f.invoice_date ? dateFormat(new Date(f.invoice_date), 'dd-mmm-yyyy') : '',
                        invoice_number: f.invoice_number || '',
                        supplier: f.supplier || '',
                        amount: parseFloat(f.total_invoice_amount) || 0,
                        qty_summary: qty > 0 ? qty.toFixed(3) + ' KL' : '',
                        status: 'SAVED',
                        link: `/purchases/fuel-invoice/${f.id}`
                    });
                });
            }

            if (!typeFilter || typeFilter === 'LUBE') {
                lubeInvoices.forEach(l => {
                    rows.push({
                        type: 'LUBE',
                        id: l.lubes_hdr_id,
                        invoice_date: l.invoice_date,
                        invoice_date_fmt: l.invoice_date ? dateFormat(new Date(l.invoice_date), 'dd-mmm-yyyy') : '',
                        invoice_number: l.invoice_number || '',
                        supplier: l.Supplier ? l.Supplier.supplier_name : '',
                        amount: parseFloat(l.invoice_amount) || 0,
                        qty_summary: '',
                        status: l.closing_status || '',
                        link: `/lubes-invoice?id=${l.lubes_hdr_id}`
                    });
                });
            }

            rows.sort((a, b) => new Date(b.invoice_date) - new Date(a.invoice_date));

            res.render('purchases', {
                user: req.user,
                rows,
                fromDate,
                toDate,
                typeFilter,
                currentDate: today
            });
        } catch (err) {
            next(err);
        }
    },

    getNewFuelInvoice: async (req, res, next) => {
        try {
            const locationCode = req.user.location_code;
            const [suppliers, products, editDisabledCfg] = await Promise.all([
                SupplierDao.findSuppliers(locationCode),
                db.sequelize.query(
                    `SELECT product_id, product_name FROM m_product WHERE location_code = :locationCode AND is_tank_product = 1`,
                    { replacements: { locationCode }, type: db.Sequelize.QueryTypes.SELECT }
                ),
                locationConfig.getLocationConfigValue(locationCode, 'FUEL_INVOICE_EDIT_DISABLED', 'N')
            ]);
            res.render('fuel-invoice', {
                title: 'Fuel Invoice',
                mobileReady: true,   // viewport tag + body.mobile-ready: lines stack into cards (m-stack)
                user: req.user,
                invoice: null,
                suppliers,
                products,
                currentDate: utils.currentDate(),
                isNew: true,
                editDisabled: String(editDisabledCfg).toUpperCase() === 'Y'
            });
        } catch (err) {
            next(err);
        }
    },

    getFuelInvoice: async (req, res, next) => {
        try {
            const locationCode = req.user.location_code;
            const id = req.params.id;
            const [invoice, suppliers, products, editDisabledCfg] = await Promise.all([
                TankInvoiceDao.findById(id),
                SupplierDao.findSuppliers(locationCode),
                db.sequelize.query(
                    `SELECT product_id, product_name FROM m_product WHERE location_code = :locationCode AND is_tank_product = 1`,
                    { replacements: { locationCode }, type: db.Sequelize.QueryTypes.SELECT }
                ),
                locationConfig.getLocationConfigValue(locationCode, 'FUEL_INVOICE_EDIT_DISABLED', 'N')
            ]);
            if (!invoice) return res.status(404).send('Invoice not found');
            res.render('fuel-invoice', {
                title: 'Fuel Invoice',
                mobileReady: true,   // viewport tag + body.mobile-ready: lines stack into cards (m-stack)
                user: req.user,
                invoice,
                suppliers,
                products,
                currentDate: utils.currentDate(),
                isNew: false,
                editDisabled: String(editDisabledCfg).toUpperCase() === 'Y'
            });
        } catch (err) {
            next(err);
        }
    },

    getFuelInvoicePdf: async (req, res, next) => {
        try {
            const id = req.params.id;
            const invoice = await TankInvoiceDao.findById(id);
            if (!invoice) return res.status(404).send('Invoice not found.');
            if (invoice.location_id.toUpperCase() !== req.user.location_code.toUpperCase()) {
                return res.status(403).send('Access denied.');
            }
            const docs = await DocumentStoreDao.findByEntity('TANK_INVOICE', id);
            if (!docs || docs.length === 0) return res.status(404).send('No PDF attached to this invoice.');
            const doc = await DocumentStoreDao.findById(docs[0].doc_id);
            res.set('Content-Type', 'application/pdf');
            res.set('Content-Disposition', `inline; filename="${doc.file_name}"`);
            res.send(doc.file_data);
        } catch (err) {
            next(err);
        }
    },

    deleteFuelInvoice: async (req, res, next) => {
        try {
            const id = req.params.id;
            const invoice = await TankInvoiceDao.findById(id);
            if (!invoice) return res.status(404).json({ success: false, error: 'Invoice not found.' });
            if (invoice.location_id.toUpperCase() !== req.user.location_code.toUpperCase()) {
                return res.status(403).json({ success: false, error: 'Access denied.' });
            }
            await TankInvoiceDao.deleteById(id);
            return res.json({ success: true });
        } catch (err) {
            console.error('deleteFuelInvoice error:', err);
            return res.status(500).json({ success: false, error: err.message });
        }
    },

    // CNG invoices (tkt #481): bulk PDF upload page, only for a bunk with a CNG product
    getCngUpload: async (req, res, next) => {
        try {
            const cngProduct = await CngInvoiceService.findCngProduct(req.user.location_code);
            if (!cngProduct) return res.status(404).send(`${req.user.location_code} has no CNG product, so there are no CNG invoices to upload.`);
            res.render('cng-invoice-upload', {
                title: 'CNG Invoices',
                mobileReady: true,
                user: req.user,
                cngProduct
            });
        } catch (err) {
            next(err);
        }
    },

    // CNG reconciliation (tkt #508). ?range=this_month|last_month|last_3_months|this_financial_year|
    // last_financial_year|custom, with ?from=&to= (YYYY-MM-DD) for custom. Default: last 3 months, so
    // the 15-day cycles before the current one are complete.
    getCngReconciliation: async (req, res, next) => {
        try {
            const locationCode = req.user.location_code;
            const fmt = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
            const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '') && !isNaN(new Date(s + 'T00:00:00Z'));
            const now = new Date();
            const y = now.getFullYear(), m = now.getMonth();
            const fyStart = m < 3 ? y - 1 : y; // FY starts 1-Apr
            const today = fmt(now);

            const RANGES = ['this_month', 'last_month', 'last_3_months', 'this_financial_year', 'last_financial_year', 'custom'];
            let selectedRange = RANGES.includes(req.query.range) ? req.query.range
                : (isDate(req.query.from) || isDate(req.query.to) ? 'custom' : 'last_3_months');
            let fromDate, toDate;
            switch (selectedRange) {
                case 'this_month':          fromDate = fmt(new Date(y, m, 1));          toDate = today; break;
                case 'last_month':          fromDate = fmt(new Date(y, m - 1, 1));      toDate = fmt(new Date(y, m, 0)); break;
                case 'this_financial_year': fromDate = `${fyStart}-04-01`;              toDate = today; break;
                case 'last_financial_year': fromDate = `${fyStart - 1}-04-01`;          toDate = `${fyStart}-03-31`; break;
                case 'custom':
                    fromDate = isDate(req.query.from) ? req.query.from : fmt(new Date(y, m - 2, 1));
                    toDate = isDate(req.query.to) ? req.query.to : today;
                    break;
                default:                    fromDate = fmt(new Date(y, m - 2, 1));      toDate = today;
            }
            if (fromDate > toDate) [fromDate, toDate] = [toDate, fromDate];
            if (toDate > today) toDate = today;
            if (fromDate > today) fromDate = today;
            // at most about a year (a financial year fits)
            const minFrom = new Date(toDate + 'T00:00:00Z');
            minFrom.setUTCDate(minFrom.getUTCDate() - 365);
            if (fromDate < minFrom.toISOString().slice(0, 10)) fromDate = minFrom.toISOString().slice(0, 10);

            const recon = await CngReconService.getReconciliation(locationCode, fromDate, toDate);
            if (!recon.product) return res.status(404).send(`${locationCode} has no CNG product, so there is nothing to reconcile.`);
            res.render('cng-reconciliation', {
                title: 'CNG Reconciliation',
                mobileReady: true,
                user: req.user,
                selectedRange, fromDate, toDate,
                recon
            });
        } catch (err) {
            next(err);
        }
    },

    importCngInvoice: async (req, res) => {
        try {
            if (!req.file || !req.file.buffer) return res.status(400).json({ success: false, error: 'No PDF file uploaded.' });
            if (req.file.buffer.slice(0, 4).toString('ascii') !== '%PDF') {
                return res.json({ success: true, result: { status: 'ERROR', detail: 'Not a PDF file.' } });
            }
            const result = await CngInvoiceService.importCngPdf(req.user.location_code, req.file.buffer, req.file.originalname || 'invoice.pdf');
            return res.json({ success: true, result });
        } catch (err) {
            console.error('importCngInvoice error:', err);
            return res.status(500).json({ success: false, error: err.message });
        }
    },

    saveFuelInvoice: async (req, res, next) => {
        try {
            const locationCode = req.user.location_code;
            const body = req.body;

            if (!body.supplier_id) return res.status(400).json({ success: false, error: 'Supplier is required.' });
            if (!body.invoice_number || !body.invoice_number.trim()) return res.status(400).json({ success: false, error: 'Invoice number is required.' });

            const header = {
                location_id:          locationCode,
                supplier_id:          Number(body.supplier_id),
                supplier:             body.supplier_name || null,
                invoice_number:       body.invoice_number.trim(),
                invoice_date:         body.invoice_date   || null,
                truck_number:         body.truck_number   || null,
                delivery_doc_no:      body.delivery_doc_no || null,
                seal_lock_no:         body.seal_lock_no   || null,
                bay_number:           body.bay_number     || null,
                total_invoice_amount: body.total_invoice_amount || null
            };

            // Retrieve PDF buffer from temp store if a tempId was passed (from parse-invoice flow)
            let pdfBuffer = null;
            let originalFileName = null;
            if (body.tempId) {
                const temp = tempInvoiceStore.get(body.tempId);
                if (temp) {
                    pdfBuffer = temp.buffer;
                    originalFileName = temp.originalFileName;
                    tempInvoiceStore.delete(body.tempId);
                }
            }

            const lines = (Array.isArray(body.lines) ? body.lines : []).map(l => ({
                product_id:        Number(l.product_id),
                product_name:      l.product_name      || null,
                quantity:          l.quantity          || null,
                qty_unit:          l.qty_unit && ['KL', 'KG'].includes(l.qty_unit.toUpperCase()) ? l.qty_unit.toUpperCase() : 'KL',
                rate_per_kl:       l.rate_per_kl       || null,
                density:           l.density           || null,
                hsn_code:          l.hsn_code          || null,
                total_line_amount: l.total_line_amount || null,
                charges: (Array.isArray(l.charges) ? l.charges : [])
                    .filter(c => c.charge_type && c.charge_type.trim())
                    .map(c => ({
                        charge_type:   c.charge_type.trim(),
                        charge_pct:    c.charge_pct    || null,
                        charge_amount: c.charge_amount || null
                    }))
            }));

            if (!lines.length) return res.status(400).json({ success: false, error: 'At least one product line is required.' });
            if (lines.some(l => !l.product_id)) return res.status(400).json({ success: false, error: 'All lines must have a product selected.' });

            header.fuel_category = lines.some(l => l.qty_unit === 'KG') ? 'CNG' : 'MS_HSD';

            const invoice = await TankInvoiceDao.saveInvoice(
                header, lines, pdfBuffer, locationCode, header.supplier_id, originalFileName
            );
            return res.json({ success: true, id: invoice.id });
        } catch (err) {
            console.error('saveFuelInvoice error:', err);
            return res.status(500).json({ success: false, error: err.message });
        }
    }
};
