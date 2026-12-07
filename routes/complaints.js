const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const {
  db,
  runInTransaction,
  ALLOWED_CATEGORIES,
  ALLOWED_PRIORITIES
} = require('../database/db');
const { isValidCityArea, canAdminAccessLocation } = require('../config/locations');
const { requireAuth, requireCitizen } = require('../middleware/auth');

const router = express.Router();

const UPLOADS_DIR = path.join(__dirname, '..', 'uploads');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const ALLOWED_IMAGE_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);
const ALLOWED_IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp']);

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, UPLOADS_DIR);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const safeExt = ALLOWED_IMAGE_EXT.has(ext) ? ext : '.jpg';
    cb(null, `${crypto.randomUUID()}${safeExt}`);
  }
});

const upload = multer({
  storage,
  limits: {
    fileSize: 5 * 1024 * 1024 // 5 MB max
  },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!ALLOWED_IMAGE_MIME.has(file.mimetype) || !ALLOWED_IMAGE_EXT.has(ext)) {
      return cb(new Error('Only JPG, PNG, and WebP images up to 5 MB are allowed.'));
    }
    return cb(null, true);
  }
});

const CATEGORY_KEYWORDS = {
  'Garbage and Waste': ['garbage', 'trash', 'waste', 'bin', 'litter', 'dump', 'smell', 'plastic', 'rubbish', 'overflow'],
  'Broken Benches': ['bench', 'seat', 'wooden', 'slat', 'chair', 'sit', 'seating'],
  'Damaged Playground Equipment': ['swing', 'slide', 'seesaw', 'playground', 'kids', 'play area', 'monkey bars', 'rust', 'chain'],
  'Streetlight Problems': ['light', 'lamp', 'streetlight', 'bulb', 'dark', 'pole', 'wiring', 'flicker', 'night'],
  'Water Supply Problems': ['water', 'leak', 'pipe', 'tap', 'fountain', 'puddle', 'flood', 'sprinkler', 'drain', 'valve'],
  'Damaged Walking Paths': ['path', 'walkway', 'pavement', 'tile', 'crack', 'pothole', 'trip', 'footpath', 'jogging', 'track'],
  'Garden Maintenance': ['grass', 'weed', 'tree', 'plant', 'lawn', 'bush', 'hedge', 'flower', 'trim', 'overgrown', 'garden']
};

function suggestCategoryAndPriority(title, description) {
  const text = `${title} ${description}`.toLowerCase();
  let bestCategory = 'Other';
  let bestScore = 0;
  let bestMatches = [];

  for (const [category, keywords] of Object.entries(CATEGORY_KEYWORDS)) {
    const matches = keywords.filter((kw) => text.includes(kw));
    if (matches.length > bestScore) {
      bestScore = matches.length;
      bestCategory = category;
      bestMatches = matches;
    }
  }

  let suggestedPriority = 'Medium';
  if (/(urgent|danger|unsafe|injury|electric|exposed wire|child|broken glass|snapped|flood)/.test(text)) {
    suggestedPriority = 'Urgent';
  } else if (/(overflow|dark|leak|broken|crack|hazard|blocked)/.test(text)) {
    suggestedPriority = 'High';
  } else if (/(trim|minor|paint|small|fade)/.test(text)) {
    suggestedPriority = 'Low';
  }

  const confidence = bestScore === 0 ? 0.25 : Math.min(0.95, 0.45 + bestScore * 0.15);

  return {
    suggestedCategory: bestCategory,
    suggestedPriority,
    confidence: Number(confidence.toFixed(2)),
    matchedKeywords: bestMatches,
    method: 'keyword-classifier'
  };
}

/**
 * POST /api/complaints/suggest-category
 * Smart keyword-based category & priority helper for Citizens.
 */
router.post('/suggest-category', requireCitizen, (req, res) => {
  const title = String(req.body.title || '').trim();
  const description = String(req.body.description || '').trim();

  if (!title && !description) {
    return res.status(400).json({ error: 'Enter a complaint title or description first.' });
  }

  return res.json(suggestCategoryAndPriority(title, description));
});

