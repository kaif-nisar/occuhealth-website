(function walletTransactions() {
    const escapeText = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
    const body = document.getElementById("transaction-body");
    const search = document.getElementById("search");
    const startDate = document.getElementById("start-date");
    const endDate = document.getElementById("end-date");
    const timeSpan = document.getElementById("time-span");
    const message = (text) => { body.innerHTML = `<tr><td colspan="7">${escapeText(text)}</td></tr>`; };
    let transactions = [];

    function render() {
        const term = search.value.trim().toLowerCase();
        const shown = transactions.filter((item) => !term
            || [item.description, item.remarks, item.transactionId, item.amount].join(" ").toLowerCase().includes(term));
        if (!shown.length) return message("No transactions found.");
        body.innerHTML = shown.map((item) => {
            const date = new Date(item.createdAt);
            const isCredit = item.type === "credit";
            return `
            <tr>
                <td>${date.toLocaleDateString("en-GB", { timeZone: "Asia/Kolkata" })}</td>
                <td>${date.toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" })}</td>
                <td>${isCredit ? "Received" : "Paid"}</td>
                <td style="color: ${isCredit ? "#2e7d32" : "#d32f2f"};">${isCredit ? "+" : "-"}${Number(item.amount || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}</td>
                <td>${escapeText(item.remarks)}</td>
                <td>${escapeText(item.transactionId)}</td>
                <td>${escapeText(item.description)}</td>
            </tr>`;
        }).join("");
    }

    async function load() {
        message("Loading...");
        try {
            const query = new URLSearchParams({ userId, startDate: startDate.value, endDate: endDate.value, timeStamp: timeSpan.value });
            const response = await fetch(`${BASE_URL}/api/v1/user/transaction-history?${query}`);
            const data = await response.json();
            if (!response.ok) throw new Error(data.message || "Transactions could not be loaded");
            transactions = data.transactions || [];
            render();
        } catch (error) {
            console.error("Error fetching transactions:", error);
            transactions = [];
            message(error.message);
        }
    }

    // A time span and exact dates exclude each other.
    timeSpan.addEventListener("change", () => { startDate.value = ""; endDate.value = ""; });
    [startDate, endDate].forEach((input) => input.addEventListener("change", () => { timeSpan.value = ""; }));
    document.getElementById("transaction-search").addEventListener("click", load);
    search.addEventListener("input", render);
    load();
})();
