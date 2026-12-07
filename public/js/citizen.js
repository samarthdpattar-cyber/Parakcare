/**
 * Citizen Dashboard logic: authentication guard, controlled City/Area dropdowns,
 * exact park location & GPS coordinates, complaint submission, Customer Support tickets,
 * filtering, status timeline modal, notifications, and profile.
 */

let currentUser = null;
let locationsCatalog = {};
let categoriesList = [];
let supportCategoriesList = [];

function closeMobileSidebar() {
  document.getElementById('sidebar')?.classList.remove('open');
  document.getElementById('sidebarBackdrop')?.classList.remove('open');
}

function switchSection(sectionId) {
  document.querySelectorAll('.dashboard-section').forEach((sec) => {
    sec.classList.toggle('hidden', sec.id !== sectionId);
  });
  document.querySelectorAll('.sidebar-link[data-section], .mobile-bottom-btn[data-section]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.section === sectionId);
  });
  closeMobileSidebar();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

async function ensureCitizenSession() {
  try {
    const data = await apiFetch('/api/auth/me');
    if (!data.user) {
      window.location.href = '/login.html';
      return false;
    }
    if (data.user.role === 'admin') {
      window.location.href = '/admin-dashboard.html';
      return false;
    }
    currentUser = data.user;
    document.getElementById('citizenUserName').textContent = currentUser.name;
    document.getElementById('welcomeHeading').textContent = `Welcome back, ${currentUser.name}`;
    populateProfileForm(currentUser);
    return true;
  } catch (_err) {
    window.location.href = '/login.html';
    return false;
  }
}

function populateProfileForm(user) {
  document.getElementById('profName').value = user.name || '';
  document.getElementById('profEmail').value = user.email || '';
  document.getElementById('profPhone').value = user.phone || '';
  document.getElementById('profJoined').value = formatDate(user.created_at);
}

async function loadLocationsAndCategories() {
  const data = await apiFetch('/api/locations');
  locationsCatalog = data.locations || {};
  categoriesList = data.categories || [];
  supportCategoriesList = data.supportCategories || [];

  const filterCat = document.getElementById('filterCategory');
  const formCat = document.getElementById('compCategory');
  const citySelect = document.getElementById('compCity');
  const areaSelect = document.getElementById('compArea');
  const supportCatSelect = document.getElementById('supportCategory');

  filterCat.innerHTML = '<option value="All">All Categories</option>';
  formCat.innerHTML = '<option value="">Select category...</option>';
  categoriesList.forEach((cat) => {
    filterCat.insertAdjacentHTML('beforeend', `<option value="${escapeHtml(cat)}">${escapeHtml(cat)}</option>`);
    formCat.insertAdjacentHTML('beforeend', `<option value="${escapeHtml(cat)}">${escapeHtml(cat)}</option>`);
  });

  if (supportCatSelect) {
    supportCatSelect.innerHTML = '<option value="">Select topic...</option>';
    supportCategoriesList.forEach((sc) => {
      supportCatSelect.insertAdjacentHTML('beforeend', `<option value="${escapeHtml(sc)}">${escapeHtml(sc)}</option>`);
    });
  }

  citySelect.innerHTML = '<option value="">Select city...</option>';
  const cities = Object.keys(locationsCatalog);
  cities.forEach((city) => {
    citySelect.insertAdjacentHTML('beforeend', `<option value="${escapeHtml(city)}">${escapeHtml(city)}</option>`);
  });

  const populateAreas = (selectedCity) => {
    const areas = locationsCatalog[selectedCity] || [];
    if (areas.length === 0) {
      areaSelect.innerHTML = '<option value="">Select city first...</option>';
      areaSelect.disabled = true;
      return;
    }
    areaSelect.innerHTML = '<option value="">Select area / locality...</option>';
    areas.forEach((area) => {
      areaSelect.insertAdjacentHTML('beforeend', `<option value="${escapeHtml(area)}">${escapeHtml(area)}</option>`);
    });
    areaSelect.disabled = false;
  };

  citySelect.addEventListener('change', () => populateAreas(citySelect.value));

  if (cities.length === 1) {
    citySelect.value = cities[0];
    populateAreas(cities[0]);
  }
}

