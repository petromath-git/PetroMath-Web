// services/quick-access-service.js
// Quick Access: a user's most-used menus, shown at the top of the desktop
// sidebar (views/mixins/quick-access-mixins.pug) and as shortcut tiles on the
// phone home page (/m).
//
// How the list is picked, per person and location:
//   1. Menus the user pinned (m_user_menu_pref PIN), in their order.
//   2. Then their most-used menus: distinct days each page was opened in the
//      last 30 days (t_user_activity_log, written by utils/route-logger.js).
//      Distinct days, not hits, so a report refreshed 40 times in one sitting
//      does not push out Day Close, opened once every day. Needs 3+ days.
//   3. Then what everyone at this bunk uses most (fills the list for new users).
// The user picks how many to show (COUNT row, default 3).
// Menus the user hid (HIDE) are never suggested. Only menus in the user's own
// menu (req.user.menuDetails) can appear, so access rules still apply.
//
// Gated by the QUICK_ACCESS_ENABLED location setting (default N); a user can
// also turn it off for themselves (OFF row, menu_code '*').

const db = require('../db/db-connection');
const { QueryTypes } = require('sequelize');
const requestCache = require('../utils/request-cache');
const { getLocationConfigValue } = require('../utils/location-config');

const MAX_ITEMS = 6;            // most a user can choose to show
const DEFAULT_COUNT = 3;        // shown until the user picks another number (Edit → Show N items)
const PHONE_ITEMS = 4;          // the phone shows min(count, PHONE_ITEMS)
const MIN_DAYS = 3;
const LOOKBACK_DAYS = 30;
const USER_TTL_MS = 10 * 60 * 1000;
const BUNK_TTL_MS = 30 * 60 * 1000;
// Never use a slot on these. /home (Cashier Shift) is allowed: it is the
// screen most people use most.
const SKIP_PATHS = new Set(['/', '/m', '/home-customer', '/dsm-entry', '/logout', '/help']);
// Roles with a single-purpose landing page (same list as the phone tile home)
const EXCLUDED_ROLES = new Set(['Cashier', 'Customer', 'TeleCaller']);

const q = (sql, replacements) => db.sequelize.query(sql, { replacements, type: QueryTypes.SELECT });

function pathOf(url) {
    if (!url) return '';
    const p = String(url).split('?')[0].split('#')[0];
    return p.length > 1 ? p.replace(/\/+$/, '') : p;
}

// The menus a user can open, one entry per page (parents of sub-menus have no
// page of their own and are left out).
function leafMenus(menuDetails) {
    const menus = menuDetails || [];
    const hasChildren = new Set(menus.filter(m => m.parent_code).map(m => m.parent_code));
    const seen = new Set();
    const out = [];
    menus.forEach(m => {
        if (!m.url_path || hasChildren.has(m.menu_code) || seen.has(m.menu_code)) return;
        const path = pathOf(m.url_path);
        if (!path || SKIP_PATHS.has(path)) return;
        seen.add(m.menu_code);
        out.push({
            code: m.menu_code,
            name: m.menu_name,
            url: m.url_path,
            path,
            icon: (m.icon && m.icon !== 'bi-circle') ? m.icon : 'bi-grid',
            group: m.group_name || 'Administration'
        });
    });
    return out;
}

// route_path -> menu: exact page, else the longest menu path it sits under
// (/tank-receipt/edit/5 counts for /tank-receipt).
function menuForPath(routePath, menus) {
    let best = null;
    for (const m of menus) {
        if (routePath === m.path) return m;
        if (routePath.startsWith(m.path + '/') && (!best || m.path.length > best.path.length)) best = m;
    }
    return best;
}

function daysByMenu(rows, menus) {
    const days = {};
    rows.forEach(r => {
        const m = menuForPath(r.route_path, menus);
        if (m) days[m.code] = Math.max(days[m.code] || 0, Number(r.days) || 0);
    });
    return days;
}

async function isEnabledForLocation(locationCode) {
    const v = await requestCache.getOrLoad('config:QUICK_ACCESS_ENABLED:' + locationCode, 60_000,
        () => getLocationConfigValue(locationCode, 'QUICK_ACCESS_ENABLED', 'N'));
    return v === 'Y';
}

function personUsage(personId, locationCode) {
    // MySQL runs on UTC; count days in IST
    return q(`SELECT route_path, COUNT(DISTINCT DATE(access_timestamp + INTERVAL 330 MINUTE)) AS days
                FROM t_user_activity_log
               WHERE person_id = ? AND location_code = ? AND route_method = 'GET'
                 AND access_timestamp >= NOW() - INTERVAL ${LOOKBACK_DAYS} DAY
               GROUP BY route_path`, [personId, locationCode]);
}

function bunkUsage(locationCode) {
    return requestCache.getOrLoad('qa:bunk:' + locationCode, BUNK_TTL_MS, () =>
        q(`SELECT route_path,
                  COUNT(DISTINCT person_id, DATE(access_timestamp + INTERVAL 330 MINUTE)) AS days
             FROM t_user_activity_log
            WHERE location_code = ? AND route_method = 'GET' AND person_id IS NOT NULL
              AND access_timestamp >= NOW() - INTERVAL ${LOOKBACK_DAYS} DAY
            GROUP BY route_path`, [locationCode]));
}

