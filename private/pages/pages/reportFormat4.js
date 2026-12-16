(async function () {
    const downloadPdfDiv = document.querySelector('.download-pdf-div');
    if (downloadPdfDiv) downloadPdfDiv.style.display = 'none';

    const urlParams = await new URLSearchParams(window.location.search);
    let value1 = await urlParams.get('value1');
    let report = await fetchreport(value1);
    if (report?.nablLogo) {
        const nablImg = document.createElement('img');
        nablImg.className = 'nabl-logo-top-right';
        nablImg.alt = 'NABL Accredited';
        nablImg.src = report.nablLogo;
        const ns = report.nablSettings || {
            nablLogoWidth: report.nablLogoWidth,
            nablLogoHeight: report.nablLogoHeight,
            nablLogoX: report.nablLogoX,
            nablLogoY: report.nablLogoY,
            nablLogoVisible: report.nablLogoVisible
        };
        const maxW = (ns && ns.nablLogoWidth) ? `${ns.nablLogoWidth}mm` : '90px';
        const maxH = (ns && ns.nablLogoHeight) ? `${ns.nablLogoHeight}mm` : '55px';
        const leftVal = (ns && ns.nablLogoX !== undefined) ? `${ns.nablLogoX}mm` : 'auto';
        const rightVal = (ns && ns.nablLogoX !== undefined) ? 'auto' : '24px';
        const topVal = (ns && ns.nablLogoY !== undefined) ? `${ns.nablLogoY}mm` : '12px';
        const isVis = (ns && ns.nablLogoVisible === false) ? 'display: none;' : '';
        nablImg.style.cssText = `position: absolute; top: ${topVal}; left: ${leftVal}; right: ${rightVal}; max-width: ${maxW}; max-height: ${maxH}; object-fit: contain; z-index: 10; pointer-events: none; ${isVis}`;
        const hdr = document.querySelector('.header') || document.querySelector('.report-details-upperdiv') || document.querySelector('.container') || document.body;
        if (hdr) {
            if (getComputedStyle(hdr).position === 'static') {
                hdr.style.position = 'relative';
            }
            hdr.appendChild(nablImg);
        }
    }
    const backgroundImageUrl = await fetchTemplateImages();
    value1 = report._id;
    localStorage.setItem('myKey', value1);
    localStorage.setItem('pdfformat', user.pdfFormat);

    // QR / share link: opening it downloads the PDF directly (no page).
    // Same path as REPORT_QR_PATH in src/utils/reportQrLink.js.
    const urlWithParam = `${BASE_URL}/api/report-pdf/${encodeURIComponent(value1)}/${encodeURIComponent(user.tenantId._id)}`;
    const { labinchargeinfo, sign } = await fetchLabSignAndSetInputs();

    function cleanDocumentedHtml(rawHtml) {
        if (!rawHtml || typeof rawHtml !== 'string') return rawHtml;
        const temp = document.createElement('div');
        temp.innerHTML = rawHtml;

        temp.querySelectorAll('.section, .page, .page-break').forEach((el) => {
            el.classList.remove('section', 'page', 'page-break');
            el.classList.add('doc-inner-sec');
        });

        temp.querySelectorAll('[style]').forEach((el) => {
            let style = el.getAttribute('style') || '';
            style = style.replace(/(^|;)\s*font-size\s*:\s*[^;]+;?/gi, ';')
                         .replace(/(^|;)\s*font-family\s*:\s*[^;]+;?/gi, ';')
                         .replace(/(^|;)\s*-webkit-text-stroke-width\s*:\s*[^;]+;?/gi, ';')
                         .replace(/(^|;)\s*page-break-before\s*:\s*[^;]+;?/gi, ';')
                         .replace(/(^|;)\s*page-break-after\s*:\s*[^;]+;?/gi, ';')
                         .replace(/(^|;)\s*break-before\s*:\s*[^;]+;?/gi, ';')
                         .replace(/(^|;)\s*break-after\s*:\s*[^;]+;?/gi, ';')
                         .trim()
                         .replace(/^;+|;+$/g, '');
            if (style) el.setAttribute('style', style);
            else el.removeAttribute('style');
        });

        temp.querySelectorAll('[data-mce-style]').forEach((el) => el.removeAttribute('data-mce-style'));

        temp.querySelectorAll('figure.table, figure.image, figure').forEach((fig) => {
            fig.removeAttribute('width');
            let st = fig.getAttribute('style') || '';
            st = st.replace(/width\s*:\s*[^;]+;?/gi, '');
            fig.setAttribute('style', (st ? st + ';' : '') + 'max-width:100% !important;width:100% !important;box-sizing:border-box !important;');
        });

        temp.querySelectorAll('table').forEach((tbl) => {
            tbl.removeAttribute('width');
            let st = tbl.getAttribute('style') || '';
            st = st.replace(/width\s*:\s*[^;]+;?/gi, '');
            tbl.setAttribute('style', (st ? st + ';' : '') + 'width:100% !important;max-width:100% !important;border-collapse:collapse !important;');
        });

        temp.querySelectorAll('td, th').forEach((cell) => {
            let st = cell.getAttribute('style') || '';
            st = st.replace(/(^|;)\s*white-space\s*:\s*nowrap;?/gi, ';')
                   .trim().replace(/^;+|;+$/g, '');
            if (st) cell.setAttribute('style', st);
            else cell.removeAttribute('style');
        });

        temp.querySelectorAll('img').forEach((img) => {
            img.removeAttribute('width');
            img.removeAttribute('height');
            img.setAttribute('style', 'max-width:100% !important;height:auto !important;object-fit:contain !important;');
        });

        // 4. Clean empty paragraphs and excessive line breaks
        temp.querySelectorAll('p').forEach((p) => {
            const text = p.textContent.replace(/\u00a0/g, ' ').trim();
            if (!text && p.querySelectorAll('img, table, svg, canvas').length === 0) {
                p.remove();
            }
        });
        temp.querySelectorAll('br + br + br').forEach((br) => br.remove());

        return temp.innerHTML;
    }
    async function fetchdoctorsandlabsign() {
        try {
            const response = await fetch(`${BASE_URL}/api/v1/user/getDoctorsSign`);

            if (!response.ok) {
                // console.log("doctor sign is not available");
                return;
            }

            const doctorsdata = await response.json();

            const signoffdiv = document.querySelector('.signed-off-div');
            signoffdiv.innerHTML = '';
            const div = document.createElement('div');
            div.className = 'signed-off-div2';
            div.innerHTML = `            
            <div class="left-sign signdivstyleclass" style="display: ${doctorsdata.showlabinchargesign ? 'block' : 'none'};">
                <img src="${doctorsdata.labinchargesign || ""}" width="90" height="32" /><br>
                <div class="textspan">${doctorsdata.labinchargeinfo}</div>
            </div>
            <div class="left-sign signdivstyleclass" style="display: ${doctorsdata.showfirstdoctorsign ? 'block' : 'none'};">
                <img src="${doctorsdata.firstdoctorsign || ""}" width="90" height="32" /><br>
                <div class="textspan">${doctorsdata.firstdoctorsigninfo}</div>
            </div>
            <div class="right-sign signdivstyleclass" style="display: ${doctorsdata.showseconddoctorsign ? 'block' : 'none'};">
            <img src="${doctorsdata.seconddoctorsign || ""}" width="90" height="32" /><br>
            <div class="textspan">${doctorsdata.seconddoctorsigninfo}</div>
            </div>
            <div class="sign click qr-div format3qrdiv">
                    <img id="qrimg"
                        src="https://res.cloudinary.com/dmlfjbpb5/image/upload/v1730987604/vximbk8olbhmhmhp5ele.jpg" width="100" height="100">
            </div>`;
            signoffdiv.appendChild(div);
            await qrcodegenerator();
        } catch (error) {
            // console.log(error.message);
        }
    }

    await fetchdoctorsandlabsign();
    // Ye function ek hi jagah handle karega chahe single image ho ya multiple
    async function convertImagesToBase64(selector = '.signed-off-div2 img') {
        const images = document.querySelectorAll(selector); // selector ke hisaab se sabhi images nikalna

        if (images.length === 0) {
            console.warn("Koi image nahi mila is selector ke andar:", selector);
            return;
        }

        try {
            // Har image ko base64 me convert karke uska src update karna
            for (let img of images) {
                img.src = await imageToBase64(img.src);
            }
            // console.log(`${images.length} image(s) Base64 me convert ho gaye!`);
        } catch (error) {
            console.error("Error converting images:", error);
        }
    }

    // Image URL ko Base64 string me convert karne wala helper function
    async function imageToBase64(url) {
        const response = await fetch(url);
        const blob = await response.blob();

        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.readAsDataURL(blob);
            reader.onload = () => resolve(reader.result);
            reader.onerror = (error) => reject(error);
        });
    }

    // Example function call
    // 1. Agar multiple images hain ek container me
    await convertImagesToBase64('.signed-off-div2 img');


    async function qrcodegenerator() {

        try {
            const response = await fetch(`/api/v1/user/generate-qr`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ link: urlWithParam }),
            });

            if (!response.ok) throw new Error('Failed to generate QR code.');

            const data = await response.json();

            const qrCodeImage = document.getElementById('qrimg');
            // console.log(qrCodeImage, "this is qr code image");

            qrCodeImage.src = data.qrCode;
            qrCodeImage.style.display = 'block';
        } catch (error) {
            console.error('Error:', error);
            alert('Failed to generate QR code.');
        }
    }

    function countLines() {
        const span = document.querySelector(".report-details");
        const totallines = span.offsetHeight;
        return totallines;
    }

    // ==============================second sending code================================

    document.getElementById('PDFsettinganchr').addEventListener('click', async (event) => {
        event.preventDefault();
        // Collecting the required data
        const htmlContent = document.querySelector('.container2').outerHTML;
        const cssContent = document.getElementById('stying').innerHTML;
        const header = document.querySelector('.report-details').outerHTML;
        const footer = document.querySelector('.signed-off-div').outerHTML;
        const investigationmargin = countLines() + 20;

        try {
            // Sending data to the backend
            const response = await fetch(`${BASE_URL}/api/v1/user/adding-pdf-data`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    labinchargesign: report.showLabIncharge,
                    htmlContent,
                    cssContent,
                    header,
                    footer,
                    reportId: value1, bookingId: report.bookingId,
                    backgroundImageUrl,
                    investigationmargin,
                    format: user.pdfFormat
                }),
            });

            if (!response.ok) throw new Error('Data not saved');

            // console.log('Data added successfully');
            // If the response is OK, allow navigation
            window.location.href = document.getElementById('PDFsettinganchr').href;

        } catch (error) {
            console.error('Error generating PDF:', error);
        }
    });


    async function sendReport() {
        const sendReportButton = document.getElementById('sendReport');
        const popupModal = document.getElementById('popupModal');
        const closeButton = document.querySelector('.close-button');
        const inputField = document.getElementById('inputField');
        const contactInput = document.getElementById('contactInput');
        const sendButton = document.getElementById('sendButton');
        const iframe = document.getElementById('pdfFrame');

        const smsButton = document.getElementById('smsButton');
        const whatsappButton = document.getElementById('whatsappButton');
        const emailButton = document.getElementById('emailButton');
        const openPdfButton = document.getElementById('openPdfButton');

        sendReportButton.addEventListener('click', async (e) => {
            const loader = e.target.closest(".downloadDiv").querySelector("#loadingOverlay");

            if (!loader) {
                console.error("Loading overlay not found");
                return;
            }

            //saving pdf data into database
            const htmlContent = document.querySelector('.container2').outerHTML;
            const cssContent = document.getElementById('stying').innerHTML;
            const header = document.querySelector('.report-details').outerHTML;
            const footer = document.querySelector('.signed-off-div').outerHTML;
            investigationmargin = countLines();
            try {
                loader.style.display = 'flex';
                e.target.disable = true;
                const response = await fetch(`${BASE_URL}/api/v1/user/adding-pdf-data`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({ labinchargesign: report.showLabIncharge, htmlContent, cssContent, header, footer, reportId: value1, bookingId: report.bookingId, backgroundImageUrl, investigationmargin }),
                });

                if (!response.ok) throw new Error('data not saved');

                // console.log("data added successfully");

            } catch (error) {
                console.error('Error generating PDF:', error);
            }

            try {
                const response = await fetch(`${BASE_URL}/api/v1/user/get-pdf`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({ value1 })
                });
                if (!response.ok) {
                    const errData = await response.json().catch(() => null);
                    const errMsg = errData?.message || 'PDF generation failed';
                    alert(errMsg);
                    throw new Error(errMsg);
                }

                popupModal.style.display = 'block';

                // Create a Blob from the response
                const pdfBlob = await response.blob();

                // Create a URL for the Blob
                const pdfUrl = URL.createObjectURL(pdfBlob);

                // Set the URL in the iframe
                const iframe = document.getElementById('pdfFrame');
                if (iframe) {
                    iframe.src = pdfUrl;
                } else {
                    console.error('Iframe with ID "pdfFrame" not found!');
                }
            } catch (error) {
                console.error('Error generating PDF:', error);
                alert(error?.message || 'Error generating PDF. Please try again.');
                popupModal.style.display = 'none';
            } finally {
                if (loader) loader.style.display = 'none';
                if (e.target) e.target.disabled = false;
            }
        });

        closeButton.addEventListener('click', () => {
            popupModal.style.display = 'none';
        });

        window.addEventListener('click', (event) => {
            if (event.target === popupModal) {
                popupModal.style.display = 'none';
            }
        });

        const setupInputField = (placeholderText, actionCallback) => {
            inputField.style.display = 'flex';
            contactInput.value = "";
            contactInput.placeholder = placeholderText;
            sendButton.onclick = null;
            sendButton.onclick = () => {
                const contact = contactInput.value.trim();
                if (!contact) return alert('Please enter a valid input!');
                actionCallback(contact, iframe.src);
            };
        };

        smsButton.addEventListener('click', () => setupInputField('Enter Phone Number for SMS', sendSMS));
        whatsappButton.addEventListener('click', () => setupInputField('Enter WhatsApp Number', sendWhatsApp));
        emailButton.addEventListener('click', () => setupInputField('Enter Email Address', sendEmail));

        openPdfButton.addEventListener('click', () => {
            window.open(iframe.src, '_blank');
        });
    }


    // Logic to send SMS
    async function sendSMS(phoneNumber, pdfUrl) {

        // If the input is a blob, convert it into a File
        const response = await fetch(pdfUrl);
        const blob = await response.blob(); // Convert blob URL into actual Blob data
        const pdfFile = new File([blob], "report2.pdf", { type: "application/pdf" }); // Create a File object
        // console.log('Phone:', phoneNumber); // Check file details

        const formData = new FormData();
        formData.append('pdf', pdfFile); // `selectedFile` is the file object
        formData.append('phoneNumber', phoneNumber); // `selectedFile` is the file object
        formData.append('message', 'This is your test report from OccuHealth. Thank you for using our services!'); // Example number

        try {
            // Replace this URL with your backend API endpoint for sending SMS
            const response = await fetch(`${BASE_URL}/api/v1/user/send-sms`, {
                method: 'POST',
                body: formData
            });

            if (response.ok) {
                alert('SMS sent successfully!');
            } else {
                alert('Failed to send SMS. Please try again.');
            }
        } catch (error) {
            console.error('Error sending SMS:', error);
            alert('An error occurred while sending the SMS.');
        }
    }

    async function sendWhatsApp(whatsappNumber) {

        if (!whatsappNumber || !/^\d+$/.test(whatsappNumber)) {
            alert("Please enter a valid WhatsApp number without spaces or special characters.");
            return;
        }


        // Encode your custom message
        const message = encodeURIComponent(`Your Lab test report from OccuHealth Click on the link below to download the report\n ${urlWithParam}`);

        // Create WhatsApp link
        const whatsappLink = `https://wa.me/${whatsappNumber}?text=${message}`;

        // Redirect to WhatsApp
        window.open(whatsappLink, "_blank");
    }

    // Logic to send Email
    async function sendEmail(email) {
        try {
            // Replace this URL with your backend API endpoint for sending Emails
            const response = await fetch(`${BASE_URL}/api/v1/user/send-email`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    email,
                    subject: 'Your Test Report from OccuHealth',
                    body: 'This is your test report from OccuHealth. Thank you for using our services!',
                    urlWithParam
                })
            });

            if (response.ok) {
                alert('Email sent successfully!');
            } else {
                alert('Failed to send Email. Please try again.');
            }
        } catch (error) {
            console.error('Error sending Email:', error);
            alert('An error occurred while sending the Email.');
        }
    }

    async function fetchreport(value1) {
        try {
            const response = await fetch(`${BASE_URL}/api/v1/user/ReportData`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({ value1 })
            });

            if (!response.ok) {
                throw new Error("something went wrong")
            }

            // Wait for the response to be parsed as JSON
            return await response.json();

        } catch (error) {
            // console.log(error)
        }
    }

    function getBookingBarcodeList() {
        const booking = JSON.parse(localStorage.getItem('booking')) || {};
        const acceptedbarcode = Array.isArray(booking.acceptedbarcode) ? booking.acceptedbarcode.filter(Boolean) : [];
        const tableBarcodes = Array.isArray(booking.tableData)
            ? booking.tableData.map((item) => item?.barcodeId).filter(Boolean)
            : [];

        return [...new Set([...acceptedbarcode, ...tableBarcodes])];
    }

    function escapeHtml(value) {
        return String(value ?? "")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#39;");
    }

    function stripHtmlToText(value) {
        const temp = document.createElement("div");
        temp.innerHTML = String(value ?? "");
        return (temp.textContent || temp.innerText || "").replace(/\s+/g, " ").trim();
    }

    function normalizeSampleText(value) {
        return String(value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
    }

    function splitSampleTestNames(value) {
        return String(value ?? "")
            .split(",")
            .map((item) => normalizeSampleText(item))
            .filter(Boolean);
    }

    function normalizeDisplayTitle(value) {
        return String(value ?? "").replace(/\s+/g, " ").trim();
    }

    function buildHeaderSampleTypeText(reportData = {}) {
        const sampleTypes = [];
        const seen = new Set();

        const pushSampleType = (sampleTypeValue, barcodeValue = "") => {
            const sampleType = String(sampleTypeValue ?? "").trim();
            const barcodeId = String(barcodeValue ?? "").trim();
            const label = [sampleType, barcodeId ? `(${barcodeId})` : ""].filter(Boolean).join(" ");
            if (!sampleType) {
                return;
            }
            const key = `${sampleType.toLowerCase()}__${barcodeId.toLowerCase()}`;
            if (seen.has(key)) {
                return;
            }
            seen.add(key);
            sampleTypes.push(label || sampleType);
        };

        if (Array.isArray(reportData?.sampleDetails) && reportData.sampleDetails.length) {
            reportData.sampleDetails.forEach((entry) => {
                pushSampleType(entry?.sampleType || entry?.typeOfSample, entry?.barcodeId);
            });
        } else if (Array.isArray(reportData?.CategoryAndTest)) {
            reportData.CategoryAndTest.forEach((section) => {
                (section?.sampleDetails || []).forEach((entry) => {
                    pushSampleType(entry?.sampleType || entry?.typeOfSample, entry?.barcodeId);
                });
            });
        }

        if (!sampleTypes.length) {
            const booking = JSON.parse(localStorage.getItem('booking')) || {};
            (booking.tableData || []).forEach((item) => {
                pushSampleType(item?.typeOfSample, item?.barcodeId || item?.confirmBarcodeId);
            });
        }

        return sampleTypes.join(", ");
    }

    function getCategorySampleDetails(categoryData = {}) {
        const normalizedSectionTests = new Set(
            (categoryData.tests || [])
                .map((test) => normalizeSampleText(stripHtmlToText(test?.testName)))
                .filter(Boolean)
        );

        const booking = JSON.parse(localStorage.getItem('booking')) || {};
        const candidateDetails = Array.isArray(report?.sampleDetails) && report.sampleDetails.length
            ? report.sampleDetails
            : (Array.isArray(booking.tableData) ? booking.tableData : []);

        const sampleDetails = [];
        const seen = new Set();

        candidateDetails.forEach((entry) => {
            const barcodeId = String(entry?.barcodeId ?? "").trim();
            const sampleType = String(entry?.sampleType ?? entry?.typeOfSample ?? "").trim();
            const testNames = Array.isArray(entry?.testNames) && entry.testNames.length
                ? entry.testNames.map((item) => normalizeSampleText(item)).filter(Boolean)
                : splitSampleTestNames(entry?.testName);

            const matchesSection = testNames.some((name) => normalizedSectionTests.has(name));
            if (!matchesSection && Array.isArray(report?.sampleDetails) && report.sampleDetails.length) {
                return;
            }

            if (!barcodeId && !sampleType) {
                return;
            }

            const key = `${barcodeId}__${sampleType}`;
            if (seen.has(key)) {
                return;
            }

            seen.add(key);
            sampleDetails.push({ barcodeId, sampleType, testNames });
        });

        return sampleDetails;
    }

    function buildCategorySampleText(categoryData = {}) {
        return [...new Set(
            getCategorySampleDetails(categoryData)
                .map((item) => item.sampleType)
                .filter(Boolean)
        )].join(", ");
    }

    function buildCategoryHeadingMarkup(categoryData = {}) {
        const categoryText = normalizeDisplayTitle(categoryData?.category);
        const titleText = normalizeDisplayTitle(categoryData?.title);

        const safeCategory = escapeHtml(categoryText);
        const safeTitle = escapeHtml(titleText);

        if (categoryText && titleText && categoryText !== titleText) {
            return `
                <div class="section-heading-main">${safeCategory}</div>
                <div class="section-heading-sub">${safeTitle}</div>
            `;
        }

        return `<div class="section-heading-main">${safeCategory || safeTitle}</div>`;
    }

    function buildMultiParameterTestName(test = {}) {
        return String(normalizeDisplayTitle(test?.Name || stripHtmlToText(test?.testName))).toUpperCase();
    }

    function toTitleCase(value = "") {
        return String(value).toUpperCase();
    }

    function buildParameterDisplayName(param = {}) {
        return normalizeDisplayTitle(param?.Para_name || param?.parameterName || param?.name || "");
    }

    function buildTestRowValue(item = {}) {
        return item?.value ?? item?.result ?? item?.defaultresult ?? "";
    }

    function buildTestRowUnit(item = {}) {
        return item?.unit ?? "";
    }

    function buildTestRowReference(item = {}) {
        return item?.reference ?? item?.text ?? "";
    }

    function pickPrimarySampleDetail(categoryData = {}) {
        const sampleDetails = getCategorySampleDetails(categoryData);

        if (!sampleDetails.length) {
            return null;
        }

        return sampleDetails.reduce((best, current) => {
            const bestCount = Array.isArray(best?.testNames) ? best.testNames.length : 0;
            const currentCount = Array.isArray(current?.testNames) ? current.testNames.length : 0;

            if (currentCount > bestCount) {
                return current;
            }

            return best;
        }, sampleDetails[0]);
    }

    function getReportSampleDetails(reportData = {}) {
        const sampleDetails = [];
        const seen = new Set();
        const booking = JSON.parse(localStorage.getItem('booking')) || {};
        const sections = Array.isArray(reportData?.sampleDetails) && reportData.sampleDetails.length
            ? [{ sampleDetails: reportData.sampleDetails }]
            : (Array.isArray(reportData?.CategoryAndTest) ? reportData.CategoryAndTest : []);

        sections.forEach((section) => {
            (section?.sampleDetails || []).forEach((entry) => {
                const barcodeId = String(entry?.barcodeId ?? "").trim();
                const sampleType = String(entry?.sampleType ?? "").trim();
                const testNames = Array.isArray(entry?.testNames) ? entry.testNames.filter(Boolean) : [];

                if (!barcodeId && !sampleType) {
                    return;
                }

                const key = `${barcodeId}__${sampleType}`;
                if (seen.has(key)) {
                    return;
                }

                seen.add(key);
                sampleDetails.push({ barcodeId, sampleType, testNames });
            });
        });

        if (sampleDetails.length) {
            return sampleDetails;
        }

        const fallbackTableData = Array.isArray(reportData?.tableData) && reportData.tableData.length
            ? reportData.tableData
            : (booking.tableData || []);

        fallbackTableData.forEach((item) => {
            const barcodeId = String(item?.barcodeId ?? "").trim();
            const sampleType = String(item?.typeOfSample ?? "").trim();
            const testNames = splitSampleTestNames(item?.testName);
            const key = `${barcodeId}__${sampleType}`;

            if ((!barcodeId && !sampleType) || seen.has(key)) {
                return;
            }

            seen.add(key);
            sampleDetails.push({ barcodeId, sampleType, testNames });
        });

        return sampleDetails;
    }

    function buildSampleDetailsMarkup(reportData = {}) {
        const sampleDetails = getReportSampleDetails(reportData);

        if (!sampleDetails.length) {
            return "";
        }

        return sampleDetails.map((item) => {
            const label = [item.sampleType, item.barcodeId ? `(${item.barcodeId})` : ""].filter(Boolean).join(" ");
            const tooltip = item.testNames?.length ? item.testNames.join(", ") : label;
            return `
                <span class="sample-chip" title="${escapeHtml(tooltip)}"
                    style="display:inline-flex;align-items:center;gap:6px;padding:4px 8px;border-radius:999px;background:#eef4ff;color:#1a73e8;font-size:12px;font-weight:600;white-space:nowrap;margin:0 6px 6px 0;">
                    ${escapeHtml(label)}
                </span>
            `;
        }).join("");
    }

    function parseSafeDate(dateVal, timeVal) {
        if (!dateVal) return null;
        let y, m, d, hrs = 0, mins = 0;
        if (dateVal instanceof Date) {
            if (isNaN(dateVal.getTime())) return null;
            y = dateVal.getFullYear();
            m = dateVal.getMonth();
            d = dateVal.getDate();
            hrs = dateVal.getHours();
            mins = dateVal.getMinutes();
        } else if (typeof dateVal === 'string') {
            const trimmed = dateVal.trim();
            const dmy = trimmed.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})/);
            const ymd = trimmed.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
            if (dmy) {
                d = parseInt(dmy[1], 10);
                m = parseInt(dmy[2], 10) - 1;
                y = parseInt(dmy[3], 10);
            } else if (ymd) {
                y = parseInt(ymd[1], 10);
                m = parseInt(ymd[2], 10) - 1;
                d = parseInt(ymd[3], 10);
            } else {
                const parsed = new Date(trimmed);
                if (!isNaN(parsed.getTime())) {
                    y = parsed.getFullYear();
                    m = parsed.getMonth();
                    d = parsed.getDate();
                    hrs = parsed.getHours();
                    mins = parsed.getMinutes();
                } else {
                    return null;
                }
            }
            const inlineTime = trimmed.match(/(?:T|\s+)(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?(?:\s*(AM|PM))?/i);
            if (inlineTime) {
                hrs = parseInt(inlineTime[1], 10) || 0;
                mins = parseInt(inlineTime[2], 10) || 0;
                const meridiem = (inlineTime[4] || '').toUpperCase();
                if (meridiem === 'PM' && hrs < 12) hrs += 12;
                if (meridiem === 'AM' && hrs === 12) hrs = 0;
            }
        } else {
            return null;
        }

        if (timeVal) {
            const timeStr = String(timeVal).trim();
            const isPM = /pm/i.test(timeStr);
            const isAM = /am/i.test(timeStr);
            const tm = timeStr.match(/^(\d{1,2}):(\d{1,2})/);
            if (tm) {
                hrs = parseInt(tm[1], 10) || 0;
                mins = parseInt(tm[2], 10) || 0;
                if (isPM && hrs < 12) hrs += 12;
                if (isAM && hrs === 12) hrs = 0;
            }
        }
        return new Date(y, m, d, hrs, mins);
    }

    function formatDateTime(timestamp) {
        const date = (timestamp instanceof Date) ? timestamp : new Date(timestamp);
        if (isNaN(date.getTime())) return '';

        const year = date.getFullYear();
        const month = (date.getMonth() + 1).toString().padStart(2, '0'); // Ensure 2-digit month
        const day = date.getDate().toString().padStart(2, '0');

        let hours = date.getHours();
        const minutes = date.getMinutes().toString().padStart(2, '0');
        const amPm = hours >= 12 ? 'PM' : 'AM';

        hours = (hours % 12 || 12).toString().padStart(2, '0'); // Ensure 2-digit hour format

        return `${day}-${month}-${year} <span>${hours}:${minutes} ${amPm}</span>`;
    }

    function getChronologicalTimestamps(rep) {
        const parseTs = (val) => {
            if (!val) return null;
            if (val instanceof Date) return isNaN(val.getTime()) ? null : val;
            if (typeof val === 'string') {
                const trimmed = val.trim();
                const parts = trimmed.split(/[\sT]+/);
                if (parts.length >= 2 && /^(\d{1,4}[-/]\d{1,2}[-/]\d{1,4})$/.test(parts[0])) {
                    return parseSafeDate(parts[0], parts.slice(1).join(' '));
                }
                const d = new Date(trimmed);
                if (!isNaN(d.getTime())) return d;
                return parseSafeDate(trimmed);
            }
            return null;
        };

        let reg = parseTs(rep?.registeredOn) || parseSafeDate(rep?.date, rep?.time);
        let coll = parseTs(rep?.collectedOn);
        let rec = parseTs(rep?.receivedOn);
        let reported = parseTs(rep?.reportedOn);

        const now = new Date();

        const earliestLater = coll || rec || reported;
        if (earliestLater && reg && reg.getTime() > earliestLater.getTime()) {
            const candidate = new Date(earliestLater.getFullYear(), earliestLater.getMonth(), earliestLater.getDate(), reg.getHours(), reg.getMinutes());
            if (candidate.getTime() <= earliestLater.getTime()) {
                reg = candidate;
            } else {
                reg = new Date(earliestLater.getTime() - 5 * 60 * 1000);
            }
        }

        if (!reg) {
            if (coll) reg = new Date(coll.getTime() - 5 * 60 * 1000);
            else if (rec) reg = new Date(rec.getTime() - 15 * 60 * 1000);
            else if (reported) reg = new Date(reported.getTime() - 45 * 60 * 1000);
            else reg = now;
        }

        if (!coll || coll.getTime() < reg.getTime()) {
            coll = new Date(reg.getTime() + 5 * 60 * 1000);
        }
        if (!rec || rec.getTime() < coll.getTime()) {
            rec = new Date(coll.getTime() + 10 * 60 * 1000);
        }
        if (!reported || reported.getTime() < rec.getTime()) {
            reported = new Date(rec.getTime() + 30 * 60 * 1000);
        }

        return {
            regOn: formatDateTime(reg),
            collOn: formatDateTime(coll),
            recOn: formatDateTime(rec),
            repOn: formatDateTime(reported),
            regDate: reg,
            collDate: coll,
            recDate: rec,
            repDate: reported
        };
    }

    async function populateHeader() {
        document.getElementById("booking-registeration-number").innerText = report.reg_id;
        const headerSampleTypeText = buildHeaderSampleTypeText(report);
        const timestamps = getChronologicalTimestamps(report);

        const patientdetails = document.createElement("div");
        patientdetails.classList.add("report-details-innerDiv2");
        patientdetails.innerHTML = `<div class="left2">
                <div class="infor-div"><div class="tags"><Strong>Patient Name :</strong></div><div class="value"><strong>${report.patientName?.toUpperCase()}</strong></div></div>
                <div class="infor-div forhide"><div class="tags">Lab Name :</div> <div class="value">${report.labName}</div></div>
                <div class="infor-div"><div class="tags">Age / Sex :</div> <div class="value">${report.year} / ${report.gender}</div></div>
                <div class="infor-div"><div class="tags">Referred By :</div> <div class="value">${report.doctorName}</div></div>
                <div class="infor-div"><div class="tags">Reg. no :</div> <div class="value">${report.bookingId}</div></div>
                ${headerSampleTypeText ? `<div class="infor-div" id="sampleTypeDiv"><div class="tags">Sample Type :</div><div class="value">${escapeHtml(headerSampleTypeText)}</div></div>` : ""}
                <div class="infor-div forhide" id="investDiv">
                    <div class="tags">Investigations :</div> 
                        <div class="value">${report.uniquetestArray}</div>
                        </div>
                </div>
            </div>
            <div class="right2">
                <div>
                    <div class="registered-div2">
                        <div class="registeration-tag2">Registered on :</div>
                        <div class="time-div">${timestamps.regOn}</div>
                        </div>
                        <div class="registered-div2 forhide">
                            <div class="registeration-tag2">Collected on :</div>
                            <div class="time-div">${timestamps.collOn}</div>
                        </div>
                    <div class="registered-div2 forhide">
                        <div class="registeration-tag2">Received on :</div>
                        <div class="time-div">${timestamps.recOn}</div>
                    </div>
                    <div class="registered-div2">
                        <div class="registeration-tag2">Reported on :</div>
                        <div class="time-div">${timestamps.repOn}</div>
                    </div>
                    <div class="registered-div2">
                        <div class="registeration-tag2"><strong>Report Status :</strong></div>
                        <div class="time-div"><strong>${report.status}</strong></div>
                    </div>
                </div>
            </div>`;

        document.querySelector(".report-details").appendChild(patientdetails);
    }
    // console.log(`this is report.time ${new Date(report.date).toISOString().split('T')[0]}T${report.time}`, "this is receivedOn:", report.receivedOn);

    await populateHeader();

    async function barcodegenerator() {
        const booking = JSON.parse(localStorage.getItem('booking')) || {};
        const barcodeList = getBookingBarcodeList();
        const barcodeNumber = barcodeList[0] || booking.bookingId || report.bookingId;

        if (!barcodeNumber) {
            console.warn("Barcode source not available for reportFormat");
            return;
        }

        try {
            const response = await fetch(`${BASE_URL}/api/v1/user/generate-barcode?nonumber=false`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({ number: barcodeNumber }),
            });

            if (response.ok) {
                const data = await response.json();
                document.getElementById("barcodeImage").src = data.barcode; // Display the barcode image
            } else {
                alert("Failed to generate barcode!");
            }
        } catch (error) {
            console.error("Error generating barcode:", error);
            alert("An error occurred. Please try again.");
        }
    }

    barcodegenerator();

    const storedPrintSettings = (() => {
        try {
            return JSON.parse(localStorage.getItem("printSettings") || "{}");
        } catch {
            return {};
        }
    })();
    const reportPrintSettings = report?.printSettings || {};
    const activePrintSettings = { ...storedPrintSettings, ...reportPrintSettings };
    const highlightAbnormalResults = Boolean(activePrintSettings.HLinred);
    const boldAbnormalRows = activePrintSettings.BoldRow ?? true;

    async function generateSectionBarcode(barcodeNumber, imageId, labelId) {
        if (!barcodeNumber) {
            const label = document.getElementById(labelId);
            if (label) {
                label.textContent = "";
            }
            return;
        }

        try {
            const response = await fetch(`${BASE_URL}/api/v1/user/generate-barcode?nonumber=false`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ number: barcodeNumber }),
            });

            if (!response.ok) {
                return;
            }

            const data = await response.json();
            const barcodeImage = document.getElementById(imageId);
            const barcodeLabel = document.getElementById(labelId);

            if (barcodeImage) {
                barcodeImage.src = data.barcode;
                barcodeImage.style.display = 'block';
            }

            if (barcodeLabel) {
                barcodeLabel.textContent = barcodeNumber;
            }
        } catch (error) {
            console.error("Error generating section barcode:", error);
        }
    }


    function getAbnormalResultState(test = {}) {
        const stripHtmlToText = (value) => {
            const temp = document.createElement("div");
            temp.innerHTML = String(value ?? "");
            return (temp.textContent || temp.innerText || "").replace(/\s+/g, " ").trim();
        };

        const reference = stripHtmlToText(test?.reference ?? test?.text ?? "");
        const rawValue = stripHtmlToText(test?.value ?? test?.result ?? test?.defaultresult ?? "");

        if (!reference || !rawValue) {
            return { isAbnormal: false, suffix: "" };
        }

        const normalizedReference = reference.toLowerCase();
        const normalizedValue = rawValue.toLowerCase();
        const numericValue = parseFloat(rawValue.replace(/,/g, ""));
        const rangeMatch = reference.match(/^\s*(-?\d*\.?\d+)\s*-\s*(-?\d*\.?\d+)\s*$/);

        if (rangeMatch && !Number.isNaN(numericValue)) {
            const lower = parseFloat(rangeMatch[1]);
            const upper = parseFloat(rangeMatch[2]);

            if (!Number.isNaN(lower) && !Number.isNaN(upper)) {
                if (numericValue < lower) {
                    return { isAbnormal: true, suffix: "L" };
                }

                if (numericValue > upper) {
                    return { isAbnormal: true, suffix: "H" };
                }
            }
        }

        if (normalizedReference.includes("positive") && !normalizedValue.includes("positive")) {
            return { isAbnormal: true, suffix: "" };
        }

        if (normalizedReference.includes("negative") && !normalizedValue.includes("negative")) {
            return { isAbnormal: true, suffix: "" };
        }

        if (normalizedValue.includes("positive") || normalizedValue.includes("abnormal")) {
            return { isAbnormal: true, suffix: "" };
        }

        return { isAbnormal: false, suffix: "" };
    }

    function applyAbnormalStyles(cell, isAbnormal) {
        if (!cell) return;

        const row = cell.closest("tr");
        if (row) {
            const shouldBold = isAbnormal && boldAbnormalRows;
            row.style.fontWeight = shouldBold ? "700" : "";
            if (shouldBold) {
                row.classList.add("BoldRow");
            } else {
                row.classList.remove("BoldRow");
            }
        }

        const shouldColor = isAbnormal && highlightAbnormalResults;
        if (shouldColor) {
            cell.style.color = "#b71c1c";
        } else {
            cell.style.color = "#000";
        }
    }

    async function renderData(data) {
        const container = document.getElementById("tables-container");
        container.innerHTML = "";
        const barcodeTasks = [];

        data.CategoryAndTest.forEach((categoryData, index) => {
            const section = document.createElement("div");
            section.className = "section";
            if (data.categorizedPDF && index > 0) {
                section.classList.add("page-break");
            }

            const table = document.createElement("table");
            table.className = "test-table";

            // ✅ Table header with proper class for styling
            const thead = document.createElement("thead");
            thead.innerHTML = `
            <tr>
                <th class="deletion"></th>
                <th>Test Name</th>
                <th class="valuecell">Value</th>
                <th>Unit</th>
                <th>Reference</th>
            </tr>
        `;
            table.appendChild(thead);

            const tbody = document.createElement("tbody");

            const headingRow = document.createElement("tr");
            headingRow.className = "section-heading-row";
            headingRow.innerHTML = `
                <td colspan="5" class="section-heading-cell">
                    <div class="section-heading-wrap">
                        <div class="section-heading-text">${buildCategoryHeadingMarkup(categoryData)}</div>
                        <span class="delete-btn section-delete-btn" title="Delete Pannel">
                            <i class="fa-sharp fa-solid fa-xmark"></i>
                        </span>
                    </div>
                </td>
            `;
            tbody.appendChild(headingRow);
            headingRow.querySelector(".section-delete-btn")?.addEventListener("click", () => {
                section.remove();
            });

            const renderTestEntry = (test, rowIndex) => {
                if (test?.isInterpretation) {
                    const interpretationRow = document.createElement("tr");
                    interpretationRow.classList.add("multi-test-row");
                    const interpretationCellEmpty = document.createElement("td");
                    interpretationCellEmpty.classList.add("wrong");

                    const interpretationCell = document.createElement("td");
                    interpretationCell.colSpan = 4;
                    interpretationCell.className = "details-row";
                    interpretationCell.style.paddingLeft = "0";
                    interpretationCell.style.marginLeft = "0";
                    interpretationCell.style.textIndent = "0";
                    interpretationCell.innerHTML = `<div class="interpretation"><p style="font-weight: bold;">Interpretation</p><div class="documented-content" style="margin: 0; padding: 0;">${cleanDocumentedHtml(test.details || "")}</div></div>`;

                    interpretationRow.appendChild(interpretationCellEmpty);
                    interpretationRow.appendChild(interpretationCell);
                    tbody.appendChild(interpretationRow);
                    return;
                }

                const hasMultipleParameters = Array.isArray(test?.parameters) && test.parameters.length > 1;

                if (hasMultipleParameters) {
                    const parentRow = document.createElement("tr");

                    if (test.pagebreak) {
                        parentRow.classList.add("page-break");
                    }
                    parentRow.classList.add("multi-test-row"); // Keep this class for other styling
                    parentRow.innerHTML = `
                        <td class="wrong">
                            <span class="delete-row-icon" title="Delete Row">
                                <i class="fa-sharp fa-solid fa-xmark"></i>
                            </span>
                        </td>
                        <td class="test-name">
                            <span class="multi-test-name" style="font-weight: 700 !important; text-decoration: underline !important; display: inline-block;">${escapeHtml(buildMultiParameterTestName(test))}</span>
                        </td>
                        <td></td>
                        <td></td>
                        <td></td>
                    `;
                    tbody.appendChild(parentRow);

                    test.parameters.forEach((param, paramIndex) => {
                        const paramRow = document.createElement("tr");
                        paramRow.classList.add("multi-test-row"); // ✅ Remove padding/indentation

                        if (param?.pagebreak) {
                            paramRow.classList.add("page-break");
                        }

                        const { isAbnormal: isParamAbnormal, suffix: paramSuffix } = getAbnormalResultState(param);
                        const isPrimaryParameter = paramIndex === 0;
                        const renderedParameterName = escapeHtml(String(buildParameterDisplayName(param)).toUpperCase());

                        paramRow.innerHTML = ` 
                            <td class="wrong">
                                <span class="delete-row-icon" title="Delete Row">
                                    <i class="fa-sharp fa-solid fa-xmark"></i>
                                </span>
                            </td>
                            <td class="test-name">
                                <div class="parameter-name${isPrimaryParameter ? " primary-parameter-name" : ""}" style="text-indent: 0 !important;">${renderedParameterName}</div>
                            </td>
                            <td class="high-low${highlightAbnormalResults && isParamAbnormal ? " abnormal-result" : ""}">
                                <div class="HL"><span>${paramSuffix}</span></div>
                                <span>${escapeHtml(buildTestRowValue(param))}</span>
                            </td>
                            <td>${escapeHtml(buildTestRowUnit(param))}</td>
                            <td>${escapeHtml(buildTestRowReference(param))}</td>
                        `;
                        const paramAbnormalCell = paramRow.querySelector(".high-low");
                        if (paramAbnormalCell) {
                            applyAbnormalStyles(paramAbnormalCell, isParamAbnormal);
                        }
                        tbody.appendChild(paramRow);
                    });

                    // ✅ Render Remark for multi-parameter test (No extra indentation, aligned left)
                    if (test.remark) {
                        // Removed multi-test-row class as it was causing issues with alignment for remarks/details
                        const remarkRow = document.createElement("tr");
                        remarkRow.classList.add("multi-test-row");
                        const remarkCellEmpty = document.createElement("td");
                        remarkCellEmpty.classList.add("wrong");

                        const remarkCell = document.createElement("td");
                        remarkCell.colSpan = 4;
                        remarkCell.className = "remark-row";
                        remarkCell.style.paddingLeft = "0";
                        remarkCell.style.marginLeft = "0";
                        remarkCell.style.textIndent = "0";
                        remarkCell.innerHTML = `Remark: ${test.remark}`; // No div/span to avoid 55% margin-left

                        remarkRow.appendChild(remarkCellEmpty);
                        remarkRow.appendChild(remarkCell);
                        tbody.appendChild(remarkRow);
                    }

                    // ✅ Render Details for multi-parameter test (No extra indentation, aligned left)
                    if (test.details) {
                        // Removed multi-test-row class as it was causing issues with alignment for remarks/details
                        const detailsRow = document.createElement("tr");
                        detailsRow.classList.add("multi-test-row");
                        const detailsCellEmpty = document.createElement("td");
                        detailsCellEmpty.classList.add("wrong");

                        const detailsCell = document.createElement("td");
                        detailsCell.colSpan = 4;
                        detailsCell.className = "details-row";
                        detailsCell.style.paddingLeft = "0";
                        detailsCell.style.marginLeft = "0";
                        detailsCell.style.textIndent = "0";
                        detailsCell.innerHTML = `<div class="documented-content" style="margin: 0; padding: 0;">${cleanDocumentedHtml(test.details)}</div>`;

                        detailsRow.appendChild(detailsCellEmpty);
                        detailsRow.appendChild(detailsCell);
                        tbody.appendChild(detailsRow);
                    }

                    return;
                }

                let testRow;

                if (test.testName) {
                    testRow = document.createElement("tr");
                    const rawTestName = String(test?.testName ?? "");
                    const isParameterRow = Boolean(test?.isParameter) || /id=(["'])parameters\1/.test(rawTestName);
                    const isMultiHeaderRow = Boolean(test?.isMultiHeader) || (!isParameterRow && !!rawTestName && !test?.value && !test?.unit && !test?.reference);

                    if (isMultiHeaderRow || isParameterRow) {
                        testRow.classList.add("multi-test-row");
                    }

                    if (test.pagebreak) {
                        testRow.classList.add('page-break');
                    }

                    const { isAbnormal, suffix: testNameSuffix } = getAbnormalResultState(test);

                    // ✅ Style only the multi-parameter parent test name
                    const renderedTestName = rawTestName
                        ? (isMultiHeaderRow
                            ? escapeHtml(String(stripHtmlToText(rawTestName)).toUpperCase())
                            : rawTestName)
                        : "";

                    // ✅ FIXED: Documented test with proper colspan
                    if (test.isDocumented) {
                        testRow.innerHTML = `
                    <td class="wrong">
                        <span class="delete-row-icon" title="Delete Row">
                            <i class="fa-sharp fa-solid fa-xmark"></i>
                        </span>
                    </td>
                    <td colspan="4" style="padding: 0; border: none;">
                        <div class="documented-content">
                            ${isMultiHeaderRow
                                ? `<div class="test-name multi-test-name" style="font-weight: 700 !important; text-decoration: underline !important;">${renderedTestName || ""}</div>`
                                : cleanDocumentedHtml(renderedTestName || "")}
                        </div>
                    </td>
                `;
                    } else {
                        // ✅ Regular test row
                        testRow.innerHTML = `
                    <td class="wrong">
                        <span class="delete-row-icon" title="Delete Row">
                            <i class="fa-sharp fa-solid fa-xmark"></i>
                        </span> 
                    </td>
                    ${isMultiHeaderRow
                        ? `<td class="test-name"><span class="multi-test-name" style="font-weight: 700 !important; text-decoration: underline !important;">${renderedTestName || ""}</span></td>`
                        : `<td class="test-name">${renderedTestName || ""}</td>`}
                    <td class="high-low${highlightAbnormalResults && isAbnormal ? " abnormal-result" : ""}">
                        <div class="HL"><span>${testNameSuffix}</span></div>
                        <span>${test.value || ""}</span>
                    </td>
                    <td>${test.unit || ""}</td>
                    <td>${test.reference || ""}</td>
                `;
                    }

                    const abnormalCell = testRow.querySelector(".high-low");
                    if (abnormalCell) {
                        applyAbnormalStyles(abnormalCell, isAbnormal);
                    }

                    tbody.appendChild(testRow);
                }


                // ✅ Remark row
                if (test.remark) {
                    const remarkRow = document.createElement("tr");
                    const remarkCellEmpty = document.createElement("td");
                    remarkCellEmpty.classList.add("wrong");

                    const remarkCell = document.createElement("td");
                    remarkCell.colSpan = 4;
                    remarkCell.className = "remark-row";
                    remarkCell.innerHTML = `<div>Remark:</div> <span>${test.remark}</span>`;

                    remarkRow.appendChild(remarkCellEmpty);
                    remarkRow.appendChild(remarkCell);
                    tbody.appendChild(remarkRow);
                }

                // ✅ FIXED: Details row (can contain CKEditor content)
                if (test.details) {
                    const detailsRow = document.createElement("tr");

                    const detailsCellEmpty = document.createElement("td");
                    detailsCellEmpty.classList.add("wrong");

                    const detailsCell = document.createElement("td");
                    detailsCell.colSpan = 4;
                    detailsCell.className = "details-row";

                    // ✅ Wrap details in documented-content div for proper isolation
                    detailsCell.innerHTML = `
        <div class="documented-content">
            ${cleanDocumentedHtml(test.details)}
        </div>
    `;

                    detailsRow.appendChild(detailsCellEmpty);
                    detailsRow.appendChild(detailsCell);

                    // ✅ Remove any unwanted spacing/margins
                    detailsRow.style.margin = "0";
                    detailsRow.style.padding = "0";

                    tbody.appendChild(detailsRow);
                }

                // Delete functionality
                const deleteIcon = testRow?.querySelector(".delete-row-icon");
                if (deleteIcon) {
                    deleteIcon.addEventListener("click", () => {
                        const currentRow = deleteIcon.closest("tr");
                        let nextRow = currentRow.nextElementSibling;

                        if (nextRow && nextRow.querySelector(".remark-row")) {
                            nextRow.remove();
                            nextRow = currentRow.nextElementSibling;
                        }
                        if (nextRow && nextRow.querySelector(".details-row")) {
                            nextRow.remove();
                        }

                        currentRow.remove();
                    });
                }
            };

            categoryData.tests.forEach((test, rowIndex) => {
                const entryRowStart = tbody.children.length;
                renderTestEntry(test, rowIndex);
                // Page break ticked on Enter Result (test, remark or details
                // row): the first row this entry rendered starts a new page.
                if (test?.pagebreak && tbody.children[entryRowStart]) {
                    tbody.children[entryRowStart].classList.add('page-break');
                }
            });

            // ✅ FIXED: Table-level advice, notes, remarks (can contain CKEditor content)
            if (categoryData.advice) {
                const adviceRow = document.createElement("tr");
                const adviceCellEmpty = document.createElement("td");
                adviceCellEmpty.classList.add("wrong");

                const adviceCell = document.createElement("td");
                adviceCell.colSpan = 4;
                adviceCell.className = "advice";
                adviceCell.innerHTML = `
                <div>Advice:</div> 
                <span class="documented-content">${categoryData.advice}</span>
            `;

                adviceRow.appendChild(adviceCellEmpty);
                adviceRow.appendChild(adviceCell);
                tbody.appendChild(adviceRow);
            }

            if (categoryData.notes) {
                const notesRow = document.createElement("tr");
                const notesCellEmpty = document.createElement("td");
                notesCellEmpty.classList.add("wrong");

                const notesCell = document.createElement("td");
                notesCell.colSpan = 4;
                notesCell.className = "notes";
                notesCell.innerHTML = `
                <div>Notes:</div> 
                <span class="documented-content">${categoryData.notes}</span>
            `;

                notesRow.appendChild(notesCellEmpty);
                notesRow.appendChild(notesCell);
                tbody.appendChild(notesRow);
            }

            if (categoryData.remarks) {
                const remarksRow = document.createElement("tr");
                const remarksCellEmpty = document.createElement("td");
                remarksCellEmpty.classList.add("wrong");

                const remarksCell = document.createElement("td");
                remarksCell.colSpan = 4;
                remarksCell.className = "remarks";
                remarksCell.innerHTML = `
                <div>Remarks:</div> 
                <span class="documented-content">${categoryData.remarks}</span>
            `;

                remarksRow.appendChild(remarksCellEmpty);
                remarksRow.appendChild(remarksCell);
                tbody.appendChild(remarksRow);
            }

            table.appendChild(tbody);

            // ✅ FIXED: Interpretation (can contain CKEditor content)
            const hasDocTest = Array.isArray(categoryData.tests) && categoryData.tests.some(t => t.isDocumented);
            const isDupe = hasDocTest && categoryData.tests.some(t => {
                if (!t.isDocumented) return false;
                const docText = stripHtmlToText(t.testName || '');
                const interpText = stripHtmlToText(categoryData.interpretation);
                return docText && interpText && (docText === interpText || (interpText.length > 20 && (docText.includes(interpText) || interpText.includes(docText))));
            });

            if (categoryData.interpretation && !isDupe) {
                const interpretationRow = document.createElement("tr");
                const interpretationCellEmpty = document.createElement("td");
                interpretationCellEmpty.classList.add("wrong");

                const interpretationCell = document.createElement("td");
                interpretationCell.colSpan = 4;

                const interpretation = document.createElement("div");
                interpretation.className = "interpretation";
                interpretation.innerHTML = `
                <p style="font-weight: bold;">Interpretation</p> 
                <div class="documented-content">${cleanDocumentedHtml(categoryData.interpretation)}</div>
            `;

                interpretationCell.appendChild(interpretation);
                interpretationRow.appendChild(interpretationCellEmpty);
                interpretationRow.appendChild(interpretationCell);
                tbody.appendChild(interpretationRow);
            }

            section.appendChild(table);

            container.appendChild(section);
        });

        // Additional details
        if (data.MoreDetails) {
            const MoreDetails = document.createElement("div");
            MoreDetails.className = "moreDetails";
            MoreDetails.innerHTML = `
            <span>Additional Findings :-</span><br> 
            <div class="documented-content">${cleanDocumentedHtml(data.MoreDetails)}</div>
        `;
            container.appendChild(MoreDetails);
        }

        await Promise.all(barcodeTasks);
    }


    // Call the function to render the data
    await renderData(report);

    async function fetchTemplateImages() {
        try {
            const response = await fetch(`${BASE_URL}/api/v1/user/templates`, { method: "POST" }); // Update URL as per your backend
            const data = await response.json();

            if (data.urls && Array.isArray(data.urls)) {
                const imageurl = data.urls[0].template;
                return imageurl;
            } else {
                console.error('No URLs found:', data);
            }
        } catch (error) {
            console.error('Error fetching template images:', error);
        }
    };

    // await convertAllImagesToBase64();
    await signoffdivfunction();
    setupReportFormatKeyboardFlow();
    downloadpdffunction();

    async function signoffdivfunction() {
        if (report.signOff) {
            // Select all buttons with the class 'click'
            const targetButtons = document.querySelectorAll(".click");

            // Remove the 'sign' class from each button
            targetButtons.forEach(button => {
                if (button.classList.contains("sign")) {
                    button.classList.remove("sign");
                }
            });
        }

        document.getElementById("signOff").addEventListener("click", async function (e) {

            const loader = e.target.closest(".downloadDiv").querySelector("#loadingOverlay");

            if (!loader) {
                console.error("Loading overlay not found");
                return;
            }

            loader.style.display = 'flex';
            e.target.disable = true;

            // Select all target buttons
            const targetButtons = document.querySelectorAll(".click");

            // Toggle class for each target button
            targetButtons.forEach(button => {
                button.classList.toggle("sign");
            });
            //saving pdf data into database
            const htmlContent = document.querySelector('.container2').outerHTML;
            const cssContent = document.getElementById('stying').innerHTML;
            const header = document.querySelector('.report-details').outerHTML;
            const footer = document.querySelector('.signed-off-div').outerHTML;
            investigationmargin = countLines();
            // Check if any button has the 'sign' class
            const anyButtonHasSign = Array.from(targetButtons).some(button => button.classList.contains('sign'));
            let signoff

            if (anyButtonHasSign) {
                signoff = false;
            } else {
                signoff = true;
            }

            try {
                const response = await fetch(`${BASE_URL}/api/v1/user/editReportsignofffield`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({ value1, signoff }),
                });

                if (!response.ok) throw new Error('signoff field no updated');

            } catch (error) {
                console.error('Error generating PDF:', error);
            }

            try {
                const response = await fetch(`${BASE_URL}/api/v1/user/adding-pdf-data`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({ labinchargesign: report.showLabIncharge, htmlContent, cssContent, header, footer, reportId: value1, bookingId: report.bookingId, backgroundImageUrl, investigationmargin, bookingId: report.bookingId, isdocumented: report.isDocumented, format: user.pdfFormat }),
                });

                if (!response.ok) throw new Error('data not saved');

                await updatebookingisreportreadyfield(report.bookingId);

            } catch (error) {
                console.error('Error generating PDF:', error);
            } finally {
                loader.style.display = 'none';
                e.target.disable = false;
            }
        });
    }

    function setupReportFormatKeyboardFlow() {
        const signOffButton = document.getElementById("signOff");

        if (!signOffButton) {
            return;
        }

        const isTypingField = (element) => {
            if (!element) return false;
            const tagName = String(element.tagName || "").toUpperCase();
            return tagName === "INPUT" || tagName === "TEXTAREA" || tagName === "SELECT" || element.isContentEditable;
        };

        document.addEventListener("keydown", (event) => {
            if (event.key !== "Enter" || event.repeat) {
                return;
            }

            const activeElement = document.activeElement;
            if (isTypingField(activeElement)) {
                return;
            }

            const activeTag = String(activeElement?.tagName || "").toUpperCase();
            if (activeTag === "BUTTON" || activeTag === "A") {
                return;
            }

            event.preventDefault();
            signOffButton.focus();
            signOffButton.click();
        });
    }

    async function updatebookingisreportreadyfield(bookingid) {
        try {
            const response = await fetch(`${BASE_URL}/api/v1/user/CompleteBookingcontroller`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ bookingid }),
            });
            if (!response.ok) {
                // console.log("status not updated");
            }

        } catch (error) {
            // console.log(error)
        }
    }

    async function fetchLabSignAndSetInputs() {
        try {
            // Send a POST request to the API with value1 in the request body
            const response = await fetch(`/api/v1/user/getDoctorsSign`);

            // Check if the response is okay
            if (!response.ok) {
                // console.log('Failed to fetch data from API');
            }

            // Parse the response JSON
            const data = await response.json();

            if (data) {
                return {
                    labinchargeinfo: data.labinchargeinfo,
                    sign: data.labinchargesign
                };
            }
            return {
                labinchargeinfo: null,
                sign: null
            };

        } catch (error) {
            console.error('Error fetching data and setting inputs:', error.message);
        }
    };

    // -----------------------------------new pdf generator--------------------------------------
    async function downloadpdffunction({ labinchargesign = null, checkBox = false, labinchargeinfo = "",
        backgroundImageUrl = null, headermargin, footermargin, marginRight, marginLeft,
        labinchargesignurl = null, selectedFontSize, RowSpacing, HighLow, HLinred: HLinred,
        BoldRow, showInvest, DownloadPdf = true } = {}) {
        document.getElementById('downloadPDF').addEventListener('click', async (e) => {
            const loader = e.target.closest(".downloadDiv").querySelector("#loadingOverlay");

            if (!loader) {
                console.error("Loading overlay not found");
                return;
            }

            loader.style.display = 'flex';
            e.target.disable = true;


            //saving pdf data into database
            const htmlContent = document.querySelector('.container2').outerHTML;
            const cssContent = document.getElementById('stying').innerHTML;
            const header = document.querySelector('.report-details').outerHTML;
            const footer = document.querySelector('.signed-off-div').outerHTML;
            investigationmargin = countLines();
            try {
                const response = await fetch(`${BASE_URL}/api/v1/user/adding-pdf-data`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({ labinchargesign: report.showLabIncharge, htmlContent, cssContent, header, footer, reportId: value1, bookingId: report.bookingId, backgroundImageUrl, investigationmargin, format: user.pdfFormat }),
                });

                if (!response.ok) throw new Error('data not saved');

                // console.log("labinchargesign edited successfully");

            } catch (error) {
                console.error('Error generating PDF:', error);
            }

            try {
                const response = await fetch(`${BASE_URL}/api/v1/user/get-pdf`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({
                        value1, labinchargesign, checkBox, backgroundImageUrl,
                        headermargin, footermargin, marginRight, marginLeft, labinchargeinfo: labinchargeinfo,
                        labinchargesignurl: sign, selectedFontSize, RowSpacing, HighLow, HLinred,
                        BoldRow, showInvest, DownloadPdf, format: user.pdfFormat

                    }),
                });

                if (!response.ok) {
                    const errData = await response.json().catch(() => null);
                    const errMsg = errData?.message || 'PDF generation failed';
                    alert(errMsg);
                    throw new Error(errMsg);
                }

                // Creating blob from response
                const pdfBlob = await response.blob();

                // Creating a download link for the PDF
                const link = document.createElement('a');
                link.href = window.URL.createObjectURL(pdfBlob);
                link.download = `${report.patientName}.pdf`;
                link.click();
                window.open(link);

                await updatebookingisreportreadyfield(report.bookingId);

            } catch (error) {
                console.error('Error generating PDF:', error);
            } finally {
                loader.style.display = 'none';
                e.target.disable = false;
            }
        });
    }

    // Function to Print a Specific Area
    document.getElementById('BrowserPrint').addEventListener('click', function () {
        // Select the area to print
        const printArea = document.getElementById('container').innerHTML;
        const styling = document.querySelector('style').innerHTML;

        // Create a new window for printing
        const printWindow = window.open('', '_blank');
        var auditBid = (typeof report !== 'undefined' && report && report.bookingId) || localStorage.getItem('bookingId') || '';
        if (auditBid) {
            try {
                if (window.ReportPrintAudit && typeof window.ReportPrintAudit.record === 'function') {
                    window.ReportPrintAudit.record(auditBid, 'PRINT', { reportId: typeof value1 !== 'undefined' ? value1 : null });
                } else {
                    fetch((window.BASE_URL || '') + '/api/v1/user/print-audit', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        credentials: 'same-origin',
                        body: JSON.stringify({ bookingId: auditBid, action: 'PRINT', reportId: typeof value1 !== 'undefined' ? value1 : null })
                    }).catch(function () {});
                }
            } catch (auditErr) { /* ignore */ }
        }
        printWindow.document.open();
        printWindow.document.write(`
            <html>
            <head>
                <title>Print Report</title>
                <style>
                    ${styling}
                    body { font-family: "Arial", "Helvetica Neue", Helvetica, sans-serif; margin: 20px; }
                    .container { width: 100%; }
                    .header { text-align: center; }
                    .barcode-div { margin-top: 20px; text-align: center; }
                </style>
            </head>
            <body onload="window.print(); window.close();">
                ${printArea}
            </body>
            </html>
        `);
        printWindow.document.close();
    });


    await sendReport();
    if (downloadPdfDiv) downloadPdfDiv.style.display = 'flex';

    function hidecontent() {
        if (user.showprintsetting === false) {
            document.getElementById('printsettingbutton').style.display = "none";
        }
        if (user.tenantId.modelType === "1layer") {
            const style = document.getElementById("stying");
            style.textContent += `
            @media print {
            .barcode-div2 {
                top: 6%;
            }
            }
            `;
            const contents = document.querySelectorAll('.forhide');
            contents.forEach(elem => {
                elem.style.display = "none";
            })
        }
    }
    hidecontent();
})();
