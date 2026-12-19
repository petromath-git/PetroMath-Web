// Festival extras for the sidebar logo doodle (layout.pug #pmLogo, style.css "Logo doodle").
//   Christmas (24-25 Dec)            → Santa hat on the "P" and on the car, greeting
//   New Year  (31 Dec - 1 Jan)        → fireworks, greeting with the new year
//   Pongal    (13-16 Jan, Bhogi→Kaanum) → bullock-cart intro across the header (once per browser session),
//                                         then the regular doodle, greeting
//   Sankranti (same days, bunks in Telangana / Andhra Pradesh) → fireworks + a kite, greeting
// Dates are India time (the server runs on UTC). Preview any of them with ?pmFest=xmas|newyear|pongal|sankranti.
// `intro` = image in public/images that crosses the whole header before the regular doodle.
const db = require('../db/db-connection');
const { QueryTypes } = require('sequelize');
const requestCache = require('./request-cache');

const FESTS = {
    xmas:      { key: 'xmas',      greet: 'Merry Christmas!', hat: true },
    newyear:   { key: 'newyear',   greet: 'Happy New Year {Y}!', fireworks: true },
    pongal:    { key: 'pongal',    greet: 'Happy Pongal!', intro: 'pm-pongal-cart.webp' },
    sankranti: { key: 'sankranti', greet: 'Happy Sankranti!', fireworks: true, kite: true },
};

// GSTIN state codes where the January harvest festival is Sankranti, not Pongal
const SANKRANTI_GST = ['36', '37']; // Telangana, Andhra Pradesh

function istNow() {
    return new Date(Date.now() + 330 * 60 * 1000); // read with getUTC*
}

async function isSankrantiBunk(locationCode) {
    if (!locationCode) return false;
    return requestCache.getOrLoad('fest:sankranti:' + locationCode, 6 * 3600 * 1000, async () => {
        const [row] = await db.sequelize.query(
            `SELECT l.gst_number, r.state_name
               FROM m_location l
               LEFT JOIN m_bank_holiday_region r ON r.location_code = l.location_code
              WHERE l.location_code = :locationCode`,
            { replacements: { locationCode }, type: QueryTypes.SELECT });
        if (!row) return false;
        const gst = String(row.gst_number || '').trim().slice(0, 2);
        if (SANKRANTI_GST.includes(gst)) return true;
        return /telangana|andhra/i.test(row.state_name || '');
    });
}

function withYear(f, year) {
    return Object.assign({}, f, { greet: f.greet.replace('{Y}', year) });
}

async function festivalFor(req) {
    const now = istNow();
    const m = now.getUTCMonth() + 1, d = now.getUTCDate();
    const newYear = m === 12 ? now.getUTCFullYear() + 1 : now.getUTCFullYear();

    const preview = req.query && FESTS[req.query.pmFest];
    if (preview) return withYear(preview, newYear);

    if (m === 12 && (d === 24 || d === 25)) return FESTS.xmas;
    if ((m === 12 && d === 31) || (m === 1 && d === 1)) return withYear(FESTS.newyear, newYear);
    if (m === 1 && d >= 13 && d <= 16) {
        const loc = req.user && req.user.location_code;
        return (await isSankrantiBunk(loc)) ? FESTS.sankranti : FESTS.pongal;
    }
    return null;
}

// Page loads only; never blocks the page.
async function festivalDoodleMiddleware(req, res, next) {
    res.locals.pmFest = null;
    if (req.user && req.method === 'GET' && /text\/html/.test(req.headers.accept || '')) {
        try {
            res.locals.pmFest = await festivalFor(req);
        } catch (e) {
            console.error('Festival doodle lookup failed (page unaffected):', e.message);
        }
    }
    next();
}

module.exports = { festivalDoodleMiddleware, festivalFor };