/**
 * GET /api/complaints/notifications
 * Lists admin status updates for the logged-in Citizen's complaints.
 */
router.get('/notifications', requireCitizen, (req, res) => {
  try {
    const notifications = db.prepare(`
      SELECT
        cu.id,
        cu.complaint_id,
        cu.status,
        cu.message,
        cu.is_read,
        cu.created_at,
        c.title AS complaint_title,
        c.park_name,
        c.city,
        c.area,
        u.name AS admin_name
      FROM complaint_updates cu
      INNER JOIN complaints c ON c.id = cu.complaint_id
      INNER JOIN users u ON u.id = cu.admin_id
      WHERE c.user_id = ? AND cu.admin_id IS NOT NULL
      ORDER BY cu.created_at DESC, cu.id DESC
      LIMIT 30
    `).all(req.authUser.id);

    const unreadCount = notifications.filter((item) => item.is_read === 0).length;
    return res.json({ notifications, unreadCount });
  } catch (err) {
    console.error('Notifications error:', err);
    return res.status(500).json({ error: 'Unable to fetch notifications.' });
  }
});

/**
 * POST /api/complaints/notifications/read
 * Marks all Citizen notifications as read.
 */
router.post('/notifications/read', requireCitizen, (req, res) => {
  try {
    db.prepare(`
      UPDATE complaint_updates
      SET is_read = 1
      WHERE complaint_id IN (SELECT id FROM complaints WHERE user_id = ?)
        AND admin_id IS NOT NULL
        AND is_read = 0
    `).run(req.authUser.id);

    return res.json({ message: 'All notifications marked as read.' });
  } catch (err) {
    console.error('Mark read error:', err);
    return res.status(500).json({ error: 'Unable to update notifications.' });
  }
});

/**
 * GET /api/complaints/my
 * Lists complaints submitted by the currently logged-in Citizen ONLY.
 */
