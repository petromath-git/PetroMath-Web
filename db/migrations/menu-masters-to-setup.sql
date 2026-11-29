-- Menu: rename the "Masters" section to "Setup" (owner, 2026-11-29: dealers don't understand "Masters").
-- The sidebar and the phone tile home show m_menu_groups.group_name (through user_menu_cache); the MASTERS parent
-- menu row carries the same name. Codes stay MASTERS, so menu access is unchanged. Safe to run again.
-- Logged-in users see the new name after they sign in again (the menu is copied into the session at login).

UPDATE m_menu_groups
   SET group_name = 'Setup', updated_by = 'system', updation_date = NOW()
 WHERE group_code = 'MASTERS' AND group_name = 'Masters';

UPDATE m_menu_items
   SET menu_name = 'Setup', updated_by = 'system', updation_date = NOW()
 WHERE menu_code = 'MASTERS' AND menu_name = 'Masters';

CALL RefreshMenuCache();

SELECT group_code, group_name FROM m_menu_groups WHERE group_code = 'MASTERS';
SELECT DISTINCT group_name FROM user_menu_cache WHERE group_code = 'MASTERS';
