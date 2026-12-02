// services/trial-bunk-service.js
//
// Trial Bunks (tkt #517). After a sales pitch, a prospect gets their own made-up
// bunk on prod for 2-3 days: fuels, lubes, tanks, nozzles, cashiers, credit
// customers and ~6 weeks of past closed shifts, so they can open and close a
// shift and run the statements straight away.
//
// - Codes TRIAL01, TRIAL02, ... are never reused, so nothing left over from one
//   prospect can show up in the next one's bunk.
// - The login (TRIALnn-ADMIN, role Admin) and the bunk stop working the day
//   after end_date: m_persons / m_location effective_end_date = end_date + 1,
//   so the existing login and session checks apply.
// - m_trial_bunk is also the permanent history. The nightly job marks ended
//   trials and deletes a trial's data 7 days after its end date; the row stays,
//   with the shift/bill/receipt counts copied in. Logins and page visits stay
//   in t_login_logs / t_user_activity_log.
//
// The made-up data is the DEMO bunk's (tools/videos/demo-location.js), minus the
// video-only parts (real lube supplier, customer portal login).
const crypto = require('crypto');
const bcrypt = require('bcrypt');
const moment = require('moment');
const cron = require('node-cron');
const { QueryTypes } = require('sequelize');
const db = require('../db/db-connection');
const requestCache = require('../utils/request-cache');
const { getLocationConfigValue } = require('../utils/location-config');

const CODE_PREFIX = 'TRIAL';
const CODE_RE = /^TRIAL\d{2,3}$/;
const SEED_BY = 'trial-seed';      // created_by on everything the seed writes
const LOCATION_CREATED_BY = 'trial';
const PURGE_AFTER_DAYS = 7;        // data deleted this many days after the end date
const DEFAULT_MAX_ACTIVE = 10;
const DEFAULT_CONTACT_PHONE = '+91 63823 95671';
const TEMPLATE_LOC = 'MUE';        // account heads and ledger rules copied from here, as onboarding does
const HISTORY_DAYS = 42;           // closed shifts seeded for this many days, up to yesterday

const isTrialCode = (code) => CODE_RE.test(String(code || ''));
const today = () => moment().format('YYYY-MM-DD');
const addDays = (ymd, n) => moment(ymd, 'YYYY-MM-DD').add(n, 'days').format('YYYY-MM-DD');

// ── Made-up bunk ─────────────────────────────────────────────────────────────
const CONFIG = {
    PUMP_OPENING_READING_READONLY: 'Y',
    MAX_DAYS_ALLOWED_BACK_DATE_CLOSING: '2',
    SHOW_2T_SALES_TAB: 'N',
    SHOW_EXSHORT_BREAKDOWN: 'Y',
    ALLOW_CREDIT_RECEIPTS_IN_CLOSING: 'Y',
    ALLOW_EMPLOYEE_ADVANCE_IN_CLOSING: 'Y',
    // With the two tabs above, cashflow must be on (see demo-location.js)
    CASHFLOW_ENABLED: 'true',
};
const EMPLOYEES = [['E001', 'ARUN KUMAR', 'Cashier'], ['E002', 'SELVI M', 'Cashier'], ['E003', 'RAJESH P', 'Pump Attendant'],
    ['E004', 'MURUGAN S', 'Cashier']];
const FUELS = [['MS', 100.80, '217,234,211'], ['HSD', 92.40, '172,197,220'], ['XP95', 108.50, '234,209,220']];
const LUBES = [
    ['ENGINE OIL 4T 1 LTR', 420], ['ENGINE OIL 4T 500 ML', 230], ['GEAR OIL 90 1 LTR', 355],
    ['COOLANT 1 LTR', 250], ['BRAKE OIL 500 ML', 220], ['DISTILLED WATER 1 LTR', 40],
    ['2T LOOSE', 440, 'LIT'], ['4T 20W40 1 LTR', 518],
];
const TANKS = [['T1', 'MS', 20000], ['T2', 'HSD', 20000], ['T3', 'XP95', 15000]];
// nozzle, product, tank, today's opening meter reading, display order
const NOZZLES = [
    ['MS-1', 'MS', 'T1', 245310.500, 1], ['MS-2', 'MS', 'T1', 187642.250, 2],
    ['HSD-1', 'HSD', 'T2', 412785.750, 3], ['HSD-2', 'HSD', 'T2', 298413.000, 4],
    ['XP-1', 'XP95', 'T3', 56230.400, 5],
];
const LITRES = { 'MS-1': [700, 200], 'MS-2': [500, 150], 'HSD-1': [1100, 300], 'HSD-2': [900, 250], 'XP-1': [80, 40] };
const STAFF = [['ARUN KUMAR', 'Cashier'], ['SELVI M', 'Cashier'], ['KARTHIK R', 'Cashier'], ['MURUGAN S', 'Cashier']];
const CUSTOMERS = [
    ['SRI LAKSHMI TRANSPORTS', ['TN33 AB 1234', 'TN33 AB 5678']],
    ['KAVERI ROADWAYS', ['TN56 C 4321']],
    ['GREEN VALLEY SCHOOL', ['TN33 BZ 0909']],
    ['ERODE TEXTILE TRADERS', ['TN33 Q 7777']],
];
const FILL_WEIGHT = { 'SRI LAKSHMI TRANSPORTS': 0.85, 'KAVERI ROADWAYS': 0.5, 'GREEN VALLEY SCHOOL': 0.25, 'ERODE TEXTILE TRADERS': 0.2 };
const DIGITAL = ['PAYTM', 'CARD SWIPE', 'FLEET CARD'];

// ── Small query helpers (all inside one transaction) ─────────────────────────
function helpers(t) {
    const sel = (sql, params = []) => db.sequelize.query(sql, { replacements: params, type: QueryTypes.SELECT, transaction: t });
    const one = async (sql, params) => (await sel(sql, params))[0];
    const run = (sql, params = []) => db.sequelize.query(sql, { replacements: params, transaction: t });
    // INSERT returning the new id
    const ins = async (sql, params = []) => {
        const [id] = await db.sequelize.query(sql, { replacements: params, type: QueryTypes.INSERT, transaction: t });
        return id;
    };
    return { sel, one, run, ins };
}

