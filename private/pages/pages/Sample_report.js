(function sampleReport() {
    const escapeText = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
    const select = document.getElementById("sampleReportTest");
    const result = document.getElementById("sampleReportResult");
    const message = (text) => {
        result.hidden = false;
        result.textContent = text;
    };

    const normalRange = (parameter) => {
        const ranges = (parameter.NormalValue || []).map((range) => {
            const limits = [range.lowerValue, range.upperValue].filter((value) => value !== undefined && value !== null && value !== "").join(" - ");
            if (!limits) return "";
            const age = range.minAge || range.maxAge
                ? `${range.minAge || 0} ${range.minAgeUnit || ""} to ${range.maxAge || ""} ${range.maxAgeUnit || ""}`.replace(/\s+/g, " ").trim()
                : "";
            const group = [range.gender, age].filter(Boolean).join(", ");
            return escapeText(group ? `${group}: ${limits}` : limits);
        }).filter(Boolean);
        return ranges.join("<br>") || escapeText(parameter.text || "-");
    };

    async function loadTests() {
        try {
            const response = await fetch(`${BASE_URL}/api/v1/user/get-test?userId=${userId}`, { method: "POST" });
            const tests = await response.json();
            if (!response.ok || !Array.isArray(tests)) throw new Error("Tests could not be loaded");
            tests
                .filter((test) => test.testId && test.testName)
                .sort((a, b) => a.testName.localeCompare(b.testName))
                .forEach((test) => select.add(new Option(test.testName, test.testId)));
            if (select.options.length === 1) message("No test is assigned to you yet.");
        } catch (error) {
            console.error("Error loading tests:", error);
            message("Tests could not be loaded. Please open the page again.");
        }
    }

    async function showReport() {
        if (!select.value) return message("Please select a test.");
        message("Loading...");
        try {
            const response = await fetch(`${BASE_URL}/api/v1/user/sample-report?testId=${encodeURIComponent(select.value)}`);
            const data = await response.json();
            if (!response.ok || !data.success) throw new Error(data.message || "Sample report could not be loaded");
            const test = data.data;
            const parameters = [...(test.parameters || [])].sort((a, b) => (a.order || 0) - (b.order || 0));
            result.innerHTML = `
                <h2>${escapeText(test.Name)}</h2>
                <p>Sample: ${escapeText(test.sampleType || "-")}${test.method ? ` | Method: ${escapeText(test.method)}` : ""}</p>
                <table>
                    <thead><tr><th>Investigation</th><th>Result</th><th>Unit</th><th>Normal Range</th></tr></thead>
                    <tbody>${parameters.map((parameter) => `
                        <tr>
                            <td>${escapeText(parameter.Para_name)}</td>
                            <td></td>
                            <td>${escapeText(parameter.unit || "-")}</td>
                            <td>${normalRange(parameter)}</td>
                        </tr>`).join("") || '<tr><td colspan="4">No parameters are set for this test.</td></tr>'}
                    </tbody>
                </table>`;
        } catch (error) {
            console.error("Error loading sample report:", error);
            message(error.message);
        }
    }

    document.getElementById("sampleReportSearch").addEventListener("click", showReport);
    loadTests();
})();
