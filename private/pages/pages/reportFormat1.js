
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
    function getFormattedPdfFileName(reportData) {
        const pName = (reportData?.patientName || 'Patient_Report').trim();
        const safeName = pName.replace(/[/\\?%*:|"<>]/g, '').replace(/\s+/g, '_');
        
        let dateStr = '';
        const dateVal = reportData?.date || reportData?.reportedOn || reportData?.createdAt;
        if (dateVal) {
            const d = new Date(dateVal);
            if (!isNaN(d.getTime())) {
                const day = String(d.getDate()).padStart(2, '0');
                const month = String(d.getMonth() + 1).padStart(2, '0');
                const year = d.getFullYear();
                dateStr = `_${day}-${month}-${year}`;
            }
        }
        
        return `${safeName}${dateStr}.pdf`;
    }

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

    localStorage.setItem('myKey', value1);
    localStorage.setItem('bookingId', report.bookingId);
    localStorage.setItem('pdfformat', user.pdfFormat);
    // QR / share link: opening it downloads the PDF directly (no page).
    // Same path as REPORT_QR_PATH in src/utils/reportQrLink.js.
    const urlWithParam = `${BASE_URL}/api/report-pdf/${encodeURIComponent(value1)}/${encodeURIComponent(user.tenantId._id)}`;
    let reportformatlabsign;
    let reportformatfirstdoctorsign;
    let reportformatseconddoctorsign;

    async function fetchdoctorsandlabsign() {
        try {
            const response = await fetch(`${BASE_URL}/api/v1/user/getDoctorsSign`);


            if (!response.ok) {
                // console.log("doctor sign is not available");
                return;
            }

            const doctorsdata = await response.json();

            reportformatlabsign = doctorsdata.showlabinchargesign;
            reportformatfirstdoctorsign = doctorsdata.showfirstdoctorsign;
            reportformatseconddoctorsign = doctorsdata.showseconddoctorsign;

            const signoffdiv = document.querySelector('.signed-off-div');
            signoffdiv.innerHTML = '';
            const div = document.createElement('div');
            div.className = 'signed-off-div2';
            div.innerHTML = `            
            <div class="left-sign" style="display: ${reportformatfirstdoctorsign ? 'block' : 'none'};">
                <img src="${doctorsdata.firstdoctorsign || ""}" width="95" height="35" /><br>
                <div class="textspan">${doctorsdata.firstdoctorsigninfo}</div>
            </div>
            <div class="left-sign" style="display: ${reportformatlabsign ? 'block' : 'none'};">
                <img src="${doctorsdata.labinchargesign || ""}" width="95" height="35" /><br>
                <div class="textspan">${doctorsdata.labinchargeinfo}</div>
            </div>
            <div class="right-sign" style="display: ${reportformatseconddoctorsign ? 'block' : 'none'};">
                <img src="${doctorsdata.seconddoctorsign || ""}" width="95" height="35" /><br>
                <div class="textspan">${doctorsdata.seconddoctorsigninfo}</div>
            </div>`;
            signoffdiv.appendChild(div);

        } catch (error) {
            // console.log(error.message);
        }
    }

    await fetchdoctorsandlabsign();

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
                    showlab: reportformatlabsign,
                    showdoctorfirst: reportformatfirstdoctorsign,
                    showdoctorsecond: reportformatseconddoctorsign,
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
            // console.log("investigationmargin:", investigationmargin);

            try {
                loader.style.display = 'flex';
                e.target.disable = true;
                const response = await fetch(`/api/v1/user/adding-pdf-data`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({
                        showlab: reportformatlabsign,
                        showdoctorfirst: reportformatfirstdoctorsign,
                        showdoctorsecond: reportformatseconddoctorsign, htmlContent, cssContent, header,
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
            if (!iframe || !iframe.src) return;
            const pdfFileName = getFormattedPdfFileName(report);

            // Patient name + date se PDF download trigger karo
            const downloadLink = document.createElement('a');
            downloadLink.href = iframe.src;
            downloadLink.download = pdfFileName;
            document.body.appendChild(downloadLink);
            downloadLink.click();
            document.body.removeChild(downloadLink);

            // New tab mein patient name title ke saath PDF kholo
            const pdfWindow = window.open('', '_blank');
            if (pdfWindow) {
                const displayTitle = (report?.patientName || 'Patient Report').trim();
                pdfWindow.document.write(`
                    <!DOCTYPE html>
                    <html>
                    <head>
                        <title>${displayTitle} - Test Report</title>
                        <style>html, body { margin: 0; padding: 0; height: 100%; width: 100%; overflow: hidden; background: #525659; }</style>
                    </head>
                    <body>
                        <iframe src="${iframe.src}" width="100%" height="100%" style="border:none;"></iframe>
                    </body>
                    </html>
                `);
                pdfWindow.document.close();
            }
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

    function getBookingBarcodeList() {
        const booking = JSON.parse(localStorage.getItem('booking')) || {};
        const acceptedbarcode = Array.isArray(booking.acceptedbarcode) ? booking.acceptedbarcode.filter(Boolean) : [];
        const tableBarcodes = Array.isArray(booking.tableData)
            ? booking.tableData.map((item) => item?.barcodeId).filter(Boolean)
            : [];

        return [...new Set([...acceptedbarcode, ...tableBarcodes])];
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

        const timestamps = getChronologicalTimestamps(report);

        const patientdetails = document.createElement("div");
        patientdetails.classList.add("report-details-innerDiv2");
        patientdetails.innerHTML = `<div class="format1left2">
                <div class="format1-infor-div fixedheightdiv"><div class="format1-tags">Patient Name:</div><div class="value">${report.patientName}</div></div>
                <div class="format1-infor-div fixedheightdiv"><div class="format1-tags">Age / Sex:</div> <div class="value">${report.year} / ${report.gender}</div></div>
                <div class="format1-infor-div fixedheightdiv"><div class="format1-tags">Referred By:</div> <div class="value">${report.doctorName} </div></div>
                <div class="format1-infor-div fixedheightdiv"><div class="format1-tags">Reg. no:</div> <div class="value">${report.bookingId}</div></div>
                <div class="format1-infor-div forhide fixedheightdiv"><div class="format1-tags">Lab Name:</div> <div class="value">${report.labName} </div></div>
                <div class="format1-infor-div forhide" id="investDiv"><div class="format1-tags">Investigations:</div> <div class="value"><span id="investigationarray">
                ${report.uniquetestArray} </span></div></div>
            </div>
            <div class="format1-right2">
                <div>
                    <div class="format1-registered-div2">
                            <div class="barcode-div2">
                            <div class="barcode2">
                        <div id="barcodeContainer2">
                        <img id="barcodeImage" alt="Generated Barcode" />
                            </div>
                        </div>
                    </div>
                    </div>
                    <div class="format1-registered-div2">
                        <div class="format1-registeration-tag2">Registered on:</div>
                        <div class="format1-time-div">${timestamps.regOn}</div>
                        </div>
                        <div class="format1-registered-div2 forhide">
                            <div class="format1-registeration-tag2">Collected on:</div>
                            <div class="format1-time-div">${timestamps.collOn}</div>
                        </div>
                    <div class="format1-registered-div2 forhide">
                        <div class="format1-registeration-tag2">Received on:</div>
                        <div class="format1-time-div">${timestamps.recOn}</div>
                    </div>
                    <div class="format1-registered-div2">
                        <div class="format1-registeration-tag2">Reported on:</div>
                        <div class="format1-time-div">${timestamps.repOn}</div>
                    </div>
                </div>
            </div>
            <div class="format1-rightcover"><span>${report.bookingId}</span></div>
            <div class="sign click qr-div">
                <img id="qrimg"
                    src="https://res.cloudinary.com/dmlfjbpb5/image/upload/v1730987604/vximbk8olbhmhmhp5ele.jpg">
                <div class="branding">
                    <strong class="poweredby">Powered By</strong>
                    <span class="occusoft">www.OccuHealth.in</span>   
                </div>
            </div>
            `;

        document.querySelector(".report-details").appendChild(patientdetails);
    }
    // console.log(`this is report.time ${new Date(report.date).toISOString().split('T')[0]}T${report.time}`, "this is receivedOn:", report.receivedOn);

    await populateHeader();
    await qrcodegenerator();

    async function barcodegenerator() {
        let booking = {};
        try {
            booking = JSON.parse(localStorage.getItem('booking') || '{}') || {};
        } catch (e) {
            booking = {};
        }
        const barcodeList = (typeof getBookingBarcodeList === 'function') ? getBookingBarcodeList() : [];
        const barcodeNumber = barcodeList[0] || booking.acceptedbarcode?.[0] || booking.bookingId || report?.bookingId || report?.reg_id;

        if (!barcodeNumber) {
            console.warn("Barcode source not available for reportFormat1");
            return;
        }

        const barcodeImg = document.getElementById("barcodeImage");
        if (!barcodeImg) return;

        let generated = false;

        try {
            const response = await fetch(`/api/v1/user/generate-barcode?nonumber=true`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({ number: barcodeNumber }),
            });

            if (response.ok) {
                const data = await response.json();
                if (data && data.barcode) {
                    barcodeImg.src = data.barcode;
                    generated = true;
                }
            }
        } catch (error) {
            console.warn("Server barcode generation failed, falling back to client-side:", error);
        }

        if (!generated) {
            try {
                if (typeof JsBarcode === "function") {
                    JsBarcode(barcodeImg, String(barcodeNumber), {
                        format: "CODE128",
                        displayValue: false,
                        margin: 0,
                        height: 35,
                        width: 2
                    });
                    generated = true;
                }
            } catch (err) {
                console.error("Client-side barcode generation error:", err);
            }
        }
    }

    await barcodegenerator();

    function escapeHtml(value) {
        if (!value && value !== 0) return '';
        return String(value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function stripHtmlToText(value) {
        if (!value) return '';
        return String(value)
            .replace(/<[^>]+>/g, ' ')
            .replace(/&nbsp;/gi, ' ')
            .replace(/&amp;/gi, '&')
            .replace(/&lt;/gi, '<')
            .replace(/&gt;/gi, '>')
            .replace(/&quot;/gi, '"')
            .replace(/&#39;/gi, "'")
            .replace(/\s+/g, ' ')
            .trim();
    }

    function sanitizeCategoryAndTestData(categories) {
        if (!Array.isArray(categories)) return [];
        const result = [];
        categories.forEach((cat) => {
            if (!cat) return;
            const catName = String(cat.category || '').trim();
            const titleName = String(cat.title || cat.panelName || '').trim();
            const panelId = cat.panelId ? String(cat.panelId).trim() : null;

            const hasTests = Array.isArray(cat.tests) && cat.tests.length > 0;
            const interpText = stripHtmlToText(cat.interpretation).trim();
            const hasInterp = interpText.length > 0;
            const hasNotes = Boolean(cat.notes || cat.remarks || cat.advice);

            const existing = result.find(c => {
                const cCat = String(c.category || '').trim();
                const cTitle = String(c.title || c.panelName || '').trim();
                const cPanelId = c.panelId ? String(c.panelId).trim() : null;

                if (cCat !== catName) return false;
                if (panelId && cPanelId && panelId === cPanelId) return true;
                return cTitle === titleName;
            });

            if (existing) {
                if (hasTests) {
                    existing.tests = (existing.tests || []).concat(cat.tests);
                }
                if (!existing.interpretation && hasInterp) {
                    existing.interpretation = cat.interpretation;
                }
                if (!existing.notes && cat.notes) existing.notes = cat.notes;
                if (!existing.remarks && cat.remarks) existing.remarks = cat.remarks;
                if (!existing.advice && cat.advice) existing.advice = cat.advice;
                if (!existing.panelId && panelId) existing.panelId = panelId;
                if (!existing.panelName && cat.panelName) existing.panelName = cat.panelName;
            } else {
                if (hasTests || hasInterp || hasNotes) {
                    result.push({ ...cat });
                }
            }
        });

        // Filter out duplicate details rows matching interpretation
        result.forEach(cat => {
            if (cat.interpretation && Array.isArray(cat.tests)) {
                const interpClean = stripHtmlToText(cat.interpretation).trim();
                if (interpClean.length > 0) {
                    cat.tests = cat.tests.filter(t => {
                        if (t && t.details && !t.testName && !t.value) {
                            const dClean = stripHtmlToText(t.details).trim();
                            if (dClean === interpClean || (dClean.length > 20 && (interpClean.includes(dClean) || dClean.includes(interpClean)))) {
                                return false;
                            }
                        }
                        return true;
                    });
                }
            }
        });

        return result;
    }

    function renderData(data) {
        const container = document.getElementById("tables-container"); // Main container
        container.innerHTML = ""; // Clear existing content

        const categoriesToRender = sanitizeCategoryAndTestData(data.CategoryAndTest);

        // Iterate through each category
        categoriesToRender.forEach((categoryData, index) => {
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
            const categoryHeading = document.createElement("h3");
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
                    titleHeading = document.createElement("h4");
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
            let inMultiHeader = false;

            const renderTestEntry = (test, rowIndex) => {
                if (test?.isInterpretation) {
                    inMultiHeader = false;
                    const interpretationRow = document.createElement("tr");
                    const interpretationCellEmpty = document.createElement("td");
                    interpretationCellEmpty.classList.add("wrong");

                    const interpretationCell = document.createElement("td");
                    interpretationCell.colSpan = 4;
                    interpretationCell.className = "details-row interpretation-row";
                    interpretationCell.innerHTML = `
                        <div class="interpretation">
                            <p style="font-weight: bold;">Interpretation</p>
                            <div class="documented-content">${test.details || ""}</div>
                        </div>
                    `;

                    interpretationRow.appendChild(interpretationCellEmpty);
                    interpretationRow.appendChild(interpretationCell);
                    tbody.appendChild(interpretationRow);
                    return;
                }

                // Handle test with parameters array
                if (Array.isArray(test.parameters) && test.parameters.length > 1) {
                    inMultiHeader = false;
                    const parentName = escapeHtml(stripHtmlToText(test.Name || test.testName || '')).toUpperCase();
                    const parentRow = document.createElement("tr");
                    parentRow.classList.add('multi-test-row');
                    if (test.pagebreak) parentRow.classList.add('page-break');
                    parentRow.innerHTML = `
                        <td class="wrong"><span class="delete-row-icon" title="Delete Row"><i class="fa-sharp fa-solid fa-xmark"></i></span></td>
                        <td class="test-name" style="padding-left:0 !important;text-indent:0 !important;"><span class="multi-test-name" style="font-weight: 700 !important; text-decoration: underline !important; display: inline-block;">${parentName}</span></td>
                        <td class="high-low"></td>
                        <td></td>
                        <td></td>
                    `;
                    tbody.appendChild(parentRow);

                    test.parameters.forEach((param) => {
                        const paramRow = document.createElement("tr");
                        paramRow.classList.add('parameter-row');
                        if (param.pagebreak) paramRow.classList.add('page-break');
                        const pName = escapeHtml(stripHtmlToText(param.Para_name || param.parameterName || param.name || ''));
                        const pVal = param.value ?? param.result ?? param.defaultresult ?? '';
                        const pUnit = param.unit ?? '';
                        const pRef = param.reference ?? param.text ?? '';
                        paramRow.innerHTML = `
                            <td class="wrong"><span class="delete-row-icon" title="Delete Row"><i class="fa-sharp fa-solid fa-xmark"></i></span></td>
                            <td class="test-name parameter-name" style="padding-left: 20px !important;"><span class="parameter-text">${pName}</span></td>
                            <td class="high-low"><div class="HL"><span></span></div><span>${escapeHtml(pVal)}</span></td>
                            <td>${escapeHtml(pUnit)}</td>
                            <td>${escapeHtml(pRef)}</td>
                        `;
                        tbody.appendChild(paramRow);
                    });

                    if (test.remark) {
                        const remarkRow = document.createElement("tr");
                        remarkRow.innerHTML = `<td class="wrong"></td><td colspan="4" class="remark-row"><div>Remark:</div> ${escapeHtml(test.remark)}</td>`;
                        tbody.appendChild(remarkRow);
                    }
                    return;
                }

                let testRow;
                const rawTestName = String(test?.testName || test?.Name || '');
                const cleanName = stripHtmlToText(rawTestName);
                if (!cleanName || cleanName === 'null') {
                    if (test.remark) {
                        const remarkRow = document.createElement("tr");
                        remarkRow.innerHTML = `<td class="wrong"></td><td colspan="4" class="remark-row"><div>Remark:</div> ${escapeHtml(test.remark)}</td>`;
                        tbody.appendChild(remarkRow);
                    }
                    return;
                }

                if (test.isDocumented) {
                    inMultiHeader = false;
                    testRow = document.createElement("tr");
                    if (test.pagebreak) testRow.classList.add('page-break');
                    testRow.innerHTML = `
                        <td class="wrong"><span class="delete-row-icon" title="Delete Row"><i class="fa-sharp fa-solid fa-xmark"></i></span></td>
                        <td colspan="4" style="padding: 0; border: none;"><div class="documented-content">${cleanDocumentedHtml(rawTestName)}</div></td>
                    `;
                    tbody.appendChild(testRow);
                    if (test.remark) {
                        const remarkRow = document.createElement("tr");
                        remarkRow.innerHTML = `<td class="wrong"></td><td colspan="4" class="remark-row"><div>Remark:</div> ${escapeHtml(test.remark)}</td>`;
                        tbody.appendChild(remarkRow);
                    }
                    return;
                }

                const isExplicitParam = Boolean(test.isParameter) || /id=(["'])parameters\1/.test(rawTestName);
                const isExplicitMulti = Boolean(test.isMultiHeader);
                const isImplicitMulti = !isExplicitParam &&
                    (test.value === null || test.value === undefined || test.value === '' || test.value === 'null') &&
                    !test.unit && !test.reference;

                const isMulti = isExplicitMulti || isImplicitMulti;
                let isParam = false;
                if (isMulti) {
                    inMultiHeader = true;
                } else if (test.isParameter === false && !isExplicitParam) {
                    inMultiHeader = false;
                } else if (isExplicitParam || inMultiHeader) {
                    isParam = true;
                }

                testRow = document.createElement("tr");
                if (isMulti) testRow.classList.add('multi-test-row');
                if (isParam) testRow.classList.add('parameter-row');
                if (test.pagebreak) testRow.classList.add('page-break');

                let isBold = false;
                let testNameSuffix = "";

                if (test.reference) {
                    const referenceParts = String(test.reference).split(" - ");
                    if (referenceParts.length === 2) {
                        const lowerLimit = parseFloat(referenceParts[0]);
                        const upperLimit = parseFloat(referenceParts[1]);
                        const testValue = parseFloat(test.value);

                        if (!isNaN(lowerLimit) && !isNaN(upperLimit) && !isNaN(testValue)) {
                            if (testValue < lowerLimit) {
                                isBold = true;
                                testNameSuffix = "L";
                            } else if (testValue > upperLimit) {
                                isBold = true;
                                testNameSuffix = "H";
                            }
                        }
                    }
                }

                if (typeof test.value === "string" && test.value.toLowerCase().includes("positive")) {
                    isBold = true;
                }

                if (isBold) {
                    testRow.style.fontWeight = "bold";
                    testRow.classList.add('BoldRow');
                }

                if (isMulti) {
                    testRow.innerHTML = `
                        <td class="wrong"><span class="delete-row-icon" title="Delete Row"><i class="fa-sharp fa-solid fa-xmark"></i></span></td>
                        <td class="test-name" style="padding-left:0 !important;text-indent:0 !important;"><span class="multi-test-name" style="font-weight: 700 !important; text-decoration: underline !important; display: inline-block;">${escapeHtml(cleanName.toUpperCase())}</span></td>
                        <td class="high-low"></td>
                        <td></td>
                        <td></td>
                    `;
                } else if (isParam) {
                    testRow.innerHTML = `
                        <td class="wrong"><span class="delete-row-icon" title="Delete Row"><i class="fa-sharp fa-solid fa-xmark"></i></span></td>
                        <td class="test-name parameter-name" style="padding-left: 20px !important;"><span class="parameter-text">${escapeHtml(cleanName)}</span></td>
                        <td class="high-low"><div class="HL"><span>${testNameSuffix}</span></div><span>${escapeHtml(test.value || "")}</span></td>
                        <td>${escapeHtml(test.unit || "")}</td>
                        <td>${escapeHtml(test.reference || "")}</td>
                    `;
                } else {
                    testRow.innerHTML = `
                        <td class="wrong"><span class="delete-row-icon" title="Delete Row"><i class="fa-sharp fa-solid fa-xmark"></i></span></td>
                        <td class="test-name">${escapeHtml(cleanName)}</td>
                        <td class="high-low"><div class="HL"><span>${testNameSuffix}</span></div><span>${escapeHtml(test.value || "")}</span></td>
                        <td>${escapeHtml(test.unit || "")}</td>
                        <td>${escapeHtml(test.reference || "")}</td>
                    `;
                }

                tbody.appendChild(testRow);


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
                if (test.details && !test.isInterpretation) {
                    // Skip if details content duplicates categoryData.interpretation
                    // (prevents double-rendering when test interpretation is stored both
                    //  as a test-level details row AND as the category-level interpretation)
                    const _detailsText = stripHtmlToText(test.details).trim();
                    const _catInterpText = categoryData.interpretation ? stripHtmlToText(categoryData.interpretation).trim() : '';
                    const _isDupeOfInterp = _catInterpText && _detailsText && (
                        _detailsText === _catInterpText ||
                        (_detailsText.length > 20 && (_catInterpText.includes(_detailsText) || _detailsText.includes(_catInterpText)))
                    );

                    if (!_isDupeOfInterp) {
                        const detailsRow = document.createElement("tr");

                        const detailsCellEmpty = document.createElement("td");
                        detailsCellEmpty.classList.add("wrong");

                        const detailsCell = document.createElement("td");
                        detailsCell.colSpan = 4;
                        detailsCell.className = "details-row";

                        // Wrap details in documented-content div for proper isolation
                        detailsCell.innerHTML = `
        <div class="documented-content">
            ${cleanDocumentedHtml(test.details)}
        </div>
    `;

                        detailsRow.appendChild(detailsCellEmpty);
                        detailsRow.appendChild(detailsCell);

                        detailsRow.style.margin = "0";
                        detailsRow.style.padding = "0";

                        tbody.appendChild(detailsRow);
                    }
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
            MoreDetails.innerHTML = `<span>Additional Findings :-</span><br> <div>${data.MoreDetails}</div>`;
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
        const header = document.querySelector(".report-details");
        if (!header) return 135;

        /* Measure header height in a strictly isolated A4 desktop sandbox (794px width)
           so measurements are 100% device-agnostic regardless of mobile/tablet screen size.
           On a 375px mobile screen the element wraps onto many lines and gives 300-400px —
           completely wrong for Puppeteer which always renders at A4/794px. */
        const sandbox = document.createElement('div');
        sandbox.style.cssText = 'position:absolute;left:-9999px;top:-9999px;width:794px;visibility:hidden;pointer-events:none;box-sizing:border-box;background:#fff;overflow:hidden;';
        const clone = header.cloneNode(true);
        sandbox.appendChild(clone);
        document.body.appendChild(sandbox);
        const measuredHeight = clone.offsetHeight || header.offsetHeight || 135;
        document.body.removeChild(sandbox);
        return measuredHeight;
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
                showlab: reportformatlabsign,
                showdoctorfirst: reportformatfirstdoctorsign,
                showdoctorsecond: reportformatseconddoctorsign,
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

        // Bulk finalize uses this as the handoff point before it clicks sign off.
        window.__bulkFinalizeReportReady = true;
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

    // async function fetchLabSignAndSetInputs() {
    //     try {
    //         // Send a POST request to the API with value1 in the request body
    //         const response = await fetch(`/api/v1/user/getDoctorsSign`);

    //         // Check if the response is okay
    //         if (!response.ok) {
    //             // console.log('Failed to fetch data from API');
    //         }

    //         // Parse the response JSON
    //         const data = await response.json();

    //         if (data) {
    //             return {
    //                 labinchargeinfo: data.labinchargeinfo,
    //                 sign: data.labinchargesign
    //             };
    //         }
    //         return {
    //             labinchargeinfo: null,
    //             sign: null
    //         };

    //     } catch (error) {
    //         console.error('Error fetching data and setting inputs:', error.message);
    //     }
    // };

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
                        showlab: reportformatlabsign,
                        showdoctorfirst: reportformatfirstdoctorsign,
                        showdoctorsecond: reportformatseconddoctorsign, htmlContent,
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
                        headermargin, footermargin, marginRight, marginLeft,
                        selectedFontSize, RowSpacing, HighLow, HLinred,
                        BoldRow, showInvest, DownloadPdf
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
                const pdfFileName = getFormattedPdfFileName(report);

                // Patient name + date se named PDF download karo
                const link = document.createElement('a');
                link.href = window.URL.createObjectURL(pdfBlob);
                link.download = pdfFileName;
                document.body.appendChild(link);
                link.click();
                document.body.removeChild(link);

                await updatebookingisreportreadyfield(report.bookingId);

            } catch (error) {
                console.error('Error generating PDF:', error);
            } finally {
                loader.style.display = 'none';
                e.target.disable = false;
            }
        });
    }

    // Open a print-only document using the same markup and stylesheet as the report.
    document.getElementById('BrowserPrint').addEventListener('click', function () {
        const reportMarkup = document.getElementById('container').outerHTML;
        const footerMarkup = document.querySelector('.signed-off-div').outerHTML;
        const reportStyles = document.getElementById('stying').textContent;
        const printWindow = window.open('', '_blank');

        if (!printWindow) {
            alert('Please allow pop-ups to print the report.');
            return;
        }

        // Record print audit log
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
            <!doctype html>
            <html>
            <head>
                <meta charset="UTF-8">
                <title>Print Report</title>
                <style>
                    ${reportStyles}
                    @page { margin: 0; }
                    html, body {
                        width: 100%;
                        margin: 0;
                        padding: 0;
                        overflow-x: hidden;
                    }
                    body { background: #fff; }
                    .container-format1 {
                        width: 100% !important;
                        box-sizing: border-box;
                        padding: 0 !important;
                        box-shadow: none;
                        margin: 0 auto;
                        overflow: visible;
                    }
                    .container22 {
                        width: 100% !important;
                        min-width: 0 !important;
                        box-sizing: border-box;
                        padding: 0 12px !important;
                        margin: 0 auto;
                    }
                    .report-details,
                    .container2,
                    .table-div,
                    .signed-off-div {
                        width: 100% !important;
                        max-width: 100% !important;
                        box-sizing: border-box;
                        margin-left: auto !important;
                        margin-right: auto !important;
                    }
                    .report-details-innerDiv2 {
                        width: 100% !important;
                        box-sizing: border-box;
                        margin-left: auto !important;
                        margin-right: auto !important;
                    }
                    table { width: 100% !important; }
                    .download-pdf-div, #modal, #popupModal { display: none !important; }
                </style>
            </head>
            <body>
                ${reportMarkup}
                ${footerMarkup}
            </body>
            </html>
        `);
        printWindow.document.close();

        printWindow.addEventListener('load', () => {
            printWindow.print();
            printWindow.close();
        }, { once: true });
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
            .format1-rightcover {
            height: 75px;
            }
            #qrimg {
                width: 83px;
                height: 73px;
            }
            .click.qr-div {
                right: 42px;
                top: 5px;
            }
            @media print {
                .format1-rightcover {
                 height: 50px !important;
                }
                 .format1-registered-div2 {
                    font-size: 11px !important;
                 }
                 .format1-rightcover {
                    left: 62.1%;
                 }
                .report-details-innerDiv2 {
                     min-height: 70px !important;
                }
                #qrimg {
                    width: 55px !important;
                    height: 45px !important;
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
