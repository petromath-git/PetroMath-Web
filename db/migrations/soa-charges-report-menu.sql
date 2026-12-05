-- ============================================================================
-- SOA Charges report (/soa-charges) — tkt #523
--
-- The charges the oil company debits to the bunk's account (SOA): LFR, e-lock,
-- card commission, POS rental, interest on delayed payment ... totalled by
-- ledger, and the per-load LFR check against Tank Receipts (BPCL, first SFS).
-- No new tables: it reads t_bank_transaction of the oil company account.
--
-- Menu: Reports > SOA Charges, for Admin, PowerUser, SuperUser everywhere
-- (same as IOCL Invoices). Safe to re-run.
-- ============================================================================

INSERT INTO m_menu_items
    (menu_code, menu_name, icon, url_path, parent_code, sequence, group_code, effective_start_date, created_by)
SELECT 'SOA_CHARGES_REPORT', 'SOA Charges', 'bi-receipt', '/soa-charges', 'REPORTS', 51, 'REPORTS_SECTION', CURDATE(), 'system'
FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM m_menu_items WHERE menu_code = 'SOA_CHARGES_REPORT' OR url_path = '/soa-charges');

INSERT INTO m_menu_access_global (role, menu_code, allowed, effective_start_date, created_by)
SELECT r.role, 'SOA_CHARGES_REPORT', 1, CURDATE(), 'system'
FROM (SELECT 'SuperUser' AS role UNION ALL SELECT 'PowerUser' UNION ALL SELECT 'Admin') r
WHERE NOT EXISTS (SELECT 1 FROM m_menu_access_global g WHERE g.role = r.role AND g.menu_code = 'SOA_CHARGES_REPORT');

CALL RefreshMenuCache();

-- Verify
SELECT menu_code, menu_name, url_path, parent_code, sequence FROM m_menu_items WHERE menu_code = 'SOA_CHARGES_REPORT';
SELECT role, menu_code, allowed FROM m_menu_access_global WHERE menu_code = 'SOA_CHARGES_REPORT';
