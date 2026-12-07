-- ============================================================
-- Purchase Orders for non-fuel products (tkt #507, MC2 first)
--
-- A PO is raised to one supplier for lubes / distilled water etc.
-- The New PO screen suggests quantities by "days of cover":
--   suggested = average daily sale x cover days - book stock - already on order
-- Draft -> Approved (by a Manager / Admin) -> PDF to the supplier.
-- When the supplier's lube purchase invoice comes in, it is linked to
-- the PO, so ordered vs received can be compared.
--
-- Safe to re-run: CREATE TABLE IF NOT EXISTS, information_schema-guarded
-- ALTER, NOT EXISTS guards on the config/menu rows.
-- Run BEFORE deploying the code (the supplier model reads m_supplier.address).
-- ============================================================

-- 1. PO header
CREATE TABLE IF NOT EXISTS t_purchase_order (
    po_id              INT AUTO_INCREMENT PRIMARY KEY,
    location_code      VARCHAR(50)  NOT NULL,
    po_no              INT          NOT NULL,          -- running number per bunk
    po_date            DATE         NOT NULL,
    supplier_id        INT          NOT NULL,          -- m_supplier
    status             VARCHAR(12)  NOT NULL DEFAULT 'DRAFT',   -- DRAFT / APPROVED / CANCELLED
    cover_days         INT          NULL,              -- suggestion settings used
    lookback_days      INT          NULL,
    remarks            VARCHAR(500) NULL,
    made_by            VARCHAR(45)  NULL,              -- user name
    made_by_name       VARCHAR(100) NULL,              -- person name, printed
    approved_by        VARCHAR(45)  NULL,
    approved_by_name   VARCHAR(100) NULL,
    approved_at        DATETIME     NULL,
    cancelled_by       VARCHAR(45)  NULL,
    cancelled_at       DATETIME     NULL,
    cancel_reason      VARCHAR(300) NULL,
    created_by         VARCHAR(45)  NULL,
    creation_date      TIMESTAMP    NULL DEFAULT CURRENT_TIMESTAMP,
    updated_by         VARCHAR(45)  NULL,
    updation_date      TIMESTAMP    NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uk_po_no (location_code, po_no),
    KEY idx_po_loc_date (location_code, po_date),
    KEY idx_po_supplier (supplier_id)
);

-- 2. PO lines. Name / unit / HSN are copied in so an old PO prints the same.
--    sale_per_day / stock_qty / suggested_qty record what the suggestion saw.
CREATE TABLE IF NOT EXISTS t_purchase_order_lines (
    po_line_id     INT AUTO_INCREMENT PRIMARY KEY,
    po_id          INT           NOT NULL,
    product_id     INT           NOT NULL,
    product_name   VARCHAR(350)  NOT NULL,
    unit           VARCHAR(50)   NULL,
    hsn_code       VARCHAR(50)   NULL,
    qty            DECIMAL(15,3) NOT NULL,
    rate           DECIMAL(15,2) NULL,                 -- before GST
    gst_pct        DECIMAL(5,2)  NULL,
    sale_per_day   DECIMAL(15,3) NULL,
    stock_qty      DECIMAL(15,3) NULL,
    suggested_qty  DECIMAL(15,3) NULL,
    sort_order     INT           NOT NULL DEFAULT 0,
    KEY idx_po_lines_po (po_id),
    KEY idx_po_lines_product (product_id)
);

-- 3. Purchase invoices received against a PO (one PO can come in more than one invoice)
CREATE TABLE IF NOT EXISTS t_purchase_order_invoice (
    po_invoice_id  INT AUTO_INCREMENT PRIMARY KEY,
    po_id          INT         NOT NULL,
    lubes_hdr_id   INT         NOT NULL,               -- t_lubes_inv_hdr
    linked_by      VARCHAR(45) NULL,
    linked_at      TIMESTAMP   NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uk_po_invoice (po_id, lubes_hdr_id),
    KEY idx_po_invoice_hdr (lubes_hdr_id)
);

-- 4. Supplier address (printed on the PO)
SET @sql = (SELECT IF(COUNT(*) = 0,
    'ALTER TABLE m_supplier ADD COLUMN address VARCHAR(500) NULL AFTER gstin',
    'SELECT ''m_supplier.address already there''')
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'm_supplier' AND COLUMN_NAME = 'address');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 5. Config: default days of cover for the suggestion
INSERT INTO m_location_config_catalog (setting_name, short_description, detailed_description, value_type)
SELECT 'PO_COVER_DAYS', 'Purchase Order: days of stock to order for',
       'Default for the New Purchase Order screen. Suggested quantity = average daily sale x these days - book stock - quantity already on approved POs not yet invoiced. Can be changed on the screen for each PO.',
       'NUMBER'
WHERE NOT EXISTS (SELECT 1 FROM m_location_config_catalog WHERE setting_name = 'PO_COVER_DAYS');

INSERT INTO m_location_config (location_code, setting_name, setting_value, effective_start_date, effective_end_date, created_by, updated_by, creation_date, updation_date)
SELECT '*', 'PO_COVER_DAYS', '30', CURDATE(), '9999-12-31', 'system', 'system', NOW(), NOW()
WHERE NOT EXISTS (SELECT 1 FROM m_location_config WHERE location_code = '*' AND setting_name = 'PO_COVER_DAYS');

-- 6. Menu: Transactions > Purchase Orders. Granted per bunk (override),
--    MC2 only for now. SuperUser always sees it.
INSERT IGNORE INTO m_menu_items
    (menu_code, menu_name, icon, url_path, parent_code, sequence, group_code, effective_start_date, created_by)
VALUES
    ('PURCHASE_ORDER', 'Purchase Orders', 'bi-cart-plus', '/purchase-orders', 'TRANSACTIONS', 73, 'TRANSACTIONS', CURDATE(), 'system');

INSERT INTO m_menu_access_override (role, location_code, menu_code, allowed, effective_start_date, created_by, updated_by)
SELECT r.role, 'MC2', 'PURCHASE_ORDER', 1, CURDATE(), 'system', 'system'
FROM (SELECT 'PowerUser' AS role UNION ALL SELECT 'Admin' UNION ALL SELECT 'Manager') r
WHERE NOT EXISTS (
    SELECT 1 FROM m_menu_access_override o
    WHERE o.role = r.role AND o.location_code = 'MC2' AND o.menu_code = 'PURCHASE_ORDER'
);

CALL RefreshMenuCache();

-- Verify
SELECT 'tables' AS what, COUNT(*) AS n FROM information_schema.TABLES
 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('t_purchase_order','t_purchase_order_lines','t_purchase_order_invoice')
UNION ALL SELECT 'supplier address', COUNT(*) FROM information_schema.COLUMNS
 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'm_supplier' AND COLUMN_NAME = 'address'
UNION ALL SELECT 'config rows', COUNT(*) FROM m_location_config WHERE setting_name = 'PO_COVER_DAYS'
UNION ALL SELECT 'menu', COUNT(*) FROM m_menu_items WHERE menu_code = 'PURCHASE_ORDER'
UNION ALL SELECT 'menu access', COUNT(*) FROM m_menu_access_override WHERE menu_code = 'PURCHASE_ORDER';
