/**
 * Shared client-side helpers, PWA registration, and Install App popup across ParkCare pages.
 */

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function formatDate(dateStr) {
  if (!dateStr) return '—';
  const normalized = dateStr.includes('T') ? dateStr : dateStr.replace(' ', 'T') + 'Z';
  const d = new Date(normalized);
  if (Number.isNaN(d.getTime())) return dateStr;
  return d.toLocaleString(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short'
  });
}

function statusBadgeClass(status) {
  const map = {
    'Submitted': 'status-submitted',
    'Under Review': 'status-under-review',
    'In Progress': 'status-in-progress',
    'Resolved': 'status-resolved',
    'Rejected': 'status-rejected',
    'Open': 'status-open',
    'In Review': 'status-in-review'
  };
  return map[status] || 'status-submitted';
}

function priorityBadgeClass(priority) {
  const map = {
    'Low': 'priority-low',
    'Medium': 'priority-medium',
    'High': 'priority-high',
    'Urgent': 'priority-urgent'
  };
  return map[priority] || 'priority-medium';
}

function ensureToastContainer() {
  let container = document.getElementById('toastContainer');
  if (!container) {
    container = document.createElement('div');
    container.id = 'toastContainer';
    container.className = 'toast-container';
    document.body.appendChild(container);
  }
  return container;
}

function showToast(message, type = 'success') {
  const container = ensureToastContainer();
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;

  const icon = type === 'error'
    ? 'fa-circle-exclamation'
    : type === 'info'
      ? 'fa-circle-info'
      : 'fa-circle-check';

  toast.innerHTML = `<i class="fa-solid ${icon}"></i><span>${escapeHtml(message)}</span>`;
  container.appendChild(toast);

  setTimeout(() => {
    toast.remove();
  }, 3600);
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Unable to read selected image.'));
    reader.readAsDataURL(file);
  });
}

async function apiFetch(url, options = {}) {
  if (window.AndroidDb) {
    const method = (options.method || 'GET').toUpperCase();
    let bodyStr = '';

    if (options.body instanceof FormData) {
      const obj = {};
      for (const [key, val] of options.body.entries()) {
        if (val instanceof File) {
          if (val.size > 0) {
            obj.imageBase64 = await readFileAsDataUrl(val);
          }
        } else {
          obj[key] = val;
        }
      }
      bodyStr = JSON.stringify(obj);
    } else if (typeof options.body === 'string') {
      bodyStr = options.body;
    }

    const raw = window.AndroidDb.request(method, url, bodyStr);
    const parsed = JSON.parse(raw);
    if (parsed.status >= 400) {
      throw new Error((parsed.data && parsed.data.error) || `Request failed (${parsed.status})`);
    }
    return parsed.data || {};
  }

  const response = await fetch(url, {
    credentials: 'same-origin',
    ...options
  });

  let data = {};
  try {
    data = await response.json();
  } catch (_e) {
    data = {};
  }

  if (!response.ok) {
    throw new Error(data.error || `Request failed (${response.status})`);
  }
  return data;
}