async function getSettings() {
    const max = parseInt(await getLocationConfigValue('*', 'TRIAL_MAX_ACTIVE', String(DEFAULT_MAX_ACTIVE)), 10);
    const phone = await getLocationConfigValue('*', 'TRIAL_CONTACT_PHONE', DEFAULT_CONTACT_PHONE);
    return { maxActive: Number.isFinite(max) && max > 0 ? max : DEFAULT_MAX_ACTIVE, contactPhone: phone || DEFAULT_CONTACT_PHONE };
}

// Easy to type on a phone: a word and four digits, e.g. "diesel4821"
function newPassword() {
    const words = ['diesel', 'petrol', 'pump', 'tank', 'meter', 'nozzle', 'shift', 'fuel'];
    return words[crypto.randomInt(words.length)] + String(crypto.randomInt(1000, 10000));
}

const cleanPhone = (p) => String(p || '').replace(/\D/g, '').slice(-10);

async function countActive() {
    const [r] = await db.sequelize.query(
        `SELECT COUNT(*) AS n FROM m_trial_bunk WHERE status = 'ACTIVE' AND end_date >= ?`,
        { replacements: [today()], type: QueryTypes.SELECT });
    return Number(r.n);
}

async function getTrial(trialId) {
    const [r] = await db.sequelize.query('SELECT * FROM m_trial_bunk WHERE trial_id = ?',
        { replacements: [trialId], type: QueryTypes.SELECT });
    return r || null;
}

async function getTrialByCode(code) {
    if (!isTrialCode(code)) return null;
    const [r] = await db.sequelize.query('SELECT * FROM m_trial_bunk WHERE location_code = ?',
        { replacements: [code], type: QueryTypes.SELECT });
    return r || null;
}

// Cached for the per-request middleware (banner, first-login form)
function getTrialByCodeCached(code) {
    return requestCache.getOrLoad('trial:' + code, 30_000, () => getTrialByCode(code));
}

function forgetTrial(trial) {
    requestCache.invalidate('trial:' + trial.location_code);
    requestCache.invalidate('person:' + trial.login_name);
    requestCache.invalidate('locations:superuser');
}

// ── Create ───────────────────────────────────────────────────────────────────
// Returns { trial, password }. Throws an Error with a user-facing message.
async function createTrial({ phone, days, notes }, user) {
    const ph = cleanPhone(phone);
    if (ph.length !== 10) throw new Error('Enter the prospect\'s 10-digit mobile number.');
    const d = parseInt(days, 10);
    if (![2, 3].includes(d)) throw new Error('A trial is for 2 or 3 days.');

    const { maxActive } = await getSettings();
    const t = await db.sequelize.transaction();
    try {
        const { sel, one, run, ins } = helpers(t);
        // Lock the trial list so two people creating at once can't pass the cap together
        await sel('SELECT trial_id FROM m_trial_bunk FOR UPDATE');
        const active = await one(`SELECT COUNT(*) AS n FROM m_trial_bunk WHERE status = 'ACTIVE' AND end_date >= ?`, [today()]);
        if (Number(active.n) >= maxActive) {
            throw new Error(`${maxActive} trials are already running. End one before giving a new trial.`);
        }
        const dup = await one(`SELECT location_code FROM m_trial_bunk WHERE status = 'ACTIVE' AND end_date >= ? AND phone = ?`, [today(), ph]);
        if (dup) throw new Error(`This phone number already has a running trial (${dup.location_code}).`);

        // Next code, never reused
        const last = await one(`SELECT MAX(CAST(SUBSTRING(location_code, ${CODE_PREFIX.length + 1}) AS UNSIGNED)) AS n FROM m_trial_bunk`);
        let num = Number(last.n || 0) + 1;
        let code;
        for (;;) {
            code = CODE_PREFIX + String(num).padStart(2, '0');
            const taken = await one(`SELECT (SELECT COUNT(*) FROM m_location WHERE location_code = ?)
                                          + (SELECT COUNT(*) FROM m_persons WHERE User_Name = ?) AS n`, [code, code + '-ADMIN']);
            if (!Number(taken.n)) break;
            num++;
        }
        if (code.length > 10) throw new Error('Trial codes have run out (TRIAL999). Ask for a code change.');

        const lead = await one(`SELECT lead_id, bunk_name FROM t_dealer_lead
                                 WHERE RIGHT(REPLACE(REPLACE(phone_number, ' ', ''), '-', ''), 10) = ?
                                 ORDER BY lead_id DESC LIMIT 1`, [ph]);
        const start = today();
        const end = addDays(start, d - 1);
        const loginName = code + '-ADMIN';
        const password = newPassword();
        const hash = await bcrypt.hash(password, 10);
        const by = user.User_Name;

        const trialId = await ins(`INSERT INTO m_trial_bunk (location_code, login_name, phone, lead_id, days, start_date, end_date, status, notes, created_by, updated_by)
                                   VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?)`,
            [code, loginName, ph, lead ? lead.lead_id : null, d, start, end, (notes || '').slice(0, 500) || null, by, by]);

        const personId = await seedBunk(helpers(t), code, { loginName, hash, end });
        await run('UPDATE m_trial_bunk SET person_id = ? WHERE trial_id = ?', [personId, trialId]);

        if (lead) {
            const cur = await one('SELECT status, assigned_to FROM t_dealer_lead WHERE lead_id = ?', [lead.lead_id]);
            await run(`INSERT INTO t_dealer_lead_activity (lead_id, activity_type, outcome, notes, status_after, assigned_to_after, created_by_id, created_by)
                       VALUES (?, 'NOTE', 'OTHER', ?, ?, ?, ?, ?)`,
                [lead.lead_id, `Trial bunk ${code} given for ${d} days, till ${moment(end).format('DD-MMM-YYYY')}. Login ${loginName}.`,
                    cur.status, cur.assigned_to, user.Person_id, by]);
        }

        await t.commit();
        // New location: build its menus (Admin login has none until this runs)
        await db.sequelize.query('CALL RefreshMenuCache()');
        requestCache.invalidate('locations:superuser');
        return { trial: await getTrial(trialId), password };
    } catch (err) {
        await t.rollback();
        throw err;
    }
}

