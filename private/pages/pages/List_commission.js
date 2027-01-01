(function listCommission() {
    const escapeText = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
    const money = (value) => Number(value || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 });
    const showDate = (value) => new Date(value).toLocaleDateString("en-GB", { timeZone: "Asia/Kolkata" });
    const isoDay = (date) => new Date(date.getTime() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const body = document.getElementById("tbody");
    const start = document.getElementById("start");
    const end = document.getElementById("end");
    const search = document.getElementById("search");
    const message = (text) => { body.innerHTML = `<tr><td colspan="8">${escapeText(text)}</td></tr>`; };
    let bookings = [];

    function render() {
        const term = search.value.trim().toLowerCase();
        const shown = bookings.filter((item) => !term
            || [item.bookingId, item.bookedBy, item.patientName, item.tests.join(" ")].join(" ").toLowerCase().includes(term));
        if (!shown.length) return message("No commission found for these dates.");
        const total = shown.reduce((sum, item) => sum + item.commission, 0);
        body.innerHTML = shown.map((item, index) => `
            <tr>
                <td>${index + 1}</td>
                <td>${showDate(item.date)}</td>
                <td>${escapeText(item.bookingId)}${item.cancelled ? " (Cancelled)" : ""}</td>
                <td>${money(item.bookingAmount)}</td>
                <td>${money(item.myAmount)}</td>
                <td>${money(item.commission)}</td>
                <td>${escapeText(item.bookedBy)}</td>
                <td>${escapeText(item.tests.join(", ") || "N/A")}</td>
            </tr>`).join("") + `<tr><td colspan="5"><b>Total commission</b></td><td><b>${money(total)}</b></td><td colspan="2"></td></tr>`;
    }

    async function load() {
        message("Loading...");
        try {
            const query = new URLSearchParams({ userId, startDate: start.value, endDate: end.value });
            const response = await fetch(`${BASE_URL}/api/v1/user/commission-list?${query}`);
            const result = await response.json();
            if (!response.ok || !result.success) throw new Error(result.message || "Commission could not be loaded");
            bookings = result.data;
            render();
        } catch (error) {
            console.error("Error fetching commission data:", error);
            bookings = [];
            message(error.message);
        }
    }

    end.value = isoDay(new Date());
    start.value = isoDay(new Date(Date.now() - 29 * 24 * 60 * 60 * 1000));
    document.querySelector(".search-section button").addEventListener("click", load);
    search.addEventListener("input", render);
    load();
})();
