const express = require('express');
const bcrypt = require('bcryptjs');
const { db } = require('../database/db');
const { loadAuthenticatedUser, requireAuth } = require('../middleware/auth');
const {
  loginRateLimit,
  recordFailedLogin,
  clearLoginAttempts
} = require('../middleware/rateLimit');

const router = express.Router();

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_REGEX = /^[0-9]{10,15}$/;

function normalizePhone(raw) {
  return String(raw || '').replace(/[\s\-()+]/g, '');
}

/**
 * POST /api/auth/register
 * Public registration for Citizens ONLY.
 * Admin accounts cannot be created through this endpoint.
 */
router.post('/register', async (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    const email = String(req.body.email || '').trim().toLowerCase();
    const phone = normalizePhone(req.body.phone);
    const password = String(req.body.password || '');
    const confirmPassword = String(req.body.confirmPassword || '');

    if (name.length < 2 || name.length > 80) {
      return res.status(400).json({ error: 'Full name must be between 2 and 80 characters.' });
    }
    if (!EMAIL_REGEX.test(email)) {
      return res.status(400).json({ error: 'Please provide a valid email address.' });
    }
    if (!PHONE_REGEX.test(phone)) {
      return res.status(400).json({ error: 'Please provide a valid 10 to 15 digit phone number.' });
    }
    if (password.length < 6 || password.length > 100) {
      return res.status(400).json({ error: 'Password must be between 6 and 100 characters.' });
    }
    if (confirmPassword && password !== confirmPassword) {
      return res.status(400).json({ error: 'Password and Confirm Password do not match.' });
    }

    const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
    if (existing) {
      return res.status(409).json({ error: 'An account with this email already exists.' });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const result = db.prepare(`
      INSERT INTO users (name, email, phone, password, role, assigned_city, assigned_area)
      VALUES (?, ?, ?, ?, 'citizen', NULL, NULL)
    `).run(name, email, phone, passwordHash);

    const newUserId = Number(result.lastInsertRowid);
    const newUser = db.prepare(`
      SELECT id, name, email, phone, role, assigned_city, assigned_area, created_at
      FROM users
      WHERE id = ?
    `).get(newUserId);

    req.session.regenerate((err) => {
      if (err) {
        return res.status(500).json({ error: 'Account created, but session initialization failed.' });
      }
      req.session.userId = newUser.id;
      return res.status(201).json({
        message: 'Citizen registration successful! Welcome to ParkCare.',
        user: newUser
      });
    });
  } catch (err) {
    console.error('Register error:', err);
    return res.status(500).json({ error: 'Unable to register account right now.' });
  }
});

/**
 * POST /api/auth/login
 * Rate-limited login for Citizens and Area Administrators.
 * Enforces role separation when loginAs ('citizen' | 'admin') is supplied.
 */
router.post('/login', loginRateLimit, async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const loginAs = req.body.loginAs ? String(req.body.loginAs).trim().toLowerCase() : null;

    if (!EMAIL_REGEX.test(email) || !password) {
      return res.status(400).json({ error: 'Email and password are required.' });
    }

    if (loginAs && loginAs !== 'citizen' && loginAs !== 'admin') {
      return res.status(400).json({ error: 'Invalid login portal selection.' });
    }

    const user = db.prepare(`
      SELECT id, name, email, phone, password, role, assigned_city, assigned_area, created_at
      FROM users
      WHERE email = ?
    `).get(email);

    if (!user) {
      recordFailedLogin(req.rateLimitKey);
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      recordFailedLogin(req.rateLimitKey);
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    if (loginAs && user.role !== loginAs) {
      recordFailedLogin(req.rateLimitKey);
      return res.status(403).json({
        error: loginAs === 'admin'
          ? 'This account is not an Administrator account. Please use Citizen Login.'
          : 'Administrator accounts must sign in using the Admin Login tab.'
      });
    }

    clearLoginAttempts(req.rateLimitKey);

    const safeUser = {
      id: user.id,
      name: user.name,
      email: user.email,
      phone: user.phone,
      role: user.role,
      assigned_city: user.assigned_city,
      assigned_area: user.assigned_area,
      created_at: user.created_at
    };

    req.session.regenerate((err) => {
      if (err) {
        return res.status(500).json({ error: 'Login failed while creating session.' });
      }
      req.session.userId = safeUser.id;
      return res.json({
        message: 'Login successful.',
        user: safeUser
      });
    });
  } catch (err) {
    console.error('Login error:', err);
    return res.status(500).json({ error: 'Unable to log in right now.' });
  }
});

/**
 * POST /api/auth/logout
 * Destroys the current session and clears the session cookie.
 */
router.post('/logout', (req, res) => {
  if (!req.session) {
    return res.json({ message: 'Logged out.' });
  }
  req.session.destroy((err) => {
    if (err) {
      return res.status(500).json({ error: 'Could not log out cleanly.' });
    }
    res.clearCookie('parkcare.sid');
    return res.json({ message: 'Logged out successfully.' });
  });
});

/**
 * GET /api/auth/me
 * Returns the live sanitized database record for the authenticated user.
 */
router.get('/me', (req, res) => {
  const user = loadAuthenticatedUser(req);
  return res.json({ user });
});

/**
 * PATCH /api/auth/profile
 * Allows an authenticated user to update only their own name and phone number.
 * Role and assigned location can never be altered here.
 */
router.patch('/profile', requireAuth, (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    const phone = normalizePhone(req.body.phone);

    if (name.length < 2 || name.length > 80) {
      return res.status(400).json({ error: 'Full name must be between 2 and 80 characters.' });
    }
    if (req.authUser.role === 'citizen' && !PHONE_REGEX.test(phone)) {
      return res.status(400).json({ error: 'Please provide a valid 10 to 15 digit phone number.' });
    }

    db.prepare('UPDATE users SET name = ?, phone = ? WHERE id = ?').run(
      name,
      phone,
      req.authUser.id
    );

    const updated = loadAuthenticatedUser(req);
    return res.json({
      message: 'Profile updated successfully.',
      user: updated
    });
  } catch (err) {
    console.error('Profile update error:', err);
    return res.status(500).json({ error: 'Unable to update profile.' });
  }
});

module.exports = router;