async function loadMyComplaints() {
  const container = document.getElementById('complaintsContainer');
  const loader = document.getElementById('complaintsLoading');
  loader.classList.remove('hidden');

  const params = new URLSearchParams();
  const search = document.getElementById('filterSearch').value.trim();
  const category = document.getElementById('filterCategory').value;
  const status = document.getElementById('filterStatus').value;

  if (search) params.set('search', search);
  if (category !== 'All') params.set('category', category);
  if (status !== 'All') params.set('status', status);

  try {
    const data = await apiFetch(`/api/complaints/my?${params.toString()}`);
    const s = data.summary || {};
    document.getElementById('statTotal').textContent = s.total || 0;
    document.getElementById('statPending').textContent = (s.submitted || 0) + (s.underReview || 0);
    document.getElementById('statInProgress').textContent = s.inProgress || 0;
    document.getElementById('statResolved').textContent = s.resolved || 0;

    if (!data.complaints || data.complaints.length === 0) {
      container.innerHTML = `
        <div class="empty-state" style="grid-column: 1 / -1;">
          <i class="fa-solid fa-seedling"></i>
          <h3>No complaints found</h3>
          <p>Submit a new park maintenance complaint or adjust your filters.</p>
        </div>
      `;
      return;
    }

    container.innerHTML = data.complaints.map((c) => {
      const thumbHtml = c.image
        ? `<img src="/uploads/${encodeURIComponent(c.image)}" alt="Complaint photo" class="complaint-thumb" data-view-id="${c.id}" />`
        : '';

      const responseHtml = c.admin_response
        ? `<div class="admin-reply-box"><strong>Admin Response:</strong> ${escapeHtml(c.admin_response)}</div>`
        : '';

      const landmarkHtml = c.location
        ? `<span><i class="fa-solid fa-map-pin"></i> ${escapeHtml(c.location)}</span>`
        : '';

      const mapLinkHtml = c.latitude !== null && c.longitude !== null
        ? `<a href="https://maps.google.com/?q=${c.latitude},${c.longitude}" target="_blank" rel="noopener noreferrer" style="color:var(--green-700); font-weight:600;">
             <i class="fa-solid fa-location-crosshairs"></i> Map
           </a>`
        : '';

      return `
        <article class="complaint-card">
          <div class="complaint-top">
            <div class="complaint-title">#${c.id} ${escapeHtml(c.title)}</div>
            <span class="badge ${statusBadgeClass(c.status)}">${escapeHtml(c.status)}</span>
          </div>
          <div class="complaint-meta">
            <span><i class="fa-solid fa-tag"></i> ${escapeHtml(c.category)}</span>
            <span class="badge ${priorityBadgeClass(c.priority)}">${escapeHtml(c.priority)} Priority</span>
          </div>
          <div class="complaint-meta">
            <span><i class="fa-solid fa-tree"></i> ${escapeHtml(c.park_name)}</span>
            <span><i class="fa-solid fa-location-dot"></i> ${escapeHtml(c.area)}, ${escapeHtml(c.city)}</span>
          </div>
          ${(landmarkHtml || mapLinkHtml) ? `<div class="complaint-meta">${landmarkHtml}${mapLinkHtml}</div>` : ''}
          <p class="complaint-desc">${escapeHtml(c.description)}</p>
          ${thumbHtml}
          ${responseHtml}
          <div class="complaint-footer">
            <div style="font-size: 0.76rem; color: var(--text-light);">
              <div>Submitted: ${formatDate(c.created_at)}</div>
              <div>Updated: ${formatDate(c.updated_at)}</div>
            </div>
            <button class="btn btn-outline btn-sm" data-track-id="${c.id}">
              <i class="fa-solid fa-timeline"></i> History
            </button>
          </div>
        </article>
      `;
    }).join('');
  } catch (err) {
    container.innerHTML = `
      <div class="empty-state" style="grid-column: 1 / -1; color:#b91c1c;">
        <i class="fa-solid fa-triangle-exclamation"></i>
        <h3>Unable to load complaints</h3>
        <p>${escapeHtml(err.message || 'Database error occurred while loading complaints.')}</p>
      </div>
    `;
    showToast(err.message, 'error');
  } finally {
    loader.classList.add('hidden');
  }
}

