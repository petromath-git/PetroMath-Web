
function debugLog(...args) { if (window.DEBUG_LOGGING) console.log(...args); }

// Receipts - scripts - start



// master table receipt row edit
function editReceipt(id) {
    document.getElementById("creditreceiptno_" + id).readOnly = false;
    document.getElementById("cr_receiptType_" + id).disabled = false;
    document.getElementById("cr_type-" + id).disabled = false;
    document.getElementById("cr_crcompanyname_" + id).disabled = false;
    document.getElementById("cramount_" + id).readOnly = false;
    document.getElementById("crnotes_" + id).readOnly = false;
    document.getElementById('creditReceipts-add-new').disabled = true;
    document.getElementById("receipt-edit-" + id).className = hideClassName;
    document.getElementById("receipt-save-" + id).className = "btn btn-info " + showClassName;
}

function postReceiptEdit(id) {
    document.getElementById("creditreceiptno_" + id).readOnly = true;
    document.getElementById("cr_receiptType_" + id).disabled = true;
    document.getElementById("cr_type-" + id).disabled = true;
    document.getElementById("cr_crcompanyname_" + id).disabled = true;
    document.getElementById("cramount_" + id).readOnly = true;
    document.getElementById("crnotes_" + id).readOnly = true;
    document.getElementById('creditReceipts-add-new').disabled = false;
    document.getElementById("receipt-edit-" + id).className = "btn btn-info";
    document.getElementById("receipt-save-" + id).className = "btn-info" + hideClassName;
}

// Receipts - scripts - end

// Users - scripts - start

function showMasterEntryRow(obj, prefix) {
    obj.disabled = true;
    document.getElementById(prefix + '-save').disabled = false;
    showAddedRow(prefix);
}

let rowCounter = 0;

        function showMultipleMasterRow(btn, prefix) {
            const template = document.getElementById('banktransaction-template-row');
            const clone = template.cloneNode(true);
            clone.classList.remove('d-none');

            const newRowId = `${prefix}-table-row-${rowCounter}`;
            clone.id = newRowId;

            // Update all input/select/textarea IDs and names inside the row
            clone.querySelectorAll('[id]').forEach(el => {
                el.id = el.id.replace('template', rowCounter);
            });

            clone.querySelectorAll('[name]').forEach(el => {
                el.name = el.name.replace('template', rowCounter);
            });

            clone.querySelectorAll('input, select, textarea').forEach(el => {
                el.disabled = false;
            });

            clone.querySelectorAll('[onchange]').forEach(el => {
                const oldAttr = el.getAttribute('onchange');
                if (oldAttr && oldAttr.includes('updateLedgerFields(')) {
                    el.setAttribute('onchange', `updateLedgerFields(${rowCounter})`);
                }
            });

            clone.querySelectorAll('[onclick]').forEach(el => {
                const oldAttr = el.getAttribute('onclick');
                if (oldAttr && oldAttr.includes('removeBankTxnRow')) {
                    el.setAttribute('onclick', `removeBankTxnRow('banktransaction-table-row-${rowCounter}')`);
                }
            });

            clone.querySelectorAll('[oninput]').forEach(el => {
                const oldAttr = el.getAttribute('oninput');
            
                if (oldAttr && oldAttr.includes('disableCreditInput(')) {
                    el.setAttribute('oninput', `disableCreditInput(${rowCounter})`);
                }
            
                if (oldAttr && oldAttr.includes('disableDebitInput(')) {
                    el.setAttribute('oninput', `disableDebitInput(${rowCounter})`);
                }
            });

            document.getElementById('banktransaction-rows').appendChild(clone);
            document.getElementById(`${prefix}-save`).disabled = false;
            rowCounter++;
        }

function removeBankTxnRow(rowId) {
    const row = document.getElementById(rowId);
    if (row) {
        row.remove();
    }
}

function hideMasterEntryRow(prefix, rowId) {
    document.getElementById(prefix + '-add-new').disabled = false;
    document.getElementById(prefix + '-save').disabled = true;
    reloadPage(rowId);
    hideRow(rowId);

    // Add only this line for product master
    if (rowId.includes('product-master')) {
        hideRow(rowId.replace('product-master-table-row', 'details') + '-row');
    }
}

