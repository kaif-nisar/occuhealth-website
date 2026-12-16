// Old report QR codes and share links point at this page. The server redirects
// them to the direct PDF download (/api/report-pdf/<report>/<tenant>) before the
// page loads; this script is the fallback if the page is served anyway (e.g. from
// a cache): it hands over to the same download at once.
(function redirectToDirectReportDownload() {
    const urlParams = new URLSearchParams(window.location.search);
    const reportRef = (urlParams.get('value') || '').trim();
    const tenantId = (urlParams.get('id') || '').trim();

    const title = document.querySelector('.self h2');
    const detail = document.querySelector('.self p');
    const downloadBtn = document.getElementById('download-btn');

    if (!reportRef || !tenantId) {
        if (title) title.textContent = 'Report link is incomplete';
        if (detail) detail.textContent = 'Please scan the QR code on the report again.';
        if (downloadBtn) downloadBtn.style.display = 'none';
        return;
    }

    const directUrl = '/api/report-pdf/' + encodeURIComponent(reportRef) + '/' + encodeURIComponent(tenantId);

    if (title) title.textContent = 'Downloading report…';
    if (downloadBtn) {
        downloadBtn.addEventListener('click', function () {
            window.location.href = directUrl;
        });
    }

    window.location.replace(directUrl);
})();
