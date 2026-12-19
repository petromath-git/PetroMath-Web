-- ============================================================
-- FESTIVAL_DOODLE_ENABLED: switch the festival versions of the
-- sidebar logo doodle on or off (Christmas hat, New Year fireworks,
-- Pongal bullock cart, Sankranti kite). utils/festival-doodle.js.
--
-- Code default is Y, so this migration is not needed for the
-- feature to work. It adds the catalog row and a global '*' = Y row
-- so the setting shows on the Location Config screen (which lists
-- only settings with at least one m_location_config row).
-- Set '*' to N to switch festivals off everywhere, or add a row for
-- one bunk. Takes effect within a minute. Safe to re-run.
-- ============================================================

INSERT INTO m_location_config_catalog (setting_name, short_description, detailed_description, value_type, lookup_type, created_by, updated_by)
VALUES
('FESTIVAL_DOODLE_ENABLED', 'Show festival logo animations',
 'Y/N. When Y, the sidebar PetroMath logo animation changes on festival days (India time): Christmas 24-25 Dec, New Year 31 Dec-1 Jan, Pongal / Sankranti 13-16 Jan. N switches them off and the regular animation plays. Default Y. The ?pmFest= preview link still works when N. Checked in utils/festival-doodle.js.',
 'LOOKUP', 'YN_FLAG', 'system', 'system')
ON DUPLICATE KEY UPDATE
    short_description    = VALUES(short_description),
    detailed_description = VALUES(detailed_description),
    value_type           = VALUES(value_type),
    lookup_type          = VALUES(lookup_type),
    updated_by           = 'system';

-- Global default Y (guarded: m_location_config has no unique key)
INSERT INTO m_location_config (location_code, setting_name, setting_value, effective_start_date, effective_end_date, created_by, updated_by, creation_date, updation_date)
SELECT '*', 'FESTIVAL_DOODLE_ENABLED', 'Y', CURDATE(), '9999-12-31', 'system', 'system', NOW(), NOW()
FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM m_location_config WHERE setting_name = 'FESTIVAL_DOODLE_ENABLED');

-- Switch off everywhere:
-- UPDATE m_location_config SET setting_value = 'N', updated_by = 'system', updation_date = NOW()
--  WHERE location_code = '*' AND setting_name = 'FESTIVAL_DOODLE_ENABLED';
-- Switch off for one bunk (replace <LOC>):
-- INSERT INTO m_location_config (location_code, setting_name, setting_value, effective_start_date, effective_end_date, created_by, updated_by, creation_date, updation_date)
-- VALUES ('<LOC>', 'FESTIVAL_DOODLE_ENABLED', 'N', CURDATE(), '9999-12-31', 'system', 'system', NOW(), NOW());