function loadPrefs(personId, locationCode) {
    return q(`SELECT menu_code, pref_type, sequence FROM m_user_menu_pref
               WHERE person_id = ? AND location_code = ?
               ORDER BY sequence, pref_id`, [personId, locationCode]);
}

async function compute(user) {
    const menus = leafMenus(user.menuDetails);
    const byCode = {};
    menus.forEach(m => { byCode[m.code] = m; });

    const [prefs, mine, bunk] = await Promise.all([
        loadPrefs(user.Person_id, user.location_code),
        personUsage(user.Person_id, user.location_code),
        bunkUsage(user.location_code)
    ]);

    const pins = prefs.filter(p => p.pref_type === 'PIN' && byCode[p.menu_code]).map(p => p.menu_code);
    const hidden = prefs.filter(p => p.pref_type === 'HIDE').map(p => p.menu_code);
    const show = !prefs.some(p => p.pref_type === 'OFF');
    const countRow = prefs.find(p => p.pref_type === 'COUNT');
    const count = countRow ? Math.min(MAX_ITEMS, Math.max(1, Number(countRow.sequence) || DEFAULT_COUNT)) : DEFAULT_COUNT;

    const myDays = daysByMenu(mine, menus);
    const bunkDays = daysByMenu(bunk, menus);

    const items = [];
    const taken = new Set();
    const add = (code, why) => {
        if (items.length >= count || taken.has(code) || !byCode[code]) return;
        if (why !== 'pinned' && hidden.includes(code)) return;
        taken.add(code);
        items.push(Object.assign({}, byCode[code], { why, pinned: why === 'pinned', days: myDays[code] || 0 }));
    };
    pins.forEach(c => add(c, 'pinned'));
    Object.keys(myDays).filter(c => myDays[c] >= MIN_DAYS)
        .sort((a, b) => myDays[b] - myDays[a]).forEach(c => add(c, 'used'));
    Object.keys(bunkDays).sort((a, b) => bunkDays[b] - bunkDays[a]).forEach(c => add(c, 'bunk'));

    return { items, pins, hidden, show, count, codes: menus.map(m => m.code) };
}

function cacheKey(user) {
    return `qa:user:${user.Person_id}:${user.location_code}:${user.Role}`;
}

// For res.locals: null when Quick Access does not apply to this user/bunk.
async function getQuickAccess(user) {
    if (!user || !user.Person_id || !user.location_code || EXCLUDED_ROLES.has(user.Role)) return null;
    if (!(await isEnabledForLocation(user.location_code))) return null;
    const data = await requestCache.getOrLoad(cacheKey(user), USER_TTL_MS, () => compute(user));
    return Object.assign({ phoneItems: PHONE_ITEMS, maxItems: MAX_ITEMS }, data);
}

// Replace the user's choices for this location with the given ones.
async function savePrefs(user, { pins, hidden, show, count }) {
    const allowed = new Set(leafMenus(user.menuDetails).map(m => m.code));
    const clean = (list) => Array.from(new Set((Array.isArray(list) ? list : [])
        .filter(c => typeof c === 'string' && allowed.has(c))));
    const pinList = clean(pins).slice(0, MAX_ITEMS);
    const hideList = clean(hidden).filter(c => !pinList.includes(c)).slice(0, 200);

    const rows = [];
    pinList.forEach((c, i) => rows.push([c, 'PIN', i]));
    hideList.forEach(c => rows.push([c, 'HIDE', 0]));
    if (show === false) rows.push(['*', 'OFF', 0]);
    const n = parseInt(count, 10);
    if (n >= 1 && n <= MAX_ITEMS && n !== DEFAULT_COUNT) rows.push(['#COUNT', 'COUNT', n]);

    await db.sequelize.transaction(async (t) => {
        await db.sequelize.query('DELETE FROM m_user_menu_pref WHERE person_id = ? AND location_code = ?',
            { replacements: [user.Person_id, user.location_code], transaction: t });
        for (const [code, type, seq] of rows) {
            await db.sequelize.query(
                `INSERT INTO m_user_menu_pref (person_id, location_code, menu_code, pref_type, sequence)
                 VALUES (?, ?, ?, ?, ?)`,
                { replacements: [user.Person_id, user.location_code, code, type, seq], transaction: t });
        }
    });
    requestCache.invalidate(`qa:user:${user.Person_id}:${user.location_code}:`);
    return getQuickAccess(user);
}

// What the browser needs to draw the list
function toClient(qa) {
    if (!qa) return null;
    return {
        items: qa.items.map(i => ({ code: i.code, name: i.name, url: i.url, icon: i.icon, pinned: i.pinned })),
        pins: qa.pins,
        hidden: qa.hidden,
        show: qa.show,
        count: qa.count,
        codes: qa.codes,   // menus that can be pinned
        phoneItems: Math.min(qa.count, qa.phoneItems),
        maxItems: qa.maxItems
    };
}

module.exports = { getQuickAccess, savePrefs, toClient, leafMenus, EXCLUDED_ROLES };