async function openComplaintDetail(complaintId) {
  const modal = document.getElementById('detailModal');
  const body = document.getElementById('detailModalBody');
  const titleEl = document.getElementById('detailModalTitle');

  body.innerHTML = '<div class="spinner"></div>';
  modal.classList.add('open');

  try {
    const data = await apiFetch(`/api/complaints/${complaintId}`);
    const c = data.complaint;
    titleEl.textContent = `Complaint #${c.id} – ${c.title}`;

    const photoBlock = c.image
      ? `<img src="/uploads/${encodeURIComponent(c.image)}" alt="Complaint photograph" style="width:100%; max-height:280px; object-fit:cover; border-radius:10px; margin:12px 0; border:1px solid var(--border);" />`
      : '';

    const gpsBlock = c.latitude !== null && c.longitude !== null
      ? `<p style="font-size:0.86rem; color:var(--text-muted); margin-bottom:8px;">
           <i class="fa-solid fa-location-crosshairs"></i>
           GPS: ${Number(c.latitude).toFixed(5)}, ${Number(c.longitude).toFixed(5)}
           (<a href="https://maps.google.com/?q=${c.latitude},${c.longitude}" target="_blank" rel="noopener noreferrer" style="color:var(--green-700); text-decoration:underline;">Open in Google Maps</a>)
         </p>`
      : '';

    const timelineHtml = (data.updates || []).map((u) => `
      <div class="timeline-item">
        <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
          <span class="badge ${statusBadgeClass(u.status)}">${escapeHtml(u.status)}</span>
          <span style="font-size:0.8rem; color:var(--text-light);">${formatDate(u.created_at)}</span>
        </div>
        <p style="font-size:0.88rem; margin-top:4px;">${escapeHtml(u.message || 'Status updated.')}</p>
        <span style="font-size:0.78rem; color:var(--text-muted);">By: ${escapeHtml(u.updated_by_name)}</span>
      </div>
    `).join('');

    body.innerHTML = `
      <div style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:10px;">
        <span class="badge ${statusBadgeClass(c.status)}">${escapeHtml(c.status)}</span>
        <span class="badge ${priorityBadgeClass(c.priority)}">${escapeHtml(c.priority)} Priority</span>
        <span class="badge status-submitted">${escapeHtml(c.category)}</span>
      </div>
      <p style="font-size:0.9rem; margin-bottom:6px;">
        <strong>Park:</strong> ${escapeHtml(c.park_name)} &bull;
        <strong>Area:</strong> ${escapeHtml(c.area)}, ${escapeHtml(c.city)}
      </p>
      ${c.location ? `<p style="font-size:0.88rem; margin-bottom:6px;"><strong>Landmark:</strong> ${escapeHtml(c.location)}</p>` : ''}
      ${gpsBlock}
      <p style="font-size:0.82rem; color:var(--text-light); margin-bottom:10px;">
        Submitted: ${formatDate(c.created_at)} &bull; Last Updated: ${formatDate(c.updated_at)}
      </p>
      <p style="font-size:0.93rem; color:var(--text-muted); margin-bottom:10px;">${escapeHtml(c.description)}</p>
      ${photoBlock}
      ${c.admin_response ? `<div class="admin-reply-box" style="margin:12px 0;"><strong>Official Admin Response:</strong><br/>${escapeHtml(c.admin_response)}</div>` : ''}
      <h4 style="margin-top:16px; color:var(--green-900);">Complaint History</h4>
      <div class="timeline">${timelineHtml}</div>
    `;
  } catch (err) {
    body.innerHTML = `<p style="color:#dc2626;">${escapeHtml(err.message)}</p>`;
  }
}