// Writes the made-up bunk. Returns the Admin login's Person_id.
async function seedBunk({ sel, one, run, ins }, LOC, { loginName, hash, end }) {
    const num = LOC.slice(CODE_PREFIX.length);
    const personEnd = addDays(end, 1);
    const histStart = addDays(today(), -HISTORY_DAYS);

    // Location (its insert trigger seeds expenses, cashflow heads and the SAP account)
    await run(`INSERT INTO m_location (location_code, location_name, address, place, company_name, start_date, effective_end_date,
                 created_by, updated_by, creation_date)
               VALUES (?, ?, 'TRIAL', NULL, 'IOCL', ?, ?, ?, ?, NOW())`,
    [LOC, `TRIAL BUNK ${num} (TRIAL)`, histStart, personEnd, LOCATION_CREATED_BY, LOCATION_CREATED_BY]);

    // On beta a location can sign in only with an active canary row (Beta Access screen)
    if (process.env.APP_VERSION === 'canary') {
        await run(`INSERT INTO m_version_routing (location_code, app_version, effective_start_date, effective_end_date, updated_by)
                   VALUES (?, 'canary', NOW(), NULL, ?)`, [LOC, SEED_BY]);
    }

    // Managers see Digital Reconciliation only where granted per location
    await run(`INSERT INTO m_menu_access_override (role, location_code, menu_code, allowed, effective_start_date, created_by, updated_by)
               VALUES ('Manager', ?, 'REPORT_DIGITAL_RECON', 1, ?, ?, ?)`, [LOC, histStart, SEED_BY, SEED_BY]);

    const config = { ...CONFIG, GOLIVE_DATE: histStart };
    for (const [name, value] of Object.entries(config)) {
        await run(`INSERT INTO m_location_config (location_code, setting_name, setting_value, effective_start_date, effective_end_date, created_by, updated_by)
                   VALUES (?, ?, ?, ?, '9999-12-31', ?, ?)`, [LOC, name, value, histStart, SEED_BY, SEED_BY]);
    }

    // Products
    const productId = {};
    for (const [name, price, rgb] of FUELS) {
        productId[name] = await ins(`INSERT INTO m_product (product_name, location_code, qty, unit, price, is_tank_product, rgb_color, hsn_code,
                   cgst_percent, sgst_percent, product_type, sku_name, created_by, updated_by)
                 VALUES (?, ?, 1, 'LIT', ?, 1, ?, '271019', 0, 0, ?, ?, ?, ?)`,
        [name, LOC, price, rgb, name === 'XP95' ? null : name, name, SEED_BY, SEED_BY]);
    }
    for (const [name, price, unit = 'NOS'] of LUBES) {
        await run(`INSERT INTO m_product (product_name, location_code, qty, unit, price, is_lube_product, hsn_code,
                   cgst_percent, sgst_percent, sku_name, created_by, updated_by)
                 VALUES (?, ?, 1, ?, ?, 1, '27101973', 9, 9, ?, ?, ?)`, [name, LOC, unit, price, name, SEED_BY, SEED_BY]);
    }

    // Tanks and nozzles
    const tankId = {};
    for (const [code, product, capacity] of TANKS) {
        tankId[code] = await ins(`INSERT INTO m_tank (tank_code, product_code, location_code, tank_orig_capacity, tank_opening_stock,
                   effective_start_date, effective_end_date, created_by, updated_by, creation_date)
                 VALUES (?, ?, ?, ?, 0, ?, '9999-12-31', ?, ?, NOW())`, [code, product, LOC, capacity, histStart, SEED_BY, SEED_BY]);
    }
    const pumps = [];
    for (const [code, product, tank, opening, order] of NOZZLES) {
        const pumpId = await ins(`INSERT INTO m_pump (pump_code, pump_make, product_code, opening_reading, location_code, effective_start_date, effective_end_date,
             current_stamping_date, Stamping_due, display_order, created_by, updated_by)
           VALUES (?, 'GVR', ?, ?, ?, ?, '9999-12-31', ?, ?, ?, ?, ?)`,
        [code, product, opening, LOC, histStart, histStart, addDays(histStart, 365), order, SEED_BY, SEED_BY]);
        await run(`INSERT INTO m_pump_tank (pump_id, tank_id, location_code, effective_start_date, effective_end_date, created_by, updated_by)
                 VALUES (?, ?, ?, ?, '9999-12-31', ?, ?)`, [pumpId, tankId[tank], LOC, histStart, SEED_BY, SEED_BY]);
        pumps.push({ code, product, id: pumpId, opening });
    }

    // The prospect's login (Admin: owner level) and the cashiers
    const personId = await ins(`INSERT INTO m_persons (Person_Name, User_Name, Password, Role, location_code, effective_start_date, effective_end_date,
                 created_by, updated_by, creation_date)
               VALUES ('TRIAL OWNER', ?, ?, 'Admin', ?, ?, ?, ?, ?, NOW())`,
    [loginName, hash, LOC, histStart, personEnd, SEED_BY, SEED_BY]);
    for (const [name, role] of STAFF) {
        await run(`INSERT INTO m_persons (Person_Name, Role, location_code, effective_start_date, effective_end_date, created_by, updated_by, creation_date)
                 VALUES (?, ?, ?, ?, '9999-12-31', ?, ?, NOW())`, [name, role, LOC, histStart, SEED_BY, SEED_BY]);
    }
    for (const [code, name, designation] of EMPLOYEES) {
        await run(`INSERT INTO m_employee (employee_code, location_code, name, designation, joined_date, is_active, created_by, updated_by)
                 VALUES (?, ?, ?, ?, ?, 'Y', ?, ?)`, [code, LOC, name, designation, histStart, SEED_BY, SEED_BY]);
    }

    // Credit customers with vehicles, and digital payment vendors
    const customers = [];
    for (const [name, vehicles] of CUSTOMERS) {
        const id = await ins(`INSERT INTO m_credit_list (Company_Name, location_code, card_flag, Opening_Balance, type, short_name,
             effective_start_date, effective_end_date, creation_date, created_by, updated_by)
           VALUES (?, ?, 'N', 0, 'Credit', ?, ?, '9999-12-31', NOW(), ?, ?)`, [name, LOC, name.substring(0, 20), histStart, SEED_BY, SEED_BY]);
        const vs = [];
        for (const v of vehicles) {
            const vid = await ins(`INSERT INTO m_creditlist_vehicles (creditlist_id, vehicle_number, vehicle_type, effective_start_date, effective_end_date,
                     created_by, updated_by, creation_date)
                   VALUES (?, ?, 'TRUCK', ?, '9999-12-31', ?, ?, NOW())`, [id, v, histStart, SEED_BY, SEED_BY]);
            vs.push({ vehicle_id: vid, vehicle_number: v });
        }
        customers.push({ name, id, vehicles: vs, due: 0 });
    }
    const digital = {};
    for (const name of DIGITAL) {
        digital[name] = await ins(`INSERT INTO m_credit_list (Company_Name, location_code, card_flag, Opening_Balance, type, short_name,
                   effective_start_date, effective_end_date, creation_date, created_by, updated_by)
                 VALUES (?, ?, 'Y', 0, 'Credit', ?, ?, '9999-12-31', NOW(), ?, ?)`, [name, LOC, name, histStart, SEED_BY, SEED_BY]);
    }

    // Bank account (bank_name IOB picks the IOB statement template), and the SAP account the location trigger made
    const acct = '9876' + String(num).padStart(11, '0');
    const bankId = await ins(`INSERT INTO m_bank (bank_name, bank_branch, account_number, ifsc_code, location_code, type, account_nickname, ledger_name,
           internal_flag, is_oil_company, active_flag, created_by, updated_by)
         VALUES ('IOB', 'MAIN BRANCH', ?, 'IOBA0001234', ?, 'Current', ?, ?, 'Y', 'N', 'Y', ?, ?)`,
    [acct, LOC, 'IOB CA ' + acct.slice(-4), 'INDIAN OVERSEAS BANK CA ' + acct.slice(-4), SEED_BY, SEED_BY]);
    const sap = await one("SELECT bank_id FROM m_bank WHERE location_code = ? AND is_oil_company = 'Y' ORDER BY bank_id LIMIT 1", [LOC]);
    if (sap) {
        await run('UPDATE m_bank SET account_number = ?, account_nickname = ? WHERE bank_id = ?',
            ['3021' + String(num).padStart(10, '0'), 'SAP-' + String(num).padStart(6, '0'), sap.bank_id]);
    }

    // Account heads and per-bank ledger rules, copied from the template location as onboarding does
    await run(`INSERT INTO m_account_heads (location_code, account_head_name, account_head_type, allowed_entry_type, notes_required_flag,
               active_flag, effective_start_date, effective_end_date, created_by, updated_by, creation_date, updation_date)
             SELECT ?, ah.account_head_name, ah.account_head_type, ah.allowed_entry_type, ah.notes_required_flag,
               ah.active_flag, ah.effective_start_date, ah.effective_end_date, ?, ?, NOW(), NOW()
             FROM m_account_heads ah
             WHERE ah.location_code = ? AND ah.account_head_name <> '2T Oil'
               AND NOT EXISTS (SELECT 1 FROM m_account_heads x WHERE x.location_code = ? AND x.account_head_name = ah.account_head_name)`,
    [LOC, SEED_BY, SEED_BY, TEMPLATE_LOC, LOC]);
    await run('CALL init_sap_static_ledger_rules(?, ?)', [LOC, TEMPLATE_LOC]);
    await run('CALL init_internal_static_ledger_rules(?, ?)', [LOC, TEMPLATE_LOC]);
    // Skips a rule the two procedures above already made (unique on location, bank, source, party)
    const addRule = (bId, sourceType, externalId, entryType) => run(
        `INSERT INTO m_ledger_rules (location_code, bank_id, source_type, external_id, allowed_entry_type, notes_required_flag,
                 allow_split_flag, applies_to_cashflow, effective_start_date, effective_end_date, created_by, updated_by)
               SELECT ?, ?, ?, ?, ?, 'N', 'N', 'N', ?, '2400-01-01', ?, ?
               FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM m_ledger_rules
                   WHERE location_code = ? AND bank_id = ? AND source_type = ? AND external_id = ?)`,
        [LOC, bId, sourceType, externalId, entryType, histStart, SEED_BY, SEED_BY, LOC, bId, sourceType, externalId]);
    for (const c of customers) await addRule(bankId, 'Credit', c.id, 'CREDIT');
    await addRule(bankId, 'Credit', digital.PAYTM, 'CREDIT');
    await addRule(bankId, 'Credit', digital['CARD SWIPE'], 'CREDIT');
    if (sap) {
        await addRule(sap.bank_id, 'Credit', digital['FLEET CARD'], 'CREDIT');
        await addRule(bankId, 'Bank', sap.bank_id, 'DEBIT');
        await addRule(sap.bank_id, 'Bank', bankId, 'CREDIT');
    }

    await seedHistory({ sel, run, ins }, LOC, { closerId: personId, histStart, pumps, productId, customers, paytm: digital.PAYTM });
    return personId;
}

