// utils/mobile-menu.js
// Turns req.user.menuDetails (the role/location-filtered menu cache) into
// tile groups for the phone home page (/m). Grouping mirrors the sidebar in
// layout.pug: a child item belongs to its parent's group, and sub-dropdowns
// (e.g. Transactions, Reports) are flattened into their group — a phone home
// screen should be one level deep, not a tree.

// Colour + header icon per group come from utils/menu-style.js, the same
// source as the desktop sidebar, so a group looks the same on both.
const { groupStyle } = require('./menu-style');

const FALLBACK_ICON = 'bi-grid';

function buildMobileMenuGroups(menuDetails) {
    const menus = menuDetails || [];
    const childrenByParent = {};
    menus.forEach(m => {
        if (m.parent_code) {
            (childrenByParent[m.parent_code] = childrenByParent[m.parent_code] || []).push(m);
        }
    });

    const groups = {};
    const seenUrls = new Set();
    const addItem = (group, m) => {
        if (!m.url_path || seenUrls.has(m.url_path)) return;
        seenUrls.add(m.url_path);
        group.items.push({
            code: m.menu_code,
            name: m.menu_name,
            url: m.url_path,
            icon: (m.icon && m.icon !== 'bi-circle') ? m.icon : FALLBACK_ICON
        });
    };

    menus.forEach(m => {
        if (m.parent_code) return;
        const code = (m.group_name && m.group_code) ? m.group_code : 'ADMIN';
        const group = groups[code] = groups[code] || {
            code,
            name: (m.group_name && m.group_code) ? m.group_name : 'Administration',
            sequence: parseInt(m.group_sequence || 999),
            items: []
        };
        const children = childrenByParent[m.menu_code] || [];
        if (children.length === 0) {
            addItem(group, m);
        } else {
            children.forEach(c => addItem(group, c));
        }
    });

    return Object.values(groups)
        .filter(g => g.items.length > 0)
        .sort((a, b) => a.sequence - b.sequence)
        .map(g => Object.assign(g, groupStyle(g.name, g.code)));
}

// Phones get the tile home; tablets/desktops keep the existing landing page.
// req.session.forceDesktop (set by ?pmDesktop=1, app.js) treats a phone as a desktop for that login,
// for testing the desktop page on a phone whose browser has no working "Desktop site" option.
function isPhone(req) {
    if (req.session && req.session.forceDesktop) return false;
    const ua = (req.headers && req.headers['user-agent']) || '';
    return /Mobi|Android.+Mobile|iPhone|iPod/i.test(ua);
}

module.exports = { buildMobileMenuGroups, isPhone };
