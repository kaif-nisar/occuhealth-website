(function initTransferPricingPage() {
    const ROOT_ID = 'tp-root';

    const MODE_LABELS = {
        pct_source: '% on Source Price',
        pct_commission: '±% Commission Points',
        fixed_margin_pct: 'Margin % on My Price',
        amount_source: '₹ Diff on Source Price',
    };

    const ROLE_LABELS = {
        superFranchisee: 'Super Franchisee',
        franchisee: 'Franchisee',
        subFranchisee: 'Sub Franchisee',
    };

    const round2 = (value) => {
        const n = Number(value);
        return Number.isFinite(n) ? Math.round((n + Number.EPSILON) * 100) / 100 : null;
    };

    const toNum = (value) => {
        if (value === null || value === undefined || value === '') return null;
        const n = Number(value);
        return Number.isFinite(n) ? n : null;
    };

    const formatRs = (value) => {
        const n = round2(value);
        return n === null ? '—' : `₹${n.toFixed(2)}`;
    };

    const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));

    const getApiBase = () => (typeof BASE_URL !== 'undefined' && BASE_URL ? BASE_URL : window.location.origin);

    const authHeaders = (extra = {}) => {
        const headers = { ...extra };
        const token = localStorage.getItem('token') || localStorage.getItem('accessToken');
        if (token) headers.Authorization = `Bearer ${token}`;
        return headers;
    };

    async function apiFetch(path, options = {}) {
        const response = await fetch(`${getApiBase()}${path}`, {
            credentials: 'include',
            ...options,
            headers: authHeaders(options.headers || {}),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || data.success === false) {
            const err = new Error(data.message || `Request failed (${response.status})`);
            err.status = response.status;
            err.data = data;
            throw err;
        }
        return data;
    }

    async function waitForPageAuth() {
        if (typeof window.waitForUserData === 'function') {
            try { await window.waitForUserData(); } catch (_) {}
            return;
        }
        for (let i = 0; i < 20; i++) {
            if ((typeof userId !== 'undefined' && userId) || window.userId || window.AppState?.userId) return;
            await new Promise((r) => setTimeout(r, 80));
        }
    }

    async function start() {
        const root = document.getElementById(ROOT_ID);
        if (!root) return;

        await waitForPageAuth();

        const els = {
            loader: document.getElementById('tp-loader'),
            loaderMsg: document.getElementById('tp-loader-msg'),
            banner: document.getElementById('tp-banner'),
            bannerIcon: document.getElementById('tp-banner-icon'),
            bannerMsg: document.getElementById('tp-banner-msg'),
            bannerClose: document.getElementById('tp-banner-close'),
            hdrSourceCount: document.getElementById('tp-hdr-source-count'),
            hdrTargetCount: document.getElementById('tp-hdr-target-count'),
            refreshBtn: document.getElementById('tp-refresh-btn'),
            sourceSearch: document.getElementById('tp-source-search'),
            sourceSelect: document.getElementById('tp-source-select'),
            sourceSummary: document.getElementById('tp-source-summary'),
            targetSearch: document.getElementById('tp-target-search'),
            targetFilterChips: document.getElementById('tp-target-filter-chips'),
            targetPicker: document.getElementById('tp-target-picker'),
            selectAllNewBtn: document.getElementById('tp-select-all-new'),
            clearTargetsBtn: document.getElementById('tp-clear-targets'),
            targetsConfigCard: document.getElementById('tp-targets-config-card'),
            batchBar: document.getElementById('tp-batch-bar'),
            batchMode: document.getElementById('tp-batch-mode'),
            batchAmount: document.getElementById('tp-batch-amount'),
            batchApplyBtn: document.getElementById('tp-batch-apply'),
            targetRows: document.getElementById('tp-target-rows'),
            previewCard: document.getElementById('tp-preview-card'),
            previewTargetLabel: document.getElementById('tp-preview-target-label'),
            previewTargetTabs: document.getElementById('tp-preview-target-tabs'),
            itemSearch: document.getElementById('tp-item-search'),
            itemTypeChips: document.getElementById('tp-item-type-chips'),
            itemStatusFilter: document.getElementById('tp-item-status-filter'),
            includeAllBtn: document.getElementById('tp-include-all-btn'),
            excludeAllBtn: document.getElementById('tp-exclude-all-btn'),
            resetManualBtn: document.getElementById('tp-reset-manual-btn'),
            rowsPerPage: document.getElementById('tp-rows-per-page'),
            checkPage: document.getElementById('tp-check-page'),
            previewTbody: document.getElementById('tp-preview-tbody'),
            pageInfo: document.getElementById('tp-page-info'),
            pageControls: document.getElementById('tp-page-controls'),
            actionBar: document.getElementById('tp-action-bar'),
            actionSummary: document.getElementById('tp-action-summary'),
            submitBtn: document.getElementById('tp-submit-btn'),
            confirmModal: document.getElementById('tp-confirm-modal'),
            modalBody: document.getElementById('tp-modal-body'),
            modalClose: document.getElementById('tp-modal-close'),
            modalCancel: document.getElementById('tp-modal-cancel'),
            modalConfirm: document.getElementById('tp-modal-confirm'),
        };

        const state = {
            isLabAdmin: false,
            franchisees: [],
            franchiseeById: new Map(),
            sourceId: '',
            sourceUser: null,
            sourceItems: [],
            totalCatalogCount: 0,
            targetFilter: 'all',
            selectedTargets: new Map(), // targetId -> targetConfig
            targetStates: new Map(),    // targetId -> server state
            activePreviewTargetId: '',
            itemTypeFilter: 'all',
            itemStatusFilter: 'all',
            itemSearchTerm: '',
            currentPage: 1,
            rowsPerPage: 50,
            isSaving: false,
        };

        const showLoader = (msg = 'Loading...') => {
            els.loaderMsg.textContent = msg;
            els.loader.classList.add('show');
        };

        const hideLoader = () => {
            els.loader.classList.remove('show');
        };

        const showBanner = (type, html) => {
            if (!html) {
                els.banner.className = 'tp-banner';
                els.bannerMsg.innerHTML = '';
                return;
            }
            const iconMap = {
                success: 'fa-check-circle',
                warn: 'fa-exclamation-triangle',
                error: 'fa-times-circle',
                info: 'fa-info-circle',
            };
            els.banner.className = `tp-banner show is-${type}`;
            els.bannerIcon.className = `fas ${iconMap[type] || 'fa-info-circle'}`;
            els.bannerMsg.innerHTML = html;
        };

        els.bannerClose.addEventListener('click', () => showBanner('', ''));

        const formatFranchiseeOption = (u) => {
            const roleLabel = ROLE_LABELS[u.role] || u.role;
            const loc = [u.city, u.state].filter(Boolean).join(', ');
            const countText = u.counts?.total ? `${u.counts.total} prices` : 'New (0 prices)';
            return `${u.username} — ${u.fullName} [${roleLabel}] · ${countText}${loc ? ` (${loc})` : ''}`;
        };

        // ─── Core Pricing Evaluation for (Target, Source Item) ──────────────
        function getFloorAndBase(targetState, item) {
            const ownPrice = item.actorOwnPrice; // for admin: labBasePrice; for non-admin: actor's price or null
            const serverFloor = targetState?.floorPrices?.[item.key];
            let minPrice = serverFloor !== undefined && serverFloor !== null
                ? round2(serverFloor)
                : (item.isChainRoot ? null : ownPrice);
            if (!item.isChainRoot && ownPrice !== null && (minPrice === null || minPrice < ownPrice)) {
                minPrice = ownPrice;
            }
            const rateBase = ownPrice !== null && ownPrice > 0
                ? ownPrice
                : (minPrice !== null && minPrice > 0 ? minPrice : null);
            return { ownPrice, minPrice, rateBase };
        }

        function evaluateRow(targetCfg, item) {
            const tState = state.targetStates.get(targetCfg.targetId) || {
                existingPrices: {},
                floorPrices: {},
                downlineStats: {},
            };
            const override = targetCfg.overrides.get(item.key) || {};
            const { ownPrice, minPrice, rateBase } = getFloorAndBase(tState, item);
            const mrp = item.mrp || 0;
            const targetCurrent = toNum(tState.existingPrices?.[item.key]);
            const downline = tState.downlineStats?.[item.key] || null;
            const included = override.included !== false;
            const isManual = override.manualPrice !== undefined;

            // Unassignable because actor doesn't own the item
            if (!item.isChainRoot && ownPrice === null) {
                return {
                    item, included, isManual, ownPrice, minPrice, rateBase, mrp,
                    targetCurrent, downline,
                    rawPrice: null, finalPrice: null,
                    status: 'unassignable', statusLabel: 'Not in your list',
                    reason: 'This item is not assigned to your account.',
                    willSave: false, isOverwrite: false, isAdjusted: false,
                    raisesDownline: false, isError: false,
                };
            }

            if (minPrice !== null && mrp > 0 && minPrice > mrp) {
                return {
                    item, included, isManual, ownPrice, minPrice, rateBase, mrp,
                    targetCurrent, downline,
                    rawPrice: null, finalPrice: null,
                    status: 'error', statusLabel: 'Parent > MRP',
                    reason: `Parent floor (${formatRs(minPrice)}) exceeds MRP (${formatRs(mrp)}).`,
                    willSave: false, isOverwrite: false, isAdjusted: false,
                    raisesDownline: false, isError: true,
                };
            }

            if (!included) {
                return {
                    item, included: false, isManual, ownPrice, minPrice, rateBase, mrp,
                    targetCurrent, downline,
                    rawPrice: null, finalPrice: null,
                    status: 'excluded', statusLabel: 'Excluded',
                    reason: 'Excluded by user.',
                    willSave: false, isOverwrite: false, isAdjusted: false,
                    raisesDownline: false, isError: false,
                };
            }

            if (targetCurrent !== null && !targetCfg.overwriteExisting) {
                return {
                    item, included: true, isManual, ownPrice, minPrice, rateBase, mrp,
                    targetCurrent, downline,
                    rawPrice: targetCurrent, finalPrice: targetCurrent,
                    status: 'kept_existing', statusLabel: 'Kept Existing',
                    reason: `Existing price ${formatRs(targetCurrent)} kept (overwrite off).`,
                    willSave: false, isOverwrite: false, isAdjusted: false,
                    raisesDownline: false, isError: false,
                };
            }

            let rawPrice = null;
            let formulaError = '';
            const amt = Number.isFinite(targetCfg.amount) ? targetCfg.amount : 0;

            if (isManual) {
                rawPrice = override.manualPrice;
            } else if (targetCfg.mode === 'pct_source') {
                rawPrice = round2(item.sourcePrice * (1 + amt / 100));
            } else if (targetCfg.mode === 'amount_source') {
                rawPrice = round2(item.sourcePrice + amt);
            } else if (targetCfg.mode === 'pct_commission') {
                if (amt === 0) {
                    rawPrice = item.sourcePrice;
                } else if (rateBase !== null && rateBase > 0) {
                    const sourceRate = ((item.sourcePrice - rateBase) / rateBase) * 100;
                    rawPrice = round2(rateBase * (1 + (sourceRate + amt) / 100));
                } else {
                    formulaError = 'My Price is ₹0 — use "% on Source Price" or enter price manually.';
                }
            } else if (targetCfg.mode === 'fixed_margin_pct') {
                if (rateBase !== null && rateBase > 0) {
                    rawPrice = round2(rateBase * (1 + amt / 100));
                } else {
                    formulaError = 'My Price is ₹0 — enter New Price manually.';
                }
            }

            if (formulaError) {
                return {
                    item, included, isManual, ownPrice, minPrice, rateBase, mrp,
                    targetCurrent, downline,
                    rawPrice: null, finalPrice: null,
                    status: 'error', statusLabel: 'Needs Price',
                    reason: formulaError,
                    willSave: false, isOverwrite: false, isAdjusted: false,
                    raisesDownline: false, isError: true,
                };
            }

            let finalPrice = rawPrice;
            let adjustedReason = '';
            let isAdjusted = false;

            if (!isManual && targetCfg.rangePolicy === 'clamp' && Number.isFinite(finalPrice)) {
                if (mrp > 0 && finalPrice > mrp) {
                    finalPrice = mrp;
                    isAdjusted = true;
                    adjustedReason = `Capped at MRP (${formatRs(mrp)})`;
                }
                if (minPrice !== null && finalPrice < minPrice) {
                    finalPrice = minPrice;
                    isAdjusted = true;
                    adjustedReason = `Raised to floor (${formatRs(minPrice)})`;
                }
            }

            // Chain validation check
            let ruleError = '';
            if (!Number.isFinite(finalPrice) || finalPrice <= 0) {
                ruleError = 'Price must be greater than ₹0.';
            } else if (mrp > 0 && finalPrice > mrp) {
                ruleError = `Exceeds MRP (${formatRs(mrp)}).`;
            } else if (minPrice !== null && finalPrice < minPrice) {
                ruleError = `Below allowed minimum (${formatRs(minPrice)}).`;
            }

            if (ruleError) {
                const isSkipped = !isManual && targetCfg.rangePolicy === 'skip';
                return {
                    item, included, isManual, ownPrice, minPrice, rateBase, mrp,
                    targetCurrent, downline,
                    rawPrice, finalPrice,
                    status: isSkipped ? 'skipped_range' : 'error',
                    statusLabel: isSkipped ? 'Skipped (Range)' : 'Invalid Price',
                    reason: ruleError,
                    willSave: false, isOverwrite: false, isAdjusted: false,
                    raisesDownline: false, isError: !isSkipped,
                };
            }

            const isOverwrite = targetCurrent !== null && round2(targetCurrent) !== finalPrice;
            const isUnchanged = targetCurrent !== null && round2(targetCurrent) === finalPrice;
            const raisesDownline = Boolean(downline && finalPrice > downline.lowest + 0.001);

            let status = 'new';
            let statusLabel = 'New';
            if (isOverwrite) { status = 'overwrite'; statusLabel = 'Overwrite'; }
            else if (isUnchanged) { status = 'unchanged'; statusLabel = 'Same Price'; }
            if (isManual) statusLabel = isOverwrite ? 'Manual · Overwrite' : 'Manual';
            else if (isAdjusted) statusLabel = isOverwrite ? 'Overwrite · Adjusted' : 'Adjusted';

            return {
                item, included, isManual, ownPrice, minPrice, rateBase, mrp,
                targetCurrent, downline,
                rawPrice, finalPrice,
                status, statusLabel,
                reason: adjustedReason || (raisesDownline ? `Raises ${downline.count} downline user(s) from ${formatRs(downline.lowest)}` : ''),
                willSave: true,
                isOverwrite,
                isUnchanged,
                isAdjusted,
                raisesDownline,
                isError: false,
            };
        }

        function summarizeTarget(targetCfg) {
            const rows = state.sourceItems.map((item) => evaluateRow(targetCfg, item));
            let newCount = 0;
            let overwriteCount = 0;
            let unchangedCount = 0;
            let keptExistingCount = 0;
            let adjustedCount = 0;
            let downlineRaiseCount = 0;
            let skippedCount = 0;
            let errorCount = 0;
            let manualCount = 0;

            for (const r of rows) {
                if (r.isManual) manualCount += 1;
                if (r.isAdjusted) adjustedCount += 1;
                if (r.raisesDownline) downlineRaiseCount += 1;
                if (r.status === 'new') newCount += 1;
                else if (r.status === 'overwrite') overwriteCount += 1;
                else if (r.status === 'unchanged') unchangedCount += 1;
                else if (r.status === 'kept_existing') keptExistingCount += 1;
                else if (r.isError) errorCount += 1;
                else skippedCount += 1;
            }

            const toSaveRows = rows.filter((r) => r.willSave);
            return {
                rows,
                toSaveRows,
                toSaveCount: toSaveRows.length,
                newCount,
                overwriteCount,
                unchangedCount,
                keptExistingCount,
                adjustedCount,
                downlineRaiseCount,
                skippedCount,
                errorCount,
                manualCount,
            };
        }

        // ─── Render Source Selector & Summary ───────────────────────────────
        function renderSourceDropdown() {
            const term = els.sourceSearch.value.trim().toLowerCase();
            const filtered = state.franchisees.filter((u) => {
                if (!u.canBeSource) return false;
                if (!term) return true;
                return `${u.username} ${u.fullName} ${u.role} ${u.city} ${u.state}`.toLowerCase().includes(term);
            });

            const prev = state.sourceId;
            els.sourceSelect.innerHTML = `<option value="">-- Choose Source Franchisee (${filtered.length}) --</option>`;
            filtered.forEach((u) => {
                const opt = document.createElement('option');
                opt.value = u._id;
                opt.textContent = formatFranchiseeOption(u);
                els.sourceSelect.appendChild(opt);
            });
            if (prev && filtered.some((u) => u._id === prev)) {
                els.sourceSelect.value = prev;
            }
        }

        function renderSourceSummary() {
            els.hdrSourceCount.textContent = String(state.sourceItems.length);
            if (!state.sourceUser) {
                els.sourceSummary.className = 'tp-source-summary is-empty';
                els.sourceSummary.innerHTML = 'Select a source franchisee above to load its assigned prices.';
                return;
            }

            const counts = { test: 0, panel: 0, package: 0 };
            state.sourceItems.forEach((i) => { if (counts[i.type] !== undefined) counts[i.type] += 1; });
            const roleLabel = ROLE_LABELS[state.sourceUser.role] || state.sourceUser.role;

            els.sourceSummary.className = 'tp-source-summary';
            els.sourceSummary.innerHTML = `
                <div class="tp-source-meta">
                    <div>
                        <div class="tp-source-name">${esc(state.sourceUser.username)} — ${esc(state.sourceUser.fullName)}</div>
                        <div style="font-size:11px; color:var(--tp-muted); margin-top:2px;">
                            <span class="tp-badge tp-badge-role">${esc(roleLabel)}</span>
                            <span style="margin-left:6px;">Out of ${state.totalCatalogCount} total lab item(s)</span>
                        </div>
                    </div>
                    ${state.sourceItems.length === 0 ? '<span class="tp-badge tp-badge-warn">No prices assigned</span>' : '<span class="tp-badge tp-badge-new">Ready to copy</span>'}
                </div>
                <div class="tp-count-grid">
                    <div class="tp-count-box"><span class="n">${counts.test}</span><span class="t">Tests</span></div>
                    <div class="tp-count-box"><span class="n">${counts.panel}</span><span class="t">Panels</span></div>
                    <div class="tp-count-box"><span class="n">${counts.package}</span><span class="t">Packages</span></div>
                    <div class="tp-count-box"><span class="n">${state.sourceItems.length}</span><span class="t">Total</span></div>
                </div>
            `;
        }

        // ─── Render Target Picker ───────────────────────────────────────────
        function getFilteredTargetCandidates() {
            const term = els.targetSearch.value.trim().toLowerCase();
            return state.franchisees.filter((u) => {
                if (!u.canBeTarget) return false;
                if (state.targetFilter === 'new' && (u.counts?.total || 0) > 0) return false;
                if (state.targetFilter === 'existing' && (u.counts?.total || 0) === 0) return false;
                if (!term) return true;
                return `${u.username} ${u.fullName} ${u.role} ${u.city} ${u.state} ${u.parentName}`.toLowerCase().includes(term);
            });
        }

        function renderTargetPicker() {
            const list = getFilteredTargetCandidates();
            els.hdrTargetCount.textContent = String(state.selectedTargets.size);

            if (!list.length) {
                els.targetPicker.innerHTML = '<div class="tp-empty">No matching target franchisees found.</div>';
                return;
            }

            els.targetPicker.innerHTML = '';
            list.forEach((u) => {
                const isSource = u._id === state.sourceId;
                const isSelected = state.selectedTargets.has(u._id);
                const roleLabel = ROLE_LABELS[u.role] || u.role;
                const loc = [u.city, u.state].filter(Boolean).join(', ');
                const count = u.counts?.total || 0;

                const row = document.createElement('label');
                row.className = `tp-picker-item${isSelected ? ' is-selected' : ''}${isSource ? ' is-disabled' : ''}`;
                row.innerHTML = `
                    <input type="checkbox" value="${esc(u._id)}" ${isSelected ? 'checked' : ''} ${isSource ? 'disabled' : ''}>
                    <div class="tp-picker-main">
                        <div class="tp-picker-name">
                            <span>${esc(u.username)} — ${esc(u.fullName)}</span>
                            <span class="tp-badge tp-badge-role">${esc(roleLabel)}</span>
                        </div>
                        <div class="tp-picker-sub">
                            Under: ${esc(u.parentName || 'Lab Admin')}${loc ? ` · ${esc(loc)}` : ''}
                        </div>
                    </div>
                    <div>
                        ${isSource
                            ? '<span class="tp-badge tp-badge-muted">Source</span>'
                            : (count > 0
                                ? `<span class="tp-badge tp-badge-warn">⚠️ ${count} ${count === 1 ? 'price' : 'prices'}</span>`
                                : '<span class="tp-badge tp-badge-new">New · 0 prices</span>')}
                    </div>
                `;

                const cb = row.querySelector('input[type="checkbox"]');
                cb.addEventListener('change', () => toggleTargetSelection(u._id, cb.checked));
                els.targetPicker.appendChild(row);
            });
        }

        async function toggleTargetSelection(targetId, shouldSelect) {
            if (targetId === state.sourceId) return;

            if (shouldSelect) {
                if (!state.selectedTargets.has(targetId)) {
                    state.selectedTargets.set(targetId, {
                        targetId,
                        mode: 'pct_source',
                        amount: 0,
                        overwriteExisting: true,
                        rangePolicy: 'clamp',
                        overrides: new Map(),
                    });
                }
                if (!state.activePreviewTargetId || !state.selectedTargets.has(state.activePreviewTargetId)) {
                    state.activePreviewTargetId = targetId;
                }
                await ensureTargetStatesLoaded([targetId]);
            } else {
                state.selectedTargets.delete(targetId);
                if (state.activePreviewTargetId === targetId) {
                    const first = state.selectedTargets.keys().next();
                    state.activePreviewTargetId = first.done ? '' : first.value;
                    state.currentPage = 1;
                }
            }
            renderAll();
        }

        async function ensureTargetStatesLoaded(targetIds) {
            const missing = targetIds.filter((id) => !state.targetStates.has(id));
            if (!missing.length) return;
            showLoader('Checking target franchisee current prices...');
            try {
                const data = await apiFetch('/api/v1/user/transfer-pricing/target-states', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ targetIds: missing }),
                });
                const targets = data.targets || {};
                Object.entries(targets).forEach(([id, tState]) => {
                    state.targetStates.set(id, tState);
                });
            } catch (err) {
                showBanner('error', esc(err.message));
            } finally {
                hideLoader();
            }
        }

        // ─── Render Step 3: Target Config Rows ──────────────────────────────
        function renderTargetConfigRows() {
            const count = state.selectedTargets.size;
            els.targetsConfigCard.style.display = count > 0 ? 'block' : 'none';
            els.batchBar.classList.toggle('show', count >= 2);
            if (!count) {
                els.targetRows.innerHTML = '';
                return;
            }

            els.targetRows.innerHTML = '';
            state.selectedTargets.forEach((cfg) => {
                const u = state.franchiseeById.get(cfg.targetId) || {};
                const tState = state.targetStates.get(cfg.targetId);
                const existingTotal = tState ? tState.existingCount : (u.counts?.total || 0);
                const sum = summarizeTarget(cfg);
                const isActive = cfg.targetId === state.activePreviewTargetId;
                const roleLabel = ROLE_LABELS[u.role] || u.role || 'Franchisee';
                const overlapCount = state.sourceItems.reduce(
                    (n, item) => n + (tState && tState.existingPrices && tState.existingPrices[item.key] !== undefined ? 1 : 0),
                    0
                );

                const row = document.createElement('div');
                row.className = `tp-target-row${isActive ? ' is-active-preview' : ''}`;
                row.innerHTML = `
                    <div class="tp-target-row-top">
                        <div>
                            <div class="tp-picker-name">
                                <span>${esc(u.username || cfg.targetId)} — ${esc(u.fullName || '')}</span>
                                <span class="tp-badge tp-badge-role">${esc(roleLabel)}</span>
                            </div>
                            <div class="tp-picker-sub" style="margin-top:4px;">
                                Under: ${esc(u.parentName || 'Lab Admin')}
                                ${existingTotal > 0
                                    ? `<div style="margin-top:6px;"><span class="tp-badge tp-badge-warn">⚠️ ${existingTotal} price(s) already assigned (${overlapCount} match source)</span></div>`
                                    : `<div style="margin-top:6px;"><span class="tp-badge tp-badge-new">✓ New Franchisee (0 prices)</span></div>`}
                            </div>
                        </div>

                        <div>
                            <label class="tp-label">Commission / Price Adjustment</label>
                            <div class="tp-adj-controls">
                                <select class="tp-select tp-row-mode">
                                    <option value="pct_source" ${cfg.mode === 'pct_source' ? 'selected' : ''}>% on Source Price (±%)</option>
                                    <option value="pct_commission" ${cfg.mode === 'pct_commission' ? 'selected' : ''}>±% Commission Points</option>
                                    <option value="fixed_margin_pct" ${cfg.mode === 'fixed_margin_pct' ? 'selected' : ''}>Set Margin % on My Price</option>
                                    <option value="amount_source" ${cfg.mode === 'amount_source' ? 'selected' : ''}>₹ Diff on Source (±₹)</option>
                                </select>
                                <input type="number" class="tp-input tp-adj-val" step="0.01" value="${esc(cfg.amount)}" placeholder="0">
                            </div>
                            <div class="tp-preset-row">
                                <button type="button" class="tp-preset-btn" data-mode="pct_source" data-val="0">0% Exact</button>
                                <button type="button" class="tp-preset-btn" data-mode="pct_source" data-val="5">+5%</button>
                                <button type="button" class="tp-preset-btn" data-mode="pct_source" data-val="-5">-5%</button>
                                <button type="button" class="tp-preset-btn" data-mode="pct_source" data-val="2">+2%</button>
                                <button type="button" class="tp-preset-btn" data-mode="pct_source" data-val="-2">-2%</button>
                                <button type="button" class="tp-preset-btn" data-mode="fixed_margin_pct" data-val="0" title="Set 0% commission (assign at My Price)">0% Comm</button>
                            </div>
                        </div>

                        <div>
                            <label class="tp-label">Overwrite &amp; Limit Rules</label>
                            <div style="display:flex; flex-direction:column; gap:6px;">
                                <select class="tp-select tp-row-overwrite" style="padding:7px 10px; font-size:12px;">
                                    <option value="overwrite" ${cfg.overwriteExisting ? 'selected' : ''}>Overwrite existing (with warning)</option>
                                    <option value="skip" ${!cfg.overwriteExisting ? 'selected' : ''}>Only assign missing (keep existing)</option>
                                </select>
                                <select class="tp-select tp-row-range" style="padding:7px 10px; font-size:12px;">
                                    <option value="clamp" ${cfg.rangePolicy === 'clamp' ? 'selected' : ''}>Auto-cap to MRP / Min Floor</option>
                                    <option value="skip" ${cfg.rangePolicy === 'skip' ? 'selected' : ''}>Skip out-of-range items</option>
                                </select>
                            </div>
                        </div>

                        <div style="display:flex; flex-direction:column; gap:6px; align-items:flex-end;">
                            <button type="button" class="tp-btn tp-btn-sm ${isActive ? 'tp-btn-primary' : 'tp-btn-outline'} tp-row-preview-btn">
                                <i class="fas fa-eye"></i> ${isActive ? 'Previewing' : 'Preview Items'}
                            </button>
                            <button type="button" class="tp-btn tp-btn-sm tp-btn-danger-ghost tp-row-remove-btn">
                                <i class="fas fa-times"></i> Remove
                            </button>
                        </div>
                    </div>

                    <div class="tp-target-row-bottom">
                        <div class="tp-row-metrics">
                            <span class="tp-badge tp-badge-info">To Save: ${sum.toSaveCount}</span>
                            <span class="tp-badge tp-badge-new">New: ${sum.newCount}</span>
                            ${sum.overwriteCount > 0 ? `<span class="tp-badge tp-badge-warn">⚠️ Overwrite: ${sum.overwriteCount}</span>` : ''}
                            ${sum.unchangedCount > 0 ? `<span class="tp-badge tp-badge-muted">Same: ${sum.unchangedCount}</span>` : ''}
                            ${sum.keptExistingCount > 0 ? `<span class="tp-badge tp-badge-muted">Kept: ${sum.keptExistingCount}</span>` : ''}
                            ${sum.adjustedCount > 0 ? `<span class="tp-badge tp-badge-warn">Adjusted to Limit: ${sum.adjustedCount}</span>` : ''}
                            ${sum.downlineRaiseCount > 0 ? `<span class="tp-badge tp-badge-warn">Downline Raises: ${sum.downlineRaiseCount}</span>` : ''}
                            ${sum.manualCount > 0 ? `<span class="tp-badge tp-badge-info">Manual Edits: ${sum.manualCount}</span>` : ''}
                            ${sum.errorCount > 0 ? `<span class="tp-badge tp-badge-danger">Errors: ${sum.errorCount}</span>` : ''}
                        </div>
                        <div style="font-size:11px; color:var(--tp-muted);">
                            ${esc(MODE_LABELS[cfg.mode])}: <strong>${cfg.amount > 0 ? `+${cfg.amount}` : cfg.amount}</strong>
                        </div>
                    </div>
                `;

                const modeSel = row.querySelector('.tp-row-mode');
                const amtInput = row.querySelector('.tp-adj-val');
                const overwriteSel = row.querySelector('.tp-row-overwrite');
                const rangeSel = row.querySelector('.tp-row-range');
                const previewBtn = row.querySelector('.tp-row-preview-btn');
                const removeBtn = row.querySelector('.tp-row-remove-btn');

                modeSel.addEventListener('change', () => {
                    cfg.mode = modeSel.value;
                    renderTargetConfigRows();
                    renderPreview();
                    renderActionBar();
                });

                amtInput.addEventListener('input', () => {
                    const parsed = parseFloat(amtInput.value);
                    cfg.amount = Number.isFinite(parsed) ? parsed : 0;
                    renderTargetConfigSummaryOnly();
                    renderPreview();
                    renderActionBar();
                });

                amtInput.addEventListener('change', () => {
                    renderTargetConfigRows();
                });

                row.querySelectorAll('.tp-preset-btn').forEach((btn) => {
                    btn.addEventListener('click', () => {
                        cfg.mode = btn.dataset.mode;
                        cfg.amount = Number(btn.dataset.val);
                        renderTargetConfigRows();
                        renderPreview();
                        renderActionBar();
                    });
                });

                overwriteSel.addEventListener('change', () => {
                    cfg.overwriteExisting = overwriteSel.value === 'overwrite';
                    renderTargetConfigRows();
                    renderPreview();
                    renderActionBar();
                });

                rangeSel.addEventListener('change', () => {
                    cfg.rangePolicy = rangeSel.value;
                    renderTargetConfigRows();
                    renderPreview();
                    renderActionBar();
                });

                previewBtn.addEventListener('click', () => {
                    state.activePreviewTargetId = cfg.targetId;
                    state.currentPage = 1;
                    renderTargetConfigRows();
                    renderPreview();
                });

                removeBtn.addEventListener('click', () => toggleTargetSelection(cfg.targetId, false));

                els.targetRows.appendChild(row);
            });
        }

        function renderTargetConfigSummaryOnly() {
            const rows = els.targetRows.querySelectorAll('.tp-target-row');
            let idx = 0;
            state.selectedTargets.forEach((cfg) => {
                const row = rows[idx++];
                if (!row) return;
                const sum = summarizeTarget(cfg);
                const metrics = row.querySelector('.tp-row-metrics');
                if (metrics) {
                    metrics.innerHTML = `
                        <span class="tp-badge tp-badge-info">To Save: ${sum.toSaveCount}</span>
                        <span class="tp-badge tp-badge-new">New: ${sum.newCount}</span>
                        ${sum.overwriteCount > 0 ? `<span class="tp-badge tp-badge-warn">⚠️ Overwrite: ${sum.overwriteCount}</span>` : ''}
                        ${sum.unchangedCount > 0 ? `<span class="tp-badge tp-badge-muted">Same: ${sum.unchangedCount}</span>` : ''}
                        ${sum.keptExistingCount > 0 ? `<span class="tp-badge tp-badge-muted">Kept: ${sum.keptExistingCount}</span>` : ''}
                        ${sum.adjustedCount > 0 ? `<span class="tp-badge tp-badge-warn">Adjusted to Limit: ${sum.adjustedCount}</span>` : ''}
                        ${sum.downlineRaiseCount > 0 ? `<span class="tp-badge tp-badge-warn">Downline Raises: ${sum.downlineRaiseCount}</span>` : ''}
                        ${sum.manualCount > 0 ? `<span class="tp-badge tp-badge-info">Manual Edits: ${sum.manualCount}</span>` : ''}
                        ${sum.errorCount > 0 ? `<span class="tp-badge tp-badge-danger">Errors: ${sum.errorCount}</span>` : ''}
                    `;
                }
            });
        }

        // ─── Render Step 4: Preview Table ───────────────────────────────────
        function filterPreviewRows(rows) {
            const term = state.itemSearchTerm.toLowerCase().trim();
            return rows.filter((r) => {
                if (state.itemTypeFilter !== 'all' && r.item.type !== state.itemTypeFilter) return false;
                if (state.itemStatusFilter === 'new' && r.status !== 'new') return false;
                if (state.itemStatusFilter === 'overwrite' && !r.isOverwrite) return false;
                if (state.itemStatusFilter === 'adjusted' && !r.isAdjusted) return false;
                if (state.itemStatusFilter === 'downline' && !r.raisesDownline) return false;
                if (state.itemStatusFilter === 'manual' && !r.isManual) return false;
                if (state.itemStatusFilter === 'skipped' && r.willSave) return false;
                if (term) {
                    const hay = `${r.item.name} ${r.item.shortName} ${r.item.id} ${r.item.typeLabel}`.toLowerCase();
                    if (!hay.includes(term)) return false;
                }
                return true;
            });
        }

        function renderPreview() {
            const hasTargets = state.selectedTargets.size > 0 && state.sourceItems.length > 0;
            els.previewCard.style.display = hasTargets ? 'block' : 'none';
            if (!hasTargets) return;

            const activeCfg = state.selectedTargets.get(state.activePreviewTargetId)
                || state.selectedTargets.values().next().value;
            if (!activeCfg) return;
            state.activePreviewTargetId = activeCfg.targetId;

            const activeUser = state.franchiseeById.get(activeCfg.targetId) || {};
            els.previewTargetLabel.textContent = `${activeUser.username || ''} (${activeUser.fullName || ''})`;

            // Target switcher tabs when multiple targets selected
            els.previewTargetTabs.innerHTML = '';
            if (state.selectedTargets.size > 1) {
                state.selectedTargets.forEach((cfg) => {
                    const u = state.franchiseeById.get(cfg.targetId) || {};
                    const btn = document.createElement('button');
                    btn.type = 'button';
                    btn.className = `tp-chip${cfg.targetId === activeCfg.targetId ? ' is-active' : ''}`;
                    btn.textContent = u.username || cfg.targetId;
                    btn.addEventListener('click', () => {
                        state.activePreviewTargetId = cfg.targetId;
                        state.currentPage = 1;
                        renderTargetConfigRows();
                        renderPreview();
                    });
                    els.previewTargetTabs.appendChild(btn);
                });
            }

            const evaluated = state.sourceItems.map((item) => evaluateRow(activeCfg, item));
            const filtered = filterPreviewRows(evaluated);
            const total = filtered.length;
            const totalPages = Math.max(1, Math.ceil(total / state.rowsPerPage));
            if (state.currentPage > totalPages) state.currentPage = totalPages;

            const start = (state.currentPage - 1) * state.rowsPerPage;
            const end = Math.min(start + state.rowsPerPage, total);
            const pageRows = filtered.slice(start, end);

            els.previewTbody.innerHTML = '';
            if (!pageRows.length) {
                els.previewTbody.innerHTML = '<tr><td colspan="11"><div class="tp-empty">No items match the current filter.</div></td></tr>';
                els.checkPage.checked = false;
                els.pageInfo.textContent = 'Showing 0–0 of 0';
                els.pageControls.innerHTML = '';
                return;
            }

            const allPageIncluded = pageRows.every((r) => r.included);
            els.checkPage.checked = allPageIncluded;

            pageRows.forEach((r, idx) => {
                const { item } = r;
                const tr = document.createElement('tr');
                const rowClasses = [];
                if (!r.included) rowClasses.push('is-row-excluded');
                if (r.isOverwrite) rowClasses.push('is-row-overwrite');
                if (r.isManual) rowClasses.push('is-row-manual');
                if (r.isError) rowClasses.push('is-row-error');
                tr.className = rowClasses.join(' ');

                const sourceRate = r.rateBase && r.rateBase > 0
                    ? round2(((item.sourcePrice - r.rateBase) / r.rateBase) * 100)
                    : null;
                const newRate = r.rateBase && r.rateBase > 0 && Number.isFinite(r.finalPrice)
                    ? round2(((r.finalPrice - r.rateBase) / r.rateBase) * 100)
                    : null;
                const marginRs = r.ownPrice !== null && Number.isFinite(r.finalPrice)
                    ? round2(r.finalPrice - r.ownPrice)
                    : null;

                let statusBadgeClass = 'tp-badge-new';
                if (r.isError) statusBadgeClass = 'tp-badge-danger';
                else if (r.isOverwrite) statusBadgeClass = 'tp-badge-warn';
                else if (!r.willSave) statusBadgeClass = 'tp-badge-muted';
                else if (r.raisesDownline || r.isAdjusted) statusBadgeClass = 'tp-badge-warn';
                else if (r.isManual) statusBadgeClass = 'tp-badge-info';

                const inputClass = r.isError ? 'is-error' : (r.isOverwrite || r.raisesDownline || r.isAdjusted ? 'is-warn' : (r.willSave ? 'is-ok' : ''));
                const editableDisabled = !r.included || r.status === 'unassignable' || r.status === 'kept_existing';

                tr.innerHTML = `
                    <td style="text-align:center;">
                        <input type="checkbox" class="tp-row-include" ${r.included ? 'checked' : ''} ${r.status === 'unassignable' ? 'disabled' : ''}>
                    </td>
                    <td class="tp-mono" style="color:var(--tp-muted); font-size:12px;">${start + idx + 1}</td>
                    <td>
                        <div style="font-weight:600; color:var(--tp-text);">${esc(item.name)}</div>
                        <div style="font-size:11px; color:var(--tp-muted); margin-top:2px;">
                            <span class="tp-badge tp-badge-info" style="padding:1px 6px; font-size:10px;">${esc(item.typeLabel)}</span>
                            ${item.shortName ? `<span style="margin-left:5px;">${esc(item.shortName)}</span>` : ''}
                        </div>
                    </td>
                    <td class="tp-mono">${item.mrp > 0 ? formatRs(item.mrp) : '—'}</td>
                    <td class="tp-mono">
                        <div>${formatRs(r.ownPrice)}</div>
                        ${r.minPrice !== null && r.minPrice !== r.ownPrice ? `<div style="font-size:10px; color:var(--tp-muted);">Min: ${formatRs(r.minPrice)}</div>` : ''}
                    </td>
                    <td class="tp-mono">
                        <div>${formatRs(item.sourcePrice)}</div>
                        ${sourceRate !== null ? `<div style="font-size:10px; color:var(--tp-muted);">${sourceRate >= 0 ? '+' : ''}${sourceRate}%</div>` : ''}
                    </td>
                    <td class="tp-mono">
                        ${r.targetCurrent !== null
                            ? `<div>${formatRs(r.targetCurrent)}</div>`
                            : '<span class="tp-badge tp-badge-muted">Not Set</span>'}
                    </td>
                    <td>
                        <input type="number" class="tp-cell-input tp-row-rate-input ${inputClass}" step="0.01"
                            value="${newRate !== null ? newRate : ''}" placeholder="—"
                            ${editableDisabled || !r.rateBase ? 'disabled' : ''}
                            title="${!r.rateBase ? 'Base/My Price is 0 — enter New Price directly' : 'Margin % on My Price (type 0 for My Price)'}">
                    </td>
                    <td>
                        <input type="number" class="tp-cell-input tp-row-price-input ${inputClass}" step="0.01" min="0"
                            value="${Number.isFinite(r.finalPrice) ? r.finalPrice : ''}" placeholder="—"
                            ${editableDisabled ? 'disabled' : ''}>
                    </td>
                    <td class="tp-mono tp-row-margin" style="color:${marginRs !== null && marginRs < 0 ? 'var(--tp-danger)' : 'var(--tp-success)'}; font-weight:600;">
                        ${marginRs !== null ? formatRs(marginRs) : '—'}
                    </td>
                    <td class="tp-row-status">
                        <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                            <span class="tp-badge ${statusBadgeClass}">${esc(r.statusLabel)}</span>
                            ${r.isManual ? '<button type="button" class="tp-preset-btn tp-row-reset-btn" title="Reset to formula">Reset</button>' : ''}
                        </div>
                        ${r.reason ? `<div style="font-size:11px; color:var(--tp-muted); margin-top:3px;">${esc(r.reason)}</div>` : ''}
                    </td>
                `;

                const includeCb = tr.querySelector('.tp-row-include');
                const rateInput = tr.querySelector('.tp-row-rate-input');
                const priceInput = tr.querySelector('.tp-row-price-input');
                const marginCell = tr.querySelector('.tp-row-margin');
                const statusCell = tr.querySelector('.tp-row-status');
                const resetBtn = tr.querySelector('.tp-row-reset-btn');

                const syncRowCellsInPlace = () => {
                    const updated = evaluateRow(activeCfg, item);
                    const nextMargin = updated.ownPrice !== null && Number.isFinite(updated.finalPrice)
                        ? round2(updated.finalPrice - updated.ownPrice)
                        : null;
                    if (marginCell) {
                        marginCell.textContent = nextMargin !== null ? formatRs(nextMargin) : '—';
                        marginCell.style.color = nextMargin !== null && nextMargin < 0 ? 'var(--tp-danger)' : 'var(--tp-success)';
                    }
                    let nextBadge = 'tp-badge-new';
                    if (updated.isError) nextBadge = 'tp-badge-danger';
                    else if (updated.isOverwrite) nextBadge = 'tp-badge-warn';
                    else if (!updated.willSave) nextBadge = 'tp-badge-muted';
                    else if (updated.raisesDownline || updated.isAdjusted) nextBadge = 'tp-badge-warn';
                    else if (updated.isManual) nextBadge = 'tp-badge-info';

                    if (statusCell) {
                        statusCell.innerHTML = `
                            <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                                <span class="tp-badge ${nextBadge}">${esc(updated.statusLabel)}</span>
                                ${updated.isManual ? '<button type="button" class="tp-preset-btn tp-row-reset-btn" title="Reset to formula">Reset</button>' : ''}
                            </div>
                            ${updated.reason ? `<div style="font-size:11px; color:var(--tp-muted); margin-top:3px;">${esc(updated.reason)}</div>` : ''}
                        `;
                        const inlineReset = statusCell.querySelector('.tp-row-reset-btn');
                        if (inlineReset) {
                            inlineReset.addEventListener('click', () => {
                                const prev = activeCfg.overrides.get(item.key);
                                if (prev) {
                                    delete prev.manualPrice;
                                    if (prev.included === undefined || prev.included === true) activeCfg.overrides.delete(item.key);
                                }
                                renderTargetConfigRows();
                                renderPreview();
                                renderActionBar();
                            });
                        }
                    }

                    const nextCls = updated.isError ? 'is-error' : (updated.isOverwrite || updated.raisesDownline || updated.isAdjusted ? 'is-warn' : (updated.willSave ? 'is-ok' : ''));
                    [rateInput, priceInput].forEach((inp) => {
                        inp.classList.remove('is-error', 'is-warn', 'is-ok');
                        if (nextCls) inp.classList.add(nextCls);
                    });
                    tr.classList.toggle('is-row-overwrite', updated.isOverwrite);
                    tr.classList.toggle('is-row-manual', updated.isManual);
                    tr.classList.toggle('is-row-error', updated.isError);
                };

                includeCb.addEventListener('change', () => {
                    const prev = activeCfg.overrides.get(item.key) || {};
                    activeCfg.overrides.set(item.key, { ...prev, included: includeCb.checked });
                    renderTargetConfigSummaryOnly();
                    renderPreview();
                    renderActionBar();
                });

                const applyManualUpdate = (newPriceVal) => {
                    const prev = activeCfg.overrides.get(item.key) || {};
                    activeCfg.overrides.set(item.key, {
                        ...prev,
                        included: true,
                        manualPrice: newPriceVal,
                    });
                    syncRowCellsInPlace();
                    renderTargetConfigSummaryOnly();
                    renderActionBar();
                };

                rateInput.addEventListener('input', () => {
                    if (!r.rateBase) return;
                    const txt = rateInput.value.trim();
                    if (txt === '') {
                        const prev = activeCfg.overrides.get(item.key);
                        if (prev) {
                            delete prev.manualPrice;
                            if (prev.included === undefined || prev.included === true) activeCfg.overrides.delete(item.key);
                        }
                        const reverted = evaluateRow(activeCfg, item);
                        priceInput.value = Number.isFinite(reverted.finalPrice) ? String(reverted.finalPrice) : '';
                        syncRowCellsInPlace();
                        renderTargetConfigSummaryOnly();
                        renderActionBar();
                        return;
                    }
                    const pct = parseFloat(txt);
                    const computed = Number.isFinite(pct) ? round2(r.rateBase * (1 + pct / 100)) : NaN;
                    priceInput.value = Number.isFinite(computed) ? String(computed) : '';
                    applyManualUpdate(computed);
                });

                rateInput.addEventListener('change', () => renderPreview());

                priceInput.addEventListener('input', () => {
                    const txt = priceInput.value.trim();
                    if (txt === '') {
                        const prev = activeCfg.overrides.get(item.key);
                        if (prev) {
                            delete prev.manualPrice;
                            if (prev.included === undefined || prev.included === true) activeCfg.overrides.delete(item.key);
                        }
                        const reverted = evaluateRow(activeCfg, item);
                        rateInput.value = r.rateBase && Number.isFinite(reverted.finalPrice)
                            ? String(round2(((reverted.finalPrice - r.rateBase) / r.rateBase) * 100))
                            : '';
                        syncRowCellsInPlace();
                        renderTargetConfigSummaryOnly();
                        renderActionBar();
                        return;
                    }
                    const p = parseFloat(txt);
                    const rounded = Number.isFinite(p) ? round2(p) : NaN;
                    if (r.rateBase && Number.isFinite(rounded)) {
                        rateInput.value = String(round2(((rounded - r.rateBase) / r.rateBase) * 100));
                    }
                    applyManualUpdate(rounded);
                });

                priceInput.addEventListener('change', () => renderPreview());

                if (resetBtn) {
                    resetBtn.addEventListener('click', () => {
                        const prev = activeCfg.overrides.get(item.key);
                        if (prev) {
                            delete prev.manualPrice;
                            if (prev.included === undefined || prev.included === true) activeCfg.overrides.delete(item.key);
                        }
                        renderTargetConfigRows();
                        renderPreview();
                        renderActionBar();
                    });
                }

                els.previewTbody.appendChild(tr);
            });

            els.pageInfo.textContent = `Showing ${start + 1}–${end} of ${total} item(s)`;
            renderPagination(totalPages);
        }

        function renderPagination(totalPages) {
            els.pageControls.innerHTML = '';
            if (totalPages <= 1) return;

            const addBtn = (label, page, disabled, active) => {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = `tp-page-btn${active ? ' active' : ''}`;
                btn.textContent = label;
                btn.disabled = disabled;
                btn.addEventListener('click', () => {
                    state.currentPage = page;
                    renderPreview();
                });
                els.pageControls.appendChild(btn);
            };

            addBtn('‹', state.currentPage - 1, state.currentPage === 1, false);
            const delta = 2;
            let last = null;
            for (let p = 1; p <= totalPages; p++) {
                const inRange = p === 1 || p === totalPages || (p >= state.currentPage - delta && p <= state.currentPage + delta);
                if (!inRange) {
                    if (last !== '...') {
                        const span = document.createElement('span');
                        span.textContent = '…';
                        span.style.padding = '0 4px';
                        els.pageControls.appendChild(span);
                        last = '...';
                    }
                    continue;
                }
                addBtn(String(p), p, false, p === state.currentPage);
                last = p;
            }
            addBtn('›', state.currentPage + 1, state.currentPage === totalPages, false);
        }

        // ─── Bottom Action Bar & Confirmation Modal ─────────────────────────
        function getOverallSummary() {
            const perTarget = [];
            let totalToSave = 0;
            let totalNew = 0;
            let totalOverwrite = 0;
            let totalDownlineItems = 0;
            let totalErrors = 0;

            state.selectedTargets.forEach((cfg) => {
                const u = state.franchiseeById.get(cfg.targetId) || {};
                const sum = summarizeTarget(cfg);
                perTarget.push({ cfg, user: u, sum });
                totalToSave += sum.toSaveCount;
                totalNew += sum.newCount;
                totalOverwrite += sum.overwriteCount;
                totalDownlineItems += sum.downlineRaiseCount;
                totalErrors += sum.errorCount;
            });

            return { perTarget, totalToSave, totalNew, totalOverwrite, totalDownlineItems, totalErrors };
        }

        function renderActionBar() {
            const visible = state.selectedTargets.size > 0 && state.sourceItems.length > 0;
            els.actionBar.style.display = visible ? 'flex' : 'none';
            if (!visible) return;

            const overall = getOverallSummary();
            const parts = [
                `<strong>${overall.totalToSave}</strong> price assignment(s) ready across <strong>${overall.perTarget.length}</strong> franchisee(s)`,
                `(${overall.totalNew} new`,
            ];
            if (overall.totalOverwrite > 0) {
                parts[1] += `, <span style="color:var(--tp-warn); font-weight:700;">⚠️ ${overall.totalOverwrite} overwrite</span>`;
            }
            parts[1] += ')';
            if (overall.totalErrors > 0) {
                parts.push(`<span style="color:var(--tp-danger); font-weight:600;">${overall.totalErrors} item error(s) will not save until fixed</span>`);
            }
            els.actionSummary.innerHTML = parts.join(' ');
            els.submitBtn.disabled = state.isSaving || overall.totalToSave === 0;
        }

        function openConfirmModal() {
            const overall = getOverallSummary();
            if (!overall.totalToSave) {
                showBanner('warn', 'No valid items to transfer. Check your target selection, overwrite settings, or item errors.');
                return;
            }

            const overwriteTargets = overall.perTarget.filter((t) => t.sum.overwriteCount > 0).length;
            let html = '';

            if (overall.totalOverwrite > 0) {
                html += `
                    <div class="tp-alert-box warn">
                        <strong><i class="fas fa-exclamation-triangle"></i> Overwrite Warning:</strong>
                        You are about to overwrite <strong>${overall.totalOverwrite}</strong> already-assigned price(s) across
                        <strong>${overwriteTargets}</strong> franchisee(s). Previous assigned rates for those items will be replaced.
                    </div>
                `;
            }

            if (overall.totalDownlineItems > 0) {
                html += `
                    <div class="tp-alert-box warn">
                        <strong><i class="fas fa-level-up-alt"></i> Downline Price Warning:</strong>
                        <strong>${overall.totalDownlineItems}</strong> item(s) across target franchisee(s) have sub-users currently paying less than the new price.
                        <label style="display:flex; align-items:center; gap:8px; margin-top:8px; font-weight:600; cursor:pointer;">
                            <input type="checkbox" id="tp-modal-raise-children" checked style="width:16px; height:16px;">
                            Raise those sub-users' prices to match (recommended so franchisees don't lose money; unchecked items will be skipped).
                        </label>
                    </div>
                `;
            }

            if (overall.totalErrors > 0) {
                html += `
                    <div class="tp-alert-box info">
                        <strong>Note:</strong> ${overall.totalErrors} item(s) have invalid prices and will be skipped.
                    </div>
                `;
            }

            html += `
                <div style="overflow-x:auto;">
                    <table style="width:100%; border-collapse:collapse; font-size:12px;">
                        <thead>
                            <tr style="background:var(--tp-surface-alt); text-align:left; border-bottom:1px solid var(--tp-border);">
                                <th style="padding:8px;">Target Franchisee</th>
                                <th style="padding:8px;">Adjustment</th>
                                <th style="padding:8px;">To Save</th>
                                <th style="padding:8px;">New</th>
                                <th style="padding:8px;">Overwrite</th>
                                <th style="padding:8px;">Adjusted</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${overall.perTarget.map(({ cfg, user, sum }) => `
                                <tr style="border-bottom:1px solid var(--tp-border);">
                                    <td style="padding:8px;"><strong>${esc(user.username || '')}</strong><br><span style="color:var(--tp-muted);">${esc(user.fullName || '')}</span></td>
                                    <td style="padding:8px;">${esc(MODE_LABELS[cfg.mode])}<br><strong>${cfg.amount > 0 ? `+${cfg.amount}` : cfg.amount}</strong></td>
                                    <td style="padding:8px;" class="tp-mono"><strong>${sum.toSaveCount}</strong></td>
                                    <td style="padding:8px;" class="tp-mono">${sum.newCount}</td>
                                    <td style="padding:8px;" class="tp-mono" style="color:${sum.overwriteCount ? 'var(--tp-warn)' : 'inherit'};">${sum.overwriteCount}</td>
                                    <td style="padding:8px;" class="tp-mono">${sum.adjustedCount}</td>
                                </tr>
                            `).join('')}
                        </tbody>
                    </table>
                </div>
            `;

            els.modalBody.innerHTML = html;
            els.confirmModal.classList.add('show');
        }

        function closeConfirmModal() {
            els.confirmModal.classList.remove('show');
        }

        async function executeTransfer() {
            const overall = getOverallSummary();
            const raiseCheckbox = document.getElementById('tp-modal-raise-children');
            const raiseChildren = raiseCheckbox ? raiseCheckbox.checked : false;

            const transfers = overall.perTarget
                .filter((t) => t.sum.toSaveCount > 0)
                .map(({ cfg, sum }) => ({
                    targetId: cfg.targetId,
                    overwriteExisting: cfg.overwriteExisting,
                    raiseChildren,
                    items: sum.toSaveRows.map((r) => ({
                        type: r.item.type,
                        testId: r.item.id,
                        testName: r.item.name,
                        price: round2(r.finalPrice),
                    })),
                }));

            if (!transfers.length) {
                closeConfirmModal();
                return;
            }

            closeConfirmModal();
            state.isSaving = true;
            renderActionBar();
            showLoader(`Transferring prices to ${transfers.length} franchisee(s)...`);
            showBanner('', '');

            try {
                const res = await apiFetch('/api/v1/user/transfer-pricing/apply', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        sourceId: state.sourceId,
                        transfers,
                    }),
                });

                const failedDetails = (res.results || [])
                    .flatMap((r) => (r.failedItems || []).map((f) => `${r.username}: ${f.testName || f.testId} — ${f.reason}`))
                    .slice(0, 6);

                const bannerType = res.failedCount > 0 ? 'warn' : 'success';
                let msg = `<strong>${esc(res.message)}</strong>`;
                if (failedDetails.length) {
                    msg += `<ul style="margin:6px 0 0 18px; padding:0;">${failedDetails.map((d) => `<li>${esc(d)}</li>`).join('')}</ul>`;
                }
                showBanner(bannerType, msg);

                // Refresh counts & target states so UI reflects newly saved prices immediately
                state.targetStates.clear();
                await Promise.all([
                    loadFranchisees({ preserveSelection: true }),
                    ensureTargetStatesLoaded([...state.selectedTargets.keys()]),
                ]);
                state.selectedTargets.forEach((cfg) => cfg.overrides.clear());
                renderAll();
            } catch (err) {
                showBanner('error', esc(err.message));
            } finally {
                state.isSaving = false;
                hideLoader();
                renderActionBar();
            }
        }

        // ─── Data Loaders ───────────────────────────────────────────────────
        async function loadFranchisees({ preserveSelection = false } = {}) {
            if (!preserveSelection) showLoader('Loading franchisees...');
            try {
                const data = await apiFetch('/api/v1/user/transfer-pricing/franchisees');
                state.isLabAdmin = Boolean(data.isLabAdmin);
                state.franchisees = Array.isArray(data.franchisees) ? data.franchisees : [];
                state.franchiseeById = new Map(state.franchisees.map((u) => [u._id, u]));
                renderSourceDropdown();
                renderTargetPicker();
            } catch (err) {
                showBanner('error', esc(err.message));
                els.sourceSelect.innerHTML = '<option value="">Failed to load franchisees</option>';
                els.targetPicker.innerHTML = '<div class="tp-empty">Failed to load franchisees.</div>';
            } finally {
                if (!preserveSelection) hideLoader();
            }
        }

        async function loadSourcePrices(sourceId) {
            state.sourceId = sourceId || '';
            state.sourceUser = null;
            state.sourceItems = [];
            state.totalCatalogCount = 0;
            state.currentPage = 1;

            if (!sourceId) {
                renderAll();
                return;
            }

            if (state.selectedTargets.has(sourceId)) {
                state.selectedTargets.delete(sourceId);
                if (state.activePreviewTargetId === sourceId) {
                    const first = state.selectedTargets.keys().next();
                    state.activePreviewTargetId = first.done ? '' : first.value;
                }
            }

            showLoader('Loading source franchisee prices...');
            showBanner('', '');
            try {
                const data = await apiFetch(`/api/v1/user/transfer-pricing/source-prices?sourceId=${encodeURIComponent(sourceId)}`);
                state.sourceUser = data.sourceUser || null;
                state.sourceItems = Array.isArray(data.items) ? data.items : [];
                state.totalCatalogCount = data.totalCatalogCount || 0;
                state.selectedTargets.forEach((cfg) => cfg.overrides.clear());
            } catch (err) {
                showBanner('error', esc(err.message));
            } finally {
                hideLoader();
                renderAll();
            }
        }

        function renderAll() {
            renderSourceSummary();
            renderTargetPicker();
            renderTargetConfigRows();
            renderPreview();
            renderActionBar();
        }

        // ─── Event Wiring ───────────────────────────────────────────────────
        els.refreshBtn.addEventListener('click', () => loadFranchisees({ preserveSelection: true }));
        els.sourceSearch.addEventListener('input', renderSourceDropdown);
        els.sourceSelect.addEventListener('change', () => loadSourcePrices(els.sourceSelect.value));

        els.targetSearch.addEventListener('input', renderTargetPicker);
        els.targetFilterChips.addEventListener('click', (e) => {
            const btn = e.target.closest('.tp-chip');
            if (!btn) return;
            els.targetFilterChips.querySelectorAll('.tp-chip').forEach((c) => c.classList.remove('is-active'));
            btn.classList.add('is-active');
            state.targetFilter = btn.dataset.filter;
            renderTargetPicker();
        });

        els.selectAllNewBtn.addEventListener('click', async () => {
            const newIds = state.franchisees
                .filter((u) => u.canBeTarget && u._id !== state.sourceId && (u.counts?.total || 0) === 0)
                .map((u) => u._id);
            if (!newIds.length) {
                showBanner('info', 'There are no new (0-price) target franchisees available.');
                return;
            }
            newIds.forEach((id) => {
                if (!state.selectedTargets.has(id)) {
                    state.selectedTargets.set(id, {
                        targetId: id,
                        mode: 'pct_source',
                        amount: 0,
                        overwriteExisting: true,
                        rangePolicy: 'clamp',
                        overrides: new Map(),
                    });
                }
            });
            if (!state.activePreviewTargetId) state.activePreviewTargetId = newIds[0];
            await ensureTargetStatesLoaded(newIds);
            renderAll();
        });

        els.clearTargetsBtn.addEventListener('click', () => {
            state.selectedTargets.clear();
            state.activePreviewTargetId = '';
            state.currentPage = 1;
            renderAll();
        });

        els.batchApplyBtn.addEventListener('click', () => {
            const mode = els.batchMode.value;
            const parsed = parseFloat(els.batchAmount.value);
            const amount = Number.isFinite(parsed) ? parsed : 0;
            state.selectedTargets.forEach((cfg) => {
                cfg.mode = mode;
                cfg.amount = amount;
            });
            renderTargetConfigRows();
            renderPreview();
            renderActionBar();
        });

        root.querySelectorAll('.tp-batch-preset').forEach((btn) => {
            btn.addEventListener('click', () => {
                els.batchMode.value = btn.dataset.mode;
                els.batchAmount.value = btn.dataset.val;
                els.batchApplyBtn.click();
            });
        });

        els.itemSearch.addEventListener('input', () => {
            state.itemSearchTerm = els.itemSearch.value;
            state.currentPage = 1;
            renderPreview();
        });

        els.itemTypeChips.addEventListener('click', (e) => {
            const btn = e.target.closest('.tp-chip');
            if (!btn) return;
            els.itemTypeChips.querySelectorAll('.tp-chip').forEach((c) => c.classList.remove('is-active'));
            btn.classList.add('is-active');
            state.itemTypeFilter = btn.dataset.type;
            state.currentPage = 1;
            renderPreview();
        });

        els.itemStatusFilter.addEventListener('change', () => {
            state.itemStatusFilter = els.itemStatusFilter.value;
            state.currentPage = 1;
            renderPreview();
        });

        els.rowsPerPage.addEventListener('change', () => {
            state.rowsPerPage = parseInt(els.rowsPerPage.value, 10) || 50;
            state.currentPage = 1;
            renderPreview();
        });

        els.checkPage.addEventListener('change', () => {
            const activeCfg = state.selectedTargets.get(state.activePreviewTargetId);
            if (!activeCfg) return;
            const evaluated = state.sourceItems.map((item) => evaluateRow(activeCfg, item));
            const filtered = filterPreviewRows(evaluated);
            const start = (state.currentPage - 1) * state.rowsPerPage;
            const pageRows = filtered.slice(start, start + state.rowsPerPage);
            const checked = els.checkPage.checked;
            pageRows.forEach((r) => {
                if (r.status === 'unassignable') return;
                const prev = activeCfg.overrides.get(r.item.key) || {};
                activeCfg.overrides.set(r.item.key, { ...prev, included: checked });
            });
            renderTargetConfigSummaryOnly();
            renderPreview();
            renderActionBar();
        });

        els.includeAllBtn.addEventListener('click', () => {
            const activeCfg = state.selectedTargets.get(state.activePreviewTargetId);
            if (!activeCfg) return;
            activeCfg.overrides.forEach((ov, key) => {
                if (ov.manualPrice === undefined) activeCfg.overrides.delete(key);
                else ov.included = true;
            });
            renderTargetConfigRows();
            renderPreview();
            renderActionBar();
        });

        els.excludeAllBtn.addEventListener('click', () => {
            const activeCfg = state.selectedTargets.get(state.activePreviewTargetId);
            if (!activeCfg) return;
            state.sourceItems.forEach((item) => {
                const prev = activeCfg.overrides.get(item.key) || {};
                activeCfg.overrides.set(item.key, { ...prev, included: false });
            });
            renderTargetConfigRows();
            renderPreview();
            renderActionBar();
        });

        els.resetManualBtn.addEventListener('click', () => {
            const activeCfg = state.selectedTargets.get(state.activePreviewTargetId);
            if (!activeCfg) return;
            activeCfg.overrides.clear();
            renderTargetConfigRows();
            renderPreview();
            renderActionBar();
        });

        els.submitBtn.addEventListener('click', openConfirmModal);
        els.modalClose.addEventListener('click', closeConfirmModal);
        els.modalCancel.addEventListener('click', closeConfirmModal);
        els.modalConfirm.addEventListener('click', executeTransfer);
        els.confirmModal.addEventListener('click', (e) => {
            if (e.target === els.confirmModal) closeConfirmModal();
        });

        await loadFranchisees();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', start);
    } else {
        start();
    }
})();
