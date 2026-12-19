-- ============================================================
-- Quick Access: each user's most-used menus at the top of the sidebar
-- (desktop) and as shortcut tiles on the phone home page (/m).
--
-- 1. m_user_menu_pref — a user's own choices, per location:
--      PIN  = always show this menu, in `sequence` order
--      HIDE = never suggest this menu
--      OFF  = (menu_code '*') the user has turned Quick Access off for themselves
--      COUNT = (menu_code '#COUNT') how many items to show, in `sequence` (default 3, no row)
-- 2. Index on t_user_activity_log so the per-person "days used in the last
--    30 days" count does not scan the whole table.
-- 3. QUICK_ACCESS_ENABLED location setting, default N (off). Turn on per
--    bunk, e.g.:
--      INSERT INTO m_location_config (location_code, setting_name, setting_value,
--          effective_start_date, effective_end_date, created_by, updated_by,
--          creation_date, updation_date)
--      VALUES ('<LOCATION_CODE>', 'QUICK_ACCESS_ENABLED', 'Y', CURDATE(),
--          '9999-12-31', 'system', 'system', NOW(), NOW());
-- Safe to re-run.
-- ============================================================

CREATE TABLE IF NOT EXISTS m_user_menu_pref (
    pref_id        INT AUTO_INCREMENT PRIMARY KEY,
    person_id      INT NOT NULL,
    location_code  VARCHAR(10) NOT NULL,
    menu_code      VARCHAR(100) NOT NULL,
    pref_type      VARCHAR(10) NOT NULL,          -- PIN | HIDE | OFF | COUNT
    sequence       INT NOT NULL DEFAULT 0,
    created_at     TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at     TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uq_user_menu_pref (person_id, location_code, menu_code)
);

-- MySQL has no ADD INDEX IF NOT EXISTS: check information_schema first.
SET @qa_idx_exists = (
    SELECT COUNT(*) FROM information_schema.statistics
     WHERE table_schema = DATABASE()
       AND table_name = 't_user_activity_log'
       AND index_name = 'idx_person_location_timestamp'
);
SET @qa_sql = IF(@qa_idx_exists = 0,
    'ALTER TABLE t_user_activity_log ADD INDEX idx_person_location_timestamp (person_id, location_code, access_timestamp)',
    'SELECT 1');
PREPARE qa_stmt FROM @qa_sql;
EXECUTE qa_stmt;
DEALLOCATE PREPARE qa_stmt;

INSERT INTO m_location_config_catalog
    (setting_name, short_description, detailed_description, value_type, lookup_type, created_by, updated_by)
VALUES
    ('QUICK_ACCESS_ENABLED',
     'Quick Access: most-used menus at the top',
     'Y = each user sees their most-used menus (up to 6) at the top of the sidebar, and as shortcut tiles on the phone home page, plus a Search menu box (Ctrl+K). Users can pin, reorder and hide items, or turn it off for themselves. N = menus look as before.',
     'LOOKUP', 'YN_FLAG', 'system', 'system')
ON DUPLICATE KEY UPDATE
    short_description = VALUES(short_description),
    detailed_description = VALUES(detailed_description),
    value_type = VALUES(value_type),
    lookup_type = VALUES(lookup_type),
    updated_by = 'system';

-- Global default (off). m_location_config has no unique key on
-- (location_code, setting_name), so guard against a duplicate row.
INSERT INTO m_location_config
    (location_code, setting_name, setting_value, effective_start_date, effective_end_date,
     created_by, updated_by, creation_date, updation_date)
SELECT '*', 'QUICK_ACCESS_ENABLED', 'N', CURDATE(), '9999-12-31', 'system', 'system', NOW(), NOW()
FROM DUAL
WHERE NOT EXISTS (
    SELECT 1 FROM m_location_config WHERE location_code = '*' AND setting_name = 'QUICK_ACCESS_ENABLED'
);
