// Trial Bunks (tkt #517): /trial-bunks for SuperUser, PowerUser and TeleCaller (menu TRIAL_BUNKS)
const express = require('express');
const router = express.Router();
const login = require('connect-ensure-login');
const security = require('../utils/app-security');
const controller = require('../controllers/trial-bunk-controller');

const isLoginEnsured = login.ensureLoggedIn({});
const canUse = [isLoginEnsured, security.hasMenu('TRIAL_BUNKS')];

router.get('/', canUse, controller.getList);
router.post('/', canUse, controller.create);
router.get('/:id(\\d+)', canUse, controller.getDetail);
router.post('/:id(\\d+)/:action(extend|end|password|converted|delete)', canUse, controller.action);

module.exports = router;
