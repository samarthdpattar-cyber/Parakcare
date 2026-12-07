/**
 * Area Admin Dashboard logic: strict admin session guard, locked assigned location display,
 * area-scoped KPI cards, complaint management table with landmark/GPS, Citizen Support tickets,
 * detail/history panel, status/priority/response updates, and area Chart.js reports.
 */

let statusChartInstance = null;
let categoryChartInstance = null;
let currentAdmin = null;
let cachedSupportTickets = [];
let cachedAdminNotifications = [];
let adminPollTimer = null;
let lastKnownUnreadCount = null;

function closeAdminMobileSidebar() {
  document.getElementById('sidebar')?.classList.remove('open');
  document.getElementById('sidebarBackdrop')?.classList.remove('open');
}

function switchAdminSection(sectionId) {
  document.querySelectorAll('.dashboard-section').forEach((sec) => {
    sec.classList.toggle('hidden', sec.id !== sectionId);
  });
  document.querySelectorAll('.sidebar-link[data-section], .mobile-bottom-btn[data-section]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.section === sectionId);
  });
  closeAdminMobileSidebar();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

async function ensureAdminSession() {
  try {
    const data = await apiFetch('/api/auth/me');
    if (!data.user) {
      window.location.href = '/login.html?mode=admin';
      return false;
    }
    if (data.user.role !== 'admin') {
      window.location.href = '/citizen-dashboard.html';
      return false;
    }
    currentAdmin = data.user;
    const areaLabel = currentAdmin.assigned_area === 'HDMC'
      ? `HDMC – ${currentAdmin.assigned_city} Corporation`
      : `${currentAdmin.assigned_area}, ${currentAdmin.assigned_city}`;
    document.getElementById('adminUserName').textContent = currentAdmin.name;
    document.getElementById('adminAssignedArea').textContent = areaLabel;
    document.getElementById('areaTitleLabel').textContent = areaLabel;
    document.getElementById('reportLocationBadge').textContent = areaLabel;
    return true;
  } catch (_err) {
    window.location.href = '/login.html?mode=admin';
    return false;
  }
}

async function loadFilterCategories() {
  const data = await apiFetch('/api/locations');
  const select = document.getElementById('adminFilterCategory');
  select.innerHTML = '<option value="All">All Categories</option>';
  (data.categories || []).forEach((cat) => {
    select.insertAdjacentHTML('beforeend', `<option value="${escapeHtml(cat)}">${escapeHtml(cat)}</option>`);
  });
}

