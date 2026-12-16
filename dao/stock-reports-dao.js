// dao/stock-reports-dao.js
const db = require("../db/db-connection");
const { Sequelize } = require("sequelize");

module.exports = {
    
    // Get stock summary for all products on a specific date
    getStockSummary: async (locationCode, reportDate) => {
        try {
            const query = `
                SELECT 
                    p.product_id,
                    p.product_name,
                    p.unit,
                    get_closing_product_stock_balance(p.product_id, ?, ?) as closing_stock
                FROM m_product p
                WHERE p.location_code = ?
                AND p.is_lube_product = 1
                ORDER BY p.product_name
            `;

            return await db.sequelize.query(query, {
                replacements: [locationCode, reportDate, locationCode],
                type: Sequelize.QueryTypes.SELECT
            });
        } catch (error) {
            console.error('Error fetching stock summary:', error);
            throw error;
        }
    },

    // Get the sum of OPENING adjustments for a product on a specific date
    // Used as fallback opening balance when the report starts from the very first tracking date
    getOpeningAdjustmentOnDate: async (productId, locationCode, date) => {
        try {
            const query = `
                SELECT COALESCE(SUM(qty), 0) as opening_qty
                FROM t_lubes_stock_adjustment
                WHERE product_id = ?
                  AND location_code = ?
                  AND adjustment_type = 'OPENING'
                  AND DATE(adjustment_date) = ?
            `;
            const result = await db.sequelize.query(query, {
                replacements: [productId, locationCode, date],
                type: Sequelize.QueryTypes.SELECT
            });
            const qty = result[0]?.opening_qty;
            return (qty !== null && qty !== undefined && parseFloat(qty) > 0)
                ? parseFloat(qty)
                : null;
        } catch (error) {
            console.error('Error fetching opening adjustment:', error);
            throw error;
        }
    },

    // Get stock balance for a product on a specific date
    getStockBalance: async (productId, locationCode, date) => {
        try {
            const query = `
                SELECT get_closing_product_stock_balance(?, ?, ?) as stock_balance
            `;
            
            const result = await db.sequelize.query(query, {
                replacements: [productId, locationCode, date],
                type: Sequelize.QueryTypes.SELECT
            });

              
            
            const balance = result[0]?.stock_balance;
            return balance !== null && balance !== undefined ? balance : null;
        } catch (error) {
            console.error('Error fetching stock balance:', error);
            throw error;
        }
    },

    // Get stock ledger (detailed transactions) for a product
    // Get stock ledger - just transactions between dates
getStockLedger: async (productId, locationCode, fromDate, toDate) => {
    try {
        const query = `
            SELECT * FROM (
                -- Lube invoice purchases
                SELECT
                    hdr.invoice_date as txn_date,
                    CONVERT('PURCHASE' USING utf8mb4) as txn_type,
                    CONVERT(COALESCE(hdr.invoice_number, '') USING utf8mb4) as reference_no,
                    li.qty as quantity,
                    0 as out_qty,
                    li.qty as in_qty,
                    CONVERT(COALESCE(s.supplier_name, '') USING utf8mb4) as party_name,
                    li.net_rate as rate,
                    (li.qty * li.net_rate) as amount
                FROM t_lubes_inv_lines li
                JOIN t_lubes_inv_hdr hdr ON li.lubes_hdr_id = hdr.lubes_hdr_id
                LEFT JOIN m_supplier s ON hdr.supplier_id = s.supplier_id
                WHERE li.product_id = ?
                AND hdr.location_code = ?
                AND DATE(hdr.invoice_date) BETWEEN ? AND ?

                UNION ALL

                -- Fuel invoice purchases (tank products: MS, HSD, CNG, etc.)
                SELECT
                    ti.invoice_date as txn_date,
                    CONVERT('PURCHASE' USING utf8mb4) as txn_type,
                    CONVERT(COALESCE(ti.invoice_number, '') USING utf8mb4) as reference_no,
                    IF(COALESCE(tid.qty_unit, 'KL') = 'KL', tid.quantity * 1000, tid.quantity) as quantity,
                    0 as out_qty,
                    IF(COALESCE(tid.qty_unit, 'KL') = 'KL', tid.quantity * 1000, tid.quantity) as in_qty,
                    CONVERT(COALESCE(ti.supplier, '') USING utf8mb4) as party_name,
                    tid.rate_per_kl as rate,
                    tid.total_line_amount as amount
                FROM t_tank_invoice_dtl tid
                JOIN t_tank_invoice ti ON tid.invoice_id = ti.id
                WHERE tid.product_id = ?
                AND ti.location_id = ?
                AND DATE(ti.invoice_date) BETWEEN ? AND ?

                UNION ALL

                -- Cash Sales
                SELECT
                    c.closing_date as txn_date,
                    CONVERT('CASH SALE' USING utf8mb4) as txn_type,
                    CONVERT(COALESCE(cs.bill_no, '') USING utf8mb4) as reference_no,
                    cs.qty as quantity,
                    cs.qty as out_qty,
                    0 as in_qty,
                    CONVERT('Cash Sale' USING utf8mb4) as party_name,
                    cs.price as rate,
                    cs.amount as amount
                FROM t_cashsales cs
                JOIN t_closing c ON cs.closing_id = c.closing_id
                WHERE cs.product_id = ?
                AND c.location_code = ?
                AND DATE(c.closing_date) BETWEEN ? AND ?

                UNION ALL

                -- Credit Sales
                SELECT
                    c.closing_date as txn_date,
                    CONVERT('CREDIT SALE' USING utf8mb4) as txn_type,
                    CONVERT(COALESCE(cr.bill_no, '') USING utf8mb4) as reference_no,
                    cr.qty as quantity,
                    cr.qty as out_qty,
                    0 as in_qty,
                    CONVERT(COALESCE(cl.Company_Name, '') USING utf8mb4) as party_name,
                    cr.price as rate,
                    cr.amount as amount
                FROM t_credits cr
                JOIN t_closing c ON cr.closing_id = c.closing_id
                LEFT JOIN m_credit_list cl ON cr.creditlist_id = cl.creditlist_id
                WHERE cr.product_id = ?
                AND c.location_code = ?
                AND DATE(c.closing_date) BETWEEN ? AND ?

                UNION ALL

                -- 2T Oil
                SELECT
                    c.closing_date as txn_date,
                    CONVERT('2T OIL' USING utf8mb4) as txn_type,
                    CONVERT('' USING utf8mb4) as reference_no,
                    (o.given_qty - o.returned_qty) as quantity,
                    (o.given_qty - o.returned_qty) as out_qty,
                    0 as in_qty,
                    CONVERT('2T Oil Distribution' USING utf8mb4) as party_name,
                    o.price as rate,
                    ((o.given_qty - o.returned_qty) * o.price) as amount
                FROM t_2toil o
                JOIN t_closing c ON o.closing_id = c.closing_id
                WHERE o.product_id = ?
                AND c.location_code = ?
                AND DATE(c.closing_date) BETWEEN ? AND ?
                AND (o.given_qty - o.returned_qty) > 0

                UNION ALL

                -- Day Bill Sales (cash + digital portions; credits are tracked separately above)
                -- is_tank_product=1 gate matches get_closing_product_stock_balance/
                -- get_all_products_stock_summary — generate_day_bill also copies 2T oil rows
                -- into t_day_bill_items, so without this gate 2T oil double-counts with the branch above.
                SELECT
                    tdb.bill_date as txn_date,
                    CONVERT('DAY BILL' USING utf8mb4) as txn_type,
                    CONVERT('' USING utf8mb4) as reference_no,
                    SUM(tdi.quantity) as quantity,
                    SUM(tdi.quantity) as out_qty,
                    0 as in_qty,
                    CONVERT('Day Bill' USING utf8mb4) as party_name,
                    MAX(tdi.rate) as rate,
                    SUM(tdi.total_amount) as amount
                FROM t_day_bill tdb
                JOIN t_day_bill_header tdbh ON tdbh.day_bill_id = tdb.day_bill_id
                JOIN t_day_bill_items tdi ON tdi.header_id = tdbh.header_id
                JOIN m_product dbp ON dbp.product_id = tdi.product_id AND dbp.is_tank_product = 1
                WHERE tdi.product_id = ?
                AND tdb.location_code = ?
                AND tdb.bill_date BETWEEN ? AND ?
                GROUP BY tdb.bill_date

                UNION ALL

                -- Stock Adjustments (IN and OUT only — OPENING is the balance anchor, never a line item)
                SELECT
                    sa.adjustment_date as txn_date,
                    CONVERT(CONCAT('ADJUSTMENT ', sa.adjustment_type) USING utf8mb4) as txn_type,
                    CONVERT('' USING utf8mb4) as reference_no,
                    sa.qty as quantity,
                    CASE WHEN sa.adjustment_type = 'OUT' THEN sa.qty ELSE 0 END as out_qty,
                    CASE WHEN sa.adjustment_type = 'IN' THEN sa.qty ELSE 0 END as in_qty,
                    CONVERT(COALESCE(sa.remarks, '') USING utf8mb4) as party_name,
                    NULL as rate,
                    NULL as amount
                FROM t_lubes_stock_adjustment sa
                WHERE sa.product_id = ?
                AND sa.location_code = ?
                AND sa.adjustment_type IN ('IN', 'OUT')
                AND DATE(sa.adjustment_date) BETWEEN ? AND ?
                
            ) as all_transactions
            ORDER BY txn_date, txn_type
        `;
        
        return await db.sequelize.query(query, {
            replacements: [
                productId, locationCode, fromDate, toDate,  // Lube invoice purchases
                productId, locationCode, fromDate, toDate,  // Fuel invoice purchases
                productId, locationCode, fromDate, toDate,  // Cash Sales
                productId, locationCode, fromDate, toDate,  // Credit Sales
                productId, locationCode, fromDate, toDate,  // 2T Oil
                productId, locationCode, fromDate, toDate,  // Day Bill Sales
                productId, locationCode, fromDate, toDate   // Adjustments
            ],
            type: Sequelize.QueryTypes.SELECT
        });
    } catch (error) {
        console.error('Error fetching stock ledger:', error);
        throw error;
    }
},
// Get stock summary for all products (optimized)
getStockSummaryOptimized: async (locationCode, fromDate, toDate) => {
    try {
        const query = `CALL get_all_products_stock_summary(?, ?, ?)`;
        
        const results  = await db.sequelize.query(query, {
            replacements: [locationCode, fromDate, toDate]
            // DON'T specify type for stored procedures
        });
        
       
       
        
        return results;


    } catch (error) {
        console.error('Error fetching stock summary:', error);
        throw error;
    }
},

getIntercompanyBowsers: async (locationCode) => {
    try {
        return await db.sequelize.query(
            `SELECT b.bowser_id, b.bowser_name, b.location_code, b.product_id,
                    p.product_name, p.unit, b.is_active
             FROM m_bowser b
             JOIN m_product p ON p.product_id = b.product_id
             WHERE b.location_code = :locationCode
             ORDER BY b.bowser_name`,
            {
                replacements: { locationCode },
                type: Sequelize.QueryTypes.SELECT
            }
        );
    } catch (error) {
        console.error('Error fetching intercompany bowsers:', error);
        throw error;
    }
},

getIntercompanyLedgerOpening: async (bowserId, locationCode, fromDate) => {
    try {
        const query = `
            SELECT ROUND(
                COALESCE((
                    SELECT SUM(tci.quantity)
                    FROM t_closing_intercompany tci
                    WHERE tci.bowser_id = :bowserId
                      AND tci.location_code = :locationCode
                      AND DATE(tci.closing_date) < :fromDate
                ), 0)
                -
                COALESCE((
                    SELECT SUM(bcl.closing_meter - bcl.opening_meter - COALESCE(bcl.testing_qty, 0))
                    FROM t_bowser_closing bcl
                    WHERE bcl.bowser_id = :bowserId
                      AND bcl.location_code = :locationCode
                      AND bcl.status = 'CLOSED'
                      AND DATE(bcl.closing_date) < :fromDate
                ), 0)
            , 3) AS opening_qty
        `;

        const rows = await db.sequelize.query(query, {
            replacements: { bowserId, locationCode, fromDate },
            type: Sequelize.QueryTypes.SELECT
        });

        return parseFloat(rows[0]?.opening_qty || 0);
    } catch (error) {
        console.error('Error fetching intercompany ledger opening:', error);
        throw error;
    }
},

getIntercompanyLedger: async (bowserId, locationCode, fromDate, toDate) => {
    try {
        const query = `
            SELECT
                txn_date,
                txn_type,
                reference_no,
                particulars,
                qty_in AS in_qty,
                qty_out AS out_qty,
                sort_order
            FROM (
                SELECT
                    DATE(tci.closing_date) AS txn_date,
                    CONVERT('FILL IN' USING utf8mb4) AS txn_type,
                    CONVERT(CAST(tci.closing_id AS CHAR) USING utf8mb4) AS reference_no,
                    CONVERT(CONCAT('Shift Closing #', tci.closing_id) USING utf8mb4) AS particulars,
                    ROUND(tci.quantity, 3) AS qty_in,
                    CAST(0 AS DECIMAL(12,3)) AS qty_out,
                    1 AS sort_order
                FROM t_closing_intercompany tci
                WHERE tci.bowser_id = :bowserId
                  AND tci.location_code = :locationCode
                  AND DATE(tci.closing_date) BETWEEN :fromDate AND :toDate

                UNION ALL

                SELECT
                    DATE(bcl.closing_date) AS txn_date,
                    CONVERT('SALE OUT' USING utf8mb4) AS txn_type,
                    CONVERT(CAST(bcl.bowser_closing_id AS CHAR) USING utf8mb4) AS reference_no,
                    CONVERT(CONCAT('Bowser Closing #', bcl.bowser_closing_id) USING utf8mb4) AS particulars,
                    CAST(0 AS DECIMAL(12,3)) AS qty_in,
                    ROUND(bcl.closing_meter - bcl.opening_meter - COALESCE(bcl.testing_qty, 0), 3) AS qty_out,
                    2 AS sort_order
                FROM t_bowser_closing bcl
                WHERE bcl.bowser_id = :bowserId
                  AND bcl.location_code = :locationCode
                  AND bcl.status = 'CLOSED'
                  AND DATE(bcl.closing_date) BETWEEN :fromDate AND :toDate
            ) ledger
            ORDER BY txn_date, sort_order, reference_no
        `;

        return await db.sequelize.query(query, {
            replacements: { bowserId, locationCode, fromDate, toDate },
            type: Sequelize.QueryTypes.SELECT
        });
    } catch (error) {
        console.error('Error fetching intercompany ledger:', error);
        throw error;
    }
},

// Tank variance input data (tank dips + dip chart + pump readings + receipts)
getTankVarianceInputs: async (locationCode, fromDate, toDate) => {
    try {
        const fromStart = `${fromDate} 00:00:00`;

        const tanks = await db.sequelize.query(
            `SELECT tank_id, tank_code, product_code, dipchartid
             FROM m_tank
             WHERE location_code = :locationCode`,
            {
                replacements: { locationCode },
                type: Sequelize.QueryTypes.SELECT
            }
        );

        const dipchartIds = [...new Set(tanks.map(t => t.dipchartid).filter(Boolean))];
        let dipChartLines = [];
        if (dipchartIds.length > 0) {
            dipChartLines = await db.sequelize.query(
                `SELECT dipchartid, dip_cm, volume_liters, diff_liters_mm
                 FROM m_tank_dipchart_lines
                 WHERE dipchartid IN (:dipchartIds)
                 ORDER BY dipchartid, dip_cm`,
                {
                    replacements: { dipchartIds },
                    type: Sequelize.QueryTypes.SELECT
                }
            );
        }

        const currentDips = await db.sequelize.query(
            `SELECT td.tdip_id,
                    td.tank_id,
                    DATE_FORMAT(td.dip_date, '%Y-%m-%d') AS dip_date,
                    TIME_FORMAT(td.dip_time, '%H:%i:%s') AS dip_time,
                    td.dip_reading
             FROM t_tank_dip td
             WHERE td.location_code = :locationCode
               AND DATE(td.dip_date) BETWEEN :fromDate AND :toDate`,
            {
                replacements: { locationCode, fromDate, toDate },
                type: Sequelize.QueryTypes.SELECT
            }
        );

        const previousDips = await db.sequelize.query(
            `SELECT td.tdip_id,
                    td.tank_id,
                    DATE_FORMAT(td.dip_date, '%Y-%m-%d') AS dip_date,
                    TIME_FORMAT(td.dip_time, '%H:%i:%s') AS dip_time,
                    td.dip_reading
             FROM t_tank_dip td
             INNER JOIN (
                 SELECT tank_id,
                        MAX(CONCAT(DATE(dip_date), ' ', TIME(dip_time))) AS max_ts
                 FROM t_tank_dip
                 WHERE location_code = :locationCode
                   AND CONCAT(DATE(dip_date), ' ', TIME(dip_time)) < :fromStart
                 GROUP BY tank_id
             ) prev
             ON prev.tank_id = td.tank_id
             AND CONCAT(DATE(td.dip_date), ' ', TIME(td.dip_time)) = prev.max_ts
             WHERE td.location_code = :locationCode`,
            {
                replacements: { locationCode, fromStart },
                type: Sequelize.QueryTypes.SELECT
            }
        );

        // First dip after the range closes the last day's period (e.g. the
        // 1st 5 AM dip closes the 31st), so each tank needs one dip beyond toDate.
        const nextDips = await db.sequelize.query(
            `SELECT td.tdip_id,
                    td.tank_id,
                    DATE_FORMAT(td.dip_date, '%Y-%m-%d') AS dip_date,
                    TIME_FORMAT(td.dip_time, '%H:%i:%s') AS dip_time,
                    td.dip_reading
             FROM t_tank_dip td
             INNER JOIN (
                 SELECT tank_id,
                        MIN(CONCAT(DATE(dip_date), ' ', TIME(dip_time))) AS min_ts
                 FROM t_tank_dip
                 WHERE location_code = :locationCode
                   AND DATE(dip_date) > :toDate
                 GROUP BY tank_id
             ) nxt
             ON nxt.tank_id = td.tank_id
             AND CONCAT(DATE(td.dip_date), ' ', TIME(td.dip_time)) = nxt.min_ts
             WHERE td.location_code = :locationCode`,
            {
                replacements: { locationCode, toDate },
                type: Sequelize.QueryTypes.SELECT
            }
        );

        const allDips = [...previousDips, ...currentDips, ...nextDips];

        // Receipts and testing must cover every dip period, including the parts
        // that start before fromDate or end after toDate.
        const dipDates = allDips.map(d => d.dip_date).sort();
        const flowFrom = dipDates.length ? dipDates[0] : fromDate;
        const flowTo = dipDates.length ? dipDates[dipDates.length - 1] : toDate;

        const allDipIds = [...new Set(allDips.map(d => d.tdip_id))];
        let pumpReadings = [];
        if (allDipIds.length > 0) {
            pumpReadings = await db.sequelize.query(
                `SELECT tdip_id, pump_id, reading
                 FROM t_tank_reading
                 WHERE tdip_id IN (:allDipIds)`,
                {
                    replacements: { allDipIds },
                    type: Sequelize.QueryTypes.SELECT
                }
            );
        }

        const receipts = await db.sequelize.query(
            `SELECT dtl.tank_id,
                    DATE_FORMAT(rcpt.decant_date, '%Y-%m-%d') AS decant_date,
                    rcpt.decant_time,
                    SUM(dtl.quantity) AS quantity_kl
             FROM t_tank_stk_rcpt_dtl dtl
             INNER JOIN t_tank_stk_rcpt rcpt ON rcpt.ttank_id = dtl.ttank_id
             WHERE rcpt.location_code = :locationCode
               AND DATE(rcpt.decant_date) BETWEEN :flowFrom AND :flowTo
             GROUP BY dtl.tank_id, DATE(rcpt.decant_date), rcpt.decant_time`,
            {
                replacements: { locationCode, flowFrom, flowTo },
                type: Sequelize.QueryTypes.SELECT
            }
        );

        const testings = await db.sequelize.query(
            `SELECT mpt.tank_id,
                    CONCAT(
                        DATE_FORMAT(tc.closing_date, '%Y-%m-%d'),
                        ' ',
                        TIME_FORMAT(COALESCE(tc.close_reading_time, '00:00:00'), '%H:%i:%s')
                    ) AS testing_ts,
                    SUM(COALESCE(tr.testing, 0)) AS testing_liters
             FROM t_reading tr
             INNER JOIN t_closing tc ON tc.closing_id = tr.closing_id
             INNER JOIN m_pump_tank mpt ON mpt.pump_id = tr.pump_id
                AND mpt.location_code = tc.location_code
                AND DATE(tc.closing_date) BETWEEN mpt.effective_start_date AND mpt.effective_end_date
             WHERE tc.location_code = :locationCode
               AND DATE(tc.closing_date) BETWEEN :flowFrom AND :flowTo
               AND COALESCE(tr.testing, 0) > 0
             GROUP BY mpt.tank_id,
                      CONCAT(
                        DATE_FORMAT(tc.closing_date, '%Y-%m-%d'),
                        ' ',
                        TIME_FORMAT(COALESCE(tc.close_reading_time, '00:00:00'), '%H:%i:%s')
                      )`,
            {
                replacements: { locationCode, flowFrom, flowTo },
                type: Sequelize.QueryTypes.SELECT
            }
        );

        return {
            tanks,
            dipChartLines,
            currentDips,
            previousDips,
            nextDips,
            pumpReadings,
            receipts,
            testings
        };
    } catch (error) {
        console.error('Error fetching tank variance inputs:', error);
        throw error;
    }
},

};