// Closed shifts from histStart to yesterday with meter readings, credit bills,
// Paytm sales and customers' NEFT payments, so the statements have figures.
// Meter readings walk back from the nozzles' openings, so the last seeded shift
// closes exactly where the prospect's first shift opens.
async function seedHistory({ sel, run, ins }, LOC, { closerId, histStart, pumps, productId, customers, paytm }) {
    let seed = 517;
    const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
    const price = Object.fromEntries(FUELS.map(([n, p]) => [n, p]));

    const cashiers = (await sel("SELECT Person_id FROM m_persons WHERE location_code = ? AND Role = 'Cashier' ORDER BY Person_id", [LOC]))
        .map((r) => r.Person_id);
    const days = [];
    for (let d = histStart; d < today(); d = addDays(d, 1)) days.push(d);

    const readings = {};
    const meter = Object.fromEntries(pumps.map((p) => [p.code, p.opening]));
    for (const day of [...days].reverse()) {
        readings[day] = pumps.map((p) => {
            const [avg, spread] = LITRES[p.code];
            const litres = Math.round((avg + (rnd() * 2 - 1) * spread) * 100) / 100;
            const closing = meter[p.code];
            const opening = Math.round((closing - litres) * 1000) / 1000;
            meter[p.code] = opening;
            return [p.id, opening, closing, price[p.product]];
        });
    }

    let billNo = 1001;
    let receiptNo = 5001;
    const readingRows = [];
    const creditRows = [];
    const digitalRows = [];
    const receiptRows = [];
    for (const day of days) {
        const closingId = await ins(
            `INSERT INTO t_closing (closer_id, cashier_id, location_code, cash, ex_short, closing_status, notes, closing_date, close_reading_time,
               created_by, updated_by, creation_date)
             VALUES (?, ?, ?, 2000, 0, 'CLOSED', 'sample shift', ?, '14:00:00', ?, ?, ?)`,
            [closerId, pick(cashiers), LOC, day, SEED_BY, SEED_BY, `${day} 08:30:00`]);
        for (const [pumpId, opening, closing, p] of readings[day]) {
            readingRows.push([closingId, pumpId, opening, closing, p, 0, SEED_BY, SEED_BY]);
        }
        for (const c of customers) {
            if (rnd() > FILL_WEIGHT[c.name]) continue;
            const fills = c.name === 'SRI LAKSHMI TRANSPORTS' && rnd() < 0.4 ? 2 : 1;
            for (let i = 0; i < fills; i++) {
                const fuel = c.name === 'GREEN VALLEY SCHOOL' ? 'HSD' : (rnd() < 0.85 ? 'HSD' : 'MS');
                const qty = fuel === 'HSD' ? Math.round(60 + rnd() * 140) : Math.round(10 + rnd() * 30);
                const amount = Math.round(qty * price[fuel] * 100) / 100;
                const v = c.vehicles.length ? pick(c.vehicles) : null;
                creditRows.push([closingId, String(billNo++), c.id, v ? v.vehicle_id : null, v ? v.vehicle_number : null,
                    productId[fuel], price[fuel], 0, qty, amount, day, SEED_BY, SEED_BY]);
                c.due += amount;
            }
        }
        const dom = Number(day.slice(8, 10));
        if (dom === 5 || dom === 20) {
            for (const c of customers) {
                const pay = Math.floor((c.due * (0.75 + rnd() * 0.2)) / 1000) * 1000;
                if (pay < 1000) continue;
                const ref = `NEFT-${String(Math.floor(rnd() * 1e10)).padStart(10, '0')}-${c.name.slice(0, 14)}`;
                receiptRows.push([String(receiptNo++), c.id, 'Bank Deposit', pay, `Auto from Bank - ${ref}`, day, LOC, SEED_BY, SEED_BY]);
                c.due -= pay;
            }
        }
        const paytmAmt = Math.round((12000 + rnd() * 16000) * 100) / 100;
        digitalRows.push([closingId, paytm, paytmAmt, day, SEED_BY, SEED_BY]);
        // Paytm pays each day's collection into the bank the next day
        const ref = `NEFT-YESB${String(Math.floor(rnd() * 1e10)).padStart(10, '0')}-PAYTM PAYMENTS SERVICES LTD`;
        receiptRows.push([String(receiptNo++), paytm, 'Bank Deposit', paytmAmt, `Auto from Bank - ${ref}`, addDays(day, 1), LOC, SEED_BY, SEED_BY]);
    }
    // A Paytm settlement dated today or later would look odd; drop it
    const receipts = receiptRows.filter((r) => r[5] < today());

    const bulk = async (sql, rows) => { for (let i = 0; i < rows.length; i += 200) await run(sql, [rows.slice(i, i + 200)]); };
    await bulk(`INSERT INTO t_reading (closing_id, pump_id, opening_reading, closing_reading, price, testing, created_by, updated_by) VALUES ?`, readingRows);
    await bulk(`INSERT INTO t_credits (closing_id, bill_no, creditlist_id, vehicle_id, vehicle_number, product_id, price, price_discount, qty, amount,
                   credit_bill_date, created_by, updated_by) VALUES ?`, creditRows);
    await bulk(`INSERT INTO t_digital_sales (closing_id, vendor_id, amount, transaction_date, created_by, updated_by) VALUES ?`, digitalRows);
    await bulk(`INSERT INTO t_receipts (receipt_no, creditlist_id, receipt_type, amount, notes, receipt_date, location_code, created_by, updated_by) VALUES ?`, receipts);
}

