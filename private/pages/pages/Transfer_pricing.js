/*
 * Copy Prices (Transfer Pricing)
 * A quick way to price a franchisee: copy the test / panel / package prices another
 * franchisee already has, optionally changed by a % or ₹ amount, then save them all at once.
 *
 * Follows the same chain rules as Assign Price (Assign_price.js / commission.controller.js):
 *  - a price is never below the allowed minimum (the assigner's own price, or for the lab
 *    admin pricing a deeper user, that user's parent's price) and never above the MRP;
 *  - if the target's own users pay less than its new price, they are raised too, but only
 *    after the user confirms.
 * The server checks every price again (transfer-pricing/apply) and reports what it skipped.
 */
(function initTransferPricingPage() {
    'use strict';

    const ROOT_ID = 'tp-root';
    const TARGET_STATE_BATCH = 25; // the server accepts at most 50 targets per request
    const ROLE_LABELS = {
        superFranchisee: 'Super Franchisee',
        franchisee: 'Franchisee',
        subFranchisee: 'Sub Franchisee',
    };
    const TYPE_LABELS = { test: 'Test', panel: 'Panel', package: 'Package' };
    const EMPTY_TARGET_STATE = Object.freeze({ existingCount: 0, existingPrices: {}, floorPrices: {}, downlineStats: {} });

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
        return n === null ? '—' : `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    };
    const plural = (n, one, many) => `${n} ${n === 1 ? one : (many || `${one}s`)}`;
    const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
    const signed = (n) => (n > 0 ? `+${n}` : String(n));

    const getApiBase = () => (typeof BASE_URL !== 'undefined' && BASE_URL ? BASE_URL : window.location.origin);

    async function apiFetch(path, options = {}) {
        const headers = { ...(options.headers || {}) };
        const token = localStorage.getItem('token') || localStorage.getItem('accessToken');
        if (token) headers.Authorization = `Bearer ${token}`;
        const response = await fetch(`${getApiBase()}${path}`, { credentials: 'include', ...options, headers });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || data.success === false) {
            const err = new Error(data.message || `Request failed (${response.status}). Please try again.`);
            err.status = response.status;
            err.data = data;
            throw err;
        }
        return data;
    }

    function start() {
        const root = document.getElementById(ROOT_ID);
        if (!root || root.dataset.tpReady === '1') return;
        root.dataset.tpReady = '1';

        const byId = (id) => document.getElementById(id);
        const els = {
            loader: byId('tp-loader'),
            loaderMsg: byId('tp-loader-msg'),
            banner: byId('tp-banner'),
            bannerIcon: byId('tp-banner-icon'),
            bannerMsg: byId('tp-banner-msg'),
            bannerClose: byId('tp-banner-close'),
            refreshBtn: byId('tp-refresh-btn'),
            sourceCard: byId('tp-step-source'),
            sourceSearch: byId('tp-source-search'),
            sourceSelect: byId('tp-source-select'),
            sourceSummary: byId('tp-source-summary'),
            targetsCard: byId('tp-step-targets'),
            targetCount: byId('tp-target-count'),
            targetSearch: byId('tp-target-search'),
            targetFilterChips: byId('tp-target-filter-chips'),
            targetPicker: byId('tp-target-picker'),
            selectAllNewBtn: byId('tp-select-all-new'),
            clearTargetsBtn: byId('tp-clear-targets'),
            adjustCard: byId('tp-step-adjust'),
            adjustMode: byId('tp-adjust-mode'),
            adjustExtra: byId('tp-adjust-extra'),
            adjustValue: byId('tp-adjust-value'),
            adjustUnit: byId('tp-adjust-unit'),
            adjustQuick: byId('tp-adjust-quick'),
            roundSelect: byId('tp-round'),
            adjustExample: byId('tp-adjust-example'),
            existingChoice: byId('tp-existing-choice'),
            existingText: byId('tp-existing-text'),
            reviewCard: byId('tp-step-review'),
            reviewToggle: byId('tp-review-toggle'),
            summaryList: byId('tp-summary-list'),
            review: byId('tp-review'),
            reviewTabs: byId('tp-review-tabs'),
            itemSearch: byId('tp-item-search'),
            itemType: byId('tp-item-type'),
            itemShow: byId('tp-item-show'),
            resetEditsBtn: byId('tp-reset-edits'),
            checkPage: byId('tp-check-page'),
            colSource: byId('tp-col-source'),
            colCurrent: byId('tp-col-current'),
            reviewTbody: byId('tp-review-tbody'),
            pageInfo: byId('tp-page-info'),
            pageControls: byId('tp-page-controls'),
            saveBar: byId('tp-savebar'),
            saveBarText: byId('tp-savebar-text'),
            submitBtn: byId('tp-submit-btn'),
            modal: byId('tp-confirm-modal'),
            modalBody: byId('tp-modal-body'),
            modalClose: byId('tp-modal-close'),
            modalCancel: byId('tp-modal-cancel'),
            modalConfirm: byId('tp-modal-confirm'),
        };

        const state = {
            loaded: false,            // franchisee list received at least once
            franchisees: [],
            franchiseeById: new Map(),
            sourceId: '',
            sourceUser: null,
            sourceItems: [],
            sourceError: '',
            sourceToken: 0,
            targetFilter: 'all',
            targets: [],              // selected target ids, in the order they were ticked
            targetStates: new Map(),  // targetId -> current prices / limits from the server
            adjust: { mode: 'same', value: 0, round: 1 },
            keepExisting: false,
            edits: new Map(),         // targetId -> Map(itemKey -> { excluded?: true, price?: number })
            review: { open: false, targetId: '', search: '', type: 'all', show: 'all', page: 1, perPage: 50 },
            loading: 0,
            isSaving: false,
        };

        // ─── Small UI helpers ──────────────────────────────────────────────
        const showLoader = (msg) => {
            state.loading += 1;
            els.loaderMsg.textContent = msg || 'Loading...';
            els.loader.classList.add('show');
        };
        const hideLoader = () => {
            state.loading = Math.max(0, state.loading - 1);
            if (!state.loading) els.loader.classList.remove('show');
        };

        const showBanner = (type, html, { scroll = false } = {}) => {
            if (!html) {
                els.banner.className = 'tp-banner';
                els.bannerMsg.innerHTML = '';
                return;
            }
            const icons = { success: 'fa-check-circle', warn: 'fa-exclamation-triangle', error: 'fa-times-circle', info: 'fa-info-circle' };
            els.banner.className = `tp-banner show is-${type}`;
            els.bannerIcon.className = `fas ${icons[type] || icons.info}`;
            els.bannerMsg.innerHTML = html;
            if (scroll) els.banner.scrollIntoView({ behavior: 'smooth', block: 'center' });
        };

        const userOf = (id) => state.franchiseeById.get(id) || null;
        const nameOf = (id) => {
            const u = userOf(id);
            return u ? u.username : 'Franchisee';
        };
        const fullLabel = (u) => {
            if (!u) return '';
            return u.fullName && u.fullName !== u.username ? `${u.username} — ${u.fullName}` : u.username;
        };
        const searchText = (u) => [u.username, u.fullName, ROLE_LABELS[u.role] || u.role, u.city, u.state, u.parentName]
            .filter(Boolean).join(' ').toLowerCase();
        const priceCount = (u) => (u && u.counts ? u.counts.total || 0 : 0);

        // ─── Item-wise edits (per target) ──────────────────────────────────
        const getEdit = (targetId, key) => (state.edits.get(targetId) && state.edits.get(targetId).get(key)) || null;
        const setEdit = (targetId, key, patch) => {
            if (!state.edits.has(targetId)) state.edits.set(targetId, new Map());
            const map = state.edits.get(targetId);
            const next = { ...(map.get(key) || {}), ...patch };
            if (next.price === undefined || next.price === null) delete next.price;
            if (!next.excluded) delete next.excluded;
            if (Object.keys(next).length) map.set(key, next);
            else map.delete(key);
        };

        // ─── Pricing rules ─────────────────────────────────────────────────
        // Lowest price this target may get for the item (null = no minimum)
        function floorFor(tState, item) {
            const own = toNum(item.actorOwnPrice);
            const serverFloor = tState.floorPrices ? tState.floorPrices[item.key] : undefined;
            let floor = serverFloor !== undefined && serverFloor !== null
                ? round2(serverFloor)
                : (item.isChainRoot ? null : own);
            if (!item.isChainRoot && own !== null && (floor === null || floor < own)) floor = round2(own);
            return floor;
        }

        const floorLabel = (item) => (item.isChainRoot ? "its parent's price" : 'your own price');

        function adjustedPrice(sourcePrice) {
            const { mode, value, round } = state.adjust;
            if (mode === 'same' || !value) return round2(sourcePrice);
            const raw = mode === 'percent' ? sourcePrice * (1 + value / 100) : sourcePrice + value;
            return round > 0 ? round2(Math.round(raw / round) * round) : round2(raw);
        }

        function priceProblem(price, floor, mrp, item) {
            if (price === null || price <= 0) return 'Enter a price above ₹0.';
            if (mrp > 0 && price > mrp) return `More than the MRP ${formatRs(mrp)}.`;
            if (floor !== null && price < floor) return `Less than ${floorLabel(item)} ${formatRs(floor)}.`;
            return '';
        }

        /*
         * What happens to one item for one target.
         * status: new | change | same | kept | excluded | problem
         * willSave: sent to the server (new / change only)
         */
        function evaluate(targetId, item) {
            const tState = state.targetStates.get(targetId) || EMPTY_TARGET_STATE;
            const edit = getEdit(targetId, item.key);
            const mrp = item.mrp > 0 ? round2(item.mrp) : 0;
            const current = toNum(tState.existingPrices ? tState.existingPrices[item.key] : undefined);
            const floor = floorFor(tState, item);
            const row = {
                item, mrp, floor, current,
                price: null,
                status: 'problem',
                note: '',
                willSave: false,
                blocked: false,
                isManual: Boolean(edit && edit.price !== undefined),
                isAdjusted: false,
                raisesDownline: false,
                downline: null,
            };

            if (!item.isChainRoot && toNum(item.actorOwnPrice) === null) {
                return { ...row, blocked: true, note: 'This item is not assigned to you, so you cannot give it further.' };
            }
            if (floor !== null && mrp > 0 && floor > mrp) {
                return { ...row, blocked: true, note: `${floorLabel(item)} (${formatRs(floor)}) is above the MRP (${formatRs(mrp)}). Correct it in Assign Price first.` };
            }
            if (edit && edit.excluded) {
                return { ...row, status: 'excluded', note: 'Unticked — will not be copied.' };
            }
            if (current !== null && state.keepExisting) {
                return { ...row, price: round2(current), status: 'kept', note: 'Already has a price — kept as it is.' };
            }

            let price;
            if (row.isManual) {
                price = edit.price;
                row.note = 'Price typed by you.';
            } else {
                price = adjustedPrice(item.sourcePrice);
                if (mrp > 0 && price > mrp) {
                    price = mrp;
                    row.isAdjusted = true;
                    row.note = `Lowered to the MRP ${formatRs(mrp)}.`;
                }
                if (floor !== null && price < floor) {
                    price = floor;
                    row.isAdjusted = true;
                    row.note = `Raised to ${floorLabel(item)} ${formatRs(floor)} (minimum allowed).`;
                }
            }
            row.price = Number.isFinite(price) ? round2(price) : null;

            const problem = priceProblem(row.price, floor, mrp, item);
            if (problem) return { ...row, status: 'problem', note: problem };

            if (current !== null && round2(current) === row.price) {
                return { ...row, status: 'same', note: 'Already has this price.' };
            }

            const downline = tState.downlineStats ? tState.downlineStats[item.key] : null;
            if (downline && row.price > downline.lowest + 0.001) {
                row.raisesDownline = true;
                row.downline = downline;
                const msg = `${plural(downline.count, 'user')} under it pay${downline.count === 1 ? 's' : ''} less (lowest ${formatRs(downline.lowest)}).`;
                row.note = row.note ? `${row.note} ${msg}` : msg;
            }
            return { ...row, status: current === null ? 'new' : 'change', willSave: true };
        }

        function summarize(targetId) {
            const sum = {
                targetId, rows: [], toSave: [],
                new: 0, change: 0, same: 0, kept: 0, excluded: 0, problem: 0,
                adjusted: 0, raises: 0, manual: 0,
            };
            for (const item of state.sourceItems) {
                const r = evaluate(targetId, item);
                sum.rows.push(r);
                sum[r.status] += 1;
                if (r.willSave) sum.toSave.push(r);
                if (r.willSave && r.isAdjusted) sum.adjusted += 1;
                if (r.raisesDownline) sum.raises += 1;
                if (r.isManual) sum.manual += 1;
            }
            return sum;
        }

        const isReady = () => Boolean(state.sourceUser) && state.sourceItems.length > 0 && state.targets.length > 0;
        const allTargetStatesLoaded = () => state.targets.every((id) => state.targetStates.has(id));

        function overallSummary() {
            const perTarget = state.targets.filter((id) => state.targetStates.has(id)).map(summarize);
            const total = { toSave: 0, new: 0, change: 0, problem: 0, raises: 0, adjusted: 0, kept: 0, same: 0 };
            perTarget.forEach((s) => {
                total.toSave += s.toSave.length;
                total.new += s.new;
                total.change += s.change;
                total.problem += s.problem;
                total.raises += s.raises;
                total.adjusted += s.adjusted;
                total.kept += s.kept;
                total.same += s.same;
            });
            return { perTarget, total };
        }

        // ─── Step 1: source ────────────────────────────────────────────────
        function renderSourceOptions() {
            const term = els.sourceSearch.value.trim().toLowerCase();
            const withPrices = state.franchisees.filter((u) => u.canBeSource && priceCount(u) > 0);
            const list = withPrices.filter((u) => !term || searchText(u).includes(term));
            // the chosen source stays in the list even when the search hides it
            if (state.sourceId && !list.some((u) => u._id === state.sourceId) && userOf(state.sourceId)) {
                list.unshift(userOf(state.sourceId));
            }

            let placeholder = `— Select franchisee (${list.length}) —`;
            if (!withPrices.length) placeholder = 'No franchisee has prices yet';
            else if (!list.length) placeholder = 'No franchisee matches your search';

            els.sourceSelect.innerHTML = `<option value="">${esc(placeholder)}</option>${list.map((u) => {
                const loc = [u.city, u.state].filter(Boolean).join(', ');
                const label = `${fullLabel(u)} · ${priceCount(u)} prices${loc ? ` · ${loc}` : ''}${u.isActive === false ? ' (inactive)' : ''}`;
                return `<option value="${esc(u._id)}">${esc(label)}</option>`;
            }).join('')}`;
            els.sourceSelect.value = state.sourceId;
        }

        function renderSourceSummary() {
            els.sourceCard.classList.toggle('is-done', Boolean(state.sourceUser && state.sourceItems.length));
            if (!state.sourceId) {
                els.sourceSummary.className = 'tp-source-summary is-empty';
                els.sourceSummary.innerHTML = !state.loaded || state.franchisees.some((u) => u.canBeSource && priceCount(u) > 0)
                    ? 'Select a franchisee to see its prices.'
                    : 'None of your franchisees has prices yet. Set prices for one franchisee in <strong>Assign Price</strong> or <strong>Bulk Pricing</strong> first, then copy them from here.';
                return;
            }
            if (!state.sourceUser) {
                els.sourceSummary.className = 'tp-source-summary is-empty';
                els.sourceSummary.innerHTML = state.sourceError
                    ? `<span style="color:var(--tp-danger);">${esc(state.sourceError)}</span><br><button type="button" class="tp-link-btn" data-action="retry-source">Try again</button>`
                    : 'Loading prices...';
                return;
            }

            const counts = { test: 0, panel: 0, package: 0 };
            state.sourceItems.forEach((i) => { if (counts[i.type] !== undefined) counts[i.type] += 1; });
            const notMine = state.sourceItems.filter((i) => !i.isChainRoot && toNum(i.actorOwnPrice) === null).length;
            const role = ROLE_LABELS[state.sourceUser.role] || state.sourceUser.role || '';

            els.sourceSummary.className = 'tp-source-summary';
            els.sourceSummary.innerHTML = `
                <div class="tp-source-name">${esc(fullLabel(state.sourceUser))} ${role ? `<span class="tp-badge tp-badge-role">${esc(role)}</span>` : ''}</div>
                <div style="color:var(--tp-muted); font-size:12px;">
                    ${state.sourceItems.length ? `${plural(state.sourceItems.length, 'price')} ready to copy` : 'This franchisee has no prices to copy.'}
                </div>
                <div class="tp-count-grid">
                    <div class="tp-count-box"><span class="n">${counts.test}</span><span class="t">Tests</span></div>
                    <div class="tp-count-box"><span class="n">${counts.panel}</span><span class="t">Panels</span></div>
                    <div class="tp-count-box"><span class="n">${counts.package}</span><span class="t">Packages</span></div>
                    <div class="tp-count-box"><span class="n">${state.sourceItems.length}</span><span class="t">Total</span></div>
                </div>
                ${notMine ? `<div class="tp-note is-warn"><i class="fas fa-exclamation-triangle"></i> ${plural(notMine, 'item')} of these ${notMine === 1 ? 'is' : 'are'} not assigned to you, so ${notMine === 1 ? 'it' : 'they'} cannot be copied.</div>` : ''}
            `;
        }

        async function loadSource(sourceId) {
            const token = ++state.sourceToken;
            state.sourceId = sourceId || '';
            state.sourceUser = null;
            state.sourceItems = [];
            state.sourceError = '';
            state.edits.clear();
            state.review.page = 1;
            // a franchisee cannot copy prices onto itself
            if (state.sourceId && state.targets.includes(state.sourceId)) {
                state.targets = state.targets.filter((id) => id !== state.sourceId);
            }
            renderSourceOptions();
            if (!state.sourceId) {
                renderAll();
                return;
            }

            renderAll();
            showLoader('Loading prices...');
            try {
                const data = await apiFetch(`/api/v1/user/transfer-pricing/source-prices?sourceId=${encodeURIComponent(state.sourceId)}`);
                if (token !== state.sourceToken) return;
                state.sourceUser = data.sourceUser || null;
                state.sourceItems = Array.isArray(data.items) ? data.items : [];
            } catch (err) {
                if (token !== state.sourceToken) return;
                state.sourceError = err.message || 'Could not load the prices of this franchisee.';
            } finally {
                hideLoader();
                if (token === state.sourceToken) renderAll();
            }
        }

        // ─── Step 2: targets ───────────────────────────────────────────────
        function renderTargets() {
            const n = state.targets.length;
            els.targetCount.textContent = `${n} selected`;
            els.targetCount.className = `tp-badge ${n ? 'tp-badge-info' : 'tp-badge-muted'}`;
            els.targetsCard.classList.toggle('is-done', n > 0);

            const term = els.targetSearch.value.trim().toLowerCase();
            const list = state.franchisees.filter((u) => {
                if (!u.canBeTarget) return false;
                if (state.targetFilter === 'new' && priceCount(u) > 0) return false;
                if (state.targetFilter === 'existing' && priceCount(u) === 0) return false;
                return !term || searchText(u).includes(term);
            });

            if (!state.loaded) {
                els.targetPicker.innerHTML = '<div class="tp-empty">Loading franchisees...</div>';
                return;
            }
            if (!state.franchisees.some((u) => u.canBeTarget)) {
                els.targetPicker.innerHTML = '<div class="tp-empty">No franchisee found under your account.</div>';
                return;
            }
            if (!list.length) {
                els.targetPicker.innerHTML = '<div class="tp-empty">No franchisee matches this search / filter.</div>';
                return;
            }

            els.targetPicker.innerHTML = list.map((u) => {
                const isSource = u._id === state.sourceId;
                const checked = state.targets.includes(u._id);
                const count = priceCount(u);
                const loc = [u.city, u.state].filter(Boolean).join(', ');
                let badge = '<span class="tp-badge tp-badge-new">New · no prices</span>';
                if (isSource) badge = '<span class="tp-badge tp-badge-muted">Copying from this</span>';
                else if (count > 0) badge = `<span class="tp-badge tp-badge-warn">Has ${plural(count, 'price')}</span>`;
                return `
                    <label class="tp-picker-item${checked ? ' is-selected' : ''}${isSource ? ' is-disabled' : ''}">
                        <input type="checkbox" value="${esc(u._id)}" ${checked ? 'checked' : ''} ${isSource ? 'disabled' : ''}>
                        <div class="tp-picker-main">
                            <div class="tp-picker-name">
                                <span>${esc(fullLabel(u))}</span>
                                <span class="tp-badge tp-badge-role">${esc(ROLE_LABELS[u.role] || u.role)}</span>
                                ${u.isActive === false ? '<span class="tp-badge tp-badge-muted">Inactive</span>' : ''}
                            </div>
                            <div class="tp-picker-sub">Under: ${esc(u.parentName || 'Lab Admin')}${loc ? ` · ${esc(loc)}` : ''}</div>
                        </div>
                        <div>${badge}</div>
                    </label>`;
            }).join('');
        }

        // Loads the current prices / limits of the given targets; returns the ids that failed
        async function loadTargetStates(ids, { force = false } = {}) {
            const missing = force ? [...ids] : ids.filter((id) => !state.targetStates.has(id));
            if (!missing.length) return [];
            const failed = [];
            const reasons = [];
            showLoader(`Checking current prices of ${plural(missing.length, 'franchisee')}...`);
            try {
                for (let i = 0; i < missing.length; i += TARGET_STATE_BATCH) {
                    const batch = missing.slice(i, i + TARGET_STATE_BATCH);
                    try {
                        const data = await apiFetch('/api/v1/user/transfer-pricing/target-states', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ targetIds: batch }),
                        });
                        const targets = data.targets || {};
                        const errors = data.errors || {};
                        batch.forEach((id) => {
                            if (targets[id]) {
                                state.targetStates.set(id, targets[id]);
                            } else {
                                state.targetStates.delete(id);
                                failed.push(id);
                                reasons.push(`${nameOf(id)}: ${errors[id] || 'could not load its current prices.'}`);
                            }
                        });
                    } catch (err) {
                        batch.forEach((id) => {
                            state.targetStates.delete(id);
                            failed.push(id);
                        });
                        reasons.push(err.message);
                    }
                }
            } finally {
                hideLoader();
            }
            if (failed.length) {
                showBanner('error', `<strong>${plural(failed.length, 'franchisee')} could not be selected</strong>, because ${failed.length === 1 ? 'its' : 'their'} current prices could not be checked:
                    <ul>${[...new Set(reasons)].slice(0, 6).map((r) => `<li>${esc(r)}</li>`).join('')}</ul>`);
            }
            return failed;
        }

        async function addTargets(ids) {
            const fresh = ids.filter((id) => id && id !== state.sourceId && !state.targets.includes(id));
            if (!fresh.length) return;
            state.targets.push(...fresh);
            renderAll();
            const failed = await loadTargetStates(fresh);
            if (failed.length) state.targets = state.targets.filter((id) => !failed.includes(id));
            renderAll();
        }

        function removeTarget(id) {
            state.targets = state.targets.filter((t) => t !== id);
            state.edits.delete(id);
            renderAll();
        }

        // ─── Step 3: price change ──────────────────────────────────────────
        function renderAdjust() {
            const ready = isReady();
            els.adjustCard.classList.toggle('is-locked', !ready);

            const { mode, value } = state.adjust;
            els.adjustMode.querySelectorAll('button').forEach((btn) => {
                const active = btn.dataset.mode === mode;
                btn.classList.toggle('is-active', active);
                btn.setAttribute('aria-checked', active ? 'true' : 'false');
            });
            els.adjustExtra.hidden = mode === 'same';
            els.adjustUnit.textContent = mode === 'amount' ? '₹' : '%';
            els.roundSelect.disabled = mode === 'same';

            // Example with the first copied item
            const sample = state.sourceItems.find((i) => i.sourcePrice > 0);
            if (mode !== 'same' && value && sample) {
                els.adjustExample.hidden = false;
                els.adjustExample.innerHTML = `Example: <strong>${esc(sample.name)}</strong> — ${formatRs(sample.sourcePrice)} → <strong>${formatRs(adjustedPrice(sample.sourcePrice))}</strong> (${mode === 'percent' ? `${signed(value)}%` : `${signed(value)} ₹`})`;
            } else if (mode !== 'same' && !value) {
                els.adjustExample.hidden = false;
                els.adjustExample.textContent = 'Enter a number above, e.g. 5 to raise every price by 5 or -5 to lower it. 0 keeps the prices the same.';
            } else {
                els.adjustExample.hidden = true;
            }

            // Ask what to do with prices the targets already have (only when it matters)
            const withExisting = state.targets.filter((id) => {
                const tState = state.targetStates.get(id);
                return tState && state.sourceItems.some((item) => tState.existingPrices && tState.existingPrices[item.key] !== undefined);
            });
            els.existingChoice.hidden = !ready || !withExisting.length;
            if (withExisting.length) {
                if (withExisting.length === 1) {
                    const tState = state.targetStates.get(withExisting[0]);
                    const overlap = state.sourceItems.filter((item) => tState.existingPrices[item.key] !== undefined).length;
                    els.existingText.textContent = overlap === 1
                        ? `${nameOf(withExisting[0])} already has a price for 1 of these items. What should happen to it?`
                        : `${nameOf(withExisting[0])} already has prices for ${overlap} of these items. What should happen to them?`;
                } else {
                    els.existingText.textContent = `${withExisting.length} of the selected franchisees already have prices for some of these items. What should happen to those prices?`;
                }
            }
            root.querySelectorAll('input[name="tp-existing"]').forEach((input) => {
                input.checked = input.value === (state.keepExisting ? 'keep' : 'replace');
            });
        }

        // ─── Step 4: summary, item-wise check, save ────────────────────────
        function chip(cls, text) {
            return `<span class="tp-badge ${cls}">${text}</span>`;
        }

        function renderSummary(overall) {
            const ready = isReady();
            els.reviewCard.classList.toggle('is-locked', !ready);
            els.reviewToggle.hidden = !ready || !allTargetStatesLoaded();

            if (!state.sourceId || !state.sourceUser) {
                els.summaryList.innerHTML = '<div class="tp-locked-msg">Choose a franchisee in step 1 and at least one franchisee in step 2.</div>';
                return;
            }
            if (!state.sourceItems.length) {
                els.summaryList.innerHTML = '<div class="tp-locked-msg">The selected franchisee has no prices to copy. Choose another one in step 1.</div>';
                return;
            }
            if (!state.targets.length) {
                els.summaryList.innerHTML = '<div class="tp-locked-msg">Now tick at least one franchisee in step 2.</div>';
                return;
            }

            const sums = new Map(overall.perTarget.map((s) => [s.targetId, s]));
            els.summaryList.innerHTML = state.targets.map((id) => {
                const u = userOf(id) || {};
                const s = sums.get(id);
                const isActive = state.review.open && state.review.targetId === id;
                const chips = !s
                    ? chip('tp-badge-muted', 'Checking current prices...')
                    : [
                        s.new ? chip('tp-badge-new', `${s.new} new`) : '',
                        s.change ? chip('tp-badge-warn', `${s.change} will be replaced`) : '',
                        s.adjusted ? chip('tp-badge-info', `${s.adjusted} moved to allowed range`) : '',
                        s.raises ? chip('tp-badge-warn', `${s.raises} also raise its users' price`) : '',
                        s.same ? chip('tp-badge-muted', `${s.same} already same`) : '',
                        s.kept ? chip('tp-badge-muted', `${s.kept} kept`) : '',
                        s.excluded ? chip('tp-badge-muted', `${s.excluded} unticked`) : '',
                        s.problem ? chip('tp-badge-danger', `${s.problem} cannot be copied`) : '',
                        !s.toSave.length ? chip('tp-badge-muted', 'Nothing to save') : '',
                    ].join('');
                return `
                    <div class="tp-sum-row${isActive ? ' is-active' : ''}">
                        <div class="tp-sum-name">
                            <div class="tp-picker-name">${esc(fullLabel(u) || id)} <span class="tp-badge tp-badge-role">${esc(ROLE_LABELS[u.role] || u.role || '')}</span></div>
                            <div class="tp-picker-sub">${s ? `<strong>${s.toSave.length}</strong> ${s.toSave.length === 1 ? 'price' : 'prices'} will be saved` : ''}</div>
                        </div>
                        <div class="tp-sum-chips">${chips}</div>
                        <div class="tp-sum-actions">
                            ${s ? `<button type="button" class="tp-btn tp-btn-sm ${isActive ? 'tp-btn-primary' : 'tp-btn-outline'}" data-action="review" data-id="${esc(id)}"><i class="fas fa-list"></i> ${isActive ? 'Showing items' : 'See items'}</button>` : ''}
                            <button type="button" class="tp-btn tp-btn-ghost" data-action="remove" data-id="${esc(id)}" title="Remove this franchisee" aria-label="Remove ${esc(u.username || '')}"><i class="fas fa-times"></i></button>
                        </div>
                    </div>`;
            }).join('');
        }

        function renderSaveBar(overall) {
            const ready = isReady();
            els.saveBar.hidden = !ready;
            if (!ready) return;
            const { total } = overall;
            const statesReady = allTargetStatesLoaded();
            const parts = [];
            if (!statesReady) {
                parts.push('Checking the current prices of the selected franchisees...');
            } else if (total.toSave) {
                parts.push(`<strong>${plural(total.toSave, 'price')}</strong> will be saved for <strong>${plural(state.targets.length, 'franchisee')}</strong>`);
                const details = [];
                if (total.new) details.push(`${total.new} new`);
                if (total.change) details.push(`<span style="color:var(--tp-warn); font-weight:700;">${total.change} replaced</span>`);
                if (details.length) parts.push(`(${details.join(', ')})`);
                if (total.problem) parts.push(`<br><span style="color:var(--tp-danger);">${plural(total.problem, 'item')} cannot be copied —</span> <button type="button" class="tp-link-btn" data-action="show-problems">see why</button>`);
            } else {
                parts.push('Nothing to save: every item is already the same, kept, unticked or cannot be copied.');
                if (total.problem) parts.push(`<button type="button" class="tp-link-btn" data-action="show-problems">See items that cannot be copied</button>`);
            }
            els.saveBarText.innerHTML = parts.join(' ');
            els.submitBtn.disabled = state.isSaving || !statesReady || total.toSave === 0;
            els.submitBtn.querySelector('span').textContent = state.isSaving
                ? 'Saving...'
                : (total.toSave ? `Copy ${plural(total.toSave, 'price')}` : 'Copy prices');
        }

        function rowStatusBadge(r) {
            switch (r.status) {
                case 'new': return chip('tp-badge-new', r.isManual ? 'New · your price' : 'New');
                case 'change': return chip('tp-badge-warn', r.isManual ? 'Replace · your price' : 'Will be replaced');
                case 'same': return chip('tp-badge-muted', 'Already same');
                case 'kept': return chip('tp-badge-muted', 'Kept');
                case 'excluded': return chip('tp-badge-muted', 'Not copied');
                default: return chip('tp-badge-danger', 'Cannot be copied');
            }
        }

        function filterRows(rows) {
            const { search, type, show } = state.review;
            const term = search.trim().toLowerCase();
            return rows.filter((r) => {
                if (type !== 'all' && r.item.type !== type) return false;
                if (show === 'save' && !r.willSave) return false;
                if (show === 'new' && r.status !== 'new') return false;
                if (show === 'change' && r.status !== 'change') return false;
                if (show === 'adjusted' && !(r.isAdjusted && r.willSave)) return false;
                if (show === 'problem' && r.status !== 'problem') return false;
                if (show === 'skip' && r.willSave) return false;
                if (term && !`${r.item.name} ${r.item.shortName || ''}`.toLowerCase().includes(term)) return false;
                return true;
            });
        }

        function rowCells(r) {
            const editable = !r.blocked && r.status !== 'excluded' && r.status !== 'kept';
            const inputCls = r.status === 'problem' && !r.blocked ? 'is-error' : (r.isManual ? 'is-manual' : '');
            return {
                include: `<input type="checkbox" class="tp-row-include" ${r.status !== 'excluded' ? 'checked' : ''} ${r.blocked ? 'disabled' : ''} aria-label="Copy ${esc(r.item.name)}">`,
                price: `<input type="number" class="tp-cell-input tp-row-price ${inputCls}" step="0.01" min="0" inputmode="decimal"
                            value="${r.price !== null ? r.price : ''}" placeholder="—" ${editable ? '' : 'disabled'}
                            title="Type a price to set it yourself; clear it to go back to the copied price">`,
                result: `
                    <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                        ${rowStatusBadge(r)}
                        ${r.isManual ? '<button type="button" class="tp-link-btn tp-row-undo" style="font-size:11px;">undo</button>' : ''}
                    </div>
                    ${r.note ? `<div class="tp-sub">${esc(r.note)}</div>` : ''}`,
            };
        }

        function renderReview() {
            const show = state.review.open && isReady() && allTargetStatesLoaded();
            els.review.hidden = !show;
            const toggleLabel = els.reviewToggle.querySelector('span');
            if (toggleLabel) toggleLabel.textContent = show ? 'Hide item-wise prices' : 'See item-wise prices';
            if (!show) return;

            if (!state.targets.includes(state.review.targetId)) state.review.targetId = state.targets[0];
            const targetId = state.review.targetId;
            const target = userOf(targetId) || {};

            els.reviewTabs.innerHTML = state.targets.length > 1
                ? `<span>Showing prices for:</span>${state.targets.map((id) => `
                    <button type="button" class="tp-chip${id === targetId ? ' is-active' : ''}" data-action="review-tab" data-id="${esc(id)}">${esc(nameOf(id))}</button>`).join('')}`
                : `<span>Showing prices for <strong>${esc(fullLabel(target))}</strong></span>`;
            els.colSource.textContent = `${state.sourceUser ? state.sourceUser.username : 'Source'} price`;
            els.colCurrent.textContent = `${target.username || 'Target'} now`;

            const rows = filterRows(summarize(targetId).rows);
            const total = rows.length;
            const pages = Math.max(1, Math.ceil(total / state.review.perPage));
            if (state.review.page > pages) state.review.page = pages;
            const startIdx = (state.review.page - 1) * state.review.perPage;
            const pageRows = rows.slice(startIdx, startIdx + state.review.perPage);

            if (!pageRows.length) {
                els.reviewTbody.innerHTML = '<tr><td colspan="7"><div class="tp-empty">No items match this search / filter.</div></td></tr>';
                els.checkPage.checked = false;
                els.checkPage.disabled = true;
                els.pageInfo.textContent = 'Showing 0 of 0';
                els.pageControls.innerHTML = '';
                return;
            }

            const tickable = pageRows.filter((r) => !r.blocked);
            els.checkPage.disabled = !tickable.length;
            els.checkPage.checked = tickable.length > 0 && tickable.every((r) => r.status !== 'excluded');

            els.reviewTbody.innerHTML = pageRows.map((r) => {
                const cells = rowCells(r);
                const cls = [
                    r.status === 'excluded' || r.status === 'kept' || r.status === 'same' ? 'is-off' : '',
                    r.status === 'problem' ? 'is-problem' : '',
                ].filter(Boolean).join(' ');
                return `
                    <tr data-key="${esc(r.item.key)}" class="${cls}">
                        <td style="text-align:center;">${cells.include}</td>
                        <td>
                            <div style="font-weight:600;">${esc(r.item.name)}</div>
                            <div class="tp-sub">${esc(TYPE_LABELS[r.item.type] || r.item.typeLabel || '')}${r.item.shortName ? ` · ${esc(r.item.shortName)}` : ''}</div>
                        </td>
                        <td class="tp-mono">${r.mrp > 0 ? formatRs(r.mrp) : '—'}</td>
                        <td class="tp-mono">${formatRs(r.item.sourcePrice)}</td>
                        <td class="tp-mono">${r.current !== null ? formatRs(r.current) : '<span class="tp-badge tp-badge-muted">Not set</span>'}</td>
                        <td class="tp-row-price-cell">
                            ${cells.price}
                            ${r.floor !== null ? `<div class="tp-sub">Min ${formatRs(r.floor)}</div>` : ''}
                        </td>
                        <td class="tp-row-result">${cells.result}</td>
                    </tr>`;
            }).join('');

            els.pageInfo.textContent = `Showing ${startIdx + 1}–${startIdx + pageRows.length} of ${plural(total, 'item')}`;
            renderPagination(pages);
        }

        function renderPagination(pages) {
            els.pageControls.innerHTML = '';
            if (pages <= 1) return;
            const current = state.review.page;
            const addBtn = (label, page, disabled, active) => {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = `tp-page-btn${active ? ' active' : ''}`;
                btn.textContent = label;
                btn.disabled = disabled;
                btn.addEventListener('click', () => {
                    state.review.page = page;
                    renderReview();
                });
                els.pageControls.appendChild(btn);
            };
            addBtn('‹', current - 1, current === 1, false);
            let gap = false;
            for (let p = 1; p <= pages; p += 1) {
                if (p === 1 || p === pages || Math.abs(p - current) <= 2) {
                    addBtn(String(p), p, false, p === current);
                    gap = false;
                } else if (!gap) {
                    const span = document.createElement('span');
                    span.textContent = '…';
                    span.style.padding = '0 4px';
                    els.pageControls.appendChild(span);
                    gap = true;
                }
            }
            addBtn('›', current + 1, current === pages, false);
        }

        // Summary + save bar only (keeps focus in the item table while typing)
        function renderResults() {
            const overall = overallSummary();
            renderSummary(overall);
            renderSaveBar(overall);
            return overall;
        }

        function renderAll() {
            renderSourceSummary();
            renderTargets();
            renderAdjust();
            renderResults();
            renderReview();
        }

        function openReview(targetId, show) {
            state.review.open = true;
            if (targetId) state.review.targetId = targetId;
            if (show) {
                state.review.show = show;
                els.itemShow.value = show;
            }
            state.review.page = 1;
            renderResults();
            renderReview();
            els.review.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }

        // ─── Confirm & save ────────────────────────────────────────────────
        function adjustmentText() {
            const { mode, value, round } = state.adjust;
            if (mode === 'same' || !value) return 'Same prices as the source';
            const base = mode === 'percent' ? `${signed(value)}% on every price` : `${signed(value)} ₹ on every price`;
            return round > 0 ? `${base}, rounded to the nearest ₹${round}` : base;
        }

        function openConfirm() {
            const overall = renderResults();
            const { total, perTarget } = overall;
            if (!total.toSave) {
                showBanner('warn', 'There is nothing to save. Check the item-wise prices in step 4.');
                return;
            }

            let html = `
                <div>Copy prices from <strong>${esc(fullLabel(state.sourceUser))}</strong></div>
                <div style="color:var(--tp-muted); font-size:12px;">Price change: ${esc(adjustmentText())}</div>
                <table class="tp-modal-table">
                    <thead><tr><th>To franchisee</th><th>New</th><th>Replaced</th><th>Not copied</th></tr></thead>
                    <tbody>
                        ${perTarget.map((s) => {
                            const u = userOf(s.targetId) || {};
                            const skipped = s.same + s.kept + s.excluded + s.problem;
                            return `<tr>
                                <td><strong>${esc(u.username || s.targetId)}</strong><div class="tp-sub">${esc(u.fullName || '')}</div></td>
                                <td class="tp-mono">${s.new}</td>
                                <td class="tp-mono" style="${s.change ? 'color:var(--tp-warn); font-weight:700;' : ''}">${s.change}</td>
                                <td class="tp-mono">${skipped}</td>
                            </tr>`;
                        }).join('')}
                    </tbody>
                </table>`;

            if (total.change) {
                html += `<div class="tp-alert-box warn"><i class="fas fa-exclamation-triangle"></i>
                    <strong>${plural(total.change, 'price')}</strong> that ${total.change === 1 ? 'is' : 'are'} already set will be <strong>replaced</strong> with the new price.</div>`;
            }
            if (total.raises) {
                html += `<div class="tp-alert-box warn"><i class="fas fa-level-up-alt"></i>
                    For <strong>${plural(total.raises, 'item')}</strong>, some users under the selected franchisee(s) currently pay less than the new price.
                    <label><input type="checkbox" id="tp-modal-raise" checked>
                        <span>Raise those users to the new price too (recommended, so nobody pays less than their parent). If you untick this, these items are skipped.</span>
                    </label></div>`;
            }
            if (total.problem) {
                html += `<div class="tp-alert-box info"><i class="fas fa-info-circle"></i>
                    ${plural(total.problem, 'item')} cannot be copied and will be skipped (see "Need attention" in the item-wise list).</div>`;
            }

            els.modalBody.innerHTML = html;
            els.modalConfirm.querySelector('span').textContent = `Yes, copy ${plural(total.toSave, 'price')}`;
            els.modal.classList.add('show');
            els.modalConfirm.focus();
        }

        const closeConfirm = () => els.modal.classList.remove('show');

        async function executeTransfer() {
            if (state.isSaving) return;
            const { perTarget } = overallSummary();
            const raiseBox = byId('tp-modal-raise');
            const raiseChildren = raiseBox ? raiseBox.checked : false;
            const transfers = perTarget
                .filter((s) => s.toSave.length)
                .map((s) => ({
                    targetId: s.targetId,
                    overwriteExisting: !state.keepExisting,
                    raiseChildren,
                    items: s.toSave.map((r) => ({
                        type: r.item.type,
                        testId: r.item.id,
                        testName: r.item.name,
                        price: r.price,
                    })),
                }));
            closeConfirm();
            if (!transfers.length) return;

            state.isSaving = true;
            renderResults();
            showBanner('', '');
            showLoader(`Saving prices for ${plural(transfers.length, 'franchisee')}...`);
            try {
                const res = await apiFetch('/api/v1/user/transfer-pricing/apply', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ sourceId: state.sourceId, transfers }),
                });

                const results = Array.isArray(res.results) ? res.results : [];
                const perTargetLines = results.map((r) => {
                    const bits = [`${r.newlyAssignedCount || 0} new`, `${r.overwrittenCount || 0} replaced`];
                    if (r.raisedDownlineCount) bits.push(`${r.raisedDownlineCount} of its users raised`);
                    if (r.failedCount) bits.push(`${r.failedCount} not copied`);
                    return `<li><strong>${esc(r.username)}</strong>: ${bits.join(', ')}</li>`;
                });
                const failedLines = results
                    .flatMap((r) => (r.failedItems || []).map((f) => `<li>${esc(r.username)} · ${esc(f.testName || f.testId)}: ${esc(f.reason)}</li>`))
                    .slice(0, 8);

                let msg = `<strong>${esc(res.message || 'Prices copied.')}</strong>`;
                if (perTargetLines.length > 1 || res.failedCount) msg += `<ul>${perTargetLines.join('')}</ul>`;
                if (failedLines.length) {
                    msg += `<div style="margin-top:6px;">Not copied:</div><ul>${failedLines.join('')}</ul>`;
                    if (res.failedCount > failedLines.length) msg += `<div>…and ${res.failedCount - failedLines.length} more.</div>`;
                }
                showBanner(res.failedCount ? 'warn' : 'success', msg, { scroll: true });

                // Show the saved state: fresh counts, current prices and source prices
                // (a failed reload here must not look like a failed save)
                state.edits.clear();
                await Promise.all([
                    loadFranchisees({ quiet: true }).catch(() => {}),
                    loadTargetStates(state.targets, { force: true }).then((failed) => {
                        if (failed.length) state.targets = state.targets.filter((id) => !failed.includes(id));
                    }).catch(() => {}),
                    reloadSourceItems(),
                ]);
            } catch (err) {
                const unknown = !err.status || err.status >= 500;
                showBanner('error', unknown
                    ? `<strong>Saving did not finish.</strong> ${esc(err.message)} Some prices may have been saved — click <strong>Refresh</strong> to see the current prices before trying again.`
                    : `<strong>Prices were not saved.</strong> ${esc(err.message)}`, { scroll: true });
            } finally {
                state.isSaving = false;
                hideLoader();
                renderAll();
            }
        }

        // ─── Data loading ──────────────────────────────────────────────────
        async function loadFranchisees({ quiet = false } = {}) {
            if (!quiet) showLoader('Loading franchisees...');
            try {
                const data = await apiFetch('/api/v1/user/transfer-pricing/franchisees');
                state.franchisees = Array.isArray(data.franchisees) ? data.franchisees : [];
                state.franchiseeById = new Map(state.franchisees.map((u) => [u._id, u]));
                state.loaded = true;
                // drop selections that no longer exist
                state.targets = state.targets.filter((id) => state.franchiseeById.get(id) && state.franchiseeById.get(id).canBeTarget);
                renderSourceOptions();
            } catch (err) {
                if (quiet) throw err; // keep the list already shown
                state.loaded = true;
                showBanner('error', `Could not load franchisees: ${esc(err.message)}`);
                renderAll();
                els.sourceSelect.innerHTML = '<option value="">Could not load franchisees</option>';
                els.targetPicker.innerHTML = '<div class="tp-empty">Could not load franchisees. Click Refresh to try again.</div>';
                throw err;
            } finally {
                if (!quiet) hideLoader();
            }
        }

        async function reloadSourceItems() {
            if (!state.sourceId) return;
            try {
                const data = await apiFetch(`/api/v1/user/transfer-pricing/source-prices?sourceId=${encodeURIComponent(state.sourceId)}`);
                state.sourceUser = data.sourceUser || state.sourceUser;
                state.sourceItems = Array.isArray(data.items) ? data.items : state.sourceItems;
            } catch (_) {
                // keep the prices already shown
            }
        }

        async function refreshAll() {
            showBanner('', '');
            try {
                await loadFranchisees();
            } catch (_) {
                return;
            }
            if (state.sourceId && !state.franchiseeById.has(state.sourceId)) {
                await loadSource('');
            } else if (state.sourceId) {
                await loadSource(state.sourceId);
            }
            const ids = [...state.targets];
            const failed = await loadTargetStates(ids, { force: true });
            if (failed.length) state.targets = state.targets.filter((id) => !failed.includes(id));
            renderAll();
        }

        // ─── Events ────────────────────────────────────────────────────────
        els.bannerClose.addEventListener('click', () => showBanner('', ''));
        els.refreshBtn.addEventListener('click', refreshAll);

        els.sourceSearch.addEventListener('input', renderSourceOptions);
        els.sourceSelect.addEventListener('change', () => loadSource(els.sourceSelect.value));
        els.sourceSummary.addEventListener('click', (e) => {
            if (e.target.closest('[data-action="retry-source"]')) loadSource(state.sourceId);
        });

        els.targetSearch.addEventListener('input', renderTargets);
        els.targetFilterChips.addEventListener('click', (e) => {
            const btn = e.target.closest('.tp-chip');
            if (!btn) return;
            els.targetFilterChips.querySelectorAll('.tp-chip').forEach((c) => c.classList.toggle('is-active', c === btn));
            state.targetFilter = btn.dataset.filter;
            renderTargets();
        });
        els.targetPicker.addEventListener('change', (e) => {
            const cb = e.target.closest('input[type="checkbox"]');
            if (!cb) return;
            if (cb.checked) addTargets([cb.value]);
            else removeTarget(cb.value);
        });
        els.selectAllNewBtn.addEventListener('click', () => {
            const ids = state.franchisees
                .filter((u) => u.canBeTarget && u._id !== state.sourceId && priceCount(u) === 0)
                .map((u) => u._id);
            if (!ids.length) {
                showBanner('info', 'There is no new franchisee (without prices) to select.');
                return;
            }
            addTargets(ids);
        });
        els.clearTargetsBtn.addEventListener('click', () => {
            state.targets = [];
            state.edits.clear();
            state.review.open = false;
            renderAll();
        });

        // Step 3
        const adjustChanged = () => {
            state.review.page = 1;
            renderAdjust();
            renderResults();
            renderReview();
        };
        els.adjustMode.addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-mode]');
            if (!btn) return;
            state.adjust.mode = btn.dataset.mode;
            if (state.adjust.mode !== 'same' && !state.adjust.value) {
                setTimeout(() => els.adjustValue.focus(), 0);
            }
            adjustChanged();
        });
        els.adjustValue.addEventListener('input', () => {
            const n = parseFloat(els.adjustValue.value);
            state.adjust.value = Number.isFinite(n) ? n : 0;
            adjustChanged();
        });
        els.adjustQuick.addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-val]');
            if (!btn) return;
            state.adjust.value = Number(btn.dataset.val);
            els.adjustValue.value = btn.dataset.val;
            adjustChanged();
        });
        els.roundSelect.addEventListener('change', () => {
            state.adjust.round = Number(els.roundSelect.value) || 0;
            adjustChanged();
        });
        els.existingChoice.addEventListener('change', (e) => {
            if (e.target.name !== 'tp-existing') return;
            state.keepExisting = e.target.value === 'keep';
            adjustChanged();
        });

        // Step 4: summary list & save bar
        els.reviewToggle.addEventListener('click', () => {
            if (state.review.open) {
                state.review.open = false;
                renderResults();
                renderReview();
            } else {
                openReview(state.review.targetId || state.targets[0]);
            }
        });
        els.summaryList.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-action]');
            if (!btn) return;
            if (btn.dataset.action === 'remove') removeTarget(btn.dataset.id);
            if (btn.dataset.action === 'review') openReview(btn.dataset.id);
        });
        els.saveBar.addEventListener('click', (e) => {
            if (!e.target.closest('[data-action="show-problems"]')) return;
            const firstWithProblem = overallSummary().perTarget.find((s) => s.problem);
            openReview(firstWithProblem ? firstWithProblem.targetId : state.targets[0], 'problem');
        });

        // Item-wise table
        els.reviewTabs.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-action="review-tab"]');
            if (!btn) return;
            state.review.targetId = btn.dataset.id;
            state.review.page = 1;
            renderResults();
            renderReview();
        });
        els.itemSearch.addEventListener('input', () => {
            state.review.search = els.itemSearch.value;
            state.review.page = 1;
            renderReview();
        });
        els.itemType.addEventListener('change', () => {
            state.review.type = els.itemType.value;
            state.review.page = 1;
            renderReview();
        });
        els.itemShow.addEventListener('change', () => {
            state.review.show = els.itemShow.value;
            state.review.page = 1;
            renderReview();
        });
        els.resetEditsBtn.addEventListener('click', () => {
            state.edits.delete(state.review.targetId);
            renderResults();
            renderReview();
        });
        els.checkPage.addEventListener('change', () => {
            const targetId = state.review.targetId;
            const keys = [...els.reviewTbody.querySelectorAll('tr[data-key]')].map((tr) => tr.dataset.key);
            const excluded = !els.checkPage.checked;
            const items = new Map(state.sourceItems.map((i) => [i.key, i]));
            keys.forEach((key) => {
                const item = items.get(key);
                if (item && !evaluate(targetId, item).blocked) setEdit(targetId, key, { excluded });
            });
            renderResults();
            renderReview();
        });

        const itemForRow = (tr) => state.sourceItems.find((i) => i.key === tr.dataset.key) || null;

        els.reviewTbody.addEventListener('change', (e) => {
            const tr = e.target.closest('tr[data-key]');
            if (!tr) return;
            if (e.target.classList.contains('tp-row-include')) {
                setEdit(state.review.targetId, tr.dataset.key, { excluded: !e.target.checked });
                renderResults();
                renderReview();
            } else if (e.target.classList.contains('tp-row-price') && e.target.value.trim() === '') {
                // emptied box: show the copied price it went back to (no table redraw, so Tab keeps working)
                const item = itemForRow(tr);
                const r = item ? evaluate(state.review.targetId, item) : null;
                if (r && r.price !== null) e.target.value = r.price;
            }
        });

        // Typing a price updates that row and the totals without redrawing the table
        els.reviewTbody.addEventListener('input', (e) => {
            if (!e.target.classList.contains('tp-row-price')) return;
            const tr = e.target.closest('tr[data-key]');
            const item = tr && itemForRow(tr);
            if (!item) return;
            const targetId = state.review.targetId;
            const txt = e.target.value.trim();
            const typed = txt === '' ? undefined : round2(parseFloat(txt));
            setEdit(targetId, item.key, { price: txt === '' ? undefined : (Number.isFinite(typed) ? typed : NaN) });
            const r = evaluate(targetId, item);
            const cells = rowCells(r);
            tr.querySelector('.tp-row-result').innerHTML = cells.result;
            tr.classList.toggle('is-problem', r.status === 'problem');
            tr.classList.toggle('is-off', r.status === 'same');
            e.target.classList.toggle('is-error', r.status === 'problem');
            e.target.classList.toggle('is-manual', r.isManual && r.status !== 'problem');
            renderResults();
        });

        els.reviewTbody.addEventListener('click', (e) => {
            if (!e.target.classList.contains('tp-row-undo')) return;
            const tr = e.target.closest('tr[data-key]');
            if (!tr) return;
            setEdit(state.review.targetId, tr.dataset.key, { price: undefined });
            renderResults();
            renderReview();
        });

        // Save
        els.submitBtn.addEventListener('click', openConfirm);
        els.modalClose.addEventListener('click', closeConfirm);
        els.modalCancel.addEventListener('click', closeConfirm);
        els.modalConfirm.addEventListener('click', executeTransfer);
        els.modal.addEventListener('click', (e) => {
            if (e.target === els.modal) closeConfirm();
        });
        const onKeyDown = (e) => {
            if (!root.isConnected) {
                document.removeEventListener('keydown', onKeyDown);
                return;
            }
            if (e.key === 'Escape' && els.modal.classList.contains('show')) closeConfirm();
        };
        document.addEventListener('keydown', onKeyDown);

        renderAll();
        loadFranchisees().then(renderAll).catch(() => {});
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', start);
    } else {
        start();
    }
})();
