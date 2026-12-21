// routes/eb-meter-routes.js — EB Meter Readings (tkt #544). Access by menu grant EB_METER_READINGS
// (Transactions > EB Meter Readings; MME only, by m_menu_access_override).
const express = require('express');
const router = express.Router();
const login = require('connect-ensure-login');
const isLoginEnsured = login.ensureLoggedIn('/login');
const security = require('../utils/app-security');
const { uploadMiddleware } = require('../utils/attachment-upload');
const ctrl = require('../controllers/eb-meter-controller');

const canUse = [isLoginEnsured, security.hasMenu('EB_METER_READINGS')];
// the distributor's signed statement: one photo or PDF
const attachment = uploadMiddleware({ maxFiles: 1, maxMb: 5, countError: 'Attach one file (the signed statement)' });

router.get('/', canUse, ctrl.getPage);

router.post('/api/readings', canUse, ctrl.saveReading);
router.put('/api/readings/:id(\d+)', canUse, ctrl.saveReading);
router.delete('/api/readings/:id(\d+)', canUse, ctrl.deleteReading);

router.post('/api/statements/read-pdf', canUse, attachment, ctrl.readStatementPdf);
router.post('/api/statements', canUse, attachment, ctrl.saveStatement);
router.put('/api/statements/:id(\d+)', canUse, attachment, ctrl.saveStatement);
router.delete('/api/statements/:id(\d+)', canUse, ctrl.deleteStatement);
router.get('/statements/:id(\d+)/attachments/:docId(\d+)', canUse, ctrl.getAttachment);
router.delete('/api/statements/:id(\d+)/attachments', canUse, ctrl.removeAttachment);

module.exports = router;
