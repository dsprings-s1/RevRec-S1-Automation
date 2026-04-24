/**
 * @NApiVersion 2.1
 * @NScriptType Suitelet
 * @NModuleScope Public
 * * ==============================================================================
 * Module Description
 * ==============================================================================
 * This Suitelet generates a User Interface (UI) for RevRec SOX Audit reporting.
 * Includes auto-loading pagination, CSV export, dynamic URL routing, and memo tracking.
 * Optimized with Array.join() for massive performance gains on large exports.
 * Auto-defaults to the Current Month on initial load.
 * Added N/query to dynamically map and hyperlink Arr. Numbers, Elements, and Memos.
 * Premium UI styling applied to match native NetSuite hyperlinks.
 * * ==============================================================================
 * Versions         Date            Author / Script editor      Remarks
 * ==============================================================================
 * Developed        17 Mar 2026     [Kuppanagiri Ramakrishna]   New Script
 * Updated          18 Mar 2026     [Kuppanagiri Ramakrishna]   Added additional fields Revenue Arrangement and Element Number
 * Updated          19 Mar 2026     [Kuppanagiri Ramakrishna]   Added Revenue Arrangement Memo field tracking via SuiteQL
 * Updated          24 Apr 2026     [Review]                    Fixed governance limits, SuiteQL pagination, incremental CSV
 *                                                              streaming, date-field client JS, and IN-clause ID sanitisation
 * * ==============================================================================
 */