// Suppliers - scripts - start

function showSupplierMasterEntryRow(button) {
    const rowId = 'suppliers-table-row-0';
    const row = document.getElementById(rowId);
    const saveButton = document.getElementById('suppliers-save');
    if (row && saveButton) {
        row.classList.remove('d-md-none');
        button.disabled = true;
        saveButton.disabled = false;
    }
}

function hideMasterEntryRow(prefix, rowId) {
    const row = document.getElementById(rowId);
    const addButton = document.getElementById(prefix + '-add-new');
    const saveButton = document.getElementById(prefix + '-save');
    if (row && addButton && saveButton) {
        row.classList.add('d-md-none');
        addButton.disabled = false;
        saveButton.disabled = true;
        // Clear input fields
        const inputs = row.getElementsByTagName('input');
        for (let input of inputs) {
            input.value = '';
        }
        const selects = row.getElementsByTagName('select');
        for (let select of selects) {
            select.value = '';
        }
    }
}

function disableSupplier(index, supplierId) {
    if (confirm('Are you sure you want to disable this supplier?')) {
        fetch('/suppliers/disable/' + supplierId, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            }
        })
        .then(response => response.json())
        .then(data => {
            if (data.success) {
                const row = document.getElementById('supplier-' + index);
                if (row) {
                    row.remove();
                }
                alert('Supplier disabled successfully');
            } else {
                alert('Error disabling supplier');
            }
        })
        .catch(error => {
            console.error('Error:', error);
            alert('Error disabling supplier');
        });
    }
}

function enableSupplier(index, supplierId) {
    if (confirm('Are you sure you want to enable this supplier?')) {
        fetch('/suppliers/enable/' + supplierId, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            }
        })
        .then(response => response.json())
        .then(data => {
            if (data.success) {
                const row = document.getElementById('supplier-' + index);
                if (row) {
                    row.remove();
                }
                alert('Supplier enabled successfully');
            } else {
                alert('Error enabling supplier');
            }
        })
        .catch(error => {
            console.error('Error:', error);
            alert('Error enabling supplier');
        });
    }
}

// Suppliers - scripts - End

// New function specific to product master
function showProductMasterRow(obj, prefix) {
    // Call the original function to maintain existing behavior
    showMasterEntryRow(obj, prefix);
    
    // Additional handling for expandable details
    let rowId = prefix + '-table-row-0';
    let detailsRowId = 'details-0-row';
    
    // Show the details row
    document.getElementById(detailsRowId).style.display = '';
    
    // Expand the details section
    document.getElementById('details-0').classList.add('show');
    
    // Update chevron icon
    let chevronButton = document.querySelector(`#${rowId} .oi-chevron-right`);
    if (chevronButton) {
        chevronButton.classList.remove('oi-chevron-right');
        chevronButton.classList.add('oi-chevron-bottom');
    }
}


// Users - scripts - end

// Cash flow - scripts - start
let cashflowReloadAfterSave = false;
let cashflowSaveRunning = false;

