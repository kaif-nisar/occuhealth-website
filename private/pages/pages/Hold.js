(async function holdBookings() {
    const escapeText = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
    const body = document.getElementById("holdbookingsBody");
    const message = (text) => { body.innerHTML = `<tr><td colspan="7" class="no-report">${escapeText(text)}</td></tr>`; };

    function render(bookings) {
        const own = [String(userId), String(user?.parentUser?._id || user?.parentUser || "")];
        body.innerHTML = bookings.map((booking, index) => {
            const messages = (booking.messages || []).map((item) => (own.includes(String(item.senderId))
                ? `<div class="byfranchiseediv"><div class="byfranchisee">${escapeText(item.message)}</div></div>`
                : `<div class="byadmindiv"><div class="byadmin">${escapeText(item.message)}</div></div>`)).join("");
            const isHold = /hold/i.test(booking.status);
            return `
            <tr data-bookingid="${escapeText(booking.bookingId)}">
                <td>${index + 1}</td>
                <td>${new Date(booking.date).toLocaleDateString("en-GB", { timeZone: "Asia/Kolkata" })}</td>
                <td>${escapeText(booking.bookingId)}</td>
                <td>${escapeText(booking.patientName)}</td>
                <td>
                    ${booking.holdReason ? `<div><b>Reason:</b> ${escapeText(booking.holdReason)}</div>` : ""}
                    ${messages}
                    <div class="messageBox">
                        <textarea cols="40" aria-label="Reply to the lab" placeholder="Reply to the lab"></textarea>
                        <button type="button" class="hold-send">Send</button>
                    </div>
                </td>
                <td>${escapeText(booking.total)}</td>
                <td><div style="padding: 2px 4px; border-radius: 2px; background-color: ${isHold ? "#FFD580" : "#87CEEB"}; text-align: center;">${escapeText(booking.status)}</div></td>
            </tr>`;
        }).join("");
    }

    async function load() {
        try {
            const response = await fetch(`${BASE_URL}/api/v1/user/HoldBookings`);
            const result = await response.json();
            if (!response.ok) throw new Error(result.message);
            if (!Array.isArray(result.data) || !result.data.length) return message("No Reports");
            render(result.data);
        } catch (error) {
            console.error("Error loading hold bookings:", error);
            message("Bookings could not be loaded. Please open the page again.");
        }
    }

    body.addEventListener("click", async (event) => {
        const button = event.target.closest(".hold-send");
        if (!button) return;
        const row = button.closest("tr");
        const text = row.querySelector("textarea").value.trim();
        if (!text) return alert("Please write a message first.");
        button.disabled = true;
        try {
            const response = await fetch(`${BASE_URL}/api/v1/user/saveConversation`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ senderId: userId, bookingId: row.dataset.bookingid, message: text }),
            });
            if (!response.ok) throw new Error("Message was not sent");
            await load();
        } catch (error) {
            console.error(error);
            button.disabled = false;
            alert("Message was not sent. Please try again.");
        }
    });

    await load();
})();
