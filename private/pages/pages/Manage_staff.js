/**
 * Manage Staff Studio Controller
 * List / filter / edit / activate-deactivate / reset password / delete
 * for every staff type (General Staff, Admin, Sales TH/ASM/RSM/ZSM, others).
 *
 * Backend endpoints (all tenant-scoped, parentUser = logged-in user):
 *   GET    /api/v1/user/list-staff?limit=500
 *   GET    /api/v1/user/get-staff-tenant?staffId=
 *   PUT    /api/v1/user/update-staff-tenant/:staffId
 *   DELETE /api/v1/user/delete-staff-tenant/:staffId
 *   GET    /api/v1/sales/downline-options?designation=
 *
 * Wrapped in an IIFE: the SPA re-injects this script on every visit, so nothing
 * may be declared at top level.
 */
(function () {
    "use strict";

    const app = document.getElementById("manageStaffApp");
    if (!app) return;

    const API = "/api/v1/user";
    const PAGE_SIZE = 15;
    const PERM_KEYS = ["canManageBookings", "canViewReports", "canManagePayments", "canManageTest", "canManageUsers"];
    const PERM_LABELS = {
        canManageBookings: "Bookings",
        canViewReports: "Reports",
        canManagePayments: "Ledger",
        canManageTest: "Tests",
        canManageUsers: "Users"
    };
    const DESIG_CONFIG = {
        TH: { icon: "fa-store", title: "Tagged Labs", subtitle: "Franchisee / lab accounts this Team Head manages.", unit: "labs", field: "assignedFranchisees", defaultTarget: 200000 },
        ASM: { icon: "fa-users", title: "Reporting Team Heads (TH)", subtitle: "Team Heads who report to this Area Sales Manager.", unit: "THs", field: "assignedStaff", defaultTarget: 500000 },
        RSM: { icon: "fa-network-wired", title: "Reporting Area Managers (ASM)", subtitle: "ASMs who report to this Regional Sales Manager.", unit: "ASMs", field: "assignedStaff", defaultTarget: 1500000 },
        ZSM: { icon: "fa-crown", title: "Reporting Regional Managers (RSM)", subtitle: "RSMs who report to this Zonal Sales Manager.", unit: "RSMs", field: "assignedStaff", defaultTarget: 5000000 }
    };
    const TYPE_LABELS = { staff: "Staff", admin: "Admin", sales: "Sales", reception: "Reception", lab: "Lab", phlebo: "Phlebotomist", other: "Other" };

    const $ = (id) => document.getElementById(id);

    // ------------------------------------------------------------------
    // State
    // ------------------------------------------------------------------
    const state = {
        staff: [],
        byId: new Map(),
        filters: { type: "all", status: "all", desig: "all", search: "", sort: "newest" },
        page: 1,
        loading: false
    };

    const edit = {
        staff: null,
        type: "staff",          // staff | admin | sales (pill selection)
        desig: "TH",
        options: [],
        selected: new Set(),
        dlLoaded: false,
        dlRequestId: 0,
        saving: false
    };

    // ------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------
    function esc(value) {
        return String(value ?? "")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#39;");
    }

    async function api(url, options = {}) {
        const opts = { credentials: "include", ...options };
        if (opts.body && typeof opts.body !== "string") {
            opts.headers = { "Content-Type": "application/json", ...(opts.headers || {}) };
            opts.body = JSON.stringify(opts.body);
        }
        const res = await fetch(url, opts);
        let data = null;
        try { data = await res.json(); } catch (_) { /* non-JSON error page */ }
        if (!res.ok || (data && data.success === false)) {
            const msg = (data && (data.message || data.error)) || `Request failed (${res.status})`;
            throw new Error(msg);
        }
        return data || {};
    }

    function toast(message, kind = "success") {
        const stack = $("msToasts");
        if (!stack) return;
        const icon = kind === "error" ? "fa-circle-exclamation" : kind === "info" ? "fa-circle-info" : "fa-circle-check";
        const el = document.createElement("div");
        el.className = `ms-toast ${kind}`;
        el.innerHTML = `<i class="fa-solid ${icon}"></i><span>${esc(message)}</span>`;
        stack.appendChild(el);
        setTimeout(() => {
            el.style.transition = "opacity 0.2s ease";
            el.style.opacity = "0";
            setTimeout(() => el.remove(), 220);
        }, kind === "error" ? 4500 : 3000);
    }

    function staffKind(s) {
        const t = String(s.staffType || "").toLowerCase();
        if (t === "sales" || s.salesDesignation) return "sales";
        if (t === "admin") return "admin";
        return "staff";
    }

    function initials(name) {
        const parts = String(name || "?").trim().split(/\s+/).filter(Boolean);
        return ((parts[0]?.[0] || "?") + (parts.length > 1 ? parts[parts.length - 1][0] : "")).toUpperCase();
    }

    const AVATAR_COLORS = ["#2563eb", "#7c3aed", "#059669", "#d97706", "#db2777", "#0891b2", "#4f46e5", "#ea580c"];
    function avatarColor(seed) {
        let h = 0;
        const str = String(seed || "");
        for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0;
        return AVATAR_COLORS[h % AVATAR_COLORS.length];
    }

    function formatDate(value) {
        if (!value) return "—";
        const d = new Date(value);
        if (isNaN(d)) return "—";
        return d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
    }

    function relativeTime(value) {
        if (!value) return "Never";
        const d = new Date(value);
        if (isNaN(d)) return "Never";
        const diff = (Date.now() - d.getTime()) / 1000;
        if (diff < 60) return "Just now";
        if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
        if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
        if (diff < 86400 * 7) return `${Math.floor(diff / 86400)}d ago`;
        return formatDate(value);
    }

    function formatINR(n) {
        return "₹" + Number(n || 0).toLocaleString("en-IN");
    }

    function roleBadge(s) {
        const kind = staffKind(s);
        if (kind === "sales") {
            return `<span class="ms-badge ms-badge-sales"><i class="fa-solid fa-sitemap"></i> Sales · ${esc(s.salesDesignation || "TH")}</span>`;
        }
        if (kind === "admin") {
            return `<span class="ms-badge ms-badge-admin"><i class="fa-solid fa-user-shield"></i> Admin</span>`;
        }
        const t = String(s.staffType || "staff").toLowerCase();
        if (t !== "staff" && TYPE_LABELS[t]) {
            return `<span class="ms-badge ms-badge-other"><i class="fa-solid fa-user-tag"></i> ${esc(TYPE_LABELS[t])}</span>`;
        }
        return `<span class="ms-badge ms-badge-staff"><i class="fa-solid fa-user"></i> Staff</span>`;
    }

    function roleMeta(s) {
        if (staffKind(s) !== "sales") return "";
        const bits = [];
        if (s.salesDesignation === "TH") {
            bits.push(`${(s.assignedFranchisees || []).length} labs`);
        } else {
            const unit = (DESIG_CONFIG[s.salesDesignation] || DESIG_CONFIG.TH).unit;
            bits.push(`${(s.assignedStaff || []).length} ${unit}`);
        }
        if (s.monthlySalesTarget) bits.push(`Target ${formatINR(s.monthlySalesTarget)}`);
        if (s.parentSalesUser) {
            const parent = state.byId.get(String(s.parentSalesUser));
            if (parent) bits.push(`Reports to ${parent.fullName}`);
        }
        return `<div class="ms-meta">${esc(bits.join(" · "))}</div>`;
    }

    function permChips(s) {
        if (staffKind(s) === "sales") {
            return `<span class="ms-hint">Sales defaults</span>`;
        }
        const p = s.permissions || {};
        return `<div class="ms-perms">${PERM_KEYS.map(k =>
            `<span class="ms-perm ${p[k] ? "on" : ""}" title="${esc(PERM_LABELS[k])}: ${p[k] ? "allowed" : "not allowed"}">${esc(PERM_LABELS[k])}</span>`
        ).join("")}</div>`;
    }

    // ------------------------------------------------------------------
    // Loading
    // ------------------------------------------------------------------
    function renderSkeleton() {
        const row = `<tr>${Array.from({ length: 7 }).map((_, i) =>
            `<td><div class="ms-skel" style="width:${[70, 80, 50, 60, 40, 40, 30][i]}%;"></div></td>`).join("")}</tr>`;
        $("msTbody").innerHTML = row.repeat(6);
        $("msFooterInfo").textContent = "Loading…";
        $("msPager").innerHTML = "";
    }

    async function loadStaff(opts = {}) {
        if (state.loading) return;
        state.loading = true;
        if (!opts.silent) renderSkeleton();
        const refreshBtn = $("msRefreshBtn");
        if (refreshBtn) refreshBtn.disabled = true;

        try {
            const json = await api(`${API}/list-staff?limit=500&page=1`);
            const list = (json.data && Array.isArray(json.data.staff)) ? json.data.staff : [];
            state.staff = list;
            state.byId = new Map(list.map(s => [String(s._id), s]));
            renderStats();
            renderTable();
        } catch (err) {
            console.error("Failed to load staff:", err);
            $("msTbody").innerHTML = `
                <tr><td colspan="7">
                    <div class="ms-empty">
                        <i class="fa-solid fa-triangle-exclamation" style="color:#e11d48;"></i>
                        <strong>Could not load staff</strong>
                        ${esc(err.message)}
                        <div style="margin-top:12px;"><button type="button" class="ms-btn ms-btn-ghost" data-action="retry"><i class="fa-solid fa-rotate-right"></i> Retry</button></div>
                    </div>
                </td></tr>`;
            $("msFooterInfo").textContent = "";
        } finally {
            state.loading = false;
            if (refreshBtn) refreshBtn.disabled = false;
        }
    }

    // ------------------------------------------------------------------
    // Stats & filters
    // ------------------------------------------------------------------
    function renderStats() {
        const counts = { all: 0, staff: 0, admin: 0, sales: 0, active: 0, inactive: 0 };
        state.staff.forEach(s => {
            counts.all++;
            counts[staffKind(s)]++;
            if (s.isActive) counts.active++; else counts.inactive++;
        });
        $("msStatTotal").textContent = counts.all;
        $("msStatActive").textContent = counts.active;
        $("msStatInactive").textContent = counts.inactive;
        $("msStatStaff").textContent = counts.staff;
        $("msStatAdmin").textContent = counts.admin;
        $("msStatSales").textContent = counts.sales;
        app.querySelectorAll("[data-count]").forEach(el => {
            el.textContent = counts[el.getAttribute("data-count")] ?? 0;
        });
    }

    function getFiltered() {
        const f = state.filters;
        const q = f.search.trim().toLowerCase();
        let list = state.staff.filter(s => {
            const kind = staffKind(s);
            if (f.type !== "all" && kind !== f.type) return false;
            if (f.status === "active" && !s.isActive) return false;
            if (f.status === "inactive" && s.isActive) return false;
            if (f.type === "sales" && f.desig !== "all" && (s.salesDesignation || "TH") !== f.desig) return false;
            if (q) {
                const hay = [s.fullName, s.username, s.email, s.phoneNo, s.salesDesignation, s.staffType].join(" ").toLowerCase();
                if (!hay.includes(q)) return false;
            }
            return true;
        });

        const time = (v) => (v ? new Date(v).getTime() || 0 : 0);
        switch (f.sort) {
            case "oldest": list.sort((a, b) => time(a.createdAt) - time(b.createdAt)); break;
            case "name": list.sort((a, b) => String(a.fullName || "").localeCompare(String(b.fullName || ""))); break;
            case "lastLogin": list.sort((a, b) => time(b.lastLogin) - time(a.lastLogin)); break;
            default: list.sort((a, b) => time(b.createdAt) - time(a.createdAt));
        }
        return list;
    }

    function setTypeFilter(type) {
        state.filters.type = type;
        state.page = 1;
        app.querySelectorAll("#msTypeTabs .ms-tab").forEach(t => t.classList.toggle("active", t.getAttribute("data-type") === type));
        const desigSel = $("msDesigFilter");
        desigSel.style.display = type === "sales" ? "" : "none";
        if (type !== "sales") { desigSel.value = "all"; state.filters.desig = "all"; }
        renderTable();
    }

    // ------------------------------------------------------------------
    // Table
    // ------------------------------------------------------------------
    function renderTable() {
        const tbody = $("msTbody");
        const list = getFiltered();
        const total = list.length;
        const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
        if (state.page > pages) state.page = pages;
        const start = (state.page - 1) * PAGE_SIZE;
        const slice = list.slice(start, start + PAGE_SIZE);

        if (state.staff.length === 0) {
            tbody.innerHTML = `
                <tr><td colspan="7">
                    <div class="ms-empty">
                        <i class="fa-solid fa-user-plus"></i>
                        <strong>No staff members yet</strong>
                        Create your first staff, admin or sales account to get started.
                        <div style="margin-top:12px;"><button type="button" class="ms-btn ms-btn-primary" data-action="add"><i class="fa-solid fa-user-plus"></i> Add Staff</button></div>
                    </div>
                </td></tr>`;
        } else if (total === 0) {
            tbody.innerHTML = `
                <tr><td colspan="7">
                    <div class="ms-empty">
                        <i class="fa-solid fa-filter-circle-xmark"></i>
                        <strong>No staff match these filters</strong>
                        <div style="margin-top:12px;"><button type="button" class="ms-btn ms-btn-ghost" data-action="clear-filters">Clear filters</button></div>
                    </div>
                </td></tr>`;
        } else {
            tbody.innerHTML = slice.map(s => {
                const id = esc(s._id);
                const active = !!s.isActive;
                return `
                <tr class="${active ? "" : "is-inactive"}" data-id="${id}">
                    <td>
                        <div class="ms-person">
                            <div class="ms-avatar" style="background:${avatarColor(s._id)};">${esc(initials(s.fullName))}</div>
                            <div style="min-width:0;">
                                <div class="ms-person-name" title="${esc(s.fullName)}">${esc(s.fullName || "Unnamed")}</div>
                                <div class="ms-person-user">@${esc(s.username)} · joined ${esc(formatDate(s.createdAt))}</div>
                            </div>
                        </div>
                    </td>
                    <td>
                        <div class="ms-contact">
                            <div><i class="fa-regular fa-envelope"></i> ${esc(s.email || "—")}</div>
                            <div><i class="fa-solid fa-phone"></i> ${esc(s.phoneNo || "—")}</div>
                        </div>
                    </td>
                    <td>${roleBadge(s)}${roleMeta(s)}</td>
                    <td>${permChips(s)}</td>
                    <td>
                        <label class="ms-switch" title="${active ? "Deactivate" : "Activate"} account">
                            <input type="checkbox" data-action="toggle-status" data-id="${id}" ${active ? "checked" : ""}>
                            <span class="ms-switch-track"></span>
                            <span class="ms-switch-label">${active ? "Active" : "Inactive"}</span>
                        </label>
                    </td>
                    <td><span class="ms-contact" title="${esc(s.lastLogin ? new Date(s.lastLogin).toLocaleString("en-IN") : "Never logged in")}">${esc(relativeTime(s.lastLogin))}</span></td>
                    <td>
                        <div class="ms-actions">
                            <button type="button" class="ms-icon-btn" data-action="edit" data-id="${id}" title="Edit"><i class="fa-solid fa-pen"></i></button>
                            <button type="button" class="ms-icon-btn amber" data-action="password" data-id="${id}" title="Reset password"><i class="fa-solid fa-key"></i></button>
                            <button type="button" class="ms-icon-btn danger" data-action="delete" data-id="${id}" title="Delete"><i class="fa-solid fa-trash"></i></button>
                        </div>
                    </td>
                </tr>`;
            }).join("");
        }

        $("msFooterInfo").textContent = total
            ? `Showing ${start + 1}–${Math.min(start + PAGE_SIZE, total)} of ${total} staff`
            : `0 of ${state.staff.length} staff`;
        renderPager(pages);
    }

    function renderPager(pages) {
        const pager = $("msPager");
        if (pages <= 1) { pager.innerHTML = ""; return; }
        const cur = state.page;
        const nums = new Set([1, pages, cur - 1, cur, cur + 1].filter(n => n >= 1 && n <= pages));
        const sorted = [...nums].sort((a, b) => a - b);
        let html = `<button type="button" class="ms-page-btn" data-page="${cur - 1}" ${cur === 1 ? "disabled" : ""}><i class="fa-solid fa-chevron-left"></i></button>`;
        let prev = 0;
        sorted.forEach(n => {
            if (n - prev > 1) html += `<span style="padding:0 4px;">…</span>`;
            html += `<button type="button" class="ms-page-btn ${n === cur ? "active" : ""}" data-page="${n}">${n}</button>`;
            prev = n;
        });
        html += `<button type="button" class="ms-page-btn" data-page="${cur + 1}" ${cur === pages ? "disabled" : ""}><i class="fa-solid fa-chevron-right"></i></button>`;
        pager.innerHTML = html;
    }

    // ------------------------------------------------------------------
    // Quick status toggle
    // ------------------------------------------------------------------
    async function toggleStatus(id, checkbox) {
        const s = state.byId.get(id);
        if (!s) return;
        const next = checkbox.checked;
        checkbox.disabled = true;
        try {
            const json = await api(`${API}/update-staff-tenant/${encodeURIComponent(id)}`, { method: "PUT", body: { isActive: next } });
            Object.assign(s, json.data || { isActive: next });
            toast(`${s.fullName} is now ${next ? "active" : "inactive"}.`);
            renderStats();
            renderTable();
        } catch (err) {
            checkbox.checked = !next;
            checkbox.disabled = false;
            toast(err.message || "Failed to update status", "error");
        }
    }

    // ------------------------------------------------------------------
    // Drawer (edit)
    // ------------------------------------------------------------------
    function openOverlay() { $("msOverlay").classList.add("open"); }
    function closeOverlayIfIdle() {
        if (!$("msDrawer").classList.contains("open") && !$("msModal").classList.contains("open")) {
            $("msOverlay").classList.remove("open");
        }
    }

    function showEditError(msg) {
        const box = $("msEditError");
        if (!msg) { box.style.display = "none"; box.textContent = ""; return; }
        box.innerHTML = `<i class="fa-solid fa-circle-exclamation" style="margin-top:2px;"></i><span>${esc(msg)}</span>`;
        box.style.display = "flex";
        box.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }

    async function openDrawer(id, focusPassword = false) {
        const cached = state.byId.get(id);
        if (!cached) return;

        // Pull the freshest record (list may be stale); fall back to cached row
        let s = cached;
        try {
            const json = await api(`${API}/get-staff-tenant?staffId=${encodeURIComponent(id)}`);
            if (json.data) {
                s = json.data;
                Object.assign(cached, s);
            }
        } catch (err) {
            console.warn("Using cached staff record:", err.message);
        }

        edit.staff = s;
        edit.saving = false;
        showEditError("");

        const nameParts = String(s.fullName || "").trim().split(/\s+/);
        $("msEditFirst").value = nameParts[0] || "";
        $("msEditLast").value = nameParts.slice(1).join(" ");
        $("msEditEmail").value = s.email || "";
        $("msEditPhone").value = s.phoneNo || "";
        $("msEditUsername").value = s.username || "";
        $("msEditJoined").value = formatDate(s.createdAt);
        $("msEditPassword").value = "";
        $("msEditPassword2").value = "";
        ["msEditPassword", "msEditPassword2"].forEach(pid => { $(pid).type = "password"; });
        app.querySelectorAll("[data-eye-for] i").forEach(i => { i.className = "fa-regular fa-eye"; });

        $("msEditActive").checked = !!s.isActive;
        updateActiveLabel();

        PERM_KEYS.forEach(k => {
            const chk = app.querySelector(`[data-perm="${k}"]`);
            if (chk) chk.checked = !!(s.permissions && s.permissions[k]);
        });

        $("msEditTarget").value = Number(s.monthlySalesTarget || 0);

        const avatar = $("msDrawerAvatar");
        avatar.textContent = initials(s.fullName);
        avatar.style.background = avatarColor(s._id);
        $("msDrawerTitle").textContent = s.fullName || "Edit Staff";
        $("msDrawerSub").textContent = `@${s.username || ""} · ${TYPE_LABELS[String(s.staffType || "staff").toLowerCase()] || "Staff"}${s.salesDesignation ? " (" + s.salesDesignation + ")" : ""}`;

        edit.desig = SALES_DESIG(s.salesDesignation) || "TH";
        setEditType(staffKind(s), { fromUser: false });

        $("msDrawer").classList.add("open");
        $("msDrawer").setAttribute("aria-hidden", "false");
        openOverlay();
        $("msEditForm").scrollTop = 0;

        setTimeout(() => {
            if (focusPassword) {
                $("msEditPassword").scrollIntoView({ behavior: "smooth", block: "center" });
                $("msEditPassword").focus();
            } else {
                $("msEditFirst").focus();
            }
        }, 260);
    }

    function SALES_DESIG(v) {
        const d = String(v || "").toUpperCase();
        return DESIG_CONFIG[d] ? d : null;
    }

    function closeDrawer() {
        $("msDrawer").classList.remove("open");
        $("msDrawer").setAttribute("aria-hidden", "true");
        edit.staff = null;
        edit.dlRequestId++;
        closeOverlayIfIdle();
    }

    function updateActiveLabel() {
        const on = $("msEditActive").checked;
        const lbl = $("msEditActiveLabel");
        lbl.textContent = on ? "Active" : "Inactive";
        lbl.style.color = on ? "#059669" : "#64748b";
    }

    function setEditType(type, { fromUser }) {
        edit.type = type;
        app.querySelectorAll("#msEditRolePills .ms-role-pill").forEach(p => p.classList.toggle("active", p.getAttribute("data-type") === type));

        const isSales = type === "sales";
        $("msEditPermsSection").style.display = isSales ? "none" : "";
        $("msEditSalesSection").style.display = isSales ? "" : "none";

        // Explain non-obvious consequences of a role switch
        const note = $("msEditRoleNote");
        const original = edit.staff ? staffKind(edit.staff) : type;
        const originalRaw = edit.staff ? String(edit.staff.staffType || "staff").toLowerCase() : "staff";
        let msg = "";
        if (original === "sales" && !isSales) {
            msg = "Switching out of Sales will remove this person's designation, tagged labs and reporting team.";
        } else if (type === "staff" && !["staff", "admin", "sales"].includes(originalRaw)) {
            msg = `Current type "${TYPE_LABELS[originalRaw] || originalRaw}" will be kept.`;
        }
        note.textContent = msg;
        note.style.display = msg ? "" : "none";

        if (fromUser && type === "admin") {
            PERM_KEYS.forEach(k => {
                const chk = app.querySelector(`[data-perm="${k}"]`);
                if (chk) chk.checked = true;
            });
        }

        if (isSales) setEditDesig(edit.desig, { fromUser: false });
    }

    function setEditDesig(desig, { fromUser }) {
        const prev = edit.desig;
        edit.desig = desig;
        const cfg = DESIG_CONFIG[desig];
        app.querySelectorAll("#msEditDesigGrid .ms-desig-card").forEach(c => c.classList.toggle("active", c.getAttribute("data-desig") === desig));
        $("msDlTitle").innerHTML = `<i class="fa-solid ${cfg.icon}"></i> ${esc(cfg.title)}`;
        $("msDlSubtitle").textContent = cfg.subtitle;
        $("msDlSearch").value = "";

        if (fromUser && prev !== desig) {
            const targetInput = $("msEditTarget");
            const cur = Number(targetInput.value || 0);
            const isDefault = cur === 0 || Object.values(DESIG_CONFIG).some(c => c.defaultTarget === cur);
            if (isDefault) targetInput.value = cfg.defaultTarget;
        }

        // Pre-select current assignments only when viewing the person's own designation
        edit.selected = new Set();
        const s = edit.staff;
        if (s && SALES_DESIG(s.salesDesignation) === desig && staffKind(s) === "sales") {
            (s[cfg.field] || []).forEach(x => edit.selected.add(String(x && x._id ? x._id : x)));
        }
        loadDownlineOptions();
    }

    async function loadDownlineOptions() {
        const list = $("msDlList");
        const desig = edit.desig;
        const reqId = ++edit.dlRequestId;
        edit.dlLoaded = false;
        edit.options = [];
        updateDlCount();
        list.innerHTML = `<div class="ms-hint" style="grid-column:1/-1; text-align:center; padding:18px;"><i class="fa-solid fa-circle-notch fa-spin"></i> Loading ${esc(DESIG_CONFIG[desig].unit)}…</div>`;

        try {
            const json = await fetch(`/api/v1/sales/downline-options?designation=${encodeURIComponent(desig)}`, { credentials: "include" }).then(r => r.json());
            if (reqId !== edit.dlRequestId) return; // a newer request superseded this one
            const selfId = edit.staff ? String(edit.staff._id) : "";
            const opts = (json && json.success && json.data && Array.isArray(json.data.options)) ? json.data.options : [];
            edit.options = opts.filter(o => String(o._id) !== selfId);

            // Assignments the API filters out (e.g. inactive labs) stay in edit.selected,
            // so saving never silently drops them.
            edit.dlLoaded = true;
            renderDownlines();
        } catch (err) {
            if (reqId !== edit.dlRequestId) return;
            console.error("Failed to load downline options:", err);
            list.innerHTML = `<div class="ms-hint" style="grid-column:1/-1; text-align:center; padding:18px; color:#e11d48;">
                Could not load options. <button type="button" class="ms-mini-btn" data-action="dl-retry">Retry</button></div>`;
        }
    }

    function renderDownlines() {
        const list = $("msDlList");
        const q = $("msDlSearch").value.trim().toLowerCase();
        const selfId = edit.staff ? String(edit.staff._id) : "";
        const items = edit.options.filter(o => {
            if (!q) return true;
            return [o.name, o.fullName, o.clinicName, o.username, o.city, o.phoneNo].join(" ").toLowerCase().includes(q);
        });

        if (!items.length) {
            list.innerHTML = `<div class="ms-hint" style="grid-column:1/-1; text-align:center; padding:18px;">${edit.options.length ? "No matches." : "No " + esc(DESIG_CONFIG[edit.desig].unit) + " available yet."}</div>`;
            updateDlCount();
            return;
        }

        list.innerHTML = items.map(o => {
            const id = String(o._id);
            const sel = edit.selected.has(id);
            let name, sub, warn = "";
            if (edit.desig === "TH") {
                name = o.clinicName || o.name || o.username || "Lab";
                sub = [o.city, o.username ? "@" + o.username : "", formatINR(o.walletBalance)].filter(Boolean).join(" · ");
                if (o.alreadyAssignedTo && String(o.alreadyAssignedTo.thId) !== selfId) {
                    warn = `Tagged to ${o.alreadyAssignedTo.thName || "another TH"}`;
                }
            } else {
                name = o.name || o.fullName || o.username;
                const count = edit.desig === "ASM" ? `${o.franchiseeCount || 0} labs` : edit.desig === "RSM" ? `${o.thCount || 0} THs` : `${o.asmCount || 0} ASMs`;
                sub = [`@${o.username}`, count].join(" · ");
                if (o.parentSalesUser && String(o.parentSalesUser) !== selfId) {
                    const parent = state.byId.get(String(o.parentSalesUser));
                    warn = `Reports to ${parent ? parent.fullName : "another manager"}`;
                }
            }
            return `
                <div class="ms-dl-card ${sel ? "selected" : ""}" data-dl-id="${esc(id)}" role="checkbox" aria-checked="${sel}" tabindex="0">
                    <input type="checkbox" ${sel ? "checked" : ""} tabindex="-1">
                    <div style="min-width:0; flex:1;">
                        <div class="ms-dl-name" title="${esc(name)}">${esc(name)}</div>
                        <div class="ms-dl-sub">${esc(sub)}</div>
                        ${warn ? `<span class="ms-dl-warn"><i class="fa-solid fa-circle-exclamation"></i> ${esc(warn)}</span>` : ""}
                    </div>
                </div>`;
        }).join("");
        updateDlCount();
    }

    function updateDlCount() {
        const badge = $("msDlCount");
        const n = edit.selected.size;
        badge.textContent = `${n} ${DESIG_CONFIG[edit.desig].unit} selected`;
        badge.className = `ms-badge ${n ? "ms-badge-sales" : "ms-badge-staff"}`;
    }

    function toggleDownline(id) {
        if (edit.selected.has(id)) edit.selected.delete(id); else edit.selected.add(id);
        const card = $("msDlList").querySelector(`[data-dl-id="${CSS.escape(id)}"]`);
        if (card) {
            const on = edit.selected.has(id);
            card.classList.toggle("selected", on);
            card.setAttribute("aria-checked", String(on));
            const chk = card.querySelector("input");
            if (chk) chk.checked = on;
        }
        updateDlCount();
    }

    async function saveDrawer() {
        if (edit.saving || !edit.staff) return;
        showEditError("");

        const s = edit.staff;
        const first = $("msEditFirst").value.trim();
        const last = $("msEditLast").value.trim();
        const email = $("msEditEmail").value.trim();
        const phoneNo = $("msEditPhone").value.trim();
        const username = $("msEditUsername").value.trim();
        const pw = $("msEditPassword").value;
        const pw2 = $("msEditPassword2").value;

        if (!first) return showEditError("First name is required.");
        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return showEditError("Please enter a valid email address.");
        if (!phoneNo || phoneNo.replace(/\D/g, "").length < 7) return showEditError("Please enter a valid phone number.");
        if (!username || /\s/.test(username)) return showEditError("Username is required and cannot contain spaces.");
        if (pw || pw2) {
            if (pw.length < 6) return showEditError("New password must be at least 6 characters.");
            if (pw !== pw2) return showEditError("New password and confirmation do not match.");
        }

        const originalRaw = String(s.staffType || "staff").toLowerCase();
        let staffType = edit.type;
        // Preserve specialised types (reception, lab, phlebo, other) when "Staff" stays selected
        if (edit.type === "staff" && !["staff", "admin", "sales"].includes(originalRaw)) staffType = originalRaw;

        const payload = {
            fullName: `${first} ${last}`.trim(),
            email,
            phoneNo,
            username,
            isActive: $("msEditActive").checked,
            staffType
        };

        if (edit.type === "sales") {
            payload.salesDesignation = edit.desig;
            payload.monthlySalesTarget = Math.max(0, Number($("msEditTarget").value || 0));
            payload.permissions = { canManageBookings: true, canViewReports: true };

            const desigChanged = SALES_DESIG(s.salesDesignation) !== edit.desig || staffKind(s) !== "sales";
            if (edit.dlLoaded) {
                const chosen = [...edit.selected];
                // Only one list is meaningful per level; clear the other
                payload.assignedFranchisees = edit.desig === "TH" ? chosen : [];
                payload.assignedStaff = edit.desig === "TH" ? [] : chosen;
            } else if (desigChanged) {
                payload.assignedFranchisees = [];
                payload.assignedStaff = [];
            }
            // else: options failed to load and level unchanged -> leave assignments untouched
        } else {
            payload.permissions = {};
            PERM_KEYS.forEach(k => {
                const chk = app.querySelector(`[data-perm="${k}"]`);
                payload.permissions[k] = !!(chk && chk.checked);
            });
        }

        if (pw) payload.password = pw;

        const btn = $("msDrawerSave");
        const original = btn.innerHTML;
        edit.saving = true;
        btn.disabled = true;
        btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> Saving…`;

        try {
            const json = await api(`${API}/update-staff-tenant/${encodeURIComponent(s._id)}`, { method: "PUT", body: payload });
            const updated = json.data || {};
            const row = state.byId.get(String(s._id));
            if (row) Object.assign(row, updated);
            toast(pw ? `${payload.fullName} updated and password reset.` : `${payload.fullName} updated successfully.`);
            closeDrawer();
            // Hierarchy changes affect other rows (parentSalesUser), so refresh quietly
            await loadStaff({ silent: true });
        } catch (err) {
            showEditError(err.message || "Failed to save changes.");
        } finally {
            edit.saving = false;
            btn.disabled = false;
            btn.innerHTML = original;
        }
    }

    // ------------------------------------------------------------------
    // Delete modal
    // ------------------------------------------------------------------
    let pendingDeleteId = null;

    function openDeleteModal(id) {
        const s = state.byId.get(id);
        if (!s) return;
        pendingDeleteId = id;

        $("msModalTitle").textContent = `Delete ${s.fullName || "this staff member"}?`;
        $("msModalText").innerHTML = `The login <strong>@${esc(s.username)}</strong> will be permanently removed and they will no longer be able to access the portal. This cannot be undone.`;

        let extra = "";
        if (staffKind(s) === "sales") {
            const downCount = s.salesDesignation === "TH" ? (s.assignedFranchisees || []).length : (s.assignedStaff || []).length;
            const unit = (DESIG_CONFIG[s.salesDesignation] || DESIG_CONFIG.TH).unit;
            if (downCount > 0) {
                extra = `<div class="ms-callout ms-callout-amber"><i class="fa-solid fa-triangle-exclamation" style="margin-top:2px;"></i><span>This ${esc(s.salesDesignation)} currently has <strong>${downCount} ${esc(unit)}</strong> assigned. They will be left without a manager until you reassign them.</span></div>`;
            }
        }
        if (s.isActive) {
            extra += `<p class="ms-hint" style="margin:10px 0 0;">Tip: if you only want to block access temporarily, <a href="#" data-action="deactivate-instead" style="color:#2563eb; font-weight:600;">deactivate instead</a>.</p>`;
        }
        $("msModalExtra").innerHTML = extra;

        $("msModal").classList.add("open");
        openOverlay();
        setTimeout(() => $("msModalCancel").focus(), 50);
    }

    function closeModal() {
        $("msModal").classList.remove("open");
        pendingDeleteId = null;
        closeOverlayIfIdle();
    }

    async function confirmDelete() {
        const id = pendingDeleteId;
        if (!id) return;
        const s = state.byId.get(id);
        const btn = $("msModalConfirm");
        const original = btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> Deleting…`;
        try {
            await api(`${API}/delete-staff-tenant/${encodeURIComponent(id)}`, { method: "DELETE" });
            toast(`${s ? s.fullName : "Staff member"} deleted.`);
            closeModal();
            if (edit.staff && String(edit.staff._id) === id) closeDrawer();
            await loadStaff({ silent: true });
        } catch (err) {
            toast(err.message || "Failed to delete staff member", "error");
        } finally {
            btn.disabled = false;
            btn.innerHTML = original;
        }
    }

    // ------------------------------------------------------------------
    // Event wiring (delegated)
    // ------------------------------------------------------------------
    $("msRefreshBtn").addEventListener("click", () => loadStaff());
    $("msAddBtn").addEventListener("click", () => { if (typeof loadPage === "function") loadPage("Add_staff"); });

    app.querySelectorAll("#msTypeTabs .ms-tab").forEach(tab => {
        tab.addEventListener("click", () => setTypeFilter(tab.getAttribute("data-type")));
    });

    app.querySelectorAll(".ms-stat").forEach(card => {
        card.addEventListener("click", () => {
            const type = card.getAttribute("data-filter-type");
            const status = card.getAttribute("data-filter-status");
            if (type) {
                state.filters.status = "all";
                $("msStatusFilter").value = "all";
                setTypeFilter(type);
            } else if (status) {
                state.filters.status = status;
                $("msStatusFilter").value = status;
                state.page = 1;
                renderTable();
            }
        });
    });

    let searchTimer = null;
    $("msSearch").addEventListener("input", (e) => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => {
            state.filters.search = e.target.value;
            state.page = 1;
            renderTable();
        }, 150);
    });
    $("msStatusFilter").addEventListener("change", (e) => { state.filters.status = e.target.value; state.page = 1; renderTable(); });
    $("msDesigFilter").addEventListener("change", (e) => { state.filters.desig = e.target.value; state.page = 1; renderTable(); });
    $("msSort").addEventListener("change", (e) => { state.filters.sort = e.target.value; renderTable(); });

    $("msPager").addEventListener("click", (e) => {
        const btn = e.target.closest("[data-page]");
        if (!btn || btn.disabled) return;
        state.page = Number(btn.getAttribute("data-page"));
        renderTable();
        app.scrollIntoView({ behavior: "smooth", block: "start" });
    });

    $("msTbody").addEventListener("click", (e) => {
        const el = e.target.closest("[data-action]");
        if (!el) return;
        const action = el.getAttribute("data-action");
        const id = el.getAttribute("data-id");
        if (action === "edit") openDrawer(id);
        else if (action === "password") openDrawer(id, true);
        else if (action === "delete") openDeleteModal(id);
        else if (action === "retry") loadStaff();
        else if (action === "add") { if (typeof loadPage === "function") loadPage("Add_staff"); }
        else if (action === "clear-filters") {
            state.filters = { ...state.filters, status: "all", desig: "all", search: "" };
            $("msSearch").value = "";
            $("msStatusFilter").value = "all";
            $("msDesigFilter").value = "all";
            setTypeFilter("all");
        }
    });
    $("msTbody").addEventListener("change", (e) => {
        const el = e.target.closest('[data-action="toggle-status"]');
        if (el) toggleStatus(el.getAttribute("data-id"), el);
    });
    $("msTbody").addEventListener("dblclick", (e) => {
        if (e.target.closest("button, label, input, a")) return;
        const row = e.target.closest("tr[data-id]");
        if (row) openDrawer(row.getAttribute("data-id"));
    });

    // Drawer controls
    $("msDrawerClose").addEventListener("click", closeDrawer);
    $("msDrawerCancel").addEventListener("click", closeDrawer);
    $("msDrawerSave").addEventListener("click", saveDrawer);
    $("msDrawerDelete").addEventListener("click", () => { if (edit.staff) openDeleteModal(String(edit.staff._id)); });
    $("msEditActive").addEventListener("change", updateActiveLabel);
    $("msEditForm").addEventListener("keydown", (e) => {
        if (e.key === "Enter" && e.target.tagName === "INPUT" && e.target.type !== "checkbox") {
            e.preventDefault();
            saveDrawer();
        }
    });

    app.querySelectorAll("#msEditRolePills .ms-role-pill").forEach(p => {
        p.addEventListener("click", () => setEditType(p.getAttribute("data-type"), { fromUser: true }));
    });
    app.querySelectorAll("#msEditDesigGrid .ms-desig-card").forEach(c => {
        c.addEventListener("click", () => setEditDesig(c.getAttribute("data-desig"), { fromUser: true }));
    });
    app.querySelectorAll("[data-eye-for]").forEach(btn => {
        btn.addEventListener("click", () => {
            const input = $(btn.getAttribute("data-eye-for"));
            const show = input.type === "password";
            input.type = show ? "text" : "password";
            btn.querySelector("i").className = show ? "fa-regular fa-eye-slash" : "fa-regular fa-eye";
        });
    });

    // Downline chooser
    $("msDlList").addEventListener("click", (e) => {
        if (e.target.closest('[data-action="dl-retry"]')) { loadDownlineOptions(); return; }
        const card = e.target.closest("[data-dl-id]");
        if (card) toggleDownline(card.getAttribute("data-dl-id"));
    });
    $("msDlList").addEventListener("keydown", (e) => {
        if (e.key !== " " && e.key !== "Enter") return;
        const card = e.target.closest("[data-dl-id]");
        if (card) { e.preventDefault(); e.stopPropagation(); toggleDownline(card.getAttribute("data-dl-id")); }
    });
    $("msDlSearch").addEventListener("input", renderDownlines);
    $("msDlAll").addEventListener("click", () => {
        const q = $("msDlSearch").value.trim().toLowerCase();
        edit.options.forEach(o => {
            if (!q || [o.name, o.fullName, o.clinicName, o.username, o.city, o.phoneNo].join(" ").toLowerCase().includes(q)) {
                edit.selected.add(String(o._id));
            }
        });
        renderDownlines();
    });
    $("msDlClear").addEventListener("click", () => { edit.selected.clear(); renderDownlines(); });

    // Modal controls
    $("msModalCancel").addEventListener("click", closeModal);
    $("msModalConfirm").addEventListener("click", confirmDelete);
    $("msModalExtra").addEventListener("click", async (e) => {
        if (!e.target.closest('[data-action="deactivate-instead"]')) return;
        e.preventDefault();
        const id = pendingDeleteId;
        const s = state.byId.get(id);
        closeModal();
        if (!s) return;
        try {
            const json = await api(`${API}/update-staff-tenant/${encodeURIComponent(id)}`, { method: "PUT", body: { isActive: false } });
            Object.assign(s, json.data || { isActive: false });
            if (edit.staff && String(edit.staff._id) === id) { $("msEditActive").checked = false; updateActiveLabel(); }
            toast(`${s.fullName} deactivated.`);
            renderStats();
            renderTable();
        } catch (err) {
            toast(err.message || "Failed to deactivate", "error");
        }
    });

    $("msOverlay").addEventListener("click", () => {
        if ($("msModal").classList.contains("open")) closeModal();
        else closeDrawer();
    });

    // Single global Esc handler, replaced on each page visit so listeners never stack
    if (window.__manageStaffKeyHandler) document.removeEventListener("keydown", window.__manageStaffKeyHandler);
    window.__manageStaffKeyHandler = function (e) {
        if (!document.body.contains(app)) {
            document.removeEventListener("keydown", window.__manageStaffKeyHandler);
            window.__manageStaffKeyHandler = null;
            return;
        }
        if (e.key !== "Escape") return;
        if ($("msModal").classList.contains("open")) closeModal();
        else if ($("msDrawer").classList.contains("open")) closeDrawer();
    };
    document.addEventListener("keydown", window.__manageStaffKeyHandler);

    // ------------------------------------------------------------------
    // Init
    // ------------------------------------------------------------------
    loadStaff().then(() => {
        // Deep link: loadPage('Manage_staff', null, staffId) opens that staff member's editor
        const params = new URLSearchParams(window.location.search);
        const deepId = params.get("staffId") || params.get("_id");
        if (deepId && state.byId.has(deepId)) openDrawer(deepId);
    });
})();
