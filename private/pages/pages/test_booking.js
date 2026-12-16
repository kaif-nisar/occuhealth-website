// ============= Report Print / Download Audit Badge =============
// Renders the compact audit badge from `booking.printAudit` using the shared
// UI component loaded by the portal shell. Safe when the field/component is
// missing (legacy bookings).
function printAuditBadge(booking) {
  try {
    if (window.ReportPrintAudit && typeof window.ReportPrintAudit.badge === 'function') {
      return window.ReportPrintAudit.badge(booking);
    }
  } catch (error) {
    console.warn('Print audit badge unavailable:', error);
  }
  return '<span style="color:#64748b;font-weight:600;font-size:12px;">&mdash;</span>';
}

// ============= Utility Functions =============

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatTestEntry(test) {
  const testName = String(test?.testName || 'N/A').trim();
  const sampleType = String(test?.typeOfSample || test?.sampleType || '').trim();
  const barcode = String(test?.barcodeId || test?.confirmBarcodeId || '').trim();
  const samplePart = sampleType ? ` (${sampleType})` : '';
  const barcodePart = barcode ? ` - ${barcode}` : '';
  return escapeHtml(`${testName}${samplePart}${barcodePart}`);
}

function formatGenderAndAge(booking) {
  const genderText = booking?.gender ? String(booking.gender).trim() : 'N/A';
  const rawAge = booking?.year;
  const hasAge = rawAge !== undefined && rawAge !== null && String(rawAge).trim() !== '';
  const agePart = hasAge ? ` (${String(rawAge).trim()})` : '';
  return escapeHtml(`${genderText}${agePart}`);
}

function formatBookingDate(dateVal) {
  if (!dateVal) return 'N/A';
  const d = new Date(dateVal);
  if (isNaN(d.getTime())) return String(dateVal);
  return d.toLocaleDateString('en-GB'); // DD/MM/YYYY
}

function formatBookingTime(timeVal, createdAtVal) {
  if (timeVal && typeof timeVal === 'string' && timeVal.trim()) {
    return timeVal.trim();
  }
  if (createdAtVal) {
    const d = new Date(createdAtVal);
    if (!isNaN(d.getTime())) {
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
    }
  }
  return '';
}

