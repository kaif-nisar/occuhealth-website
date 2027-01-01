// Sample type helpers shared by the booking, bulk and catalogue controllers.

// Older mobile app builds turned a panel's sample list into text, so a tube could
// arrive as "[SERUM]" (or "[SERUM" / "EDTA]" for a panel with several samples).
export function cleanSampleType(value) {
    return String(value ?? "")
        .replace(/^[\s[]+|[\s\]]+$/g, "")
        .replace(/\s+/g, " ");
}

// Comparison key: "[SERUM]", "Serum" and " serum " are the same tube.
export function normalizeSampleType(value) {
    return cleanSampleType(value).toLowerCase();
}

// Cleans the sample type of every booking row and joins rows that are the same
// physical tube (same sample type and same barcode) into one.
export function mergeSameTubeRows(rows) {
    if (!Array.isArray(rows)) return rows;

    const merged = [];
    const rowByTube = new Map();

    rows.forEach((raw) => {
        if (!raw || typeof raw !== "object") {
            merged.push(raw);
            return;
        }

        const row = { ...raw };
        if (row.typeOfSample !== undefined) row.typeOfSample = cleanSampleType(row.typeOfSample);

        const type = normalizeSampleType(row.typeOfSample);
        const barcode = String(row.confirmBarcodeId || row.barcodeId || "").trim();
        const key = type && barcode ? `${type}__${barcode}` : "";
        const first = key ? rowByTube.get(key) : null;

        if (!first) {
            if (key) rowByTube.set(key, row);
            merged.push(row);
            return;
        }

        first.testName = [first.testName, row.testName].filter(Boolean).join(", ");
        const ids = new Map();
        [first.ids, row.ids].forEach((list) => {
            (Array.isArray(list) ? list : []).forEach((item) => {
                ids.set(`${item?.id || item?._id}__${item?.collectionName}`, item);
            });
        });
        first.ids = [...ids.values()];
    });

    return merged;
}

// Installed mobile app builds print a list as "[SERUM]" and so ask for a second
// barcode for the same tube. They read plain text correctly, so the app (Dart
// HTTP client) gets "SERUM,EDTA"; the website keeps getting the list.
export function sampleTypesForClient(req, items) {
    const isMobileApp = /^dart\//i.test(String(req.get?.("User-Agent") || ""));
    if (!isMobileApp || !Array.isArray(items)) return items;

    return items.map((item) => (Array.isArray(item?.sampleType)
        ? { ...item, sampleType: item.sampleType.map(cleanSampleType).filter(Boolean).join(",") }
        : item));
}
