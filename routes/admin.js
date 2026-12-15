const express = require('express');
const {
  queryAll,
  queryOne,
  execute,
  runInTransaction,
  ALLOWED_STATUSES,
  ALLOWED_PRIORITIES,
  ALLOWED_SUPPORT_STATUSES
} = require('../database/db');
const {
  canAdminAccessLocation,
  buildAdminLocationWhere
} = require('../config/locations');
const { requireAdmin } = require('../middleware/auth');

const router = express.Router();

// Every admin route requires an authenticated Admin with a valid assigned_city & assigned_area
router.use(requireAdmin);

/**
 * GET /api/admin/stats
 * Returns complaint statistics and chart datasets strictly for the Admin's assigned jurisdiction.
 */
router.get('/stats', async (req, res) => {
  try {
    const { assigned_city: city, assigned_area: area } = req.authUser;
    const loc = buildAdminLocationWhere(req.authUser);

    const [totals, byCategoryRaw, byStatusRaw, byPriorityRaw] = await Promise.all([
      queryOne(
        `
          SELECT
            COUNT(*) AS total,
            SUM(CASE WHEN status = 'Submitted' THEN 1 ELSE 0 END) AS pending,
            SUM(CASE WHEN status = 'Under Review' THEN 1 ELSE 0 END) AS underReview,
            SUM(CASE WHEN status = 'In Progress' THEN 1 ELSE 0 END) AS inProgress,
            SUM(CASE WHEN status = 'Resolved' THEN 1 ELSE 0 END) AS resolved,
            SUM(CASE WHEN status = 'Rejected' THEN 1 ELSE 0 END) AS rejected,
            SUM(CASE WHEN priority IN ('High', 'Urgent') AND status NOT IN ('Resolved', 'Rejected') THEN 1 ELSE 0 END) AS highPriorityOpen
          FROM complaints
          WHERE ${loc.clause}
        `,
        loc.params
      ),
      queryAll(
        `
          SELECT category, COUNT(*) AS count
          FROM complaints
          WHERE ${loc.clause}
          GROUP BY category
          ORDER BY count DESC
        `,
        loc.params
      ),
      queryAll(
        `
          SELECT status, COUNT(*) AS count
          FROM complaints
          WHERE ${loc.clause}
          GROUP BY status
        `,
        loc.params
      ),
      queryAll(
        `
          SELECT priority, COUNT(*) AS count
          FROM complaints
          WHERE ${loc.clause}
          GROUP BY priority
        `,
        loc.params
      )
    ]);

    const total = Number(totals?.total || 0);
    const resolved = Number(totals?.resolved || 0);
    const resolutionRate = total > 0 ? Math.round((resolved / total) * 100) : 0;

    return res.json({
      assignedLocation: { city, area },
      totals: {
        total,
        pending: Number(totals?.pending || 0),
        underReview: Number(totals?.underReview || totals?.underreview || 0),
        inProgress: Number(totals?.inProgress || totals?.inprogress || 0),
        resolved,
        rejected: Number(totals?.rejected || 0),
        highPriorityOpen: Number(totals?.highPriorityOpen || totals?.highpriorityopen || 0),
        resolutionRate
      },
      byCategory: byCategoryRaw.map((row) => ({ category: row.category, count: Number(row.count || 0) })),
      byStatus: byStatusRaw.map((row) => ({ status: row.status, count: Number(row.count || 0) })),
      byPriority: byPriorityRaw.map((row) => ({ priority: row.priority, count: Number(row.count || 0) }))
    });
  } catch (err) {
    console.error('Admin stats error:', err);
    return res.status(500).json({ error: 'Unable to load area statistics.' });
  }
});

/**
 * GET /api/admin/complaints
 * Lists complaints strictly from the Admin's assigned jurisdiction.
 */
