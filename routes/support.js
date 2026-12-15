const express = require('express');
const {
  queryAll,
  queryOne,
  insertReturningId,
  ALLOWED_SUPPORT_CATEGORIES
} = require('../database/db');
const { requireCitizen } = require('../middleware/auth');

const router = express.Router();

// All routes in this file are for authenticated Citizens only
router.use(requireCitizen);

/**
 * GET /api/support/my
 * Lists support/service tickets submitted by the currently logged-in Citizen.
 */
router.get('/my', async (req, res) => {
  try {
    const tickets = await queryAll(
      `
        SELECT
          st.id,
          st.subject,
          st.category,
          st.message,
          st.status,
          st.admin_reply,
          st.created_at,
          st.updated_at,
          u.name AS replied_by_name
        FROM support_tickets st
        LEFT JOIN users u ON u.id = st.replied_by
        WHERE st.user_id = ?
        ORDER BY st.created_at DESC, st.id DESC
      `,
      [req.authUser.id]
    );

    return res.json({
      tickets,
      categories: ALLOWED_SUPPORT_CATEGORIES
    });
  } catch (err) {
    console.error('Get citizen support tickets error:', err);
    return res.status(500).json({ error: 'Unable to load your support requests.' });
  }
});

/**
 * POST /api/support
 * Submits a new Customer Support / Service inquiry from a Citizen.
 */
router.post('/', async (req, res) => {
  try {
    const subject = String(req.body.subject || '').trim();
    const category = String(req.body.category || '').trim();
    const message = String(req.body.message || '').trim();

    if (subject.length < 4 || subject.length > 120) {
      return res.status(400).json({ error: 'Subject must be between 4 and 120 characters.' });
    }
    if (!ALLOWED_SUPPORT_CATEGORIES.includes(category)) {
      return res.status(400).json({ error: 'Please select a valid support topic.' });
    }
    if (message.length < 10 || message.length > 1500) {
      return res.status(400).json({ error: 'Support message must be between 10 and 1500 characters.' });
    }

    const ticketId = await insertReturningId(
      `
        INSERT INTO support_tickets (user_id, subject, category, message, status)
        VALUES (?, ?, ?, ?, 'Open')
      `,
      [req.authUser.id, subject, category, message]
    );

    const created = await queryOne('SELECT * FROM support_tickets WHERE id = ?', [ticketId]);
    return res.status(201).json({
      message: 'Support request submitted! Our HDMC support team will respond shortly.',
      ticket: created
    });
  } catch (err) {
    console.error('Create support ticket error:', err);
    return res.status(500).json({ error: 'Unable to submit support request right now.' });
  }
});

module.exports = router;
