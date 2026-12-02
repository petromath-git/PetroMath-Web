// Trial bunks (tkt #517), on every request:
// - anyone looking at a TRIALnn bunk gets the yellow "Trial ends ..." strip (res.locals.trialBanner)
// - the prospect's own login must fill in "Tell us about you" before any other page
const moment = require('moment');
const TrialBunkService = require('../services/trial-bunk-service');

const OPEN_PATHS = ['/trial-welcome', '/logout', '/login', '/passkey'];

async function trialGate(req, res, next) {
    const code = req.user && req.user.location_code;
    if (!TrialBunkService.isTrialCode(code)) return next();
    try {
        const trial = await TrialBunkService.getTrialByCodeCached(code);
        if (!trial) return next();
        const daysLeft = moment(trial.end_date, 'YYYY-MM-DD').diff(moment().startOf('day'), 'days');
        res.locals.trialBanner = {
            code: trial.location_code,
            endText: moment(trial.end_date, 'YYYY-MM-DD').format('DD-MMM-YYYY'),
            daysLeft,                                   // 0 = last day
        };
        const isProspect = req.user.Person_id === trial.person_id;
        if (isProspect && !trial.details_entered_at
            && !OPEN_PATHS.some((p) => req.path === p || req.path.startsWith(p + '/'))) {
            if (req.method === 'GET' && !req.xhr) return res.redirect('/trial-welcome');
            return res.status(403).json({ success: false, error: 'Please fill in your name and bunk name first.' });
        }
    } catch (err) {
        console.error('trialGate:', err.message);
    }
    next();
}

module.exports = { trialGate };
