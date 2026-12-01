// routes/nf-stock-routes.js — Lube Room & Rack (tkt #510)
// Access by menu grant NF_STOCK (Menu Management), plus the bunk's
// NONFUEL_STOCK_START_DATE config. Deletes are checked in the controller.
const express = require('express');
const router = express.Router();
const login = require('connect-ensure-login');
const isLoginEnsured = login.ensureLoggedIn('/login');
const security = require('../utils/app-security');
const ctrl = require('../controllers/nf-stock-controller');

const gate = [isLoginEnsured, security.hasMenu('NF_STOCK'), ctrl.loadConfig];

router.get('/',                         gate, ctrl.getPositionPage);

router.get('/grn',                      gate, ctrl.getGrnPage);
router.get('/grn/new',                  gate, ctrl.getGrnNewPage);
router.post('/grn',                     gate, ctrl.createGrn);
router.get('/grn/:id(\\d+)',            gate, ctrl.getGrnView);
router.delete('/grn/:id(\\d+)',         gate, ctrl.deleteGrn);

router.get('/moves',                    gate, ctrl.getMovesPage);
router.post('/moves',                   gate, ctrl.createMoves);
router.delete('/moves/:id(\\d+)',       gate, ctrl.deleteMove);

router.get('/handover',                 gate, ctrl.getHandoverPage);
router.post('/handover',                gate, ctrl.createHandover);
router.get('/handover/:id(\\d+)',       gate, ctrl.getHandoverView);
router.post('/handover/:id(\\d+)/counts', gate, ctrl.saveHandoverCounts);
router.delete('/handover/:id(\\d+)',    gate, ctrl.deleteHandover);

module.exports = router;
