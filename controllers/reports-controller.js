const dateFormat = require('dateformat');
const utils = require("../utils/app-utils");
var ReportDao = require("../dao/report-dao");
const config = require("../config/app-config").APP_CONFIGS;
const appCache = require("../utils/app-cache");
var CreditDao = require("../dao/credits-dao");
const customerDepositDao = require("../dao/customer-deposit-dao");
const moment = require('moment');
const locationConfig = require('../utils/location-config');

// Builds the Sales Summary rows (one per day or month) shared by the screen and the Excel export.
async function buildSalesSummaryRows(locationCode, fromDate, toDate, viewType) {
    const data = viewType === 'monthly'
        ? await ReportDao.getMonthlySales(locationCode, fromDate, toDate)
        : await ReportDao.getSales(locationCode, fromDate, toDate);

    const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    return data.map((salesSummary) => {
        const keyValue = {};

        if (viewType === 'monthly') {
            keyValue['Month'] = salesSummary.month_formatted;
        } else {
            keyValue['Date'] = salesSummary.closing_date_formatted;
            const dateObj = new Date(salesSummary.closing_date_formatted.split('-').reverse().join('-'));
            keyValue['Day'] = dayNames[dateObj.getDay()];
        }

        // Product columns are dynamic
        Object.keys(salesSummary).forEach((key) => {
            if (!['closing_date_formatted', 'month_formatted', 'month_key', 'loose'].includes(key)) {
                keyValue[key] = salesSummary[key];
            }
        });

        keyValue['2T Loose'] = salesSummary.loose;
        return keyValue;
    });
}

// Appends a 'Total' row summing every product column (skips Date/Month/Day).
function appendSalesTotalRow(rows, viewType) {
    if (rows.length === 0) return rows;
    const totals = {};
    rows.forEach((row) => {
        for (const key in row) {
            if (key === 'Date' || key === 'Month' || key === 'Day') continue;
            totals[key] = (totals[key] || 0) + Number(row[key] || 0);
        }
    });
    const totalRow = viewType === 'monthly' ? { 'Month': 'Total' } : { 'Date': 'Total', 'Day': '' };
    Object.keys(totals).forEach((key) => { totalRow[key] = totals[key]; });
    rows.push(totalRow);
    return rows;
}

