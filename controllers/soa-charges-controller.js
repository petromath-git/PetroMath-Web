// controllers/soa-charges-controller.js — SOA Charges report (/soa-charges), tkt #523.
//
// The charges the oil company debits to the bunk's account (SOA), for a period. Tabs:
//   charges  every charge debit, with a total per ledger (LFR, e-lock, card commission, rental ...)
//   lfr      LFR debited per load: each fuel invoice in Tank Receipts with its SOA invoice and LFR debit
// For oil companies that send no charge invoices (BPCL). IOCL bunks are sent to IOCL Invoices.
const dateFormat = require('dateformat');
const gstUtils = require('../utils/gst-utils');
const SoaChargesService = require('../services/soa-charges-service');

const isIsoDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
const fmtAmt = (n) => Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtDate = (d) => d ? dateFormat(`${String(d).substring(0, 10)}T00:00:00`, 'dd-mmm-yyyy') : '';
const TABS = [['charges', 'Charges'], ['lfr', 'LFR Check']];

function fyRange(d) {
    const fy = gstUtils.getFinancialYear(d || new Date());
    const start = Number(fy.split('-')[0]);
    return { from: `${start}-04-01`, to: `${start + 1}-03-31` };
}

module.exports = {
    getPage: async (req, res, next) => {
        try {
            const locationCode = req.user.location_code;
            const tab = TABS.some(t => t[0] === req.query.tab) ? req.query.tab : 'charges';
            const fy = fyRange(isIsoDate(req.query.from) ? new Date(`${req.query.from}T00:00:00`) : new Date());
            let fromDate = isIsoDate(req.query.from) ? req.query.from : fy.from;
            let toDate = isIsoDate(req.query.to) ? req.query.to : fy.to;
            if (fromDate > toDate) [fromDate, toDate] = [toDate, fromDate];

            const accounts = await SoaChargesService.getAccounts(locationCode);
            // IOCL emails an invoice for each charge: IOCL Invoices already lists the same SAP debits
            // with their invoices (SAP Charges) and checks LFR monthly, so don't show a second copy here.
            if (SoaChargesService.isIocl(accounts)) {
                return res.redirect(`/oil-invoices?tab=${tab === 'lfr' ? 'lfr' : 'sap'}&from=${fromDate}&to=${toDate}`);
            }
            const data = { title: 'SOA Charges', user: req.user, mobileReady: true, fmtAmt, fmtDate, tabs: TABS, tab,
                accounts, fromDate, toDate,
                // the account's short name (BPCL) reads better than the supplier's full name
                oilCompany: accounts.map(a => a.bank_name || a.supplier_name).filter(Boolean)[0] || 'the oil company' };
            if (!accounts.length) return res.render('soa-charges/home', { ...data, noAccount: true });

            if (tab === 'lfr') {
                const lfr = await SoaChargesService.getLfrCheck(locationCode, accounts, fromDate, toDate);
                return res.render('soa-charges/home', { ...data, lfr });
            }
            const charges = await SoaChargesService.getCharges(accounts, fromDate, toDate);
            return res.render('soa-charges/home', { ...data, charges });
        } catch (err) {
            next(err);
        }
    },
};
