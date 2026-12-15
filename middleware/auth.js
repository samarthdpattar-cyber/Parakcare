/**
 * Authentication, role verification, and location-based authorization middleware.
 * Always verifies user identity, role, and assigned location directly from the database
 * rather than trusting frontend values or stale session fields.
 */

const { queryOne } = require('../database/db');
const { isValidCityArea } = require('../config/locations');

async function loadAuthenticatedUser(req) {
  if (!req.session || !req.session.userId) {
    return null;
  }

  const user = await queryOne(
    `
      SELECT id, name, email, phone, role, assigned_city, assigned_area, created_at
      FROM users
      WHERE id = ?
    `,
    [req.session.userId]
  );

  return user || null;
}

async function requireAuth(req, res, next) {
  try {
    const user = await loadAuthenticatedUser(req);
    if (!user) {
      return res.status(401).json({
        error: 'Authentication required. Please log in first.'
      });
    }
    req.authUser = user;
    return next();
  } catch (err) {
    console.error('Auth verification error:', err);
    return res.status(500).json({ error: 'Unable to verify session right now.' });
  }
}

async function requireCitizen(req, res, next) {
  try {
    const user = await loadAuthenticatedUser(req);
    if (!user) {
      return res.status(401).json({
        error: 'Authentication required. Please log in first.'
      });
    }
    if (user.role !== 'citizen') {
      return res.status(403).json({
        error: 'Access denied. Citizen account required for this action.'
      });
    }
    req.authUser = user;
    return next();
  } catch (err) {
    console.error('Citizen auth error:', err);
    return res.status(500).json({ error: 'Unable to verify session right now.' });
  }
}

async function requireAdmin(req, res, next) {
  try {
    const user = await loadAuthenticatedUser(req);
    if (!user) {
      return res.status(401).json({
        error: 'Authentication required. Please log in first.'
      });
    }
    if (user.role !== 'admin') {
      return res.status(403).json({
        error: 'Access denied. Administrator privileges required.'
      });
    }
    if (!isValidCityArea(user.assigned_city, user.assigned_area)) {
      return res.status(403).json({
        error: 'Administrator account does not have a valid assigned city and area.'
      });
    }
    req.authUser = user;
    return next();
  } catch (err) {
    console.error('Admin auth error:', err);
    return res.status(500).json({ error: 'Unable to verify administrator session.' });
  }
}

module.exports = {
  loadAuthenticatedUser,
  requireAuth,
  requireCitizen,
  requireAdmin
};
