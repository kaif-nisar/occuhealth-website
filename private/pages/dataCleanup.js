// Super Admin -> Data Cleanup page.
// Loaded as a classic script on every visit, so everything lives inside an IIFE.
(function () {
    "use strict";

    const root = document.getElementById("dcRoot");
    if (!root) return;

    const API = "/api/v1/data-cleanup";
    const POLL_ACTIVE_MS = 2500;
    const POLL_IDLE_MS = 15000;
    const PREVIEW_VALID_MS = 60 * 60 * 1000;

    const state = {
        meta: null,
        settings: null,
        overview: null,
        tenants: null,
        selectedTenants: new Set(),
        active: null,
        watchers: new Map(), // runId -> callback
        destroyed: false,
        pollTimer: null,
        countdownTimer: null,
        loadedTabs: new Set(["overview"]),
    };

    const $ = (selector) => root.querySelector(selector);
    const $$ = (selector) => [...root.querySelectorAll(selector)];

    /* ---------------- formatting ---------------- */
    const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
    const num = (value) => (Number(value) || 0).toLocaleString("en-IN");
    function bytes(value) {
        const n = Number(value);
        if (!Number.isFinite(n) || n <= 0) return n === 0 ? "0 B" : "—";
        const units = ["B", "KB", "MB", "GB", "TB"];
        const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
        const v = n / 1024 ** i;
        return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
    }
    const date = (value) => (value ? new Date(value).toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—");
    const day = (value) => (value ? new Date(value).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" }) : "—");
    function duration(ms) {
        const s = Math.round((Number(ms) || 0) / 1000);
        if (s < 60) return `${s}s`;
        if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
        return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
    }
    const pct = (part, whole) => (whole > 0 ? Math.max(0, Math.min(100, (part / whole) * 100)) : 0);

    /* ---------------- API ---------------- */
    async function api(path, { method = "GET", body } = {}) {
        const headers = { Accept: "application/json" };
        const token = localStorage.getItem("accessToken");
        if (token) headers.Authorization = `Bearer ${token}`;
        if (body !== undefined) headers["Content-Type"] = "application/json";
        const response = await fetch(API + path, {
            method,
            headers,
            credentials: "same-origin",
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        let json = null;
        try {
            json = await response.json();
        } catch {
            json = null;
        }
        if (response.status === 403) showForbidden();
        if (!response.ok || json?.success === false) {
            const error = new Error(json?.message || `Request failed (${response.status})`);
            error.status = response.status;
            throw error;
        }
        return json?.data;
    }

    function showForbidden() {
        $("#dcForbidden").classList.remove("dc-hidden");
    }

    function notify(message, type = "info") {
        const box = document.createElement("div");
        box.className = `dc-alert ${type}`;
        box.style.cssText = "position:fixed;right:20px;bottom:20px;z-index:10000;max-width:420px;box-shadow:0 6px 20px rgba(0,0,0,.15)";
        const icon = type === "crit" ? "fa-circle-exclamation" : type === "good" ? "fa-circle-check" : type === "warn" ? "fa-triangle-exclamation" : "fa-circle-info";
        box.innerHTML = `<i class="fas ${icon}"></i><div>${esc(message)}</div>`;
        root.appendChild(box);
        setTimeout(() => box.remove(), type === "crit" ? 9000 : 5000);
    }

    const alertBox = (type, html) => {
        const icon = type === "crit" ? "fa-circle-exclamation" : type === "good" ? "fa-circle-check" : type === "warn" ? "fa-triangle-exclamation" : "fa-circle-info";
        return `<div class="dc-alert ${type}"><i class="fas ${icon}"></i><div>${html}</div></div>`;
    };

    /* ---------------- tooltip (hover on any [data-tip]) ---------------- */
    const tip = $("#dcTip");
    tip.style.whiteSpace = "pre-line";
    root.addEventListener("mousemove", (event) => {
        const target = event.target.closest("[data-tip]");
        if (!target || !root.contains(target)) {
            tip.style.display = "none";
            return;
        }
        tip.textContent = target.getAttribute("data-tip");
        tip.style.display = "block";
        const x = Math.min(window.innerWidth - tip.offsetWidth - 12, event.clientX + 14);
        const y = Math.min(window.innerHeight - tip.offsetHeight - 12, event.clientY + 14);
        tip.style.left = `${x}px`;
        tip.style.top = `${y}px`;
    });
    root.addEventListener("mouseleave", () => { tip.style.display = "none"; });

    /** Horizontal magnitude bars (single hue, sorted by the caller). */
    function barsHtml(rows, { value, label, display, tooltip }) {
        if (!rows.length) return '<div class="dc-empty">No data.</div>';
        const max = Math.max(...rows.map(value), 1);
        return `<div class="dc-bars">${rows.map((row) => `
            <div class="dc-bar-row" data-tip="${esc(tooltip(row))}">
                <div class="dc-bar-name" title="${esc(label(row))}">${esc(label(row))}</div>
                <div class="dc-bar-track"><div class="dc-bar-fill" style="width:${pct(value(row), max).toFixed(2)}%"></div></div>
                <div class="dc-bar-val">${esc(display(row))}</div>
            </div>`).join("")}</div>`;
    }

    function tile(labelText, value, sub = "") {
        return `<div class="dc-tile"><div class="dc-label">${esc(labelText)}</div><div class="dc-value">${esc(value)}</div>${sub ? `<div class="dc-sub">${esc(sub)}</div>` : ""}</div>`;
    }

    /* ---------------- tabs ---------------- */
    $$(".dc-tab").forEach((button) => {
        button.addEventListener("click", () => {
            const name = button.getAttribute("data-dc-tab");
            $$(".dc-tab").forEach((item) => item.classList.toggle("active", item === button));
            $$(".dc-panel").forEach((panel) => panel.classList.toggle("active", panel.getAttribute("data-dc-panel") === name));
            if (!state.loadedTabs.has(name)) {
                state.loadedTabs.add(name);
                if (name === "history") loadHistory();
                if (name === "optimize") renderOptimizeTab();
            }
        });
    });

    /* ================================================================ */
    /* Settings / header                                                 */
    /* ================================================================ */

    function renderAutoPill() {
        const pill = $("#dcAutoPill");
        const s = state.settings;
        if (!s) return;
        if (!s.autoCleanupEnabled) {
            pill.className = "dc-pill";
            pill.innerHTML = '<i class="fas fa-power-off"></i> Auto cleanup: OFF';
        } else if (s.autoPausedReason) {
            pill.className = "dc-pill crit";
            pill.innerHTML = '<i class="fas fa-pause"></i> Auto cleanup: PAUSED';
        } else {
            pill.className = "dc-pill good";
            const next = state.meta?.schedule?.nextRunAt;
            pill.innerHTML = `<i class="fas fa-check"></i> Auto cleanup: ON${next ? ` · next ${esc(date(next))}` : ""}`;
        }
    }

    function renderRules() {
        const p = state.settings.policy;
        const keywords = p.documentedExceptionKeywords.length ? p.documentedExceptionKeywords.join(", ") : "(none)";
        $("#dcRules").innerHTML = [
            `Bookings older than <b>${p.generalRetentionMonths} months</b> are deleted permanently with <b>all</b> their data (results, PDF / customization, attachments, invoices, samples, chats, notifications, LIS data).`,
            `Bookings with a <b>documented test</b> are kept — booking and all its data — for <b>${p.documentedRetentionMonths} months</b>, then deleted.`,
            `Documented tests named <b>${esc(keywords)}</b> do not get this protection: a booking whose only documented tests are these follows the ${p.generalRetentionMonths}-month rule. If it also has any other documented test, it stays protected.`,
            `<b>Cancelled</b> bookings follow the ${p.generalRetentionMonths}-month rule even if documented.`,
            `If a booked test cannot be identified (deleted from the catalogue, broken link) the booking is treated as documented — <b>when in doubt, data is kept longer</b>.`,
            "Every lab (tenant) is processed separately. Before anything is deleted, each booking is checked again in the database; related data is deleted first and the booking last.",
        ].map((line) => `<li>${line}</li>`).join("");
        $("#dcRulesHindi").innerHTML = `<b>हिंदी में:</b> ${p.generalRetentionMonths} महीने से पुरानी सभी बुकिंग्स अपने पूरे डेटा (रिज़ल्ट, PDF/कस्टमाइज़ेशन, अटैचमेंट, इनवॉइस, सैंपल, चैट, नोटिफिकेशन, LIS) के साथ हमेशा के लिए डिलीट होंगी। जिन बुकिंग्स में <b>डॉक्यूमेंटेड टेस्ट</b> है वे और उनका पूरा डेटा ${p.documentedRetentionMonths} महीने तक सुरक्षित रहेंगे। सिर्फ़ <b>${esc(keywords)}</b> वाले डॉक्यूमेंटेड टेस्ट को यह सुरक्षा नहीं मिलती (अगर साथ में कोई दूसरा डॉक्यूमेंटेड टेस्ट है तो बुकिंग सुरक्षित रहेगी)। <b>कैंसिल</b> बुकिंग ${p.generalRetentionMonths} महीने बाद डिलीट होगी, चाहे डॉक्यूमेंटेड हो। जिस टेस्ट की पहचान न हो सके, उस बुकिंग को सुरक्षा के लिए डॉक्यूमेंटेड माना जाता है। हर लैब (tenant) का डेटा अलग-अलग चेक होता है।`;
        $("#dcProtected").innerHTML = (state.meta.protectedData || []).map((item) => `<li>${esc(item)}</li>`).join("");
    }

    function renderCategoryChecks() {
        const container = $("#dcCategories");
        container.innerHTML = state.meta.categories.map((category) => `
            <label class="dc-check" data-cat-box="${esc(category.key)}">
                <input type="checkbox" value="${esc(category.key)}" ${category.key === "bookings" ? "checked" : ""}>
                <span><b>${esc(category.label)}</b><br><span class="dc-small">${esc(category.description)}</span></span>
            </label>`).join("");
        bindBookingsImpliesAll(container);
    }

    /** "Bookings" always deletes every linked data type too, so those boxes are shown ticked and locked. */
    function bindBookingsImpliesAll(container) {
        const sync = () => {
            const bookingsBox = container.querySelector('input[value="bookings"]');
            if (!bookingsBox) return;
            const bookings = bookingsBox.checked;
            container.querySelectorAll("input").forEach((input) => {
                if (input.value === "bookings" || input.value === "orphans") return;
                if (bookings) input.checked = true;
                input.disabled = bookings;
                input.closest(".dc-check").classList.toggle("disabled", bookings);
            });
        };
        container.addEventListener("change", sync);
        sync();
    }

    function fillAutoForm() {
        const s = state.settings;
        $("#dcAutoEnabled").checked = s.autoCleanupEnabled;
        $("#dcTime").value = s.scheduleTime;
        $("#dcTz").value = s.timezone;
        $("#dcAutoOrphans").checked = s.autoIncludeOrphans;
        $("#dcOrphanDay").value = String(s.autoOrphanSweepWeekday);
        $("#dcMaxAuto").value = s.maxBookingsPerAutoRun;
        $("#dcAutoOptimize").checked = s.autoOptimizeAfterCleanup;
        $("#dcGeneral").value = s.policy.generalRetentionMonths;
        $("#dcDocumented").value = s.policy.documentedRetentionMonths;
        $("#dcKeywords").value = s.policy.documentedExceptionKeywords.join(", ");
        $("#dcCloudinary").checked = s.deleteCloudinaryFiles;
        $("#dcBatch").value = s.batchSize;
        $("#dcPause").value = s.pauseBetweenBatchesMs;
        $("#dcQuota").value = s.storageQuotaGB ?? "";

        const autoCats = state.meta.categories.filter((c) => c.key !== "orphans");
        $("#dcAutoCategories").innerHTML = autoCats.map((category) => `
            <label class="dc-check"><input type="checkbox" value="${esc(category.key)}" ${s.autoCategories.includes(category.key) ? "checked" : ""}>
            <span><b>${esc(category.label)}</b></span></label>`).join("");
        if (!$("#dcAutoCategories").dataset.bound) {
            $("#dcAutoCategories").dataset.bound = "1";
            bindBookingsImpliesAll($("#dcAutoCategories"));
        } else {
            $("#dcAutoCategories").dispatchEvent(new Event("change"));
        }

        const info = [];
        if (s.lastAutoRunAt) info.push(`Last auto run: ${date(s.lastAutoRunAt)} (${esc(s.lastAutoRunStatus || "—")})`);
        if (state.meta?.schedule?.nextRunAt) info.push(`Next run: ${date(state.meta.schedule.nextRunAt)}`);
        if (s.updatedBy?.name) info.push(`Settings changed by ${esc(s.updatedBy.name)} on ${date(s.updatedAt)}`);
        $("#dcAutoInfo").innerHTML = info.join(" · ");

        $("#dcPausedAlert").innerHTML = s.autoPausedReason
            ? alertBox("crit", `<b>Auto cleanup is paused.</b> ${esc(s.autoPausedReason)}<div style="margin-top:8px"><button class="dc-btn small" id="dcResume"><i class="fas fa-play"></i> Resume auto cleanup</button></div>`)
            : "";
        const resume = $("#dcResume");
        if (resume) {
            resume.addEventListener("click", async () => {
                if (!window.confirm("Resume automatic cleanup? Check the History tab first to see why it was paused.")) return;
                try {
                    await api("/settings", { method: "PUT", body: { resumeAuto: true } });
                    notify("Auto cleanup resumed.", "good");
                    await loadSettings();
                } catch (error) {
                    notify(error.message, "crit");
                }
            });
        }
    }

    async function loadSettings() {
        const data = await api("/settings");
        state.meta = data;
        state.settings = data.settings;
        renderAutoPill();
        renderRules();
        fillAutoForm();
        if (!$("#dcCategories").children.length) renderCategoryChecks();
    }

    $("#dcSaveSettings").addEventListener("click", async () => {
        const enabling = $("#dcAutoEnabled").checked && !state.settings.autoCleanupEnabled;
        if (enabling && !window.confirm("Turn ON automatic cleanup?\n\nEvery day, bookings older than the retention period and all their data will be deleted PERMANENTLY in the background (documented bookings are kept for the documented period).\n\nMake sure you have a database backup.")) {
            return;
        }
        const body = {
            autoCleanupEnabled: $("#dcAutoEnabled").checked,
            scheduleTime: $("#dcTime").value,
            timezone: $("#dcTz").value.trim(),
            autoCategories: [...$("#dcAutoCategories").querySelectorAll("input:checked")].map((input) => input.value),
            autoIncludeOrphans: $("#dcAutoOrphans").checked,
            autoOrphanSweepWeekday: Number($("#dcOrphanDay").value),
            maxBookingsPerAutoRun: Number($("#dcMaxAuto").value),
            autoOptimizeAfterCleanup: $("#dcAutoOptimize").checked,
            deleteCloudinaryFiles: $("#dcCloudinary").checked,
            batchSize: Number($("#dcBatch").value),
            pauseBetweenBatchesMs: Number($("#dcPause").value),
            storageQuotaGB: $("#dcQuota").value === "" ? null : Number($("#dcQuota").value),
            policy: {
                generalRetentionMonths: Number($("#dcGeneral").value),
                documentedRetentionMonths: Number($("#dcDocumented").value),
                documentedExceptionKeywords: $("#dcKeywords").value.split(",").map((item) => item.trim()).filter(Boolean),
            },
        };
        const button = $("#dcSaveSettings");
        button.disabled = true;
        try {
            await api("/settings", { method: "PUT", body });
            $("#dcSaveInfo").textContent = `Saved ${new Date().toLocaleTimeString("en-IN")}`;
            notify("Settings saved.", "good");
            await loadSettings();
            loadOverview(false);
        } catch (error) {
            notify(error.message, "crit");
        } finally {
            button.disabled = false;
        }
    });

    /* ================================================================ */
    /* Storage overview                                                  */
    /* ================================================================ */

    async function loadOverview(refresh) {
        try {
            const data = await api(`/insights${refresh ? "?refresh=1" : ""}`);
            state.overview = data;
            renderOverview();
            if (state.loadedTabs.has("optimize")) renderOptimizeTab();
        } catch (error) {
            $("#dcTiles").innerHTML = alertBox("crit", esc(error.message));
        }
    }

    function renderOverview() {
        const { storage, limit, server, collections } = state.overview;
        $("#dcTiles").innerHTML = [
            tile("Database size on disk", bytes(storage.totalSize), `${storage.database} · ${num(storage.collections)} collections`),
            tile("Data (uncompressed)", bytes(storage.dataSize), `${num(storage.objects)} records`),
            tile("Index size", bytes(storage.indexSize), "used to make searches fast"),
            tile("Reusable free space", bytes(storage.reusableSize), "freed inside DB files · 'Compact' returns it to disk"),
        ].join("");

        if (limit.bytes) {
            const used = Number(limit.used) || 0;
            const share = pct(used, limit.bytes);
            const level = share >= 90 ? "crit" : share >= 75 ? "warn" : "";
            const status = level === "crit"
                ? '<span class="dc-pill crit"><i class="fas fa-circle-exclamation"></i> Almost full</span>'
                : level === "warn" ? '<span class="dc-pill warn"><i class="fas fa-triangle-exclamation"></i> Getting full</span>'
                    : '<span class="dc-pill good"><i class="fas fa-check"></i> OK</span>';
            $("#dcLimit").innerHTML = `
                <div class="dc-row" style="justify-content:space-between"><b style="color:var(--dc-text);font-size:20px">${share.toFixed(1)}% used</b>${status}</div>
                <div class="dc-meter ${level}" data-tip="${esc(`Used: ${bytes(used)}\nFree: ${bytes(limit.free)}\nLimit: ${bytes(limit.bytes)}`)}"><span style="width:${share.toFixed(2)}%"></span></div>
                <dl class="dc-kv"><dt>Limit</dt><dd>${bytes(limit.bytes)} ${limit.source === "quota" ? "(your plan limit)" : "(disk size)"}</dd>
                <dt>Used</dt><dd>${bytes(used)} ${limit.source === "disk" ? "(whole disk, all files)" : "(this database)"}</dd>
                <dt>Free</dt><dd>${bytes(limit.free)}</dd>
                <dt>This database</dt><dd>${bytes(storage.totalSize)}</dd></dl>`;
        } else {
            $("#dcLimit").innerHTML = `This MongoDB does not report disk size. Set your plan's storage limit in <b>Auto mode &amp; rules → Storage limit</b> to see free space. Database size: <b>${bytes(storage.totalSize)}</b>.`;
        }

        const cache = server.cache;
        $("#dcServer").innerHTML = `<dl class="dc-kv">
            <dt>Version</dt><dd>MongoDB ${esc(server.version)}${server.replicaSet ? ` · replica set "${esc(server.replicaSet)}"` : " · standalone"}</dd>
            <dt>Memory cache</dt><dd>${cache ? `${bytes(cache.usedBytes)} of ${bytes(cache.configuredBytes)} used` : "not available"}</dd>
            <dt>Connections</dt><dd>${server.connections ? `${num(server.connections.current)} open` : "—"}</dd>
            <dt>Running for</dt><dd>${server.uptimeSeconds ? duration(server.uptimeSeconds * 1000) : "—"}</dd></dl>
            ${cache && cache.configuredBytes && cache.usedBytes / cache.configuredBytes > 0.95 ? alertBox("warn", "The memory cache is full: the working data does not fit in RAM, which makes queries slow. Deleting old data and unused indexes helps.") : ""}`;

        const top = collections.slice(0, 12);
        $("#dcCollBars").innerHTML = barsHtml(top, {
            value: (row) => row.footprint,
            label: (row) => (row.label !== row.name ? `${row.label} (${row.name})` : row.name),
            display: (row) => `${bytes(row.footprint)} · ${(row.share * 100).toFixed(1)}%`,
            tooltip: (row) => `${row.name}\nRecords: ${num(row.count)}\nData (uncompressed): ${bytes(row.dataSize)}\nOn disk: ${bytes(row.storageSize)}\nIndexes: ${bytes(row.indexSize)} (${row.nindexes})\nReusable free space: ${bytes(row.reusableSize)}\nAverage record: ${bytes(row.avgObjSize)}`,
        });
        $("#dcCollTable").innerHTML = `<table class="dc-table"><thead><tr><th>Collection</th><th class="num">Records</th><th class="num">Data</th><th class="num">On disk</th><th class="num">Indexes</th><th class="num">Reusable</th><th class="num">Share</th><th>Cleanup</th></tr></thead><tbody>
            ${collections.map((row) => `<tr><td>${esc(row.name)}${row.label !== row.name ? `<div class="dc-small">${esc(row.label)}</div>` : ""}</td><td class="num">${num(row.count)}</td><td class="num">${bytes(row.dataSize)}</td><td class="num">${bytes(row.storageSize)}</td><td class="num">${bytes(row.indexSize)}</td><td class="num">${bytes(row.reusableSize)}</td><td class="num">${(row.share * 100).toFixed(1)}%</td><td>${row.cleanupCategory ? `<span class="dc-tag">${esc(row.cleanupCategory)}</span>` : ""}</td></tr>`).join("")}
            </tbody></table>`;
    }

    $("#dcCollToggle").addEventListener("click", () => {
        const table = $("#dcCollTable");
        const show = table.classList.contains("dc-hidden");
        table.classList.toggle("dc-hidden", !show);
        $("#dcCollBars").classList.toggle("dc-hidden", show);
        $("#dcCollToggle").innerHTML = show ? '<i class="fas fa-chart-bar"></i> Show chart' : '<i class="fas fa-table"></i> Show table';
    });

    $("#dcTenantLoad").addEventListener("click", async () => {
        const button = $("#dcTenantLoad");
        button.disabled = true;
        $("#dcTenantUsage").innerHTML = '<div class="dc-empty"><i class="fas fa-circle-notch fa-spin"></i> Counting records per lab…</div>';
        try {
            const data = await api("/insights/tenants?refresh=1");
            const rows = data.tenants;
            const col = (row, key) => row.collections[key]?.count || 0;
            const other = (row) => row.docs - col(row, "testbookings") - col(row, "reports") - col(row, "customizations");
            $("#dcTenantUsage").innerHTML = `
                ${data.skipped?.length ? alertBox("warn", `Not counted (no lab index on a large collection): ${esc(data.skipped.join(", "))}`) : ""}
                ${barsHtml(rows.slice(0, 15), {
                    value: (row) => row.bytes,
                    label: (row) => row.name,
                    display: (row) => `≈ ${bytes(row.bytes)}`,
                    tooltip: (row) => `${row.name}${row.code ? ` (${row.code})` : ""}\n${Object.values(row.collections).map((c) => `${c.label}: ${num(c.count)} ≈ ${bytes(c.bytes)}`).join("\n")}${row.oldBookings !== null ? `\nBookings older than cutoff: ${num(row.oldBookings)}` : ""}`,
                })}
                <details class="dc-details"><summary>Show table (${rows.length} labs)</summary>
                <div class="dc-table-wrap"><table class="dc-table"><thead><tr><th>Lab</th><th class="num">Bookings</th><th class="num">Older than cutoff</th><th class="num">Reports</th><th class="num">PDF / custom.</th><th class="num">Other records</th><th class="num">≈ Size</th></tr></thead><tbody>
                ${rows.map((row) => `<tr><td>${esc(row.name)} <span class="dc-small">${esc(row.code || "")}</span></td><td class="num">${num(col(row, "testbookings"))}</td><td class="num">${row.oldBookings === null ? "—" : num(row.oldBookings)}</td><td class="num">${num(col(row, "reports"))}</td><td class="num">${num(col(row, "customizations"))}</td><td class="num">${num(other(row))}</td><td class="num">${bytes(row.bytes)}</td></tr>`).join("")}
                </tbody></table></div></details>`;
        } catch (error) {
            $("#dcTenantUsage").innerHTML = alertBox("crit", esc(error.message));
        } finally {
            button.disabled = false;
        }
    });

    /* ================================================================ */
    /* Scope picker                                                      */
    /* ================================================================ */

    root.querySelectorAll('input[name="dcScope"]').forEach((radio) => {
        radio.addEventListener("change", async () => {
            const some = root.querySelector('input[name="dcScope"]:checked').value === "some";
            $("#dcTenantPicker").classList.toggle("dc-hidden", !some);
            if (some && !state.tenants) await loadTenants();
        });
    });

    async function loadTenants() {
        try {
            state.tenants = await api("/tenants");
            renderTenantList();
        } catch (error) {
            $("#dcTenantList").innerHTML = alertBox("crit", esc(error.message));
        }
    }

    function renderTenantList() {
        const query = $("#dcTenantSearch").value.trim().toLowerCase();
        const rows = state.tenants.filter((tenant) => !query || tenant.name.toLowerCase().includes(query) || (tenant.code || "").toLowerCase().includes(query));
        $("#dcTenantList").innerHTML = rows.length
            ? rows.map((tenant) => `<label><input type="checkbox" value="${esc(tenant.tenantId)}" ${state.selectedTenants.has(tenant.tenantId) ? "checked" : ""}> ${esc(tenant.name)} <span class="dc-small">${esc(tenant.code || "")}${tenant.hasBookings ? "" : " · no bookings"}</span></label>`).join("")
            : '<div class="dc-empty">No lab matches.</div>';
        $("#dcTenantCount").textContent = `${state.selectedTenants.size} lab(s) selected`;
    }

    $("#dcTenantSearch").addEventListener("input", () => state.tenants && renderTenantList());
    $("#dcTenantList").addEventListener("change", (event) => {
        const input = event.target;
        if (input.type !== "checkbox") return;
        if (input.checked) state.selectedTenants.add(input.value);
        else state.selectedTenants.delete(input.value);
        $("#dcTenantCount").textContent = `${state.selectedTenants.size} lab(s) selected`;
    });

    /* ================================================================ */
    /* Preview -> confirm -> cleanup                                     */
    /* ================================================================ */

    $("#dcPreviewBtn").addEventListener("click", async () => {
        const categories = [...$("#dcCategories").querySelectorAll("input:checked")].map((input) => input.value);
        const some = root.querySelector('input[name="dcScope"]:checked').value === "some";
        const tenantIds = some ? [...state.selectedTenants] : [];
        if (!categories.length) return notify("Select at least one type of data.", "warn");
        if (some && !tenantIds.length) return notify("Select at least one lab.", "warn");
        const button = $("#dcPreviewBtn");
        button.disabled = true;
        try {
            const data = await api("/preview", { method: "POST", body: { categories, tenantIds } });
            $("#dcPreviewOut").innerHTML = `<div class="dc-card">${alertBox("info", '<i class="fas fa-circle-notch fa-spin"></i> Preview running… nothing is being deleted. You can stay on this page or come back later (History tab).')}</div>`;
            watchRun(data.runId, (run) => renderRunInto($("#dcPreviewOut"), run, { allowConfirm: true }));
            refreshStatus();
        } catch (error) {
            notify(error.message, "crit");
        } finally {
            button.disabled = false;
        }
    });

    function kvTenant(t) {
        return `${esc(t.name)}${t.code ? ` <span class="dc-small">${esc(t.code)}</span>` : ""}`;
    }

    function samplesTable(list, kind) {
        if (!list?.length) return '<div class="dc-small">None.</div>';
        return `<table class="dc-table"><thead><tr><th>Booking</th><th>Patient</th><th>Created</th><th>Status</th><th>Rule</th><th>Reason</th>${kind === "kept" ? "<th>Can be deleted from</th>" : ""}</tr></thead><tbody>
            ${list.map((s) => `<tr><td><b>${esc(s.bookingId)}</b></td><td>${esc(s.patientName)}</td><td>${day(s.createdAt)}</td><td>${esc(s.status)}</td><td><span class="dc-tag ${kind === "kept" ? "keep" : "del"}">${esc(s.classLabel)}</span></td><td class="dc-small">${esc(s.reason)}</td>${kind === "kept" ? `<td>${day(s.eligibleFrom)}</td>` : ""}</tr>`).join("")}
            </tbody></table>`;
    }

    function collectionTable(map, title, emptyText) {
        const rows = Object.entries(map || {}).filter(([, v]) => v.count > 0);
        if (!rows.length) return emptyText ? `<h4>${esc(title)}</h4><div class="dc-small">${esc(emptyText)}</div>` : "";
        const max = Math.max(...rows.map(([, v]) => v.bytes), 1);
        return `<h4>${esc(title)}</h4><div class="dc-table-wrap"><table class="dc-table"><thead><tr><th>Collection</th><th class="num">Records</th><th class="num">Size</th><th style="width:35%"></th></tr></thead><tbody>
            ${rows.map(([key, v]) => `<tr data-tip="${esc(`${v.label || key}\n${num(v.count)} records · ${bytes(v.bytes)}`)}"><td>${esc(v.label || key)} <span class="dc-small">${esc(key)}</span></td><td class="num">${num(v.count)}</td><td class="num">${bytes(v.bytes)}</td><td><div class="dc-bar-track"><div class="dc-bar-fill" style="width:${pct(v.bytes, max).toFixed(2)}%"></div></div></td></tr>`).join("")}
            </tbody></table></div>`;
    }

    function renderRunInto(container, run, { allowConfirm = false } = {}) {
        if (!run) return;
        if (run.type === "optimize") {
            container.innerHTML = renderOptimizeResult(run);
            return;
        }
        const isPreview = run.type === "preview";
        const s = run.summary || {};
        const b = s.bookings || { kept: {} };
        const totals = s.totals || { docs: 0, bytes: 0 };
        const cloud = s.cloudinary || {};
        const verb = isPreview ? "Will be deleted" : "Deleted";
        const statusPill = {
            completed: '<span class="dc-pill good"><i class="fas fa-check"></i> Completed</span>',
            failed: '<span class="dc-pill crit"><i class="fas fa-circle-exclamation"></i> Failed / stopped</span>',
            cancelled: '<span class="dc-pill warn"><i class="fas fa-stop"></i> Stopped</span>',
            interrupted: '<span class="dc-pill warn"><i class="fas fa-plug"></i> Interrupted</span>',
            running: '<span class="dc-pill"><i class="fas fa-circle-notch fa-spin"></i> Running</span>',
        }[run.status] || esc(run.status);
        const kept = b.kept || {};
        const tenants = (run.tenants || []).filter((t) => t.examined || t.docs || t.processed);
        const cut = run.cutoffs || {};

        let html = `<div class="dc-card">
            <div class="dc-row" style="justify-content:space-between;margin-bottom:12px">
                <div><h3 style="margin:0">${isPreview ? "Preview result" : run.trigger === "auto" ? "Auto cleanup result" : "Cleanup result"} ${statusPill}</h3>
                <div class="dc-small">${esc(run.requestedBy?.name || "")} · started ${date(run.startedAt)} · ${duration(run.durationMs)} · ${run.scope?.tenantIds?.length ? `${run.scope.tenantIds.length} selected lab(s)` : "all labs"} · ${esc((run.scope?.categories || []).join(", "))}</div>
                <div class="dc-small">Normal cutoff: older than ${date(cut.generalCutoff)} · Documented cutoff: older than ${date(cut.documentedCutoff)}</div></div>
            </div>`;

        (run.errorLog || []).filter((e) => e.scope === "verification").forEach((e) => { html += alertBox("crit", `<b>Safety check failed — run stopped.</b> ${esc(e.message)}`); });
        if (run.status === "failed" && !(run.errorLog || []).some((e) => e.scope === "verification")) {
            html += alertBox("crit", `The job failed: ${esc((run.errorLog || []).map((e) => e.message).slice(0, 3).join(" | ") || "unknown error")}. Nothing unsafe happened: every step is re-checked, and the next run continues.`);
        }

        html += `<div class="dc-grid">
            ${tile(`Bookings — ${verb.toLowerCase()}`, num(b.processed), `${num(b.examined)} old bookings checked`)}
            ${tile(`Records — ${verb.toLowerCase()}`, num(totals.docs), "bookings + all linked data + leftovers")}
            ${tile(`Space — ${isPreview ? "to free" : "freed"}`, bytes(totals.bytes), "uncompressed size; disk shrinks after Compact")}
            ${tile("Kept (protected)", num((kept.documented || 0) + (kept.uncertain || 0) + (kept.notOldEnough || 0)), `${num(kept.documented)} documented · ${num(kept.uncertain)} unverified · ${num(kept.notOldEnough)} too new`)}
            ${tile("Attachment files", num(isPreview ? cloud.wouldDelete : cloud.deleted), isPreview ? `${num(cloud.shared)} shared files will be kept` : `${num(cloud.alreadyMissing)} already gone · ${num(cloud.failed)} failed · ${num(cloud.keptSettingOff)} kept (setting off)`)}
            ${(b.guardBlocked || b.cloudinaryBlocked) ? tile("Skipped for safety", num((b.guardBlocked || 0) + (b.cloudinaryBlocked || 0)), `${num(b.guardBlocked)} failed DB re-check · ${num(b.cloudinaryBlocked)} file delete failed`) : ""}
        </div>`;
        if (b.capped) html += alertBox("info", isPreview ? "Limits applied." : "The per-run limit was reached; the remaining bookings are deleted on the next run.");

        const classes = Object.entries(b.byClass || {});
        if (classes.length) {
            const labels = state.meta?.retentionClasses || {};
            html += `<h4>Old bookings by rule</h4><div class="dc-table-wrap"><table class="dc-table"><thead><tr><th>Rule</th><th class="num">Checked</th><th class="num">${verb}</th><th class="num">Kept</th></tr></thead><tbody>
                ${classes.map(([cls, v]) => `<tr><td>${esc(labels[cls]?.label || cls)} ${labels[cls]?.retention === "documented" ? '<span class="dc-tag doc">long protection</span>' : ""}</td><td class="num">${num(v.examined)}</td><td class="num">${num(v.eligible)}</td><td class="num">${num(v.examined - v.eligible)}</td></tr>`).join("")}
                </tbody></table></div><div class="dc-small">"${esc(verb)}" here counts eligible bookings before the final database re-check and limits.</div>`;
        }

        html += collectionTable(s.collections, `Data ${isPreview ? "that will be deleted" : "deleted"}, per collection`, isPreview ? "Nothing to delete." : "Nothing was deleted.");
        html += collectionTable(s.orphans, `Leftover records (booking no longer exists) — ${isPreview ? "will be deleted" : "deleted"}`);
        const keptLeftovers = Object.entries(s.orphansKept || {}).filter(([, v]) => v.count > 0);
        if (keptLeftovers.length) html += `<div class="dc-small">Leftovers still inside their retention period (kept): ${keptLeftovers.map(([k, v]) => `${esc(v.label || k)} ${num(v.count)}`).join(", ")}</div>`;

        if (tenants.length) {
            html += `<h4>Per lab (click a row for the bookings and reasons)</h4><div class="dc-table-wrap"><table class="dc-table"><thead><tr><th>Lab</th><th class="num">All bookings</th><th class="num">Old checked</th><th class="num">${verb}</th><th class="num">Kept: documented</th><th class="num">Kept: unverified</th><th class="num">Kept: too new</th><th class="num">Records</th><th class="num">Size</th><th>Next deletion</th></tr></thead><tbody>
                ${tenants.map((t, index) => `<tr class="dc-click" data-tenant-row="${index}"><td>${kvTenant(t)}${t.capped ? ' <span class="dc-tag">limit reached</span>' : ""}</td><td class="num">${t.tenantId ? num(t.totalBookings) : "—"}</td><td class="num">${num(t.examined)}</td><td class="num"><b>${num(t.processed)}</b></td><td class="num">${num(t.kept?.documented)}</td><td class="num">${num(t.kept?.uncertain)}</td><td class="num">${num(t.kept?.notOldEnough)}</td><td class="num">${num(t.docs)}</td><td class="num">${bytes(t.bytes)}</td><td>${day(t.nextEligibleAt)}</td></tr>
                <tr class="dc-hidden" data-tenant-detail="${index}"><td colspan="10" style="background:#fafbfd">
                    <h4 style="margin-top:4px">${esc(verb)} (first ${t.samples?.deleted?.length || 0})</h4>${samplesTable(t.samples?.deleted, "deleted")}
                    <h4>Kept (first ${t.samples?.kept?.length || 0})</h4>${samplesTable(t.samples?.kept, "kept")}
                    ${collectionTable(t.collections, "Records per collection")}
                </td></tr>`).join("")}
                </tbody></table></div>`;
        }

        if (!isPreview) {
            const v = run.verification || {};
            html += `<h4>Verification</h4>${v.passed === false
                ? alertBox("crit", `Verification failed. ${esc((v.notes || []).join(" "))}`)
                : alertBox("good", `All checks passed (${num(v.checks)} checks in ${num(v.batches)} batches). Protected bookings were confirmed still present after every batch.${(v.notes || []).length ? ` ${esc(v.notes.join(" "))}` : ""}`)}`;
            const left = Object.entries(v.leftovers || {});
            if (left.length) html += alertBox("warn", `Records added while the job ran (picked up by the next leftover check): ${left.map(([k, x]) => `${esc(k)} ${num(x.count)}`).join(", ")}`);
            if (run.storageBefore && run.storageAfter) {
                html += `<h4>Database size before → after</h4><dl class="dc-kv">
                    <dt>Data</dt><dd>${bytes(run.storageBefore.dataSize)} → ${bytes(run.storageAfter.dataSize)}</dd>
                    <dt>On disk</dt><dd>${bytes(run.storageBefore.totalSize)} → ${bytes(run.storageAfter.totalSize)}</dd>
                    <dt>Reusable free space</dt><dd>${bytes(run.storageBefore.reusableSize)} → ${bytes(run.storageAfter.reusableSize)}</dd></dl>
                    <div class="dc-small">MongoDB keeps freed space for new data. To shrink the files on disk, run Compact in "Speed / re-index".</div>`;
            }
        }

        const warnings = run.warnings || [];
        if (warnings.length) html += `<details class="dc-details" ${run.status !== "completed" ? "open" : ""}><summary>Notes &amp; warnings (${warnings.length})</summary><ul class="dc-rules">${warnings.map((w) => `<li>${esc(w)}</li>`).join("")}</ul></details>`;
        const otherErrors = (run.errorLog || []).filter((e) => e.scope !== "verification");
        if (otherErrors.length) html += `<details class="dc-details"><summary>Errors (${otherErrors.length})</summary><ul class="dc-rules">${otherErrors.map((e) => `<li>${esc(e.scope)}: ${esc(e.message)}</li>`).join("")}</ul></details>`;
        html += "</div>";

        const usable = isPreview && run.status === "completed" && !run.consumedByRunId && run.finishedAt
            && Date.now() - new Date(run.finishedAt).getTime() < PREVIEW_VALID_MS
            && ((b.processed || 0) > 0 || Object.values(s.orphans || {}).some((x) => x.count > 0));
        if (allowConfirm && usable) {
            html += `<div class="dc-card dc-confirm">
                <h3 style="color:#b42324"><i class="fas fa-triangle-exclamation"></i> Step 2 — Delete permanently</h3>
                <p class="dc-muted">This deletes <b>${num(b.processed)} booking(s)</b> and <b>${num(totals.docs)} record(s)</b> (≈ ${bytes(totals.bytes)}) exactly as shown above. It can never delete more than this preview. Every booking is checked again in the database right before it is deleted.</p>
                <div class="dc-row"><input class="dc-input" id="dcConfirmInput" placeholder="Type ${esc(state.meta?.confirmText || "DELETE")} to confirm" autocomplete="off" style="width:240px">
                <button class="dc-btn danger" id="dcConfirmBtn" disabled><i class="fas fa-trash-can"></i> Delete permanently</button>
                <span class="dc-small" id="dcConfirmTimer"></span></div>
            </div>`;
        } else if (allowConfirm && isPreview && run.status === "completed" && run.consumedByRunId) {
            html += alertBox("info", "This preview was already used for a cleanup. Run a new preview to delete more.");
        } else if (allowConfirm && isPreview && run.status === "completed" && !usable && (b.processed || 0) > 0) {
            html += alertBox("info", "This preview is older than 60 minutes. Run a new preview to delete.");
        }

        container.innerHTML = html;

        container.querySelectorAll("[data-tenant-row]").forEach((row) => {
            row.addEventListener("click", () => {
                const detail = container.querySelector(`[data-tenant-detail="${row.getAttribute("data-tenant-row")}"]`);
                detail?.classList.toggle("dc-hidden");
            });
        });

        const confirmInput = container.querySelector("#dcConfirmInput");
        if (confirmInput) {
            const confirmButton = container.querySelector("#dcConfirmBtn");
            const expected = state.meta?.confirmText || "DELETE";
            confirmInput.addEventListener("input", () => { confirmButton.disabled = confirmInput.value.trim() !== expected; });
            clearInterval(state.countdownTimer);
            const updateTimer = () => {
                const left = PREVIEW_VALID_MS - (Date.now() - new Date(run.finishedAt).getTime());
                const label = container.querySelector("#dcConfirmTimer");
                if (!label) return clearInterval(state.countdownTimer);
                if (left <= 0) {
                    label.textContent = "Preview expired — run a new preview.";
                    confirmButton.disabled = true;
                    confirmInput.disabled = true;
                    clearInterval(state.countdownTimer);
                } else {
                    label.textContent = `Preview valid for ${Math.ceil(left / 60000)} more minute(s).`;
                }
            };
            updateTimer();
            state.countdownTimer = setInterval(updateTimer, 15000);
            confirmButton.addEventListener("click", async () => {
                if (confirmInput.value.trim() !== expected) return;
                if (!window.confirm(`Permanently delete ${num(b.processed)} booking(s) and ${num(totals.docs)} record(s)? This cannot be undone.`)) return;
                confirmButton.disabled = true;
                try {
                    const data = await api("/cleanup", { method: "POST", body: { previewRunId: run._id, confirmText: confirmInput.value.trim() } });
                    clearInterval(state.countdownTimer);
                    container.innerHTML = `<div class="dc-card">${alertBox("warn", '<i class="fas fa-circle-notch fa-spin"></i> Deleting… You can leave this page; the job continues on the server. Use "Stop" in the bar above to stop safely after the current batch.')}</div>`;
                    watchRun(data.runId, (finished) => {
                        renderRunInto(container, finished, { allowConfirm: false });
                        loadOverview(true);
                    });
                    refreshStatus();
                } catch (error) {
                    notify(error.message, "crit");
                    confirmButton.disabled = false;
                }
            });
        }
    }

    /* ================================================================ */
    /* Active job + watching                                             */
    /* ================================================================ */

    function watchRun(runId, callback) {
        state.watchers.set(String(runId), callback);
        schedulePoll(500);
    }

    function describeProgress(run) {
        const p = run.progress || {};
        if (run.type === "optimize") {
            return { percent: p.steps ? pct((p.step || 0) - 1, p.steps) : null, text: p.message || "Optimizing…" };
        }
        let percent = null;
        if (p.phase === "bookings" && p.tenantCount) percent = pct((p.tenantIndex || 1) - 1, p.tenantCount);
        const parts = [];
        if (p.message) parts.push(p.message);
        if (p.tenantCount && p.phase === "bookings") parts.push(`lab ${p.tenantIndex}/${p.tenantCount}`);
        if (p.bookingsExamined !== undefined) parts.push(`${num(p.bookingsExamined)} checked · ${num(p.bookingsProcessed)} ${run.dryRun ? "to delete" : "deleted"} · ${num(p.docs)} records · ${bytes(p.bytes)}`);
        return { percent, text: parts.join(" · ") || "Starting…" };
    }

    function renderActive() {
        const box = $("#dcActive");
        const run = state.active;
        if (!run) {
            box.classList.add("dc-hidden");
            return;
        }
        box.classList.remove("dc-hidden");
        const names = { preview: "Preview (no deletion)", cleanup: run.trigger === "auto" ? "Auto cleanup — deleting" : "Cleanup — deleting", optimize: "Optimize / re-index" };
        $("#dcActiveTitle").textContent = names[run.type] || run.type;
        $("#dcActiveMeta").textContent = `started ${date(run.startedAt)} by ${run.requestedBy?.name || "—"}${run.cancelRequested ? " · stopping…" : ""}`;
        const progress = describeProgress(run);
        const bar = $("#dcActiveBar");
        bar.classList.toggle("indeterminate", progress.percent === null);
        bar.firstElementChild.style.width = `${progress.percent ?? 30}%`;
        $("#dcActiveText").textContent = progress.text;
        $("#dcActiveStop").disabled = Boolean(run.cancelRequested);
    }

    $("#dcActiveStop").addEventListener("click", async () => {
        if (!state.active) return;
        if (!window.confirm("Stop this job after the current batch? Everything done so far stays done; nothing is left half-deleted.")) return;
        try {
            await api(`/runs/${state.active._id}/cancel`, { method: "POST" });
            notify("Stop requested.", "info");
            refreshStatus();
        } catch (error) {
            notify(error.message, "crit");
        }
    });

    async function refreshStatus() {
        if (state.destroyed) return;
        try {
            const data = await api("/status");
            state.active = data.active;
            if (data.settings) {
                state.settings = data.settings;
                if (state.meta) state.meta.schedule = data.schedule;
                renderAutoPill();
            }
            renderActive();
            for (const [runId, callback] of [...state.watchers]) {
                if (state.active && String(state.active._id) === runId) continue;
                const run = await api(`/runs/${runId}`);
                if (run.status !== "running") {
                    state.watchers.delete(runId);
                    callback(run);
                    if (state.loadedTabs.has("history")) loadHistory();
                }
            }
        } catch (error) {
            if (error.status === 401 || error.status === 403) return;
        } finally {
            schedulePoll(state.active || state.watchers.size ? POLL_ACTIVE_MS : POLL_IDLE_MS);
        }
    }

    function schedulePoll(ms) {
        if (state.destroyed) return;
        clearTimeout(state.pollTimer);
        state.pollTimer = setTimeout(refreshStatus, ms);
    }

    /* ================================================================ */
    /* Optimize tab                                                      */
    /* ================================================================ */

    function renderOptimizeTab() {
        if (!state.overview) return;
        $("#dcCompactExplain").textContent = state.meta?.compactExplanation || "";
        const rec = state.overview.recommendedIndexes || [];
        $("#dcRecIndexes").innerHTML = `<table class="dc-table"><thead><tr><th>Collection</th><th>Index</th><th>Why</th><th>Status</th></tr></thead><tbody>
            ${rec.map((r) => `<tr><td>${esc(r.collection)}</td><td><code>${esc(JSON.stringify(r.key))}</code></td><td class="dc-small">${esc(r.purpose)}</td><td>${r.exists ? `<span class="dc-tag keep"><i class="fas fa-check"></i> present</span>` : '<span class="dc-tag del"><i class="fas fa-xmark"></i> missing</span>'}</td></tr>`).join("")}
            </tbody></table>`;
        const list = state.overview.collections.slice(0, 40);
        const checked = new Set([...$("#dcCompactList").querySelectorAll("input:checked")].map((input) => input.value));
        $("#dcCompactList").innerHTML = list.map((c) => `<label><input type="checkbox" value="${esc(c.name)}" ${checked.has(c.name) ? "checked" : ""}> ${esc(c.name)} <span class="dc-small">on disk ${bytes(c.storageSize + c.indexSize)} · reusable ${bytes(c.reusableSize)}</span></label>`).join("");
    }

    function renderOptimizeResult(run) {
        const o = run.optimize || {};
        const status = run.status === "completed" ? alertBox("good", `Optimize finished in ${duration(run.durationMs)}.`) : alertBox("warn", `Optimize ${esc(run.status)}.`);
        const created = o.indexes?.created?.length ? `<li>Created indexes: ${o.indexes.created.map((i) => `${esc(i.collection)}.${esc(i.name)}`).join(", ")}</li>` : "<li>All recommended indexes were already present.</li>";
        const compact = (o.compact || []).map((c) => `<tr><td>${esc(c.collection)}</td><td>${c.ok ? '<span class="dc-tag keep">done</span>' : `<span class="dc-tag del">failed</span> <span class="dc-small">${esc(c.error)}</span>`}</td><td class="num">${bytes((c.before?.storageSize || 0) + (c.before?.indexSize || 0))}</td><td class="num">${bytes((c.after?.storageSize || 0) + (c.after?.indexSize || 0))}</td><td class="num">${c.bytesFreed !== null && c.bytesFreed !== undefined ? bytes(c.bytesFreed) : "—"}</td><td class="num">${duration(c.ms)}</td></tr>`).join("");
        return `<div class="dc-card">${status}<ul class="dc-rules">${created}${(o.planCache || []).length ? `<li>Query plans refreshed for ${o.planCache.filter((p) => p.ok).length} collection(s).</li>` : ""}</ul>
            ${compact ? `<h4>Compact</h4><div class="dc-table-wrap"><table class="dc-table"><thead><tr><th>Collection</th><th>Result</th><th class="num">Before</th><th class="num">After</th><th class="num">Freed</th><th class="num">Time</th></tr></thead><tbody>${compact}</tbody></table></div>` : ""}
            ${(run.warnings || []).length ? alertBox("warn", run.warnings.map(esc).join("<br>")) : ""}</div>`;
    }

    $("#dcOptimizeBtn").addEventListener("click", async () => {
        const compact = [...$("#dcCompactList").querySelectorAll("input:checked")].map((input) => input.value);
        const body = { createIndexes: $("#dcOptIndexes").checked, clearPlanCache: $("#dcOptPlan").checked, compact };
        if (compact.length && !window.confirm(`Compact ${compact.length} collection(s)? This is heavy on the disk — best at a quiet time.`)) return;
        try {
            const data = await api("/optimize", { method: "POST", body });
            $("#dcOptimizeOut").innerHTML = alertBox("info", '<i class="fas fa-circle-notch fa-spin"></i> Optimizing…');
            watchRun(data.runId, (run) => {
                $("#dcOptimizeOut").innerHTML = renderOptimizeResult(run);
                loadOverview(true);
            });
            refreshStatus();
        } catch (error) {
            notify(error.message, "crit");
        }
    });

    $("#dcIndexLoad").addEventListener("click", async () => {
        $("#dcIndexUsage").innerHTML = '<div class="dc-empty"><i class="fas fa-circle-notch fa-spin"></i> Loading…</div>';
        try {
            const data = await api("/insights/indexes?refresh=1");
            state.meta.compactExplanation = data.compactExplanation;
            $("#dcCompactExplain").textContent = data.compactExplanation;
            $("#dcIndexUsage").innerHTML = data.collections.map((c) => `<h4>${esc(c.collection)} <span class="dc-small">${esc(c.label !== c.collection ? c.label : "")}</span></h4>
                <div class="dc-table-wrap"><table class="dc-table"><thead><tr><th>Index</th><th>Key</th><th class="num">Size</th><th class="num">Uses</th><th>Since</th><th></th></tr></thead><tbody>
                ${c.indexes.map((i) => `<tr><td>${esc(i.name)}</td><td><code>${esc(JSON.stringify(i.key))}</code></td><td class="num">${bytes(i.size)}</td><td class="num">${num(i.ops)}</td><td>${day(i.since)}</td><td>${i.unusedCandidate ? '<span class="dc-tag" title="Review manually before dropping">not used</span>' : ""}</td></tr>`).join("")}
                </tbody></table></div>`).join("") || '<div class="dc-empty">No data.</div>';
        } catch (error) {
            $("#dcIndexUsage").innerHTML = alertBox("crit", esc(error.message));
        }
    });

    /* ================================================================ */
    /* Explain                                                           */
    /* ================================================================ */

    async function runExplain() {
        const id = $("#dcExplainInput").value.trim();
        if (!id) return;
        const out = $("#dcExplainOut");
        out.innerHTML = '<div class="dc-card"><div class="dc-empty"><i class="fas fa-circle-notch fa-spin"></i> Checking…</div></div>';
        try {
            const data = await api(`/explain?bookingId=${encodeURIComponent(id)}`);
            if (data.deleted) {
                const d = data.deleted;
                out.innerHTML = `<div class="dc-card">${alertBox("info", `Booking <b>${esc(d.bookingId)}</b> was deleted by the data cleanup on <b>${date(d.deletedAt)}</b> (${esc(d.trigger)} run).`)}
                    <dl class="dc-kv"><dt>Rule</dt><dd>${esc(d.retentionClass)}</dd><dt>Reason</dt><dd>${esc(d.reason)}</dd><dt>Booking created</dt><dd>${date(d.bookingCreatedAt)}</dd><dt>Status</dt><dd>${esc(d.status)}</dd><dt>Documented tests</dt><dd>${esc((d.documentedTests || []).join(", ") || "—")}</dd><dt>Deleted data</dt><dd>${esc((d.categories || []).join(", "))}</dd></dl></div>`;
                return;
            }
            const { booking, decision, linked } = data;
            const verdict = decision.eligible
                ? alertBox("warn", `<b>Will be deleted</b> by the next cleanup — ${esc(decision.classLabel)}.`)
                : alertBox("good", `<b>Kept.</b> ${esc(decision.classLabel)}. ${decision.eligibleFrom ? `It can be deleted from <b>${day(decision.eligibleFrom)}</b>.` : ""} ${esc(decision.note || "")}`);
            const tests = decision.evidence?.tests || [];
            out.innerHTML = `<div class="dc-card">${verdict}
                <dl class="dc-kv"><dt>Booking</dt><dd>${esc(booking.bookingId)} · ${esc(booking.patientName)}</dd><dt>Lab</dt><dd>${esc(booking.tenantName || "—")}</dd><dt>Status</dt><dd>${esc(booking.status)}</dd>
                <dt>Created</dt><dd>${date(booking.createdAt)} (booking date ${day(booking.date)})</dd><dt>Age counted from</dt><dd>${date(decision.ageReference)} <span class="dc-small">(newest of its dates)</span></dd>
                <dt>Reason</dt><dd>${esc(decision.reason)}</dd></dl>
                <h4>Tests found in this booking</h4>
                ${tests.length ? `<div class="dc-table-wrap"><table class="dc-table"><thead><tr><th>Test</th><th>Documented</th><th>Exception (e.g. WIDAL)</th><th>Found via</th><th>Source</th></tr></thead><tbody>
                ${tests.map((t) => `<tr><td>${esc(t.name || t.id)}</td><td>${t.documented ? '<span class="dc-tag doc">yes</span>' : "no"}</td><td>${t.exception ? '<span class="dc-tag">yes</span>' : "no"}</td><td>${esc(t.via)}</td><td>${esc(t.source)}</td></tr>`).join("")}
                </tbody></table></div>` : '<div class="dc-small">No test could be resolved.</div>'}
                <div class="dc-small" style="margin-top:6px">Unidentified items: ${num(decision.evidence?.unresolved)} · Documented report rows: ${num(decision.evidence?.documentedReportRows?.length)} · Report marked documented: ${decision.evidence?.reportIsDocumented ? "yes" : "no"} · PDF marked documented: ${decision.evidence?.customizationIsDocumented ? "yes" : "no"}</div>
                <h4>Linked data that is deleted together with this booking</h4>
                <div class="dc-table-wrap"><table class="dc-table"><thead><tr><th>Data</th><th class="num">Records</th></tr></thead><tbody>
                ${Object.entries(linked || {}).map(([k, v]) => `<tr><td>${esc(v.label)} <span class="dc-small">${esc(k)}</span></td><td class="num">${num(v.count)}</td></tr>`).join("")}
                </tbody></table></div><div class="dc-small">LIS data is only deleted when no other booking uses the same barcode.</div></div>`;
        } catch (error) {
            out.innerHTML = `<div class="dc-card">${alertBox(error.status === 404 ? "info" : "crit", esc(error.message))}</div>`;
        }
    }
    $("#dcExplainBtn").addEventListener("click", runExplain);
    $("#dcExplainInput").addEventListener("keydown", (event) => { if (event.key === "Enter") runExplain(); });

    /* ================================================================ */
    /* History                                                           */
    /* ================================================================ */

    async function loadHistory() {
        try {
            const runs = await api("/runs?limit=50");
            if (!runs.length) {
                $("#dcHistory").innerHTML = '<div class="dc-empty">No runs yet.</div>';
                return;
            }
            const statusTag = (r) => {
                const map = { completed: "keep", failed: "del", running: "", cancelled: "", interrupted: "" };
                return `<span class="dc-tag ${map[r.status] ?? ""}">${esc(r.status)}</span>`;
            };
            $("#dcHistory").innerHTML = `<table class="dc-table"><thead><tr><th>Started</th><th>Type</th><th>By</th><th>Status</th><th class="num">Bookings</th><th class="num">Records</th><th class="num">Size</th><th class="num">Time</th></tr></thead><tbody>
                ${runs.map((r) => `<tr class="dc-click" data-run="${esc(r._id)}"><td>${date(r.startedAt || r.createdAt)}</td><td>${esc(r.type)}${r.trigger === "auto" ? ' <span class="dc-tag">auto</span>' : ""}${r.type === "preview" && r.consumedByRunId ? ' <span class="dc-tag">used</span>' : ""}</td><td>${esc(r.requestedBy?.name || "")}</td><td>${statusTag(r)}${r.verification?.passed === false ? ' <span class="dc-tag del">safety stop</span>' : ""}</td><td class="num">${r.summary?.bookings ? num(r.summary.bookings.processed) : "—"}</td><td class="num">${r.summary?.totals ? num(r.summary.totals.docs) : "—"}</td><td class="num">${r.summary?.totals ? bytes(r.summary.totals.bytes) : "—"}</td><td class="num">${duration(r.durationMs)}</td></tr>`).join("")}
                </tbody></table>`;
            $("#dcHistory").querySelectorAll("[data-run]").forEach((row) => {
                row.addEventListener("click", async () => {
                    $("#dcHistoryDetail").innerHTML = '<div class="dc-card"><div class="dc-empty"><i class="fas fa-circle-notch fa-spin"></i> Loading…</div></div>';
                    try {
                        const run = await api(`/runs/${row.getAttribute("data-run")}`);
                        renderRunInto($("#dcHistoryDetail"), run, { allowConfirm: true });
                        $("#dcHistoryDetail").scrollIntoView({ behavior: "smooth", block: "start" });
                    } catch (error) {
                        $("#dcHistoryDetail").innerHTML = alertBox("crit", esc(error.message));
                    }
                });
            });
        } catch (error) {
            $("#dcHistory").innerHTML = alertBox("crit", esc(error.message));
        }
    }
    $("#dcHistoryLoad").addEventListener("click", loadHistory);

    $("#dcRefreshAll").addEventListener("click", async () => {
        await Promise.allSettled([loadSettings(), loadOverview(true), refreshStatus()]);
        if (state.loadedTabs.has("history")) loadHistory();
        notify("Refreshed.", "good");
    });

    /* ================================================================ */
    /* Start / cleanup                                                   */
    /* ================================================================ */

    window.cleanupCurrentPage = function cleanupDataCleanupPage() {
        state.destroyed = true;
        clearTimeout(state.pollTimer);
        clearInterval(state.countdownTimer);
        tip.style.display = "none";
        window.cleanupCurrentPage = null;
    };

    (async function init() {
        try {
            await loadSettings();
        } catch (error) {
            $("#dcAutoPill").innerHTML = '<i class="fas fa-circle-exclamation"></i> Not available';
            if (error.status !== 403) notify(error.message, "crit");
            return;
        }
        loadOverview(false);
        refreshStatus();
    })();
})();
