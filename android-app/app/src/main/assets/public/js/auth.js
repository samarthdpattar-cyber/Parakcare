/**
 * Handles Citizen & Admin Login (with portal role tabs) and Citizen Registration.
 */

let selectedLoginRole = 'citizen';

function showInlineError(message) {
  const alertEl = document.getElementById('authAlert');
  if (!alertEl) return;
  alertEl.textContent = message;
  alertEl.className = 'alert-inline alert-error show';
}

function clearInlineError() {
  const alertEl = document.getElementById('authAlert');
  if (!alertEl) return;
  alertEl.textContent = '';
  alertEl.className = 'alert-inline alert-error';
}

function redirectByRole(user) {
  if (user.role === 'admin') {
    window.location.href = '/admin-dashboard.html';
  } else {
    window.location.href = '/citizen-dashboard.html';
  }
}

function setLoginRole(role) {
  selectedLoginRole = role === 'admin' ? 'admin' : 'citizen';
  clearInlineError();

  const citizenTab = document.getElementById('citizenTabBtn');
  const adminTab = document.getElementById('adminTabBtn');
  const portalHint = document.getElementById('portalHint');
  const emailLabel = document.getElementById('loginEmailLabel');
  const loginBtn = document.getElementById('loginBtn');
  const citizenRegisterLink = document.getElementById('citizenRegisterLink');
  const adminSetupNote = document.getElementById('adminSetupNote');

  citizenTab?.classList.toggle('active', selectedLoginRole === 'citizen');
  adminTab?.classList.toggle('active', selectedLoginRole === 'admin');

  if (selectedLoginRole === 'admin') {
    portalHint.textContent = 'Area Administrators: Sign in with your official email to manage complaints in Hubballi (HDMC).';
    emailLabel.textContent = 'Official Email Address';
    loginBtn.innerHTML = '<i class="fa-solid fa-user-shield"></i> Sign In as Area Admin';
    citizenRegisterLink?.classList.add('hidden');
    adminSetupNote?.classList.remove('hidden');

    if (window.AndroidDb) {
      apiFetch('/api/auth/admin-exists')
        .then((res) => {
          const setupForm = document.getElementById('mobileAdminSetupForm');
          const loginForm = document.getElementById('loginForm');
          if (res && res.exists === false && setupForm && loginForm) {
            loginForm.classList.add('hidden');
            setupForm.classList.remove('hidden');
            adminSetupNote?.classList.add('hidden');
          }
        })
        .catch(() => {});
    }
  } else {
    portalHint.textContent = 'Sign in as a Citizen to report and track public park maintenance issues.';
    emailLabel.textContent = 'Email Address';
    loginBtn.innerHTML = '<i class="fa-solid fa-lock"></i> Sign In as Citizen';
    citizenRegisterLink?.classList.remove('hidden');
    adminSetupNote?.classList.add('hidden');
    document.getElementById('loginForm')?.classList.remove('hidden');
    document.getElementById('mobileAdminSetupForm')?.classList.add('hidden');
  }
}

document.addEventListener('DOMContentLoaded', async () => {
  if (window.AndroidDb) {
    document.getElementById('apkDownloadBox')?.classList.add('hidden');
  }

  const mobileSetupForm = document.getElementById('mobileAdminSetupForm');
  if (mobileSetupForm) {
    mobileSetupForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      clearInlineError();
      const btn = document.getElementById('setupAdminBtn');
      btn.disabled = true;
      try {
        const data = await apiFetch('/api/auth/setup-admin', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: document.getElementById('setupAdminName').value.trim(),
            email: document.getElementById('setupAdminEmail').value.trim(),
            password: document.getElementById('setupAdminPassword').value
          })
        });
        showToast('HDMC Admin created!', 'success');
        redirectByRole(data.user);
      } catch (err) {
        showInlineError(err.message);
        btn.disabled = false;
      }
    });
  }
  // Redirect already authenticated users directly to their dashboard
  try {
    const me = await apiFetch('/api/auth/me');
    if (me.user) {
      redirectByRole(me.user);
      return;
    }
  } catch (_err) {
    // Ignore when not logged in
  }

  const loginForm = document.getElementById('loginForm');
  if (loginForm) {
    const emailInput = document.getElementById('loginEmail');
    const passwordInput = document.getElementById('loginPassword');
    const loginBtn = document.getElementById('loginBtn');

    const params = new URLSearchParams(window.location.search);
    if (params.get('mode') === 'admin') {
      setLoginRole('admin');
    }

    document.getElementById('citizenTabBtn')?.addEventListener('click', () => setLoginRole('citizen'));
    document.getElementById('adminTabBtn')?.addEventListener('click', () => setLoginRole('admin'));

    loginForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      clearInlineError();
      loginBtn.disabled = true;
      loginBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Signing in...';

      try {
        const data = await apiFetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: emailInput.value.trim(),
            password: passwordInput.value,
            loginAs: selectedLoginRole
          })
        });
        showToast('Signed in successfully!', 'success');
        redirectByRole(data.user);
      } catch (err) {
        showInlineError(err.message);
        loginBtn.disabled = false;
        setLoginRole(selectedLoginRole);
      }
    });
  }

  const registerForm = document.getElementById('registerForm');
  if (registerForm) {
    const regBtn = document.getElementById('registerBtn');

    registerForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      clearInlineError();

      const name = document.getElementById('regName').value.trim();
      const email = document.getElementById('regEmail').value.trim();
      const phone = document.getElementById('regPhone').value.trim();
      const password = document.getElementById('regPassword').value;
      const confirmPassword = document.getElementById('regConfirm').value;

      if (password !== confirmPassword) {
        showInlineError('Passwords do not match.');
        return;
      }

      regBtn.disabled = true;
      regBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Creating account...';

      try {
        const data = await apiFetch('/api/auth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, email, phone, password, confirmPassword })
        });
        showToast('Registration complete!', 'success');
        redirectByRole(data.user);
      } catch (err) {
        showInlineError(err.message);
        regBtn.disabled = false;
        regBtn.innerHTML = '<i class="fa-solid fa-user-check"></i> Create Citizen Account';
      }
    });
  }
});