router.get('/my', requireCitizen, (req, res) => {
  try {
    const userId = req.authUser.id;
    const status = String(req.query.status || '').trim();
    const category = String(req.query.category || '').trim();
    const search = String(req.query.search || '').trim();

    let sql = `
      SELECT
        id, user_id, title, description, category, city, area, park_name,
        location, latitude, longitude, image, status, priority, admin_response,
        created_at, updated_at
      FROM complaints
      WHERE user_id = ?
    `;
    const params = [userId];

    if (status && status !== 'All') {
      sql += ' AND status = ?';
      params.push(status);
    }
    if (category && category !== 'All') {
      sql += ' AND category = ?';
      params.push(category);
    }
    if (search) {
      const cleanedId = search.replace(/^#/, '');
      if (/^\d+$/.test(cleanedId)) {
        sql += ' AND (id = ? OR title LIKE ? OR park_name LIKE ?)';
        const likeTerm = `%${search}%`;
        params.push(Number(cleanedId), likeTerm, likeTerm);
      } else {
        sql += ' AND (title LIKE ? OR park_name LIKE ? OR location LIKE ? OR area LIKE ? OR city LIKE ? OR description LIKE ?)';
        const likeTerm = `%${search}%`;
        params.push(likeTerm, likeTerm, likeTerm, likeTerm, likeTerm, likeTerm);
      }
    }

    sql += ' ORDER BY created_at DESC, id DESC';

    const complaints = db.prepare(sql).all(...params);

    const summary = db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'Submitted' THEN 1 ELSE 0 END) AS submitted,
        SUM(CASE WHEN status = 'Under Review' THEN 1 ELSE 0 END) AS underReview,
        SUM(CASE WHEN status = 'In Progress' THEN 1 ELSE 0 END) AS inProgress,
        SUM(CASE WHEN status = 'Resolved' THEN 1 ELSE 0 END) AS resolved,
        SUM(CASE WHEN status = 'Rejected' THEN 1 ELSE 0 END) AS rejected
      FROM complaints
      WHERE user_id = ?
    `).get(userId);

    return res.json({ complaints, summary });
  } catch (err) {
    console.error('My complaints error:', err);
    return res.status(500).json({ error: 'Unable to load your complaints.' });
  }
});

/**
 * GET /api/complaints/:id
 * Returns one complaint and its status timeline.
 * Strict authorization:
 * - Citizens can view ONLY their own complaint.
 * - Admins can view ONLY complaints in their assigned_city + assigned_area.
 */
router.get('/:id', requireAuth, (req, res) => {
  try {
    const complaintId = Number(req.params.id);
    if (!Number.isInteger(complaintId) || complaintId <= 0) {
      return res.status(400).json({ error: 'Invalid complaint ID.' });
    }

    const complaint = db.prepare(`
      SELECT
        c.*,
        u.name AS citizen_name,
        u.email AS citizen_email,
        u.phone AS citizen_phone
      FROM complaints c
      INNER JOIN users u ON u.id = c.user_id
      WHERE c.id = ?
    `).get(complaintId);

    if (!complaint) {
      return res.status(404).json({ error: 'Complaint not found.' });
    }

    if (req.authUser.role === 'citizen') {
      if (complaint.user_id !== req.authUser.id) {
        return res.status(403).json({ error: 'Access denied. You can only view your own complaints.' });
      }
      // Hide extra redundant PII fields on citizen view
      delete complaint.citizen_email;
      delete complaint.citizen_phone;
    } else if (req.authUser.role === 'admin') {
      if (!canAdminAccessLocation(req.authUser, complaint.city, complaint.area)) {
        return res.status(403).json({
          error: 'Access denied. This complaint belongs to another assigned area.'
        });
      }
    } else {
      return res.status(403).json({ error: 'Access denied.' });
    }

    const updates = db.prepare(`
      SELECT
        cu.id,
        cu.complaint_id,
        cu.admin_id,
        cu.status,
        cu.message,
        cu.created_at,
        COALESCE(u.name, 'Citizen') AS updated_by_name
      FROM complaint_updates cu
      LEFT JOIN users u ON u.id = cu.admin_id
      WHERE cu.complaint_id = ?
      ORDER BY cu.created_at ASC, cu.id ASC
    `).all(complaintId);

    return res.json({ complaint, updates });
  } catch (err) {
    console.error('Get complaint detail error:', err);
    return res.status(500).json({ error: 'Unable to fetch complaint details.' });
  }
});

/**
 * POST /api/complaints
 * Submits a new park maintenance complaint (Citizen ONLY) with controlled City & Area.
 */
router.post('/', requireCitizen, upload.single('image'), (req, res) => {
  const removeUploadedFileIfAny = () => {
    if (req.file && req.file.path && fs.existsSync(req.file.path)) {
      fs.unlinkSync(req.file.path);
    }
  };

  try {
    const title = String(req.body.title || '').trim();
    const description = String(req.body.description || '').trim();
    const category = String(req.body.category || '').trim();
    const city = String(req.body.city || '').trim();
    const area = String(req.body.area || '').trim();
    const parkName = String(req.body.park_name || '').trim();
    const location = String(req.body.location || '').trim();
    const priority = String(req.body.priority || 'Medium').trim();

    const rawLat = req.body.latitude;
    const rawLng = req.body.longitude;
    const parsedLat = rawLat !== undefined && rawLat !== '' ? Number(rawLat) : null;
    const parsedLng = rawLng !== undefined && rawLng !== '' ? Number(rawLng) : null;
    const latitude = parsedLat !== null && Number.isFinite(parsedLat) && parsedLat >= -90 && parsedLat <= 90
      ? parsedLat
      : null;
    const longitude = parsedLng !== null && Number.isFinite(parsedLng) && parsedLng >= -180 && parsedLng <= 180
      ? parsedLng
      : null;

    if (title.length < 4 || title.length > 150) {
      removeUploadedFileIfAny();
      return res.status(400).json({ error: 'Complaint title must be between 4 and 150 characters.' });
    }
    if (description.length < 10 || description.length > 2000) {
      removeUploadedFileIfAny();
      return res.status(400).json({ error: 'Detailed description must be between 10 and 2000 characters.' });
    }
    if (!ALLOWED_CATEGORIES.includes(category)) {
      removeUploadedFileIfAny();
      return res.status(400).json({ error: 'Please select a valid complaint category.' });
    }
    if (!isValidCityArea(city, area)) {
      removeUploadedFileIfAny();
      return res.status(400).json({ error: 'Please select a valid City and Area/Locality from the list.' });
    }
    if (parkName.length < 2 || parkName.length > 120) {
      removeUploadedFileIfAny();
      return res.status(400).json({ error: 'Please enter a valid park or garden name.' });
    }
    if (location.length < 3 || location.length > 200) {
      removeUploadedFileIfAny();
      return res.status(400).json({ error: 'Please enter the exact location or landmark inside the park.' });
    }
    if (!ALLOWED_PRIORITIES.includes(priority)) {
      removeUploadedFileIfAny();
      return res.status(400).json({ error: 'Invalid priority level selected.' });
    }

    const imageFilename = req.file ? req.file.filename : null;

    const { created, notifiedAdmins } = runInTransaction(() => {
      const result = db.prepare(`
        INSERT INTO complaints (
          user_id, title, description, category, city, area, park_name,
          location, latitude, longitude, image, status, priority
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Submitted', ?)
      `).run(
        req.authUser.id,
        title,
        description,
        category,
        city,
        area,
        parkName,
        location,
        latitude,
        longitude,
        imageFilename,
        priority
      );

      const complaintId = Number(result.lastInsertRowid);
      if (!Number.isInteger(complaintId) || complaintId <= 0) {
        throw new Error('Complaint could not be persisted.');
      }

      const savedComplaint = db.prepare('SELECT * FROM complaints WHERE id = ?').get(complaintId);
      if (!savedComplaint) {
        throw new Error('Saved complaint could not be verified.');
      }

      db.prepare(`
        INSERT INTO complaint_updates (
          complaint_id, admin_id, status, message, is_read
        )
        VALUES (?, NULL, 'Submitted', 'Complaint submitted by citizen.', 1)
      `).run(complaintId);

      // Only generate Admin notifications after the complaint is saved in SQLite
      const allAdmins = db.prepare(`
        SELECT id, role, assigned_city, assigned_area
        FROM users
        WHERE role = 'admin'
      `).all();

      const matchingAdmins = allAdmins.filter((admin) =>
        canAdminAccessLocation(admin, savedComplaint.city, savedComplaint.area)
      );

      const insertNotifStmt = db.prepare(`
        INSERT INTO notifications (
          admin_id, complaint_id, title, message, city, area, is_read, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, 0, ?)
      `);

      const notifTitle = `New Complaint: ${savedComplaint.title}`;
      const notifMessage = `${savedComplaint.park_name} (${savedComplaint.area}, ${savedComplaint.city}) • ${savedComplaint.category} [${savedComplaint.priority}]`;

      for (const admin of matchingAdmins) {
        insertNotifStmt.run(
          admin.id,
          savedComplaint.id,
          notifTitle,
          notifMessage,
          savedComplaint.city,
          savedComplaint.area,
          savedComplaint.created_at
        );
      }

      return {
        created: savedComplaint,
        notifiedAdmins: matchingAdmins.length
      };
    });

    return res.status(201).json({
      message: 'Complaint submitted successfully!',
      complaint: created,
      notifiedAdmins
    });
  } catch (err) {
    removeUploadedFileIfAny();
    console.error('Create complaint error:', err);
    return res.status(500).json({ error: 'Unable to submit complaint right now.' });
  }
});

module.exports = router;