function saveCashFlowTxnsAndDenoms() {
    // tkt #554: one SAVE at a time. The rows stay on screen until the reload, so
    // every extra tap posted the same salary advance again (MUE 31-Dec-2026, x3).
    if (cashflowSaveRunning) {
        return Promise.resolve(false);
    }
    cashflowSaveRunning = true;
    const saveBtn = document.getElementById('cashflow-save');
    saveBtn.disabled = true;
    saveBtn.textContent = 'SAVING...';
    // tkt #525: CLOSE stays disabled until the save (and the Day Close
    // regenerate it triggers) has finished. Closing mid-save lost the lines of
    // cash receipts / employee advances (MME 05-Dec-2026).
    const closeBtn = document.getElementById('cashflow-close');
    closeBtn.disabled = true;
    return validateDivTabPromise('cashflow-txn-data')
        .then((valid) => {
            if (!valid) {
                return false;
            }
            return Promise.all([saveCashFlowTxns('cashflow-debit-', 'cashflow-credit-'), saveCashFlowDenoms()])
                .then((values) => {
                    const saved = !!(values[0] && values[1]);
                    if (saved && !cashflowReloadAfterSave) {
                        closeBtn.disabled = false;
                    }
                    return saved;
                });
        })
        .catch((err) => {
            console.error('Day Close save failed:', err);
            showToastMessage({ error: 'Error while saving the Day Close. Please refresh the page and check before saving again.' }, 7000);
            return false;
        })
        .then((saved) => {
            if (cashflowReloadAfterSave) {
                // New cash receipts / employee entries: reload so generate_cashflow
                // shows their lines. SAVE stays locked until then.
                setTimeout(() => window.location.reload(), 800);
            } else {
                cashflowSaveRunning = false;
                saveBtn.disabled = false;
                saveBtn.textContent = 'SAVE';
            }
            return saved;
        });
}

function saveCashFlowTxns(debitPrefix, creditPrefix) {
    return new Promise((resolve, reject) => {
        const debitData = iterateDebitOrCreditTxns(debitPrefix);
        const creditData = iterateDebitOrCreditTxns(creditPrefix);
        const newTxns = [].concat(debitData.newTxns, creditData.newTxns);
        const updateTxns = [].concat(debitData.updateTxns, creditData.updateTxns);
        const newHiddenFieldsArr = [].concat(debitData.newHiddenFieldsArr, creditData.newHiddenFieldsArr);
        const cashReceipts = creditData.cashReceipts;
        const employeeEntries = [].concat(debitData.employeeEntries, creditData.employeeEntries);
        debugLog("Consolidated - New cash flow txn data " + JSON.stringify(newTxns));
        debugLog("Consolidated - Update cash flow txn data " + JSON.stringify(updateTxns));
        const txnsSaved = (newTxns.length > 0 || updateTxns.length > 0)
            ? postAjaxNew('save-cashflow-txns', newTxns, updateTxns, undefined, undefined, newHiddenFieldsArr, 'transaction_id')
            : Promise.resolve(true);
        // Cash Receipt lines become customer credit receipts and salary lines
        // employee ledger entries; the page is then reloaded so they reappear
        // as the Day Close's generated lines.
        txnsSaved
            .then((ok) => (ok && cashReceipts.length > 0) ? saveDayCloseReceipts(cashReceipts) : ok)
            .then((ok) => (ok && employeeEntries.length > 0) ? saveDayCloseEmployeeEntries(employeeEntries) : ok)
            .then(resolve);
    });
}

function saveDayCloseReceipts(cashReceipts) {
    ajaxLoading('d-md-block');
    return fetch('/save-cashflow-receipts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            cashflowId: document.getElementById('cashflowId_hiddenId').value,
            receipts: cashReceipts
        })
    })
        .then(res => res.json())
        .then(result => {
            ajaxLoading('d-md-none');
            showToastMessage(result, result.error ? 7000 : undefined);
            if (result.error) {
                return false;
            }
            cashflowReloadAfterSave = true;
            return true;
        })
        .catch(() => {
            ajaxLoading('d-md-none');
            showToastMessage({ error: 'Error while saving the cash receipts.' }, 7000);
            return false;
        });
}

// Deletes a cash receipt that was entered from this Day Close (and with it
// the generated "Cash Receipt" line), then reloads the page.
function removeDayCloseReceipt(receiptId) {
    if (!confirm('Delete this cash receipt? It will also be removed from the customer\'s ledger.')) {
        return;
    }
    ajaxLoading('d-md-block');
    fetch('/remove-cashflow-receipt?id=' + receiptId, { method: 'DELETE' })
        .then(res => res.json())
        .then(result => {
            ajaxLoading('d-md-none');
            showToastMessage(result, result.error ? 7000 : undefined);
            if (!result.error) {
                setTimeout(() => window.location.reload(), 800);
            }
        })
        .catch(() => {
            ajaxLoading('d-md-none');
            showToastMessage({ error: 'Error while deleting the cash receipt.' }, 7000);
        });
}

