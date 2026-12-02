-- ============================================================
-- Trial Bunks (tkt #517)
--
-- A prospect gets their own made-up bunk on prod for 2-3 days after a sales
-- pitch: products, pumps, staff, customers and ~6 weeks of past shifts, so
-- they can open and close a shift and run the statements.
--
-- m_trial_bunk is the trial list AND the permanent history: the row stays
-- after the bunk's data is deleted (7 days after the end date), with the
-- usage figures copied in, so the Trial Bunks report always has every trial.
--
-- Access: menu TRIAL_BUNKS for SuperUser, PowerUser and TeleCaller.
-- Settings ('*'): TRIAL_MAX_ACTIVE (cap), TRIAL_CONTACT_PHONE (shown when a
-- trial has ended).
--
-- Safe to re-run: IF NOT EXISTS / NOT EXISTS guards.
-- ============================================================

CREATE TABLE IF NOT EXISTS m_trial_bunk (
    trial_id               INT NOT NULL AUTO_INCREMENT,
    location_code          VARCHAR(10)  NOT NULL,             -- TRIAL01, TRIAL02, ... never reused
    person_id              INT          NULL,                 -- the prospect's Admin login (m_persons)
    login_name             VARCHAR(50)  NOT NULL,
    phone                  VARCHAR(15)  NOT NULL,
    lead_id                INT          NULL,                 -- t_dealer_lead, matched by phone
    days                   INT          NOT NULL,
    start_date             DATE         NOT NULL,
    end_date               DATE         NOT NULL,             -- last day the login works
    status                 VARCHAR(12)  NOT NULL DEFAULT 'ACTIVE',  -- ACTIVE / ENDED / CONVERTED (data_deleted_at says if the data is gone)
    -- Entered by the prospect on first login
    prospect_name          VARCHAR(100) NULL,
    bunk_name              VARCHAR(150) NULL,
    place                  VARCHAR(100) NULL,
    oil_company            VARCHAR(20)  NULL,
    details_entered_at     DATETIME     NULL,
    extended_count         INT          NOT NULL DEFAULT 0,
    converted_location_code VARCHAR(50) NULL,                 -- the real bunk they became, if they bought
    notes                  VARCHAR(500) NULL,
    -- Usage copied in just before the bunk's data is deleted (logins and page
    -- visits stay in t_login_logs / t_user_activity_log, these do not)
    snap_shifts_opened     INT NULL,
    snap_shifts_closed     INT NULL,
    snap_credit_bills      INT NULL,
    snap_receipts          INT NULL,
    data_deleted_at        DATETIME NULL,
    created_by             VARCHAR(45)  NULL,
    creation_date          DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_by             VARCHAR(45)  NULL,
    updation_date          DATETIME     NULL ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (trial_id),
    UNIQUE KEY uq_trial_location (location_code),
    KEY idx_trial_status_end (status, end_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ── Menu: Administration → Trial Bunks ───────────────────────────────
INSERT INTO m_menu_items
    (menu_code, menu_name, icon, url_path, parent_code, sequence, restriction_level, group_code,
     effective_start_date, effective_end_date, created_by)
SELECT 'TRIAL_BUNKS', 'Trial Bunks', 'bi-hourglass-split', '/trial-bunks',
       NULL, 127, 3, 'ADMIN', CURDATE(), '9999-12-31', 'system'
FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM m_menu_items WHERE menu_code = 'TRIAL_BUNKS' OR url_path = '/trial-bunks');

INSERT INTO m_menu_access_global (role, menu_code, allowed, effective_start_date, effective_end_date, created_by)
SELECT r.role, 'TRIAL_BUNKS', 1, CURDATE(), '9999-12-31', 'system'
FROM (SELECT 'SuperUser' AS role UNION ALL SELECT 'PowerUser' UNION ALL SELECT 'TeleCaller') r
WHERE NOT EXISTS (SELECT 1 FROM m_menu_access_global g
                  WHERE g.role = r.role AND g.menu_code = 'TRIAL_BUNKS');

-- ── Settings ─────────────────────────────────────────────────────────
INSERT INTO m_location_config (location_code, setting_name, setting_value, effective_start_date, effective_end_date, created_by, updated_by)
SELECT '*', 'TRIAL_MAX_ACTIVE', '10', CURDATE(), '9999-12-31', 'system', 'system'
FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM m_location_config WHERE location_code = '*' AND setting_name = 'TRIAL_MAX_ACTIVE');

INSERT INTO m_location_config (location_code, setting_name, setting_value, effective_start_date, effective_end_date, created_by, updated_by)
SELECT '*', 'TRIAL_CONTACT_PHONE', '+91 63823 95671', CURDATE(), '9999-12-31', 'system', 'system'
FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM m_location_config WHERE location_code = '*' AND setting_name = 'TRIAL_CONTACT_PHONE');

INSERT INTO m_location_config_catalog (setting_name, short_description, value_type, min_value, max_value, created_by, updated_by)
SELECT 'TRIAL_MAX_ACTIVE', 'Most trial bunks that can be active at once (global)', 'NUMBER', 1, 50, 'system', 'system'
FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM m_location_config_catalog WHERE setting_name = 'TRIAL_MAX_ACTIVE');

INSERT INTO m_location_config_catalog (setting_name, short_description, value_type, created_by, updated_by)
SELECT 'TRIAL_CONTACT_PHONE', 'Phone shown to a prospect when their trial has ended (global)', 'TEXT', 'system', 'system'
FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM m_location_config_catalog WHERE setting_name = 'TRIAL_CONTACT_PHONE');

CALL RefreshMenuCache();

-- ── Verify ───────────────────────────────────────────────────────────
SELECT role, menu_code, COUNT(*) AS locations
FROM user_menu_cache WHERE menu_code = 'TRIAL_BUNKS' GROUP BY role, menu_code;
SELECT setting_name, setting_value FROM m_location_config WHERE location_code = '*' AND setting_name LIKE 'TRIAL%';
