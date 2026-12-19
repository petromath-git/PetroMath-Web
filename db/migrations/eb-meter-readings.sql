-- ============================================================================
-- EB Meter Readings (/eb-meter) — tkt #544 (MME)
--
-- At MME the CNG equipment belongs to the gas distributor (Adani), but runs off
-- the bunk's own TNPDCL connection. A submeter on the CNG panel measures what it
-- uses, and the distributor pays the bunk back once per TNPDCL billing period
-- (its "Electricity Bill for CNG Facility" statement).
--
--   t_eb_meter_reading    one row per day: main meter + CNG submeter readings (kWh)
--   t_eb_reimbursement    the distributor's statements: period, readings, units,
--                         charges, and what was received
--
-- Menu: Transactions > EB Meter Readings, for SuperUser/PowerUser/Admin/Manager at
-- MME only (m_menu_access_override). Another bunk: add its override rows.
-- Safe to re-run.
-- ============================================================================

CREATE TABLE IF NOT EXISTS t_eb_meter_reading (
    reading_id      INT NOT NULL AUTO_INCREMENT,
    location_code   VARCHAR(50) NOT NULL,
    reading_date    DATE NOT NULL,
    reading_time    TIME NULL,
    main_reading    DECIMAL(12,2) NOT NULL,
    sub_reading     DECIMAL(12,2) NOT NULL,
    remarks         VARCHAR(255) NULL,
    created_by      VARCHAR(45) NULL,
    updated_by      VARCHAR(45) NULL,
    creation_date   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updation_date   DATETIME NULL,
    PRIMARY KEY (reading_id),
    UNIQUE KEY uq_eb_reading_loc_date (location_code, reading_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS t_eb_reimbursement (
    reimb_id            INT NOT NULL AUTO_INCREMENT,
    location_code       VARCHAR(50) NOT NULL,
    bill_no             VARCHAR(50) NOT NULL,
    bill_date           DATE NOT NULL,
    period_from         DATE NOT NULL,
    period_to           DATE NOT NULL,
    prev_reading        DECIMAL(12,2) NOT NULL,
    present_reading     DECIMAL(12,2) NOT NULL,
    billed_units        DECIMAL(12,2) NOT NULL,
    contracted_load_kw  DECIMAL(10,2) NULL,
    energy_charges      DECIMAL(12,2) NOT NULL DEFAULT 0,
    fixed_charges       DECIMAL(12,2) NOT NULL DEFAULT 0,
    penalty             DECIMAL(12,2) NOT NULL DEFAULT 0,
    tax_amount          DECIMAL(12,2) NOT NULL DEFAULT 0,
    total_amount        DECIMAL(12,2) NOT NULL,
    received_date       DATE NULL,
    received_amount     DECIMAL(12,2) NULL,
    remarks             VARCHAR(255) NULL,
    created_by          VARCHAR(45) NULL,
    updated_by          VARCHAR(45) NULL,
    creation_date       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updation_date       DATETIME NULL,
    PRIMARY KEY (reimb_id),
    UNIQUE KEY uq_eb_reimb_loc_bill (location_code, bill_no),
    KEY idx_eb_reimb_period (location_code, period_from)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT INTO m_menu_items
    (menu_code, menu_name, icon, url_path, parent_code, sequence, group_code, effective_start_date, created_by)
SELECT 'EB_METER_READINGS', 'EB Meter Readings', 'bi-lightning-charge', '/eb-meter', 'TRANSACTIONS', 78, 'TRANSACTIONS', CURDATE(), 'system'
FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM m_menu_items WHERE menu_code = 'EB_METER_READINGS' OR url_path = '/eb-meter');

INSERT INTO m_menu_access_override (role, location_code, menu_code, allowed, effective_start_date, effective_end_date, created_by)
SELECT r.role, l.location_code, 'EB_METER_READINGS', 1, CURDATE(), '9999-12-31', 'system'
FROM (SELECT 'SuperUser' AS role UNION ALL SELECT 'PowerUser' UNION ALL SELECT 'Admin' UNION ALL SELECT 'Manager') r
CROSS JOIN (SELECT 'MME' AS location_code) l
WHERE NOT EXISTS (SELECT 1 FROM m_menu_access_override o
                  WHERE o.role = r.role AND o.location_code = l.location_code AND o.menu_code = 'EB_METER_READINGS');

CALL RefreshMenuCache();

-- Verify
SELECT menu_code, menu_name, url_path, parent_code, sequence FROM m_menu_items WHERE menu_code = 'EB_METER_READINGS';
SELECT role, location_code, allowed FROM m_menu_access_override WHERE menu_code = 'EB_METER_READINGS';
SELECT DISTINCT role, location_code FROM user_menu_cache WHERE menu_code = 'EB_METER_READINGS';
