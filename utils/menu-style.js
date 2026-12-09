// utils/menu-style.js
// Colour + icon per menu group, shared by the desktop sidebar (views/layout.pug,
// via app.locals.menuStyle) and the phone tile home (utils/mobile-menu.js).
// Keyed on the group's name/code rather than its position, so a group keeps
// the same colour for every role/location and on desktop and phone alike.
// user_menu_cache has no group_icon column, hence the keyword match.

const GROUP_STYLES = [
    { re: /clos|shift|operation|daily|dsr/,               icon: 'bi-fuel-pump-fill',         g1: '#f7971e', g2: '#f76b1c' },
    { re: /report/,                                       icon: 'bi-bar-chart-fill',         g1: '#4facfe', g2: '#2b6cff' },
    { re: /gst|tax/,                                      icon: 'bi-receipt-cutoff',         g1: '#f43f5e', g2: '#be123c' },
    { re: /bank|recon/,                                   icon: 'bi-bank2',                  g1: '#22d3ee', g2: '#0e7490' },
    { re: /account|ledger|\bgl\b|tally|journal/,          icon: 'bi-journal-bookmark-fill',  g1: '#34d399', g2: '#059669' },
    { re: /cash|expense|payment/,                         icon: 'bi-cash-stack',             g1: '#a3e635', g2: '#4d7c0f' },
    { re: /stock|tank|inventor|purchase|lube|oil|invoice/,icon: 'bi-box-seam-fill',          g1: '#a78bfa', g2: '#7c3aed' },
    { re: /credit|customer/,                              icon: 'bi-people-fill',            g1: '#38bdf8', g2: '#0369a1' },
    { re: /employee|staff|payroll/,                       icon: 'bi-person-badge-fill',      g1: '#2dd4bf', g2: '#0f766e' },
    { re: /transport|freight|truck|fleet/,                icon: 'bi-truck',                  g1: '#fb923c', g2: '#c2410c' },
    { re: /lead|market|campaign|outreach/,                icon: 'bi-megaphone-fill',         g1: '#facc15', g2: '#ca8a04' },
    { re: /billing|platform|subscription/,                icon: 'bi-credit-card-2-front-fill', g1: '#c084fc', g2: '#9333ea' },
    { re: /setup|master|config/,                          icon: 'bi-gear-fill',              g1: '#f857a6', g2: '#ff5858' },
    { re: /admin|user|role|permission|security/,          icon: 'bi-shield-lock-fill',       g1: '#818cf8', g2: '#4338ca' },
    { re: /help|support|ticket/,                          icon: 'bi-life-preserver',         g1: '#94a3b8', g2: '#475569' }
];

const FALLBACK_ICON = 'bi-grid-fill';

// Unknown groups: pick a colour from the list by a hash of the code, so it is
// still stable everywhere.
function hashIndex(s, n) {
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return h % n;
}

function groupStyle(groupName, groupCode) {
    const key = `${groupName || ''} ${groupCode || ''}`.toLowerCase();
    const hit = GROUP_STYLES.find(s => s.re.test(key));
    if (hit) return { icon: hit.icon, g1: hit.g1, g2: hit.g2 };
    const pick = GROUP_STYLES[hashIndex(key, GROUP_STYLES.length)];
    return { icon: FALLBACK_ICON, g1: pick.g1, g2: pick.g2 };
}

// Inline style that sets the CSS variables the sidebar rules read.
function groupCssVars(groupName, groupCode) {
    const s = groupStyle(groupName, groupCode);
    return `--g1:${s.g1};--g2:${s.g2};`;
}

module.exports = { groupStyle, groupCssVars };
