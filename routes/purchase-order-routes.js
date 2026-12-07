// routes/purchase-order-routes.js — Purchase Orders for non-fuel products (tkt #507)
// Access by menu grant PURCHASE_ORDER (Menu Management). Approve / cancel are
// checked in the controller (Manager / Admin and above).
const express = require('express');
const router = express.Router();
const login = require('connect-ensure-login');
const isLoginEnsured = login.ensureLoggedIn('/login');
const security = require('../utils/app-security');
const ctrl = require('../controllers/purchase-order-controller');

const gate = [isLoginEnsured, security.hasMenu('PURCHASE_ORDER')];

router.get('/',                                  gate, ctrl.getListPage);
router.get('/new',                               gate, ctrl.getNewPage);
router.post('/',                                 gate, ctrl.create);
router.get('/:id(\d+)',                         gate, ctrl.getView);
router.get('/:id(\d+)/edit',                    gate, ctrl.getEditPage);
router.put('/:id(\d+)',                         gate, ctrl.update);
router.delete('/:id(\d+)',                      gate, ctrl.deleteDraft);
router.post('/:id(\d+)/approve',                gate, ctrl.approve);
router.post('/:id(\d+)/cancel',                 gate, ctrl.cancel);
router.get('/:id(\d+)/pdf',                     gate, ctrl.getPdf);
router.post('/:id(\d+)/invoices',               gate, ctrl.linkInvoice);
router.delete('/:id(\d+)/invoices/:hdrId(\d+)', gate, ctrl.unlinkInvoice);

module.exports = router;