// ── First login: the prospect tells us who they are ─────────────────────────
async function saveProspectDetails(trial, { prospect_name, bunk_name, place, oil_company }) {
    const name = String(prospect_name || '').trim().toUpperCase().slice(0, 100);
    const bunk = String(bunk_name || '').trim().toUpperCase().slice(0, 140);
    const plc = String(place || '').trim().toUpperCase().slice(0, 100) || null;
    const oil = ['IOCL', 'BPCL', 'HPCL', 'OTHER'].includes(oil_company) ? oil_company : null;
    if (name.length < 2) throw new Error('Please enter your name.');
    if (bunk.length < 2) throw new Error('Please enter your bunk name.');

    const t = await db.sequelize.transaction();
    try {
        const { run } = helpers(t);
        await run(`UPDATE m_trial_bunk SET prospect_name = ?, bunk_name = ?, place = ?, oil_company = ?, details_entered_at = NOW(), updated_by = ?
                   WHERE trial_id = ?`, [name, bunk, plc, oil, trial.login_name, trial.trial_id]);
        await run(`UPDATE m_location SET location_name = ?, place = ?, company_name = COALESCE(?, company_name), updated_by = ?
                   WHERE location_code = ?`, [`${bunk} (TRIAL)`, plc, oil === 'OTHER' ? null : oil, trial.login_name, trial.location_code]);
        await run('UPDATE m_persons SET Person_Name = ?, updated_by = ? WHERE Person_id = ?', [name, trial.login_name, trial.person_id]);
        await t.commit();
    } catch (err) {
        await t.rollback();
        throw err;
    }
    forgetTrial(trial);
    return { name, bunk };
}

// ── Extend / end / password / converted ─────────────────────────────────────
async function setEndDate(trial, end, status, by) {
    const t = await db.sequelize.transaction();
    try {
        const { run } = helpers(t);
        const loginEnd = addDays(end, 1);
        await run('UPDATE m_trial_bunk SET end_date = ?, status = ?, updated_by = ? WHERE trial_id = ?', [end, status, by, trial.trial_id]);
        await run('UPDATE m_persons SET effective_end_date = ?, updated_by = ? WHERE Person_id = ?', [loginEnd, by, trial.person_id]);
        await run('UPDATE m_location SET effective_end_date = ?, updated_by = ? WHERE location_code = ?', [loginEnd, by, trial.location_code]);
        await t.commit();
    } catch (err) {
        await t.rollback();
        throw err;
    }
    forgetTrial(trial);
}