function getLocalDateString(d = new Date()) {
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

// Get date 24 hours ago
function getLast24HoursDate() {
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  return getLocalDateString(yesterday);
}

// Get today's date
function getTodayDate() {
  return getLocalDateString(new Date());
}

// Set default dates (last 24 hours)
function setDefaultDates() {
  const startDateInput = document.getElementById('start-date');
  const endDateInput = document.getElementById('end-date');

  startDateInput.value = getLast24HoursDate();
  endDateInput.value = getTodayDate();
}

// Show/Hide Loader
function toggleLoader(show) {
  const tableBody = document.querySelector('.table-container tbody');
  if (show) {
    tableBody.innerHTML = `
          <tr>
            <td class="p-4 border text-center" colspan="10">
              <div class="flex items-center justify-center gap-3 py-6">
                <div class="w-8 h-8 border-4 border-pink-500 border-t-transparent rounded-full loader-spin"></div>
                <span class="text-gray-600 font-medium">Loading bookings...</span>
              </div>
            </td>
          </tr>
        `;
  }
}

// ============= API Functions =============

// Fetch bookings from API
async function fetchBookings(startDate = '', endDate = '', franchiseeId = '') {
  console.log('Fetching bookings with franchiseeId:', franchiseeId);

  if (!franchiseeId) {
    franchiseeId = userId;
  }

  const tableBody = document.querySelector('.table-container tbody');

  // Show loader
  toggleLoader(true);

  let processedEndDate = endDate;
  if (endDate) {
      const todayStr = getTodayDate();
      if (endDate === todayStr) {
          // Latest current timestamp with exact seconds and milliseconds
          processedEndDate = new Date().toISOString();
      } else if (/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
          const endD = new Date(endDate);
          endD.setHours(23, 59, 59, 999);
          processedEndDate = endD.toISOString();
      }
  }

  let processedStartDate = startDate;
  if (startDate && /^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
      const startD = new Date(startDate);
      startD.setHours(0, 0, 0, 0);
      processedStartDate = startD.toISOString();
  }

  // Construct the query parameters
  let query = `?startDate=${encodeURIComponent(processedStartDate)}&endDate=${encodeURIComponent(processedEndDate)}`;
  if (franchiseeId) {
    query += `&franchiseeId=${encodeURIComponent(franchiseeId)}`;
  }

  try {
    const response = await fetch(`${BASE_URL}/api/v1/user/all-bookings${query}`);

    if (!response.ok) {
      throw new Error('Failed to fetch bookings');
    }

    const bookings = await response.json();

    // Check if no data
    if (!bookings.data || bookings.data.length === 0) {
      tableBody.innerHTML = `
            <tr>
              <td class="p-4 border text-center" colspan="10">
                <div class="flex flex-col items-center justify-center gap-2 py-6">
                  <i class="fas fa-inbox text-4xl text-gray-400"></i>
                  <span class="text-gray-600 font-medium">No bookings found</span>
                  <span class="text-gray-500 text-sm">Try adjusting your filters</span>
                </div>
              </td>
            </tr>
          `;
      return;
    }

    // Clear the table
    tableBody.innerHTML = '';

    // Create a document fragment
    const fragment = document.createDocumentFragment();

    // Populate the table
    bookings.data.forEach((booking, index) => {
      // Format tests from tableData
      const tests = Array.isArray(booking.tableData) && booking.tableData.length > 0
        ? booking.tableData.map(formatTestEntry).join('<br>')
        : 'No tests available';

      const sampleId = Array.isArray(booking.tableData) && booking.tableData[0]?.barcodeId
        ? booking.tableData[0].barcodeId
        : 'N/A';

      const genderDisplay = formatGenderAndAge(booking);

      const row = document.createElement('tr');

      // Determine row background color based on status
      let rowColor;
      switch (String(booking.status || '').trim().toLowerCase()) {
        case 'on hold':
        case 'hold':
          rowColor = 'rgba(255, 0, 0, 0.1)';
          break;
        case 'pending':
          rowColor = 'rgba(255, 165, 0, 0.1)';
          break;
        case 'process':
        case 'in process':
        case 'processing':
          rowColor = 'rgba(192, 38, 211, 0.1)';
          break;
        case 'completed':
          rowColor = 'rgba(0, 255, 0, 0.1)';
          break;
        default:
          rowColor = 'transparent';
      }

      row.style.backgroundColor = rowColor;
      row.classList.add('hover:bg-opacity-80', 'transition-colors');

      row.innerHTML = `
            <td class="p-3 border">${index + 1}</td>
            <td class="p-3 border"><a href="#" class="text-blue-600 hover:underline font-medium">${escapeHtml(booking.bookingId)}</a></td>
            <td class="p-3 border whitespace-nowrap">
              <div class="font-medium text-gray-800">${escapeHtml(formatBookingDate(booking.date || booking.createdAt))}</div>
              <div class="text-xs text-gray-500 flex items-center gap-1 mt-0.5"><i class="fa-regular fa-clock text-[10px]"></i>${escapeHtml(formatBookingTime(booking.time, booking.createdAt))}</div>
            </td>
            <td class="p-3 border">${escapeHtml(booking.patientName)}</td>
            <td class="p-3 border">${genderDisplay}</td>
            <td class="p-3 border text-sm">${tests}</td>
            <td class="p-3 border font-mono text-sm">${escapeHtml(sampleId || 'N/A')}</td>
            <td class="p-3 border font-bold">${escapeHtml(booking.status)}</td>
            <td class="p-3 border" style="text-align:center;white-space:nowrap;">${printAuditBadge(booking)}</td>
            <td class="p-3 border">
              <button onclick='editpage("${escapeHtml(booking.bookingId)}")' 
                      class="edit-btn inline-flex items-center gap-1.5 px-3 py-1.5 bg-blue-500 text-white text-xs font-medium rounded-md hover:bg-blue-600 active:bg-blue-700 transition-all duration-200 shadow-sm hover:shadow-md cursor-pointer border-0">
                <i class="fa-solid fa-pen-to-square text-xs"></i>
                Edit
              </button>
            </td>
          `;

      fragment.appendChild(row);
    });

    tableBody.appendChild(fragment);

  } catch (error) {
    console.error('Error fetching bookings:', error);
    tableBody.innerHTML = `
          <tr>
            <td class="p-4 border text-center" colspan="10">
              <div class="flex flex-col items-center justify-center gap-2 py-6">
                <i class="fas fa-exclamation-triangle text-4xl text-red-500"></i>
                <span class="text-red-600 font-medium">Failed to load bookings</span>
                <span class="text-gray-500 text-sm">Please try again later</span>
              </div>
            </td>
          </tr>
        `;
  }
}

// Fetch sub-franchisees
async function subfranchisee() {
  try {
    const response = await fetch(`${BASE_URL}/api/v1/user/get-super-franchisee?userId=${userId}`, { 
      method: "GET" 
    });
    
    // Agar response OK nahi hai, to quietly skip kar do
    if (!response.ok) {
      console.log('Sub-franchisees not available, skipping...');
      return;
    }
    
    const allsubfran = await response.json();
    const subFranchiseeSelect = document.getElementById('franchisee-select');
    
    // Handle different possible response structures
    let subFranchisees = [];
    
    if (Array.isArray(allsubfran)) {
      subFranchisees = allsubfran;
    } else if (allsubfran.message && Array.isArray(allsubfran.message)) {
      subFranchisees = allsubfran.message;
    } else if (allsubfran.data && Array.isArray(allsubfran.data)) {
      subFranchisees = allsubfran.data;
    }
    
    // Agar koi franchisees nahi hain, to skip kar do
    if (subFranchisees.length === 0) {
      console.log('No sub-franchisees found, skipping...');
      return;
    }
    
    // Populate the dropdown
    subFranchisees.forEach(subfran => {
      const option = document.createElement('option');
      option.classList.add('subFranchisee-option');
      option.setAttribute("data-id", subfran._id);
      option.innerText = subfran.fullName || subfran.name || 'Unknown';
      subFranchiseeSelect.appendChild(option);
    });
    
  } catch (error) {
    // Error ko console mein log karo but user ko disturb mat karo
    console.log('Sub-franchisees could not be loaded, continuing without them...');
  }
}

// ============= Edit Booking Function =============

// Open edit booking page in new tab
function editpage(id) {
  window.open(
    `${BASE_URL}/${user.role}/${user.role}.html?page=editbooking&id=${encodeURIComponent(id)}`,
    "_blank"
  );
}

// ============= Event Listeners =============

// Search button click handler
document.querySelector('#search-button').addEventListener('click', function () {
  const startDate = document.getElementById('start-date').value;
  const endDate = document.getElementById('end-date').value;

  const franchiseeSelect = document.getElementById('franchisee-select');
  const selectedOption = franchiseeSelect.options[franchiseeSelect.selectedIndex];
  const franchiseeId = selectedOption ? selectedOption.getAttribute('data-id') : null;

  fetchBookings(startDate, endDate, franchiseeId);
});

// ============= Initialize on Page Load =============
(async function loadBookings() {
  // Set default dates (last 24 hours)
  setDefaultDates();

  // Load sub-franchisees
  await subfranchisee();

  // Fetch bookings with default 24 hours range
  const startDate = getLast24HoursDate();
  const endDate = getTodayDate();
  await fetchBookings(startDate, endDate);
})();
