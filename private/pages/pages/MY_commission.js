(async function myCommission() {
    const cards = [[".card.red p", "today"], [".card.green p", "month"], [".card.blue p", "total"]];
    const show = (text) => cards.forEach(([selector, key]) => {
        const box = document.querySelector(selector);
        if (box) box.textContent = text(key);
    });

    try {
        const response = await fetch(`${BASE_URL}/api/v1/user/total-commission?userId=${userId}`);
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.message || "Commission could not be loaded");
        show((key) => `Rs. ${Number(result.data[key] || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`);
    } catch (error) {
        console.error("Error fetching commission data:", error);
        show(() => "Not available");
    }
})();