function renderCharts(byStatus, byCategory) {
  if (typeof Chart === 'undefined') {
    return;
  }

  const statusCanvas = document.getElementById('statusChart');
  const categoryCanvas = document.getElementById('categoryChart');

  if (statusChartInstance) statusChartInstance.destroy();
  if (categoryChartInstance) categoryChartInstance.destroy();

  const statusLabels = byStatus.map((item) => item.status);
  const statusCounts = byStatus.map((item) => item.count);
  const statusColors = statusLabels.map((label) => {
    const map = {
      'Submitted': '#94a3b8',
      'Under Review': '#f59e0b',
      'In Progress': '#3b82f6',
      'Resolved': '#16a34a',
      'Rejected': '#ef4444'
    };
    return map[label] || '#64748b';
  });

  statusChartInstance = new Chart(statusCanvas, {
    type: 'doughnut',
    data: {
      labels: statusLabels,
      datasets: [{
        data: statusCounts,
        backgroundColor: statusColors,
        borderWidth: 2,
        borderColor: '#ffffff'
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: { legend: { position: 'bottom' } }
    }
  });

  categoryChartInstance = new Chart(categoryCanvas, {
    type: 'bar',
    data: {
      labels: byCategory.map((item) => item.category),
      datasets: [{
        label: 'Complaints',
        data: byCategory.map((item) => item.count),
        backgroundColor: '#16a34a',
        borderRadius: 6
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: { legend: { display: false } },
      scales: {
        y: { beginAtZero: true, ticks: { precision: 0 } }
      }
    }
  });
}

async function loadAdminStats() {
  try {
    const data = await apiFetch('/api/admin/stats');
    const t = data.totals || {};

    document.getElementById('adminStatTotal').textContent = t.total || 0;
    document.getElementById('adminStatPending').textContent = t.pending || 0;
    document.getElementById('adminStatReview').textContent = t.underReview || 0;
    document.getElementById('adminStatProgress').textContent = t.inProgress || 0;
    document.getElementById('adminStatResolved').textContent = t.resolved || 0;

    document.getElementById('areaResolutionRate').textContent = `${t.resolutionRate || 0}%`;
    document.getElementById('areaHighUrgentCount').textContent = t.highPriorityOpen || 0;

    renderCharts(data.byStatus || [], data.byCategory || []);
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function loadAdminComplaints() {
  const loader = document.getElementById('adminComplaintsLoader');
  const tbody = document.getElementById('adminComplaintsTableBody');
  loader.classList.remove('hidden');

  const params = new URLSearchParams();
  const search = document.getElementById('adminSearch').value.trim();
  const category = document.getElementById('adminFilterCategory').value;
  const status = document.getElementById('adminFilterStatus').value;
  const priority = document.getElementById('adminFilterPriority').value;

  if (search) params.set('search', search);
  if (category !== 'All') params.set('category', category);
  if (status !== 'All') params.set('status', status);
  if (priority !== 'All') params.set('priority', priority);

  try {
    const data = await apiFetch(`/api/admin/complaints?${params.toString()}`);
    const complaints = data.complaints || [];

    if (complaints.length === 0) {
      tbody.innerHTML = `
        <tr>
          <td colspan="9" style="text-align:center; padding:32px; color:var(--text-muted);">
            No complaints found in ${escapeHtml(currentAdmin.assigned_area)}, ${escapeHtml(currentAdmin.assigned_city)} matching your filters.
          </td>
        </tr>
      `;
      return;
    }

    tbody.innerHTML = complaints.map((c) => {
      const photoCell = c.image
        ? `<img src="/uploads/${encodeURIComponent(c.image)}" alt="Issue photo" class="table-thumb" data-photo="${encodeURIComponent(c.image)}" />`
        : '<span style="color:var(--text-light); font-size:0.8rem;">None</span>';

      const gpsHtml = c.latitude !== null && c.longitude !== null
        ? `<a href="https://maps.google.com/?q=${c.latitude},${c.longitude}" target="_blank" rel="noopener noreferrer" style="color:var(--green-700); font-weight:600; margin-left:6px;">GPS Map</a>`
        : '';

      return `
        <tr>
          <td><strong>#${c.id}</strong></td>
          <td>
            <div style="font-weight:700;">${escapeHtml(c.title)}</div>
            <div style="font-size:0.8rem; color:var(--text-muted);">
              <i class="fa-solid fa-tree"></i> ${escapeHtml(c.park_name)} &bull; ${escapeHtml(c.area)}
            </div>
            ${(c.location || gpsHtml) ? `<div style="font-size:0.78rem; color:var(--text-light);"><i class="fa-solid fa-map-pin"></i> ${escapeHtml(c.location || 'Coordinates')}${gpsHtml}</div>` : ''}
          </td>
          <td>${escapeHtml(c.category)}</td>
          <td>
            <div>${escapeHtml(c.citizen_name)}</div>
            <div style="font-size:0.78rem; color:var(--text-light);">${escapeHtml(c.citizen_phone || c.citizen_email)}</div>
          </td>
          <td>${photoCell}</td>
          <td><span class="badge ${priorityBadgeClass(c.priority)}">${escapeHtml(c.priority)}</span></td>
          <td><span class="badge ${statusBadgeClass(c.status)}">${escapeHtml(c.status)}</span></td>
          <td style="font-size:0.8rem; color:var(--text-muted);">${formatDate(c.created_at)}</td>
          <td>
            <button class="btn btn-primary btn-sm" data-manage-id="${c.id}">
              <i class="fa-solid fa-pen-to-square"></i> View / Update
            </button>
          </td>
        </tr>
      `;
    }).join('');
  } catch (err) {
    tbody.innerHTML = `
      <tr>
        <td colspan="9" style="text-align:center; padding:28px; color:#b91c1c; font-weight:600;">
          <i class="fa-solid fa-triangle-exclamation"></i> Failed to load complaints from database: ${escapeHtml(err.message)}
        </td>
      </tr>
    `;
    showToast(err.message, 'error');
  } finally {
    loader.classList.add('hidden');
  }
}

async function markAdminNotificationRead(notifId) {
  await apiFetch(`/api/admin/notifications/${notifId}/read`, { method: 'POST' });
}

async function markAllAdminNotificationsRead() {
  try {
    await apiFetch('/api/admin/notifications/read', { method: 'POST' });
    showToast('All notifications marked as read.', 'success');
    await loadAdminNotifications({ silent: true });
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function renderAdminNotifications(notifications, unreadCount) {
  const topBadge = document.getElementById('adminNotifTopCount');
  const sidebarBadge = document.getElementById('adminNotifSidebarBadge');
  const totalLabel = document.getElementById('adminNotifTotalLabel');
  const dropdownList = document.getElementById('adminNotifDropdownList');
  const historyContainer = document.getElementById('adminNotificationsContainer');

  if (topBadge) {
    topBadge.textContent = unreadCount;
    topBadge.classList.toggle('is-zero', unreadCount === 0);
  }
  if (sidebarBadge) {
    sidebarBadge.textContent = unreadCount;
    sidebarBadge.classList.toggle('hidden', unreadCount === 0);
  }
  if (totalLabel) {
    totalLabel.textContent = notifications.length;
  }

  if (dropdownList) {
    if (notifications.length === 0) {
      dropdownList.innerHTML = `
        <div style="padding:20px 14px; text-align:center; font-size:0.86rem; color:var(--text-muted);">
          No area notifications yet.
        </div>
      `;
    } else {
      dropdownList.innerHTML = notifications.slice(0, 8).map((n) => `
        <div class="notif-item ${n.is_read === 0 ? 'unread' : ''}" data-notif-open="${n.complaint_id}" data-notif-id="${n.id}" data-notif-read="${n.is_read}">
          <div class="notif-item-top">
            <div class="notif-item-title">${escapeHtml(n.title)}</div>
            <span class="badge ${n.is_read === 0 ? 'priority-high' : 'status-submitted'}">${n.is_read === 0 ? 'New' : 'Read'}</span>
          </div>
          <div class="notif-item-meta">
            Complaint <strong>#${n.complaint_id}</strong> &bull; ${escapeHtml(n.park_name || '')} (${escapeHtml(n.area)}, ${escapeHtml(n.city)})
          </div>
          <div class="notif-item-footer">
            <span><i class="fa-regular fa-clock"></i> ${formatDate(n.created_at)}</span>
            <span style="color:var(--green-700); font-weight:600;">Open &rarr;</span>
          </div>
        </div>
      `).join('');
    }
  }

  if (historyContainer) {
    if (notifications.length === 0) {
      historyContainer.innerHTML = `
        <div class="empty-state">
          <i class="fa-regular fa-bell-slash"></i>
          <h3>No notifications yet</h3>
          <p>When citizens submit complaints in your assigned area, alerts will appear here and stay in history.</p>
        </div>
      `;
      return;
    }

    historyContainer.innerHTML = notifications.map((n) => `
      <div class="complaint-card" style="margin-bottom: 12px; ${n.is_read === 0 ? 'border-left: 4px solid var(--green-600); background: var(--green-50);' : ''}">
        <div class="complaint-top">
          <div>
            <div class="complaint-title">${escapeHtml(n.title)}</div>
            <div style="font-size:0.84rem; color:var(--text-muted);">
              Complaint <strong>#${n.complaint_id}</strong> &bull; ${escapeHtml(n.message || '')}
            </div>
          </div>
          <span class="badge ${n.is_read === 0 ? 'priority-high' : 'status-submitted'}">${n.is_read === 0 ? 'Unread' : 'Read'}</span>
        </div>
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-top:10px; font-size:0.82rem; color:var(--text-light);">
          <span><i class="fa-regular fa-clock"></i> Submitted: ${formatDate(n.created_at)} &bull; Status: ${escapeHtml(n.complaint_status || 'Submitted')}</span>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            ${n.is_read === 0 ? `<button type="button" class="btn btn-outline btn-sm" data-mark-read-id="${n.id}">Mark as Read</button>` : ''}
            <button type="button" class="btn btn-primary btn-sm" data-notif-open="${n.complaint_id}" data-notif-id="${n.id}" data-notif-read="${n.is_read}">
              <i class="fa-solid fa-folder-open"></i> Open Complaint #${n.complaint_id}
            </button>
          </div>
        </div>
      </div>
    `).join('');
  }
}

async function loadAdminNotifications(options = {}) {
  const { silent = false } = options;
  const historyContainer = document.getElementById('adminNotificationsContainer');
  try {
    const data = await apiFetch('/api/admin/notifications');
    cachedAdminNotifications = data.notifications || [];
    const unread = Number(data.unreadCount || 0);

    if (lastKnownUnreadCount !== null && unread > lastKnownUnreadCount) {
      showToast('New complaint notification received in your area!', 'info');
      await Promise.all([loadAdminStats(), loadAdminComplaints()]);
    }
    lastKnownUnreadCount = unread;

    renderAdminNotifications(cachedAdminNotifications, unread);
  } catch (err) {
    if (historyContainer && !silent) {
      historyContainer.innerHTML = `
        <div class="empty-state" style="color:#b91c1c;">
          <i class="fa-solid fa-triangle-exclamation"></i>
          <h3>Unable to load notifications</h3>
          <p>${escapeHtml(err.message)}</p>
        </div>
      `;
    }
    if (!silent) {
      showToast(err.message, 'error');
    }
  }
}

async function loadAdminSupportTickets() {
  const tbody = document.getElementById('adminSupportTableBody');
  if (!tbody) return;

  try {
    const data = await apiFetch('/api/admin/support');
    cachedSupportTickets = data.tickets || [];

    if (cachedSupportTickets.length === 0) {
      tbody.innerHTML = `
        <tr>
          <td colspan="7" style="text-align:center; padding:28px; color:var(--text-muted);">
            No citizen support tickets submitted yet.
          </td>
        </tr>
      `;
      return;
    }

    tbody.innerHTML = cachedSupportTickets.map((t) => `
      <tr>
        <td><strong>#${t.id}</strong></td>
        <td>
          <div style="font-weight:700;">${escapeHtml(t.subject)}</div>
          <div style="font-size:0.82rem; color:var(--text-muted);">${escapeHtml(t.message)}</div>
          ${t.admin_reply ? `<div style="font-size:0.8rem; color:var(--green-800); margin-top:4px;"><strong>Reply:</strong> ${escapeHtml(t.admin_reply)}</div>` : ''}
        </td>
        <td>${escapeHtml(t.category)}</td>
        <td>
          <div>${escapeHtml(t.citizen_name)}</div>
          <div style="font-size:0.78rem; color:var(--text-light);">${escapeHtml(t.citizen_phone || t.citizen_email)}</div>
        </td>
        <td><span class="badge ${statusBadgeClass(t.status)}">${escapeHtml(t.status)}</span></td>
        <td style="font-size:0.8rem; color:var(--text-muted);">${formatDate(t.created_at)}</td>
        <td>
          <button class="btn btn-outline btn-sm" data-support-id="${t.id}">
            <i class="fa-solid fa-reply"></i> Reply
          </button>
        </td>
      </tr>
    `).join('');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function openSupportReplyModal(ticketId) {
  const ticket = cachedSupportTickets.find((t) => String(t.id) === String(ticketId));
  if (!ticket) return;

  document.getElementById('editSupportId').value = ticket.id;
  document.getElementById('supportModalTitle').textContent = `Support Ticket #${ticket.id}`;
  document.getElementById('editSupportStatus').value = ticket.status;
  document.getElementById('editSupportReply').value = ticket.admin_reply || '';
  document.getElementById('supportTicketSummary').innerHTML = `
    <p style="font-weight:700; margin-bottom:4px;">${escapeHtml(ticket.subject)}</p>
    <p style="font-size:0.84rem; color:var(--text-muted); margin-bottom:6px;">
      From <strong>${escapeHtml(ticket.citizen_name)}</strong> (${escapeHtml(ticket.citizen_phone || ticket.citizen_email)}) &bull; ${escapeHtml(ticket.category)}
    </p>
    <p style="font-size:0.9rem;">${escapeHtml(ticket.message)}</p>
  `;
  document.getElementById('supportReplyModal').classList.add('open');
}

async function openManageModal(complaintId) {
  const modal = document.getElementById('manageModal');
  const summaryEl = document.getElementById('manageComplaintSummary');
  const historyEl = document.getElementById('manageComplaintHistory');

  summaryEl.innerHTML = '<div class="spinner"></div>';
  historyEl.innerHTML = '';
  modal.classList.add('open');

  try {
    const data = await apiFetch(`/api/admin/complaints/${complaintId}`);
    const c = data.complaint;

    document.getElementById('editComplaintId').value = c.id;
    document.getElementById('manageModalTitle').textContent = `Complaint #${c.id} – ${c.title}`;
    document.getElementById('editStatus').value = c.status;
    document.getElementById('editPriority').value = c.priority;
    document.getElementById('editResponse').value = c.admin_response || '';

    const photoHtml = c.image
      ? `<img src="/uploads/${encodeURIComponent(c.image)}" alt="Complaint photograph" style="width:100%; max-height:240px; object-fit:cover; border-radius:10px; margin-top:10px; border:1px solid var(--border); cursor:pointer;" data-photo="${encodeURIComponent(c.image)}" />`
      : '<p style="font-size:0.84rem; color:var(--text-light); margin-top:8px;">No photograph uploaded.</p>';

    const gpsHtml = c.latitude !== null && c.longitude !== null
      ? `<p style="font-size:0.86rem; color:var(--text-muted); margin-bottom:6px;">
           <i class="fa-solid fa-location-crosshairs"></i>
           GPS: ${Number(c.latitude).toFixed(5)}, ${Number(c.longitude).toFixed(5)}
           (<a href="https://maps.google.com/?q=${c.latitude},${c.longitude}" target="_blank" rel="noopener noreferrer" style="color:var(--green-700); text-decoration:underline;">Open in Google Maps</a>)
         </p>`
      : '';

    summaryEl.innerHTML = `
      <div style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:10px;">
        <span class="badge ${statusBadgeClass(c.status)}">${escapeHtml(c.status)}</span>
        <span class="badge ${priorityBadgeClass(c.priority)}">${escapeHtml(c.priority)} Priority</span>
        <span class="badge status-submitted">${escapeHtml(c.category)}</span>
      </div>
      <p style="font-size:0.88rem; margin-bottom:4px;">
        <strong>Park:</strong> ${escapeHtml(c.park_name)} &bull; <strong>Area:</strong> ${escapeHtml(c.area)}, ${escapeHtml(c.city)}
      </p>
      ${c.location ? `<p style="font-size:0.88rem; margin-bottom:4px;"><strong>Landmark:</strong> ${escapeHtml(c.location)}</p>` : ''}
      ${gpsHtml}
      <p style="font-size:0.88rem; color:var(--text-muted); margin-bottom:8px;">
        <strong>Citizen:</strong> ${escapeHtml(c.citizen_name)} &bull;
        <strong>Email:</strong> ${escapeHtml(c.citizen_email)} &bull;
        <strong>Phone:</strong> ${escapeHtml(c.citizen_phone || 'N/A')}
      </p>
      <p style="font-size:0.92rem;">${escapeHtml(c.description)}</p>
      ${photoHtml}
    `;

    const timelineHtml = (data.updates || []).map((u) => `
      <div class="timeline-item">
        <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
          <span class="badge ${statusBadgeClass(u.status)}">${escapeHtml(u.status)}</span>
          <span style="font-size:0.78rem; color:var(--text-light);">${formatDate(u.created_at)}</span>
        </div>
        <p style="font-size:0.86rem; margin-top:4px;">${escapeHtml(u.message)}</p>
        <span style="font-size:0.76rem; color:var(--text-muted);">By: ${escapeHtml(u.updated_by_name)}</span>
      </div>
    `).join('');

    historyEl.innerHTML = `
      <h4 style="color:var(--green-900); margin-bottom:8px;">Complaint History</h4>
      <div class="timeline">${timelineHtml}</div>
    `;
  } catch (err) {
    summaryEl.innerHTML = `<p style="color:#dc2626;">${escapeHtml(err.message)}</p>`;
  }
}

document.addEventListener('DOMContentLoaded', async () => {
  const ok = await ensureAdminSession();
  if (!ok) return;

  await loadFilterCategories().catch((err) => {
    showToast(err.message || 'Unable to load filter categories.', 'error');
  });

  document.querySelectorAll('.sidebar-link[data-section], .mobile-bottom-btn[data-section]').forEach((btn) => {
    btn.addEventListener('click', () => {
      switchAdminSection(btn.dataset.section);
      if (btn.dataset.section === 'adminReportsSection') {
        loadAdminStats();
      } else if (btn.dataset.section === 'adminSupportSection') {
        loadAdminSupportTickets();
      } else if (btn.dataset.section === 'adminNotificationsSection') {
        loadAdminNotifications();
      }
    });
  });

  const notifWrap = document.getElementById('adminNotifWrap');
  const notifDropdown = document.getElementById('adminNotifDropdown');
  document.getElementById('adminNotifBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    notifDropdown?.classList.toggle('hidden');
    if (notifDropdown && !notifDropdown.classList.contains('hidden')) {
      loadAdminNotifications({ silent: true });
    }
  });
  document.getElementById('adminViewAllNotifBtn')?.addEventListener('click', () => {
    notifDropdown?.classList.add('hidden');
    switchAdminSection('adminNotificationsSection');
    loadAdminNotifications();
  });
  document.getElementById('adminMarkAllReadQuickBtn')?.addEventListener('click', markAllAdminNotificationsRead);
  document.getElementById('adminMarkAllReadBtn')?.addEventListener('click', markAllAdminNotificationsRead);
  document.getElementById('adminRefreshNotifBtn')?.addEventListener('click', () => loadAdminNotifications());
  document.addEventListener('click', (e) => {
    if (notifWrap && !notifWrap.contains(e.target)) {
      notifDropdown?.classList.add('hidden');
    }
  });

  document.getElementById('mobileSidebarToggle').addEventListener('click', () => {
    document.getElementById('sidebar').classList.toggle('open');
    document.getElementById('sidebarBackdrop').classList.toggle('open');
  });
  document.getElementById('sidebarBackdrop').addEventListener('click', closeAdminMobileSidebar);
  document.getElementById('logoutBtn').addEventListener('click', logoutUser);
  document.getElementById('mobileLogoutBtn')?.addEventListener('click', logoutUser);

  document.getElementById('adminSearch').addEventListener('input', loadAdminComplaints);
  document.getElementById('adminFilterCategory').addEventListener('change', loadAdminComplaints);
  document.getElementById('adminFilterStatus').addEventListener('change', loadAdminComplaints);
  document.getElementById('adminFilterPriority').addEventListener('change', loadAdminComplaints);

  const manageModal = document.getElementById('manageModal');
  const photoModal = document.getElementById('photoModal');
  const supportModal = document.getElementById('supportReplyModal');

  document.getElementById('closeManageModal').addEventListener('click', () => manageModal.classList.remove('open'));
  document.getElementById('closePhotoModal').addEventListener('click', () => photoModal.classList.remove('open'));
  document.getElementById('closeSupportModal').addEventListener('click', () => supportModal.classList.remove('open'));
  manageModal.addEventListener('click', (e) => {
    if (e.target === manageModal) manageModal.classList.remove('open');
  });
  photoModal.addEventListener('click', (e) => {
    if (e.target === photoModal) photoModal.classList.remove('open');
  });
  supportModal.addEventListener('click', (e) => {
    if (e.target === supportModal) supportModal.classList.remove('open');
  });

  document.body.addEventListener('click', async (e) => {
    const notifOpenEl = e.target.closest('[data-notif-open]');
    if (notifOpenEl) {
      const complaintId = notifOpenEl.dataset.notifOpen;
      const notifId = notifOpenEl.dataset.notifId;
      const isRead = notifOpenEl.dataset.notifRead;
      document.getElementById('adminNotifDropdown')?.classList.add('hidden');
      if (notifId && isRead === '0') {
        try {
          await markAdminNotificationRead(notifId);
          await loadAdminNotifications({ silent: true });
        } catch (err) {
          showToast(err.message, 'error');
        }
      }
      openManageModal(complaintId);
      return;
    }
    const markReadBtn = e.target.closest('[data-mark-read-id]');
    if (markReadBtn) {
      try {
        await markAdminNotificationRead(markReadBtn.dataset.markReadId);
        showToast('Notification marked as read.', 'success');
        await loadAdminNotifications({ silent: true });
      } catch (err) {
        showToast(err.message, 'error');
      }
      return;
    }
    const manageBtn = e.target.closest('[data-manage-id]');
    if (manageBtn) {
      openManageModal(manageBtn.dataset.manageId);
      return;
    }
    const supportBtn = e.target.closest('[data-support-id]');
    if (supportBtn) {
      openSupportReplyModal(supportBtn.dataset.supportId);
      return;
    }
    const imgEl = e.target.closest('[data-photo]');
    if (imgEl) {
      document.getElementById('photoModalImg').src = `/uploads/${imgEl.dataset.photo}`;
      photoModal.classList.add('open');
    }
  });

  document.getElementById('manageComplaintForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('editComplaintId').value;
    const btn = document.getElementById('saveUpdateBtn');
    btn.disabled = true;
    btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Saving...';

    try {
      await apiFetch(`/api/admin/complaints/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          status: document.getElementById('editStatus').value,
          priority: document.getElementById('editPriority').value,
          admin_response: document.getElementById('editResponse').value.trim()
        })
      });
      showToast('Complaint updated and citizen notified!', 'success');
      manageModal.classList.remove('open');
      await Promise.all([loadAdminStats(), loadAdminComplaints()]);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.innerHTML = '<i class="fa-solid fa-floppy-disk"></i> Save Update &amp; Notify Citizen';
    }
  });

  document.getElementById('supportReplyForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('editSupportId').value;
    const btn = document.getElementById('saveSupportBtn');
    btn.disabled = true;

    try {
      await apiFetch(`/api/admin/support/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          status: document.getElementById('editSupportStatus').value,
          admin_reply: document.getElementById('editSupportReply').value.trim()
        })
      });
      showToast('Support ticket updated!', 'success');
      supportModal.classList.remove('open');
      await loadAdminSupportTickets();
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  await Promise.all([
    loadAdminStats(),
    loadAdminComplaints(),
    loadAdminSupportTickets(),
    loadAdminNotifications()
  ]);

  // Poll every 10 seconds for new area complaint notifications without manual page reload
  if (adminPollTimer) {
    clearInterval(adminPollTimer);
  }
  adminPollTimer = setInterval(() => {
    if (document.visibilityState === 'hidden') return;
    loadAdminNotifications({ silent: true });
  }, 10000);
});