module.exports = {
     getCreditReport: async(req, res) => {
       //console.log(req);
        let locationCode = req.user.location_code;
        let fromDate = dateFormat(new Date(), "yyyy-mm-dd");
        let toDate = dateFormat(new Date(), "yyyy-mm-dd");

        const showVehicleBreakup = await locationConfig.getLocationConfigValue(
            locationCode,
            'SHOW_VEHICLE_BREAKUP',
            'N'
        );
       // let cname = req.body.company_name;
        let cid;
        let route;

        console.log('getCreditReport: User Role:', req.user.Role);
        console.log('getCreditReport: User Creditlist ID:', req.user.creditlist_id);

        if(req.user.Role === 'Customer'){
          cid = req.user.creditlist_id;
          route = 'reports-customer-facing';
        }
        else{
          cid = req.body.company_id;
          route = 'reports';
        }
        let caller = req.body.caller;
        let reportType = req.body.reportType;
        

        if (reportType == 'Creditledger'){
          route = 'reports-credit-ledger';
        }

        // No/invalid customer: getBalance concatenates cid into SQL, so it errors, and
        // as an unhandled rejection that takes the Node process down.
        if (!/^[1-9]\d*$/.test(String(cid ?? ''))) {
          if (caller !== 'notpdf') throw new Error('No customer selected'); // PDF generator catches
          return res.redirect('/' + route);
        }

        if(req.body.fromClosingDate) {
          fromDate =req.body.fromClosingDate;
        }
        if(req.body.toClosingDate) {
          toDate = req.body.toClosingDate;
        }
        let Creditstmtlist=[];
        let credits = [];
        let OpeningBal;
        let closingBal;
        let totalDebits = 0;
        let totalCredits = 0;
        let renderData = {};
        // Selected customer's master record: a period without transactions still shows
        // their balance (#555). Only from this location, so no other bunk's balance leaks.
        let selectedCustomer = null;

        await CreditDao.findAll(locationCode)
        .then(data => {
            selectedCustomer = data.find((credit) => String(credit.creditlist_id) === String(cid)) || null;
            // If the user is a Customer, filter credits based on their `creditlist_id`
            data.forEach((credit) => {
                if (req.user.Role === 'Customer') {
                    // Only include credit data that matches the logged-in user's creditlist_id
                    if (credit.creditlist_id === cid) {  // Exclude Digital (card_flag === 'Y')
                        credits.push({
                            id: credit.creditlist_id,
                            name: credit.Company_Name
                        });
                    }
                } else {
                    // For non-Customer roles, you can apply other filters or show data differently
                    if (!(credit.card_flag === 'Y')) {  // Exclude Digital (card_flag === 'Y')
                        credits.push({
                            id: credit.creditlist_id,
                            name: credit.Company_Name
                        });
                    }
                }
            })
          });
                
              const data = await  ReportDao.getBalance(cid, fromDate,toDate);
              OpeningBal = data[0].OpeningData;
              closingBal = data[0].ClosingData;


              const data1 = await ReportDao.getCreditStmt(locationCode, fromDate,toDate,cid);

              // Security deposit held for this customer, shown outside the running balance (#515)
              let depositInfo = null;
              try {
                depositInfo = await customerDepositDao.getStatementInfo(cid, toDate);
              } catch (depErr) {
                console.error('getCreditReport: deposit info failed:', depErr.message);
              }

              const customerAddress = data1.length > 0 ? (data1[0].address || null) : (selectedCustomer?.address || null);
              const customerGstin   = data1.length > 0 ? (data1[0].gstin   || null) : (selectedCustomer?.gst || null);

              if (reportType == 'Creditledger') {
                let runningBalance = Number(OpeningBal); // Ensure it's a number                
              
                data1.forEach((creditstmtData) => {
                  let transactionAmount = Number(creditstmtData.amount); // Convert amount to number                  
              
                     // Use transaction_type field for clean, explicit logic
                      switch(creditstmtData.transaction_type) {
                          case 'SALE':
                          case 'BOWSER_SALE':
                          case 'ADJUSTMENT_DEBIT':
                              // Debit transactions - increase balance (like sales)
                              runningBalance += transactionAmount;
                              totalDebits += transactionAmount;
                              break;

                          case 'RECEIPT':
                          case 'ADJUSTMENT_CREDIT':
                              // Credit transactions - decrease balance (like payments)
                              runningBalance -= transactionAmount;
                              totalCredits += transactionAmount;
                              break;

                          default:
                              // Handle unexpected transaction types (fallback)
                              console.warn('Unknown transaction type:', creditstmtData.transaction_type);
                              // You could add logic here or treat as one type
                              break;
                      }



                  Creditstmtlist.push({
                    Date: dateFormat(creditstmtData.tran_date, "dd-mm-yyyy"),
                    Particulars: creditstmtData.bill_no,
                    companyName: creditstmtData.company_name,
                    Debit: (creditstmtData.transaction_type === 'SALE' || creditstmtData.transaction_type === 'BOWSER_SALE' || creditstmtData.transaction_type === 'ADJUSTMENT_DEBIT') ? transactionAmount : null,
                    Credit: (creditstmtData.transaction_type === 'RECEIPT' || creditstmtData.transaction_type === 'ADJUSTMENT_CREDIT') ? transactionAmount : null,
                    Narration: creditstmtData.notes,
                    Balance: runningBalance, // Updated balance calculation
                  });
                });
              }
              else {  
                let runningBalance = Number(OpeningBal); // Ensure it's a number     
                 
                  // Helper function to format odometer reading with Indian number format
                const formatOdometerReading = (reading) => {
                  if (!reading || reading === null || Number(reading) === 0) return '';
                  const formatted = new Intl.NumberFormat('en-IN', {
                    minimumFractionDigits: 2,
                    maximumFractionDigits: 2
                  }).format(reading);
                  return formatted + ' km';
                };
                


                data1.forEach((creditstmtData) => {
                  let transactionAmount = Number(creditstmtData.amount); // Convert amount to number                      
              
                                    // Use transaction_type field for clean, explicit logic
                        switch(creditstmtData.transaction_type) {
                            case 'SALE':
                            case 'BOWSER_SALE':
                            case 'ADJUSTMENT_DEBIT':
                                // Debit transactions - increase balance (like sales)
                                runningBalance += transactionAmount;
                                totalDebits += transactionAmount;
                                break;

                            case 'RECEIPT':
                            case 'ADJUSTMENT_CREDIT':
                                // Credit transactions - decrease balance (like payments)
                                runningBalance -= transactionAmount;
                                totalCredits += transactionAmount;
                                break;

                            default:
                                // Handle unexpected transaction types (fallback)
                                console.warn('Unknown transaction type:', creditstmtData.transaction_type);
                                // You could add logic here or treat as one type
                                break;
                        }

                  Creditstmtlist.push({
                    Date: dateFormat(creditstmtData.tran_date, "dd-mm-yyyy"),
                    Particulars: creditstmtData.bill_no,
                    companyName: creditstmtData.company_name,
                    Product: creditstmtData.product_name,
                    Price: creditstmtData.price,
                    "Price Discount": creditstmtData.price_discount,
                    Qty: creditstmtData.qty,
                    Debit: (creditstmtData.transaction_type === 'SALE' || creditstmtData.transaction_type === 'BOWSER_SALE' || creditstmtData.transaction_type === 'ADJUSTMENT_DEBIT') ? transactionAmount : null,
                    Credit: (creditstmtData.transaction_type === 'RECEIPT' || creditstmtData.transaction_type === 'ADJUSTMENT_CREDIT') ? transactionAmount : null,
                    Narration: creditstmtData.notes,
                    Balance: runningBalance,
                    'Odometer Reading': formatOdometerReading(creditstmtData.odometer_reading),
                    'Vehicle Number': creditstmtData.vehicle_number,
                  });
                });


              }
              
                        const formattedFromDate = moment(fromDate).format('DD/MM/YYYY');
                        const formattedToDate = moment(toDate).format('DD/MM/YYYY');

                        const showPeriodSummary = await locationConfig.getLocationConfigValue(locationCode, 'CREDIT_STMT_SHOW_PERIOD_SUMMARY', 'Y');
                        const showStatementNumber = await locationConfig.getLocationConfigValue(locationCode, 'CREDIT_STMT_SHOW_STATEMENT_NUMBER', 'N');
                        const balanceCrDrFormat = await locationConfig.getLocationConfigValue(locationCode, 'CREDIT_STMT_BALANCE_CRDR_FORMAT', 'N');
                        const showBalanceCol = await locationConfig.getLocationConfigValue(locationCode, 'CREDIT_STMT_SHOW_BALANCE', 'Y');
                        const showCustomerInfo = await locationConfig.getLocationConfigValue(locationCode, 'CREDIT_STMT_SHOW_CUSTOMER_INFO', 'N');
                        let statementNumber = null;
                        if (showStatementNumber === 'Y') {
                            try {
                                statementNumber = await ReportDao.createStatementRecord(
                                    locationCode, cid, fromDate, toDate,
                                    reportType || 'CreditDetails',
                                    req.user ? req.user.username || req.user.email : null
                                );
                            } catch (stmtErr) {
                                console.error('getCreditReport: failed to create statement record:', stmtErr.message);
                            }
                        }

                          // Prepare the render data
                      renderData ={
                        title: 'Reports',
                        user: req.user,
                        // Phone layout for the on-screen statement/ledger only; the PDF
                        // render stays exactly the desktop page
                        mobileReady: caller == 'notpdf' && (route === 'reports' || route === 'reports-credit-ledger'),
                        fromClosingDate: fromDate,
                        toClosingDate: toDate,
                        formattedFromDate: formattedFromDate,
                        formattedToDate: formattedToDate,
                        credits: credits,
                        company_id: cid,
                        creditstmt: Creditstmtlist,
                        customerName: selectedCustomer ? selectedCustomer.Company_Name : null,
                        openingbalance: OpeningBal,
                        closingbalance: closingBal,
                        cidparam: cid,
                        totalDebits: totalDebits,
                        totalCredits: totalCredits,
                        showVehicleBreakup: showVehicleBreakup,
                        showPeriodSummary: showPeriodSummary === 'Y',
                        statementNumber: statementNumber,
                        balanceCrDr: balanceCrDrFormat === 'Y',
                        showBalance: showBalanceCol === 'Y',
                        enableCreditExcelDownload: (await locationConfig.getLocationConfigValue(locationCode, 'ENABLE_CREDIT_REPORT_EXCEL_DOWNLOAD', 'N')) === 'Y',
                        customerAddress: showCustomerInfo === 'Y' ? customerAddress : null,
                        customerGstin: showCustomerInfo === 'Y' ? customerGstin : null,
                        depositInfo: depositInfo,
                      }

                    if(caller=='notpdf') {
                    res.render(route,renderData);
                    }else
                    {                
                
                      return new Promise((resolve, reject) => {
                        res.render(route,renderData,
                           (err, html) => {
                            if (err) {
                              console.error('getCreditReport: Error in res.render:', err);
                              reject(err); // Reject the promise if there's an error
                            } else {
                              console.log('getCreditReport: Successfully rendered HTML');
                              resolve(html); // Resolve the promise with the HTML content
                            }
                        });
                      }); 
                     
      
                }
    
    
    
              },
    exportCreditReportExcel: async(req, res) => {
        try {
          const ExcelJS = require('exceljs');

          let locationCode = req.user.location_code;
          let fromDate = dateFormat(new Date(), "yyyy-mm-dd");
          let toDate = dateFormat(new Date(), "yyyy-mm-dd");
          let cid;

          if(req.user.Role === 'Customer'){
            cid = req.user.creditlist_id;
          }
          else{
            cid = req.body.company_id;
          }

          // getBalance concatenates cid into SQL
          if (!/^[1-9]\d*$/.test(String(cid ?? ''))) {
            return res.status(400).send('Please select a customer.');
          }

          if(req.body.fromClosingDate) {
            fromDate = req.body.fromClosingDate;
          }
          if(req.body.toClosingDate) {
            toDate = req.body.toClosingDate;
          }

          const enableCreditExcelDownload = await locationConfig.getLocationConfigValue(
            locationCode,
            'ENABLE_CREDIT_REPORT_EXCEL_DOWNLOAD',
            'N'
          );

          if (enableCreditExcelDownload !== 'Y') {
            return res.status(403).send('Excel download is disabled for this location.');
          }

          const reportType = req.body.reportType || 'CreditDetails';

          const balanceData = await ReportDao.getBalance(cid, fromDate, toDate);
          const openingBal = Number(balanceData[0].OpeningData || 0);
          const closingBal = Number(balanceData[0].ClosingData || 0);
          const statementRows = await ReportDao.getCreditStmt(locationCode, fromDate, toDate, cid);

          let totalDebits = 0;
          let totalCredits = 0;
          let runningBalance = openingBal;
          const creditstmt = [];
          let customerName = 'Customer';

          const formatOdometerReading = (reading) => {
            if (!reading || reading === null) return '';
            const formatted = new Intl.NumberFormat('en-IN', {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2
            }).format(reading);
            return formatted + ' km';
          };

          const formatIndianNumber = (value) => new Intl.NumberFormat('en-IN', {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2
          }).format(Number(value || 0));

          const roundToTwo = (value) => {
            if (value === null || value === undefined || value === '') {
              return null;
            }
            return Number(Number(value).toFixed(2));
          };

          const sanitizeFilenamePart = (value, fallback = 'Customer') => {
            const sanitized = String(value || fallback)
              .replace(/[<>:"/\\|?*]+/g, ' ')
              .replace(/\s+/g, ' ')
              .trim()
              .replace(/ /g, '_')
              .replace(/\.+$/g, '');

            return (sanitized || fallback).slice(0, 50);
          };

          const getExcelColumnName = (columnNumber) => {
            let dividend = columnNumber;
            let columnName = '';

            while (dividend > 0) {
              const modulo = (dividend - 1) % 26;
              columnName = String.fromCharCode(65 + modulo) + columnName;
              dividend = Math.floor((dividend - modulo) / 26);
            }

            return columnName;
          };

          const credits = await CreditDao.findAll(locationCode);
          const selectedCredit = credits.find((credit) => String(credit.creditlist_id) === String(cid));

          if (selectedCredit && selectedCredit.Company_Name) {
            customerName = selectedCredit.Company_Name;
          } else if (statementRows.length > 0 && statementRows[0].company_name) {
            customerName = statementRows[0].company_name;
          }

          statementRows.forEach((creditstmtData) => {
            const transactionAmount = Number(creditstmtData.amount || 0);

            switch(creditstmtData.transaction_type) {
              case 'SALE':
              case 'BOWSER_SALE':
              case 'ADJUSTMENT_DEBIT':
                runningBalance += transactionAmount;
                totalDebits += transactionAmount;
                break;

              case 'RECEIPT':
              case 'ADJUSTMENT_CREDIT':
                runningBalance -= transactionAmount;
                totalCredits += transactionAmount;
                break;

              default:
                break;
            }

            if (reportType === 'Creditledger') {
              creditstmt.push({
                Date: dateFormat(creditstmtData.tran_date, "dd-mm-yyyy"),
                Particulars: creditstmtData.bill_no,
                'Debit (Rs.)': (creditstmtData.transaction_type === 'SALE' || creditstmtData.transaction_type === 'BOWSER_SALE' || creditstmtData.transaction_type === 'ADJUSTMENT_DEBIT') ? transactionAmount : null,
                'Credit (Rs.)': (creditstmtData.transaction_type === 'RECEIPT' || creditstmtData.transaction_type === 'ADJUSTMENT_CREDIT') ? transactionAmount : null,
                'Balance (Rs.)': runningBalance,
                Narration: creditstmtData.notes || ''
              });
            } else {
              creditstmt.push({
                Date: dateFormat(creditstmtData.tran_date, "dd-mm-yyyy"),
                Particulars: creditstmtData.bill_no,
                Product: creditstmtData.product_name,
                'Vehicle Number': creditstmtData.vehicle_number || '',
                'Odometer Reading': formatOdometerReading(creditstmtData.odometer_reading),
                'Price (Rs.)': roundToTwo(creditstmtData.price),
                'Price Discount (Rs.)': roundToTwo(creditstmtData.price_discount),
                Quantity: roundToTwo(creditstmtData.qty),
                'Debit (Rs.)': (creditstmtData.transaction_type === 'SALE' || creditstmtData.transaction_type === 'BOWSER_SALE' || creditstmtData.transaction_type === 'ADJUSTMENT_DEBIT') ? transactionAmount : null,
                'Credit (Rs.)': (creditstmtData.transaction_type === 'RECEIPT' || creditstmtData.transaction_type === 'ADJUSTMENT_CREDIT') ? transactionAmount : null,
                'Balance (Rs.)': runningBalance,
                Narration: creditstmtData.notes || ''
              });
            }
          });

          const showPriceDiscountColumn = reportType !== 'Creditledger' && creditstmt.some(val => val['Price Discount (Rs.)'] != null && val['Price Discount (Rs.)'] !== '' && val['Price Discount (Rs.)'] != 0);
          const showVehicleColumn = reportType !== 'Creditledger' && creditstmt.some(val => val['Vehicle Number']);
          const showOdometerColumn = reportType !== 'Creditledger' && creditstmt.some(val => val['Odometer Reading']);

          const workbook = new ExcelJS.Workbook();
          const sheet = workbook.addWorksheet('Credit Detail');
          let currentRow = 1;

          const columns = [
            { header: 'Date', key: 'Date', width: 14 },
            { header: 'Particulars', key: 'Particulars', width: 24 }
          ];

          if (reportType !== 'Creditledger') {
            columns.push({ header: 'Product Name', key: 'Product', width: 22 });
          }

          if (showVehicleColumn) {
            columns.push({ header: 'Vehicle Number', key: 'Vehicle Number', width: 18 });
          }
          if (showOdometerColumn) {
            columns.push({ header: 'Odometer Reading', key: 'Odometer Reading', width: 18 });
          }

          columns.push({ header: 'Price (Rs.)', key: 'Price (Rs.)', width: 14 });

          if (showPriceDiscountColumn) {
            columns.push({ header: 'Price Discount (Rs.)', key: 'Price Discount (Rs.)', width: 18 });
          }

          columns.push(
            { header: 'Quantity', key: 'Quantity', width: 14 },
            { header: 'Debit (Rs.)', key: 'Debit (Rs.)', width: 14 },
            { header: 'Credit (Rs.)', key: 'Credit (Rs.)', width: 14 },
            { header: 'Balance (Rs.)', key: 'Balance (Rs.)', width: 14 },
            { header: 'Narration', key: 'Narration', width: 30 }
          );

          const lastColumnName = getExcelColumnName(columns.length);

          sheet.mergeCells(`A${currentRow}:${lastColumnName}${currentRow}`);
          sheet.getCell(`A${currentRow}`).value = reportType === 'Creditledger' ? 'CREDIT LEDGER' : 'CREDIT DETAIL REPORT';
          sheet.getCell(`A${currentRow}`).font = { bold: true, size: 14 };
          sheet.getCell(`A${currentRow}`).alignment = { horizontal: 'center' };
          currentRow++;

          sheet.mergeCells(`A${currentRow}:${lastColumnName}${currentRow}`);
          sheet.getCell(`A${currentRow}`).value = customerName;
          sheet.getCell(`A${currentRow}`).font = { bold: true, size: 12 };
          sheet.getCell(`A${currentRow}`).alignment = { horizontal: 'center' };
          currentRow++;

          sheet.mergeCells(`A${currentRow}:${lastColumnName}${currentRow}`);
          sheet.getCell(`A${currentRow}`).value = `Period: ${moment(fromDate).format('DD/MM/YYYY')} to ${moment(toDate).format('DD/MM/YYYY')}`;
          sheet.getCell(`A${currentRow}`).alignment = { horizontal: 'center' };
          currentRow += 2;

          const headerRow = sheet.getRow(currentRow);
          headerRow.values = columns.map(col => col.header);
          headerRow.font = { bold: true };
          headerRow.eachCell((cell) => {
            cell.border = {
              top: { style: 'thin' },
              left: { style: 'thin' },
              bottom: { style: 'thin' },
              right: { style: 'thin' }
            };
            cell.fill = {
              type: 'pattern',
              pattern: 'solid',
              fgColor: { argb: 'FFD3D3D3' }
            };
          });
          currentRow++;

          const openingRow = sheet.getRow(currentRow);
          columns.forEach((col, index) => {
            if (col.key === 'Particulars') {
              openingRow.getCell(index + 1).value = 'Opening Balance';
            }
            if (col.key === 'Balance (Rs.)') {
              openingRow.getCell(index + 1).value = openingBal;
              openingRow.getCell(index + 1).numFmt = '#,##,##0.00';
            }
          });
          openingRow.font = { bold: true };
          currentRow++;

          creditstmt.forEach((entry) => {
            const dataRow = sheet.getRow(currentRow);
            columns.forEach((col, index) => {
              dataRow.getCell(index + 1).value = entry[col.key] ?? '';
            });

            columns.forEach((col, index) => {
              if (['Price (Rs.)', 'Price Discount (Rs.)', 'Quantity', 'Debit (Rs.)', 'Credit (Rs.)', 'Balance (Rs.)'].includes(col.key)) {
                dataRow.getCell(index + 1).numFmt = '#,##,##0.00';
              }
            });

            dataRow.eachCell((cell) => {
              cell.border = {
                top: { style: 'thin' },
                left: { style: 'thin' },
                bottom: { style: 'thin' },
                right: { style: 'thin' }
              };
            });
            currentRow++;
          });

          const closingRow = sheet.getRow(currentRow);
          columns.forEach((col, index) => {
            if (col.key === 'Particulars') {
              closingRow.getCell(index + 1).value = 'Closing Balance';
            }
            if (col.key === 'Balance (Rs.)') {
              closingRow.getCell(index + 1).value = closingBal;
              closingRow.getCell(index + 1).numFmt = '#,##,##0.00';
            }
          });
          closingRow.font = { bold: true };

          columns.forEach((col, index) => {
            sheet.getColumn(index + 1).width = col.width;
          });

          const buffer = await workbook.xlsx.writeBuffer();
          const safeCustomerName = sanitizeFilenamePart(customerName, 'Customer');
          const reportPrefix = reportType === 'Creditledger' ? 'CreditLedger' : 'CreditDetail';
          const filename = `${reportPrefix}_${safeCustomerName}_${locationCode}_${moment(fromDate).format('DDMMYYYY')}_${moment(toDate).format('DDMMYYYY')}.xlsx`;

          res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
          res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
          res.send(buffer);
        } catch (error) {
          console.error('Error generating Credit Detail Excel export:', error);
          res.status(500).send('An error occurred while generating the Excel file.');
        }
    },
    exportCreditSummaryExcel: async(req, res) => {
        try {
          const ExcelJS = require('exceljs');

          let locationCode = req.user.location_code;
          let toDate = dateFormat(new Date(), "yyyy-mm-dd");

          if(req.body.toClosingDate) {
            toDate = req.body.toClosingDate;
          }

          const enableCreditExcelDownload = await locationConfig.getLocationConfigValue(
            locationCode,
            'ENABLE_CREDIT_REPORT_EXCEL_DOWNLOAD',
            'N'
          );

          if (enableCreditExcelDownload !== 'Y') {
            return res.status(403).send('Excel download is disabled for this location.');
          }

          const defaultCreditDays = await locationConfig.getLocationConfigValue(
            locationCode,
            'DEFAULT_CREDIT_DAYS',
            '30'
          );

          const data = await ReportDao.getDayBalance(locationCode, toDate);

          const rows = [];
          let serialNumber = 1;

          data.forEach((creditSummaryData) => {
            if (creditSummaryData.ClosingData < -10 || creditSummaryData.ClosingData > 10) {
              const daysOverdue = creditSummaryData.days_since_payment !== null ?
                  creditSummaryData.days_since_payment - parseInt(defaultCreditDays) : 0;
              const isOverdue = daysOverdue > 0;

              rows.push({
                'S.no': serialNumber++,
                'Credit Customer': creditSummaryData.company_name,
                'Balance': Number(creditSummaryData.ClosingData || 0),
                'Last Receipt Date': creditSummaryData.last_payment_date ?
                    moment(creditSummaryData.last_payment_date).format('DD/MM/YYYY') : '-',
                'Last Receipt Amount': creditSummaryData.last_payment_amount ?
                    parseFloat(creditSummaryData.last_payment_amount) : '',
                'Days Since Receipt': creditSummaryData.days_since_payment !== null ?
                    creditSummaryData.days_since_payment : '',
                _isOverdue: isOverdue
              });
            }
          });

          const workbook = new ExcelJS.Workbook();
          const sheet = workbook.addWorksheet('Credit Summary');
          const columns = [
            { header: 'S.no', key: 'S.no', width: 8 },
            { header: 'Credit Customer', key: 'Credit Customer', width: 30 },
            { header: 'Balance', key: 'Balance', width: 16 },
            { header: 'Last Receipt Date', key: 'Last Receipt Date', width: 18 },
            { header: 'Last Receipt Amount', key: 'Last Receipt Amount', width: 18 },
            { header: 'Days Since Receipt', key: 'Days Since Receipt', width: 18 }
          ];
          const lastColumnName = String.fromCharCode(64 + columns.length);
          let currentRow = 1;

          sheet.mergeCells(`A${currentRow}:${lastColumnName}${currentRow}`);
          sheet.getCell(`A${currentRow}`).value = 'CREDIT SUMMARY REPORT';
          sheet.getCell(`A${currentRow}`).font = { bold: true, size: 14 };
          sheet.getCell(`A${currentRow}`).alignment = { horizontal: 'center' };
          currentRow++;

          sheet.mergeCells(`A${currentRow}:${lastColumnName}${currentRow}`);
          sheet.getCell(`A${currentRow}`).value = `As on: ${moment(toDate).format('DD/MM/YYYY')}`;
          sheet.getCell(`A${currentRow}`).alignment = { horizontal: 'center' };
          currentRow += 2;

          const headerRow = sheet.getRow(currentRow);
          headerRow.values = columns.map(col => col.header);
          headerRow.font = { bold: true };
          headerRow.eachCell((cell) => {
            cell.border = {
              top: { style: 'thin' },
              left: { style: 'thin' },
              bottom: { style: 'thin' },
              right: { style: 'thin' }
            };
            cell.fill = {
              type: 'pattern',
              pattern: 'solid',
              fgColor: { argb: 'FFD3D3D3' }
            };
          });
          currentRow++;

          rows.forEach((entry) => {
            const dataRow = sheet.getRow(currentRow);
            columns.forEach((col, index) => {
              dataRow.getCell(index + 1).value = entry[col.key] ?? '';
            });

            columns.forEach((col, index) => {
              if (['Balance', 'Last Receipt Amount', 'Days Since Receipt'].includes(col.key)) {
                dataRow.getCell(index + 1).numFmt = '#,##,##0.00';
              }
            });

            dataRow.eachCell((cell) => {
              cell.border = {
                top: { style: 'thin' },
                left: { style: 'thin' },
                bottom: { style: 'thin' },
                right: { style: 'thin' }
              };
              if (entry._isOverdue) {
                cell.fill = {
                  type: 'pattern',
                  pattern: 'solid',
                  fgColor: { argb: 'FFFFCCCC' }
                };
              }
            });
            currentRow++;
          });

          columns.forEach((col, index) => {
            sheet.getColumn(index + 1).width = col.width;
          });

          const buffer = await workbook.xlsx.writeBuffer();
          const filename = `CreditSummary_${locationCode}_${moment(toDate).format('DDMMYYYY')}.xlsx`;

          res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
          res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
          res.send(buffer);
        } catch (error) {
          console.error('Error generating Credit Summary Excel export:', error);
          res.status(500).send('An error occurred while generating the Excel file.');
        }
    },
    getApiCreditReport: async(req, res) => {
                console.log(req);

                

                 let locationCode = req.body.location_code;
                 let fromDate = dateFormat(new Date(), "yyyy-mm-dd");
                 let toDate = dateFormat(new Date(), "yyyy-mm-dd");
                // let cname = req.body.company_name;
                 let cid;
                 let route;
                 let totalDebits = 0;
                 let totalCredits = 0;
         
             
         
                 if(req.body.Role === 'Customer'){
                   cid = req.body.creditlist_id;
                   route = 'reports-customer-facing';
                 }
                 else{
                   cid = req.body.company_id;
                   route = 'reports';
                 }
                 let caller = req.body.caller;
                 let reportType = req.body.reportType;
                 
         
                 if (reportType == 'Creditledger'){
                   route = 'reports-credit-ledger';
                 }
         
                 
                 if(req.body.fromClosingDate) {
                   fromDate =req.body.fromClosingDate;
                 }
                 if(req.body.toClosingDate) {
                   toDate = req.body.toClosingDate;
                 }
                 let Creditstmtlist=[];
                 let credits = [];
                 let OpeningBal;
                 let closingBal;
                 let renderData = {};
         
                 CreditDao.findAll(locationCode)
                 .then(data => {
                     // If the user is a Customer, filter credits based on their `creditlist_id`
                     data.forEach((credit) => {
                         if (req.user.Role === 'Customer') {
                             // Only include credit data that matches the logged-in user's creditlist_id
                             if (credit.creditlist_id === cid) {  // Exclude Digital (card_flag === 'Y')
                                 credits.push({
                                     id: credit.creditlist_id,
                                     name: credit.Company_Name
                                 });
                             }
                         } else {
                             // For non-Customer roles, you can apply other filters or show data differently
                             if (!(credit.card_flag === 'Y')) {  // Exclude Digital (card_flag === 'Y')
                                 credits.push({
                                     id: credit.creditlist_id,
                                     name: credit.Company_Name
                                 });
                             }
                         }
                     })
                   });
                         
                       const data = await  ReportDao.getBalance(cid, fromDate,toDate);
                       OpeningBal = data[0].OpeningData;
                       closingBal = data[0].ClosingData;
         
         
                       const data1 = await ReportDao.getCreditStmt(locationCode, fromDate,toDate,cid);
         
                       if (reportType == 'Creditledger') {
                         let runningBalance = Number(OpeningBal);                          
                       
                         data1.forEach((creditstmtData) => {
                           let transactionAmount = Number(creditstmtData.amount); 
                       
                             // Use transaction_type field for clean, explicit logic
                              switch(creditstmtData.transaction_type) {
                                  case 'SALE':
                                  case 'ADJUSTMENT_DEBIT':
                                      // Debit transactions - increase balance (like sales)
                                      runningBalance += transactionAmount;
                                      totalDebits += transactionAmount;
                                      break;
                                      
                                  case 'RECEIPT':
                                  case 'ADJUSTMENT_CREDIT':
                                      // Credit transactions - decrease balance (like payments)
                                      runningBalance -= transactionAmount;
                                      totalCredits += transactionAmount;
                                      break;
                                      
                                  default:
                                      // Handle unexpected transaction types (fallback)
                                      console.warn('Unknown transaction type:', creditstmtData.transaction_type);
                                      // You could add logic here or treat as one type
                                      break;
                              }
                           
                       
                           Creditstmtlist.push({
                             Date: dateFormat(creditstmtData.tran_date, "dd-mm-yyyy"),
                             Particulars: creditstmtData.bill_no,
                             companyName: creditstmtData.company_name,
                             Debit: (creditstmtData.transaction_type === 'SALE' || creditstmtData.transaction_type === 'ADJUSTMENT_DEBIT') ? transactionAmount : null,
                             Credit: (creditstmtData.transaction_type === 'RECEIPT' || creditstmtData.transaction_type === 'ADJUSTMENT_CREDIT') ? transactionAmount : null,  
                             Narration: creditstmtData.notes,
                             Balance: runningBalance, // Updated balance calculation
                           });
                         });
                       }
                       else {  
                         let runningBalance = Number(OpeningBal); // Ensure it's a number
                          
                       
                         data1.forEach((creditstmtData) => {
                           let transactionAmount = Number(creditstmtData.amount); // Convert amount to number
                       
                              // Use transaction_type field for clean, explicit logic
                            switch(creditstmtData.transaction_type) {
                                case 'SALE':
                                case 'ADJUSTMENT_DEBIT':
                                    // Debit transactions - increase balance (like sales)
                                    runningBalance += transactionAmount;
                                    totalDebits += transactionAmount;
                                    break;
                                    
                                case 'RECEIPT':
                                case 'ADJUSTMENT_CREDIT':
                                    // Credit transactions - decrease balance (like payments)
                                    runningBalance -= transactionAmount;
                                    totalCredits += transactionAmount;
                                    break;
                                    
                                default:
                                    // Handle unexpected transaction types (fallback)
                                    console.warn('Unknown transaction type:', creditstmtData.transaction_type);
                                    // You could add logic here or treat as one type
                                    break;
                            }
                       
                           Creditstmtlist.push({
                             Date: dateFormat(creditstmtData.tran_date, "dd-mm-yyyy"),                                
                             Particulars: creditstmtData.bill_no,
                             companyName: creditstmtData.company_name,
                             Product: creditstmtData.product_name,
                             Price: creditstmtData.price,
                             "Price Discount": creditstmtData.price_discount,
                             Qty: creditstmtData.qty,
                             Debit: (creditstmtData.transaction_type === 'SALE' || creditstmtData.transaction_type === 'ADJUSTMENT_DEBIT') ? transactionAmount : null,
                             Credit: (creditstmtData.transaction_type === 'RECEIPT' || creditstmtData.transaction_type === 'ADJUSTMENT_CREDIT') ? transactionAmount : null,
                             Narration: creditstmtData.notes,
                             Balance: runningBalance // Updated balance
                           });
                         });
                       }
                       
                                 const formattedFromDate = moment(fromDate).format('DD/MM/YYYY');
                                 const formattedToDate = moment(toDate).format('DD/MM/YYYY'); 
                                 
                                   // Prepare the render data
                               renderData ={
                                 title: 'Reports', 
                                 user: req.user, 
                                 fromClosingDate: fromDate,
                                 toClosingDate: toDate, 
                                 formattedFromDate: formattedFromDate,
                                 formattedToDate: formattedToDate,
                                 credits: credits, 
                                 company_id: cid,
                                 creditstmt: Creditstmtlist,
                                 openingbalance: OpeningBal,
                                 closingbalance: closingBal,
                                 cidparam: cid, 
                                 totalDebits: totalDebits,
                                 totalCredits: totalCredits 
                               }
         
                             if(caller=='notpdf') {
                              res.status(200).json({renderData})                            
                             }else
                             {                
                         
                                 res.status(200).json({renderData})                                 
                              
                         }
             
             
             
                       },          

getCreditSummaryReport: async(req, res) => {
   
   let locationCode = req.user.location_code;  
   let caller = req.body.caller;     
   
   let toDate = dateFormat(new Date(), "yyyy-mm-dd");   
   const closingDate = new Date(req.body.toClosingDate);
  
   if(req.body.toClosingDate) {
     toDate = closingDate.toISOString().slice(0, 10);
   }

   // Get credit terms from config
   const defaultCreditDays = await locationConfig.getLocationConfigValue(
       locationCode, 
       'DEFAULT_CREDIT_DAYS', 
       '30'  // default to 30 days if not configured
   );

   const Creditsummarylist = [];
   let serialNumber = 1;

   const data = await ReportDao.getDayBalance(locationCode, toDate);

   data.forEach((creditSummaryData) => {
     if (creditSummaryData.ClosingData < -10 || creditSummaryData.ClosingData > 10) {
       
       // Determine if overdue
       const daysOverdue = creditSummaryData.days_since_payment !== null ? 
           creditSummaryData.days_since_payment - parseInt(defaultCreditDays) : 0;
       
       const isOverdue = daysOverdue > 0;
       
       Creditsummarylist.push({
         'S.no': serialNumber++,
         'Credit Customer': creditSummaryData.company_name,
         'Balance': creditSummaryData.ClosingData,
         'Last Receipt Date': creditSummaryData.last_payment_date ? 
             moment(creditSummaryData.last_payment_date).format('DD/MM/YYYY') : '-',
         'Last Receipt Amount': creditSummaryData.last_payment_amount ? 
             parseFloat(creditSummaryData.last_payment_amount) : '-',
         'Days Since Receipt': creditSummaryData.days_since_payment !== null ? 
             creditSummaryData.days_since_payment : '-',
         '_isOverdue': isOverdue,  // Flag for frontend
         '_daysOverdue': daysOverdue > 0 ? daysOverdue : 0
       });
     }
   });

   const formattedtoDate = moment(toDate).format('DD/MM/YYYY');

   const enableCreditExcelDownload = (await locationConfig.getLocationConfigValue(
       locationCode,
       'ENABLE_CREDIT_REPORT_EXCEL_DOWNLOAD',
       'N'
   )) === 'Y';

   if(caller=='notpdf') {
       res.render('reports-creditsummary', {
           title: 'Credit Summary Reports',
           user: req.user,
           mobileReady: true,  // phone layout on screen only; the PDF branch below omits it
           toClosingDate: toDate,
           formattedtoDate: formattedtoDate,
           creditsummary: Creditsummarylist,
           creditTermsDays: defaultCreditDays,  // Pass to template
           enableCreditExcelDownload: enableCreditExcelDownload
       });
   } else {
       return new Promise((resolve, reject) => {
         res.render('reports-creditsummary', {
             title: 'Credit Summary Reports',
             user: req.user,
             toClosingDate: toDate,
             formattedtoDate: formattedtoDate,
             creditsummary: Creditsummarylist,
             creditTermsDays: defaultCreditDays,
             enableCreditExcelDownload: enableCreditExcelDownload
         }, (err, html) => {
           if (err) {
             console.error('getCreditSummaryReport: Error in res.render:', err);
             reject(err);
           } else {
             console.log('getCreditSummaryReport: Successfully rendered HTML');
             resolve(html);
           }
         });
       }); 
   }
},

getSalesSummaryReport: async(req, res) => {
    let locationCode = req.user.location_code;
    // Default matches the "This Month" option the dropdown opens on: 1st of month to today
    const today = new Date();
    let fromDate = dateFormat(new Date(today.getFullYear(), today.getMonth(), 1), "yyyy-mm-dd");
    let toDate = dateFormat(today, "yyyy-mm-dd");
    // Period dropdown value, so the page re-opens on what the user picked
    let selectedRange = req.body.selectedRange || (req.body.fromClosingDate ? 'custom' : 'this_month');

    let caller = req.body.caller;
    let viewType = req.body.viewType || 'daily'; // 'daily' or 'monthly'
    
    if(req.body.fromClosingDate) {
        fromDate = req.body.fromClosingDate;
    }
    if(req.body.toClosingDate) {
        toDate = req.body.toClosingDate;
    }
    
    let renderData = {};

    const Saleslist = await buildSalesSummaryRows(locationCode, fromDate, toDate, viewType);
    appendSalesTotalRow(Saleslist, viewType);

    const formattedFromDate = moment(fromDate).format('DD/MM/YYYY');
    const formattedToDate = moment(toDate).format('DD/MM/YYYY'); 
    
    // Prepare the render data
    renderData = {
        title: 'Sales Summary Reports', 
        user: req.user, 
        fromClosingDate: fromDate,
        toClosingDate: toDate, 
        formattedFromDate: formattedFromDate,
        formattedToDate: formattedToDate,
        Saleslist: Saleslist,
        selectedRange: selectedRange,
        viewType: viewType // Pass viewType to pug
    }

    if(caller == 'notpdf') {
        res.render('report-sales-summary', { ...renderData, mobileReady: true });
    } else {                
        return new Promise((resolve, reject) => {
            res.render('report-sales-summary', renderData,
                (err, html) => {
                    if (err) {
                        console.error('getSalesSummaryReport: Error in res.render:', err);
                        reject(err);
                    } else {
                        console.log('getSalesSummaryReport: Successfully rendered HTML');
                        resolve(html);
                    }
                });
        });
    }
},

exportSalesSummaryExcel: async(req, res) => {
    try {
        const ExcelJS = require('exceljs');

        const locationCode = req.user.location_code;
        const fromDate = req.body.fromClosingDate || dateFormat(new Date(), "yyyy-mm-dd");
        const toDate = req.body.toClosingDate || dateFormat(new Date(), "yyyy-mm-dd");
        const viewType = req.body.viewType === 'monthly' ? 'monthly' : 'daily';

        let rows = await buildSalesSummaryRows(locationCode, fromDate, toDate, viewType);

        // Apply the same Day / Weekend Only filters the screen applies (daily view only)
        if (viewType === 'daily') {
            if (req.body.weekendOnly === 'Y') {
                rows = rows.filter(r => r.Day === 'Sat' || r.Day === 'Sun');
            } else if (req.body.dayFilter) {
                rows = rows.filter(r => r.Day === req.body.dayFilter);
            }
        }
        appendSalesTotalRow(rows, viewType);

        const labelKeys = viewType === 'monthly' ? ['Month'] : ['Date', 'Day'];
        const columnKeys = rows.length > 0 ? Object.keys(rows[0]) : labelKeys;

        const workbook = new ExcelJS.Workbook();
        const sheet = workbook.addWorksheet('Sales Summary');
        const lastColumnName = sheet.getColumn(columnKeys.length).letter;
        let currentRow = 1;

        sheet.mergeCells(`A${currentRow}:${lastColumnName}${currentRow}`);
        sheet.getCell(`A${currentRow}`).value = viewType === 'monthly'
            ? 'FUEL SALES SUMMARY - MONTH-WISE (Ltrs.)'
            : 'FUEL SALES SUMMARY - DAY-WISE (Ltrs.)';
        sheet.getCell(`A${currentRow}`).font = { bold: true, size: 14 };
        sheet.getCell(`A${currentRow}`).alignment = { horizontal: 'center' };
        currentRow++;

        sheet.mergeCells(`A${currentRow}:${lastColumnName}${currentRow}`);
        sheet.getCell(`A${currentRow}`).value =
            `${moment(fromDate).format('DD-MMM-YYYY')} to ${moment(toDate).format('DD-MMM-YYYY')}`;
        sheet.getCell(`A${currentRow}`).alignment = { horizontal: 'center' };
        currentRow += 2;

        const thinBorder = {
            top: { style: 'thin' },
            left: { style: 'thin' },
            bottom: { style: 'thin' },
            right: { style: 'thin' }
        };

        const headerRow = sheet.getRow(currentRow);
        headerRow.values = columnKeys;
        headerRow.font = { bold: true };
        headerRow.eachCell((cell) => {
            cell.border = thinBorder;
            cell.alignment = { horizontal: 'center' };
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD3D3D3' } };
        });
        currentRow++;

        rows.forEach((entry) => {
            const isTotal = entry.Date === 'Total' || entry.Month === 'Total';
            const isWeekend = viewType === 'daily' && (entry.Day === 'Sat' || entry.Day === 'Sun');
            const dataRow = sheet.getRow(currentRow);

            columnKeys.forEach((key, index) => {
                const cell = dataRow.getCell(index + 1);
                if (labelKeys.includes(key)) {
                    cell.value = entry[key] ?? '';
                    if (key === 'Day') cell.alignment = { horizontal: 'center' };
                } else {
                    cell.value = Number(entry[key] || 0);
                    cell.numFmt = '#,##,##0.00';
                }
                cell.border = thinBorder;
                if (isTotal) {
                    cell.font = { bold: true, color: { argb: 'FFC00000' } };
                } else if (isWeekend) {
                    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF2CC' } };
                }
            });
            currentRow++;
        });

        columnKeys.forEach((key, index) => {
            sheet.getColumn(index + 1).width = key === 'Day' ? 8 : (labelKeys.includes(key) ? 14 : 16);
        });

        const buffer = await workbook.xlsx.writeBuffer();
        const filename = `SalesSummary_${viewType === 'monthly' ? 'Monthly' : 'Daily'}_${locationCode}_${moment(fromDate).format('DDMMYYYY')}_${moment(toDate).format('DDMMYYYY')}.xlsx`;

        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.send(buffer);
    } catch (error) {
        console.error('Error generating Sales Summary Excel export:', error);
        res.status(500).send('An error occurred while generating the Excel file.');
    }
},



getApiCreditReport1: async (req, res) => {
  try {
    // Extract data directly from verified JWT
    const locationCode = req.user.location_code;
    const role = req.user.role;
    const cid = req.user.creditlist_id; // For Customer
    const username = req.user.username;

    // Default filters
    const fromDate = req.body.fromClosingDate || dateFormat(new Date(), "yyyy-mm-dd");
    const toDate = req.body.toClosingDate || dateFormat(new Date(), "yyyy-mm-dd");

    let totalDebits = 0;
    let totalCredits = 0;
    let Creditstmtlist = [];
    let OpeningBal = 0;
    let closingBal = 0;

    // Fetch credit list
    const creditData = await CreditDao.findAll(locationCode);
    const credits = creditData
      .filter((c) => !(c.card_flag === "Y"))
      .map((c) => ({ id: c.creditlist_id, name: c.Company_Name }));

    // Determine company ID
    const companyId = role === "Customer" ? cid : req.body.company_id;

    // Fetch balances
    const balanceData = await ReportDao.getBalance(companyId, fromDate, toDate);
    OpeningBal = balanceData?.[0]?.OpeningData || 0;
    closingBal = balanceData?.[0]?.ClosingData || 0;

    // Fetch statement data
    const transactions = await ReportDao.getCreditStmt(locationCode, fromDate, toDate, companyId);
    let runningBalance = Number(OpeningBal);

    transactions.forEach((t) => {
      const amount = Number(t.amount || 0);

      switch (t.transaction_type) {
        case "SALE":
        case "ADJUSTMENT_DEBIT":
          runningBalance += amount;
          totalDebits += amount;
          break;
        case "RECEIPT":
        case "ADJUSTMENT_CREDIT":
          runningBalance -= amount;
          totalCredits += amount;
          break;
      }

      Creditstmtlist.push({
        Date: dateFormat(t.tran_date, "dd-mm-yyyy"),
        Particulars: t.bill_no,
        companyName: t.company_name,
        Product: t.product_name,
        Price: t.price,
        "Price Discount": t.price_discount,
        Qty: t.qty,
        Debit: ["SALE", "ADJUSTMENT_DEBIT"].includes(t.transaction_type) ? amount : null,
        Credit: ["RECEIPT", "ADJUSTMENT_CREDIT"].includes(t.transaction_type) ? amount : null,
        Narration: t.notes,
        Balance: runningBalance,
      });
    });

    const formattedFromDate = moment(fromDate).format("DD/MM/YYYY");
    const formattedToDate = moment(toDate).format("DD/MM/YYYY");

    // Final JSON payload
    const result = {
      username,
      role,
      locationCode,
      company_id: companyId,
      fromDate: formattedFromDate,
      toDate: formattedToDate,
      openingBalance: OpeningBal,
      closingBalance: closingBal,
      totalDebits,
      totalCredits,
      transactions: Creditstmtlist,
      credits,
    };

    res.status(200).json(result);
  } catch (err) {
    console.error("getApiCreditReport error:", err);
    res.status(500).json({ error: "Internal Server Error" });
  }
},

getSupplierReport: async(req, res) => {
    let locationCode = req.user.location_code;
    let fromDate = dateFormat(new Date(), "yyyy-mm-dd");
    let toDate = dateFormat(new Date(), "yyyy-mm-dd");
    let supplierId;
    let route = 'reports-vendor-statement';
    
    supplierId = req.body.supplier_id;
    let caller = req.body.caller;
    let reportType = req.body.reportType;
    
    if(req.body.fromClosingDate) {
        fromDate = req.body.fromClosingDate;
    }
    if(req.body.toClosingDate) {
        toDate = req.body.toClosingDate;
    }
    
    let SupplierStmtlist = [];
    let suppliers = [];
    let OpeningBal;
    let closingBal;
    let totalDebits = 0;
    let totalCredits = 0;
    let renderData = {};

    const SupplierDao = require("../dao/supplier-dao");
    
    SupplierDao.findSuppliers(locationCode)
        .then(data => {
            data.forEach((supplier) => {
                suppliers.push({
                    id: supplier.supplier_id,
                    name: supplier.supplier_name
                });
            });
        });
    
    // NEW: Check if opening balance date exists and validate
    const openingBalCheck = await ReportDao.getSupplierOpeningBalanceDate(supplierId);
    
    if (openingBalCheck && openingBalCheck.length > 0) {
        const earliestOpeningDate = openingBalCheck[0].earliest_opening_date;
        
        if (earliestOpeningDate && fromDate < earliestOpeningDate) {
            // Return error message
            renderData = {
                title: 'Vendor Statement',
                user: req.user,
                suppliers: suppliers,
                error: true,
                errorMessage: `Statement can only be generated from ${dateFormat(earliestOpeningDate, "dd-mm-yyyy")} onwards. Please select a date range starting from this date or later.`,
                earliestDate: dateFormat(earliestOpeningDate, "yyyy-mm-dd"),
                selectedSupplierId: supplierId
            };
            
            return res.render(route, renderData);
        }
    }
    
    const balanceData = await ReportDao.getSupplierBalance(supplierId, fromDate, toDate);
    OpeningBal = balanceData[0].OpeningData;
    closingBal = balanceData[0].ClosingData;

    const data1 = await ReportDao.getSupplierStmt(locationCode, fromDate, toDate, supplierId);

    let runningBalance = Number(OpeningBal);
    
    data1.forEach((supplierStmtData) => {
        let transactionAmount = Number(supplierStmtData.amount);
        
        switch(supplierStmtData.transaction_type) {
            case 'INVOICE':
            case 'ADJUSTMENT_DEBIT':
            case 'REFUND':
                runningBalance += transactionAmount;
                totalDebits += transactionAmount;
                break;
                
            case 'PAYMENT':
            case 'ADJUSTMENT_CREDIT':
                runningBalance -= transactionAmount;
                totalCredits += transactionAmount;
                break;
                
            default:
                console.warn('Unknown transaction type:', supplierStmtData.transaction_type);
                break;
        }
        
        SupplierStmtlist.push({
            Date: dateFormat(supplierStmtData.tran_date, "dd-mm-yyyy"),
            Particulars: supplierStmtData.bill_no,
            companyName: supplierStmtData.company_name,
            Debit: (supplierStmtData.transaction_type === 'INVOICE' || 
                    supplierStmtData.transaction_type === 'ADJUSTMENT_DEBIT' || 
                    supplierStmtData.transaction_type === 'REFUND') ? transactionAmount : null,
            Credit: (supplierStmtData.transaction_type === 'PAYMENT' || 
                     supplierStmtData.transaction_type === 'ADJUSTMENT_CREDIT') ? transactionAmount : null,
            Narration: supplierStmtData.notes,
            Balance: runningBalance
        });
    });

    const formattedFromDate = moment(fromDate).format('DD/MM/YYYY');
    const formattedToDate = moment(toDate).format('DD/MM/YYYY');

    renderData = {
        title: 'Vendor Statement',
        user: req.user,
        fromClosingDate: fromDate,
        toClosingDate: toDate,
        formattedFromDate: formattedFromDate,
        formattedToDate: formattedToDate,
        OpeningBal: OpeningBal,
        ClosingBal: closingBal,
        totalDebits: totalDebits,
        totalCredits: totalCredits,
        SupplierStmtlist: SupplierStmtlist,
        suppliers: suppliers,
        selectedSupplierId: supplierId
    };

    if(caller == 'notpdf') {
        res.render(route, renderData);
    } else {
        return new Promise((resolve, reject) => {
            res.render(route, renderData,
                (err, html) => {
                    if (err) {
                        console.error('getSupplierReport: Error in res.render:', err);
                        reject(err);
                    } else {
                        console.log('getSupplierReport: Successfully rendered HTML');
                        resolve(html);
                    }
                });
        }); 
    }
}

}
        