async function extendTrial(trialId, by) {
    const trial = await getTrial(trialId);
    if (!trial) throw new Error('Trial not found.');
    if (trial.data_deleted_at) throw new Error('This trial\'s data has already been deleted. Give a new trial instead.');
    if (trial.status === 'CONVERTED') throw new Error('This trial is marked Converted.');
    // From the end date, or from today if it has already ended
    const base = trial.end_date >= today() ? trial.end_date : addDays(today(), -1);
    if (trial.status !== 'ACTIVE' || trial.end_date < today()) {
        const { maxActive } = await getSettings();
        if (await countActive() >= maxActive) throw new Error(`${maxActive} trials are already running. End one before re-opening this one.`);
    }
    await setEndDate(trial, addDays(base, 1), 'ACTIVE', by);
    await db.sequelize.query('UPDATE m_trial_bunk SET extended_count = extended_count + 1 WHERE trial_id = ?', { replacements: [trialId] });
}

async function endTrial(trialId, by) {
    const trial = await getTrial(trialId);
    if (!trial) throw new Error('Trial not found.');
    if (trial.status !== 'ACTIVE') throw new Error('This trial is not running.');
    // Ends the login today (end date yesterday) - signed out within a minute
    await setEndDate(trial, addDays(today(), -1), 'ENDED', by);
}

async function resetPassword(trialId, by) {
    const trial = await getTrial(trialId);
    if (!trial || trial.status !== 'ACTIVE' || trial.end_date < today()) throw new Error('Only a running trial\'s password can be reset.');
    const password = newPassword();
    await db.sequelize.query('UPDATE m_persons SET Password = ?, updated_by = ? WHERE Person_id = ?',
        { replacements: [await bcrypt.hash(password, 10), by, trial.person_id] });
    forgetTrial(trial);
    return password;
}

async function markConverted(trialId, convertedCode, by) {
    const trial = await getTrial(trialId);
    if (!trial) throw new Error('Trial not found.');
    const code = String(convertedCode || '').trim().toUpperCase();
    if (code) {
        const [loc] = await db.sequelize.query('SELECT location_code FROM m_location WHERE location_code = ?',
            { replacements: [code], type: QueryTypes.SELECT });
        if (!loc || isTrialCode(code)) throw new Error(`${code} is not a bunk on PetroMath.`);
    }
    if (trial.status === 'ACTIVE') await setEndDate(trial, trial.end_date < today() ? trial.end_date : addDays(today(), -1), 'ENDED', by);
    await db.sequelize.query(`UPDATE m_trial_bunk SET status = 'CONVERTED', converted_location_code = ?, updated_by = ? WHERE trial_id = ?`,
        { replacements: [code || null, by, trialId] });
}

// ── Usage ───────────────────────────────────────────────────────────────────
// Pages that aren't real use of the app
const NOISE_PATHS = ['/login', '/logout', '/trial-welcome', '/select-location', '/'];

// Usage per trial for the report. Logins and pages always come from the logs
// (kept after deletion); shifts/bills/receipts from the bunk, or the snapshot.
async function getUsage(trials) {
    if (!trials.length) return {};
    const personIds = trials.map((t) => t.person_id).filter(Boolean);
    const codes = trials.filter((t) => !t.data_deleted_at).map((t) => t.location_code);
    const q = (sql, r) => db.sequelize.query(sql, { replacements: r, type: QueryTypes.SELECT });
    const byPerson = {};
    const byCode = {};
    if (personIds.length) {
        for (const r of await q(`SELECT Person_id AS pid, COUNT(*) AS logins, MAX(login_timestamp) AS last_login
                                   FROM t_login_logs WHERE login_status = 'success' AND Person_id IN (?) GROUP BY Person_id`, [personIds])) {
            byPerson[r.pid] = { logins: Number(r.logins), last_login: r.last_login };
        }
        for (const r of await q(`SELECT person_id AS pid, COUNT(*) AS pages, COUNT(DISTINCT DATE(access_timestamp)) AS days_used,
                                        SUM(route_path LIKE '%report%' OR route_path LIKE '%statement%') AS reports,
                                        MAX(access_timestamp) AS last_seen
                                   FROM t_user_activity_log
                                  WHERE person_id IN (?) AND route_method = 'GET' AND route_path NOT IN (?)
                                  GROUP BY person_id`, [personIds, NOISE_PATHS])) {
            byPerson[r.pid] = Object.assign(byPerson[r.pid] || {}, {
                pages: Number(r.pages), days_used: Number(r.days_used), reports: Number(r.reports || 0), last_seen: r.last_seen });
        }
    }
    if (codes.length) {
        for (const r of await q(`SELECT location_code AS code, COUNT(*) AS opened, SUM(closing_status = 'CLOSED') AS closed
                                   FROM t_closing WHERE location_code IN (?) AND created_by <> ? GROUP BY location_code`, [codes, SEED_BY])) {
            byCode[r.code] = { shifts_opened: Number(r.opened), shifts_closed: Number(r.closed || 0) };
        }
        for (const r of await q(`SELECT c.location_code AS code, COUNT(*) AS n FROM t_credits t JOIN t_closing c ON c.closing_id = t.closing_id
                                  WHERE c.location_code IN (?) AND t.created_by <> ? GROUP BY c.location_code`, [codes, SEED_BY])) {
            byCode[r.code] = Object.assign(byCode[r.code] || {}, { credit_bills: Number(r.n) });
        }
        for (const r of await q(`SELECT location_code AS code, COUNT(*) AS n FROM t_receipts
                                  WHERE location_code IN (?) AND created_by <> ? GROUP BY location_code`, [codes, SEED_BY])) {
            byCode[r.code] = Object.assign(byCode[r.code] || {}, { receipts: Number(r.n) });
        }
    }
    const out = {};
    for (const t of trials) {
        const p = byPerson[t.person_id] || {};
        const c = t.data_deleted_at
            ? { shifts_opened: t.snap_shifts_opened || 0, shifts_closed: t.snap_shifts_closed || 0, credit_bills: t.snap_credit_bills || 0, receipts: t.snap_receipts || 0 }
            : (byCode[t.location_code] || {});
        const u = {
            logins: p.logins || 0, last_login: p.last_login || null, pages: p.pages || 0, days_used: p.days_used || 0,
            reports: p.reports || 0, last_seen: p.last_seen || null,
            shifts_opened: c.shifts_opened || 0, shifts_closed: c.shifts_closed || 0, credit_bills: c.credit_bills || 0, receipts: c.receipts || 0,
        };
        if (!u.logins) u.level = { code: 'NEVER', label: 'Never logged in', badge: 'dark' };
        else if (u.shifts_closed > 0 && u.reports > 0) u.level = { code: 'TRIED', label: 'Tried properly', badge: 'success' };
        else if (u.pages >= 5) u.level = { code: 'LOOKED', label: 'Looked around', badge: 'warning' };
        else u.level = { code: 'NOT_USED', label: 'Not used', badge: 'secondary' };
        out[t.trial_id] = u;
    }
    return out;
}