define(['N/search', 'N/ui/serverWidget', 'N/log', 'N/file', 'N/url', 'N/runtime', 'N/format', 'N/query'],
(search, serverWidget, log, file, url, runtime, format, query) => {

    // Shared page size — one constant used by both the UI and the CSV export so the
    // two never drift apart.
    const PAGE_SIZE = 500;

    // Stop the CSV export early rather than hitting the hard governance wall silently.
    const GOVERNANCE_THRESHOLD = 200;

    // ---------------------------------------------------------------------------
    // UTILITY: sanitise a Set of record IDs before interpolating into SuiteQL.
    // IDs must be purely numeric; any non-numeric value is discarded to prevent
    // injection and to avoid a SuiteQL parse error.
    // ---------------------------------------------------------------------------
    const safeIdList = (idSet) =>
        Array.from(idSet)
            .map(id => String(id).trim())
            .filter(id => /^\d+$/.test(id))
            .join(',');

    // ---------------------------------------------------------------------------
    // UTILITY: run a SuiteQL statement with full server-side pagination so that
    // the 5,000-row hard cap of asMappedResults() is never silently hit.
    // ---------------------------------------------------------------------------
    const runSuiteQL = (sqlQuery) => {
        const rows = [];
        const paged = query.runSuiteQLPaged({ query: sqlQuery, pageSize: 1000 });
        for (const range of paged.pageRanges) {
            paged.fetch({ index: range.index }).data.forEach(r => rows.push(r));
        }
        return rows;
    };

    // ---------------------------------------------------------------------------
    // UTILITY: apply date filters to an existing filter array in-place.
    // Extracted to avoid duplicating the three-way if/else in both the UI and the
    // CSV export paths.
    // ---------------------------------------------------------------------------
    const applyDateFilters = (filters, userStartDate, userEndDate) => {
        if (userStartDate && userEndDate) {
            filters.push(search.createFilter({ name: 'date', operator: search.Operator.WITHIN, values: [userStartDate, userEndDate] }));
        } else if (userStartDate) {
            filters.push(search.createFilter({ name: 'date', operator: search.Operator.ONORAFTER, values: [userStartDate] }));
        } else if (userEndDate) {
            filters.push(search.createFilter({ name: 'date', operator: search.Operator.ONORBEFORE, values: [userEndDate] }));
        }
    };

    // ---------------------------------------------------------------------------
    // HELPER: Fetch Arrangement, Element & Memo Data via SuiteQL
    // ---------------------------------------------------------------------------
    const getArrangementMap = (resultsArray) => {
        const planIds    = new Set();
        const elementIds = new Set();
        const arrIds     = new Set();

        resultsArray.forEach(result => {
            const cols   = result.columns;
            const recType = String(result.getText(cols[0]) || result.getValue(cols[0]) || '').toLowerCase();
            const recId   = result.getValue(cols[1]);
            if (!recId) return;

            if      (recType.includes('revenue recognition plan')) planIds.add(recId);
            else if (recType.includes('revenue element'))         elementIds.add(recId);
            else if (recType.includes('revenue arrangement'))     arrIds.add(recId);
        });

        const arrMap = {};

        try {
            if (arrIds.size > 0) {
                const ids = safeIdList(arrIds);
                if (ids) {
                    runSuiteQL(`SELECT id, tranid, memo FROM transaction WHERE id IN (${ids})`).forEach(r => {
                        arrMap['arr_' + r.id] = { arrId: r.id, arrName: r.tranid, arrMemo: r.memo || '-', elemId: null, elemName: '-' };
                    });
                }
            }

            if (elementIds.size > 0) {
                const ids = safeIdList(elementIds);
                if (ids) {
                    runSuiteQL(`SELECT e.id AS elemid, BUILTIN.DF(e.id) AS elemname, a.id AS arrid, a.tranid AS arrname, a.memo AS arrmemo FROM revenueelement e JOIN transaction a ON e.revenuearrangement = a.id WHERE e.id IN (${ids})`).forEach(r => {
                        let eName = r.elemname;
                        if (eName && eName.includes('#')) eName = eName.split('#')[1].trim();
                        arrMap['elem_' + r.elemid] = { arrId: r.arrid, arrName: r.arrname || '-', arrMemo: r.arrmemo || '-', elemId: r.elemid, elemName: eName || '-' };
                    });
                }
            }

            if (planIds.size > 0) {
                const ids = safeIdList(planIds);
                if (ids) {
                    runSuiteQL(`SELECT p.id AS planid, e.id AS elemid, BUILTIN.DF(e.id) AS elemname, a.id AS arrid, a.tranid AS arrname, a.memo AS arrmemo FROM revenueplan p JOIN revenueelement e ON p.createdfrom = e.id JOIN transaction a ON e.revenuearrangement = a.id WHERE p.id IN (${ids})`).forEach(r => {
                        let eName = r.elemname;
                        if (eName && eName.includes('#')) eName = eName.split('#')[1].trim();
                        arrMap['plan_' + r.planid] = { arrId: r.arrid, arrName: r.arrname || '-', arrMemo: r.arrmemo || '-', elemId: r.elemid, elemName: eName || '-' };
                    });
                }
            }
        } catch (e) {
            log.error('SuiteQL Map Error', e.message);
        }

        return arrMap;
    };

    // ---------------------------------------------------------------------------
    // HELPER: Handle CSV Export
    //
    // Key changes vs. the original:
    //  1. Full try/catch with graceful error output.
    //  2. Governance check before every page fetch so the script never hits the
    //     hard wall mid-export; the user receives a clear truncation notice row.
    //  3. Rows are written to the response incrementally (per page) instead of
    //     being accumulated in a single in-memory array for the full dataset.
    //  4. for...of instead of forEach so `break` works for the governance guard.
    // ---------------------------------------------------------------------------
    const handleExport = (context, userStartDate, userEndDate) => {
        let headersWritten = false;
        try {
            const mySearch   = search.load({ id: 'customsearch_s1_system_note_search', type: 'systemnote' });
            const newFilters = mySearch.filters;
            applyDateFilters(newFilters, userStartDate, userEndDate);
            mySearch.filters = newFilters;

            const fileName = 'Audit_Report_' + new Date().getTime() + '.csv';
            context.response.setHeader({ name: 'Content-Type',        value: 'text/csv' });
            context.response.setHeader({ name: 'Content-Disposition', value: 'attachment; filename="' + fileName + '"' });

            // Write the header row first; subsequent writes stream page-by-page
            // without ever holding the full dataset in memory.
            context.response.write('Record Type,Internal ID,Rev Arrangement,RA Memo,Revenue Element,Set By,Date,Context,Type,Field,Old Value,New Value,Role\n');
            headersWritten = true;

            const pagedData  = mySearch.runPaged({ pageSize: PAGE_SIZE });
            const scriptObj  = runtime.getCurrentScript();

            for (const pageRange of pagedData.pageRanges) {
                // Check governance before each expensive fetch + SuiteQL block.
                if (scriptObj.getRemainingUsage() < GOVERNANCE_THRESHOLD) {
                    log.error('CSV Export Governance', 'Approaching limit at page ' + pageRange.index + ' — export stopped early');
                    context.response.write('"EXPORT TRUNCATED","Governance limit reached — re-run with a narrower date range to get remaining records"\n');
                    break;
                }

                const page    = pagedData.fetch({ index: pageRange.index });
                const arrMap  = getArrangementMap(page.data);
                const pageRows = [];

                page.data.forEach((result) => {
                    const cols       = result.columns;
                    const recTypeRaw = String(result.getText(cols[0]) || result.getValue(cols[0]) || '').toLowerCase();
                    const recIdRaw   = result.getValue(cols[1]);

                    let prefix = 'other_';
                    if      (recTypeRaw.includes('revenue recognition plan')) prefix = 'plan_';
                    else if (recTypeRaw.includes('revenue element'))         prefix = 'elem_';
                    else if (recTypeRaw.includes('revenue arrangement'))     prefix = 'arr_';

                    const mapKey  = prefix + recIdRaw;
                    const mapData = arrMap[mapKey] || { arrName: '-', arrMemo: '-', elemName: '-' };

                    const recType    = String(result.getText(cols[0]) || result.getValue(cols[0]) || '-').replace(/"/g, '""');
                    const recId      = String(recIdRaw || '-').replace(/"/g, '""');
                    const arrMemo    = String(mapData.arrMemo || '-').replace(/"/g, '""');
                    const setBy      = (result.getText(cols[2]) || result.getValue(cols[2]) || '-').replace(/"/g, '""');
                    const date       = (result.getValue(cols[3]) || '-').replace(/"/g, '""');
                    const contextVal = (result.getText(cols[4]) || result.getValue(cols[4]) || '-').replace(/"/g, '""');
                    const typeVal    = (result.getText(cols[5]) || result.getValue(cols[5]) || '-').replace(/"/g, '""');
                    const field      = (result.getText(cols[6]) || result.getValue(cols[6]) || '-').replace(/"/g, '""');
                    const oldVal     = (result.getText(cols[7]) || result.getValue(cols[7]) || '-').replace(/"/g, '""');
                    const newVal     = (result.getText(cols[8]) || result.getValue(cols[8]) || '-').replace(/"/g, '""');
                    const role       = (result.getText(cols[9]) || result.getValue(cols[9]) || '-').replace(/"/g, '""');

                    pageRows.push(`"${recType}","${recId}","${mapData.arrName}","${arrMemo}","${mapData.elemName}","${setBy}","${date}","${contextVal}","${typeVal}","${field}","${oldVal}","${newVal}","${role}"`);
                });

                if (pageRows.length > 0) {
                    context.response.write(pageRows.join('\n') + '\n');
                }
            }
        } catch (e) {
            log.error('CSV Export Error', e.message);
            if (!headersWritten) {
                // Headers not yet sent — safe to respond with plain text.
                context.response.setHeader({ name: 'Content-Type', value: 'text/html' });
                context.response.write('Export failed: ' + e.message);
            } else {
                // Already streaming CSV — append an error sentinel row so the
                // user can see the failure without an opaque truncated file.
                context.response.write('"EXPORT ERROR","' + e.message.replace(/"/g, '""') + '"\n');
            }
        }
    };

    // ---------------------------------------------------------------------------
    // MAIN: Build UI
    // ---------------------------------------------------------------------------
    const onRequest = (context) => {
        try {
            const exportAction  = context.request.parameters.custparam_export;
            let userStartDate   = context.request.parameters.custpage_start_date;
            let userEndDate     = context.request.parameters.custpage_end_date;

            if (context.request.method === 'GET' && !userStartDate && !userEndDate && !context.request.parameters.custpage_page_index) {
                const today    = new Date();
                const firstDay = new Date(today.getFullYear(), today.getMonth(), 1);
                const lastDay  = new Date(today.getFullYear(), today.getMonth() + 1, 0);

                userStartDate = format.format({ value: firstDay, type: format.Type.DATE });
                userEndDate   = format.format({ value: lastDay,  type: format.Type.DATE });
            }

            if (exportAction === 'csv') {
                return handleExport(context, userStartDate, userEndDate);
            }

            const form = serverWidget.createForm({ title: 'RevRec - S1 System Note Search Results' });

            form.addFieldGroup({ id: 'filter_group', label: 'Filters & Pagination' });
            const startField      = form.addField({ id: 'custpage_start_date',   type: serverWidget.FieldType.DATE,   label: 'Start Date',     container: 'filter_group' });
            const endField        = form.addField({ id: 'custpage_end_date',     type: serverWidget.FieldType.DATE,   label: 'End Date',       container: 'filter_group' });
            const pageSelect      = form.addField({ id: 'custpage_page_index',   type: serverWidget.FieldType.SELECT, label: 'Page Range',     container: 'filter_group' });
            const totalCountField = form.addField({ id: 'custpage_total_count',  type: serverWidget.FieldType.TEXT,   label: 'Total Results',  container: 'filter_group' });
            totalCountField.updateDisplayType({ displayType: serverWidget.FieldDisplayType.INLINE });

            form.addSubmitButton({ label: 'Filter Logs' });
            form.addButton({ id: 'custpage_btn_csv', label: 'Export CSV', functionName: 'downloadFile("csv")' });

            const selectedPageIndex = parseInt(context.request.parameters.custpage_page_index, 10) || 0;
            if (userStartDate) startField.defaultValue = userStartDate;
            if (userEndDate)   endField.defaultValue   = userEndDate;

            const sublist = form.addSublist({ id: 'custpage_sysnotes_list', type: serverWidget.SublistType.LIST, label: 'Audit Trail' });

            sublist.addField({ id: 'custpage_col_rectype', type: serverWidget.FieldType.TEXT,     label: 'Record Type' });
            sublist.addField({ id: 'custpage_col_recid',   type: serverWidget.FieldType.TEXTAREA, label: 'Internal ID' }).updateDisplayType({ displayType: serverWidget.FieldDisplayType.INLINE });
            sublist.addField({ id: 'custpage_col_revarr',  type: serverWidget.FieldType.TEXTAREA, label: 'Rev Arrangement' }).updateDisplayType({ displayType: serverWidget.FieldDisplayType.INLINE });
            sublist.addField({ id: 'custpage_col_ramemo',  type: serverWidget.FieldType.TEXTAREA, label: 'RA Memo' }).updateDisplayType({ displayType: serverWidget.FieldDisplayType.INLINE });
            sublist.addField({ id: 'custpage_col_revelem', type: serverWidget.FieldType.TEXTAREA, label: 'Revenue Element' }).updateDisplayType({ displayType: serverWidget.FieldDisplayType.INLINE });
            sublist.addField({ id: 'custpage_col_setby',   type: serverWidget.FieldType.TEXT,     label: 'Set By' });
            sublist.addField({ id: 'custpage_col_date',    type: serverWidget.FieldType.TEXT,     label: 'Date' });
            sublist.addField({ id: 'custpage_col_context', type: serverWidget.FieldType.TEXT,     label: 'Context' });
            sublist.addField({ id: 'custpage_col_type',    type: serverWidget.FieldType.TEXT,     label: 'Type' });
            sublist.addField({ id: 'custpage_col_field',   type: serverWidget.FieldType.TEXT,     label: 'Field' });
            sublist.addField({ id: 'custpage_col_oldval',  type: serverWidget.FieldType.TEXTAREA, label: 'Old Value' });
            sublist.addField({ id: 'custpage_col_newval',  type: serverWidget.FieldType.TEXTAREA, label: 'New Value' });
            sublist.addField({ id: 'custpage_col_role',    type: serverWidget.FieldType.TEXT,     label: 'Role' });

            const mySearch   = search.load({ id: 'customsearch_s1_system_note_search', type: 'systemnote' });
            const newFilters = mySearch.filters;
            applyDateFilters(newFilters, userStartDate, userEndDate);
            mySearch.filters = newFilters;

            const pagedData = mySearch.runPaged({ pageSize: PAGE_SIZE });
            totalCountField.defaultValue = 'TOTAL: ' + pagedData.count;

            if (pagedData.count > 0) {
                pagedData.pageRanges.forEach((pageRange) => {
                    const startNum = (pageRange.index * PAGE_SIZE) + 1;
                    const endNum   = Math.min((pageRange.index + 1) * PAGE_SIZE, pagedData.count);
                    pageSelect.addSelectOption({ value: pageRange.index, text: startNum + ' — ' + endNum });
                });

                const validIndex = (selectedPageIndex < pagedData.pageRanges.length) ? selectedPageIndex : 0;
                pageSelect.defaultValue = validIndex;

                if (validIndex > 0)                                form.addButton({ id: 'custpage_btn_prev', label: '< Prev Page', functionName: 'autoLoadPage(' + (validIndex - 1) + ')' });
                if (validIndex < pagedData.pageRanges.length - 1) form.addButton({ id: 'custpage_btn_next', label: 'Next Page >',  functionName: 'autoLoadPage(' + (validIndex + 1) + ')' });

                const page   = pagedData.fetch({ index: validIndex });
                const arrMap = getArrangementMap(page.data);
                let lineNum  = 0;

                page.data.forEach((result) => {
                    const cols              = result.columns;
                    const recTypeRawDisplay = result.getText(cols[0]) || result.getValue(cols[0]) || '';
                    const recTypeRawSearch  = String(recTypeRawDisplay).toLowerCase();
                    const recType           = recTypeRawDisplay || '-';

                    const recIdVal   = result.getValue(cols[1]);
                    const recIdText  = result.getText(cols[1]) || recIdVal || '-';
                    const cleanRecId = String(recIdVal).replace(/,/g, '');

                    let prefix = 'other_';
                    if      (recTypeRawSearch.includes('revenue recognition plan')) prefix = 'plan_';
                    else if (recTypeRawSearch.includes('revenue element'))         prefix = 'elem_';
                    else if (recTypeRawSearch.includes('revenue arrangement'))     prefix = 'arr_';

                    const mapKey  = prefix + recIdVal;
                    const mapData = arrMap[mapKey] || { arrId: null, arrName: '-', arrMemo: '-', elemId: null, elemName: '-' };

                    let internalRecType = '';
                    if      (recTypeRawSearch.includes('revenue element'))          internalRecType = 'revenueelement';
                    else if (recTypeRawSearch.includes('revenue recognition plan')) internalRecType = 'revenueplan';
                    else if (recTypeRawSearch.includes('revenue arrangement'))      internalRecType = 'revenuearrangement';
                    else                                                            internalRecType = 'customrecord';

                    let recordUrl = '';
                    if (internalRecType === 'revenueelement') {
                        recordUrl = `/app/accounting/revrec/revenueelement.nl?id=${cleanRecId}`;
                    } else {
                        try {
                            recordUrl = url.resolveRecord({ recordType: internalRecType, recordId: cleanRecId });
                        } catch (err) {
                            recordUrl = `/app/common/custom/custrecordentry.nl?id=${cleanRecId}`;
                        }
                    }

                    const displayRecId = `<a href="${recordUrl}" target="_blank" class="premium-link">${recIdText}</a>`;

                    let arrDisplay = mapData.arrName;
                    if (mapData.arrId && mapData.arrName !== '-') {
                        let arrUrl = '';
                        try {
                            arrUrl = url.resolveRecord({ recordType: 'revenuearrangement', recordId: mapData.arrId });
                        } catch (e) {
                            arrUrl = `/app/accounting/transactions/revenuemanagement.nl?id=${mapData.arrId}`;
                        }
                        arrDisplay = `<a href="${arrUrl}" target="_blank" class="premium-link">${mapData.arrName}</a>`;
                    }

                    let elemDisplay = mapData.elemName;
                    if (mapData.elemId && mapData.elemName !== '-') {
                        elemDisplay = `<a href="/app/accounting/revrec/revenueelement.nl?id=${mapData.elemId}" target="_blank" class="premium-link">${mapData.elemName}</a>`;
                    }

                    sublist.setSublistValue({ id: 'custpage_col_rectype', line: lineNum, value: recType });
                    sublist.setSublistValue({ id: 'custpage_col_recid',   line: lineNum, value: displayRecId });

                    if (arrDisplay  !== '-') sublist.setSublistValue({ id: 'custpage_col_revarr',  line: lineNum, value: arrDisplay });
                    if (mapData.arrMemo !== '-') sublist.setSublistValue({ id: 'custpage_col_ramemo',  line: lineNum, value: mapData.arrMemo });
                    if (elemDisplay !== '-') sublist.setSublistValue({ id: 'custpage_col_revelem', line: lineNum, value: elemDisplay });

                    sublist.setSublistValue({ id: 'custpage_col_setby',   line: lineNum, value: result.getText(cols[2]) || result.getValue(cols[2]) || '-' });
                    sublist.setSublistValue({ id: 'custpage_col_date',    line: lineNum, value: result.getValue(cols[3]) || '-' });
                    sublist.setSublistValue({ id: 'custpage_col_context', line: lineNum, value: result.getText(cols[4]) || result.getValue(cols[4]) || '-' });
                    sublist.setSublistValue({ id: 'custpage_col_type',    line: lineNum, value: result.getText(cols[5]) || result.getValue(cols[5]) || '-' });
                    sublist.setSublistValue({ id: 'custpage_col_field',   line: lineNum, value: result.getText(cols[6]) || result.getValue(cols[6]) || '-' });
                    sublist.setSublistValue({ id: 'custpage_col_oldval',  line: lineNum, value: result.getText(cols[7]) || result.getValue(cols[7]) || '-' });
                    sublist.setSublistValue({ id: 'custpage_col_newval',  line: lineNum, value: result.getText(cols[8]) || result.getValue(cols[8]) || '-' });
                    sublist.setSublistValue({ id: 'custpage_col_role',    line: lineNum, value: result.getText(cols[9]) || result.getValue(cols[9]) || '-' });

                    lineNum++;
                });
            } else {
                pageSelect.updateDisplayType({ displayType: serverWidget.FieldDisplayType.DISABLED });
            }

            const scriptObj  = runtime.getCurrentScript();
            const suiteletUrl = url.resolveScript({ scriptId: scriptObj.id, deploymentId: scriptObj.deploymentId });

            const scriptIncluder = form.addField({ id: 'custpage_custom_js', type: serverWidget.FieldType.INLINEHTML, label: 'JS' });
            scriptIncluder.defaultValue = `
                <style>
                    a.premium-link { color: #255599; text-decoration: none; }
                    a.premium-link:hover { color: #173866; text-decoration: underline; }
                </style>
                <script>
                    function autoLoadPage(newIndex) {
                        require(['N/currentRecord'], function(currentRecord) {
                            var rec = currentRecord.get();
                            rec.setValue({ fieldId: 'custpage_page_index', value: newIndex });
                            document.getElementById('submitter').click();
                        });
                    }

                    function downloadFile(type) {
                        // getValue returns a JS Date for DATE fields; format it via N/format so
                        // the server receives the same date string format it expects for filters.
                        // Using getText was unreliable and could silently return '' causing the
                        // export to ignore the date range entirely.
                        require(['N/currentRecord', 'N/format'], function(currentRecord, fmt) {
                            var rec      = currentRecord.get();
                            var stRaw    = rec.getValue({ fieldId: 'custpage_start_date' });
                            var enRaw    = rec.getValue({ fieldId: 'custpage_end_date' });
                            var stDate   = stRaw ? fmt.format({ value: stRaw, type: fmt.Type.DATE }) : '';
                            var enDate   = enRaw ? fmt.format({ value: enRaw, type: fmt.Type.DATE }) : '';
                            var resolved = '${suiteletUrl}&custparam_export=' + type
                                         + '&custpage_start_date=' + encodeURIComponent(stDate)
                                         + '&custpage_end_date='   + encodeURIComponent(enDate);
                            window.open(resolved, '_self');
                        });
                    }

                    window.addEventListener('load', function() {
                        jQuery(document).on('change', '#custpage_page_index', function() {
                            window.onbeforeunload = null;
                            document.getElementById('submitter').click();
                        });
                    });
                </script>
            `;

            context.response.writePage(form);

        } catch (e) {
            log.error('Error generating SOX Audit UI', e.message);
            context.response.write('An error occurred. Details: ' + e.message);
        }
    };

    return { onRequest };
});
