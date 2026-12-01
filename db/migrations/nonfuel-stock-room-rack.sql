-- ============================================================
-- Non-fuel stock: Oil Room / Display Rack (tkt #510, MC2 first)
--
-- Purchase invoice -> GRN (goods received note) -> Oil Room
--   -> move to Display Rack -> sales come off the Rack.
-- The Rack has one holder at a time; a handover records the count
-- and passes the Rack to the next cashier.
--
-- Turned on per bunk by NONFUEL_STOCK_START_DATE (YYYY-MM-DD) plus the
-- NF_STOCK menu grant. Bunks without the date see no change.
-- Stock is still worked out from transactions (nothing stores a balance).
--
-- Safe to re-run: CREATE TABLE IF NOT EXISTS, information_schema-guarded
-- ALTER, NOT EXISTS guards on the config/menu rows.
-- ============================================================

-- 1. GRN header: one or more per purchase invoice
CREATE TABLE IF NOT EXISTS t_nf_grn (
    grn_id            INT AUTO_INCREMENT PRIMARY KEY,
    location_code     VARCHAR(50)  NOT NULL,
    grn_no            INT          NOT NULL,          -- running number per bunk
    lubes_hdr_id      INT          NOT NULL,          -- t_lubes_inv_hdr
    grn_date          DATE         NOT NULL,
    received_by_id    INT          NULL,              -- m_persons.Person_id
    received_by_name  VARCHAR(100) NULL,
    store_code        VARCHAR(20)  NOT NULL DEFAULT 'OIL_ROOM',
    remarks           VARCHAR(500) NULL,
    created_by        VARCHAR(45)  NULL,
    creation_date     TIMESTAMP    NULL DEFAULT CURRENT_TIMESTAMP,
    updated_by        VARCHAR(45)  NULL,
    updation_date     TIMESTAMP    NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uk_nf_grn_no (location_code, grn_no),
    KEY idx_nf_grn_invoice (lubes_hdr_id),
    KEY idx_nf_grn_loc_date (location_code, grn_date)
);

-- 2. GRN lines. Matched to the invoice by product (not by invoice line id),
--    so re-saving an invoice draft doesn't orphan them.
--    received = goes into stock; short = billed but not delivered;
--    damaged = delivered but not usable (not stock either).
CREATE TABLE IF NOT EXISTS t_nf_grn_lines (
    grn_line_id    INT AUTO_INCREMENT PRIMARY KEY,
    grn_id         INT           NOT NULL,
    product_id     INT           NOT NULL,
    received_qty   DECIMAL(15,3) NOT NULL DEFAULT 0,
    short_qty      DECIMAL(15,3) NOT NULL DEFAULT 0,
    damaged_qty    DECIMAL(15,3) NOT NULL DEFAULT 0,
    reason         VARCHAR(200)  NULL,
    KEY idx_nf_grn_lines_grn (grn_id),
    KEY idx_nf_grn_lines_product (product_id)
);

-- 3. Movement between stores (Oil Room <-> Display Rack)
CREATE TABLE IF NOT EXISTS t_nf_stock_move (
    move_id          INT AUTO_INCREMENT PRIMARY KEY,
    location_code    VARCHAR(50)   NOT NULL,
    move_date        DATE          NOT NULL,
    product_id       INT           NOT NULL,
    qty              DECIMAL(15,3) NOT NULL,
    from_store       VARCHAR(20)   NOT NULL,
    to_store         VARCHAR(20)   NOT NULL,
    moved_by_id      INT           NULL,
    moved_by_name    VARCHAR(100)  NULL,
    remarks          VARCHAR(300)  NULL,
    created_by       VARCHAR(45)   NULL,
    creation_date    TIMESTAMP     NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_nf_move_loc_date (location_code, move_date),
    KEY idx_nf_move_product (product_id)
);

-- 4. Rack handover: who held the Rack, who takes it, the count
CREATE TABLE IF NOT EXISTS t_nf_rack_handover (
    handover_id       INT AUTO_INCREMENT PRIMARY KEY,
    location_code     VARCHAR(50)  NOT NULL,
    handover_no       INT          NOT NULL,
    handover_date     DATE         NOT NULL,
    closing_id        INT          NULL,               -- outgoing cashier's shift
    from_person_id    INT          NULL,
    from_person_name  VARCHAR(100) NULL,
    to_person_id      INT          NOT NULL,
    to_person_name    VARCHAR(100) NULL,
    status            VARCHAR(12)  NOT NULL DEFAULT 'DRAFT',   -- DRAFT / CONFIRMED
    remarks           VARCHAR(500) NULL,
    confirmed_by      VARCHAR(45)  NULL,
    confirmed_at      DATETIME     NULL,
    created_by        VARCHAR(45)  NULL,
    creation_date     TIMESTAMP    NULL DEFAULT CURRENT_TIMESTAMP,
    updated_by        VARCHAR(45)  NULL,
    updation_date     TIMESTAMP    NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uk_nf_handover_no (location_code, handover_no),
    KEY idx_nf_handover_loc (location_code, status)
);

CREATE TABLE IF NOT EXISTS t_nf_rack_handover_lines (
    line_id        INT AUTO_INCREMENT PRIMARY KEY,
    handover_id    INT           NOT NULL,
    product_id     INT           NOT NULL,
    opening_qty    DECIMAL(15,3) NOT NULL DEFAULT 0,   -- Rack at the last handover
    moved_in_qty   DECIMAL(15,3) NOT NULL DEFAULT 0,
    moved_out_qty  DECIMAL(15,3) NOT NULL DEFAULT 0,
    sold_qty       DECIMAL(15,3) NOT NULL DEFAULT 0,   -- sales + other adjustments
    expected_qty   DECIMAL(15,3) NOT NULL DEFAULT 0,   -- Rack stock as per the books
    counted_qty    DECIMAL(15,3) NULL,                 -- physical count (blank = not counted)
    KEY idx_nf_handover_lines (handover_id)
);

-- 5. Stock adjustments get a store. NULL = Oil Room (all existing rows and
--    the Stock Adjustment screen). Rack count differences are posted with
--    store_code = 'DISPLAY_RACK', so the Stock Summary total moves with them.
SET @col_exists := (
    SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 't_lubes_stock_adjustment' AND COLUMN_NAME = 'store_code'
);
SET @sql := IF(@col_exists = 0,
    'ALTER TABLE t_lubes_stock_adjustment ADD COLUMN store_code VARCHAR(20) NULL AFTER remarks',
    'SELECT ''store_code already exists'' AS msg'
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 6. Config: start date per bunk (blank = off). Catalog row + a '*' row so
--    it shows on the Location Config screen.
INSERT INTO m_location_config_catalog (setting_name, short_description, detailed_description, value_type)
SELECT 'NONFUEL_STOCK_START_DATE', 'Oil Room / Rack stock from (YYYY-MM-DD)',
       'Blank = off. When set, lube stock is split into Oil Room and Display Rack from this date: purchases come into the Oil Room through a GRN (not on the invoice date), moves take stock to the Rack, and sales come off the Rack. Oil Room starts with the book stock of the day before. Only invoices dated on or after this date need a GRN. Also grant the NF_STOCK menu (Lube Room & Rack) to the bunk''s roles.',
       'TEXT'
WHERE NOT EXISTS (SELECT 1 FROM m_location_config_catalog WHERE setting_name = 'NONFUEL_STOCK_START_DATE');

INSERT INTO m_location_config (location_code, setting_name, setting_value, effective_start_date, effective_end_date, created_by, updated_by, creation_date, updation_date)
SELECT '*', 'NONFUEL_STOCK_START_DATE', '', CURDATE(), '9999-12-31', 'system', 'system', NOW(), NOW()
WHERE NOT EXISTS (SELECT 1 FROM m_location_config WHERE location_code = '*' AND setting_name = 'NONFUEL_STOCK_START_DATE');

INSERT INTO m_location_config_catalog (setting_name, short_description, detailed_description, value_type)
SELECT 'NONFUEL_OIL_ROOM_INCHARGE', 'Oil Room in charge (name)',
       'Name of the person answerable for the Oil Room stock (usually the Manager). Shown on the Lube Room & Rack page and on GRN prints.',
       'TEXT'
WHERE NOT EXISTS (SELECT 1 FROM m_location_config_catalog WHERE setting_name = 'NONFUEL_OIL_ROOM_INCHARGE');

INSERT INTO m_location_config (location_code, setting_name, setting_value, effective_start_date, effective_end_date, created_by, updated_by, creation_date, updation_date)
SELECT '*', 'NONFUEL_OIL_ROOM_INCHARGE', '', CURDATE(), '9999-12-31', 'system', 'system', NOW(), NOW()
WHERE NOT EXISTS (SELECT 1 FROM m_location_config WHERE location_code = '*' AND setting_name = 'NONFUEL_OIL_ROOM_INCHARGE');

-- 7. Menu: Transactions > Lube Room & Rack. Granted per bunk (override),
--    MC2 only for now. SuperUser always sees it.
INSERT IGNORE INTO m_menu_items
    (menu_code, menu_name, icon, url_path, parent_code, sequence, group_code, effective_start_date, created_by)
VALUES
    ('NF_STOCK', 'Lube Room & Rack', 'bi-box-seam', '/nf-stock', 'TRANSACTIONS', 74, 'TRANSACTIONS', CURDATE(), 'system');

INSERT INTO m_menu_access_override (role, location_code, menu_code, allowed, effective_start_date, created_by, updated_by)
SELECT r.role, 'MC2', 'NF_STOCK', 1, CURDATE(), 'system', 'system'
FROM (SELECT 'PowerUser' AS role UNION ALL SELECT 'Admin' UNION ALL SELECT 'Manager' UNION ALL SELECT 'Cashier') r
WHERE NOT EXISTS (
    SELECT 1 FROM m_menu_access_override o
    WHERE o.role = r.role AND o.location_code = 'MC2' AND o.menu_code = 'NF_STOCK'
);

CALL RefreshMenuCache();

-- To switch a bunk on (per bunk, NOT in this file):
-- INSERT INTO m_location_config (location_code, setting_name, setting_value, effective_start_date, effective_end_date, created_by, updated_by, creation_date, updation_date)
-- VALUES ('MC2', 'NONFUEL_STOCK_START_DATE', '2026-12-05', CURDATE(), '9999-12-31', 'system', 'system', NOW(), NOW());

-- Verify
SELECT 'tables' AS what, COUNT(*) AS n FROM information_schema.TABLES
 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('t_nf_grn','t_nf_grn_lines','t_nf_stock_move','t_nf_rack_handover','t_nf_rack_handover_lines')
UNION ALL SELECT 'adj store_code', COUNT(*) FROM information_schema.COLUMNS
 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 't_lubes_stock_adjustment' AND COLUMN_NAME = 'store_code'
UNION ALL SELECT 'config rows', COUNT(*) FROM m_location_config WHERE setting_name IN ('NONFUEL_STOCK_START_DATE','NONFUEL_OIL_ROOM_INCHARGE')
UNION ALL SELECT 'menu', COUNT(*) FROM m_menu_items WHERE menu_code = 'NF_STOCK'
UNION ALL SELECT 'menu access', COUNT(*) FROM m_menu_access_override WHERE menu_code = 'NF_STOCK';