// Day-by-day pages a trial's login opened
async function getActivity(trial) {
    if (!trial.person_id) return [];
    return db.sequelize.query(
        `SELECT DATE(access_timestamp) AS day, route_path, MAX(page_title) AS page_title, COUNT(*) AS hits,
                MIN(access_timestamp) AS first_at, MAX(access_timestamp) AS last_at
           FROM t_user_activity_log
          WHERE person_id = ? AND route_method = 'GET' AND route_path NOT IN (?)
          GROUP BY DATE(access_timestamp), route_path
          ORDER BY day DESC, first_at`,
        { replacements: [trial.person_id, NOISE_PATHS], type: QueryTypes.SELECT });
}

async function listTrials({ status, createdBy, from, to } = {}) {
    const where = [];
    const r = { today: today() };
    if (status === 'RUNNING') where.push("t.status = 'ACTIVE' AND t.end_date >= :today");
    else if (status === 'ENDED') where.push("(t.status = 'ENDED' OR (t.status = 'ACTIVE' AND t.end_date < :today))");
    else if (status === 'CONVERTED') where.push("t.status = 'CONVERTED'");
    if (createdBy) { where.push('t.created_by = :createdBy'); r.createdBy = createdBy; }
    if (from) { where.push('t.start_date >= :from'); r.from = from; }
    if (to) { where.push('t.start_date <= :to'); r.to = to; }
    const trials = await db.sequelize.query(
        `SELECT t.* FROM m_trial_bunk t
          ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
          ORDER BY t.trial_id DESC`,
        { replacements: r, type: QueryTypes.SELECT });
    // Names of who gave each trial: looked up separately, as m_persons' text collation differs from this table's
    const logins = [...new Set(trials.map((t) => t.created_by).filter(Boolean))];
    if (logins.length) {
        const names = await db.sequelize.query('SELECT User_Name, Person_Name FROM m_persons WHERE User_Name IN (?)',
            { replacements: [logins], type: QueryTypes.SELECT });
        const byLogin = Object.fromEntries(names.map((n) => [n.User_Name, n.Person_Name]));
        for (const t of trials) t.given_by_name = byLogin[t.created_by] || null;
    }
    return trials;
}

// ── Delete a trial's data ───────────────────────────────────────────────────
// Only rows tied to the trial's own bunk code, or to its own shift / customer /
// bank / pump / tank / product ids, are deleted. Backup tables (bak_, bkp_, ...)
// are never touched: only t_, m_, r_ and gl_ tables are. The history row, logins
// and page visits are kept.
const KEEP_TABLES = ['m_trial_bunk', 't_login_logs', 't_user_activity_log', 't_dev_tracker', 't_dev_tracker_comments',
    't_dev_tracker_worklog', 't_dev_tracker_tasks'];
const TABLE_RE = /^(t|m|r|gl)_[a-z0-9_]+$/;
// id column -> the table (with location_code) that owns those ids
const ID_OWNERS = { closing_id: 't_closing', creditlist_id: 'm_credit_list', bank_id: 'm_bank', pump_id: 'm_pump',
    tank_id: 'm_tank', product_id: 'm_product' };