function saveDayCloseEmployeeEntries(employeeEntries) {
    ajaxLoading('d-md-block');
    return fetch('/save-cashflow-employee-entries', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            cashflowId: document.getElementById('cashflowId_hiddenId').value,
            entries: employeeEntries
        })
    })
        .then(res => res.json())
        .then(result => {
            ajaxLoading('d-md-none');
            showToastMessage(result, result.error ? 7000 : undefined);
            if (result.error) {
                return false;
            }
            cashflowReloadAfterSave = true;
            return true;
        })
        .catch(() => {
            ajaxLoading('d-md-none');
            showToastMessage({ error: 'Error while saving the employee entries.' }, 7000);
            return false;
        });
}

// Deletes an employee ledger entry that was entered from this Day Close (and
// with it the generated salary line), then reloads the page.
function removeDayCloseEmployeeEntry(ledgerId) {
    if (!confirm('Delete this entry? It will also be removed from the employee ledger.')) {
        return;
    }
    ajaxLoading('d-md-block');
    fetch('/remove-cashflow-employee-entry?id=' + ledgerId, { method: 'DELETE' })
        .then(res => res.json())
        .then(result => {
            ajaxLoading('d-md-none');
            showToastMessage(result, result.error ? 7000 : undefined);
            if (!result.error) {
                setTimeout(() => window.location.reload(), 800);
            }
        })
        .catch(() => {
            ajaxLoading('d-md-none');
            showToastMessage({ error: 'Error while deleting the employee entry.' }, 7000);
        });
}

function iterateDebitOrCreditTxns(debitOrCreditPrefix) {
    const txnRow = debitOrCreditPrefix + 'table-row-';
    const txnsObj = document.getElementById('cashflow-txn-data').querySelectorAll('[id^=' + txnRow + ']:not([type="hidden"])');
    let newTxns = [], updateTxns = [], newHiddenFieldsArr = [], cashReceipts = [], employeeEntries = [];
    const user = JSON.parse(document.getElementById("user").value);
    txnsObj.forEach((txnObj) => {
        if (!txnObj.className.includes('-none')) {
            const rowNum = txnObj.id.replace(txnRow, '');
            const amtField = document.getElementById(debitOrCreditPrefix + 'amt-' + rowNum);
            const customerObj = document.getElementById(debitOrCreditPrefix + 'customer-' + rowNum);
            const employeeObj = document.getElementById(debitOrCreditPrefix + 'employee-' + rowNum);
            if (amtField.readOnly) {
                ; // Do nothing for system generated txns
            } else if (employeeObj && employeeObj.style.display !== 'none' && parseFloat(amtField.value) > 0) {
                // Salary line -> employee ledger entry (replaces the row's old
                // free-text line, if it had one); type comes from the head
                const hiddenField = document.getElementById(debitOrCreditPrefix + rowNum + '_hiddenId');
                employeeEntries.push({
                    employee_id: employeeObj.value,
                    account_head_id: document.getElementById(debitOrCreditPrefix + 'transaction-' + rowNum).value,
                    amount: amtField.value,
                    notes: document.getElementById(debitOrCreditPrefix + 'remarks-' + rowNum).value,
                    replaces_txn_id: hiddenField && hiddenField.value ? hiddenField.value : null
                });
            } else if (customerObj && customerObj.style.display !== 'none' && parseFloat(amtField.value) > 0) {
                // Cash Receipt line -> customer credit receipt (replaces the
                // row's old free-text line, if it had one)
                const hiddenField = document.getElementById(debitOrCreditPrefix + rowNum + '_hiddenId');
                cashReceipts.push({
                    creditlist_id: customerObj.value,
                    amount: amtField.value,
                    notes: document.getElementById(debitOrCreditPrefix + 'remarks-' + rowNum).value,
                    replaces_txn_id: hiddenField && hiddenField.value ? hiddenField.value : null
                });
            } else {
                const hiddenField = document.getElementById(debitOrCreditPrefix + rowNum + '_hiddenId');
                if (parseFloat(amtField.value) > 0 || (hiddenField.value && parseInt(hiddenField.value) > 0)) {
                    if (hiddenField.value && parseInt(hiddenField.value) > 0) {
                        // Scenario: Where user clears the value to '0', so just update the data in DB
                        updateTxns.push(formCashFlowTxn(hiddenField.value, debitOrCreditPrefix, rowNum, user));
                    } else {
                        newHiddenFieldsArr.push(debitOrCreditPrefix + rowNum);
                        newTxns.push(formCashFlowTxn(undefined, debitOrCreditPrefix, rowNum, user));
                    }
                }
            }
        }
    });
    debugLog("New cash flow txn(" + debitOrCreditPrefix + ") data " + JSON.stringify(newTxns));
    debugLog("Update cash flow txn(" + debitOrCreditPrefix + ") data " + JSON.stringify(updateTxns));
    return { "newTxns": newTxns, "updateTxns": updateTxns, "newHiddenFieldsArr": newHiddenFieldsArr, "cashReceipts": cashReceipts, "employeeEntries": employeeEntries };
}