async function loadNotifications() {
  const container = document.getElementById('notificationsContainer');
  const sidebarBadge = document.getElementById('notifSidebarBadge');
  const topCount = document.getElementById('notifTopCount');

  try {
    const data = await apiFetch('/api/complaints/notifications');
    const unread = data.unreadCount || 0;

    topCount.textContent = unread;
    sidebarBadge.textContent = unread;
    sidebarBadge.classList.toggle('hidden', unread === 0);

    if (!data.notifications || data.notifications.length === 0) {
      container.innerHTML = `
        <div class="empty-state">
          <i class="fa-regular fa-bell-slash"></i>
          <h3>No notifications yet</h3>
          <p>Administrator status changes and responses for your complaints will appear here.</p>
        </div>
      `;
      return;
    }

    container.innerHTML = data.notifications.map((n) => `
      <div class="complaint-card" style="margin-bottom: 12px; ${n.is_read === 0 ? 'border-left: 4px solid var(--green-600); background: var(--green-50);' : ''}">
        <div class="complaint-top">
          <div>
            <strong>#${n.complaint_id} ${escapeHtml(n.complaint_title)}</strong>
            <div style="font-size:0.82rem; color:var(--text-muted);">${escapeHtml(n.park_name)} (${escapeHtml(n.area)}, ${escapeHtml(n.city)})</div>
          </div>
          <span class="badge ${statusBadgeClass(n.status)}">${escapeHtml(n.status)}</span>
        </div>
        <p style="font-size:0.9rem;">${escapeHtml(n.message)}</p>
        <div style="display:flex; justify-content:space-between; align-items:center; font-size:0.8rem; color:var(--text-light);">
          <span>By ${escapeHtml(n.admin_name)} &bull; ${formatDate(n.created_at)}</span>
          <button class="btn btn-outline btn-sm" data-track-id="${n.complaint_id}">View Complaint</button>
        </div>
      </div>
    `).join('');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function loadSupportTickets() {
  const container = document.getElementById('supportTicketsContainer');
  if (!container) return;

  try {
    const data = await apiFetch('/api/support/my');
    const tickets = data.tickets || [];

    if (tickets.length === 0) {
      container.innerHTML = `
        <div class="empty-state" style="padding: 24px 12px;">
          <i class="fa-solid fa-headset"></i>
          <h3>No support requests yet</h3>
          <p>Use the form above whenever you need help from the HDMC support team.</p>
        </div>
      `;
      return;
    }

    container.innerHTML = tickets.map((t) => `
      <div class="complaint-card" style="margin-bottom: 12px;">
        <div class="complaint-top">
          <div>
            <div class="complaint-title">#${t.id} ${escapeHtml(t.subject)}</div>
            <div style="font-size: 0.8rem; color: var(--text-muted);">${escapeHtml(t.category)} &bull; ${formatDate(t.created_at)}</div>
          </div>
          <span class="badge ${statusBadgeClass(t.status)}">${escapeHtml(t.status)}</span>
        </div>
        <p style="font-size: 0.9rem; color: var(--text-muted);">${escapeHtml(t.message)}</p>
        ${t.admin_reply ? `<div class="admin-reply-box"><strong>HDMC Support Reply:</strong> ${escapeHtml(t.admin_reply)}</div>` : ''}
      </div>
    `).join('');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function setupSubmitForm() {
  const form = document.getElementById('complaintForm');
  const imageInput = document.getElementById('compImage');
  const preview = document.getElementById('imagePreview');
  const submitAlert = document.getElementById('submitAlert');
  const submitBtn = document.getElementById('submitComplaintBtn');

  imageInput.addEventListener('change', () => {
    const file = imageInput.files[0];
    if (!file) {
      preview.classList.add('hidden');
      return;
    }
    const allowedTypes = ['image/jpeg', 'image/png', 'image/webp'];
    if (!allowedTypes.includes(file.type)) {
      showToast('Please select a JPG, PNG, or WebP image.', 'error');
      imageInput.value = '';
      preview.classList.add('hidden');
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      showToast('Image must be 5 MB or smaller.', 'error');
      imageInput.value = '';
      preview.classList.add('hidden');
      return;
    }
    const reader = new FileReader();
    reader.onload = (ev) => {
      preview.src = ev.target.result;
      preview.classList.remove('hidden');
    };
    reader.readAsDataURL(file);
  });

  document.getElementById('suggestBtn').addEventListener('click', async () => {
    const title = document.getElementById('compTitle').value.trim();
    const description = document.getElementById('compDescription').value.trim();
    const hintEl = document.getElementById('suggestHint');

    if (!title && !description) {
      showToast('Enter a title or description first.', 'info');
      return;
    }

    try {
      const result = await apiFetch('/api/complaints/suggest-category', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title, description })
      });
      document.getElementById('compCategory').value = result.suggestedCategory;
      hintEl.textContent = `Suggested "${result.suggestedCategory}" based on keywords.`;
      showToast('Category suggestion applied!', 'info');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('gpsBtn').addEventListener('click', () => {
    const gpsStatus = document.getElementById('gpsStatus');
    if (!navigator.geolocation) {
      gpsStatus.textContent = 'Geolocation is not supported by your browser.';
      return;
    }
    gpsStatus.textContent = 'Detecting your GPS coordinates...';
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        document.getElementById('compLat').value = pos.coords.latitude.toFixed(6);
        document.getElementById('compLng').value = pos.coords.longitude.toFixed(6);
        gpsStatus.textContent = 'GPS coordinates captured successfully!';
        showToast('GPS location captured.', 'success');
      },
      () => {
        gpsStatus.textContent = 'Location access denied or unavailable. You can still enter the landmark above.';
      },
      { enableHighAccuracy: true, timeout: 8000 }
    );
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    submitAlert.classList.remove('show');
    submitBtn.disabled = true;
    submitBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Submitting...';

    const formData = new FormData();
    formData.append('title', document.getElementById('compTitle').value.trim());
    formData.append('description', document.getElementById('compDescription').value.trim());
    formData.append('category', document.getElementById('compCategory').value);
    formData.append('city', document.getElementById('compCity').value);
    formData.append('area', document.getElementById('compArea').value);
    formData.append('park_name', document.getElementById('compPark').value.trim());
    formData.append('location', document.getElementById('compLocation').value.trim());
    formData.append('latitude', document.getElementById('compLat').value.trim());
    formData.append('longitude', document.getElementById('compLng').value.trim());

    if (imageInput.files[0]) {
      formData.append('image', imageInput.files[0]);
    }

    try {
      await apiFetch('/api/complaints', {
        method: 'POST',
        body: formData
      });
      showToast('Complaint submitted successfully!', 'success');
      form.reset();
      const cities = Object.keys(locationsCatalog);
      if (cities.length === 1) {
        document.getElementById('compCity').value = cities[0];
        document.getElementById('compCity').dispatchEvent(new Event('change'));
      } else {
        document.getElementById('compArea').innerHTML = '<option value="">Select city first...</option>';
        document.getElementById('compArea').disabled = true;
      }
      preview.classList.add('hidden');
      document.getElementById('suggestHint').textContent = '';
      document.getElementById('gpsStatus').textContent = '';
      switchSection('overviewSection');
      await loadMyComplaints();
    } catch (err) {
      submitAlert.textContent = err.message;
      submitAlert.classList.add('show');
    } finally {
      submitBtn.disabled = false;
      submitBtn.innerHTML = '<i class="fa-solid fa-paper-plane"></i> Submit Complaint';
    }
  });
}

function setupSupportForm() {
  const form = document.getElementById('supportForm');
  const alertEl = document.getElementById('supportAlert');
  const btn = document.getElementById('submitSupportBtn');

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    alertEl.classList.remove('show');
    btn.disabled = true;
    btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Sending...';

    try {
      await apiFetch('/api/support', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          subject: document.getElementById('supportSubject').value.trim(),
          category: document.getElementById('supportCategory').value,
          message: document.getElementById('supportMessage').value.trim()
        })
      });
      showToast('Support request sent!', 'success');
      form.reset();
      await loadSupportTickets();
    } catch (err) {
      alertEl.textContent = err.message;
      alertEl.classList.add('show');
    } finally {
      btn.disabled = false;
      btn.innerHTML = '<i class="fa-solid fa-paper-plane"></i> Send Support Request';
    }
  });
}

