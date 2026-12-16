-- Ticket #515: customer security deposits
--
-- A security deposit is kept in its own customer ledger (SFS already names
-- them "<CUSTOMER> DEPOSIT"). This column links that deposit ledger to the
-- customer it belongs to, so the customer's statement can show the deposit
-- held separately (outside the running balance) and Customer Master can
-- settle it against the customer's dues when the account is closed.
--
-- Run BEFORE deploying the code: the m_credit_list model selects this column.
-- (Plain ADD COLUMN: MySQL 8 has no ADD COLUMN IF NOT EXISTS.)

ALTER TABLE m_credit_list
    ADD COLUMN deposit_of_creditlist_id INT NULL
        COMMENT 'Set on a security-deposit ledger: the customer whose deposit it holds (#515)'
        AFTER remittance_bank_id,
    ADD INDEX idx_mcl_deposit_of (deposit_of_creditlist_id);

-- Customer Master shows the "Security deposit of" field where the location
-- takes deposits. SFS already has CUSTOMER_OPENING_ADVANCE = Y, which turns it on.

-- SFS: link the existing deposit ledgers (prod ids, checked 02-DEC-2026).
-- The name check makes this a no-op if an id points at a different customer.
UPDATE m_credit_list d
JOIN   m_credit_list m ON m.creditlist_id = CASE d.creditlist_id
                                WHEN 809  THEN 775   -- DMART AVENUE SUPERMARTS LIMITED
                                WHEN 810  THEN 774   -- MOTHER TRANSPORT & EARTH MOVERS
                                WHEN 811  THEN 602   -- NAMBIKKAI ILLAM
                                WHEN 812  THEN 603   -- P K K ENTERPRISES
                                WHEN 813  THEN 605   -- POWERGRID TELESERVICES LIMITED
                                WHEN 819  THEN 818   -- AJAY POLY LIMITED
                                WHEN 1020 THEN 611   -- S K R TRANSPORT
                              END
SET    d.deposit_of_creditlist_id = m.creditlist_id
WHERE  d.location_code = 'SFS'
  AND  m.location_code = 'SFS'
  AND  d.Company_Name LIKE '%DEPOSIT'
  AND  d.Company_Name LIKE CONCAT(SUBSTRING(TRIM(m.Company_Name), 1, 12), '%');

-- Check: expect 7 rows
SELECT d.creditlist_id, d.Company_Name AS deposit_ledger, m.creditlist_id AS main_id, TRIM(m.Company_Name) AS customer
FROM   m_credit_list d JOIN m_credit_list m ON m.creditlist_id = d.deposit_of_creditlist_id
WHERE  d.location_code = 'SFS';
