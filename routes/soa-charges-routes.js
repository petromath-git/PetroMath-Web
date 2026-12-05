// routes/soa-charges-routes.js — SOA Charges report (tkt #523). Access by menu grant SOA_CHARGES_REPORT
// (Reports > SOA Charges; Admin, PowerUser, SuperUser).
const express = require('express');
const router = express.Router();
const login = require('connect-ensure-login');
const isLoginEnsured = login.ensureLoggedIn('/login');
const security = require('../utils/app-security');
const ctrl = require('../controllers/soa-charges-controller');

router.get('/', isLoginEnsured, security.hasMenu('SOA_CHARGES_REPORT'), ctrl.getPage);

module.exports = router;
