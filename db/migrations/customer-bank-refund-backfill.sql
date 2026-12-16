-- ============================================================================
-- customer-bank-refund-backfill.sql  (ticket #515)
-- ============================================================================
-- Bank DEBITS tagged to a credit customer never reached the customer's
-- balance or statement. From this release the app creates a "Refund via bank"
-- customer debit adjustment for them (dao/customer-bank-refund-dao.js):
--   source_table = 'BANK_TXN', source_id = t_bank_id, type 208,
--   reference_no = 'SPLIT-<split_id>' for split rows.
-- This script creates the same rows for debits tagged BEFORE the release.
-- Re-runnable: skips bank lines that already have one.
-- GL ignores these rows (BANK_TXN already posts the refund).
-- Digital vendors (card_flag = 'Y') are excluded.
-- Only bank lines from 01-Apr-2026 (FY 2026-27). Earlier ones stay as they are.
-- Delete hand-made duplicates FIRST: adj 489 (SFS PROMPT ROADWAYS 25,700) and
-- 556 (MC2 SARATHA SCHOOL 1,00,000) already cover bank lines 63897 / 65669.
-- ============================================================================

-- 1. Preview: what will be created
SELECT mb.location_code, tbt.t_bank_id, tbt.trans_date, x.creditlist_id, mcl.Company_Name, x.amount, x.split_id
FROM (
    SELECT t_bank_id, external_id AS creditlist_id, debit_amount AS amount, NULL AS split_id, remarks
    FROM t_bank_transaction
    WHERE external_source = 'Credit' AND debit_amount > 0 AND external_id IS NOT NULL
      AND IFNULL(is_split, 'N') = 'N'
    UNION ALL
    SELECT s.t_bank_id, s.external_id, s.amount, s.split_id, COALESCE(s.remarks, p.remarks)
    FROM t_bank_transaction_splits s
    JOIN t_bank_transaction p ON p.t_bank_id = s.t_bank_id
    WHERE p.is_split = 'Y' AND p.debit_amount > 0
      AND s.external_source = 'Credit' AND s.amount > 0 AND s.external_id IS NOT NULL
) x
JOIN t_bank_transaction tbt ON tbt.t_bank_id = x.t_bank_id
JOIN m_bank mb              ON mb.bank_id = tbt.bank_id AND COALESCE(mb.is_oil_company, 'N') <> 'Y'
JOIN m_credit_list mcl      ON mcl.creditlist_id = x.creditlist_id AND COALESCE(mcl.card_flag, 'N') <> 'Y'
WHERE tbt.trans_date >= '2026-04-01'   -- FY 2026-27 onwards only
  AND NOT EXISTS (SELECT 1 FROM t_adjustments a WHERE a.source_table = 'BANK_TXN' AND a.source_id = x.t_bank_id)
ORDER BY mb.location_code, tbt.trans_date;

-- 2. Create
INSERT INTO t_adjustments
    (adjustment_date, location_code, description, external_id, external_source,
     debit_amount, credit_amount, adjustment_type, status, reference_no,
     source_table, source_id, created_by, updated_by)
SELECT tbt.trans_date, mb.location_code,
       LEFT(IF(x.remarks IS NULL OR x.remarks = '', 'Refund via bank', CONCAT('Refund via bank - ', x.remarks)), 250),
       x.creditlist_id, 'CUSTOMER', x.amount, NULL, '208', 'ACTIVE',
       IF(x.split_id IS NULL, NULL, CONCAT('SPLIT-', x.split_id)),
       'BANK_TXN', x.t_bank_id, 'tkt515-backfill', 'tkt515-backfill'
FROM (
    SELECT t_bank_id, external_id AS creditlist_id, debit_amount AS amount, NULL AS split_id, remarks
    FROM t_bank_transaction
    WHERE external_source = 'Credit' AND debit_amount > 0 AND external_id IS NOT NULL
      AND IFNULL(is_split, 'N') = 'N'
    UNION ALL
    SELECT s.t_bank_id, s.external_id, s.amount, s.split_id, COALESCE(s.remarks, p.remarks)
    FROM t_bank_transaction_splits s
    JOIN t_bank_transaction p ON p.t_bank_id = s.t_bank_id
    WHERE p.is_split = 'Y' AND p.debit_amount > 0
      AND s.external_source = 'Credit' AND s.amount > 0 AND s.external_id IS NOT NULL
) x
JOIN t_bank_transaction tbt ON tbt.t_bank_id = x.t_bank_id
JOIN m_bank mb              ON mb.bank_id = tbt.bank_id AND COALESCE(mb.is_oil_company, 'N') <> 'Y'
JOIN m_credit_list mcl      ON mcl.creditlist_id = x.creditlist_id AND COALESCE(mcl.card_flag, 'N') <> 'Y'
WHERE tbt.trans_date >= '2026-04-01'   -- FY 2026-27 onwards only
  AND NOT EXISTS (SELECT 1 FROM t_adjustments a WHERE a.source_table = 'BANK_TXN' AND a.source_id = x.t_bank_id);

-- 3. Check
SELECT location_code, COUNT(*) AS rows_made, SUM(debit_amount) AS total
FROM t_adjustments WHERE source_table = 'BANK_TXN' GROUP BY location_code;
