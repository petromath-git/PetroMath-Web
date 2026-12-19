// routes/quick-access-routes.js — save a user's Quick Access choices (/quick-access)
// See services/quick-access-service.js for how the list is picked.
const express = require('express');
const router = express.Router();
const login = require('connect-ensure-login');
const isLoginEnsured = login.ensureLoggedIn({});
const QuickAccess = require('../services/quick-access-service');

// Body: { pins: [menu_code...], hidden: [menu_code...], show: true|false, count: 1-6 }
// Replaces the user's choices at the current location; returns the new list.
router.post('/save', isLoginEnsured, async (req, res) => {
    try {
        const before = await QuickAccess.getQuickAccess(req.user);
        if (!before) return res.status(403).json({ success: false, error: 'Quick Access is not turned on here.' });
        const body = req.body || {};
        const after = await QuickAccess.savePrefs(req.user, {
            pins: body.pins,
            hidden: body.hidden,
            show: body.show !== false,
            count: body.count
        });
        res.json({ success: true, quickAccess: QuickAccess.toClient(after) });
    } catch (e) {
        console.error('Quick Access save failed:', e);
        res.status(500).json({ success: false, error: 'Could not save. Please try again.' });
    }
});

module.exports = router;