function setupProfileForm() {
  const form = document.getElementById('profileForm');
  const alertEl = document.getElementById('profileAlert');
  const btn = document.getElementById('saveProfileBtn');

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    alertEl.classList.remove('show');
    btn.disabled = true;

    try {
      const data = await apiFetch('/api/auth/profile', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: document.getElementById('profName').value.trim(),
          phone: document.getElementById('profPhone').value.trim()
        })
      });
      currentUser = data.user;
      document.getElementById('citizenUserName').textContent = currentUser.name;
      document.getElementById('welcomeHeading').textContent = `Welcome back, ${currentUser.name}`;
      populateProfileForm(currentUser);
      showToast('Profile updated!', 'success');
    } catch (err) {
      alertEl.textContent = err.message;
      alertEl.classList.add('show');
    } finally {
      btn.disabled = false;
    }
  });
}

document.addEventListener('DOMContentLoaded', async () => {
  const ok = await ensureCitizenSession();
  if (!ok) return;

  await loadLocationsAndCategories().catch((err) => {
    showToast(err.message || 'Unable to load city/area options.', 'error');
  });

  document.querySelectorAll('.sidebar-link[data-section], .mobile-bottom-btn[data-section]').forEach((btn) => {
    btn.addEventListener('click', () => {
      switchSection(btn.dataset.section);
      if (btn.dataset.section === 'notificationsSection') {
        loadNotifications();
      } else if (btn.dataset.section === 'supportSection') {
        loadSupportTickets();
      }
    });
  });

  document.getElementById('goToSubmitBtn').addEventListener('click', () => switchSection('submitSection'));
  document.getElementById('bannerSubmitBtn').addEventListener('click', () => switchSection('submitSection'));
  document.getElementById('bannerSupportBtn').addEventListener('click', () => {
    switchSection('supportSection');
    loadSupportTickets();
  });
  document.getElementById('quickNotifBtn').addEventListener('click', () => {
    switchSection('notificationsSection');
    loadNotifications();
  });
  document.getElementById('mobileSidebarToggle').addEventListener('click', () => {
    document.getElementById('sidebar').classList.toggle('open');
    document.getElementById('sidebarBackdrop').classList.toggle('open');
  });
  document.getElementById('sidebarBackdrop').addEventListener('click', closeMobileSidebar);
  document.getElementById('logoutBtn').addEventListener('click', logoutUser);

  document.getElementById('filterSearch').addEventListener('input', loadMyComplaints);
  document.getElementById('filterCategory').addEventListener('change', loadMyComplaints);
  document.getElementById('filterStatus').addEventListener('change', loadMyComplaints);
  document.getElementById('resetFiltersBtn').addEventListener('click', () => {
    document.getElementById('filterSearch').value = '';
    document.getElementById('filterCategory').value = 'All';
    document.getElementById('filterStatus').value = 'All';
    loadMyComplaints();
  });

  document.getElementById('markReadBtn').addEventListener('click', async () => {
    try {
      await apiFetch('/api/complaints/notifications/read', { method: 'POST' });
      showToast('All notifications marked as read.', 'success');
      await loadNotifications();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  const detailModal = document.getElementById('detailModal');
  document.getElementById('closeDetailModal').addEventListener('click', () => {
    detailModal.classList.remove('open');
  });
  detailModal.addEventListener('click', (e) => {
    if (e.target === detailModal) detailModal.classList.remove('open');
  });

  document.body.addEventListener('click', (e) => {
    const trackBtn = e.target.closest('[data-track-id], [data-view-id]');
    if (trackBtn) {
      const id = trackBtn.dataset.trackId || trackBtn.dataset.viewId;
      openComplaintDetail(id);
    }
  });

  setupSubmitForm();
  setupSupportForm();
  setupProfileForm();
  await Promise.all([loadMyComplaints(), loadNotifications(), loadSupportTickets()]);
});
