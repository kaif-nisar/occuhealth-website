
async function loadFranchisees() {
    try {
        // Fetch the franchisee data
        const response = await fetch(`${BASE_URL}/api/v1/user/get-super-franchisee?userId=${userId}`, {
            method: 'GET',
            headers: {
                'Authorization': `Bearer ${localStorage.getItem('token')}`, // Include token if needed
                'Content-Type': 'application/json',
            },
        });

        const data = await response.json();
 
        if (data.success) {
            const franchiseesList = data.message; // Assuming data contains the franchisee array
            const franchiseeSelect = document.getElementById('franchiseeSelect');
            franchiseeSelect.innerHTML = '<option value="">-- Select My Franchisee --</option>'; // Reset the select options

            // Populate the select dropdown
            franchiseesList.forEach((franchisee) => {
                const option = document.createElement('option');
                option.value = franchisee._id; // Pass the franchisee ID as the value
                option.textContent = `${franchisee.fullName} (${franchisee.city}, ${franchisee.state})`; // Display name, city, and state
                franchiseeSelect.appendChild(option);
            });
        } else {
            alert('Error fetching franchisee data');
        }
    } catch (error) {
        console.error('Error fetching franchisees:', error);
        alert('Unable to load franchisees. Please try again later.');
    }
}

// Rate list page for the selected child: the lab admin's panel uses rate_list (billing price based),
// every other panel uses rate_list_copy (chain price based).
function getRateListUrl(childId) {
    const panels = {
        admin: 'admin/admin.html',
        superFranchisee: 'superFranchisee/superFranchisee.html',
        franchisee: 'franchisee/franchisee.html',
        subFranchisee: 'subFranchisee/subFranchisee.html',
    };
    let panel = panels[userRole] ? userRole : null;
    if (!panel) {
        // Staff work inside their owner's panel (admin's staff in admin, a franchisee's staff in franchisee...)
        const currentPanel = window.location.pathname.split('/').filter(Boolean)
            .find(part => Object.prototype.hasOwnProperty.call(panels, part));
        panel = currentPanel || 'admin';
    }
    const page = panel === 'admin' ? 'rate_list' : 'rate_list_copy';
    return `${BASE_URL}/${panels[panel]}?page=${page}&value1=${encodeURIComponent(childId)}`;
}

//Handle search button click
document.getElementById('searchBtn').addEventListener('click', () => {
    const selectedFranchiseeId = document.getElementById('franchiseeSelect').value;
    if (selectedFranchiseeId) {
        window.location.href = getRateListUrl(selectedFranchiseeId);
    } else {
        alert('Please select a franchisee');
    }
});

// Call the function to load franchisees when the page is loaded
loadFranchisees();