function formCashFlowTxn(txnId, prefix, rowNum, user) {
    const typeObj = document.getElementById(prefix + 'transaction-' + rowNum);
    const vendorObj = document.getElementById(prefix + 'vendor-' + rowNum);
    const digitalVendorId = (vendorObj && vendorObj.style.display !== 'none' && vendorObj.value) ? vendorObj.value : null;
    return {
        'transaction_id': txnId,
        'cashflowId': document.getElementById('cashflowId_hiddenId').value,
        'description': document.getElementById(prefix + 'remarks-' + rowNum).value,
        'type': typeObj.options[typeObj.selectedIndex].text,
        'account_head_id': typeObj.value,
        // Side the row was entered on - the head itself may be BOTH, which
        // leaves entry_type NULL and hides the row from Day Close and the DSR.
        'entry_type': prefix === 'cashflow-debit-' ? 'DEBIT' : 'CREDIT',
        'digital_vendor_id': digitalVendorId,
        'amount': document.getElementById(prefix + 'amt-' + rowNum).value,
        'calcFlag': 'N',
        'created_by': user.User_Name,
        'updated_by': user.User_Name
    };
}

// Shows/hides the digital-vendor picker for a cashflow Outflow row based on
// whether the currently selected Transaction type requires it
// (data-requires-vendor="Y", set from m_account_heads.requires_digital_vendor_link).
function onCashflowTypeChange(prefix, rowNum) {
    const typeObj = document.getElementById(prefix + 'transaction-' + rowNum);
    if (!typeObj || typeObj.selectedIndex < 0) {
        return;
    }
    const selected = typeObj.options[typeObj.selectedIndex].dataset;
    const vendorObj = document.getElementById(prefix + 'vendor-' + rowNum);
    if (vendorObj) {
        const requiresVendor = selected.requiresVendor === 'Y';
        vendorObj.style.display = requiresVendor ? '' : 'none';
        vendorObj.required = requiresVendor;
        if (!requiresVendor) {
            vendorObj.value = '';
            vendorObj.className = 'form-control mt-1 digital-vendor-select';
        }
    }
    // Salary lines (data-requires-employee="Y", from
    // m_account_heads.employee_ledger_txn_type): pick the employee.
    const employeeObj = document.getElementById(prefix + 'employee-' + rowNum);
    if (employeeObj) {
        const requiresEmployee = selected.requiresEmployee === 'Y';
        employeeObj.style.display = requiresEmployee ? '' : 'none';
        employeeObj.required = requiresEmployee;
        if (!requiresEmployee) {
            employeeObj.value = '';
            employeeObj.className = 'form-control mt-1 cashflow-employee-select';
        }
    }
    // InFlow "Cash Receipt" (data-requires-customer="Y", from
    // m_account_heads.requires_credit_customer_link): pick the customer.
    const customerObj = document.getElementById(prefix + 'customer-' + rowNum);
    if (customerObj) {
        const requiresCustomer = selected.requiresCustomer === 'Y';
        customerObj.style.display = requiresCustomer ? '' : 'none';
        customerObj.required = requiresCustomer;
        if (!requiresCustomer) {
            customerObj.value = '';
            customerObj.className = 'form-control mt-1 cash-receipt-customer-select';
        }
    }
}