async function purgeTrialData(trialId, by) {
    const trial = await getTrial(trialId);
    if (!trial) throw new Error('Trial not found.');
    if (trial.data_deleted_at) return { already: true };
    const LOC = trial.location_code;
    if (!isTrialCode(LOC)) throw new Error(`${LOC} is not a trial code.`);
    const [loc] = await db.sequelize.query('SELECT created_by FROM m_location WHERE location_code = ?',
        { replacements: [LOC], type: QueryTypes.SELECT });
    if (loc && loc.created_by !== LOCATION_CREATED_BY) throw new Error(`${LOC} was not made by Trial Bunks; not deleting it.`);

    const usage = (await getUsage([trial]))[trial.trial_id];

    const cols = await db.sequelize.query(
        `SELECT c.TABLE_NAME AS t, c.COLUMN_NAME AS c, c.DATA_TYPE AS dt
           FROM information_schema.COLUMNS c
           JOIN information_schema.TABLES tb ON tb.TABLE_SCHEMA = c.TABLE_SCHEMA AND tb.TABLE_NAME = c.TABLE_NAME
          WHERE c.TABLE_SCHEMA = DATABASE() AND tb.TABLE_TYPE = 'BASE TABLE'
            AND c.COLUMN_NAME IN ('location_code', 'location_id', 'closing_id', 'creditlist_id', 'bank_id', 'pump_id', 'tank_id', 'product_id',
                                  'cashflow_id', 'day_bill_id', 'header_id', 't_bank_id', 'invoice_id', 'invoice_dtl_id', 'lubes_hdr_id', 'ttank_id')`,
        { type: QueryTypes.SELECT });
    const tablesWith = (col) => cols.filter((r) => r.c === col && TABLE_RE.test(r.t) && !KEEP_TABLES.includes(r.t)).map((r) => r.t);
    const has = (table, col) => cols.some((r) => r.t === table && r.c === col);

    const t = await db.sequelize.transaction();
    let deleted = 0;
    try {
        const { sel, run } = helpers(t);
        const ids = async (sql, params) => (await sel(sql, params)).map((r) => Object.values(r)[0]);
        const del = async (table, col, values) => {
            if (!values.length) return;
            for (let i = 0; i < values.length; i += 1000) {
                const [res] = await run(`DELETE FROM \`${table}\` WHERE \`${col}\` IN (?)`, [values.slice(i, i + 1000)]);
                deleted += (res && res.affectedRows) || 0;
            }
        };

        // Collect every id first, then delete children before parents
        const owned = {};
        for (const [col, table] of Object.entries(ID_OWNERS)) {
            owned[col] = has(table, 'location_code') ? await ids(`SELECT \`${col}\` FROM \`${table}\` WHERE location_code = ?`, [LOC]) : [];
        }
        const cashflowIds = has('t_cashflow_closing', 'location_code')
            ? await ids('SELECT cashflow_id FROM t_cashflow_closing WHERE location_code = ?', [LOC]) : [];
        const dayBillIds = has('t_day_bill', 'location_code') ? await ids('SELECT day_bill_id FROM t_day_bill WHERE location_code = ?', [LOC]) : [];
        const headerIds = dayBillIds.length ? await ids('SELECT header_id FROM t_day_bill_header WHERE day_bill_id IN (?)', [dayBillIds]) : [];
        const tBankIds = owned.bank_id.length ? await ids('SELECT t_bank_id FROM t_bank_transaction WHERE bank_id IN (?)', [owned.bank_id]) : [];
        const tankInvIds = has('t_tank_invoice', 'location_id') ? await ids('SELECT id FROM t_tank_invoice WHERE location_id = ?', [LOC]) : [];
        const tankInvDtlIds = tankInvIds.length ? await ids('SELECT id FROM t_tank_invoice_dtl WHERE invoice_id IN (?)', [tankInvIds]) : [];
        const lubeHdrIds = has('t_lubes_inv_hdr', 'location_code') ? await ids('SELECT lubes_hdr_id FROM t_lubes_inv_hdr WHERE location_code = ?', [LOC]) : [];
        const ttankIds = has('t_tank_stk_rcpt', 'location_code') ? await ids('SELECT ttank_id FROM t_tank_stk_rcpt WHERE location_code = ?', [LOC]) : [];

        await run('SET FOREIGN_KEY_CHECKS = 0');
        try {
            if (has('t_tank_invoice_charges', 'invoice_dtl_id')) await del('t_tank_invoice_charges', 'invoice_dtl_id', tankInvDtlIds);
            if (has('t_tank_invoice_dtl', 'invoice_id')) await del('t_tank_invoice_dtl', 'invoice_id', tankInvIds);
            await del('t_tank_invoice', 'id', tankInvIds);
            if (has('t_lubes_inv_lines', 'lubes_hdr_id')) await del('t_lubes_inv_lines', 'lubes_hdr_id', lubeHdrIds);
            if (has('t_tank_stk_rcpt_dtl', 'ttank_id')) await del('t_tank_stk_rcpt_dtl', 'ttank_id', ttankIds);
            if (has('t_day_bill_items', 'header_id')) await del('t_day_bill_items', 'header_id', headerIds);
            if (has('t_day_bill_header', 'day_bill_id')) await del('t_day_bill_header', 'day_bill_id', dayBillIds);
            for (const table of ['t_cashflow_denomination', 't_cashflow_transaction']) {
                if (has(table, 'cashflow_id')) await del(table, 'cashflow_id', cashflowIds);
            }
            for (const table of ['t_bank_transaction_splits', 't_bank_transaction_audit']) {
                if (has(table, 't_bank_id')) await del(table, 't_bank_id', tBankIds);
            }
            for (const col of Object.keys(ID_OWNERS)) {
                for (const table of tablesWith(col)) {
                    if (table === ID_OWNERS[col]) continue; // the owner goes with the location_code sweep
                    await del(table, col, owned[col]);
                }
            }
            // Twice: a delete trigger may write a history row with the location code
            for (let pass = 0; pass < 2; pass++) {
                for (const table of tablesWith('location_code')) {
                    const [res] = await run(`DELETE FROM \`${table}\` WHERE location_code = ?`, [LOC]);
                    deleted += (res && res.affectedRows) || 0;
                }
            }
        } finally {
            await run('SET FOREIGN_KEY_CHECKS = 1');
        }

        await run(`UPDATE m_trial_bunk SET data_deleted_at = NOW(), status = IF(status = 'ACTIVE', 'ENDED', status),
                     snap_shifts_opened = ?, snap_shifts_closed = ?, snap_credit_bills = ?, snap_receipts = ?, updated_by = ?
                   WHERE trial_id = ?`,
        [usage.shifts_opened, usage.shifts_closed, usage.credit_bills, usage.receipts, by, trial.trial_id]);
        await t.commit();
    } catch (err) {
        await t.rollback();
        throw err;
    }
    forgetTrial(trial);
    await db.sequelize.query('CALL RefreshMenuCache()');
    return { deleted };
}

// ── Nightly: mark ended trials, delete data 7 days after the end date ────────
let nightlyRunning = false;
async function runNightly(trigger) {
    if (nightlyRunning) return;
    nightlyRunning = true;
    try {
        const t0 = today();
        await db.sequelize.query(`UPDATE m_trial_bunk SET status = 'ENDED', updated_by = 'SCHEDULER' WHERE status = 'ACTIVE' AND end_date < ?`,
            { replacements: [t0] });
        const due = await db.sequelize.query(
            'SELECT trial_id, location_code FROM m_trial_bunk WHERE data_deleted_at IS NULL AND end_date < ?',
            { replacements: [addDays(t0, -PURGE_AFTER_DAYS)], type: QueryTypes.SELECT });
        for (const d of due) {
            try {
                const r = await purgeTrialData(d.trial_id, 'SCHEDULER');
                console.log(`TrialBunks: ${trigger} deleted ${d.location_code} data (${r.deleted || 0} rows)`);
            } catch (err) {
                console.error(`TrialBunks: deleting ${d.location_code} failed:`, err.message);
            }
        }
    } catch (err) {
        console.error('TrialBunks: nightly run failed:', err.message);
    } finally {
        nightlyRunning = false;
    }
}

function start() {
    if (process.env.NODE_ENV === 'development') {
        console.log('TrialBunks: nightly clean-up off (local dev)');
        return;
    }
    cron.schedule('30 1 * * *', () => runNightly('SCHEDULED'), { timezone: 'Asia/Kolkata' });
    setTimeout(() => runNightly('STARTUP'), 2 * 60 * 1000);
}

module.exports = {
    isTrialCode, getSettings, countActive, getTrial, getTrialByCode, getTrialByCodeCached, createTrial, saveProspectDetails,
    extendTrial, endTrial, resetPassword, markConverted, getUsage, getActivity, listTrials, purgeTrialData, runNightly, start,
    PURGE_AFTER_DAYS, today, addDays,
};
