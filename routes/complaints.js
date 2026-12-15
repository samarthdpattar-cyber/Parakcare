const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const {
  isPostgres,
  queryAll,
  queryOne,
  execute,
  runInTransaction,
  ALLOWED_CATEGORIES,
  ALLOWED_PRIORITIES
} = require('../database/db');
const { suggestCategoryAndPriority } = require('../config/constants');
const { isValidCityArea, canAdminAccessLocation } = require('../config/locations');
const { requireAuth, requireCitizen } = require('../middleware/auth');

const router = express.Router();

const UPLOADS_DIR = path.join(__dirname, '..', 'uploads');
if (!isPostgres) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

const ALLOWED_IMAGE_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);
const ALLOWED_IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp']);

const upload = multer({
  storage: multer.memoryStorage(),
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
router.get('/notifications', requireCitizen, async (req, res) => {
  try {
    const notifications = await queryAll(
      `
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
      `,
      [req.authUser.id]
    );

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
router.post('/notifications/read', requireCitizen, async (req, res) => {
  try {
    await execute(
      `
        UPDATE complaint_updates
        SET is_read = 1
        WHERE complaint_id IN (SELECT id FROM complaints WHERE user_id = ?)
          AND admin_id IS NOT NULL
          AND is_read = 0
      `,
      [req.authUser.id]
    );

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
router.get('/my', requireCitizen, async (req, res) => {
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
      const likeTerm = `%${search}%`;
      if (/^\d+$/.test(cleanedId)) {
        sql += ' AND (id = ? OR LOWER(title) LIKE LOWER(?) OR LOWER(park_name) LIKE LOWER(?))';
        params.push(Number(cleanedId), likeTerm, likeTerm);
      } else {
        sql += ` AND (
          LOWER(title) LIKE LOWER(?)
          OR LOWER(park_name) LIKE LOWER(?)
          OR LOWER(location) LIKE LOWER(?)
          OR LOWER(area) LIKE LOWER(?)
          OR LOWER(city) LIKE LOWER(?)
          OR LOWER(description) LIKE LOWER(?)
        )`;
        params.push(likeTerm, likeTerm, likeTerm, likeTerm, likeTerm, likeTerm);
      }
    }

    sql += ' ORDER BY created_at DESC, id DESC';

    const complaints = await queryAll(sql, params);

    const rawSummary = await queryOne(
      `
        SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN status = 'Submitted' THEN 1 ELSE 0 END) AS submitted,
          SUM(CASE WHEN status = 'Under Review' THEN 1 ELSE 0 END) AS underReview,
          SUM(CASE WHEN status = 'In Progress' THEN 1 ELSE 0 END) AS inProgress,
          SUM(CASE WHEN status = 'Resolved' THEN 1 ELSE 0 END) AS resolved,
          SUM(CASE WHEN status = 'Rejected' THEN 1 ELSE 0 END) AS rejected
        FROM complaints
        WHERE user_id = ?
      `,
      [userId]
    );

    const summary = {
      total: Number(rawSummary?.total || 0),
      submitted: Number(rawSummary?.submitted || 0),
      underReview: Number(rawSummary?.underReview || rawSummary?.underreview || 0),
      inProgress: Number(rawSummary?.inProgress || rawSummary?.inprogress || 0),
      resolved: Number(rawSummary?.resolved || 0),
      rejected: Number(rawSummary?.rejected || 0)
    };

    return res.json({ complaints, summary });
  } catch (err) {
    console.error('My complaints error:', err);
    return res.status(500).json({ error: 'Unable to load your complaints.' });
  }
});

/**
 * GET /api/complaints/:id
 * Returns one complaint and its status timeline.
 */
router.get('/:id', requireAuth, async (req, res) => {
  try {
    const complaintId = Number(req.params.id);
    if (!Number.isInteger(complaintId) || complaintId <= 0) {
      return res.status(400).json({ error: 'Invalid complaint ID.' });
    }

    const complaint = await queryOne(
      `
        SELECT
          c.*,
          u.name AS citizen_name,
          u.email AS citizen_email,
          u.phone AS citizen_phone
        FROM complaints c
        INNER JOIN users u ON u.id = c.user_id
        WHERE c.id = ?
      `,
      [complaintId]
    );

    if (!complaint) {
      return res.status(404).json({ error: 'Complaint not found.' });
    }

    if (req.authUser.role === 'citizen') {
      if (complaint.user_id !== req.authUser.id) {
        return res.status(403).json({ error: 'Access denied. You can only view your own complaints.' });
      }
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

    const updates = await queryAll(
      `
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
      `,
      [complaintId]
    );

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
router.post('/', requireCitizen, upload.single('image'), async (req, res) => {
  let savedLocalImagePath = null;
  const removeLocalFileIfAny = () => {
    if (savedLocalImagePath && fs.existsSync(savedLocalImagePath)) {
      fs.unlinkSync(savedLocalImagePath);
      savedLocalImagePath = null;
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
      return res.status(400).json({ error: 'Complaint title must be between 4 and 150 characters.' });
    }
    if (description.length < 10 || description.length > 2000) {
      return res.status(400).json({ error: 'Detailed description must be between 10 and 2000 characters.' });
    }
    if (!ALLOWED_CATEGORIES.includes(category)) {
      return res.status(400).json({ error: 'Please select a valid complaint category.' });
    }
    if (!isValidCityArea(city, area)) {
      return res.status(400).json({ error: 'Please select a valid City and Area/Locality from the list.' });
    }
    if (parkName.length < 2 || parkName.length > 120) {
      return res.status(400).json({ error: 'Please enter a valid park or garden name.' });
    }
    if (location.length < 3 || location.length > 200) {
      return res.status(400).json({ error: 'Please enter the exact location or landmark inside the park.' });
    }
    if (!ALLOWED_PRIORITIES.includes(priority)) {
      return res.status(400).json({ error: 'Invalid priority level selected.' });
    }

    let imageFilename = null;
    if (req.file) {
      const ext = path.extname(req.file.originalname).toLowerCase();
      const safeExt = ALLOWED_IMAGE_EXT.has(ext) ? ext : '.jpg';
      imageFilename = `${crypto.randomUUID()}${safeExt}`;
      if (!isPostgres) {
        savedLocalImagePath = path.join(UPLOADS_DIR, imageFilename);
        fs.writeFileSync(savedLocalImagePath, req.file.buffer);
      }
    }

    const { created, notifiedAdmins } = await runInTransaction(async (tx) => {
      if (isPostgres && req.file && imageFilename) {
        await tx.execute(
          `
            INSERT INTO complaint_images (filename, mime_type, data)
            VALUES (?, ?, ?)
          `,
          [imageFilename, req.file.mimetype || 'image/jpeg', req.file.buffer]
        );
      }

      const complaintId = await tx.insertReturningId(
        `
          INSERT INTO complaints (
            user_id, title, description, category, city, area, park_name,
            location, latitude, longitude, image, status, priority
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Submitted', ?)
        `,
        [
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
        ]
      );

      if (!Number.isInteger(complaintId) || complaintId <= 0) {
        throw new Error('Complaint could not be persisted.');
      }

      const savedComplaint = await tx.queryOne('SELECT * FROM complaints WHERE id = ?', [complaintId]);
      if (!savedComplaint) {
        throw new Error('Saved complaint could not be verified.');
      }

      await tx.execute(
        `
          INSERT INTO complaint_updates (
            complaint_id, admin_id, status, message, is_read
          )
          VALUES (?, NULL, 'Submitted', 'Complaint submitted by citizen.', 1)
        `,
        [complaintId]
      );

      // Generate Admin notifications only after the complaint is saved
      const allAdmins = await tx.queryAll(
        `
          SELECT id, role, assigned_city, assigned_area
          FROM users
          WHERE role = 'admin'
        `
      );

      const matchingAdmins = allAdmins.filter((admin) =>
        canAdminAccessLocation(admin, savedComplaint.city, savedComplaint.area)
      );

      const notifTitle = `New Complaint: ${savedComplaint.title}`;
      const notifMessage = `${savedComplaint.park_name} (${savedComplaint.area}, ${savedComplaint.city}) • ${savedComplaint.category} [${savedComplaint.priority}]`;

      for (const admin of matchingAdmins) {
        await tx.execute(
          `
            INSERT INTO notifications (
              admin_id, complaint_id, title, message, city, area, is_read, created_at
            )
            VALUES (?, ?, ?, ?, ?, ?, 0, ?)
          `,
          [
            admin.id,
            savedComplaint.id,
            notifTitle,
            notifMessage,
            savedComplaint.city,
            savedComplaint.area,
            savedComplaint.created_at
          ]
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
    removeLocalFileIfAny();
    console.error('Create complaint error:', err);
    return res.status(500).json({ error: 'Unable to submit complaint right now.' });
  }
});

module.exports = router;