// Runs onCashflowTypeChange for every editable cashflow Outflow row already on
// the page, so persisted rows show/hide the vendor picker correctly on load.
function initCashflowVendorPickers(prefix, rowCount) {
    for (let rowNum = 0; rowNum < rowCount; rowNum++) {
        onCashflowTypeChange(prefix, rowNum);
    }
}

function calculateCashflowDebitTotal() {
    return calculateTotal("cashflow-debit-");
}

function calculateCashflowCreditTotal() {
    return calculateTotal("cashflow-credit-");
}

function saveCashFlowDenoms() {
    return new Promise((resolve, reject) => {
        const denomTag = 'denom-';
        const currentTabId = denomTag + 'table';
        const denomTableObj = document.getElementById(currentTabId);
        if (!denomTableObj) {
            // Denominations section hidden via location config - nothing to save.
            resolve(true);
            return;
        }
        let denomObj = denomTableObj.querySelectorAll('[id^=' + denomTag + ']:not([type="hidden"])');
        let newDenoms = [], updateDenoms = [], newHiddenFieldsArr = [];
        const user = JSON.parse(document.getElementById("user").value);
        denomObj.forEach((denom) => {
            const denomKey = denom.id.replace(denomTag, '').replace('-cnt', '');
            const hiddenField = document.getElementById(denomTag + denomKey + '_hiddenId');
            if ((denom.value && parseFloat(denom.value) > 0) || (hiddenField.value && parseInt(hiddenField.value) > 0)) {
                if (hiddenField.value && parseInt(hiddenField.value) > 0) {
                    // Scenario: Where user clears the value to '0', so just update the data in DB
                    updateDenoms.push(formCashFlowDenoms(hiddenField.value, denomKey, denom, user));
                } else {
                    newHiddenFieldsArr.push(denomTag + denomKey);
                    newDenoms.push(formCashFlowDenoms(undefined, denomKey, denom, user));
                }
            }
        });
        debugLog("New denoms data " + JSON.stringify(newDenoms));
        debugLog("Update denoms data " + JSON.stringify(updateDenoms));
        postAjaxNew('save-cashflow-denoms', newDenoms, updateDenoms, undefined, undefined, newHiddenFieldsArr, 'cashdenom_id')
            .then((data) => {
                resolve(data);
            });
        if (newDenoms.length == 0 && updateDenoms.length == 0) {
            resolve(true);      // tab click handled in trackMenu()
        }
    });
}

function formCashFlowDenoms(denomId, denomKey, denom, user) {
    return {
        'cashdenom_id': denomId,
        'cashflow_id': document.getElementById('cashflowId_hiddenId').value,
        'denomination': denomKey,
        'denomcount': denom.value,
        'created_by': user.User_Name,
        'updated_by': user.User_Name
    };
}

function deleteCashflow(cashflowId) {
    const r = confirm("Please confirm if you want to delete the record?");
    if (r == true) {
        if (deleteAjax('cashflow', cashflowId, 'cashflow-record-' + cashflowId, 'd-md-none')) {

        }
    }
}

function reopenCashflow(cashflowId) {
    if (!confirm('Are you sure you want to reopen this cashflow? It will change status back to DRAFT. This is only allowed if no future cashflows exist.')) {
        return;
    }

    fetch('/reopen-cashflow?id=' + cashflowId, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
        }
    })
    .then(response => response.json())
    .then(data => {
        if (data.error) {
            alert('Error: ' + data.error);
        } else {
            alert(data.message);
            location.reload();
        }
    })
    .catch(error => {
        console.error('Error:', error);
        alert('An error occurred while reopening the cashflow.');
    });
}


// Cash flow related scripts - end
