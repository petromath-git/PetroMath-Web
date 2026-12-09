-- ============================================================
-- MANAGE_GL_ACCOUNTING: full Accounting (write) access by permission.
-- Owner request 2026-12-09: SFS auditor KRISHNAMOORTHY (KRISHN-SFS,
-- role Auditor) gets Manual Journal, GL Control / Create Accounting,
-- Setup, and Delete / Wipe Accounting.
--
-- Code: routes/gl-routes.js and the Product Ledger Map routes in
-- routes/products-routes.js now use
-- security.isAdminOrPermission('MANAGE_GL_ACCOUNTING') instead of
-- security.isAdmin(). Admin roles pass as before; any other role passes
-- only where it holds this permission. Read-only pages are unchanged
-- (VIEW_GL_ACCOUNTING, Auditor already has it globally).
--
-- Grant is Auditor @ SFS only (location-specific). He is the only
-- Auditor at SFS (checked on prod 2026-12-09).
--
-- Deploy the code before (or with) this; the rows alone do nothing.
-- Safe to re-run: NOT EXISTS guards on both inserts.
-- ============================================================

-- 1. Permission (location-specific, so a non-NULL location_code dedupes fine)
INSERT INTO m_role_permissions
    (role_id, can_reset_role_id, permission_type, location_specific, effective_start_date, effective_end_date, location_code, created_by)
SELECT r.role_id, r.role_id, 'MANAGE_GL_ACCOUNTING', 1, CURDATE(), '2099-12-31', 'SFS', 'SAKTHI'
FROM m_roles r
WHERE r.role_name = 'Auditor'
  AND NOT EXISTS (
      SELECT 1 FROM m_role_permissions rp
      WHERE rp.role_id = r.role_id
        AND rp.permission_type = 'MANAGE_GL_ACCOUNTING'
        AND rp.location_code = 'SFS'
  );

-- 2. Menu: every ACCOUNTING item for Auditor @ SFS (5 read-only items were
--    granted on 2026-12-09; this adds the rest, incl. the Setup parent header)
INSERT INTO m_menu_access_override
    (role, location_code, menu_code, allowed, effective_start_date, effective_end_date, created_by)
SELECT 'Auditor', 'SFS', mi.menu_code, 1, CURDATE(), NULL, 'SAKTHI'
FROM m_menu_items mi
WHERE mi.group_code = 'ACCOUNTING'
  AND NOT EXISTS (
      SELECT 1 FROM m_menu_access_override e
      WHERE e.role = 'Auditor' AND e.location_code = 'SFS' AND e.menu_code = mi.menu_code
        AND CURDATE() BETWEEN e.effective_start_date AND IFNULL(e.effective_end_date, '9999-12-31')
  );

CALL RefreshMenuCache();

-- ── VERIFY: expect 1 permission row and 16 menu rows ─────────────────────────
SELECT COUNT(*) AS manage_perm_rows
FROM m_role_permissions rp JOIN m_roles r ON r.role_id = rp.role_id
WHERE r.role_name = 'Auditor' AND rp.permission_type = 'MANAGE_GL_ACCOUNTING' AND rp.location_code = 'SFS';

SELECT COUNT(*) AS auditor_sfs_accounting_menus
FROM user_menu_cache
WHERE role = 'Auditor' AND location_code = 'SFS'
  AND menu_code IN (SELECT menu_code FROM m_menu_items WHERE group_code = 'ACCOUNTING');
