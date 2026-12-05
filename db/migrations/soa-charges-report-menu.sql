-- ============================================================================
-- SOA Charges report (/soa-charges) — tkt #523
--
-- The charges the oil company debits to the bunk's account (SOA): LFR, e-lock,
-- card commission, POS rental, interest on delayed payment ... totalled by
-- ledger, and the per-load LFR check against Tank Receipts (BPCL, first SFS).
-- No new tables: it reads t_bank_transaction of the oil company account.
--
-- Menu: Reports > SOA Charges, for Admin, PowerUser, SuperUser — only at bunks
-- whose oil company sends no charge invoices (BPCL: SFS). IOCL bunks already have
-- IOCL Invoices > SAP Charges (with the emailed invoices), so they don't get it;
-- /soa-charges there opens that page. A new BPCL/HPCL bunk: add its override rows.
-- Safe to re-run (also undoes the first version's global grant).
-- ============================================================================

INSERT INTO m_menu_items
    (menu_code, menu_name, icon, url_path, parent_code, sequence, group_code, effective_start_date, created_by)
SELECT 'SOA_CHARGES_REPORT', 'SOA Charges', 'bi-receipt', '/soa-charges', 'REPORTS', 51, 'REPORTS_SECTION', CURDATE(), 'system'
FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM m_menu_items WHERE menu_code = 'SOA_CHARGES_REPORT' OR url_path = '/soa-charges');

-- not for every bunk (the first version granted it globally)
DELETE FROM m_menu_access_global WHERE menu_code = 'SOA_CHARGES_REPORT';

INSERT INTO m_menu_access_override (role, location_code, menu_code, allowed, effective_start_date, effective_end_date, created_by)
SELECT r.role, l.location_code, 'SOA_CHARGES_REPORT', 1, CURDATE(), '9999-12-31', 'system'
FROM (SELECT 'SuperUser' AS role UNION ALL SELECT 'PowerUser' UNION ALL SELECT 'Admin') r
CROSS JOIN (SELECT 'SFS' AS location_code) l
WHERE NOT EXISTS (SELECT 1 FROM m_menu_access_override o
                  WHERE o.role = r.role AND o.location_code = l.location_code AND o.menu_code = 'SOA_CHARGES_REPORT');

CALL RefreshMenuCache();

-- Verify
SELECT menu_code, menu_name, url_path, parent_code, sequence FROM m_menu_items WHERE menu_code = 'SOA_CHARGES_REPORT';
SELECT role, location_code, allowed FROM m_menu_access_override WHERE menu_code = 'SOA_CHARGES_REPORT';
SELECT COUNT(*) AS global_rows FROM m_menu_access_global WHERE menu_code = 'SOA_CHARGES_REPORT';
SELECT DISTINCT location_code FROM user_menu_cache WHERE menu_code = 'SOA_CHARGES_REPORT';
