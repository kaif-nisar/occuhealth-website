(async function rateListForChild() {

    // ─── Config ──────────────────────────────────────────────────────────────
    const urlParams = new URLSearchParams(window.location.search);
    const _id       = urlParams.get('value1');   // the child user whose prices are being set

    // ─── State ───────────────────────────────────────────────────────────────
    let allData      = [];   // full combined dataset
    let filteredData = [];   // after search filter
    let currentPage  = 1;
    let rowsPerPage  = 50;
    let globalRate   = null; // last "Apply to All" rate
    const itemsByKey = new Map();

    // ─── Chain pricing rules ─────────────────────────────────────────────────
    // The price given to the child = My Price + my commission. It can never be
    // below My Price (I would earn nothing / lose money) or above the MRP.
    // Only rows that were changed on this page (row edit or "Apply to All") are
    // saved; untouched rows keep their current price exactly.
    const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
    const toNum  = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : null; };
    const money  = (n) => (Number.isFinite(n) ? round2(n).toFixed(2) : '—');
    const esc    = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const keyOf  = (item) => `${item._type}:${item._id}`;
    const nameOf = (item) => item.packageName || item.testName || item.panelName || '';
    const priceFromRate = (item, rate) => round2(item._own * (1 + rate / 100));
    const rateFromPrice = (item, price) =>
        (item._own > 0 && Number.isFinite(price) ? round2(((price - item._own) / item._own) * 100) : null);

    // Price this row will be saved with, or undefined when the row is unchanged (NaN = invalid input)
    function pendingPrice(item) {
        if (item._manualPrice !== undefined) return item._manualPrice;
        if (item._globalRate !== undefined) return priceFromRate(item, item._globalRate);
        return undefined;
    }
    const isPending = (item) => pendingPrice(item) !== undefined;

    function checkPrice(item, price) {
        if (!Number.isFinite(price) || price <= 0) {
            return { level: 'error', msg: item._own > 0 ? '❌ Sahi Rate(%) ya Final Price daalein' : '❌ My Price 0 hai — Final Price seedha daalein' };
        }
        if (item._mrp > 0 && price > item._mrp + 0.001) {
            return { level: 'error', msg: `❌ Final price ₹${money(price)} MRP ₹${money(item._mrp)} se zyada nahi ho sakti` };
        }
        if (price < item._own - 0.001) {
            return { level: 'error', msg: `❌ Final price ₹${money(price)} aapki price ₹${money(item._own)} se kam nahi ho sakti` };
        }
        return { level: 'ok', msg: '' };
    }

    // What a row shows / saves and whether it is valid
    function rowState(item) {
        const pending = pendingPrice(item);
        if (pending !== undefined) {
            if (item._serverError) return { price: pending, pending: true, level: 'error', msg: `❌ ${item._serverError}` };
            return { price: pending, pending: true, ...checkPrice(item, pending) };
        }
        const saved = item._saved;
        if (saved === null) return { price: null, pending: false, level: 'none', msg: 'Ye item abhi is user ko assign nahi hai' };
        if (saved < item._own - 0.001) {
            return {
                price: saved, pending: false, level: 'warn',
                msg: `⚠️ Purani price ₹${money(saved)} aapki price ₹${money(item._own)} se kam hai — is par commission nahi milta. Rate badal kar save karein.`,
            };
        }
        if (item._mrp > 0 && saved > item._mrp + 0.001) {
            return { price: saved, pending: false, level: 'warn', msg: `⚠️ Purani price ₹${money(saved)} MRP ₹${money(item._mrp)} se zyada hai. Rate badal kar save karein.` };
        }
        return { price: saved, pending: false, level: 'saved', msg: '' };
    }

    // ─── Spinner helpers ─────────────────────────────────────────────────────
    function showSpinner(msg = 'Processing…') {
        document.getElementById('spinnerMsg').textContent = msg;
        document.getElementById('processing-spinner').style.display = 'flex';
    }
    function hideSpinner() {
        document.getElementById('processing-spinner').style.display = 'none';
    }
    function setText(id, value) {
        const el = document.getElementById(id);
        if (el) el.textContent = value;
    }

    // ─── Skeleton rows ───────────────────────────────────────────────────────
    function showSkeletonRows(n = 10) {
        const tbody = document.getElementById('test-list');
        tbody.innerHTML = '';
        const widths = ['30%','80%','100%','50%','50%','40%','50%','70%','50%'];
        for (let i = 0; i < n; i++) {
            const tr = document.createElement('tr');
            tr.className = 'skeleton-row';
            widths.forEach(w => {
                const td  = document.createElement('td');
                const div = document.createElement('div');
                div.className   = 'skeleton-cell';
                div.style.width = w;
                td.appendChild(div);
                tr.appendChild(td);
            });
            tbody.appendChild(tr);
        }
    }

    // ─── Fetch Franchisee ────────────────────────────────────────────────────
    async function fetchFranchiseeData() {
        try {
            const response = await fetch(`${BASE_URL}/api/v1/user/superFranchisee-fetch?_id=${_id}`, {
                method: 'GET',
                headers: {
                    'Authorization': `Bearer ${localStorage.getItem('token')}`,
                    'Content-Type': 'application/json',
                },
            });
            const data = await response.json();
            if (data.success) {
                const sf = data.data;
                document.getElementById('franchisee-name').value =
                    `${sf.fullName} - ${sf.username} - (${sf.state})`;
                document.getElementById('current-franchisee-name').textContent =
                    `${sf.username} - (${sf.fullName})`;
            } else {
                alert('Error fetching franchisee data');
            }
        } catch (error) {
            console.error('Error fetching franchisee:', error);
        }
    }

    // ─── Fetch Test List ─────────────────────────────────────────────────────
    async function fetchTestList() {
        showSkeletonRows(12);
        try {
            const [testResponse, panelResponse, packageResponse] = await Promise.all([
                fetch(`${BASE_URL}/api/v1/user/get-test?userId=${userId}&oldId=${_id}`,         { method: 'POST' }),
                fetch(`${BASE_URL}/api/v1/user/get-all-pannels?userId=${userId}&oldId=${_id}`,  { method: 'POST' }),
                fetch(`${BASE_URL}/api/v1/user/get-all-packages?userId=${userId}&oldId=${_id}`, { method: 'POST' }),
            ]);

            if (!testResponse.ok || !panelResponse.ok || !packageResponse.ok) {
                throw new Error('One or more API requests failed');
            }

            const testData    = await testResponse.json();
            const panelData   = await panelResponse.json();
            const packageData = await packageResponse.json();

            // Below the admin only items assigned to me can be passed on (My Price = what my parent gave me)
            const normalize = (arr, type) => (Array.isArray(arr) ? arr : [])
                .filter(item => item.isChainRoot !== false || (item.ownPrice !== null && item.ownPrice !== undefined))
                .map(item => {
                    // API sends testId/panelId/packageId as the MongoDB ObjectId
                    const mongoId = item._id || item.testId || item.panelId || item.packageId;
                    if (!mongoId) console.warn(`[normalize] Item missing any ID — type: ${type}`, item);
                    return {
                        ...item,
                        _id: mongoId ? String(mongoId) : '',
                        _type: type,
                        _own: toNum(item.ownPrice ?? item.assignedPriceToUser ?? item.myPrice ?? item.basePrice) ?? 0,
                        _mrp: toNum(item.mrpPrice) ?? 0,
                        _saved: toNum(item.childAssignedPrice ?? item.assignedPriceToFranchisee),
                    };
                })
                .filter(item => item._id);

            allData = [
                ...normalize(testData, 'test'),
                ...normalize(panelData, 'panel'),
                ...normalize(packageData, 'package'),
            ];
            itemsByKey.clear();
            allData.forEach(item => itemsByKey.set(keyOf(item), item));

            filteredData = [...allData];
            document.getElementById('totalCount').textContent = `${allData.length} items`;

            currentPage = 1;
            renderTable();
            renderPagination();
            updateStats();
            setupSearch();
            setupChangePriceBtn();
            setupRowEditing();

        } catch (error) {
            console.error(error);
            document.getElementById('test-list').innerHTML = '';
            const noRes = document.getElementById('noResults');
            noRes.style.display = 'block';
            document.getElementById('noResultsMsg').textContent = 'Failed to load data. Please refresh the page.';
        }
    }

    // ─── Render Table (paginated slice of filteredData) ───────────────────────
    function renderTable() {
        const tbody   = document.getElementById('test-list');
        const noRes   = document.getElementById('noResults');
        const pagBar  = document.getElementById('paginationBar');
        tbody.innerHTML = '';

        if (filteredData.length === 0) {
            noRes.style.display  = 'block';
            pagBar.style.display = 'none';
            const term = document.getElementById('searchTest').value.trim();
            document.getElementById('noResultsMsg').textContent =
                term ? `No results for "${term}"` : 'No data available.';
            return;
        }

        noRes.style.display  = 'none';
        pagBar.style.display = 'flex';

        const start    = (currentPage - 1) * rowsPerPage;
        const end      = Math.min(start + rowsPerPage, filteredData.length);
        const pageData = filteredData.slice(start, end);

        pageData.forEach((item, idx) => {
            const displayId = item.testId || item.packageId || item.panelId || '';
            const typeTag   = item._type === 'test' ? '' : ` <small class="item-type-tag">${item._type === 'panel' ? 'Panel' : 'Package'}</small>`;

            const tr = document.createElement('tr');
            tr.dataset.key     = keyOf(item);
            tr.dataset.mongoId = item._id;
            tr.dataset.type    = item._type;
            tr.innerHTML = `
                <td>${start + idx + 1}</td>
                <td class="test-id">${esc(displayId)}</td>
                <td class="test-name">${esc(nameOf(item))}${typeTag}</td>
                <td class="test-mrp">${item._mrp > 0 ? money(item._mrp) : '—'}</td>
                <td class="my-price">${money(item._own)}</td>
                <td class="commission-rate-cell">
                    <input type="number" class="commission-rate" step="0.01" placeholder="—" aria-label="Rate %">
                </td>
                <td class="assigned-price"></td>
                <td class="current-price"></td>
                <td class="final-price1">
                    <input type="number" class="final-price-input" min="0" step="0.01" placeholder="—" aria-label="Final price">
                </td>
            `;
            tbody.appendChild(tr);
            paintRow(tr, item, null);
        });

        document.getElementById('pageFrom').textContent  = start + 1;
        document.getElementById('pageTo').textContent    = end;
        document.getElementById('pageTotal').textContent = filteredData.length;
    }

    // Fill one row from its item (editing = the input the user is typing in, left untouched)
    function paintRow(tr, item, editing) {
        const st         = rowState(item);
        const rateInput  = tr.querySelector('.commission-rate');
        const priceInput = tr.querySelector('.final-price-input');
        const raw        = item._manualRaw;
        const hasPrice   = Number.isFinite(st.price);

        if (editing !== 'rate') {
            const rate = hasPrice ? rateFromPrice(item, st.price) : null;
            rateInput.value = raw && raw.field === 'rate' ? raw.text : (rate === null ? '' : String(rate));
        }
        if (editing !== 'price') {
            priceInput.value = raw && raw.field === 'price' ? raw.text : (hasPrice ? String(round2(st.price)) : '');
        }

        tr.querySelector('.assigned-price').textContent = hasPrice ? money(st.price - item._own) : '—';
        tr.querySelector('.current-price').innerHTML = item._saved === null
            ? '<span class="na-badge">Not assigned</span>'
            : money(item._saved);

        const cls = { error: 'input-error', warn: 'input-warn', ok: 'input-ok' }[st.level];
        [rateInput, priceInput].forEach(input => {
            input.classList.remove('input-error', 'input-warn', 'input-ok');
            if (cls) input.classList.add(cls);
            input.title = st.msg || '';
        });

        const manual = item._manualPrice !== undefined;
        tr.classList.toggle('manually-overridden', manual);
        tr.querySelector('.commission-rate-cell').classList.toggle('rate-override', manual);
        tr.classList.toggle('row-pending', st.pending);
    }

    // ─── Row editing: Rate(%) and Final Price stay in sync ────────────────────
    function setupRowEditing() {
        const tbody = document.getElementById('test-list');

        const fieldOf = (input) => (input.classList.contains('commission-rate') ? 'rate'
            : input.classList.contains('final-price-input') ? 'price' : null);

        tbody.addEventListener('input', (e) => {
            const field = fieldOf(e.target);
            if (!field) return;
            const tr   = e.target.closest('tr');
            const item = itemsByKey.get(tr?.dataset.key);
            if (!item) return;

            const text = e.target.value.trim();
            item._serverError = undefined;
            if (text === '') {
                // Emptied box = undo this row's own change ("Apply to All" rate or current price is used)
                item._manualPrice = undefined;
                item._manualRaw   = undefined;
            } else {
                const n = parseFloat(text);
                item._manualPrice = Number.isFinite(n) ? (field === 'rate' ? priceFromRate(item, n) : round2(n)) : NaN;
                item._manualRaw   = { field, text };
            }
            paintRow(tr, item, field);
            updateStats();
        });

        // After leaving an emptied box show the value that will actually be used
        tbody.addEventListener('change', (e) => {
            if (!fieldOf(e.target) || e.target.value.trim() !== '') return;
            const tr   = e.target.closest('tr');
            const item = itemsByKey.get(tr?.dataset.key);
            if (item) paintRow(tr, item, null);
        });
    }

    // ─── Stats Bar ────────────────────────────────────────────────────────────
    function updateStats() {
        let assigned = 0, pending = 0, manual = 0, errors = 0;
        allData.forEach(item => {
            if (item._saved !== null) assigned++;
            if (item._manualPrice !== undefined) manual++;
            if (isPending(item)) {
                pending++;
                if (rowState(item).level === 'error') errors++;
            }
        });
        if (!allData.some(item => item._globalRate !== undefined)) globalRate = null;

        document.getElementById('statsBar').style.display = 'flex';
        setText('statGlobalRate', globalRate === null ? '—' : globalRate);
        setText('statTotal', allData.length);
        setText('statAssigned', assigned);
        setText('statPending', pending);
        setText('statOverride', manual);
        setText('statErrors', errors);
        const errorBtn = document.getElementById('gotoErrorBtn');
        if (errorBtn) errorBtn.style.display = errors > 0 ? 'inline-flex' : 'none';
        setText('saveBtn', pending > 0 ? `Save (${pending})` : 'Save');
        return { assigned, pending, manual, errors };
    }

    // Open the page holding this item and focus its price box
    function goToItem(item) {
        let idx = filteredData.indexOf(item);
        if (idx === -1) {
            document.getElementById('searchTest').value = '';
            filteredData = [...allData];
            idx = filteredData.indexOf(item);
        }
        if (idx === -1) return;
        currentPage = Math.floor(idx / rowsPerPage) + 1;
        renderTable();
        renderPagination();
        const row = [...document.querySelectorAll('#test-list tr')].find(tr => tr.dataset.key === keyOf(item));
        if (!row) return;
        row.scrollIntoView({ behavior: 'smooth', block: 'center' });
        row.querySelector('.final-price-input')?.focus();
    }

    const firstErrorItem = () => allData.find(item => isPending(item) && rowState(item).level === 'error');

    // ─── Change Price (global %) ──────────────────────────────────────────────
    function setupChangePriceBtn() {
        const triggerInput = document.getElementById('trigger-price');
        const errorDiv     = document.getElementById('triggerError');
        const errorMsg     = document.getElementById('triggerErrorMsg');

        triggerInput.addEventListener('input', () => {
            validateTriggerField(triggerInput, errorDiv, errorMsg);
        });

        document.getElementById('gotoErrorBtn')?.addEventListener('click', () => {
            const item = firstErrorItem();
            if (item) goToItem(item);
        });

        document.getElementById('changePriceBtn').addEventListener('click', () => {
            if (!validateTriggerField(triggerInput, errorDiv, errorMsg, true)) return;
            const rate = parseFloat(triggerInput.value.trim());

            // Applies to every item (all pages); replaces earlier row edits
            globalRate = rate;
            allData.forEach(item => {
                item._globalRate  = rate;
                item._manualPrice = undefined;
                item._manualRaw   = undefined;
                item._serverError = undefined;
            });
            renderTable();
            const stats = updateStats();

            const btn = document.getElementById('changePriceBtn');
            const orig = btn.innerHTML;
            btn.innerHTML = '<i class="fas fa-check"></i> Applied!';
            btn.style.background = '#27ae60';
            setTimeout(() => {
                btn.innerHTML = orig;
                btn.style.background = '';
            }, 2000);

            if (stats.errors > 0) {
                alert(
                    `${rate}% sabhi ${allData.length} items par lag gaya.\n\n` +
                    `⚠️ ${stats.errors} item(s) par is rate se price MRP se upar ja rahi hai (laal rows).\n` +
                    `Unki Final Price alag se kam karein, warna Save karte waqt ye items skip ho jayenge.`
                );
            }
        });
    }

    // ── Trigger field validator ───────────────────────────────────────────────
    function validateTriggerField(input, errorDiv, errorMsg, focusOnError = false) {
        const rawVal = input.value.trim();
        const rate   = parseFloat(rawVal);

        input.classList.remove('field-error');
        errorDiv.style.display = 'none';
        errorDiv.style.color   = '#c0392b';

        const showErr = (msg) => {
            input.classList.add('field-error');
            errorMsg.textContent   = msg;
            errorDiv.style.display = 'block';
            if (focusOnError) input.focus();
            return false;
        };

        if (rawVal === '')  return showErr('Commission % khaali nahi chhod sakte');
        if (isNaN(rate))    return showErr('Sirf number daalen (e.g. 10, 15.5)');
        if (rate < 0)       return showErr('Commission negative nahi ho sakta — price aapki price se kam ho jayegi');
        if (rate === 0) {
            errorMsg.textContent   = '⚠️ 0% commission — child ko aapki hi price par milega, aapko kuch nahi milega';
            errorDiv.style.display = 'block';
            errorDiv.style.color   = '#e67e22';
        }
        return true;
    }

    // ─── Search (data-level, not DOM-hide) ───────────────────────────────────
    function setupSearch() {
        document.getElementById('searchTest').addEventListener('input', function () {
            const term = this.value.toLowerCase().trim();
            filteredData = term === ''
                ? [...allData]
                : allData.filter(t => {
                    const id   = String(t.testId || t.packageId || t.panelId || '').toLowerCase();
                    const name = nameOf(t).toLowerCase();
                    return id.includes(term) || name.includes(term);
                });
            currentPage = 1;
            renderTable();
            renderPagination();
        });

        document.getElementById('rowsPerPage').addEventListener('change', function () {
            rowsPerPage = parseInt(this.value);
            currentPage = 1;
            renderTable();
            renderPagination();
        });

        document.getElementById('searchBtn').addEventListener('click', () => {
            document.getElementById('searchTest').dispatchEvent(new Event('input'));
        });
    }

    // ─── Pagination ───────────────────────────────────────────────────────────
    function renderPagination() {
        const totalPages = Math.ceil(filteredData.length / rowsPerPage);
        const ctrl = document.getElementById('pageControls');
        ctrl.innerHTML = '';
        if (totalPages <= 1) return;

        const mkBtn = (html, page, disabled = false, active = false) => {
            const btn = document.createElement('button');
            btn.className = 'page-btn' + (active ? ' active' : '');
            btn.innerHTML = html;
            btn.disabled  = disabled;
            btn.addEventListener('click', () => {
                currentPage = page;
                renderTable();
                renderPagination();
            });
            return btn;
        };

        ctrl.appendChild(mkBtn('<i class="fas fa-chevron-left"></i>', currentPage - 1, currentPage === 1));

        const delta = 2;
        let last = null;
        for (let p = 1; p <= totalPages; p++) {
            const inRange = p === 1 || p === totalPages ||
                (p >= currentPage - delta && p <= currentPage + delta);
            if (!inRange) {
                if (last !== null && last !== '…') {
                    const ell = document.createElement('span');
                    ell.className = 'page-ellipsis';
                    ell.textContent = '…';
                    ctrl.appendChild(ell);
                    last = '…';
                }
                continue;
            }
            ctrl.appendChild(mkBtn(p, p, false, p === currentPage));
            last = p;
        }

        ctrl.appendChild(mkBtn('<i class="fas fa-chevron-right"></i>', currentPage + 1, currentPage === totalPages));
    }

    // ─── Save ─────────────────────────────────────────────────────────────────
    const listItems = (rows, max = 8) =>
        rows.slice(0, max).map(r => `• ${nameOf(r.item)} — ${String(r.msg || '').replace(/^(❌|⚠️)\s*/u, '')}`).join('\n') +
        (rows.length > max ? `\n… aur ${rows.length - max}` : '');

    document.getElementById('saveBtn').addEventListener('click', async function () {
        const pending = allData.filter(isPending);
        if (pending.length === 0) {
            alert('Koi badlav nahi hai.\nKisi row ka Rate(%) ya Final Price badlein, ya "Apply to All" use karein, phir Save karein.');
            return;
        }

        const valid = [], invalid = [];
        pending.forEach(item => {
            const st = rowState(item);
            (st.level === 'error' ? invalid : valid).push({ item, price: st.price, msg: st.msg });
        });

        if (valid.length === 0) {
            alert(`⚠️ Badle gaye sabhi ${invalid.length} item(s) mein galat price hai:\n${listItems(invalid)}\n\nPehle inhe theek karein (laal rows).`);
            goToItem(invalid[0].item);
            return;
        }

        const newCount = valid.filter(r => r.item._saved === null).length;
        let msg = `${valid.length} item(s) ki price save hogi:\n` +
            `• ${newCount} naye assign honge\n` +
            `• ${valid.length - newCount} ki price update hogi`;
        if (invalid.length > 0) {
            msg += `\n\n⚠️ ${invalid.length} item(s) mein galat price hai — ye SAVE NAHI honge:\n${listItems(invalid)}`;
        }
        if (!confirm(`${msg}\n\nSave karein?`)) {
            if (invalid.length > 0) goToItem(invalid[0].item);
            return;
        }

        const items = valid.map(({ item, price }) => ({
            type:           item._type,
            testId:         item._id,
            testName:       nameOf(item),
            price:          round2(price),
            commissionRate: item._own > 0 ? Number(((price - item._own) / item._own).toFixed(6)) : 0,
            finalPrice:     item._mrp,      // MRP, for reference
            franchiseeId:   _id,
            assignedBy:     userId,
        }));

        await sendDataToBackend(items, valid);
    });

    // ─── Send to Backend ──────────────────────────────────────────────────────
    async function sendDataToBackend(items, rows) {
        showSpinner(`Saving ${items.length} items…`);
        try {
            const response = await fetch(`${BASE_URL}/api/v1/user/assign-prices`, {
                method: 'PUT',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${localStorage.getItem('token')}`,
                },
                body: JSON.stringify({ items }),
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) {
                alert('Save nahi hua. Please try again.\n' + (data.message || ''));
                return;
            }

            const failedList = Array.isArray(data.failedItems) ? data.failedItems : [];
            const failedIds  = new Set((Array.isArray(data.failedIds) ? data.failedIds : failedList.map(f => f.testId)).map(String));
            const reasons    = new Map(failedList.map(f => [String(f.testId), f.reason]));

            rows.forEach(({ item, price }) => {
                if (failedIds.has(item._id)) {
                    item._serverError = reasons.get(item._id) || 'Server ne ye price save nahi ki';
                    return;
                }
                item._saved = round2(price);
                item.childAssignedPrice = item._saved;
                item._manualPrice = undefined;
                item._manualRaw   = undefined;
                item._globalRate  = undefined;
                item._serverError = undefined;
            });
            renderTable();
            updateStats();

            if (data.failedCount > 0) {
                const details = failedList.map(f => `• ${f.testName || f.testId}: ${f.reason}`).join('\n');
                const more = data.failedCount > failedList.length ? '\n…' : '';
                alert(`${data.message}\n\nYe items save nahi hue (laal rows):\n${details}${more}`);
            } else {
                alert(data.message || 'Saved successfully');
            }
        } catch (error) {
            console.error('Error sending data to backend:', error);
            alert('An error occurred. Please try again.');
        } finally {
            hideSpinner();
        }
    }

    // ─── Init ─────────────────────────────────────────────────────────────────
    showSpinner('Loading franchisee data…');
    await fetchFranchiseeData();
    hideSpinner();

    showSpinner('Loading rate list…');
    await fetchTestList();
    hideSpinner();

})();
