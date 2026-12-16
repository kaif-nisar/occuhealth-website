
(async function () {
    const downloadPdfDiv = document.querySelector('.download-pdf-div');
    if (downloadPdfDiv) downloadPdfDiv.style.display = 'none';

    const urlParams = await new URLSearchParams(window.location.search);
    let value1 = await urlParams.get('value1');
    let report = await fetchreport();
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
        const hdr = document.querySelector('.header') || document.querySelector('.container2') || document.body;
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
    localStorage.setItem('bookingId', report.bookingId);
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
            const match = st.match(/width\s*:\s*(\d+(?:\.\d+)?)\s*px/i);
            if (match && parseFloat(match[1]) > 600) {
                st = st.replace(/width\s*:\s*\d+(?:\.\d+)?\s*px;?/gi, 'width:auto;');
                cell.setAttribute('style', st);
            }
            const w = parseFloat(cell.getAttribute('width') || '');
            if (!isNaN(w) && w > 600) cell.removeAttribute('width');
        });

        temp.querySelectorAll('img').forEach((img) => {
            let st = img.getAttribute('style') || '';
            st = st.replace(/width\s*:\s*\d{3,}px;?/gi, '');
            img.setAttribute('style', (st ? st + ';' : '') + 'max-width:100% !important;height:auto !important;object-fit:contain !important;display:block !important;margin:4px auto !important;');
            const w = parseFloat(img.getAttribute('width') || '');
            if (!isNaN(w) && w > 600) {
                img.removeAttribute('width');
                img.removeAttribute('height');
            }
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
            div.innerHTML = `            <div class="left-sign" style="display: ${doctorsdata.showfirstdoctorsign ? 'block' : 'none'};">
                <img src="${doctorsdata.firstdoctorsign || ""}" width="100" height="40" /><br>
                <div class="textspan">${doctorsdata.firstdoctorsigninfo}</div>
            </div>
            <div class="left-sign" style="display: ${doctorsdata.showlabinchargesign ? 'block' : 'none'};">
                <img src="${doctorsdata.labinchargesign || ""}" width="100" height="40" /><br>
                <div class="textspan">${doctorsdata.labinchargeinfo}</div>
            </div>
            <div class="right-sign" style="display: ${doctorsdata.showseconddoctorsign ? 'block' : 'none'};">
                <img src="${doctorsdata.seconddoctorsign || ""}" width="100" height="40" /><br>
                <div class="textspan">${doctorsdata.seconddoctorsigninfo}</div>
            </div>`;
            signoffdiv.appendChild(div);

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
        const button = document.getElementById('button');

        try {
            const response = await fetch(`/api/v1/user/generate-qr`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ link: urlWithParam }),
            });

            if (!response.ok) throw new Error('Failed to generate QR code.');

            const data = await response.json();

            const qrCodeImage = document.getElementById('qrimg');
            qrCodeImage.src = data.qrCode;
            qrCodeImage.style.display = 'block';
        } catch (error) {
            console.error('Error:', error);
            alert('Failed to generate QR code.');
        }
    }

    // ==============================second sending code================================

    document.getElementById('PDFsettinganchr').addEventListener('click', async (event) => {
        event.preventDefault();
        // Collecting the required data
        const htmlContent = document.querySelector('.container2').outerHTML;
        const cssContent = document.getElementById('stying').innerHTML;
        const header = document.querySelector('.report-details').outerHTML;
        const footer = document.querySelector('.signed-off-div').outerHTML;
        const investigationmargin = countLines();
        // console.log("investigationmargin:", investigationmargin);

        try {
            // Sending data to the backend
            const response = await fetch(`/api/v1/user/adding-pdf-data`, {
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
                    investigationmargin
                }),
            });

            if (!response.ok) throw new Error('Data not saved');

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
            const investigationmargin = countLines();

            try {
                loader.style.display = 'flex';
                e.target.disable = true;
                const response = await fetch(`/api/v1/user/adding-pdf-data`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({
                        labinchargesign: report.showLabIncharge, htmlContent, cssContent, header,
                        footer, reportId: value1, bookingId: report.bookingId, backgroundImageUrl, investigationmargin
                    }),
                });

                if (!response.ok) throw new Error('data not saved');

                // console.log("data added successfully");

            } catch (error) {
                console.error('Error generating PDF:', error);
            }

            try {
                const response = await fetch(`/api/v1/user/get-pdf`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({ value1, bookingId: report.bookingId }),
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

        const formData = new FormData();
        formData.append('pdf', pdfFile); // `selectedFile` is the file object
        formData.append('phoneNumber', phoneNumber); // `selectedFile` is the file object
        formData.append('message', 'This is your test report from OccuHealth. Thank you for using our services!'); // Example number

        try {
            // Replace this URL with your backend API endpoint for sending SMS
            const response = await fetch(`/api/v1/user/send-sms`, {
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
            const response = await fetch(`/api/v1/user/send-email`, {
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

    async function fetchreport() {
        try {
            const response = await fetch(`/api/v1/user/ReportData`, {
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
        // console.log("localstorage:", localStorage)
        const booking = JSON.parse(localStorage.getItem('booking'));
        const timestamps = getChronologicalTimestamps(report);

        const patientdetails = document.createElement("div");
        patientdetails.classList.add("report-details-innerDiv2");
        patientdetails.innerHTML = `<div class="format1left2">
                <div class="format1-infor-div fixedheightdiv"><div class="format1-tags"><strong>Patient Name:</strong></div><div class="value"><strong>${report.patientName}</strong></div></div>
                <div class="format1-infor-div fixedheightdiv"><div class="format1-tags"><strong>Age / Sex:</strong></div> <div class="value"><strong>${report.year} / ${report.gender}</strong></div></div>
                <div class="format1-infor-div fixedheightdiv"><div class="format1-tags"><strong>Referred By:</strong></div> <div class="value"><strong>${report.doctorName}</strong></div></div>
                <div class="format1-infor-div fixedheightdiv"><div class="format1-tags"><strong>Reg. no:</strong></div> <div class="value"><strong>${report.bookingId}</strong></div></div>
                <div class="format1-infor-div forhide fixedheightdiv"><div class="format1-tags"><strong>Lab Name:</strong></div> <div class="value"><strong>${report.labName}</strong></div></div>
                <div class="format1-infor-div forhide" id="investDiv"><div class="format1-tags"><strong>Investigations:</strong></div> <div class="value"><span id="investigationarray">
                ${report?.uniquetestArray} </span></div></div>
            </div>
            <div class="format1-right2">
                <div>
                    <div class="format1-registered-div2">
                        <div class="format1-registeration-tag2"><strong>Registered on:</strong></div>
                        <div class="format1-time-div">${timestamps.regOn}</div>
                        </div>
                        <div class="format1-registered-div2 forhide">
                            <div class="format1-registeration-tag2"><strong>Collected on:</strong></div>
                            <div class="format1-time-div">${timestamps.collOn}</div>
                        </div>
                    <div class="format1-registered-div2 forhide">
                        <div class="format1-registeration-tag2"><strong>Received on:</strong></div>
                        <div class="format1-time-div">${timestamps.recOn}</div>
                    </div>
                    <div class="format1-registered-div2">
                        <div class="format1-registeration-tag2"><strong>Reported on:</strong></div>
                        <div class="format1-time-div">${timestamps.repOn}</div>
                    </div>
                </div>
            </div>
            <div class="format1-right3">
                <div class="barcode-div2">
                    <div class="barcode2">
                        <div id="barcodeContainer2">
                            <img id="barcodeImage" alt="Generated Barcode" />
                        </div>
                    </div>
                    <div style="text-align: center;"><strong>Barcodes</strong></div>
                    <div class="barcodenumersdiv">
                    ${booking?.acceptedbarcode?.join(",")?.split(',')}
                    </div>
                </div>
            </div>
            `;

        const reportdetails = document.querySelector(".report-details");
        reportdetails.appendChild(patientdetails);
    }
    // console.log(`this is report.time ${new Date(report.date).toISOString().split('T')[0]}T${report.time}`, "this is receivedOn:", report.receivedOn);

    await populateHeader();
    await qrcodegenerator();

    async function barcodegenerator() {

        const booking = JSON.parse(localStorage.getItem('booking'));
        try {
            const response = await fetch(`/api/v1/user/generate-barcode?nonumber=${true}`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({ number: booking.acceptedbarcode[0] || booking.bookingId}),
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

    function getAbnormalResultState(test = {}) {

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
            cell.style.color = "#c62828";
        } else {
            cell.style.color = "#000";
        }
    }

    function renderData(data) {
        const container = document.getElementById("tables-container"); // Main container
        container.innerHTML = ""; // Clear existing content

        // Iterate through each category
        data.CategoryAndTest.forEach((categoryData, index) => {
            // Create section for the category
            const section = document.createElement("div");
            section.className = "section";
            if (data.categorizedPDF && index > 0) {
                section.classList.add("page-break");
            }

            const headings = document.createElement("div");
            headings.classList.add("headings");

            // Add delete button to `h2`
            const deleteH2Button = document.createElement("span");
            deleteH2Button.innerHTML = `<i class="fa-sharp fa-solid fa-xmark" title="Delete Entire category section"></i>`;
            deleteH2Button.className = "delete-btn";
            deleteH2Button.classList.add('wrong');

            // Add category heading with delete button
            const categoryHeading = document.createElement("h2");
            categoryHeading.textContent = categoryData.category;
            categoryHeading.appendChild(deleteH2Button);
            headings.appendChild(categoryHeading);

            // Add delete button to `h3` if it exists
            let titleHeading = null;
            // Add delete functionality to `h3`
            if (categoryData.category !== categoryData.title) {
                const deleteH3Button = document.createElement("span");
                deleteH3Button.innerHTML = `<i class="fa-sharp fa-solid fa-xmark" title="Delete Pannel"></i>`;
                deleteH3Button.className = "delete-btn";

                if (!categoryData.title.includes('Unknown Title')) {
                    titleHeading = document.createElement("h3");
                    titleHeading.textContent = categoryData.title;
                    titleHeading.appendChild(deleteH3Button);
                    headings.appendChild(titleHeading);
                }

                deleteH3Button.addEventListener("click", () => {
                    // Delete the `h3` heading
                    titleHeading.remove();

                    // Delete the associated table (if exists)
                    const parentTable = section.querySelector("table");
                    parentTable?.remove();
                });
            }


            section.appendChild(headings);

            // Create a table for tests
            const table = document.createElement("table");
            table.className = "test-table";

            // Table header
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

            // Table body
            const tbody = document.createElement("tbody");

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
                    interpretationCell.innerHTML = `
                        <div class="interpretation">
                            <p style="font-weight: bold;">Interpretation</p>
                            <div class="documented-content" style="margin: 0; padding: 0;">${cleanDocumentedHtml(test.details || "")}</div>
                        </div>
                    `;

                    interpretationRow.appendChild(interpretationCellEmpty);
                    interpretationRow.appendChild(interpretationCell);
                    tbody.appendChild(interpretationRow);
                    return;
                }

                let testRow;
                const rawTestName = String(test?.testName ?? "");
                const cleanName = stripHtmlToText(rawTestName);
                const isParameterRow = Boolean(test?.isParameter) || /id=(["'])parameters\1/.test(rawTestName);
                const isMultiHeaderRow = Boolean(test?.isMultiHeader) || (!isParameterRow && !!cleanName && !test?.value && !test?.unit && !test?.reference);
                
                if (test.testName) {
                    testRow = document.createElement("tr");
                    if (isMultiHeaderRow) testRow.classList.add("multi-test-row");
                    if (isParameterRow) testRow.classList.add("parameter-row");

                    if (test.pagebreak) {
                        testRow.classList.add('page-break');
                    }

                    const { isAbnormal, suffix: testNameSuffix } = getAbnormalResultState(test);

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
                                ? `<div class="test-name multi-test-name" style="font-weight: 700 !important; text-decoration: underline !important; display: inline-block;">${escapeHtml(cleanName.toUpperCase())}</div>`
                                : cleanDocumentedHtml(test.testName || "")}
                        </div>
                    </td>
                `;
                    } else if (isMultiHeaderRow) {
                        testRow.innerHTML = `
                    <td class="wrong">
                        <span class="delete-row-icon" title="Delete Row">
                            <i class="fa-sharp fa-solid fa-xmark"></i>
                        </span>
                    </td>
                    <td class="test-name" style="padding-left:0 !important;text-indent:0 !important;"><span class="multi-test-name" style="font-weight: 700 !important; text-decoration: underline !important; display: inline-block;">${escapeHtml(cleanName.toUpperCase())}</span></td>
                    <td class="high-low"></td>
                    <td></td>
                    <td></td>
                `;
                    } else if (isParameterRow) {
                        testRow.innerHTML = `
                    <td class="wrong">
                        <span class="delete-row-icon" title="Delete Row">
                            <i class="fa-sharp fa-solid fa-xmark"></i>
                        </span>
                    </td>
                    <td class="test-name parameter-name" style="padding-left: 20px !important;"><span class="parameter-text">${escapeHtml(cleanName)}</span></td>
                    <td class="high-low${highlightAbnormalResults && isAbnormal ? " abnormal-result" : ""}">
                        <div class="HL"><span>${testNameSuffix}</span></div>
                        <span>${test.value || ""}</span>
                    </td>
                    <td>${test.unit || ""}</td>
                    <td>${test.reference || ""}</td>
                `;
                    } else {
                        // ✅ Regular test row
                        testRow.innerHTML = `
                    <td class="wrong">
                        <span class="delete-row-icon" title="Delete Row">
                            <i class="fa-sharp fa-solid fa-xmark"></i>
                        </span>
                    </td>
                    <td class="test-name">${escapeHtml(cleanName)}</td>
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


            // Render additional information (advice, notes, remarks, interpretation)
            if (categoryData.advice) {
                const detailsRow = document.createElement("tr");
                const detailsCellpre = document.createElement("td");
                detailsCellpre.colSpan = 4;
                detailsCellpre.className = "advice";
                detailsCellpre.innerHTML = `<div>Advice:</div> <span>${categoryData.advice}</span>`;
                detailsRow.appendChild(detailsCellpre);
                tbody.appendChild(detailsRow);
            }

            if (categoryData.notes) {
                const detailsRow = document.createElement("tr");
                const detailsCellpre = document.createElement("td");
                detailsCellpre.colSpan = 4;
                detailsCellpre.className = "notes";
                detailsCellpre.innerHTML = `<div>Notes:</div> <span>${categoryData.notes}</span>`;
                detailsRow.appendChild(detailsCellpre);
                tbody.appendChild(detailsRow);
            }

            if (categoryData.remarks) {
                const detailsRow = document.createElement("tr");
                const detailsCellpre = document.createElement("td");
                detailsCellpre.colSpan = 4;
                detailsCellpre.className = "remarks";
                detailsCellpre.innerHTML = `<div>Remarks:</div> <span>${categoryData.remarks}</span>`;
                detailsRow.appendChild(detailsCellpre);
                tbody.appendChild(detailsRow);
            }

            table.appendChild(tbody);

            const hasDocTest = Array.isArray(categoryData.tests) && categoryData.tests.some(t => t.isDocumented);
            const isDupe = hasDocTest && categoryData.tests.some(t => {
                if (!t.isDocumented) return false;
                const docText = stripHtmlToText(t.testName || '');
                const interpText = stripHtmlToText(categoryData.interpretation);
                return docText && interpText && (docText === interpText || (interpText.length > 20 && (docText.includes(interpText) || interpText.includes(docText))));
            });

            if (categoryData.interpretation && !isDupe) {
                const detailsRow = document.createElement("tr");
                const detailsCellpre = document.createElement("td");
                detailsCellpre.colSpan = 4;
                const interpretation = document.createElement("div");
                interpretation.className = "interpretation";
                interpretation.innerHTML = `<p style="font-weight: bold;">Interpretation</p> ${cleanDocumentedHtml(categoryData.interpretation)}`;
                detailsCellpre.appendChild(interpretation);
                detailsRow.appendChild(detailsCellpre);
                table.appendChild(detailsRow);
            }

            section.appendChild(table);

            // Add delete functionality for `h2`
            deleteH2Button.addEventListener("click", () => {
                section.remove(); // Delete the whole section
            });


            // Append the section to the container
            container.appendChild(section);
        });

        // Add additional details if available
        if (data.MoreDetails) {
            const MoreDetails = document.createElement("div");
            MoreDetails.className = "moreDetails";
            MoreDetails.innerHTML = `<span>Additional Findings :-</span><br> <div>${cleanDocumentedHtml(data.MoreDetails)}</div>`;
            container.appendChild(MoreDetails);
        }
    }


    // Call the function to render the data
    renderData(report);

    async function fetchTemplateImages() {
        try {
            const response = await fetch(`/api/v1/user/templates`, { method: "POST" }); // Update URL as per your backend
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

    function countLines() {
        const span = document.querySelector(".report-details");
        const totallines = span.offsetHeight;
        return totallines;
    }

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
            const investigationmargin = countLines();
            const header = document.querySelector('.report-details').outerHTML;
            const footer = document.querySelector('.signed-off-div').outerHTML;

            const updateData = {
                htmlContent, cssContent,
                header, footer, reportId: value1, bookingId: report.bookingId, backgroundImageUrl, investigationmargin,
                bookingId: report.bookingId,
                isdocumented: report.isdocumented
            }

            try {
                const response = await fetch(`${BASE_URL}/api/v1/user/getDoctorsSign`);

                // Check if the response is okay
                if (!response.ok) {
                    throw new Error('Failed to fetch data from API');
                }

                // Parse the response JSON
                const data = await response.json();
                // console.log(data);

                if (!report.signOff) {
                    // console.log("report sign off false");

                    updateData.showlab = data.showfirstdoctorsign;
                    updateData.showdoctorfirst = data.showfirstdoctorsign;
                    updateData.showdoctorsecond = data.showseconddoctorsign;
                    updateData.fileInputLab = data.labinchargesign;
                    updateData.fileInputDoctorleft = data.firstdoctorsign;
                    updateData.fileInputDoctorright = data.seconddoctorsign;
                    updateData.fileInputLabtext = data.labinchargeinfo;
                    updateData.fileInputDoctorlefttext = data.firstdoctorsigninfo;
                    updateData.fileInputDoctorrighttext = data.seconddoctorsigninfo;
                }
            } catch (error) {
                // console.log(error.message);

            }

            // Check if any button has the 'sign' class
            const anyButtonHasSign = Array.from(targetButtons).some(button => button.classList.contains('sign'));
            let signoff

            if (anyButtonHasSign) {
                signoff = false;
            } else {
                signoff = true;
            }

            try {
                const response = await fetch(`/api/v1/user/editReportsignofffield`, {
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
            // console.log("updateData is:", updateData);

            try {
                const response = await fetch(`/api/v1/user/adding-pdf-data`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify(updateData),
                });

                if (!response.ok) throw new Error('data not saved');
                // console.log("pdf data saved successfully");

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
            const response = await fetch(`/api/v1/user/CompleteBookingcontroller`, {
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
            const investigationmargin = countLines();


            try {
                const response = await fetch(`/api/v1/user/adding-pdf-data`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({
                        labinchargesign: report.showLabIncharge, htmlContent,
                        cssContent, header, footer, reportId: value1, bookingId: report.bookingId, backgroundImageUrl, investigationmargin
                    }),
                });

                if (!response.ok) throw new Error('data not saved');

                // console.log("labinchargesign edited successfully");

            } catch (error) {
                console.error('Error generating PDF:', error);
            }

            try {
                const response = await fetch(`/api/v1/user/get-pdf`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({
                        value1, labinchargesign, checkBox, backgroundImageUrl,
                        headermargin, footermargin, marginRight, marginLeft, labinchargeinfo: labinchargeinfo,
                        labinchargesignurl: sign, selectedFontSize, RowSpacing, HighLow, HLinred,
                        BoldRow, showInvest, DownloadPdf, bookingId: report.bookingId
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
                link.download = 'lab_report.pdf';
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
        const cssContent = document.getElementById('stying').innerHTML;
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
                    body { font-family: Arial, sans-serif; margin: 20px; }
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
            const contents = document.querySelectorAll('.forhide');
            contents.forEach(elem => {
                elem.style.display = "none";
            })
        }
    }
    hidecontent();
})();
