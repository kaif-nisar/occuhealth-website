(function commissionLedger() {
    const escapeText = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
    const money = (value) => Number(value || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 });
    const showDate = (value) => new Date(value).toLocaleDateString("en-GB", { timeZone: "Asia/Kolkata" });
    const isoDay = (date) => new Date(date.getTime() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const form = document.getElementById("commissionLedgerForm");
    const month = document.getElementById("commissionLedgerMonth");
    const summary = document.getElementById("commissionLedgerSummary");
    const body = document.getElementById("commissionLedgerBody");
    const message = (text) => {
        summary.textContent = "";
        body.innerHTML = `<tr><td colspan="8">${escapeText(text)}</td></tr>`;
    };

    async function load() {
        message("Loading...");
        try {
            const query = new URLSearchParams({ userId, month: month.value });
            const response = await fetch(`${BASE_URL}/api/v1/user/commission-ledger?${query}`);
            const result = await response.json();
            if (!response.ok || !result.success) throw new Error(result.message || "Commission could not be loaded");
            const { entries, earned, reversed, net } = result.data;
            if (!entries.length) return message("No commission in this month.");
            summary.textContent = `Commission: Rs. ${money(earned)} | Taken back for cancelled bookings: Rs. ${money(reversed)} | Month total: Rs. ${money(net)}`;
            body.innerHTML = entries.map((entry, index) => `
                <tr>
                    <td>${index + 1}</td>
                    <td>${showDate(entry.date)}</td>
                    <td>${escapeText(entry.bookingId)}</td>
                    <td>${escapeText(entry.patientName)}</td>
                    <td>${escapeText(entry.tests.join(", ") || (entry.reversed ? "Booking cancelled" : "N/A"))}</td>
                    <td>${entry.earned ? money(entry.earned) : ""}</td>
                    <td>${entry.reversed ? money(entry.reversed) : ""}</td>
                    <td>${money(entry.total)}</td>
                </tr>`).join("");
        } catch (error) {
            console.error("Error fetching commission ledger:", error);
            message(error.message);
        }
    }

    month.value = isoDay(new Date()).slice(0, 7);
    form.addEventListener("submit", (event) => {
        event.preventDefault();
        load();
    });
    load();
})();
