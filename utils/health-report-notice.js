// utils/health-report-notice.js
// Sets res.locals.healthReport for SuperUsers so the layout pops up the daily
// server health report (scripts/daily-health-check.py, run 07:00 IST from the
// server's crontab) on their first page after it is written. "Got it" stores a
// t_system_health_report_seen row and the popup stops.
//
// If today's report hasn't arrived by CHECK_EXPECTED_BY, the last one is shown
// flagged "check did not run" — dismissable for the rest of the session only,
// so a silently broken cron job keeps being noticed.

const HealthReportDao = require('../dao/system-health-report-dao');

const CACHE_MS = 5 * 60_000;
const CHECK_EXPECTED_BY = '07:30'; // IST
const _cache = new Map(); // person_id → { report, at }

function invalidate(personId) {
    if (personId) _cache.delete(personId); else _cache.clear();
}

function istNow() {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hour12: false
    }).formatToParts(new Date()).reduce((o, p) => (o[p.type] = p.value, o), {});
    return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour === '24' ? '00' : parts.hour}:${parts.minute}` };
}

async function healthReportNoticeMiddleware(req, res, next) {
    res.locals.healthReport = null;
    const user = req.user;
    if (!user || user.Role !== 'SuperUser' || req.method !== 'GET' || req.xhr) return next();
    if (req.session && req.session.previewOriginal) return next();

    let hit = _cache.get(user.Person_id);
    if (!hit || Date.now() - hit.at > CACHE_MS) {
        try {
            hit = { report: await HealthReportDao.findLatestForPerson(user.Person_id), at: Date.now() };
        } catch (e) {
            hit = { report: null, at: Date.now() }; // table missing / DB hiccup: never block the page
        }
        _cache.set(user.Person_id, hit);
    }
    const r = hit.report;
    if (!r) return next();

    const now = istNow();
    const stale = r.report_date !== now.date && now.time >= CHECK_EXPECTED_BY;
    const staleDismissed = req.session && req.session.healthStaleDismissed === now.date;
    if (stale ? staleDismissed : r.seen) return next();

    let checks = [];
    try { checks = JSON.parse(r.checks_json); } catch (e) { /* show summary only */ }
    res.locals.healthReport = {
        report_id: r.report_id,
        run_at: r.run_at_fmt,
        host: r.host,
        overall_status: stale ? 'FAIL' : r.overall_status,
        summary: r.summary,
        stale,
        checks
    };
    next();
}

module.exports = { healthReportNoticeMiddleware, invalidate };
