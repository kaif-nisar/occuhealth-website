
function stri() {
    /*
     * Assign Price — chain pricing
     * Every user buys an item at the price its parent assigned and earns
     * (child price - own price) on each booking of its child. So the price
     * given to a child must stay between the assigner's own price and the MRP.
     * The lab admin is the root of the chain (its children are capped by MRP only).
     * A price above what the child already gives its own users raises those
     * users too (after confirmation), so nobody pays less than its parent.
     * The server enforces the same rules and sends the limits (commission.controller.js).
     */

    const ITEM_SOURCES = [
        { type: 'test', label: 'Test', endpoint: 'get-test', idKey: 'testId', nameKey: 'testName' },
        { type: 'panel', label: 'Panel', endpoint: 'get-all-pannels', idKey: 'panelId', nameKey: 'panelName' },
        { type: 'package', label: 'Package', endpoint: 'get-all-packages', idKey: 'packageId', nameKey: 'packageName' },
    ];

    const toMoney = (value) => {
        if (value === null || value === undefined || value === '') return null;
        const n = Number(value);
        return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
    };
    const formatRs = (value) => {
        const n = toMoney(value);
        return n === null ? '—' : `Rs. ${n.toFixed(2)}`;
    };
    const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));

    // One shape for tests / panels / packages, with the chain limits
    function toItem(row, source) {
        const id = row[source.idKey] || row._id;
        if (!id) return null;

        const isRoot = row.isChainRoot === true;
        const ownPrice = toMoney(row.ownPrice !== undefined
            ? row.ownPrice
            : (isRoot ? row.basePrice : row.assignedPriceToUser));
        // Below the admin an item is assignable only when it was assigned to you
        if (!isRoot && ownPrice === null) return null;

        // Floor from the server: your own price, or (admin pricing a deeper user) that user's parent's price
        const serverMin = row.chainMinPrice !== undefined ? toMoney(row.chainMinPrice) : undefined;
        const minPrice = serverMin !== undefined ? serverMin : (isRoot ? null : ownPrice);

        return {
            key: `${source.type}:${id}`,
            id: String(id),
            type: source.type,
            typeLabel: source.label,
            name: String(row[source.nameKey] || row.testName || row.panelName || row.packageName || 'Unnamed item'),
            ownPrice,
            mrp: toMoney(row.mrpPrice) || 0,
            childPrice: toMoney(row.childAssignedPrice !== undefined
                ? row.childAssignedPrice
                : (isRoot ? row.assignedPriceToUser : row.assignedPriceToFranchisee)),
            minPrice: !isRoot && ownPrice !== null && (minPrice === null || minPrice < ownPrice) ? ownPrice : minPrice,
            // What the selected user's own users pay for this item
            downlinePrices: (Array.isArray(row.assigneeChildPrices) ? row.assigneeChildPrices : [])
                .map(toMoney).filter((n) => n !== null),
            isRoot,
        };
    }

    // The selected user's own users who pay less than `price` (they get raised to it on save)
    function downlineBelow(item, price) {
        if (!item || price === null) return { count: 0, lowest: null };
        const below = item.downlinePrices.filter((p) => p < price);
        return { count: below.length, lowest: below.length ? Math.min(...below) : null };
    }

    async function initAssignPrice() {
        const franchiseeSelect = document.getElementById('franchisee');
        const testSelect = document.getElementById('test');
        const testSearch = document.getElementById('testSearch');
        const myPriceInput = document.getElementById('test-price');
        const assignedInput = document.getElementById('base-price');
        const marginInput = document.getElementById('percentage');
        const mrpInput = document.getElementById('final-price');
        const clearSearchBtn = document.getElementById('clearSearch');
        const errorBox = document.getElementById('base-price-error');
        const rangeHint = document.getElementById('price-range-hint');
        const statusBox = document.getElementById('assign-status');
        const detailsBox = document.getElementById('test-details-content');
        const resultsCount = document.getElementById('search-results-count');
        const submitButton = document.getElementById('submitbtn');

        if (!franchiseeSelect || !testSelect || !submitButton) return;

        let allItems = [];
        const itemsByKey = new Map();
        let isSaving = false;

        const selectedItem = () => itemsByKey.get(testSelect.value) || null;

        const showStatus = (type, message) => {
            if (!statusBox) return;
            statusBox.className = `form-status${message ? ` show is-${type}` : ''}`;
            statusBox.innerHTML = message || '';
        };

        const renderEmptyDetails = (text = 'Select a test to view details') => {
            detailsBox.innerHTML = `<div class="no-data">${escapeHtml(text)}</div>`;
        };

        const allowedRangeText = (item) => {
            if (!item) return '';
            const min = item.minPrice !== null ? formatRs(item.minPrice) : 'Rs. 0.01';
            const max = item.mrp > 0 ? formatRs(item.mrp) : 'no MRP limit';
            return `Allowed: ${min} – ${max}`;
        };

        // Returns an error message, or '' when the price follows the chain rules
        const getPriceError = (item, price) => {
            if (!item) return '';
            const floorLabel = item.isRoot ? "this user's parent's price" : 'your own price';
            if (item.minPrice !== null && item.mrp > 0 && item.minPrice > item.mrp) {
                return item.isRoot
                    ? `This user's parent pays ${formatRs(item.minPrice)}, above the MRP (${formatRs(item.mrp)}). Correct the parent's price first.`
                    : `Your own price (${formatRs(item.minPrice)}) is above the MRP (${formatRs(item.mrp)}). Ask your parent to correct it before assigning.`;
            }
            if (price === null) return 'Enter the price to assign.';
            if (price <= 0) return 'Assigned price must be more than 0.';
            if (item.mrp > 0 && price > item.mrp) {
                return `Assigned price cannot be more than the MRP (${formatRs(item.mrp)}).`;
            }
            if (item.minPrice !== null && price < item.minPrice) {
                return `Assigned price cannot be less than ${floorLabel} (${formatRs(item.minPrice)}).`;
            }
            return '';
        };

        const selectedUserName = () => {
            const option = franchiseeSelect.options[franchiseeSelect.selectedIndex];
            return franchiseeSelect.value && option ? option.textContent : 'This user';
        };

        const downlineWarningText = (item, price) => {
            const { count, lowest } = downlineBelow(item, price);
            if (!count) return '';
            return `${selectedUserName()} gives this to ${count} of its own user(s) for less (lowest ${formatRs(lowest)}). ` +
                `Saving will raise their price to ${formatRs(price)} too.`;
        };

        const validate = ({ showEmpty = false } = {}) => {
            const item = selectedItem();
            const price = toMoney(assignedInput.value);
            const message = item && (price !== null || showEmpty) ? getPriceError(item, price) : '';

            errorBox.textContent = message;
            errorBox.classList.toggle('show', Boolean(message));
            assignedInput.style.borderColor = message ? '#e74c3c' : '';
            if (rangeHint) {
                const warning = !message ? downlineWarningText(item, price) : '';
                rangeHint.textContent = warning ? `⚠ ${warning}` : allowedRangeText(item);
                rangeHint.classList.toggle('is-warning', Boolean(warning));
            }
            submitButton.disabled = isSaving || !item || !franchiseeSelect.value || price === null || Boolean(getPriceError(item, price));
            return !message;
        };

        const renderDetails = () => {
            const item = selectedItem();
            if (!item) {
                renderEmptyDetails();
                return;
            }
            const franchiseeOption = franchiseeSelect.options[franchiseeSelect.selectedIndex];
            const price = toMoney(assignedInput.value);
            const margin = price !== null && item.ownPrice !== null ? toMoney(price - item.ownPrice) : null;
            const lowestDownline = item.downlinePrices.length ? Math.min(...item.downlinePrices) : null;
            const currentBelowFloor = item.childPrice !== null && item.minPrice !== null && item.childPrice < item.minPrice;

            detailsBox.innerHTML = `
                <div class="test-detail">
                    <span class="item-type-badge">${escapeHtml(item.typeLabel)}</span>
                    <div class="test-name">${escapeHtml(item.name)}</div>
                    <div class="detail-row"><span>MRP</span><strong>${formatRs(item.mrp || null)}</strong></div>
                    <div class="detail-row"><span>My price</span><strong>${formatRs(item.ownPrice)}</strong></div>
                    <div class="detail-row"><span>Allowed to assign</span><strong>${escapeHtml(allowedRangeText(item).replace('Allowed: ', ''))}</strong></div>
                </div>
                <div class="test-detail">
                    <div class="franchisee-badge">${escapeHtml(franchiseeOption ? franchiseeOption.textContent : 'N/A')}</div>
                    <div class="detail-row"><span>Current assigned price</span><strong class="${currentBelowFloor ? 'is-bad' : ''}">${item.childPrice !== null ? formatRs(item.childPrice) : 'Not set'}</strong></div>
                    <div class="detail-row"><span>New assigned price</span><strong>${price !== null ? formatRs(price) : '—'}</strong></div>
                    <div class="detail-row"><span>My earning per booking</span><strong class="${margin !== null && margin < 0 ? 'is-bad' : 'is-good'}">${margin !== null ? formatRs(margin) : '—'}</strong></div>
                    <div class="detail-row"><span>Its own users pay from</span><strong>${lowestDownline !== null ? `${formatRs(lowestDownline)} (${item.downlinePrices.length} user${item.downlinePrices.length === 1 ? '' : 's'})` : '—'}</strong></div>
                </div>
                ${currentBelowFloor ? `<div class="detail-note is-bad">The current price is below ${item.isRoot ? "its parent's price" : 'your own price'} (${formatRs(item.minPrice)}). Set it to ${formatRs(item.minPrice)} or more and save.</div>` : ''}
            `;
        };

        const resetPriceFields = () => {
            myPriceInput.value = '';
            assignedInput.value = '';
            marginInput.value = '';
            mrpInput.value = '';
            assignedInput.removeAttribute('min');
            assignedInput.removeAttribute('max');
            assignedInput.placeholder = '0.00';
            if (rangeHint) {
                rangeHint.textContent = '';
                rangeHint.classList.remove('is-warning');
            }
            errorBox.textContent = '';
            errorBox.classList.remove('show');
            assignedInput.style.borderColor = '';
        };

        const syncMarginFromPrice = () => {
            const item = selectedItem();
            const price = toMoney(assignedInput.value);
            if (item && price !== null && item.ownPrice > 0) {
                marginInput.value = (((price - item.ownPrice) / item.ownPrice) * 100).toFixed(2);
            } else if (price === null) {
                marginInput.value = '';
            }
        };

        const fillItemFields = () => {
            const item = selectedItem();
            showStatus('', '');
            if (!item) {
                resetPriceFields();
                renderEmptyDetails();
                validate();
                return;
            }

            myPriceInput.value = item.ownPrice !== null ? item.ownPrice.toFixed(2) : '';
            mrpInput.value = item.mrp > 0 ? item.mrp.toFixed(2) : '';
            assignedInput.value = item.childPrice !== null ? item.childPrice.toFixed(2) : '';
            if (item.minPrice !== null) assignedInput.min = String(item.minPrice);
            else assignedInput.removeAttribute('min');
            if (item.mrp > 0) assignedInput.max = String(item.mrp);
            else assignedInput.removeAttribute('max');
            assignedInput.placeholder = item.minPrice !== null ? item.minPrice.toFixed(2) : '0.00';

            syncMarginFromPrice();
            validate();
            renderDetails();
        };

        const populateItems = (items) => {
            const previous = testSelect.value;
            testSelect.innerHTML = `<option value="">${items.length ? 'Select Test' : 'No tests found'}</option>`;
            items.forEach((item) => {
                const option = document.createElement('option');
                option.value = item.key;
                option.textContent = `${item.name} (${item.typeLabel})`;
                testSelect.appendChild(option);
            });
            if (previous && items.some((item) => item.key === previous)) testSelect.value = previous;
            if (resultsCount) resultsCount.textContent = items.length ? `${items.length} item(s) found` : 'No tests found';
        };

        const applySearch = () => {
            const term = (testSearch?.value || '').toLowerCase().trim();
            if (!term) {
                populateItems(allItems);
                return;
            }
            const filtered = allItems
                .filter((item) => item.name.toLowerCase().includes(term))
                .sort((a, b) => {
                    const an = a.name.toLowerCase();
                    const bn = b.name.toLowerCase();
                    if (an === term && bn !== term) return -1;
                    if (bn === term && an !== term) return 1;
                    if (an.startsWith(term) && !bn.startsWith(term)) return -1;
                    if (bn.startsWith(term) && !an.startsWith(term)) return 1;
                    return an.localeCompare(bn);
                });
            populateItems(filtered);
            if (filtered.length === 1 && testSelect.value !== filtered[0].key) {
                testSelect.value = filtered[0].key;
                fillItemFields();
            }
        };

        const loadItems = async (franchiseeId) => {
            testSelect.innerHTML = '<option value="">Loading tests...</option>';
            testSelect.disabled = true;
            try {
                const responses = await Promise.all(ITEM_SOURCES.map((source) =>
                    fetch(`${BASE_URL}/api/v1/user/${source.endpoint}?userId=${encodeURIComponent(userId)}&oldId=${encodeURIComponent(franchiseeId)}`, { method: 'POST' })
                ));
                if (responses.some((r) => !r.ok)) throw new Error('Failed to load tests');
                const payloads = await Promise.all(responses.map((r) => r.json()));

                allItems = [];
                itemsByKey.clear();
                payloads.forEach((rows, index) => {
                    (Array.isArray(rows) ? rows : []).forEach((row) => {
                        const item = toItem(row, ITEM_SOURCES[index]);
                        if (item && !itemsByKey.has(item.key)) {
                            itemsByKey.set(item.key, item);
                            allItems.push(item);
                        }
                    });
                });
                allItems.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
                applySearch();
                if (testSearch) testSearch.focus();
            } catch (error) {
                console.error('Error fetching tests:', error);
                allItems = [];
                itemsByKey.clear();
                testSelect.innerHTML = '<option value="">Error loading tests</option>';
                showStatus('error', 'Failed to load tests. Please try again.');
            } finally {
                testSelect.disabled = false;
            }
        };

        // Users created under this account
        try {
            const response = await fetch(`${BASE_URL}/api/v1/user/get-super-franchisee?userId=${encodeURIComponent(userId)}`);
            const data = await response.json().catch(() => ({}));
            const users = Array.isArray(data?.message) ? data.message : (Array.isArray(data?.data) ? data.data : []);
            users.forEach((user) => {
                const option = document.createElement('option');
                option.value = user._id;
                option.textContent = `${user.username}/${user.fullName}`;
                franchiseeSelect.appendChild(option);
            });
            if (!users.length) {
                franchiseeSelect.options[0].textContent = 'No users found under your account';
            }
        } catch (error) {
            console.error('Error fetching franchisees:', error);
            showStatus('error', 'Failed to load franchisees. Please refresh the page.');
        }

        franchiseeSelect.addEventListener('change', async () => {
            resetPriceFields();
            renderEmptyDetails();
            showStatus('', '');
            if (testSearch) testSearch.value = '';
            allItems = [];
            itemsByKey.clear();

            if (!franchiseeSelect.value) {
                testSelect.innerHTML = '<option value="">First select franchisee</option>';
                if (resultsCount) resultsCount.textContent = '';
                validate();
                return;
            }
            await loadItems(franchiseeSelect.value);
            validate();
        });

        testSearch?.addEventListener('input', applySearch);

        clearSearchBtn?.addEventListener('click', () => {
            if (!testSearch) return;
            testSearch.value = '';
            populateItems(allItems);
            testSelect.value = '';
            fillItemFields();
        });

        testSelect.addEventListener('change', fillItemFields);

        assignedInput.addEventListener('input', () => {
            syncMarginFromPrice();
            validate();
            renderDetails();
        });

        marginInput.addEventListener('input', () => {
            const item = selectedItem();
            const margin = toMoney(marginInput.value);
            if (item && item.ownPrice > 0 && margin !== null) {
                assignedInput.value = (item.ownPrice + (item.ownPrice * margin) / 100).toFixed(2);
            }
            validate();
            renderDetails();
        });

        submitButton.addEventListener('click', async () => {
            const item = selectedItem();
            const franchiseeId = franchiseeSelect.value;
            const price = toMoney(assignedInput.value);

            if (!franchiseeId || !item) {
                showStatus('error', 'Select a franchisee and a test first.');
                return;
            }
            const priceError = getPriceError(item, price);
            if (priceError) {
                validate({ showEmpty: true });
                showStatus('error', escapeHtml(priceError));
                return;
            }

            // Raising this user above what its own users pay raises them too: ask first
            const warning = downlineWarningText(item, price);
            if (warning && !window.confirm(`${warning}\n\nAssign ${formatRs(price)} and raise them?`)) {
                showStatus('warning', 'Not saved. Keep the price at the lowest price its users pay, or confirm the raise.');
                return;
            }

            const payload = {
                testId: item.id,
                testType: item.type,
                franchiseeId,
                assignedBy: userId,
                price,
                finalPrice: item.mrp,
                commissionRate: toMoney(marginInput.value) || 0,
                raiseChildren: Boolean(warning),
                tat: document.getElementById('TAT')?.value || '',
                remarks: document.getElementById('remarks')?.value || '',
            };

            isSaving = true;
            validate();
            const originalLabel = submitButton.textContent;
            submitButton.textContent = 'Saving...';
            showStatus('', '');

            const send = async (body) => {
                const response = await fetch(`${BASE_URL}/api/v1/user/assignPrice`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(body),
                });
                return { response, data: await response.json().catch(() => ({})) };
            };

            try {
                let { response, data } = await send(payload);

                // Someone below got a price in the meantime: the server names it, the user decides
                if (response.status === 409 && data.code === 'DOWNLINE_PRICE_BELOW' && !payload.raiseChildren) {
                    if (!window.confirm(`${data.message}\n\nRaise them and assign ${formatRs(price)}?`)) {
                        showStatus('warning', escapeHtml(data.message));
                        return;
                    }
                    payload.raiseChildren = true;
                    ({ response, data } = await send(payload));
                }

                if (!response.ok || data.success === false) {
                    showStatus('error', escapeHtml(data.message || 'Failed to assign price. Please try again.'));
                    return;
                }

                // Keep the franchisee and the list; reflect the saved price (and any raised users)
                item.childPrice = price;
                if (payload.raiseChildren) item.downlinePrices = item.downlinePrices.map((p) => (p < price ? price : p));
                renderDetails();
                validate();
                showStatus(
                    data.warning ? 'warning' : 'success',
                    `${escapeHtml(data.message || 'Price assigned successfully.')}${data.warning ? `<br>${escapeHtml(data.warning)}` : ''}`
                );
            } catch (error) {
                console.error('Error assigning price:', error);
                showStatus('error', 'Failed to assign price. Please check your connection and try again.');
            } finally {
                isSaving = false;
                submitButton.textContent = originalLabel;
                validate();
            }
        });

        validate();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initAssignPrice);
    } else {
        initAssignPrice();
    }
}
stri();
