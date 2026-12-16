async function bookingload() {
    let totalprice = document.querySelector('#header span');
    let patientamount = document.querySelector('#header2 span');
    let discountinput = document.getElementById('discount-amount');
    const testSelection = document.getElementById('test-selection');
    const discountpercentage = document.getElementById('discount-percentage');
    testSelection.innerHTML = '';
    let total = 0;
    let booking;

    document.getElementById("closeNote").addEventListener("click", () => {
        document.getElementById("noteContainer").style.display = "none";
    });

    async function getBookingAndPopulate() {
        // 1️⃣ Get the `id` param from URL
        const urlParams = new URLSearchParams(window.location.search);
        const id = urlParams.get("id");

        if (!id) {
            alert("Booking ID not found in URL");
            return;
        }

        try {
            // 2️⃣ Call the /getbooking endpoint
            const response = await fetch(`${BASE_URL}/api/v1/user/getbooking`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({ value1: id }),
            });

            const data = await response.json();
            booking = data;

            if (!data || !data._id) {
                alert(data.message || "Booking not found");
                return;
            }

            const statusBadge = document.getElementById("bookingStatusBadge");
            const noteContainer = document.getElementById("noteContainer");
            const noteText = document.getElementById("noteText");
            const editBarcodeContainer = document.querySelector('.editbarcodebutton');
            const openEditPopupBtn = document.getElementById("openEditPopup");
            const cancelBookingBtn = document.getElementById("cancelbooking");
            const containerNewBooking = document.querySelector('.container-new-booking');

            const currentStatus = String(data.status || "").trim().toLowerCase();
            const isCancelled = currentStatus === "cancelled";
            const isReportReady = Boolean(data.isreportready);

            if (statusBadge) {
                statusBadge.textContent = isCancelled ? "Cancelled" : (isReportReady ? "Report Ready" : (data.status || "Booked"));
                if (isCancelled) {
                    statusBadge.className = "px-3 py-1.5 rounded-full text-xs font-bold tracking-wide uppercase bg-red-100 text-red-800 border border-red-300";
                } else if (isReportReady) {
                    statusBadge.className = "px-3 py-1.5 rounded-full text-xs font-bold tracking-wide uppercase bg-emerald-100 text-emerald-800 border border-emerald-300";
                } else if (currentStatus === "pending") {
                    statusBadge.className = "px-3 py-1.5 rounded-full text-xs font-bold tracking-wide uppercase bg-amber-100 text-amber-800 border border-amber-300";
                } else if (currentStatus === "process" || currentStatus === "in process") {
                    statusBadge.className = "px-3 py-1.5 rounded-full text-xs font-bold tracking-wide uppercase bg-fuchsia-100 text-fuchsia-800 border border-fuchsia-300";
                } else {
                    statusBadge.className = "px-3 py-1.5 rounded-full text-xs font-bold tracking-wide uppercase bg-blue-100 text-blue-800 border border-blue-300";
                }
            }

            if (isCancelled) {
                if (noteContainer) {
                    noteContainer.style.display = "flex";
                    if (noteText) noteText.textContent = `This booking is CANCELLED. Reason: ${data.cancellationReason || "No reason specified"}. All transactions and commissions have been reversed.`;
                }
                if (openEditPopupBtn) openEditPopupBtn.style.display = "none";
                if (cancelBookingBtn) {
                    cancelBookingBtn.disabled = true;
                    cancelBookingBtn.innerHTML = '<i class="fa-solid fa-ban"></i><span>Cancelled</span>';
                    cancelBookingBtn.className = "px-4 py-2 rounded-md bg-gray-400 text-white cursor-not-allowed font-medium text-sm";
                }
                if (containerNewBooking) containerNewBooking.style.display = "none";
            } else if (isReportReady) {
                if (noteContainer) {
                    noteContainer.style.display = "flex";
                    if (noteText) noteText.textContent = "Report has already been generated for this booking. Barcode editing and cancellation are locked.";
                }
                if (openEditPopupBtn) openEditPopupBtn.style.display = "none";
                if (cancelBookingBtn) cancelBookingBtn.style.display = "none";
                if (containerNewBooking) containerNewBooking.style.display = "none";
            } else {
                if (noteContainer) noteContainer.style.display = "none";
                if (editBarcodeContainer) editBarcodeContainer.style.display = "flex";
                if (openEditPopupBtn) openEditPopupBtn.style.display = "inline-flex";
                if (cancelBookingBtn) cancelBookingBtn.style.display = "inline-flex";
                if (containerNewBooking) containerNewBooking.style.display = "block";
            }

            renderPageTable(data);
            barcodeupdate(data);

            // Populate random ID
            document.getElementById('random-id').value = data.bookingId || '';

            // Populate date and time
            if (data.date) {
                document.getElementById('dob').value = new Date(data.date).toISOString().split('T')[0];
            }
            if (data.time) {
                document.getElementById('time').value = data.time;
            }

            // Populate courier details
            document.getElementById('courier-name').value = data.courierName || '';
            document.getElementById('courier-id').value = data.courierId || '';

            // Populate patient details
            document.getElementById('patient-name').value = data.patientName || '';
            const [ageValue, ageUnit] = data.year.split(' ');
            document.getElementById('ageValue').value = parseInt(ageValue, 10) || '';
            document.getElementById('ageUnit').value = ageUnit.toLowerCase() || 'years';
            document.getElementById('patient-gender').value = data.gender || 'Any';
            document.getElementById('patient-phone').value = data.patientPhone || '';

            // Populate doctor details
            // document.getElementById('doctor-selection').innerHTML = `
            //     <option selected>${data.savedDoctor || '-- No Doctors Selected --'}</option>
            // `;
            document.getElementById('doctor-name').value = data.doctorName || '';

            // Populate lab details
            // document.getElementById('lab-selection').innerHTML = `
            //     <option selected>${data.savedLab || '-- No Lab Selected --'}</option>
            // `;
            document.getElementById('lab-name').value = data.labName || '';

            // Populate franchisee
            document.getElementById('franchisee-select').innerHTML = `
        <option selected>${data.franchisee || '-- No Franchisee Selected --'}</option>
        `;

            // Populate clinical history
            document.getElementById('clinical-history').value = data.clinicalHistory || '';

            // Handle file input (if needed)
            if (data.file) {
                console.log("File upload functionality is pending integration.");
            }

            const allTests = document.querySelectorAll("#test-selection span");

            for (const span of allTests) {
                const testString = span.textContent.trim();

                // Check if any testName includes this text
                let shouldHide = false;

                for (const obj of data.tableData) {
                    if (obj.testName && obj.testName.includes(testString)) {
                        shouldHide = true;
                        break;
                    }
                }

                if (shouldHide) {
                    span.style.display = "none";
                }
            }


        } catch (error) {
            console.error("Error fetching booking:", error);
            alert("Something went wrong while fetching booking.");
        }
    }

    if (user.role === "admin" && user.tenantId.modelType === "1layer") {
        singlelayerfunction();
    }

    function singlelayerfunction() {
        const discountsection = document.querySelectorAll('.discountsection');
        discountsection.forEach((element) => {
            element.style.display = "block";
        })
    }

    // for fetching tests 
    async function fetchAndPopulateOptions() {
        try {
            // Fetch data from all three APIs concurrently
            const [testResponse, panelResponse, packageResponse] = await Promise.all([
                fetch(`${BASE_URL}/api/v1/user/get-test?userId=${userId}`, { method: "POST" }),
                fetch(`${BASE_URL}/api/v1/user/get-all-pannels?userId=${userId}`, { method: "POST" }),
                fetch(`${BASE_URL}/api/v1/user/get-all-packages?userId=${userId}`, { method: "POST" })
            ]);

            // Check if all responses are successful
            if (!testResponse.ok || !panelResponse.ok || !packageResponse.ok) {
                throw new Error("One or more API requests failed");
            }

            // Parse JSON responses
            const testData = await testResponse.json();
            const panelData = await panelResponse.json();
            const packageData = await packageResponse.json();

            testSelection.innerHTML = '';
            // Populate test options
            testData.forEach(test => {
                const testElement = document.createElement('span');
                testElement.id = test.testId; // Set the ID based on the test's unique identifier
                testElement.classList.add('tests-name-option');
                testElement.setAttribute('data-price', test.basePrice);
                testElement.setAttribute('sample-Type', test.sampleType);
                testElement.setAttribute('data-id', test.testId)
                testElement.setAttribute('data-collection', "testSchema")

                testElement.setAttribute('shortname', test.Short_name)
                testElement.innerText = `${test.testName}`;
                testSelection.appendChild(testElement);
            });
            // Populate panel options
            panelData.forEach(panel => {
                const testElement = document.createElement('span');
                testElement.id = panel.panelId; // Set the ID based on the test's unique identifier
                testElement.classList.add('tests-name-option');
                testElement.setAttribute('data-price', panel.basePrice);
                testElement.setAttribute('sample-Type', panel.sampleType);
                testElement.setAttribute('data-collection', "addPannel")
                testElement.setAttribute('data-id', panel.panelId);

                testElement.setAttribute('data-value', panel.panelId)
                const panelShortName = panel.Short_name || panel.short_name || panel.shortName || '';
                if (panelShortName) testElement.setAttribute('shortname', panelShortName);
                testElement.innerText = `${panel.panelName}`;
                testSelection.appendChild(testElement);
            });
            // Populate package options
            packageData.forEach(pkg => {
                const testElement = document.createElement('span');
                testElement.id = pkg.packageId; // Set the ID based on the test's unique identifier
                testElement.classList.add('tests-name-option');
                testElement.setAttribute('data-value', pkg.packageId)
                testElement.setAttribute('data-id', pkg.packageId)

                testElement.setAttribute('data-price', pkg.basePrice);
                testElement.setAttribute('data-collection', "Package")


                // Combine test samples and panel samples, remove duplicates and nulls
                const combinedSamples = [...(pkg.sampleType || []), ...(pkg.sample_types || [])];
                const uniqueCombinedSamples = [...new Set(combinedSamples)];
                const arrayWithoutNull = uniqueCombinedSamples.filter(item => item !== null);
                testElement.setAttribute('sample-Type', arrayWithoutNull);

                testElement.innerText = `${pkg.packageName}`;
                testSelection.appendChild(testElement);
            });
        } catch (error) {
            console.error("Error fetching and populating options:", error);
        }
    }

    // for fetching sub-franchisees
    async function databasesubfranchisee() {
        try {
            const response = await fetch(`${BASE_URL}/api/v1/user/get-super-franchisee?userId=${userId}`, { method: "GET" })
            const allsubfran = await response.json();
            const subFranchiseeSelect = document.getElementById('franchisee-select');
            allsubfran.message.forEach(subfran => {
                const testElement = document.createElement('option');
                testElement.id = "tests-name-option";
                testElement.classList.add('subFranchisee-option');
                testElement.setAttribute("data-id", subfran._id);

                testElement.innerText = `${subfran.fullName}`;
                subFranchiseeSelect.appendChild(testElement);
            });
        } catch (error) {
            console.error("Sub franchisee not created")
        }
    }

    // for fetching doctors
    async function databaseDoctors() {
        try {
            const response = await fetch(`${BASE_URL}/api/v1/user/all-doctor?userId=${userId}`, { method: "GET" })
            const tests = await response.json();
            const subFranchiseeSelect = document.getElementById('doctor-selection');

            tests.forEach(test => {
                const testElement = document.createElement('option');
                testElement.id = "doctor-option-selection";
                testElement.classList.add('doctor-option-selection');
                testElement.setAttribute('doctor-id', test._id);

                testElement.innerText = `${test.firstName} ${test.lastName} (${test.specialization})`;
                subFranchiseeSelect.appendChild(testElement);
            });
        } catch (error) {
            console.error("Doctor not Found")

        }
    }

    // for Lab select
    async function databaseLab() {
        try {

            const response = await fetch(`${BASE_URL}/api/v1/user/all-Lab?userId=${userId}`, { method: "GET" })
            const tests = await response.json();
            const LabSelect = document.getElementById('lab-selection');

            tests.forEach(test => {
                const testElement = document.createElement('option');
                testElement.id = "Lab-option-selection";
                testElement.classList.add('Lab-option-selection');
                testElement.setAttribute('Lab-id', test._id);

                testElement.innerText = `${test.LabName}`;
                LabSelect.appendChild(testElement);
            });
        } catch (error) {
            console.error("Lab not found")
        }
    }

    function addlabfunction() {
        try {
            const showModalBtn = document.getElementById('show-modal-btn');
            const modalOverlay = document.getElementById('modal-overlay');
            const closeModalBtn = document.getElementById('close-modal-btn');


            showModalBtn.addEventListener('click', () => {
                modalOverlay.style.display = 'flex';
            });

            closeModalBtn.addEventListener('click', () => {
                modalOverlay.style.display = 'none';
            });

            window.addEventListener('click', (event) => {
                if (event.target === modalOverlay) {
                    modalOverlay.style.display = 'none';
                }
            });
        } catch (error) {
            console.error("Lab not found")
        }
    }

    // Helper function to find test name by ID and collection
    function findTestNameByIdAndCollection(testId, collectionName) {
        const selector = `.tests-name-option[data-id="${testId}"][data-collection="${collectionName}"]`;
        const option = document.querySelector(selector);
        return option ? option.innerText : "";
    }

    // Helper function to rebuild test names in table row
    function rebuildTestNamesInRow(row) {
        const testData = JSON.parse(row.getAttribute("data-test-data") || "[]");
        const names = testData.map(item =>
            findTestNameByIdAndCollection(item.id, item.collectionName)
        ).filter(Boolean);

        if (row.cells && row.cells[3]) {
            row.cells[3].innerText = names.join(', ');
        }
    }

    function reindexRows() {
        const rows = document.querySelectorAll('#tableBody tr');
        rows.forEach((row, index) => {
            const firstCell = row.querySelector('td');
            if (firstCell) {
                firstCell.innerText = index + 1;
            }
        });
    }

    async function testSelectionfunction() {
        let selectedtests = document.getElementById('test-selected');
        let allTests = document.querySelectorAll(".tests-name-option");
        let tableBody = document.getElementById("tableBody");

        if (!tableBody) {
            console.warn("tableBody not found");
            return;
        }

        allTests.forEach(tests => {
            tests.addEventListener("click", function () {
                const sampletype = tests.getAttribute('sample-Type');
                const shortName = tests.getAttribute('shortname');
                const testId = tests.getAttribute('data-id');
                const collectionName = tests.getAttribute('data-collection');

                if (!sampletype || !testId || !collectionName) {
                    console.warn("Missing test attributes");
                    return;
                }

                const trueOrfalse = sampletype.includes(',');
                const rows = tableBody.querySelectorAll('tr');

                if (trueOrfalse) {
                    // Multiple sample types
                    let samplearray = [...new Set(sampletype.split(','))];

                    samplearray.forEach(sample => {
                        let rowExists = false;

                        rows.forEach(row => {
                            if (row.cells && row.cells[1]) {
                                const rowSampleType = row.cells[1].innerText;
                                const rowBarcodeId = row.cells[2].querySelector('input[name="barcodeId"]')?.value;

                                // Check if same sample type exists
                                if (rowSampleType === sample) {
                                    // Add test object to row's data-test-data
                                    let testData = JSON.parse(row.getAttribute("data-test-data") || "[]");

                                    // Check if test already exists
                                    if (!testData.some(item => item.id === testId && item.collectionName === collectionName)) {
                                        testData.push({ id: testId, collectionName: collectionName });
                                    }

                                    row.setAttribute("data-test-data", JSON.stringify(testData));

                                    // Rebuild test names
                                    rebuildTestNamesInRow(row);
                                    rowExists = true;
                                }
                            }
                        });

                        if (!rowExists) {
                            // Find matching sample from existing booking
                            const match = booking.tableData.find(
                                (el) => el.typeOfSample.trim().toLowerCase() === sample.trim().toLowerCase()
                            );
                            const number = match ? match.barcodeId : "";

                            let createRow = document.createElement('tr');
                            createRow.setAttribute("data-test-data", JSON.stringify([{ id: testId, collectionName: collectionName }]));

                            const order = tableBody.querySelectorAll('tr').length + 1;

                            const barcodeInput = document.createElement("input");
                            barcodeInput.type = "text";
                            barcodeInput.placeholder = "Enter barcodeId";
                            barcodeInput.name = "barcodeId";
                            barcodeInput.value = number;

                            if (match) {
                                barcodeInput.setAttribute('readonly', true);
                                barcodeInput.style.backgroundColor = "#3333331c";
                                barcodeInput.style.cursor = "not-allowed";
                            }

                            const confirmInput = document.createElement("input");
                            confirmInput.type = "text";
                            confirmInput.placeholder = "Enter SampleId";
                            confirmInput.name = "confirmBarcodeId";
                            confirmInput.value = number;

                            if (match) {
                                confirmInput.setAttribute('readonly', true);
                                confirmInput.style.backgroundColor = "#3333331c";
                                confirmInput.style.cursor = "not-allowed";
                            }

                            createRow.innerHTML = `
                            <td>${order}</td>
                            <td>${sample}</td>
                            <td></td>
                            <td>${tests.innerText}</td>
                        `;

                            createRow.cells[2].appendChild(barcodeInput);
                            createRow.cells[2].appendChild(document.createElement("br"));
                            createRow.cells[2].appendChild(confirmInput);

                            tableBody.appendChild(createRow);
                        }
                    });
                } else {
                    // Single sample type
                    let rowExists = false;

                    rows.forEach(row => {
                        if (row.cells && row.cells[1]) {
                            const rowSampleType = row.cells[1].innerText;

                            if (rowSampleType === sampletype) {
                                // Add test object to row's data-test-data
                                let testData = JSON.parse(row.getAttribute("data-test-data") || "[]");

                                // Check if test already exists
                                if (!testData.some(item => item.id === testId && item.collectionName === collectionName)) {
                                    testData.push({ id: testId, collectionName: collectionName });
                                }

                                row.setAttribute("data-test-data", JSON.stringify(testData));

                                // Rebuild test names
                                rebuildTestNamesInRow(row);
                                rowExists = true;
                            }
                        }
                    });

                    if (!rowExists) {
                        // Find matching sample from existing booking
                        const match = booking.tableData.find(
                            (el) => el.typeOfSample.trim().toLowerCase() === sampletype.trim().toLowerCase()
                        );
                        const number = match ? match.barcodeId : "";

                        let createRow = document.createElement('tr');
                        createRow.setAttribute("data-test-data", JSON.stringify([{ id: testId, collectionName: collectionName }]));

                        const order = tableBody.querySelectorAll('tr').length + 1;

                        const barcodeInput = document.createElement("input");
                        barcodeInput.type = "text";
                        barcodeInput.placeholder = "Enter barcodeId";
                        barcodeInput.name = "barcodeId";
                        barcodeInput.value = number;

                        if (match) {
                            barcodeInput.setAttribute('readonly', true);
                            barcodeInput.style.backgroundColor = "#3333331c";
                            barcodeInput.style.cursor = "not-allowed";
                        }

                        const confirmInput = document.createElement("input");
                        confirmInput.type = "text";
                        confirmInput.placeholder = "Enter SampleId";
                        confirmInput.name = "confirmBarcodeId";
                        confirmInput.value = number;

                        if (match) {
                            confirmInput.setAttribute('readonly', true);
                            confirmInput.style.backgroundColor = "#3333331c";
                            confirmInput.style.cursor = "not-allowed";
                        }

                        createRow.innerHTML = `
                        <td>${order}</td>
                        <td>${sampletype}</td>
                        <td></td>
                        <td>${tests.innerText}</td>
                    `;

                        createRow.cells[2].appendChild(barcodeInput);
                        createRow.cells[2].appendChild(document.createElement("br"));
                        createRow.cells[2].appendChild(confirmInput);

                        tableBody.appendChild(createRow);
                    }
                }

                reindexRows();

                // Add selected test tag
                const selectedOptions = document.createElement("span");
                selectedOptions.innerText = tests.innerText;
                selectedOptions.classList.add('realSelectedTests');
                tests.style.display = "none";

                let testPrice = tests.getAttribute('data-price');
                total += Math.floor(testPrice || 0);

                if (totalprice) totalprice.innerText = `${total}.00`;
                if (patientamount) patientamount.innerText = `${total}.00`;

                // Update discount calculations
                const rawValue = discountinput.value.trim();
                const inputvalue = parseFloat(rawValue);
                if (inputvalue > total && !isNaN(inputvalue) && inputvalue >= 0 && total > 0) {
                    patientamount.innerText = 0;
                    discountpercentage.value = "100%";
                } else if (!isNaN(inputvalue) && inputvalue >= 0 && total > 0) {
                    patientamount.innerText = total - inputvalue;
                    const percentage = ((parseFloat(inputvalue) / parseFloat(total)) * 100).toFixed(2);
                    discountpercentage.value = percentage + "%";
                } else {
                    discountpercentage.value = "0%";
                    if (patientamount) {
                        patientamount.innerText = total.toFixed(2);
                    }
                }

                selectedOptions.setAttribute('data-price', testPrice);
                selectedOptions.setAttribute('data-id', testId);
                selectedOptions.setAttribute('shortname', shortName || '');
                selectedOptions.setAttribute('data-collection', collectionName);
                selectedtests.appendChild(selectedOptions);

                // Remove selected test functionality
                selectedOptions.addEventListener('click', function () {
                    let removingTestPrice = selectedOptions.getAttribute('data-price');
                    let removingTestId = selectedOptions.getAttribute('data-id');
                    let removingCollection = selectedOptions.getAttribute('data-collection');

                    total -= Math.floor(removingTestPrice || 0);
                    if (totalprice) totalprice.innerText = `${total}.00`;
                    if (patientamount) patientamount.innerText = `${total}.00`;

                    // Update discount calculations
                    const rawValue = discountinput.value.trim();
                    const inputvalue = parseFloat(rawValue);
                    if (inputvalue > total && !isNaN(inputvalue) && inputvalue >= 0 && total > 0) {
                        patientamount.innerText = 0;
                        discountpercentage.value = "100%";
                    } else if (!isNaN(inputvalue) && inputvalue >= 0 && total > 0) {
                        patientamount.innerText = total - inputvalue;
                        const percentage = ((parseFloat(inputvalue) / parseFloat(total)) * 100).toFixed(2);
                        discountpercentage.value = percentage + "%";
                    } else {
                        discountpercentage.value = "0%";
                        if (patientamount) {
                            patientamount.innerText = total.toFixed(2);
                        }
                    }

                    tests.style.display = "block";
                    selectedOptions.remove();

                    // Remove from table and rebuild names
                    let rows = tableBody.querySelectorAll('tr');
                    rows.forEach(row => {
                        let testData = JSON.parse(row.getAttribute("data-test-data") || "[]");

                        // Remove test object using id and collection
                        testData = testData.filter(item => !(item.id === removingTestId && item.collectionName === removingCollection));
                        row.setAttribute("data-test-data", JSON.stringify(testData));

                        if (testData.length > 0) {
                            // Rebuild the test names properly
                            rebuildTestNamesInRow(row);
                        } else {
                            row.remove();
                            reindexRows();
                        }
                    });
                });
            });
        });
    }


    function getEbSearchScore(s, t, q) {
        const shortExact = s && s === q;
        const shortStartsWith = s && s.startsWith(q);
        const shortIncludes = s && s.includes(q);
        const textExact = t === q;
        const textStartsWith = t.startsWith(q);
        const textWordStartsWith = t.split(/\s+/).some(w => w.startsWith(q));
        const textIncludes = t.includes(q);

        if (!shortIncludes && !textIncludes) return 0;
        if (shortExact) return 10000;
        if (shortStartsWith) return 5000;
        if (shortIncludes) return 2000;
        if (textExact) return 1000;
        if (textStartsWith) return 800;
        if (textWordStartsWith) return 500;
        if (textIncludes) return 100;
        return 0;
    }

    let ebOptionsCache = [];
    function filterTests() {
        const searchQuery = (document.getElementById('selectTestDivforSearch')?.value || '').trim().toLowerCase();
        const testSelection = document.getElementById('test-selection');
        if (!testSelection) return;
        if (ebOptionsCache.length !== testSelection.children.length) {
            ebOptionsCache = Array.from(testSelection.querySelectorAll(".tests-name-option")).map((el, i) => ({
                element: el,
                text: (el.innerText || el.textContent || '').trim().toLowerCase(),
                shortname: (el.getAttribute('shortname') || '').trim().toLowerCase(),
                initialIndex: i
            }));
        }

        if (!searchQuery) {
            ebOptionsCache.slice().sort((a, b) => a.initialIndex - b.initialIndex).forEach(item => {
                testSelection.appendChild(item.element);
                item.element.style.display = "";
            });
            return;
        }

        const scored = [];
        ebOptionsCache.forEach(item => {
            const score = getEbSearchScore(item.shortname, item.text, searchQuery);
            if (score > 0) {
                item.element.style.display = "";
                scored.push({ item, score });
            } else {
                item.element.style.display = "none";
            }
        });

        scored.sort((a, b) => {
            if (b.score !== a.score) return b.score - a.score;
            return a.item.initialIndex - b.item.initialIndex;
        });
        scored.forEach(entry => testSelection.appendChild(entry.item.element));
    }

    // Attach search event listener
    document.getElementById('selectTestDivforSearch').addEventListener('input', filterTests);

    function filterselectedTests() {
        const searchQuery = document.getElementById('selectedTestDivforSearch').value.toLowerCase();
        let allOptions = document.querySelectorAll(".realSelectedTests");

        allOptions.forEach(option => {
            // Check if the option text includes the search query
            if (option.innerText.toLowerCase().includes(searchQuery) || option.getAttribute('shortname')?.toLowerCase()?.includes(searchQuery)) {
                option.style.display = "";  // Show the option
            } else {
                option.style.display = "none";  // Hide the option
            }
        });
    }

    // Attach search event listener
    document.getElementById('selectedTestDivforSearch').addEventListener('input', filterselectedTests);

    // adding doctor function
    function addDoctorpage() {
        try {
            const modal = document.getElementById('modal');
            const openModalBtn = document.getElementById('openModalBtn');
            const closeModalBtn = document.querySelector('.close');
            const closeFooterBtn = document.querySelector('.btn-close');

            // Function to open modal
            openModalBtn.addEventListener('click', function () {
                modal.classList.add('active');
            });

            // Function to close modal when close button is clicked
            closeModalBtn.addEventListener('click', function () {
                modal.classList.remove('active');
            });

            // Close modal by clicking footer close button
            closeFooterBtn.addEventListener('click', function () {
                modal.classList.remove('active');
            });

            // Close modal when clicking outside the modal content
            window.addEventListener('click', function (event) {
                if (event.target === modal) {
                    modal.classList.remove('active');
                }
            });
        } catch (error) {
            console.error(error);

        }
    }

    // adding doctor to database
    function addingdoctortodatabase() {
        try {
            const addDoctorBtn = document.querySelector('.btn-add');

            // Add event listener to the Add Doctor button
            addDoctorBtn.addEventListener('click', function () {
                // Gather form data
                const doctorData = {
                    firstname: document.getElementById('firstname').value,
                    lastname: document.getElementById('lastname').value,
                    specialization: document.getElementById('specialization').value,
                    dob: document.getElementById('dob').value,
                    gender: document.getElementById('gender').value,
                    address: document.getElementById('address').value,
                    userId
                };

                // Send the data to the backend using fetch
                fetch(`${BASE_URL}/api/v1/user/add-doctor`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify(doctorData)
                })
                    .then(response => response.json())
                    .then(data => {
                        if (data.success) {
                            alert('Doctor added successfully!');
                            modal.classList.remove('active'); // Close modal on success
                        } else {
                            alert('Failed to add doctor.');
                        }
                    })
                    .catch(error => {
                        console.error('Error:', error);
                        alert('An error occurred while adding the doctor.');
                    });
            });
        } catch (error) {
            console.error(error);

        }
    }

    // adding Lab to database
    function addingLabtodatabase() {
        try {
            const addDoctorBtn = document.getElementById('add-lab');

            // Add event listener to the Add Doctor button
            addDoctorBtn.addEventListener('click', function () {
                // Gather form data
                const LabData = {
                    LabName: document.getElementById('lab-name2').value,
                    LabAddress: document.getElementById('lab-address').value,
                    userId
                };


                // Send the data to the backend using fetch
                fetch(`${BASE_URL}/api/v1/user/add-Lab`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify(LabData)
                })
                    .then(response => response.json())
                    .then(data => {
                        if (data.success) {
                            alert('Lab added successfully!');
                            modal.classList.remove('active'); // Close modal on success
                        } else {
                            alert('Failed to add doctor.');
                        }
                    })
                    .catch(error => {
                        console.error('Error:', error);
                        alert('An error occurred while adding the doctor.');
                    });
            });
        } catch (error) {
            console.error('Error:', error);

        }
    }

    let submitButton;

    async function doctorInput() {
        const doctorSelectTag = document.getElementById('doctor-selection');
        doctorSelectTag.addEventListener('change', function () {
            const doctorSelectTag = document.getElementById('doctor-selection');
            const selectedDoctor = doctorSelectTag.options[doctorSelectTag.selectedIndex];
            const doctorNameInputField = document.getElementById('doctor-name');

            // Check if the selected option is disabled or has no value
            if (selectedDoctor.value === "NoDoctor" || !selectedDoctor.value) {
                doctorNameInputField.value = ""; // Clear the input if the option is invalid
                doctorNameInputField.style.backgroundColor = "white";
                doctorNameInputField.style.cursor = "text";
                doctorNameInputField.removeAttribute("readonly"); // Allow editing
                return;
            }

            // Update the input field with the selected option's text
            doctorNameInputField.value = selectedDoctor.text;
            doctorNameInputField.style.backgroundColor = "#3333331c";
            doctorNameInputField.style.cursor = "not-allowed";
            doctorNameInputField.setAttribute("readonly", true); // Make it readonly
        });
    }

    // Updated submitNewBooking to include ids in tableData
    async function submitNewBooking() {
        submitButton = document.getElementById('submit-btn');
        if (!submitButton) {
            console.error("Submit button not found");
            return;
        }

        submitButton.addEventListener('click', async function () {
            const tablerows = document.querySelectorAll(".details-section table tbody tr");
            const array = [];

            if (tablerows) {
                for (const row of tablerows) {
                    const inputvalue = row.querySelector("input[name='barcodeId']").value.trim();

                    if (array.includes(inputvalue)) {
                        document.querySelector('.details-section span').style.display = "block";
                        return;
                    } else {
                        array.push(inputvalue);
                    }
                }
            }

            const successMessage = document.getElementById('successMessage');
            const subfranchiseeSelect = document.getElementById('franchisee-select');
            const doctorSelecttag = document.getElementById('doctor-selection');
            const LabSelecttag = document.getElementById('lab-selection');
            const selectedTestsDropdown = document.getElementById('test-selected');

            const ageValue = document.getElementById("ageValue").value;
            const ageUnit = document.getElementById("ageUnit").value;
            let patientAge = `${ageValue} ${ageUnit}`;

            try {
                const selectedOptions = subfranchiseeSelect.options[subfranchiseeSelect.selectedIndex];
                const selectedOptionValue = selectedOptions.value;
                const selectedOptionid = selectedOptions.getAttribute('id');

                const selectedDoctor = doctorSelecttag.options[doctorSelecttag.selectedIndex];
                const selectedDoctorValue = selectedDoctor.value;
                const selectedDoctorid = selectedDoctor.getAttribute('doctor-id');

                const selectedLab = LabSelecttag.options[LabSelecttag.selectedIndex];
                const selectedLabValue = selectedLab.value;
                const selectedLabid = selectedLab.getAttribute('Lab-id');

                let formData = new FormData();

                const bookingid = document.getElementById('random-id').value;
                const current_date = document.querySelector('input[type="date"]').value;
                const current_time = document.querySelector('input[type="time"]').value;
                const patient_name = document.getElementById('patient-name').value;
                const total = document.getElementById('total').innerText;

                formData.append('barcodeId', bookingid);
                formData.append('date', current_date);
                formData.append('time', current_time);
                formData.append('createdbyuser', username);
                formData.append('courierName', document.getElementById('courier-name').value);
                formData.append('courierId', document.getElementById('courier-id').value);
                formData.append('patientName', patient_name);
                formData.append('year', patientAge);
                formData.append('gender', document.getElementById('patient-gender').value);
                formData.append('patientPhone', document.getElementById('patient-phone').value);
                formData.append('doctorName', document.getElementById('doctor-name').value);
                formData.append('labName', document.getElementById('lab-name').value);
                formData.append('subFranchisee', selectedOptionValue);
                formData.append('subFranchiseeId', selectedOptionid || null);
                formData.append('savedDoctor', selectedDoctorValue);
                formData.append('savedDoctorId', selectedDoctorid || null);
                formData.append('savedLab', selectedLabValue);
                formData.append('savedLabId', selectedLabid || null);
                formData.append('franchisee', document.getElementById('franchisee-select').value);
                formData.append('clinicalHistory', document.getElementById('clinical-history').value);
                formData.append('total', total);
                formData.append('userId', userId);
                formData.append('discountamount', document.getElementById('discount-amount').value);
                formData.append('discountunit', document.getElementById('discount-percentage').value.replace('%', ''));

                // Get selected test IDs
                const selectedTestIds = [];
                if (selectedTestsDropdown) {
                    const allselectedoptions = selectedTestsDropdown.querySelectorAll('span');
                    Array.from(allselectedoptions).forEach(option => {
                        const testId = option.getAttribute('data-id');
                        if (testId) {
                            selectedTestIds.push(testId);
                        }
                    });
                }
                formData.append('testIds', JSON.stringify(selectedTestIds));

                // Get file
                const file = document.querySelector('.file-input input[type="file"]').files[0];
                if (file) {
                    formData.append('file', file);
                }

                // Collect table data WITH ids array
                const tableData = [];
                const tableRows = document.querySelectorAll('#tableBody tr');
                tableRows.forEach((row, index) => {
                    if (row.cells && row.cells.length >= 4) {
                        const typeOfSample = row.cells[1].textContent.trim();
                        const barcodeId = row.cells[2].querySelector('input[name="barcodeId"]').value.trim();
                        const confirmBarcodeId = row.cells[2].querySelector('input[name="confirmBarcodeId"]').value.trim();
                        const testName = row.cells[3].textContent.trim();

                        // GET IDS FROM data-test-data attribute
                        const ids = JSON.parse(row.getAttribute("data-test-data") || "[]");

                        if (barcodeId !== confirmBarcodeId) {
                            alert(`${barcodeId} and ${confirmBarcodeId} not match`);
                            throw new Error(`Row ${index + 1}: Entered Barcode ID and Confirm Barcode ID do not match.`);
                        }

                        tableData.push({ typeOfSample, confirmBarcodeId, testName, ids });
                    }
                });

                formData.append('tableData', JSON.stringify(tableData));

                const response = await fetch(`${BASE_URL}/api/v1/user/editbookingbookedtests`, {
                    method: 'POST',
                    body: formData
                });

                const data = await response.json();
                userId = userRole;

                if (response.ok) {
                    handleSuccess(data);
                } else {
                    handleError(response.status, data);
                }
            } catch (error) {
                console.error("Error during booking:", error);
            }
        });
    }

    function handleSuccess(data) {
        showNotification({
            type: 'success',
            title: 'Success!',
            message: data.message || "Edited successfully!",
            duration: 2000,
            onClose: () => location.reload()
        });
    }

    function handleError(statusCode, data) {
        let title = 'Error';
        let message = data.message || "Something went wrong!";

        // Handle specific error cases
        switch (statusCode) {
            case 400:
                title = 'Validation Error';
                if (data.duplicateTests?.length > 0) {
                    message += '\n\nAlready exists: ' + data.duplicateTests.join(', ');
                }
                break;
            case 404:
                title = 'Not Found';
                message = data.message || "Booking not found!";
                break;
            case 402:
                title = 'Payment Required';
                message = data.message || "Insufficient balance!";
                break;
            case 500:
                title = 'Server Error';
                message = "Server error occurred. Please try again later.";
                break;
            default:
                title = `Error ${statusCode}`;
        }

        showNotification({
            type: 'error',
            title: title,
            message: message,
            duration: 10000,
            onClose: null // Don't reload on error
        });
    }

    function handleNetworkError(error) {
        showNotification({
            type: 'error',
            title: 'Network Error',
            message: 'Unable to connect. Please check your internet connection.',
            duration: 5000
        });
        console.error('Network error:', error);
    }

    function showNotification({ type, title, message, duration, onClose }) {
        const notification = document.getElementById('successMessage');

        notification.className = `notification ${type}`; // Add CSS classes
        notification.innerHTML = `
        <strong>${title}</strong>
        <p>${message}</p>
    `;

        notification.style.height = 'auto';
        notification.style.opacity = '1';

        setTimeout(() => {
            notification.style.opacity = '0';
            setTimeout(() => {
                notification.style.height = '0';
                notification.innerHTML = '';
                if (onClose) onClose();
            }, 300); // Fade out animation
        }, duration);
    }

    async function lastBookingDatails() {
        try {
            const response = await fetch(`${BASE_URL}/api/v1/user/last-booking`, {
                method: "POST"
            })

            const data = await response.json();

            if (!response.ok || data?.status === "empty") {
                throw new Error("something went wrong")
            }

            document.getElementById('last-booking-id').innerText = data.bookingId || "_______";
            const dateFromDb = new Date(data?.date);
            const options = {
                day: 'numeric',
                month: 'long', // This will give you the full month name like "January"
                year: 'numeric'
            };
            const formattedDate = dateFromDb.toLocaleDateString('en-US', options);
            document.getElementById('last-booking-date').innerText = formattedDate || "______";
            document.getElementById('last-booking-time').innerText = data.time || "______";
            document.getElementById('last-booking-total').innerText = data.total || "______";
            document.getElementById('last-booking-patient').innerText = data.patientName || "______";

        } catch (error) {
            console.log(error.message);
        }
    }

    async function LabInput() {
        const LabSelectTag = document.getElementById('lab-selection');
        LabSelectTag.addEventListener('change', function () {
            const LabSelectTag = document.getElementById('lab-selection');
            const selectedLab = LabSelectTag.options[LabSelectTag.selectedIndex];
            const LabNameInputField = document.getElementById('lab-name');

            // Check if the selected option is disabled or has no value
            if (selectedLab.value === "NoLab" || !selectedLab.value) {
                LabNameInputField.value = ""; // Clear the input if the option is invalid
                LabNameInputField.style.backgroundColor = "white";
                LabNameInputField.style.cursor = "text";
                LabNameInputField.removeAttribute("readonly"); // Allow editing
                return;
            }

            // Update the input field with the selected option's text
            LabNameInputField.value = selectedLab.text;
            LabNameInputField.style.backgroundColor = "#3333331c";
            LabNameInputField.style.cursor = "not-allowed";
            LabNameInputField.setAttribute("readonly", true); // Make it readonly
        });
    }


    (async function aut() {
        // Step 2: Event listener for franchisee selection
        const franchiseeSelect = document.getElementById('franchisee-select')
        franchiseeSelect.addEventListener("change", async function (e) {
            // Selected option
            const selectedOption = franchiseeSelect.selectedOptions[0];
            // Get the data-id from the selected option
            const selectedFranchiseeId = selectedOption.getAttribute("data-id");
            if (selectedFranchiseeId !== "-- No Franchisee Selected --") {
                userId = selectedFranchiseeId
                try {
                    // Fetch data from all three APIs concurrently
                    const [testResponse, panelResponse, packageResponse] = await Promise.all([
                        fetch(`${BASE_URL}/api/v1/user/get-test?userId=${userId}`, { method: "POST" }),
                        fetch(`${BASE_URL}/api/v1/user/get-all-pannels?userId=${userId}`, { method: "POST" }),
                        fetch(`${BASE_URL}/api/v1/user/get-all-packages?userId=${userId}`, { method: "POST" })
                    ]);

                    // Check if all responses are successful
                    if (!testResponse.ok || !panelResponse.ok || !packageResponse.ok) {
                        throw new Error("One or more API requests failed");
                    }

                    // Parse JSON responses
                    const testData = await testResponse.json();
                    const panelData = await panelResponse.json();
                    const packageData = await packageResponse.json();
                    testSelection.innerHTML = '';
                    // Populate test options
                    testData.forEach(test => {
                        const testElement = document.createElement('option');
                        testElement.id = test.testId; // Set the ID based on the test's unique identifier
                        testElement.classList.add('tests-name-option');
                        testElement.setAttribute('data-price', test.finalPrice);
                        testElement.setAttribute('sample-Type', test.sampleType);
                        testElement.setAttribute('data-id', test.testId)
                        testElement.setAttribute('data-id', panel.panelId);

                        testElement.setAttribute('data-collection', "testSchema")
                        testElement.innerText = `${test.testName}`;
                        testSelection.appendChild(testElement);
                    });
                    // Populate panel options
                    panelData.forEach(panel => {
                        const testElement = document.createElement('option');
                        testElement.id = panel.panelId; // Set the ID based on the test's unique identifier
                        testElement.classList.add('tests-name-option');
                        testElement.setAttribute('data-price', panel.finalPrice);
                        testElement.setAttribute('sample-Type', panel.sampleType);
                        testElement.setAttribute('data-value', panel.panelId)
                        testElement.setAttribute('data-collection', "addPannel")

                        testElement.innerText = `${panel.panelName}`;
                        testSelection.appendChild(testElement);
                    });
                    // Populate package options
                    packageData.forEach(pkg => {
                        const testElement = document.createElement('option');
                        testElement.id = pkg.packageId; // Set the ID based on the test's unique identifier
                        testElement.classList.add('tests-name-option');
                        testElement.setAttribute('data-value', pkg.packageId)
                        testElement.setAttribute('data-id', pkg.packageId)

                        testElement.setAttribute('data-price', pkg.finalPrice);
                        testElement.setAttribute('data-collection', "Package")

                        // Combine test samples and panel samples, remove duplicates and nulls
                        const combinedSamples = [...pkg.sampleType, ...pkg.sample_types];
                        const uniqueCombinedSamples = [...new Set(combinedSamples)];
                        const arrayWithoutNull = uniqueCombinedSamples.filter(item => item !== null);
                        testElement.setAttribute('sample-Type', arrayWithoutNull);

                        testElement.innerText = `${pkg.packageName}`;
                        testSelection.appendChild(testElement);
                    });

                    testSelectionfunction()
                } catch (error) {
                    console.error("Error fetching and populating options:", error);
                }
            }
        })

        discountinput.addEventListener('input', function () {
            const rawValue = this.value.trim();
            const inputvalue = parseFloat(rawValue);
            if (inputvalue > total && !isNaN(inputvalue) && inputvalue >= 0 && total > 0) {
                patientamount.innerText = 0;
                discountpercentage.value = "100%";
            } else if (!isNaN(inputvalue) && inputvalue >= 0 && total > 0) {
                patientamount.innerText = total - inputvalue;
                const percentage = ((parseFloat(inputvalue) / parseFloat(total)) * 100).toFixed(2);
                discountpercentage.value = percentage + "%";
            } else {
                discountpercentage.value = "0%";
                if (patientamount) {
                    patientamount.innerText = total.toFixed(2);
                }
            }
        })
    })();




    async function initialization() {
        const functions = [
            getBookingAndPopulate,

            fetchAndPopulateOptions,
            lastBookingDatails,
            databasesubfranchisee,
            databaseDoctors,
            databaseLab,
            doctorInput,
            LabInput,
            addlabfunction,
            addingLabtodatabase,
            addingdoctortodatabase,
            addDoctorpage,
            testSelectionfunction,
            submitNewBooking
        ];

        for (const func of functions) {
            try {
                await func(); // Execute each function
            } catch (err) {
                console.warn("Initialization function error:", err);
            }
        }
    }

    function renderPageTable(data) {
        const tableBody = document.getElementById("tableBody");
        if (!tableBody) return;
        tableBody.innerHTML = "";

        if (Array.isArray(data?.tableData) && data.tableData.length > 0) {
            data.tableData.forEach((entry, index) => {
                const tr = document.createElement("tr");
                tr.setAttribute("data-test-data", JSON.stringify(entry.ids || []));
                tr.innerHTML = `
                    <td>${index + 1}</td>
                    <td>${entry.typeOfSample || "Sample"}</td>
                    <td>
                        <input type="text" name="barcodeId" value="${entry.barcodeId || ''}" readonly class="p-1 border rounded bg-gray-50 text-sm font-mono w-36" />
                        <input type="hidden" name="confirmBarcodeId" value="${entry.barcodeId || ''}" />
                    </td>
                    <td>${entry.testName || ""}</td>
                `;
                tableBody.appendChild(tr);
            });
        }
    }

    await initialization();

    function barcodeupdate(data) {
        if (!data || !data._id) return;

        const openPopupBtn = document.getElementById("openEditPopup");
        const closePopupBtn = document.getElementById("closeEditPopup");
        const cancelModalBtn = document.getElementById("cancelEditModalBtn");
        const editPopup = document.getElementById("editPopup");
        const saveFormBtn = document.getElementById("saveEditForm");
        const cancelBookingBtn = document.getElementById("cancelbooking");

        function populateForm() {
            const form = document.getElementById("editForm");
            if (!form) return;
            form.innerHTML = "";

            if (!Array.isArray(data.tableData) || data.tableData.length === 0) {
                form.innerHTML = '<p class="text-gray-500 text-center py-4 text-sm">No samples found in this booking.</p>';
                return;
            }

            data.tableData.forEach((entry, index) => {
                const div = document.createElement("div");
                div.className = "flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3 bg-gray-50 border border-gray-200 rounded-md";
                div.innerHTML = `
                    <div class="flex-1">
                        <div class="font-medium text-sm text-gray-800 flex items-center gap-2">
                            <i class="fa-solid fa-vial text-purple-500"></i>
                            ${entry.typeOfSample || "Sample Type"}
                        </div>
                        <div class="text-xs text-gray-500 mt-0.5 truncate max-w-xs" title="${entry.testName || ''}">
                            ${entry.testName || ""}
                        </div>
                    </div>
                    <div class="w-full sm:w-48">
                        <input
                            type="text"
                            data-barcode-index="${index}"
                            data-sample-type="${entry.typeOfSample || ''}"
                            value="${entry.barcodeId || ''}"
                            placeholder="Enter Barcode ID"
                            class="w-full border border-gray-300 rounded px-3 py-1.5 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-purple-400"
                        />
                    </div>
                `;
                form.appendChild(div);
            });
        }

        if (openPopupBtn) {
            openPopupBtn.onclick = () => {
                populateForm();
                if (editPopup) {
                    editPopup.classList.remove("hidden");
                    editPopup.style.display = "flex";
                }
            };
        }

        const closeModal = () => {
            if (editPopup) {
                editPopup.classList.add("hidden");
                editPopup.style.display = "none";
            }
        };

        if (closePopupBtn) closePopupBtn.onclick = closeModal;
        if (cancelModalBtn) cancelModalBtn.onclick = closeModal;

        if (saveFormBtn) {
            saveFormBtn.onclick = async () => {
                const inputs = document.querySelectorAll("#editForm input[data-barcode-index]");
                if (!inputs.length) {
                    alert("No samples to update.");
                    return;
                }

                const updatedTableData = JSON.parse(JSON.stringify(data.tableData || []));
                const seenBarcodes = new Map();

                for (const input of inputs) {
                    const idx = parseInt(input.getAttribute("data-barcode-index"), 10);
                    const val = input.value.trim();
                    const sType = (input.getAttribute("data-sample-type") || "").trim().toLowerCase();

                    if (!val) {
                        alert(`Barcode ID is required for sample "${input.getAttribute("data-sample-type") || 'Sample'}"`);
                        input.focus();
                        return;
                    }

                    if (seenBarcodes.has(val.toLowerCase()) && seenBarcodes.get(val.toLowerCase()) !== sType) {
                        alert(`! Same barcode "${val}" is not allowed for different sample types.`);
                        input.focus();
                        return;
                    }
                    seenBarcodes.set(val.toLowerCase(), sType);

                    if (updatedTableData[idx]) {
                        updatedTableData[idx].barcodeId = val;
                    }
                }

                try {
                    saveFormBtn.disabled = true;
                    saveFormBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Saving...';

                    const response = await fetch(`${BASE_URL}/api/v1/user/editBookingBarcodes`, {
                        method: "POST",
                        headers: {
                            "Content-Type": "application/json",
                        },
                        body: JSON.stringify({ id: data._id, tableData: updatedTableData }),
                    });

                    const responsedata = await response.json();
                    if (response.ok) {
                        alert(responsedata.message || "Barcodes updated successfully.");
                        data.tableData = updatedTableData;
                        if (booking) booking.tableData = updatedTableData;
                        closeModal();
                        renderPageTable(data);
                    } else {
                        alert(responsedata.message || "Failed to update barcodes.");
                    }
                } catch (error) {
                    console.error("Error updating barcodes:", error);
                    alert("An error occurred while updating barcodes.");
                } finally {
                    saveFormBtn.disabled = false;
                    saveFormBtn.innerHTML = '<i class="fa-solid fa-check"></i> Save';
                }
            };
        }

        if (cancelBookingBtn) {
            cancelBookingBtn.onclick = async () => {
                if (data.status === "cancelled") {
                    alert("This booking is already cancelled.");
                    return;
                }
                if (data.isreportready) {
                    alert("Booking cannot be cancelled because the report has already been processed.");
                    return;
                }

                const reason = window.prompt("Are you sure you want to cancel this booking?\n\nThis will refund the amount to wallet, reverse all commissions, and create ledger entries.\n\nPlease enter the cancellation reason:");
                if (reason === null) {
                    return; // User clicked 'Cancel' in prompt
                }

                const cleanReason = reason.trim() || "Cancelled from Edit Booking portal";

                const originalBtnHtml = cancelBookingBtn.innerHTML;
                try {
                    cancelBookingBtn.disabled = true;
                    cancelBookingBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Cancelling...';

                    const response = await fetch(`${BASE_URL}/api/v1/user/bookings/cancel`, {
                        method: "POST",
                        headers: {
                            "Content-Type": "application/json"
                        },
                        body: JSON.stringify({
                            bookingId: data.bookingId,
                            reason: cleanReason
                        })
                    });

                    const datafromresponse = await response.json();
                    if (response.ok) {
                        alert(datafromresponse.message || "Booking cancelled successfully! Wallet refunded and transactions reversed.");
                        location.reload();
                    } else {
                        alert(datafromresponse.message || "Failed to cancel booking.");
                        cancelBookingBtn.disabled = false;
                        cancelBookingBtn.innerHTML = originalBtnHtml;
                    }
                } catch (error) {
                    console.error("Error cancelling booking:", error);
                    alert("An error occurred while cancelling booking. Please try again.");
                    cancelBookingBtn.disabled = false;
                    cancelBookingBtn.innerHTML = originalBtnHtml;
                }
            };
        }
    }
}
bookingload();