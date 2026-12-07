/**
 * Authentication, role verification, and location-based authorization middleware.
 * Always verifies user identity, role, and assigned location directly from SQLite
 * rather than trusting frontend values or stale session fields.
 */

const { db } = require('../database/db');
const { isValidCityArea } = require('../config/locations');

function loadAuthenticatedUser(req) {
  if (!req.session || !req.session.userId) {
    return null;
  }

  const user = db.prepare(`
    SELECT id, name, email, phone, role, assigned_city, assigned_area, created_at
    FROM users
    WHERE id = ?
  `).get(req.session.userId);

  return user || null;
}

function requireAuth(req, res, next) {
  const user = loadAuthenticatedUser(req);
  if (!user) {
    return res.status(401).json({
      error: 'Authentication required. Please log in first.'
    });
  }
  req.authUser = user;
  return next();
}

function requireCitizen(req, res, next) {
  const user = loadAuthenticatedUser(req);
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
}

function requireAdmin(req, res, next) {
  const user = loadAuthenticatedUser(req);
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
}

module.exports = {
  loadAuthenticatedUser,
  requireAuth,
  requireCitizen,
  requireAdmin
};