async function logoutUser() {
  try {
    await apiFetch('/api/auth/logout', { method: 'POST' });
    window.location.href = '/login.html';
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// ---------- PWA Service Worker & Install App Popup ----------
let deferredInstallPrompt = null;
const INSTALL_DISMISS_KEY = 'parkcare_install_dismissed_at';

function isRunningInstalledApp() {
  return (
    Boolean(window.AndroidDb) ||
    Boolean(window.AndroidBridge) ||
    window.matchMedia('(display-mode: standalone)').matches ||
    window.navigator.standalone === true
  );
}

function wasRecentlyDismissed() {
  try {
    const ts = Number(localStorage.getItem(INSTALL_DISMISS_KEY) || 0);
    // Do not nag again within 24 hours after user clicks "Later"
    return ts > 0 && Date.now() - ts < 1000 * 60 * 60 * 24;
  } catch (_e) {
    return false;
  }
}

function rememberDismissed() {
  try {
    localStorage.setItem(INSTALL_DISMISS_KEY, String(Date.now()));
  } catch (_e) {
    // Ignore storage issues
  }
}

function isIosDevice() {
  return /iphone|ipad|ipod/i.test(navigator.userAgent);
}

async function triggerNativeInstall() {
  if (!deferredInstallPrompt) return false;
  deferredInstallPrompt.prompt();
  const choice = await deferredInstallPrompt.userChoice;
  deferredInstallPrompt = null;
  document.getElementById('installAppBtn')?.classList.add('hidden');
  if (choice && choice.outcome === 'accepted') {
    showToast('ParkCare installed on your device!', 'success');
    document.getElementById('installPopup')?.remove();
    return true;
  }
  return false;
}

function showInstallPopup() {
  if (isRunningInstalledApp() || wasRecentlyDismissed()) return;
  if (document.getElementById('installPopup')) return;

  const popup = document.createElement('div');
  popup.id = 'installPopup';
  popup.className = 'install-popup';
  popup.setAttribute('role', 'dialog');
  popup.setAttribute('aria-label', 'Install ParkCare App');

  let description = '';
  let primaryBtnLabel = 'Install Now';

  if (deferredInstallPrompt) {
    description = 'Install ParkCare on your phone or desktop for fast one-tap access.';
  } else if (isIosDevice()) {
    description = 'Tap the Safari Share button (↑) and select "Add to Home Screen" to install ParkCare.';
    primaryBtnLabel = 'How to Install';
  } else {
    description = 'Install ParkCare on your phone: open browser menu (⋮) and tap "Install app" or "Add to Home screen".';
    primaryBtnLabel = 'Got It';
  }

  popup.innerHTML = `
    <div class="install-popup-top">
      <img src="/icons/icon-192.png" alt="ParkCare Icon" class="install-popup-icon" />
      <div style="flex: 1;">
        <div class="install-popup-title">Install ParkCare App</div>
        <div class="install-popup-desc" id="installPopupDesc">${escapeHtml(description)}</div>
      </div>
      <button type="button" class="modal-close" id="closeInstallPopup" aria-label="Close">&times;</button>
    </div>
    <div class="install-popup-actions">
      <button type="button" class="btn btn-outline btn-sm" id="dismissInstallPopup">Later</button>
      <a href="/download/parkcare.apk" class="btn btn-secondary btn-sm" download="ParkCare-Android.apk">
        <i class="fa-brands fa-android"></i> Android APK
      </a>
      <button type="button" class="btn btn-primary btn-sm" id="confirmInstallPopup">
        <i class="fa-solid fa-download"></i> ${escapeHtml(primaryBtnLabel)}
      </button>
    </div>
  `;

  document.body.appendChild(popup);

  const closeAndRemember = () => {
    rememberDismissed();
    popup.remove();
  };

  document.getElementById('closeInstallPopup').addEventListener('click', closeAndRemember);
  document.getElementById('dismissInstallPopup').addEventListener('click', closeAndRemember);
  document.getElementById('confirmInstallPopup').addEventListener('click', async () => {
    if (deferredInstallPrompt) {
      await triggerNativeInstall();
    } else {
      rememberDismissed();
      showToast('Use your browser menu -> "Add to Home screen" to install ParkCare.', 'info');
      popup.remove();
    }
  });
}

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  document.getElementById('installAppBtn')?.classList.remove('hidden');

  // If popup is already open, upgrade its message & button immediately to one-tap install
  const descEl = document.getElementById('installPopupDesc');
  const confirmBtn = document.getElementById('confirmInstallPopup');
  if (descEl && confirmBtn) {
    descEl.textContent = 'Install ParkCare on your phone or desktop for fast one-tap access.';
    confirmBtn.innerHTML = '<i class="fa-solid fa-download"></i> Install Now';
  } else {
    showInstallPopup();
  }
});

window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null;
  document.getElementById('installAppBtn')?.classList.add('hidden');
  document.getElementById('installPopup')?.remove();
  showToast('ParkCare app installed!', 'success');
});

document.addEventListener('DOMContentLoaded', () => {
  const installBtn = document.getElementById('installAppBtn');
  if (installBtn) {
    installBtn.addEventListener('click', async () => {
      const ok = await triggerNativeInstall();
      if (!ok) {
        showInstallPopup();
      }
    });
  }

  // Show helpful install prompt popup shortly after page opens (unless already installed/dismissed)
  setTimeout(() => {
    showInstallPopup();
  }, 1200);
});