router.get('/complaints', async (req, res) => {
  try {
    const { assigned_city: city, assigned_area: area } = req.authUser;
    const loc = buildAdminLocationWhere(req.authUser, 'c');

    const category = String(req.query.category || '').trim();
    const status = String(req.query.status || '').trim();
    const priority = String(req.query.priority || '').trim();
    const search = String(req.query.search || '').trim();

    let sql = `
      SELECT
        c.*,
        u.name AS citizen_name,
        u.email AS citizen_email,
        u.phone AS citizen_phone
      FROM complaints c
      INNER JOIN users u ON u.id = c.user_id
      WHERE ${loc.clause}
    `;
    const params = [...loc.params];

    if (category && category !== 'All') {
      sql += ' AND c.category = ?';
      params.push(category);
    }
    if (status && status !== 'All') {
      sql += ' AND c.status = ?';
      params.push(status);
    }
    if (priority && priority !== 'All') {
      sql += ' AND c.priority = ?';
      params.push(priority);
    }
    if (search) {
      const cleanedId = search.replace(/^#/, '');
      const likeTerm = `%${search}%`;
      if (/^\d+$/.test(cleanedId)) {
        sql += ' AND (c.id = ? OR LOWER(c.title) LIKE LOWER(?) OR LOWER(c.park_name) LIKE LOWER(?))';
        params.push(Number(cleanedId), likeTerm, likeTerm);
      } else {
        sql += ` AND (
          LOWER(c.title) LIKE LOWER(?)
          OR LOWER(c.park_name) LIKE LOWER(?)
          OR LOWER(c.location) LIKE LOWER(?)
          OR LOWER(c.area) LIKE LOWER(?)
          OR LOWER(c.description) LIKE LOWER(?)
          OR LOWER(u.name) LIKE LOWER(?)
        )`;
        params.push(likeTerm, likeTerm, likeTerm, likeTerm, likeTerm, likeTerm);
      }
    }

    sql += `
      ORDER BY
        CASE c.priority
          WHEN 'Urgent' THEN 1
          WHEN 'High' THEN 2
          WHEN 'Medium' THEN 3
          ELSE 4
        END ASC,
        c.created_at DESC,
        c.id DESC
    `;

    const complaints = await queryAll(sql, params);
    return res.json({
      assignedLocation: { city, area },
      complaints
    });
  } catch (err) {
    console.error('Admin list complaints error:', err);
    return res.status(500).json({ error: 'Unable to load complaints.' });
  }
});

/**
 * GET /api/admin/complaints/:id
 * Fetches a single complaint + history ONLY if it belongs to the Admin's assigned jurisdiction.
 */
router.get('/complaints/:id', async (req, res) => {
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

    if (!canAdminAccessLocation(req.authUser, complaint.city, complaint.area)) {
      return res.status(403).json({
        error: 'Access denied. You can only access complaints from your assigned area.'
      });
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
    console.error('Admin get complaint error:', err);
    return res.status(500).json({ error: 'Unable to load complaint details.' });
  }
});

/**
 * PATCH /api/admin/complaints/:id
 * Updates status, priority, and official response ONLY if the complaint is in the Admin's assigned jurisdiction.
 */
router.patch('/complaints/:id', async (req, res) => {
  try {
    const complaintId = Number(req.params.id);
    if (!Number.isInteger(complaintId) || complaintId <= 0) {
      return res.status(400).json({ error: 'Invalid complaint ID.' });
    }

    const existing = await queryOne('SELECT * FROM complaints WHERE id = ?', [complaintId]);
    if (!existing) {
      return res.status(404).json({ error: 'Complaint not found.' });
    }

    if (!canAdminAccessLocation(req.authUser, existing.city, existing.area)) {
      return res.status(403).json({
        error: 'Access denied. You cannot manage complaints outside your assigned area.'
      });
    }

    const nextStatus = String(req.body.status || existing.status).trim();
    const nextPriority = String(req.body.priority || existing.priority).trim();
    const adminResponse = req.body.admin_response !== undefined
      ? String(req.body.admin_response).trim()
      : existing.admin_response;

    if (!ALLOWED_STATUSES.includes(nextStatus)) {
      return res.status(400).json({ error: 'Invalid complaint status.' });
    }
    if (!ALLOWED_PRIORITIES.includes(nextPriority)) {
      return res.status(400).json({ error: 'Invalid priority level.' });
    }
    if (adminResponse.length > 1000) {
      return res.status(400).json({ error: 'Administrator response cannot exceed 1000 characters.' });
    }

    const loc = buildAdminLocationWhere(req.authUser);
    const updatedAt = new Date().toISOString();

    await runInTransaction(async (tx) => {
      await tx.execute(
        `
          UPDATE complaints
          SET status = ?, priority = ?, admin_response = ?, updated_at = ?
          WHERE id = ? AND ${loc.clause}
        `,
        [nextStatus, nextPriority, adminResponse, updatedAt, complaintId, ...loc.params]
      );

      const statusChanged = existing.status !== nextStatus;
      const responseChanged = existing.admin_response !== adminResponse && adminResponse.length > 0;
      const priorityChanged = existing.priority !== nextPriority;

      if (statusChanged || responseChanged || priorityChanged) {
        const message = adminResponse || `Status updated to ${nextStatus} (Priority: ${nextPriority}).`;
        await tx.execute(
          `
            INSERT INTO complaint_updates (
              complaint_id, admin_id, status, message, is_read
            )
            VALUES (?, ?, ?, ?, 0)
          `,
          [complaintId, req.authUser.id, nextStatus, message]
        );
      }
    });

    const updated = await queryOne(
      `
        SELECT c.*, u.name AS citizen_name, u.email AS citizen_email, u.phone AS citizen_phone
        FROM complaints c
        INNER JOIN users u ON u.id = c.user_id
        WHERE c.id = ?
      `,
      [complaintId]
    );

    return res.json({
      message: 'Complaint updated successfully.',
      complaint: updated
    });
  } catch (err) {
    console.error('Admin update complaint error:', err);
    return res.status(500).json({ error: 'Unable to update complaint.' });
  }
});

/**
 * GET /api/admin/support
 * Lists Customer Support / Service tickets submitted by Citizens.
 */
router.get('/support', async (_req, res) => {
  try {
    const tickets = await queryAll(`
      SELECT
        st.*,
        u.name AS citizen_name,
        u.email AS citizen_email,
        u.phone AS citizen_phone
      FROM support_tickets st
      INNER JOIN users u ON u.id = st.user_id
      ORDER BY
        CASE st.status
          WHEN 'Open' THEN 1
          WHEN 'In Review' THEN 2
          ELSE 3
        END ASC,
        st.created_at DESC,
        st.id DESC
    `);

    return res.json({ tickets });
  } catch (err) {
    console.error('Admin list support error:', err);
    return res.status(500).json({ error: 'Unable to load support requests.' });
  }
});

/**
 * PATCH /api/admin/support/:id
 * Allows HDMC Admin to reply to and resolve a Citizen support request.
 */
router.patch('/support/:id', async (req, res) => {
  try {
    const ticketId = Number(req.params.id);
    if (!Number.isInteger(ticketId) || ticketId <= 0) {
      return res.status(400).json({ error: 'Invalid support ticket ID.' });
    }

    const existing = await queryOne('SELECT * FROM support_tickets WHERE id = ?', [ticketId]);
    if (!existing) {
      return res.status(404).json({ error: 'Support ticket not found.' });
    }

    const nextStatus = String(req.body.status || existing.status).trim();
    const adminReply = req.body.admin_reply !== undefined
      ? String(req.body.admin_reply).trim()
      : existing.admin_reply;

    if (!ALLOWED_SUPPORT_STATUSES.includes(nextStatus)) {
      return res.status(400).json({ error: 'Invalid support ticket status.' });
    }
    if (adminReply.length > 1000) {
      return res.status(400).json({ error: 'Support reply cannot exceed 1000 characters.' });
    }

    await execute(
      `
        UPDATE support_tickets
        SET status = ?, admin_reply = ?, replied_by = ?, updated_at = ?
        WHERE id = ?
      `,
      [nextStatus, adminReply, req.authUser.id, new Date().toISOString(), ticketId]
    );

    const updated = await queryOne(
      `
        SELECT
          st.*,
          u.name AS citizen_name,
          u.email AS citizen_email,
          u.phone AS citizen_phone
        FROM support_tickets st
        INNER JOIN users u ON u.id = st.user_id
        WHERE st.id = ?
      `,
      [ticketId]
    );

    return res.json({
      message: 'Support ticket updated successfully.',
      ticket: updated
    });
  } catch (err) {
    console.error('Admin update support error:', err);
    return res.status(500).json({ error: 'Unable to update support ticket.' });
  }
});

/**
 * GET /api/admin/notifications
 * Returns persistent notification history strictly for this Admin and their assigned jurisdiction.
 */
router.get('/notifications', async (req, res) => {
  try {
    const loc = buildAdminLocationWhere(req.authUser, 'c');

    const notifications = await queryAll(
      `
        SELECT
          n.id,
          n.admin_id,
          n.complaint_id,
          n.title,
          n.message,
          n.city,
          n.area,
          n.is_read,
          n.created_at,
          c.title AS complaint_title,
          c.park_name,
          c.status AS complaint_status,
          c.priority AS complaint_priority,
          u.name AS citizen_name
        FROM notifications n
        INNER JOIN complaints c ON c.id = n.complaint_id
        INNER JOIN users u ON u.id = c.user_id
        WHERE n.admin_id = ? AND ${loc.clause}
        ORDER BY n.is_read ASC, n.created_at DESC, n.id DESC
      `,
      [req.authUser.id, ...loc.params]
    );

    const unreadCount = notifications.reduce((acc, item) => acc + (item.is_read === 0 ? 1 : 0), 0);

    return res.json({
      notifications,
      unreadCount
    });
  } catch (err) {
    console.error('Admin notifications error:', err);
    return res.status(500).json({ error: 'Unable to load notifications.' });
  }
});

/**
 * POST /api/admin/notifications/read
 * Marks all unread notifications belonging to the logged-in Admin as read while preserving history.
 */
router.post('/notifications/read', async (req, res) => {
  try {
    const result = await execute(
      `
        UPDATE notifications
        SET is_read = 1
        WHERE admin_id = ? AND is_read = 0
      `,
      [req.authUser.id]
    );

    return res.json({
      message: 'All notifications marked as read.',
      updatedCount: Number(result.changes || 0)
    });
  } catch (err) {
    console.error('Admin mark all notifications read error:', err);
    return res.status(500).json({ error: 'Unable to update notification status.' });
  }
});

/**
 * POST /api/admin/notifications/:id/read
 * Marks a single Admin notification as read while preserving history.
 */
router.post('/notifications/:id/read', async (req, res) => {
  try {
    const notifId = Number(req.params.id);
    if (!Number.isInteger(notifId) || notifId <= 0) {
      return res.status(400).json({ error: 'Invalid notification ID.' });
    }

    const existing = await queryOne(
      `
        SELECT id, admin_id, is_read
        FROM notifications
        WHERE id = ? AND admin_id = ?
      `,
      [notifId, req.authUser.id]
    );

    if (!existing) {
      return res.status(404).json({ error: 'Notification not found.' });
    }

    await execute(
      `
        UPDATE notifications
        SET is_read = 1
        WHERE id = ? AND admin_id = ?
      `,
      [notifId, req.authUser.id]
    );

    return res.json({
      message: 'Notification marked as read.',
      notificationId: notifId
    });
  } catch (err) {
    console.error('Admin mark notification read error:', err);
    return res.status(500).json({ error: 'Unable to mark notification as read.' });
  }
});

module.exports = router;
