async function bookingload() {
    let sheetJSPromise = null;
    function ensureSheetJSLoaded() {
        if (window.XLSX) return Promise.resolve();
        if (!sheetJSPromise) {
            sheetJSPromise = loadScript('https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js').catch(err => {
                sheetJSPromise = null;
                console.warn('SheetJS load error:', err);
            });
        }
        return sheetJSPromise;
    }
    // Load SheetJS non-blocking in background for bulk operations
    ensureSheetJSLoaded();

    const userfallback = userId;
    // Cache DOM elements - ek baar select karo, baar baar nahi
    const DOM = {
        totalprice: document.querySelector('#header span'),
        patientamount: document.querySelector('#header2 span'),
        discountinput: document.getElementById('discount-amount'),
        testSelection: document.getElementById('test-selection'),
        discountpercentage: document.getElementById('discount-percentage'),
        tableBody: document.getElementById('tableBody'),
        selectedTests: document.getElementById('test-selected'),
        bulkFileInput: document.getElementById('bulk-booking-file-input'),
        readBulkFileBtn: document.getElementById('read-bulk-file-btn'),
        bulkPreviewContainer: document.getElementById('bulk-booking-preview-container'),
        bulkPreviewTable: document.getElementById('bulk-booking-preview-table'),
        confirmBulkBookingsBtn: document.getElementById('confirm-bulk-bookings-btn'),
        bulkProgress: document.getElementById('bulk-booking-progress'),
        loader: document.querySelector('.loader')
    };

    let total = 0;
    let testDataCache = []; // Cache test data globally

    // Early execution - jo functions DOM pe dependent nahi hain
    if (user?.role === "admin" && user?.tenantId?.modelType === "1layer") {
        singlelayerfunction();
    }

    function singlelayerfunction() {
        const discountsection = document.querySelectorAll('.discountsection');
        discountsection.forEach(element => element.style.display = "block");
    }

    async function checkrandomId(randomId) {
        try {
            const response = await fetch(`${BASE_URL}/api/v1/user/findbookingId?randomId=${randomId}`);
            const data = await response.json();
            return !data.exists;
        } catch (error) {
            console.error("Error checking random ID:", error.message);
            return false;
        }
    }

    // Helper function to dynamically load scripts
    function loadScript(src) {
        return new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = src;
            script.onload = resolve;
            script.onerror = reject;
            document.head.appendChild(script);
        });
    }
    // Optimized: Generate random ID without multiple checks (probabilistic approach)
    function generateRandomId() {
        return "OH" + Math.floor(Math.random() * 10000000000);
    }

    async function fetchWalletAmount(id) {
        if (!id) return;
        try {
            const response = await fetch(`${BASE_URL}/api/v1/user/get-wallet-balance?userId=${id}`, {
                headers: {
                    'Authorization': `Bearer ${localStorage.getItem('token') || ''}`
                }
            });
            const data = await response.json();
            if (data.success) {
                const balance = Number(data.balance) || 0;
                const overdraftAllowed = Boolean(data.overdraftAllowed);
                const overdraftLimit = Number(data.overdraftLimit) || 0;
                const availableBalance = overdraftAllowed ? (balance + overdraftLimit) : Math.max(0, balance);

                window.currentWalletBalance = balance;
                window.overdraftAllowed = overdraftAllowed;
                window.overdraftLimit = overdraftLimit;
                window.availableBalance = availableBalance;

                const balanceDisplay = document.getElementById('wallet-balance');
                if (balanceDisplay) {
                    if (overdraftAllowed) {
                        const isMinusInUse = balance < 0;
                        balanceDisplay.style.background = isMinusInUse ? '#fff3cd' : '#eaf4ff';
                        balanceDisplay.style.color = isMinusInUse ? '#856404' : '#007bff';
                        balanceDisplay.style.borderColor = isMinusInUse ? '#ffeeba' : '#bde0fe';
                        
                        balanceDisplay.innerHTML = `
                            <span><strong>Wallet:</strong> <span style="color: ${balance < 0 ? '#d90429' : '#28a745'};">₹${balance.toFixed(2)}</span></span>
                            <span style="margin: 0 6px; color: #aaa;">|</span>
                            <span><strong>Credit Limit:</strong> ₹${overdraftLimit.toFixed(2)}</span>
                            <span style="margin: 0 6px; color: #aaa;">|</span>
                            <span><strong>Available:</strong> <span style="color: #007bff; font-weight: 700;">₹${availableBalance.toFixed(2)}</span></span>
                            <span style="margin-left: 6px; font-size: 11px; padding: 2px 6px; background: #28a745; color: #fff; border-radius: 10px;">Minus Booking ON</span>
                        `;
                    } else {
                        const isLowOrZero = balance <= 0;
                        balanceDisplay.style.background = isLowOrZero ? '#f8d7da' : '#eaf4ff';
                        balanceDisplay.style.color = isLowOrZero ? '#721c24' : '#007bff';
                        balanceDisplay.style.borderColor = isLowOrZero ? '#f5c6cb' : '#bde0fe';

                        balanceDisplay.innerHTML = `
                            <span><strong>Wallet Balance:</strong> <span style="color: ${balance <= 0 ? '#d90429' : '#28a745'}; font-weight: 700;">₹${balance.toFixed(2)}</span></span>
                            <span style="margin-left: 8px; font-size: 11px; padding: 2px 6px; background: #6c757d; color: #fff; border-radius: 10px;">Minus Booking OFF</span>
                        `;
                    }
                }

                const bulkBalanceDisplay = document.getElementById('bulk-wallet-balance-display');
                if (bulkBalanceDisplay) {
                    if (overdraftAllowed) {
                        bulkBalanceDisplay.innerHTML = `₹${balance.toFixed(2)} <span style="font-size: 12px; color: #28a745; font-weight: 600;">(Available: ₹${availableBalance.toFixed(2)} incl. ₹${overdraftLimit.toFixed(2)} credit)</span>`;
                    } else {
                        bulkBalanceDisplay.innerText = `₹${balance.toFixed(2)}`;
                    }
                }
            }
        } catch (error) {
            console.error("Error fetching wallet balance:", error);
        }
    }

    function normalizeList(value) {
        if (Array.isArray(value)) {
            return value
                .map(item => String(item ?? "").trim())
                .filter(Boolean);
        }

        return String(value ?? "")
            .split(",")
            .map(item => item.trim())
            .filter(Boolean);
    }

    function getCatalogItemName(item) {
        return item?.Name
            || item?.name
            || item?.packageName
            || item?.testName // ✅ Added for testSchema
            || item?.panelName // ✅ Added for addPannel
            || "";
    }

    function getCatalogItemId(item) {
        return item?._id
            || item?.testId
            || item?.panelId
            || item?.packageId
            || "";
    }

    function getCatalogItemCollection(item) {
        if (item?.Name || item?.testName) return "testSchema";
        if (item?.name || item?.panelName) return "addPannel";
        if (item?.packageName) return "Package";
        return "";
    }

    function getCatalogItemPrice(item) {
        const rawPrice = item?.final_price
            ?? item?.finalPrice
            ?? item?.packageFee
            ?? item?.Price
            ?? item?.price
            ?? item?.myPrice
            ?? item?.basePrice
            ?? 0;

        return Number(rawPrice) || 0;
    }

    function getCatalogItemSampleTypes(item) {
        if (item?.Name) {
            return normalizeList(item.sampleType);
        }

        if (item?.name) {
            return normalizeList(item.sample_types);
        }

        if (item?.packageName) {
            const directSamples = [
                ...normalizeList(item.sampleType),
                ...normalizeList(item.sample_types),
                ...normalizeList(item.testSample),
                ...normalizeList(item.pannelSample),
            ];
            const nestedSamples = [];

            (Array.isArray(item.testIds) ? item.testIds : []).forEach((test) => {
                nestedSamples.push(...normalizeList(test?.sampleType));
            });

            (Array.isArray(item.pannelIds) ? item.pannelIds : []).forEach((panel) => {
                nestedSamples.push(...normalizeList(panel?.sample_types));
            });

            return [...new Set([...directSamples, ...nestedSamples])];
        }

        return normalizeList(item?.sampleType || item?.sample_types);
    }

    // Optimized: Test rendering with DocumentFragment for better performance
    function renderTests(testData, panelData, packageData) {
        if (!DOM.testSelection) return;

        const fragment = document.createDocumentFragment();

        // Render tests
        if (Array.isArray(testData)) {
            testData.forEach(test => {
                const span = createTestElement(test, 'testSchema', {
                    price: test.myPrice || test.finalPrice || test.basePrice || 0,
                    shortname: test.Short_name || ''
                });
                fragment.appendChild(span);
            });
        }

        // Render panels
        if (Array.isArray(panelData)) {
            panelData.forEach(panel => {
                const span = createTestElement(panel, 'addPannel', {
                    price: panel.myPrice || panel.finalPrice || panel.basePrice || 0,
                    name: panel.panelName,
                    shortname: panel.Short_name || panel.short_name || panel.shortName || ''
                });
                fragment.appendChild(span);
            });
        }

        // Render packages
        if (Array.isArray(packageData)) {
            packageData.forEach(pkg => {
                const uniqueSamples = getCatalogItemSampleTypes(pkg);

                const span = createTestElement(pkg, 'Package', {
                    price: pkg.myPrice || pkg.finalPrice || pkg.basePrice || 0,
                    name: pkg.packageName,
                    sampleType: uniqueSamples
                });
                fragment.appendChild(span);
            });
        }

        DOM.testSelection.innerHTML = '';
        DOM.testSelection.appendChild(fragment);
        updateTestOptionsCache();
    }

    // Helper: Create test element efficiently
    function createTestElement(item, collection, options = {}) {
        const span = document.createElement('span');
        const id = getCatalogItemId(item);
        const name = options.name || getCatalogItemName(item);
        const sampleType = options.sampleType || getCatalogItemSampleTypes(item);

        span.id = id;
        span.className = 'tests-name-option';
        span.setAttribute('data-price', options.price);
        span.setAttribute('sample-Type', Array.isArray(sampleType) ? sampleType.join(',') : sampleType);
        span.setAttribute('data-id', id);
        span.setAttribute('data-collection', collection);
        if (options.shortname) span.setAttribute('shortname', options.shortname);
        span.textContent = name;

        return span;
    }

    // Optimized: Fetch all data - reduced to single responsibility
    async function fetchAllData() {
        if (typeof userId === 'undefined') {
            console.warn("userId not defined");
            return { tests: [], panels: [], packages: [] };
        }

        try {
            const [testRes, panelRes, packageRes] = await Promise.all([
                fetch(`${BASE_URL}/api/v1/user/get-test?userId=${userId}`, { method: "POST" }),
                fetch(`${BASE_URL}/api/v1/user/get-all-pannels?userId=${userId}`, { method: "POST" }),
                fetch(`${BASE_URL}/api/v1/user/get-all-packages?userId=${userId}`, { method: "POST" })
            ]);

            const [tests, panels, packages] = await Promise.all([
                testRes.json(),
                panelRes.json(),
                packageRes.json()
            ]);

            console.log("Fetched data:", { tests, panels, packages });
            // Normalize results: API returns can be direct arrays or objects with data key
            return { 
                tests: tests?.tests || tests?.data || (Array.isArray(tests) ? tests : []),
                panels: panels?.panels || panels?.data || (Array.isArray(panels) ? panels : []),
                packages: packages?.packages || packages?.data || (Array.isArray(packages) ? packages : [])
            };
        } catch (error) {
            console.error("Error fetching data:", error);
            return { tests: [], panels: [], packages: [] };
        }
    }

    // Optimized: Event delegation for test selection (single listener)
    function setupTestSelection() {
        if (!DOM.testSelection || !DOM.tableBody || !DOM.selectedTests) return;
        
        DOM.testSelection.addEventListener('click', (e) => {
            // FIX: Ensure we get the actual test element, not a child
            const test = e.target.classList.contains('tests-name-option') 
                ? e.target 
                : e.target.closest('.tests-name-option');
            
            if (!test) return;

            // FIX: Check if already selected to prevent duplicates
            if (test.style.display === 'none' || test.classList.contains('selected')) {
                return;
            }

            handleTestClick(test);
        });
    }

    function handleTestClick(test) {
        const sampleType = test.getAttribute('sample-type');
        const testId = test.getAttribute('data-id');
        const collectionName = test.getAttribute('data-collection');
        const testPrice = parseFloat(test.getAttribute('data-price')) || 0;

        if (!sampleType || !testId || !collectionName) return;

        const samples = sampleType.includes(',')
            ? [...new Set(sampleType.split(','))]
            : [sampleType];

        samples.forEach(sample => {
            addTestToTable(sample, testId, collectionName, test.textContent);
        });

        // Add to selected tests
        const selectedTag = document.createElement("span");
        selectedTag.textContent = test.textContent;
        selectedTag.className = 'realSelectedTests';
        selectedTag.setAttribute('data-price', testPrice);
        selectedTag.setAttribute('data-id', testId);
        selectedTag.setAttribute('data-collection', collectionName);
        if (test.getAttribute('shortname')) {
            selectedTag.setAttribute('shortname', test.getAttribute('shortname'));
        }

        // FIX: Mark as selected and hide immediately
        test.classList.add('selected');
        test.style.display = "none";
        
        total += testPrice;
        updatePriceDisplay();

        DOM.selectedTests.appendChild(selectedTag);

        // Remove handler
        selectedTag.addEventListener('click', () => handleTestRemove(selectedTag, test));
    }

    function addTestToTable(sample, testId, collectionName, testName) {
        if (!DOM.tableBody) return;

        const rows = DOM.tableBody.querySelectorAll('tr');
        let existingRow = null;

        for (const row of rows) {
            if (row.cells[1]?.textContent === sample) {
                existingRow = row;
                break;
            }
        }

        if (existingRow) {
            let testData = JSON.parse(existingRow.getAttribute("data-test-data") || "[]");
            if (!testData.some(item => item.id === testId && item.collectionName === collectionName)) {
                testData.push({ id: testId, collectionName: collectionName });
                existingRow.setAttribute("data-test-data", JSON.stringify(testData));
                rebuildTestNamesInRow(existingRow);
            }
        } else {
            const randomNumber = (user?.tenantId?.modelType === "1layer")
                ? Math.floor(100000 + Math.random() * 900000)
                : "";

            const row = document.createElement('tr');
            row.setAttribute("data-test-data", JSON.stringify([{ id: testId, collectionName: collectionName }]));
            // FIX: Remove empty first cell, add S.No. directly with value
            row.innerHTML = `
                <td>${DOM.tableBody.querySelectorAll('tr').length + 1}</td>
                <td>${sample}</td>
                <td>
                    <input type="text" placeholder="Enter barcodeId" name="barcodeId" value="${randomNumber}">
                    <br>
                    <input type="text" placeholder="Enter SampleId" name="confirmBarcodeId" value="${randomNumber}">
                </td>
                <td>${testName}</td>`;
            DOM.tableBody.appendChild(row);
        }
        // FIX: Reindex after adding new row
        reindexRows();
    }

    function handleTestRemove(selectedTag, originalTest) {
        const testPrice = parseFloat(selectedTag.getAttribute('data-price')) || 0;
        const testId = selectedTag.getAttribute('data-id');
        const collectionName = selectedTag.getAttribute('data-collection');

        total -= testPrice;
        updatePriceDisplay();

        // FIX: Remove selected class and show the test again
        originalTest.classList.remove('selected');
        originalTest.style.display = "block";
        selectedTag.remove();

        // Remove from table
        const rows = DOM.tableBody.querySelectorAll('tr');
        rows.forEach(row => {
            let testData = JSON.parse(row.getAttribute("data-test-data") || "[]");
            testData = testData.filter(item => !(item.id === testId && item.collectionName === collectionName));

            if (testData.length > 0) {
                row.setAttribute("data-test-data", JSON.stringify(testData));
                rebuildTestNamesInRow(row);
            } else {
                row.remove();
            }
        });
        reindexRows();
    }

    function rebuildTestNamesInRow(row) {
        const testData = JSON.parse(row.getAttribute("data-test-data") || "[]");
        const names = testData.map(item => {
            const selector = `.tests-name-option[data-id="${item.id}"][data-collection="${item.collectionName}"]`;
            const option = document.querySelector(selector);
            return option ? option.textContent : "";
        }).filter(Boolean);

        if (row.cells && row.cells[3]) {
            row.cells[3].textContent = names.join(', ');
        }
    }

    function reindexRows() {
        const rows = DOM.tableBody?.querySelectorAll('tr');
        if (!rows) return;

        rows.forEach((row, index) => {
            if (row.cells && row.cells[0]) {
                row.cells[0].textContent = index + 1;
            }
        });
    }

    function updatePriceDisplay() {
        const totalStr = `${total.toFixed(2)}`;
        if (DOM.totalprice) DOM.totalprice.textContent = totalStr;
        if (DOM.patientamount) DOM.patientamount.textContent = totalStr;
        updateDiscountCalculations();
    }

    function updateDiscountCalculations() {
        if (!DOM.discountinput || !DOM.patientamount || !DOM.discountpercentage) return;

        const inputValue = parseFloat(DOM.discountinput.value) || 0;
        if (total <= 0) return;

        if (inputValue >= total) {
            DOM.patientamount.textContent = "0.00";
            DOM.discountpercentage.value = "100%";
        } else if (inputValue > 0) {
            DOM.patientamount.textContent = (total - inputValue).toFixed(2);
            DOM.discountpercentage.value = ((inputValue / total) * 100).toFixed(2) + "%";
        }
    }

    // Optimized search with debouncing
    let searchTimeout;
    function setupSearch() {
        const selectTestSearch = document.getElementById('selectTestDivforSearch');
        const selectedTestSearch = document.getElementById('selectedTestDivforSearch');

        if (selectTestSearch) {
            selectTestSearch.addEventListener('input', (e) => {
                clearTimeout(searchTimeout);
                searchTimeout = setTimeout(() => filterTests(e.target.value.toLowerCase()), 200);
            });
        }

        if (selectedTestSearch) {
            selectedTestSearch.addEventListener('input', (e) => {
                clearTimeout(searchTimeout);
                searchTimeout = setTimeout(() => filterSelectedTests(e.target.value.toLowerCase()), 200);
            });
        }
    }

    function getSearchScore(item, q) {
        const s = item.shortname;
        const t = item.text;

        const shortExact = s && s === q;
        const shortStartsWith = s && s.startsWith(q);
        const shortIncludes = s && s.includes(q);

        const textExact = t === q;
        const textStartsWith = t.startsWith(q);
        const textWordStartsWith = t.split(/\s+/).some(w => w.startsWith(q));
        const textIncludes = t.includes(q);

        if (!shortIncludes && !textIncludes) {
            return 0;
        }

        // Priority 1: Short Name match
        if (shortExact) return 10000;
        if (shortStartsWith) return 5000;
        if (shortIncludes) return 2000;

        // Priority 2: Full Name match
        if (textExact) return 1000;
        if (textStartsWith) return 800;
        if (textWordStartsWith) return 500;
        if (textIncludes) return 100;

        return 0;
    }

    let testOptionsCache = [];
    function updateTestOptionsCache() {
        testOptionsCache = [];
        if (!DOM.testSelection) return;
        const children = DOM.testSelection.children;
        for (let i = 0; i < children.length; i++) {
            const child = children[i];
            testOptionsCache.push({
                element: child,
                text: (child.textContent || '').trim().toLowerCase(),
                shortname: (child.getAttribute('shortname') || '').trim().toLowerCase(),
                initialIndex: i
            });
        }
    }

    function filterTests(query) {
        if (!testOptionsCache || testOptionsCache.length === 0) {
            updateTestOptionsCache();
        }
        const q = (query || '').trim().toLowerCase();

        if (!q) {
            testOptionsCache
                .slice()
                .sort((a, b) => a.initialIndex - b.initialIndex)
                .forEach(item => {
                    DOM.testSelection.appendChild(item.element);
                    if (!item.element.classList.contains('selected')) {
                        item.element.style.display = '';
                    }
                });
            return;
        }

        const scoredItems = [];
        for (let i = 0; i < testOptionsCache.length; i++) {
            const item = testOptionsCache[i];
            if (item.element.classList.contains('selected')) continue;
            const score = getSearchScore(item, q);
            if (score > 0) {
                item.element.style.display = '';
                scoredItems.push({ item, score });
            } else {
                item.element.style.display = 'none';
            }
        }

        scoredItems.sort((a, b) => {
            if (b.score !== a.score) {
                return b.score - a.score;
            }
            return a.item.initialIndex - b.item.initialIndex;
        });

        scoredItems.forEach(entry => {
            DOM.testSelection.appendChild(entry.item.element);
        });
    }

    function filterSelectedTests(query) {
        document.querySelectorAll(".realSelectedTests").forEach(option => {
            const text = option.textContent.toLowerCase(); // FIX: Use textContent
            const shortname = (option.getAttribute('shortname') || '').toLowerCase();
            option.style.display = (text.includes(query) || shortname.includes(query)) ? '' : 'none';
        });
    }

    // Simplified modal functions
    function setupModals() {
        setupLabModal();
        setupDoctorModal();
    }

    function setupLabModal() {
        const showBtn = document.getElementById('show-modal-btn');
        const modal = document.getElementById('modal-overlay');
        const closeBtn = document.getElementById('close-modal-btn');

        if (showBtn && modal) {
            showBtn.addEventListener('click', function () {
                modal.style.display = 'flex';
            });
        }
        if (closeBtn && modal) {
            closeBtn.addEventListener('click', function () {
                modal.style.display = 'none';
            });
        }
        if (modal) {
            modal.addEventListener('click', function (e) {
                if (e.target === modal) modal.style.display = 'none';
            });
        }
    }

    function setupDoctorModal() {
        const modal = document.getElementById('modal');
        const openBtn = document.getElementById('openModalBtn');
        const closeBtn = document.querySelector('.close');
        const footerBtn = document.querySelector('.btn-close');

        if (openBtn && modal) {
            openBtn.addEventListener('click', function () {
                modal.classList.add('active');
            });
        }
        if (closeBtn && modal) {
            closeBtn.addEventListener('click', function () {
                modal.classList.remove('active');
            });
        }
        if (footerBtn && modal) {
            footerBtn.addEventListener('click', function () {
                modal.classList.remove('active');
            });
        }
        if (modal) {
            window.addEventListener('click', function (e) {
                if (e.target === modal) modal.classList.remove('active');
            });
        }
    }

    // Simplified form submissions
    function setupFormSubmissions() {
        const addDoctorBtn = document.querySelector('.btn-add');
        const addLabBtn = document.getElementById('add-lab');

        if (addDoctorBtn) {
            addDoctorBtn.addEventListener('click', function () {
                submitDoctor();
            });
        }
        if (addLabBtn) {
            addLabBtn.addEventListener('click', function () {
                submitLab();
            });
        }
    }

    async function submitDoctor() {
        if (typeof userId === 'undefined') {
            alert('User ID not found');
            return;
        }

        const firstname = document.getElementById('firstname')?.value.trim() || '';
        const lastname = document.getElementById('lastname')?.value.trim() || '';
        if (!firstname || !lastname) {
            alert('First name and last name are required.');
            return;
        }

        const data = {
            firstname,
            lastname,
            specialization: document.getElementById('specialization')?.value || '',
            dob: document.getElementById('dob')?.value || '',
            gender: document.getElementById('gender')?.value || '',
            address: document.getElementById('address')?.value || '',
            userId
        };

        try {
            const response = await fetch(`${BASE_URL}/api/v1/user/add-doctor`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(data)
            });
            const result = await response.json();

            if (result.success) {
                alert('Doctor added successfully!');
                const modal = document.getElementById('modal');
                if (modal) modal.classList.remove('active');
            } else {
                alert('Failed to add doctor.');
            }
        } catch (error) {
            console.error('Error:', error);
            alert('An error occurred while adding the doctor.');
        }
    }

    async function submitLab() {
        if (typeof userId === 'undefined') {
            alert('User ID not found');
            return;
        }

        const data = {
            LabName: document.getElementById('lab-name2')?.value || '',
            LabAddress: document.getElementById('lab-address')?.value || '',
            userId
        };

        try {
            const response = await fetch(`${BASE_URL}/api/v1/user/add-Lab`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(data)
            });
            const result = await response.json();

            if (result.success) {
                alert('Lab added successfully!');
                const modalOverlay = document.getElementById('modal-overlay');
                if (modalOverlay) modalOverlay.style.display = 'none';
            } else {
                alert('Failed to add lab.');
            }
        } catch (error) {
            console.error('Error:', error);
            alert('An error occurred while adding the lab.');
        }
    }

    // Simplified dropdowns population
    async function populateDropdowns() {
        if (typeof userId === 'undefined') return;

        try {
            const [subFranRes, doctorRes, labRes] = await Promise.all([
                fetch(`${BASE_URL}/api/v1/user/get-super-franchisee?userId=${userId}`),
                fetch(`${BASE_URL}/api/v1/user/all-doctor?userId=${userId}`),
                fetch(`${BASE_URL}/api/v1/user/all-Lab?userId=${userId}`)
            ]);

            const [subFran, doctors, labs] = await Promise.all([
                subFranRes.json(),
                doctorRes.json(),
                labRes.json()
            ]);
            
            console.log('API Responses:', { subFran, doctors, labs });
            
            // FIX: Handle different response structures
            // Check if subFran.message exists and is array, otherwise use subFran directly
            const subFranData = Array.isArray(subFran?.message) ? subFran.message : 
                               Array.isArray(subFran) ? subFran : [];
            
            const doctorData = Array.isArray(doctors?.message) ? doctors.message :
                              Array.isArray(doctors) ? doctors : [];
            
            const labData = Array.isArray(labs?.message) ? labs.message :
                           Array.isArray(labs) ? labs : [];
            
            populateSubFranchisees(subFranData);
            populateDoctors(doctorData);
            populateLabs(labData);
        } catch (error) {
            console.error("Error populating dropdowns:", error);
        }
    }

    function populateSubFranchisees(data) {
        const select = document.getElementById('franchisee-select');
        if (!select) {
            console.warn('franchisee-select not found in DOM when populateSubFranchisees called');
            return;
        }
        
        // FIX: Check if data is array, handle undefined/null cases
        if (!data) {
            console.warn('No sub-franchisee data received');
            return;
        }
        
        if (!Array.isArray(data)) {
            console.error('Sub-franchisee data is not an array:', data);
            return;
        }
        
        console.log('Populating sub-franchisees:', data);
        data.forEach(item => {
            const option = document.createElement('option');
            option.className = 'subFranchisee-option';
            option.setAttribute('data-id', item._id);
            option.setAttribute('value', item.fullName || item.username || '');
            option.textContent = item.fullName;
            select.appendChild(option);
        });
    }

    function populateDoctors(data) {
        const select = document.getElementById('doctor-selection');
        if (!select || !Array.isArray(data)) return;

        data.forEach(doctor => {
            const option = document.createElement('option');
            option.className = 'doctor-option-selection';
            option.setAttribute('doctor-id', doctor._id);
            option.textContent = `${doctor.firstName} ${doctor.lastName} (${doctor.specialization})`;
            select.appendChild(option);
        });
    }

    function populateLabs(data) {
        const select = document.getElementById('lab-selection');
        if (!select || !Array.isArray(data)) return;

        data.forEach(lab => {
            const option = document.createElement('option');
            option.className = 'Lab-option-selection';
            option.setAttribute('Lab-id', lab._id);
            option.textContent = lab.LabName;
            select.appendChild(option);
        });
    }

    // Setup input handlers
    function setupInputHandlers() {
        setupDoctorInput();
        setupLabInput();
        setupDiscountInput();
        setupFranchiseeHandler();
    }

    function setupDoctorInput() {
        const select = document.getElementById('doctor-selection');
        const input = document.getElementById('doctor-name');

        if (select && input) {
            select.addEventListener('change', function () {
                const option = select.options[select.selectedIndex];
                if (option.value === "NoDoctor" || !option.value) {
                    input.value = "";
                    input.style.backgroundColor = "white";
                    input.style.cursor = "text";
                    input.removeAttribute("readonly");
                } else {
                    input.value = option.text;
                    input.style.backgroundColor = "#3333331c";
                    input.style.cursor = "not-allowed";
                    input.setAttribute("readonly", true);
                }
            });
        }
    }

    function setupLabInput() {
        const select = document.getElementById('lab-selection');
        const input = document.getElementById('lab-name');

        if (select && input) {
            select.addEventListener('change', function () {
                const option = select.options[select.selectedIndex];
                if (option.value === "NoLab" || !option.value) {
                    input.value = "";
                    input.style.backgroundColor = "white";
                    input.style.cursor = "text";
                    input.removeAttribute("readonly");
                } else {
                    input.value = option.text;
                    input.style.backgroundColor = "#3333331c";
                    input.style.cursor = "not-allowed";
                    input.setAttribute("readonly", true);
                }
            });
        }
    }

    function setupDiscountInput() {
        if (!DOM.discountinput) return;

        DOM.discountinput.addEventListener('input', () => {
            const value = parseFloat(DOM.discountinput.value) || 0;
            if (total <= 0) return;

            if (value >= total) {
                DOM.patientamount.textContent = "0.00";
                DOM.discountpercentage.value = "100%";
            } else if (value > 0) {
                DOM.patientamount.textContent = (total - value).toFixed(2);
                DOM.discountpercentage.value = ((value / total) * 100).toFixed(2) + "%";
            } else {
                DOM.patientamount.textContent = total.toFixed(2);
                DOM.discountpercentage.value = "0%";
            }
        });
    }

    function setupFranchiseeHandler() {
        const select = document.getElementById('franchisee-select');
        if (!select) return;
        select.addEventListener('change', async function () {
            const option = select.selectedOptions[0];
            const franchiseeId = option ? (option.getAttribute("data-id") || option.getAttribute("id")) : null;

            if (!franchiseeId || franchiseeId === "-- No Franchisee Selected --" || franchiseeId === "-- Select franchisee --") {
                window.userId = userfallback;
                userId = userfallback;
                fetchWalletAmount(userfallback);
                const dataResult = await fetchAllData();
                renderTests(dataResult.tests, dataResult.panels, dataResult.packages);
                return;
            }

            window.userId = franchiseeId;
            userId = franchiseeId;
            fetchWalletAmount(userId);
            const dataResult = await fetchAllData();
            renderTests(dataResult.tests, dataResult.panels, dataResult.packages);
        });
    }

    // Set current date/time
    function setDateTime() {
        const dateInput = document.getElementById('dob');
        const timeInput = document.getElementById('time');

        if (dateInput) {
            dateInput.value = new Date().toLocaleDateString('en-CA');
            dateInput.setAttribute('readonly', true);
        }

        if (timeInput) {
            const now = new Date();
            timeInput.value = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
            timeInput.setAttribute('readonly', true);
        }
    }

    // Submit booking
    function setupBookingSubmit() {
        const submitBtn = document.getElementById('submit-btn');
        if (!submitBtn) return;

        submitBtn.addEventListener('click', async function () {
            // Validate barcodes
            const rows = document.querySelectorAll(".details-section table tbody tr");
            const barcodes = [];

            for (const row of rows) {
                const input = row.querySelector("input[name='barcodeId']");
                if (input) {
                    const value = input.value.trim();
                    if (barcodes.includes(value)) {
                        const spanElement = document.querySelector('.details-section span');
                        if (spanElement) spanElement.style.setProperty('display', 'block');
                        return;
                    }
                    barcodes.push(value);
                }
            }

            const loader = document.getElementById('loader1');
            if (loader) loader.style.display = "flex";

            try {
                const formData = new FormData();

                // Add form fields
                const fields = {
                    barcodeId: document.getElementById('random-id')?.value || '',
                    date: document.querySelector('input[type="date"]')?.value || '',
                    time: document.querySelector('input[type="time"]')?.value || '',
                    createdbyuser: typeof username !== 'undefined' ? username : '',
                    courierName: document.getElementById('courier-name')?.value || '',
                    courierId: document.getElementById('courier-id')?.value || '',
                    patientName: document.getElementById('patient-name')?.value || '',
                    year: `${document.getElementById('ageValue')?.value || ''} ${document.getElementById('ageUnit')?.value || ''}`,
                    gender: document.getElementById('patient-gender')?.value || '',
                    patientPhone: document.getElementById('patient-phone')?.value || '',
                    doctorName: document.getElementById('doctor-name')?.value || '',
                    labName: document.getElementById('lab-name')?.value || '',
                    clinicalHistory: document.getElementById('clinical-history')?.value || '',
                    total: document.getElementById('total')?.textContent || '',
                    userId: typeof userId !== 'undefined' ? userId : '',
                    discountamount: DOM.discountinput?.value || '',
                    discountunit: DOM.discountpercentage?.value.replace('%', '') || ''
                };

                Object.entries(fields).forEach(([key, value]) => formData.append(key, value));

                // Add sub-franchisee
                const subFranSelect = document.getElementById('franchisee-select');
                if (subFranSelect) {
                    const option = subFranSelect.options[subFranSelect.selectedIndex];
                    const selectedSubFranId = option ? (option.getAttribute('data-id') || option.getAttribute('id')) : '';
                    formData.append('subFranchisee', option?.value || '');
                    formData.append('subFranchiseeId', selectedSubFranId && selectedSubFranId !== "-- No Franchisee Selected --" && selectedSubFranId !== "-- Select franchisee --" ? selectedSubFranId : '');
                }

                // Add doctor
                const doctorSelect = document.getElementById('doctor-selection');
                if (doctorSelect) {
                    const option = doctorSelect.options[doctorSelect.selectedIndex];
                    const doctorId = option?.getAttribute('doctor-id');
                    if (doctorId && doctorId !== '' && option.value !== 'NoDoctor') {
                        formData.append('savedDoctor', option.value);
                        formData.append('savedDoctorId', doctorId);
                    }
                }

                // Add lab
                const labSelect = document.getElementById('lab-selection');
                if (labSelect) {
                    const option = labSelect.options[labSelect.selectedIndex];
                    const labId = option?.getAttribute('Lab-id');
                    if (labId && labId !== '' && option.value !== 'NoLab') {
                        formData.append('savedLab', option.value);
                        formData.append('savedLabId', labId);
                    }
                }

                // Add test IDs
                const testIds = [];
                const selectedTestSpans = DOM.selectedTests?.querySelectorAll('span');
                if (selectedTestSpans) {
                    selectedTestSpans.forEach(span => {
                        const id = span.getAttribute('data-id');
                        if (id) testIds.push(id);
                    });
                }
                formData.append('testIds', JSON.stringify(testIds));

                // Add file
                const fileInput = document.querySelector('.file-input input[type="file"]');
                if (fileInput?.files[0]) {
                    formData.append('file', fileInput.files[0]);
                }

                // Add table data
                const tableData = [];
                const tableRows = DOM.tableBody?.querySelectorAll('tr');
                if (tableRows) {
                    tableRows.forEach((row) => {
                        const barcodeInput = row.cells[2]?.querySelector('input[name="barcodeId"]');
                        const confirmInput = row.cells[2]?.querySelector('input[name="confirmBarcodeId"]');

                        if (barcodeInput && confirmInput) {
                            const barcode = barcodeInput.value.trim();
                            const confirm = confirmInput.value.trim();

                            if (barcode !== confirm) {
                                alert(`${barcode} and ${confirm} do not match`);
                                throw new Error('Barcode mismatch');
                            }

                            tableData.push({
                                typeOfSample: row.cells[1]?.textContent.trim() || '',
                                confirmBarcodeId: confirm,
                                testName: row.cells[3]?.textContent.trim() || '',
                                ids: JSON.parse(row.getAttribute("data-test-data") || "[]")
                            });
                        }
                    });
                }
                formData.append('tableData', JSON.stringify(tableData));

                const response = await fetch(`${BASE_URL}/api/v1/user/new-booking`, {
                    method: 'POST',
                    body: formData
                });

                if (response.ok) {
                    const successMsg = document.getElementById('successMessage');
                    if (successMsg) {
                        successMsg.style.height = '4rem';
                        setTimeout(() => location.reload(), 3000);
                    }
                } else {
                    const data = await response.json();
                    alert(data.message || 'Booking failed');
                }
            } catch (error) {
                console.error("Booking error:", error);
                alert("An error occurred: " + error.message);
            } finally {
                if (loader) loader.style.display = "none";
            }
        });
    }

    // Load last booking
    async function loadLastBooking() {
        try {
            const response = await fetch(`${BASE_URL}/api/v1/user/last-booking`, { method: "POST" });
            const data = await response.json();

            if (data?.status !== "empty") {
                const lastBookingId = document.getElementById('last-booking-id');
                if (lastBookingId) lastBookingId.textContent = data.bookingId || "_______";

                if (data.date) {
                    const date = new Date(data.date);
                    const lastBookingDate = document.getElementById('last-booking-date');
                    if (lastBookingDate) {
                        lastBookingDate.textContent = date.toLocaleDateString('en-US', { day: 'numeric', month: 'long', year: 'numeric' });
                    }
                }

                const lastBookingTime = document.getElementById('last-booking-time');
                if (lastBookingTime) lastBookingTime.textContent = data.time || "______";

                const lastBookingTotal = document.getElementById('last-booking-total');
                if (lastBookingTotal) lastBookingTotal.textContent = data.total || "______";

                const lastBookingPatient = document.getElementById('last-booking-patient');
                if (lastBookingPatient) lastBookingPatient.textContent = data.patientName || "______";
            }
        } catch (error) {
            console.warn("Last booking error:", error);
        }
    }

    // --- Bulk Booking Functionality ---
    let bulkBookingsData = []; // Stores parsed and validated data from file

    // Download template
    document.getElementById('download-bulk-template-btn')?.addEventListener('click', async () => {
        await ensureSheetJSLoaded();
        if (typeof XLSX === 'undefined') {
            alert("Excel library is loading, please try again in a moment.");
            return;
        }
        const headers = [
            "Patient Name", "Age Value", "Age Unit", "Gender", "Patient Phone",
            "Doctor Name", "Lab Name", "Clinical History", "Test Names",
            "Test Results", "Booking Date", "Booking Time",
            "Discount Amount", "Discount Percentage", "Courier Name", "Courier ID"
        ];
        const data = [headers];
        const ws = XLSX.utils.aoa_to_sheet(data);
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, "Bulk Bookings");
        XLSX.writeFile(wb, "bulk_booking_template.xlsx");
    });

    // Read and parse file
    DOM.readBulkFileBtn?.addEventListener('click', () => {
        const file = DOM.bulkFileInput?.files[0];
        if (!file) {
            alert("Please select a file.");
            return;
        }

        DOM.bulkProgress.style.display = 'block';
        DOM.bulkProgress.querySelector('span').textContent = 'Reading file...';
        DOM.confirmBulkBookingsBtn.style.display = 'none';
        DOM.bulkPreviewContainer.style.display = 'none';
        document.getElementById('bulk-booking-summary').style.display = 'none';

        const reader = new FileReader();
        reader.onload = async (e) => {
            try {
                await ensureSheetJSLoaded();
                if (typeof XLSX === 'undefined') {
                    alert("Excel library is loading, please try again in a moment.");
                    DOM.bulkProgress.style.display = 'none';
                    return;
                }
                const data = new Uint8Array(e.target.result);
                // raw: true => CSV text is kept as typed. Without it SheetJS guesses dates
                // in US order, so "11/12/2026" (11 Dec) became 12 Nov. Real Excel date
                // cells still arrive as serial numbers and are decoded in parseBulkDateCell.
                const workbook = XLSX.read(data, { type: 'array', raw: true });
                const sheetName = workbook.SheetNames[0];
                const worksheet = workbook.Sheets[sheetName];
                const json = XLSX.utils.sheet_to_json(worksheet, { header: 1 });

                if (json.length < 2) {
                    alert("No data found in file.");
                    DOM.bulkProgress.style.display = 'none';
                    return;
                }

                const headers = json[0];
                const rows = json.slice(1);
                const date1904 = Boolean(workbook?.Workbook?.WBProps?.date1904);

                await processBulkBookingData(headers, rows, { date1904 });
            } catch (error) {
                console.error("Error reading file:", error);
                alert("Error reading file. Please ensure it is a valid Excel/CSV file.");
                DOM.bulkProgress.style.display = 'none';
            }
        };
        reader.readAsArrayBuffer(file);
    });

    /* ---------- Bulk booking date / time (always India time) ----------
       Reports show Indian time, so a missing date/time defaults to the current
       time in Asia/Kolkata, not the browser's zone, and a booking can never be
       dated in the future. Values sent to the server: date "YYYY-MM-DD", time "HH:mm". */
    const BULK_TIME_ZONE = 'Asia/Kolkata';
    const MONTH_INDEX = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
    const pad2 = (n) => String(n).padStart(2, '0');

    function getIstNowParts() {
        const parts = new Intl.DateTimeFormat('en-GB', {
            timeZone: BULK_TIME_ZONE,
            year: 'numeric', month: '2-digit', day: '2-digit',
            hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
        }).formatToParts(new Date());
        const get = (type) => Number(parts.find(p => p.type === type)?.value || 0);
        return { year: get('year'), month: get('month'), day: get('day'), hours: get('hour') % 24, minutes: get('minute') };
    }

    function isRealDate(year, month, day) {
        if (year < 1900 || year > 2100) return false;
        const d = new Date(Date.UTC(year, month - 1, day));
        return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
    }

    function isBlankCell(value) {
        return value === null || value === undefined || String(value).trim() === '';
    }

    // => { empty: true } | { invalid: true } | { value: { hours, minutes } }
    function parseBulkTimeCell(raw) {
        if (isBlankCell(raw)) return { empty: true };

        let num = typeof raw === 'number' ? raw : NaN;
        if (typeof raw === 'string' && /^0?\.\d+$/.test(raw.trim())) num = Number(raw.trim()); // "0.854", not "20.30"
        if (!isNaN(num)) {
            // Excel stores a time as a fraction of a day (0.854 = 20:30).
            if (num < 0 || (Number.isInteger(num) && num !== 0)) return { invalid: true };
            const totalMinutes = Math.min(Math.round((num % 1) * 1440), 1439);
            return { value: { hours: Math.floor(totalMinutes / 60), minutes: totalMinutes % 60 } };
        }

        const m = String(raw).trim().match(/^(\d{1,2})[:.](\d{2})(?::\d{2})?\s*([AaPp])?\.?\s*[Mm]?\.?$/);
        if (!m) return { invalid: true };
        let hours = Number(m[1]);
        const minutes = Number(m[2]);
        const meridiem = (m[3] || '').toUpperCase();
        if (meridiem) {
            if (hours < 1 || hours > 12) return { invalid: true };
            if (meridiem === 'P' && hours < 12) hours += 12;
            if (meridiem === 'A' && hours === 12) hours = 0;
        }
        if (hours > 23 || minutes > 59) return { invalid: true };
        return { value: { hours, minutes } };
    }

    // => { empty: true } | { invalid: true } | { value: { year, month, day, time? } }
    function parseBulkDateCell(raw, date1904) {
        if (isBlankCell(raw)) return { empty: true };

        if (raw instanceof Date) {
            if (isNaN(raw.getTime())) return { invalid: true };
            return { value: { year: raw.getFullYear(), month: raw.getMonth() + 1, day: raw.getDate() } };
        }

        const text = String(raw).trim();
        // Excel date cell (serial day number, fraction = time of day). Also accepts a
        // serial that was stored as text. It used to be stringified first and then
        // read by new Date("46367") as the year 46367.
        if (typeof raw === 'number' || /^\d{5}(\.\d+)?$/.test(text)) {
            const serial = Number(text);
            const code = (serial >= 1 && window.XLSX?.SSF?.parse_date_code)
                ? XLSX.SSF.parse_date_code(serial, { date1904 })
                : null;
            if (!code || !isRealDate(code.y, code.m, code.d)) return { invalid: true };
            const time = (serial % 1 > 0) ? { hours: code.H, minutes: code.M } : null;
            return { value: { year: code.y, month: code.m, day: code.d, time } };
        }

        let year, month, day, rest;
        let m = text.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s]+(.+))?$/);           // YYYY-MM-DD
        if (m) { year = +m[1]; month = +m[2]; day = +m[3]; rest = m[4]; }
        if (!m) {
            m = text.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})(?:[T\s]+(.+))?$/);         // DD-MM-YYYY (Indian order)
            if (m) { day = +m[1]; month = +m[2]; year = m[3].length === 2 ? 2000 + Number(m[3]) : +m[3]; rest = m[4]; }
        }
        if (!m) {
            m = text.match(/^(\d{1,2})[-/.\s]([A-Za-z]{3,9})[-/.\s,]+(\d{4})(?:[T\s]+(.+))?$/);     // 11-Dec-2026
            if (m) { day = +m[1]; month = MONTH_INDEX[m[2].slice(0, 3).toLowerCase()]; year = +m[3]; rest = m[4]; }
        }
        if (!m || !month || !isRealDate(year, month, day)) return { invalid: true };

        let time = null;
        if (rest) {
            const parsedTime = parseBulkTimeCell(rest);
            if (parsedTime.invalid) return { invalid: true };
            time = parsedTime.value;
        }
        return { value: { year, month, day, time } };
    }

    async function processBulkBookingData(headers, rows, { date1904 = false } = {}) {
        DOM.bulkProgress.querySelector('span').textContent = 'Validating data...';
        bulkBookingsData = [];
        let hasErrors = false;
        let detailedErrors = []; // ✅ To store first 5-10 specific errors

        // Fetch all tests/panels/packages for validation
        const allTestsData = await fetchAllData();
        const testNameMap = new Map(); // Name lookup for the tests/panels/packages shown in the modal

        // Optimized: Build map in a single pass instead of nested loops
        [...allTestsData.tests, ...allTestsData.panels, ...allTestsData.packages].forEach(item => {
            const name = getCatalogItemName(item).trim();
            const id = getCatalogItemId(item);
            const collection = getCatalogItemCollection(item);
            const price = getCatalogItemPrice(item);
            const sampleTypes = getCatalogItemSampleTypes(item);
            const shortName = (item?.Short_name || item?.Short || "").trim();

            if (name && id && collection) {
                testNameMap.set(name.toLowerCase(), { id, collection, price, sampleTypes });
                if (shortName && shortName !== name) testNameMap.set(shortName.toLowerCase(), { id, collection, price, sampleTypes }); // Only map if shortName is distinct and not empty
            }
        });
        // ✅ Normalize Headers (Case-insensitive)
        const headerIndices = {};
        headers.forEach((h, i) => {
            if (h) headerIndices[String(h).trim().toLowerCase()] = i;
        });

        const requiredFields = [
            { key: "patient name", label: "Patient Name" },
            { key: "age value", label: "Age Value" },
            { key: "age unit", label: "Age Unit" },
            { key: "gender", label: "Gender" },
            { key: "test names", label: "Test Names" }
        ];

        const missingHeaders = requiredFields.filter(f => headerIndices[f.key] === undefined).map(f => f.label);
        
        if (missingHeaders.length > 0) {
            alert(`Required headers missing in file: ${missingHeaders.join(', ')}. Please check the template.`);
            DOM.bulkProgress.style.display = 'none';
            return;
        }

        const previewHeaders = [...headers, "Status/Errors"];
        const headerRow = DOM.bulkPreviewTable.querySelector('thead tr');
        headerRow.innerHTML = previewHeaders.map(h => `<th>${h}</th>`).join('');
        const tbody = DOM.bulkPreviewTable.querySelector('tbody'); // Use a local variable for tbody
        tbody.innerHTML = '';

        const subFranSelect = document.getElementById('franchisee-select');
        const subFranOption = subFranSelect?.options[subFranSelect.selectedIndex];
        const selectedSubFranchisee = subFranOption?.value || '';
        const selectedSubFranchiseeId = subFranOption?.getAttribute('id') || subFranOption?.getAttribute('data-id') || '';

        const doctorSelect = document.getElementById('doctor-selection');
        const doctorOption = doctorSelect?.options[doctorSelect.selectedIndex];
        const selectedDoctorId = doctorOption?.getAttribute('doctor-id') || '';
        const selectedDoctorName = (doctorOption && doctorOption.value !== 'NoDoctor') ? doctorOption.value : '';

        const labSelect = document.getElementById('lab-selection');
        const labOption = labSelect?.options[labSelect.selectedIndex];
        const selectedLabId = labOption?.getAttribute('Lab-id') || '';
        const selectedLabName = (labOption && labOption.value !== 'NoLab') ? labOption.value : '';

        rows.forEach((rowData, rowIndex) => {
            // ✅ खाली रो को छोड़ें (Skip Trailing Empty Rows): 
            if (!rowData || rowData.length === 0 || rowData.every(cell => cell === null || cell === undefined || String(cell).trim() === "")) {
                return;
            }

            const booking = {};
            let rowErrors = [];
            const displayRow = {};

            // ✅ Extract data using normalized indices
            requiredFields.forEach(f => {
                const val = rowData[headerIndices[f.key]];
                booking[f.key.replace(/\s/g, '')] = (val === null || val === undefined) ? "" : String(val).trim();
            });

            // Optional fields
            ["patient phone", "test results", "doctor name", "lab name", "clinical history", "discount amount", "discount percentage", "courier name", "courier id", "booking date", "date", "booking time", "time"].forEach(f => {
                const idx = headerIndices[f];
                const val = (idx !== undefined) ? rowData[idx] : "";
                booking[f.replace(/\s/g, '')] = (val === null || val === undefined) ? "" : String(val).trim();
            });

            // Booking date/time: read the raw cell (an Excel date is a number, which the
            // String() conversion above would mangle) and resolve everything in IST.
            const rawCell = (...keys) => {
                for (const key of keys) {
                    const idx = headerIndices[key];
                    if (idx !== undefined && !isBlankCell(rowData[idx])) return rowData[idx];
                }
                return '';
            };
            const rawBookingDate = rawCell('booking date', 'date');
            const rawBookingTime = rawCell('booking time', 'time');
            const dateResult = parseBulkDateCell(rawBookingDate, date1904);
            const timeResult = parseBulkTimeCell(rawBookingTime);
            const nowIst = getIstNowParts();

            if (dateResult.invalid) rowErrors.push(`Invalid Booking Date '${rawBookingDate}' (use DD-MM-YYYY)`);
            if (timeResult.invalid) rowErrors.push(`Invalid Booking Time '${rawBookingTime}' (use HH:MM, 24 hour)`);

            // Missing date => today; missing time => time inside the date cell, else now (IST).
            const dateParts = dateResult.value || { year: nowIst.year, month: nowIst.month, day: nowIst.day };
            const timeParts = timeResult.value || dateResult.value?.time || { hours: nowIst.hours, minutes: nowIst.minutes };
            const parsedBookingDate = `${dateParts.year}-${pad2(dateParts.month)}-${pad2(dateParts.day)}`;
            const parsedBookingTime = `${pad2(timeParts.hours)}:${pad2(timeParts.minutes)}`;
            const bookingDateLabel = `${pad2(dateParts.day)}-${pad2(dateParts.month)}-${dateParts.year}`;

            if (!dateResult.invalid && !timeResult.invalid) {
                const bookingStamp = Date.UTC(dateParts.year, dateParts.month - 1, dateParts.day, timeParts.hours, timeParts.minutes);
                const nowStamp = Date.UTC(nowIst.year, nowIst.month - 1, nowIst.day, nowIst.hours, nowIst.minutes);
                if (bookingStamp > nowStamp) {
                    rowErrors.push(`Booking date/time ${bookingDateLabel} ${parsedBookingTime} is in the future`);
                }
            }

            headers.forEach((h, i) => {
                const key = String(h || '').trim().toLowerCase();
                // Preview shows the date/time that will actually be booked.
                if ((key === 'booking date' || key === 'date') && dateResult.value) displayRow[h] = bookingDateLabel;
                else if ((key === 'booking time' || key === 'time') && (timeResult.value || dateResult.value?.time)) displayRow[h] = parsedBookingTime;
                else displayRow[h] = rowData[i];
            });

            // Client-side validation
            if (!booking.patientname) rowErrors.push("Patient Name is missing");
            else booking.patientname = booking.patientname.toUpperCase();

            const parsedAge = parseFloat(booking.agevalue);
            if (isNaN(parsedAge)) rowErrors.push("Age Value must be a number");

            const normalizedAgeUnit = ["years", "months", "days"].find(u => u === String(booking.ageunit || "").toLowerCase());
            if (!normalizedAgeUnit) rowErrors.push("Invalid Age Unit (use Years/Months/Days)");
            
            const normalizedGender = ["male", "female", "any"].find(g => g === String(booking.gender || "").toLowerCase());
            if (!normalizedGender) rowErrors.push("Invalid Gender");
            
            const testNamesRaw = String(booking.testnames || "").split(',').map(t => t.trim()).filter(Boolean);
            if (testNamesRaw.length === 0) rowErrors.push("At least one Test Name required");

            const resolvedTestEntries = [];
            const resolvedTableData = [];
            const uniqueSampleTypes = new Set();
            let totalBookingPrice = 0; // Keep the booking total aligned with the resolved tests
            // ✅ Ensure testResultsRaw is always an array, even if empty, to maintain sequence
            const testResultsRaw = String(booking.testresults || "").split(',').map(t => t.trim());
            const testResultsFiltered = testResultsRaw.filter(Boolean); // Filter out empty strings
            for (const testName of testNamesRaw) {
                const mappedTest = testNameMap.get(testName.toLowerCase());
                if (mappedTest) {
                    resolvedTestEntries.push({
                        id: mappedTest.id,
                        collectionName: mappedTest.collection,
                        name: testName,
                        sampleTypes: mappedTest.sampleTypes,
                    });
                    // ✅ Sum up prices only for successfully mapped tests
                    totalBookingPrice += mappedTest.price; // Sum up prices
                    mappedTest.sampleTypes.forEach(s => uniqueSampleTypes.add(s));
                } else {
                    rowErrors.push(`Test '${testName}' not found in DB`);
                }
            }

            // One row per sample type, same as the manual booking flow.
            let order = 1;
            Array.from(uniqueSampleTypes).forEach(sample => {
                const sampleTestEntries = resolvedTestEntries.filter(entry =>
                    Array.isArray(entry.sampleTypes) && entry.sampleTypes.includes(sample)
                );
                const generatedBarcode = generateRandomId();
                resolvedTableData.push({
                    order: order++,
                    typeOfSample: sample,
                    barcodeId: generatedBarcode,
                    confirmBarcodeId: generatedBarcode,
                    testName: sampleTestEntries.map(e => e.name).join(', '),
                    ids: sampleTestEntries.map(item => ({ id: item.id, collectionName: item.collectionName }))
                });
            });

            if (rowErrors.length > 0) {
                hasErrors = true;
                if (detailedErrors.length < 5) detailedErrors.push(`Row ${rowIndex + 2}: ${rowErrors.join(', ')}`);
            }

            bulkBookingsData.push({
                originalData: booking,
                processedData: {
                    barcodeId: generateRandomId(), 
                    patientName: booking.patientname,
                    year: `${booking.agevalue} ${booking.ageunit}`,
                    gender: booking.gender,
                    patientPhone: booking.patientphone,
                    doctorName: booking.doctorname || selectedDoctorName,
                    savedDoctor: selectedDoctorName,
                    savedDoctorId: selectedDoctorId,
                    labName: booking.labname || selectedLabName,
                    savedLab: selectedLabName,
                    savedLabId: selectedLabId,
                    subFranchisee: selectedSubFranchisee,
                    subFranchiseeId: selectedSubFranchiseeId,
                    clinicalHistory: booking.clinicalhistory,
                    discountamount: Number(booking.discountamount || 0),
                    discountunit: String(booking.discountpercentage || '').replace('%', ''),
                    courierName: booking.couriername,
                    courierId: booking.courierid,
                    testNames: testNamesRaw,
                    testResults: testResultsFiltered, // Use filtered results
                    testIds: resolvedTestEntries.map(item => item.id),
                    tableData: resolvedTableData,
                    createdbyuser: typeof username !== 'undefined' ? username : '',
                    userId: userId || userfallback,
                    date: parsedBookingDate,
                    time: parsedBookingTime,
                    total: totalBookingPrice
                },
                errors: rowErrors
            });

            // Render row in preview table
            const tr = document.createElement('tr');
            tr.innerHTML = previewHeaders.map(h => {
                if (h === "Patient Name") return `<td class="${rowErrors.length > 0 ? 'error-cell' : ''}">${displayRow[h] ? displayRow[h].toUpperCase() : ''}</td>`;
                if (h === "Status/Errors") return `<td class="${rowErrors.length > 0 ? 'error-cell' : ''}">${rowErrors.join(', ') || 'OK'}</td>`;
                return `<td class="${rowErrors.length > 0 ? 'error-cell' : ''}">${displayRow[h] || ''}</td>`;
            }).join('');
            tbody.appendChild(tr);
        });
        
        // ✅ Fix: Explicitly handle case where no valid data is found after filtering
        if (bulkBookingsData.length === 0 && !hasErrors) {
            document.getElementById('bulk-booking-summary').innerHTML = `<strong>No valid booking data found in the file.</strong> Please ensure your file contains patient and test details.`;
            document.getElementById('bulk-booking-summary').style.color = 'orange'; // Use a warning color
            document.getElementById('bulk-booking-summary').style.display = 'block';
            DOM.confirmBulkBookingsBtn.style.display = 'none'; // Hide button if no data
            DOM.bulkProgress.style.display = 'none';
            return; // Exit early
        }

        const totalBulkAmount = bulkBookingsData.reduce((sum, item) => sum + (Number(item.processedData?.total) || 0), 0);
        const bulkWalletTotalTag = document.getElementById('bulk-wallet-total-tag');
        const bulkWalletTotalVal = document.getElementById('bulk-wallet-total-val');
        if (bulkWalletTotalTag && bulkWalletTotalVal) {
            bulkWalletTotalTag.style.display = bulkBookingsData.length > 0 ? 'inline-block' : 'none';
            bulkWalletTotalVal.textContent = `Rs. ${totalBulkAmount.toFixed(2)}`;
        }

        DOM.bulkPreviewContainer.style.display = 'block';
        DOM.bulkProgress.style.display = 'none';
        DOM.confirmBulkBookingsBtn.style.display = bulkBookingsData.length > 0 ? 'block' : 'none';
        DOM.confirmBulkBookingsBtn.disabled = hasErrors || bulkBookingsData.length === 0;
        if (hasErrors) {
            document.getElementById('bulk-booking-summary').innerHTML = `<strong>Errors found in ${detailedErrors.length} or more rows:</strong><br>${detailedErrors.join('<br>')}`;
            document.getElementById('bulk-booking-summary').style.color = 'red';
            document.getElementById('bulk-booking-summary').style.display = 'block';
        } else {
            let summaryHtml = `<strong>${bulkBookingsData.length} bookings ready.</strong> Total Debit Amount: <strong>Rs. ${totalBulkAmount.toFixed(2)}</strong>`;
            const maxAllowed = typeof window.availableBalance === 'number'
                ? window.availableBalance
                : (window.currentWalletBalance || 0);

            if (user?.role !== 'admin' && user?.role !== 'staff') {
                if (totalBulkAmount > maxAllowed) {
                    summaryHtml += `<br><span style="color: #d90429; font-size: 13px;">⚠️ Warning: Total booking amount (₹${totalBulkAmount.toFixed(2)}) exceeds available purchasing power (₹${maxAllowed.toFixed(2)}). Please recharge wallet or increase overdraft limit.</span>`;
                } else if (window.currentWalletBalance < 0 || (window.currentWalletBalance - totalBulkAmount < 0)) {
                    summaryHtml += `<br><span style="color: #b7791f; font-size: 13px;">ℹ️ Notice: This bulk booking will utilize overdraft credit. Available credit remaining after booking: ₹${(maxAllowed - totalBulkAmount).toFixed(2)}.</span>`;
                }
            }
            document.getElementById('bulk-booking-summary').innerHTML = summaryHtml;
            document.getElementById('bulk-booking-summary').style.color = 'green';
            document.getElementById('bulk-booking-summary').style.display = 'block';
        }
    }

    // Confirm bulk bookings
    DOM.confirmBulkBookingsBtn?.addEventListener('click', async () => {
        if (bulkBookingsData.length === 0 || DOM.confirmBulkBookingsBtn.disabled) {
            alert("No valid booking data or errors exist.");
            return;
        }

        DOM.bulkProgress.style.display = 'block';
        DOM.bulkProgress.querySelector('span').textContent = 'Creating bookings and processing transactions...';
        DOM.confirmBulkBookingsBtn.disabled = true;

        try {
            const bookingsToSend = bulkBookingsData.map(item => item.processedData);
            const response = await fetch(`${BASE_URL}/api/v1/user/bulk-booking-auto-finalize`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(bookingsToSend)
            });

            const apiResponse = await response.json();
            const resultData = (apiResponse && typeof apiResponse === 'object' && apiResponse.data && typeof apiResponse.data === 'object')
                ? apiResponse.data
                : (apiResponse && typeof apiResponse === 'object' ? apiResponse : {});
            const successfulBookings = Array.isArray(resultData.successfulBookings) ? resultData.successfulBookings : [];
            const failedBookings = Array.isArray(resultData.failedBookings) ? resultData.failedBookings : [];

            if (response.ok) {
                // Update live wallet balance
                await fetchWalletAmount(userId || userfallback);

                const failureNotes = failedBookings
                    .slice(0, 5)
                    .map((item, index) => `${index + 1}. ${item.patient || 'Unknown'} - ${item.error || 'Unknown error'}`)
                    .join('\n');

                alert(
                    `Bulk booking process completed!\n\nSuccessful: ${successfulBookings.length}\nFailed: ${failedBookings.length}` +
                    (failureNotes ? `\n\nFailures:\n${failureNotes}` : "")
                );
                location.reload(); // Reload page after successful bulk booking
            } else {
                alert(`Error in bulk booking: ${apiResponse?.message || 'Unknown error'}`);
                console.error("Bulk booking error:", apiResponse);
            }
        } catch (error) {
            console.error("Error in bulk booking API call:", error);
            alert("A network error occurred while performing bulk booking.");
        } finally {
            DOM.bulkProgress.style.display = 'none';
            DOM.confirmBulkBookingsBtn.disabled = false;
        }
    });

    function hideContentForSingleLayer() {
        if (user?.tenantId?.modelType === "1layer") {
            document.querySelectorAll('.forhide').forEach(elem => {
                elem.style.display = "none";
            });
        }
    }

    // Main initialization - optimized order
    async function init() {
        try {
            if (DOM.loader) DOM.loader.style.display = "flex";

            // Set random ID immediately (no API call needed initially)
            const randomIdInput = document.getElementById('random-id');
            if (randomIdInput) {
                randomIdInput.value = generateRandomId();
            }

            // Set date/time immediately (no async needed)
            setDateTime();
            hideContentForSingleLayer();

            // Setup UI elements that don't need data immediately
            setupModals();
            setupSearch();
            setupInputHandlers();
            setupFormSubmissions();
            setupBookingSubmit();

            // Start all data fetches concurrently for fast loading
            const dropdownsPromise = populateDropdowns();
            const allDataPromise = fetchAllData();
            const lastBookingPromise = loadLastBooking();

            // Await dropdowns and test catalog in parallel
            const [dropdownResult, dataResult] = await Promise.allSettled([
                dropdownsPromise,
                allDataPromise
            ]);

            // After dropdowns are populated, get the initially selected franchisee and fetch wallet amount
            const franchiseeSelect = document.getElementById('franchisee-select');
            if (franchiseeSelect) {
                const initialSelectedOption = franchiseeSelect.selectedOptions[0];
                const initialFranchiseeId = initialSelectedOption ? (initialSelectedOption.getAttribute("data-id") || initialSelectedOption.getAttribute("id")) : null;
                if (initialFranchiseeId && initialFranchiseeId !== "-- No Franchisee Selected --" && initialFranchiseeId !== "-- Select franchisee --") {
                    window.userId = initialFranchiseeId;
                    userId = initialFranchiseeId;
                    fetchWalletAmount(initialFranchiseeId);
                } else if (userfallback) {
                    window.userId = userfallback;
                    userId = userfallback;
                    fetchWalletAmount(userfallback);
                }
            } else if (userfallback) {
                // If no franchisee select, use the logged-in user's ID
                window.userId = userfallback;
                userId = userfallback;
                fetchWalletAmount(userfallback);
            }

            // Render test data
            if (dataResult.status === 'fulfilled') {
                const allData = dataResult.value;
                renderTests(allData.tests, allData.panels, allData.packages);
                setupTestSelection();
            } else {
                console.error("Initial data fetching failed:", dataResult.reason);
                alert("Failed to load initial test data. Please refresh the page.");
            }

            // Ensure last booking resolves in background
            await lastBookingPromise.catch(err => console.warn("Last booking error:", err));

        } catch (error) {
            console.error("Initialization error:", error);
        } finally {
            if (DOM.loader) DOM.loader.style.display = "none";
        }
    }

    await init();
}

// Safe execution
(async function () {
    try {
        await bookingload();
    } catch (error) {
        console.error("Booking load error:", error);
        const loader = document.querySelector('.loader');
        if (loader) loader.style.display = "none";
    }
})();
