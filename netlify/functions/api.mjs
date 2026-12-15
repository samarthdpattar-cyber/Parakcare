import crypto from 'node:crypto';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import { getDatabase } from '@netlify/database';
import { getStore } from '@netlify/blobs';
import locationsMod from '../../config/locations.js';
import constantsMod from '../../config/constants.js';

const { LOCATIONS, isValidCityArea, canAdminAccessLocation } = locationsMod;
const {
  ALLOWED_CATEGORIES,
  ALLOWED_STATUSES,
  ALLOWED_PRIORITIES,
  ALLOWED_SUPPORT_CATEGORIES,
  ALLOWED_SUPPORT_STATUSES,
  suggestCategoryAndPriority
} = constantsMod;

const SESSION_COOKIE = 'parkcare.sid';
const SESSION_TTL_SEC = 60 * 60 * 24;
const BLOB_STORE_NAME = 'parkcare-uploads';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_REGEX = /^[0-9]{10,15}$/;
const ALLOWED_IMAGE_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);
const ALLOWED_IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp']);

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 5;
const attemptStore = new Map();

let cachedDb = null;
let adminSeedPromise = null;

function getEnv(key) {
  if (typeof globalThis.Netlify !== 'undefined' && globalThis.Netlify?.env?.get) {
    const val = globalThis.Netlify.env.get(key);
    if (val !== undefined && val !== '') return val;
  }
  return process.env[key];
}

function getDb() {
  if (!cachedDb) {
    cachedDb = getDatabase();
  }
  return cachedDb;
}

function getUploadsStore() {
  return getStore({ name: BLOB_STORE_NAME, consistency: 'strong' });
}

function getSessionSecret(context) {
  const configured = String(getEnv('SESSION_SECRET') || '').trim();
  if (configured) return configured;

  const fallbackSeed =
    String(getEnv('NETLIFY_DB_URL') || '') ||
    String(context?.site?.id || 'parkcare-netlify-fallback');
  return crypto.createHash('sha256').update(`parkcare:${fallbackSeed}`).digest('hex');
}

function jsonResponse(payload, status = 200, extraHeaders = {}) {
  return Response.json(payload, {
    status,
    headers: {
      'Cache-Control': 'no-store, no-cache, must-revalidate, private',
      ...extraHeaders
    }
  });
}

function normalizePhone(raw) {
  return String(raw || '').replace(/[\s\-()+]/g, '');
}

function parseCookies(req) {
  const header = req.headers.get('cookie') || '';
  const map = new Map();
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    map.set(key, decodeURIComponent(val));
  }
  return map;
}

function signSessionToken(userId, secret) {
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(
    JSON.stringify({ userId, iat: now, exp: now + SESSION_TTL_SEC })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifySessionToken(token, secret) {
  if (!token || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;

  const expected = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!parsed || !Number.isInteger(parsed.userId) || parsed.userId <= 0) return null;
    if (!parsed.exp || parsed.exp < Math.floor(Date.now() / 1000)) return null;
    return parsed;
  } catch (_err) {
    return null;
  }
}

function buildCookieHeader(req, token, maxAge = SESSION_TTL_SEC) {
  const url = new URL(req.url);
  const isHttps = url.protocol === 'https:' || req.headers.get('x-forwarded-proto') === 'https';
  const attrs = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`
  ];
  if (isHttps) attrs.push('Secure');
  return attrs.join('; ');
}

function pruneAttempts(list, now) {
  return list.filter((ts) => now - ts < LOGIN_WINDOW_MS);
}

function checkLoginRateLimit(ip, email) {
  const key = `${ip || 'unknown'}:${email}`;
  const now = Date.now();
  const recent = pruneAttempts(attemptStore.get(key) || [], now);
  if (recent.length >= MAX_LOGIN_ATTEMPTS) {
    const retryAfterSeconds = Math.max(1, Math.ceil((LOGIN_WINDOW_MS - (now - recent[0])) / 1000));
    return { blocked: true, key, retryAfterSeconds };
  }
  attemptStore.set(key, recent);
  return { blocked: false, key };
}

function recordFailedLogin(key) {
  if (!key) return;
  const now = Date.now();
  const recent = pruneAttempts(attemptStore.get(key) || [], now);
  recent.push(now);
  attemptStore.set(key, recent);
}

function clearLoginAttempts(key) {
  if (key) attemptStore.delete(key);
}

async function ensureAdminFromEnv() {
  if (!adminSeedPromise) {
    adminSeedPromise = (async () => {
      try {
        const email = String(getEnv('ADMIN_EMAIL') || '').trim().toLowerCase();
        const password = String(getEnv('ADMIN_PASSWORD') || '');
        const name = String(getEnv('ADMIN_NAME') || 'HDMC ParkCare Admin').trim();
        if (!email || password.length < 6) return;

        const db = getDb();
        const existing = await db.sql`SELECT id FROM users WHERE email = ${email}`;
        if (existing.length > 0) return;

        const hash = await bcrypt.hash(password, 12);
        await db.sql`
          INSERT INTO users (name, email, phone, password, role, assigned_city, assigned_area)
          VALUES (${name}, ${email}, '', ${hash}, 'admin', 'Hubballi', 'HDMC')
          ON CONFLICT (email) DO NOTHING
        `;
      } catch (err) {
        adminSeedPromise = null;
        console.error('Netlify ensureAdminFromEnv error:', err);
      }
    })();
  }
  return adminSeedPromise;
}

async function loadAuthenticatedUser(req, context) {
  const cookies = parseCookies(req);
  const rawToken = cookies.get(SESSION_COOKIE);
  if (!rawToken) return null;

  const session = verifySessionToken(rawToken, getSessionSecret(context));
  if (!session) return null;

  const db = getDb();
  const rows = await db.sql`
    SELECT id, name, email, phone, role, assigned_city, assigned_area, created_at
    FROM users
    WHERE id = ${session.userId}
  `;
  return rows[0] || null;
}

async function requireRole(req, context, expectedRole = null) {
  const user = await loadAuthenticatedUser(req, context);
  if (!user) {
    return {
      error: jsonResponse({ error: 'Authentication required. Please log in first.' }, 401)
    };
  }
  if (expectedRole === 'citizen' && user.role !== 'citizen') {
    return {
      error: jsonResponse({ error: 'Access denied. Citizen account required for this action.' }, 403)
    };
  }
  if (expectedRole === 'admin') {
    if (user.role !== 'admin') {
      return {
        error: jsonResponse({ error: 'Access denied. Administrator privileges required.' }, 403)
      };
    }
    if (!isValidCityArea(user.assigned_city, user.assigned_area)) {
      return {
        error: jsonResponse({ error: 'Administrator account does not have a valid assigned city and area.' }, 403)
      };
    }
  }
  return { user };
}

function buildPgAdminLocationClause(adminUser, startIdx = 1, tableAlias = '') {
  const prefix = tableAlias ? `${tableAlias}.` : '';
  if (adminUser.assigned_city === 'Hubballi' && adminUser.assigned_area === 'HDMC') {
    return {
      clause: `${prefix}city = $${startIdx}`,
      params: [adminUser.assigned_city],
      nextIdx: startIdx + 1
    };
  }
  return {
    clause: `${prefix}city = $${startIdx} AND ${prefix}area = $${startIdx + 1}`,
    params: [adminUser.assigned_city, adminUser.assigned_area],
    nextIdx: startIdx + 2
  };
}

async function readJsonBody(req) {
  try {
    return await req.json();
  } catch (_err) {
    return {};
  }
}

function getExtFromFile(file) {
  const rawExt = path.extname(file.name || '').toLowerCase();
  if (ALLOWED_IMAGE_EXT.has(rawExt)) return rawExt;
  if (file.type === 'image/png') return '.png';
  if (file.type === 'image/webp') return '.webp';
  return '.jpg';
}

export default async (req, context) => {
  const url = new URL(req.url);
  const pathname = url.pathname;
  const method = req.method.toUpperCase();

  try {
    // Public metadata & health routes
    if (method === 'GET' && pathname === '/api/health') {
      return jsonResponse({ status: 'ok', service: 'ParkCare', runtime: 'netlify' });
    }

    if (method === 'GET' && pathname === '/api/locations') {
      return jsonResponse({
        locations: LOCATIONS,
        categories: ALLOWED_CATEGORIES,
        supportCategories: ALLOWED_SUPPORT_CATEGORIES
      });
    }

    // Protected photo download via Netlify Blobs
    const uploadMatch = pathname.match(/^\/uploads\/([^/]+)$/);
    if (method === 'GET' && uploadMatch) {
      const auth = await requireRole(req, context, null);
      if (auth.error) return auth.error;
      const user = auth.user;

      const safeFilename = path.basename(decodeURIComponent(uploadMatch[1]));
      const db = getDb();
      const rows = await db.sql`
        SELECT user_id, city, area
        FROM complaints
        WHERE image = ${safeFilename}
      `;
      const complaint = rows[0];
      if (!complaint) {
        return jsonResponse({ error: 'Image not found.' }, 404);
      }
      if (user.role === 'citizen' && complaint.user_id !== user.id) {
        return jsonResponse({ error: 'Access denied to this photograph.' }, 403);
      }
      if (user.role === 'admin' && !canAdminAccessLocation(user, complaint.city, complaint.area)) {
        return jsonResponse({ error: 'Access denied. Complaint belongs to another area.' }, 403);
      }

      const store = getUploadsStore();
      const entry = await store.getWithMetadata(safeFilename, { type: 'arrayBuffer' });
      if (!entry || !entry.data) {
        return jsonResponse({ error: 'Image file missing in storage.' }, 404);
      }

      const contentType = entry.metadata?.contentType || 'image/jpeg';
      return new Response(entry.data, {
        status: 200,
        headers: {
          'Content-Type': contentType,
          'Cache-Control': 'private, no-store'
        }
      });
    }

    // ---------- Auth Routes ----------
    if (method === 'POST' && pathname === '/api/auth/register') {
      const body = await readJsonBody(req);
      const name = String(body.name || '').trim();
      const email = String(body.email || '').trim().toLowerCase();
      const phone = normalizePhone(body.phone);
      const password = String(body.password || '');
      const confirmPassword = String(body.confirmPassword || '');

      if (name.length < 2 || name.length > 80) {
        return jsonResponse({ error: 'Full name must be between 2 and 80 characters.' }, 400);
      }
      if (!EMAIL_REGEX.test(email)) {
        return jsonResponse({ error: 'Please provide a valid email address.' }, 400);
      }
      if (!PHONE_REGEX.test(phone)) {
        return jsonResponse({ error: 'Please provide a valid 10 to 15 digit phone number.' }, 400);
      }
      if (password.length < 6 || password.length > 100) {
        return jsonResponse({ error: 'Password must be between 6 and 100 characters.' }, 400);
      }
      if (confirmPassword && password !== confirmPassword) {
        return jsonResponse({ error: 'Password and Confirm Password do not match.' }, 400);
      }

      const db = getDb();
      const existing = await db.sql`SELECT id FROM users WHERE email = ${email}`;
      if (existing.length > 0) {
        return jsonResponse({ error: 'An account with this email already exists.' }, 409);
      }

      const passwordHash = await bcrypt.hash(password, 10);
      const inserted = await db.sql`
        INSERT INTO users (name, email, phone, password, role, assigned_city, assigned_area)
        VALUES (${name}, ${email}, ${phone}, ${passwordHash}, 'citizen', NULL, NULL)
        RETURNING id, name, email, phone, role, assigned_city, assigned_area, created_at
      `;
      const newUser = inserted[0];
      const token = signSessionToken(newUser.id, getSessionSecret(context));

      return jsonResponse(
        {
          message: 'Citizen registration successful! Welcome to ParkCare.',
          user: newUser
        },
        201,
        { 'Set-Cookie': buildCookieHeader(req, token) }
      );
    }

    if (method === 'POST' && pathname === '/api/auth/login') {
      await ensureAdminFromEnv();
      const body = await readJsonBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      const loginAs = body.loginAs ? String(body.loginAs).trim().toLowerCase() : null;

      const rate = checkLoginRateLimit(context?.ip, email);
      if (rate.blocked) {
        return jsonResponse(
          {
            error: `Too many failed login attempts. Please wait ${Math.ceil(rate.retryAfterSeconds / 60)} minute(s) before trying again.`
          },
          429,
          { 'Retry-After': String(rate.retryAfterSeconds) }
        );
      }

      if (!EMAIL_REGEX.test(email) || !password) {
        return jsonResponse({ error: 'Email and password are required.' }, 400);
      }
      if (loginAs && loginAs !== 'citizen' && loginAs !== 'admin') {
        return jsonResponse({ error: 'Invalid login portal selection.' }, 400);
      }

      const db = getDb();
      const rows = await db.sql`
        SELECT id, name, email, phone, password, role, assigned_city, assigned_area, created_at
        FROM users
        WHERE email = ${email}
      `;
      const user = rows[0];
      if (!user) {
        recordFailedLogin(rate.key);
        return jsonResponse({ error: 'Invalid email or password.' }, 401);
      }

      const isMatch = await bcrypt.compare(password, user.password);
      if (!isMatch) {
        recordFailedLogin(rate.key);
        return jsonResponse({ error: 'Invalid email or password.' }, 401);
      }

      if (loginAs && user.role !== loginAs) {
        recordFailedLogin(rate.key);
        return jsonResponse(
          {
            error: loginAs === 'admin'
              ? 'This account is not an Administrator account. Please use Citizen Login.'
              : 'Administrator accounts must sign in using the Admin Login tab.'
          },
          403
        );
      }

      clearLoginAttempts(rate.key);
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
      const token = signSessionToken(safeUser.id, getSessionSecret(context));

      return jsonResponse(
        {
          message: 'Login successful.',
          user: safeUser
        },
        200,
        { 'Set-Cookie': buildCookieHeader(req, token) }
      );
    }

    if (method === 'POST' && pathname === '/api/auth/logout') {
      return jsonResponse(
        { message: 'Logged out successfully.' },
        200,
        { 'Set-Cookie': buildCookieHeader(req, '', 0) }
      );
    }

    if (method === 'GET' && pathname === '/api/auth/me') {
      await ensureAdminFromEnv();
      const user = await loadAuthenticatedUser(req, context);
      return jsonResponse({ user });
    }

    if (method === 'PATCH' && pathname === '/api/auth/profile') {
      const auth = await requireRole(req, context, null);
      if (auth.error) return auth.error;
      const body = await readJsonBody(req);
      const name = String(body.name || '').trim();
      const phone = normalizePhone(body.phone);

      if (name.length < 2 || name.length > 80) {
        return jsonResponse({ error: 'Full name must be between 2 and 80 characters.' }, 400);
      }
      if (auth.user.role === 'citizen' && !PHONE_REGEX.test(phone)) {
        return jsonResponse({ error: 'Please provide a valid 10 to 15 digit phone number.' }, 400);
      }

      const db = getDb();
      const updatedRows = await db.sql`
        UPDATE users
        SET name = ${name}, phone = ${phone}
        WHERE id = ${auth.user.id}
        RETURNING id, name, email, phone, role, assigned_city, assigned_area, created_at
      `;
      return jsonResponse({
        message: 'Profile updated successfully.',
        user: updatedRows[0]
      });
    }

    // ---------- Citizen Complaint Routes ----------
    if (method === 'POST' && pathname === '/api/complaints/suggest-category') {
      const auth = await requireRole(req, context, 'citizen');
      if (auth.error) return auth.error;
      const body = await readJsonBody(req);
      const title = String(body.title || '').trim();
      const description = String(body.description || '').trim();

      if (!title && !description) {
        return jsonResponse({ error: 'Enter a complaint title or description first.' }, 400);
      }
      return jsonResponse(suggestCategoryAndPriority(title, description));
    }

    if (method === 'GET' && pathname === '/api/complaints/notifications') {
      const auth = await requireRole(req, context, 'citizen');
      if (auth.error) return auth.error;
      const db = getDb();
      const notifications = await db.sql`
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
        WHERE c.user_id = ${auth.user.id} AND cu.admin_id IS NOT NULL
        ORDER BY cu.created_at DESC, cu.id DESC
        LIMIT 30
      `;
      const unreadCount = notifications.filter((item) => item.is_read === 0).length;
      return jsonResponse({ notifications, unreadCount });
    }

    if (method === 'POST' && pathname === '/api/complaints/notifications/read') {
      const auth = await requireRole(req, context, 'citizen');
      if (auth.error) return auth.error;
      const db = getDb();
      await db.sql`
        UPDATE complaint_updates
        SET is_read = 1
        WHERE complaint_id IN (SELECT id FROM complaints WHERE user_id = ${auth.user.id})
          AND admin_id IS NOT NULL
          AND is_read = 0
      `;
      return jsonResponse({ message: 'All notifications marked as read.' });
    }

    if (method === 'GET' && pathname === '/api/complaints/my') {
      const auth = await requireRole(req, context, 'citizen');
      if (auth.error) return auth.error;

      const status = String(url.searchParams.get('status') || '').trim();
      const category = String(url.searchParams.get('category') || '').trim();
      const search = String(url.searchParams.get('search') || '').trim();

      let sql = `
        SELECT
          id, user_id, title, description, category, city, area, park_name,
          location, latitude, longitude, image, status, priority, admin_response,
          created_at, updated_at
        FROM complaints
        WHERE user_id = $1
      `;
      const params = [auth.user.id];

      if (status && status !== 'All') {
        params.push(status);
        sql += ` AND status = $${params.length}`;
      }
      if (category && category !== 'All') {
        params.push(category);
        sql += ` AND category = $${params.length}`;
      }
      if (search) {
        const cleanedId = search.replace(/^#/, '');
        const likeTerm = `%${search}%`;
        if (/^\d+$/.test(cleanedId)) {
          params.push(Number(cleanedId), likeTerm);
          sql += ` AND (id = $${params.length - 1} OR title ILIKE $${params.length} OR park_name ILIKE $${params.length})`;
        } else {
          params.push(likeTerm);
          const idx = params.length;
          sql += ` AND (title ILIKE $${idx} OR park_name ILIKE $${idx} OR location ILIKE $${idx} OR area ILIKE $${idx} OR city ILIKE $${idx} OR description ILIKE $${idx})`;
        }
      }

      sql += ' ORDER BY created_at DESC, id DESC';

      const db = getDb();
      const [complaintsRes, summaryRows] = await Promise.all([
        db.pool.query(sql, params),
        db.sql`
          SELECT
            COUNT(*)::int AS total,
            COALESCE(SUM(CASE WHEN status = 'Submitted' THEN 1 ELSE 0 END), 0)::int AS submitted,
            COALESCE(SUM(CASE WHEN status = 'Under Review' THEN 1 ELSE 0 END), 0)::int AS "underReview",
            COALESCE(SUM(CASE WHEN status = 'In Progress' THEN 1 ELSE 0 END), 0)::int AS "inProgress",
            COALESCE(SUM(CASE WHEN status = 'Resolved' THEN 1 ELSE 0 END), 0)::int AS resolved,
            COALESCE(SUM(CASE WHEN status = 'Rejected' THEN 1 ELSE 0 END), 0)::int AS rejected
          FROM complaints
          WHERE user_id = ${auth.user.id}
        `
      ]);

      return jsonResponse({
        complaints: complaintsRes.rows,
        summary: summaryRows[0] || {
          total: 0,
          submitted: 0,
          underReview: 0,
          inProgress: 0,
          resolved: 0,
          rejected: 0
        }
      });
    }

    if (method === 'POST' && pathname === '/api/complaints') {
      const auth = await requireRole(req, context, 'citizen');
      if (auth.error) return auth.error;

      const contentType = req.headers.get('content-type') || '';
      let fields = {};
      let imageFile = null;

      if (contentType.includes('multipart/form-data')) {
        const form = await req.formData();
        for (const [k, v] of form.entries()) {
          if (v instanceof File) {
            if (v.size > 0) imageFile = v;
          } else {
            fields[k] = v;
          }
        }
      } else {
        fields = await readJsonBody(req);
      }

      const title = String(fields.title || '').trim();
      const description = String(fields.description || '').trim();
      const category = String(fields.category || '').trim();
      const city = String(fields.city || '').trim();
      const area = String(fields.area || '').trim();
      const parkName = String(fields.park_name || '').trim();
      const location = String(fields.location || '').trim();
      const priority = String(fields.priority || 'Medium').trim();

      const rawLat = fields.latitude;
      const rawLng = fields.longitude;
      const parsedLat = rawLat !== undefined && rawLat !== '' ? Number(rawLat) : null;
      const parsedLng = rawLng !== undefined && rawLng !== '' ? Number(rawLng) : null;
      const latitude = parsedLat !== null && Number.isFinite(parsedLat) && parsedLat >= -90 && parsedLat <= 90
        ? parsedLat
        : null;
      const longitude = parsedLng !== null && Number.isFinite(parsedLng) && parsedLng >= -180 && parsedLng <= 180
        ? parsedLng
        : null;

      if (title.length < 4 || title.length > 150) {
        return jsonResponse({ error: 'Complaint title must be between 4 and 150 characters.' }, 400);
      }
      if (description.length < 10 || description.length > 2000) {
        return jsonResponse({ error: 'Detailed description must be between 10 and 2000 characters.' }, 400);
      }
      if (!ALLOWED_CATEGORIES.includes(category)) {
        return jsonResponse({ error: 'Please select a valid complaint category.' }, 400);
      }
      if (!isValidCityArea(city, area)) {
        return jsonResponse({ error: 'Please select a valid City and Area/Locality from the list.' }, 400);
      }
      if (parkName.length < 2 || parkName.length > 120) {
        return jsonResponse({ error: 'Please enter a valid park or garden name.' }, 400);
      }
      if (location.length < 3 || location.length > 200) {
        return jsonResponse({ error: 'Please enter the exact location or landmark inside the park.' }, 400);
      }
      if (!ALLOWED_PRIORITIES.includes(priority)) {
        return jsonResponse({ error: 'Invalid priority level selected.' }, 400);
      }

      let imageFilename = null;
      if (imageFile) {
        const ext = path.extname(imageFile.name || '').toLowerCase();
        if (!ALLOWED_IMAGE_MIME.has(imageFile.type) || (ext && !ALLOWED_IMAGE_EXT.has(ext))) {
          return jsonResponse({ error: 'Only JPG, PNG, and WebP images up to 4.5 MB are allowed.' }, 400);
        }
        if (imageFile.size > 5 * 1024 * 1024) {
          return jsonResponse({ error: 'Uploaded image exceeds the 5 MB size limit.' }, 400);
        }
        imageFilename = `${crypto.randomUUID()}${getExtFromFile(imageFile)}`;
        const store = getUploadsStore();
        await store.set(imageFilename, await imageFile.arrayBuffer(), {
          metadata: {
            contentType: imageFile.type || 'image/jpeg',
            userId: auth.user.id
          }
        });
      }

      const db = getDb();
      const client = await db.pool.connect();
      try {
        await client.query('BEGIN');

        const insertComplaint = await client.query(
          `
            INSERT INTO complaints (
              user_id, title, description, category, city, area, park_name,
              location, latitude, longitude, image, status, priority
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'Submitted', $12)
            RETURNING *
          `,
          [
            auth.user.id,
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
        const savedComplaint = insertComplaint.rows[0];

        await client.query(
          `
            INSERT INTO complaint_updates (
              complaint_id, admin_id, status, message, is_read
            )
            VALUES ($1, NULL, 'Submitted', 'Complaint submitted by citizen.', 1)
          `,
          [savedComplaint.id]
        );

        // Generate Admin notifications only after complaint insertion succeeds
        const adminsRes = await client.query(`
          SELECT id, role, assigned_city, assigned_area
          FROM users
          WHERE role = 'admin'
        `);
        const matchingAdmins = adminsRes.rows.filter((admin) =>
          canAdminAccessLocation(admin, savedComplaint.city, savedComplaint.area)
        );

        const notifTitle = `New Complaint: ${savedComplaint.title}`;
        const notifMessage = `${savedComplaint.park_name} (${savedComplaint.area}, ${savedComplaint.city}) • ${savedComplaint.category} [${savedComplaint.priority}]`;

        for (const admin of matchingAdmins) {
          await client.query(
            `
              INSERT INTO notifications (
                admin_id, complaint_id, title, message, city, area, is_read, created_at
              )
              VALUES ($1, $2, $3, $4, $5, $6, 0, $7)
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

        await client.query('COMMIT');
        return jsonResponse(
          {
            message: 'Complaint submitted successfully!',
            complaint: savedComplaint,
            notifiedAdmins: matchingAdmins.length
          },
          201
        );
      } catch (err) {
        await client.query('ROLLBACK');
        if (imageFilename) {
          await getUploadsStore().delete(imageFilename).catch(() => {});
        }
        throw err;
      } finally {
        client.release();
      }
    }

    const complaintDetailMatch = pathname.match(/^\/api\/complaints\/(\d+)$/);
    if (method === 'GET' && complaintDetailMatch) {
      const auth = await requireRole(req, context, null);
      if (auth.error) return auth.error;
      const complaintId = Number(complaintDetailMatch[1]);
      if (!Number.isInteger(complaintId) || complaintId <= 0) {
        return jsonResponse({ error: 'Invalid complaint ID.' }, 400);
      }

      const db = getDb();
      const rows = await db.sql`
        SELECT
          c.*,
          u.name AS citizen_name,
          u.email AS citizen_email,
          u.phone AS citizen_phone
        FROM complaints c
        INNER JOIN users u ON u.id = c.user_id
        WHERE c.id = ${complaintId}
      `;
      const complaint = rows[0];
      if (!complaint) {
        return jsonResponse({ error: 'Complaint not found.' }, 404);
      }

      if (auth.user.role === 'citizen') {
        if (complaint.user_id !== auth.user.id) {
          return jsonResponse({ error: 'Access denied. You can only view your own complaints.' }, 403);
        }
        delete complaint.citizen_email;
        delete complaint.citizen_phone;
      } else if (auth.user.role === 'admin') {
        if (!canAdminAccessLocation(auth.user, complaint.city, complaint.area)) {
          return jsonResponse({ error: 'Access denied. This complaint belongs to another assigned area.' }, 403);
        }
      } else {
        return jsonResponse({ error: 'Access denied.' }, 403);
      }

      const updates = await db.sql`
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
        WHERE cu.complaint_id = ${complaintId}
        ORDER BY cu.created_at ASC, cu.id ASC
      `;

      return jsonResponse({ complaint, updates });
    }

    // ---------- Support Routes ----------
    if (method === 'GET' && pathname === '/api/support/my') {
      const auth = await requireRole(req, context, 'citizen');
      if (auth.error) return auth.error;
      const db = getDb();
      const tickets = await db.sql`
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
        WHERE st.user_id = ${auth.user.id}
        ORDER BY st.created_at DESC, st.id DESC
      `;
      return jsonResponse({
        tickets,
        categories: ALLOWED_SUPPORT_CATEGORIES
      });
    }

    if (method === 'POST' && pathname === '/api/support') {
      const auth = await requireRole(req, context, 'citizen');
      if (auth.error) return auth.error;
      const body = await readJsonBody(req);
      const subject = String(body.subject || '').trim();
      const category = String(body.category || '').trim();
      const message = String(body.message || '').trim();

      if (subject.length < 4 || subject.length > 120) {
        return jsonResponse({ error: 'Subject must be between 4 and 120 characters.' }, 400);
      }
      if (!ALLOWED_SUPPORT_CATEGORIES.includes(category)) {
        return jsonResponse({ error: 'Please select a valid support topic.' }, 400);
      }
      if (message.length < 10 || message.length > 1500) {
        return jsonResponse({ error: 'Support message must be between 10 and 1500 characters.' }, 400);
      }

      const db = getDb();
      const rows = await db.sql`
        INSERT INTO support_tickets (user_id, subject, category, message, status)
        VALUES (${auth.user.id}, ${subject}, ${category}, ${message}, 'Open')
        RETURNING *
      `;
      return jsonResponse(
        {
          message: 'Support request submitted! Our HDMC support team will respond shortly.',
          ticket: rows[0]
        },
        201
      );
    }

    // ---------- Admin Routes ----------
    if (pathname.startsWith('/api/admin')) {
      const auth = await requireRole(req, context, 'admin');
      if (auth.error) return auth.error;
      const adminUser = auth.user;
      const db = getDb();

      if (method === 'GET' && pathname === '/api/admin/stats') {
        const loc = buildPgAdminLocationClause(adminUser, 1);
        const [totalsRes, catRes, statusRes, priorityRes] = await Promise.all([
          db.pool.query(
            `
              SELECT
                COUNT(*)::int AS total,
                COALESCE(SUM(CASE WHEN status = 'Submitted' THEN 1 ELSE 0 END), 0)::int AS pending,
                COALESCE(SUM(CASE WHEN status = 'Under Review' THEN 1 ELSE 0 END), 0)::int AS "underReview",
                COALESCE(SUM(CASE WHEN status = 'In Progress' THEN 1 ELSE 0 END), 0)::int AS "inProgress",
                COALESCE(SUM(CASE WHEN status = 'Resolved' THEN 1 ELSE 0 END), 0)::int AS resolved,
                COALESCE(SUM(CASE WHEN status = 'Rejected' THEN 1 ELSE 0 END), 0)::int AS rejected,
                COALESCE(SUM(CASE WHEN priority IN ('High', 'Urgent') AND status NOT IN ('Resolved', 'Rejected') THEN 1 ELSE 0 END), 0)::int AS "highPriorityOpen"
              FROM complaints
              WHERE ${loc.clause}
            `,
            loc.params
          ),
          db.pool.query(
            `
              SELECT category, COUNT(*)::int AS count
              FROM complaints
              WHERE ${loc.clause}
              GROUP BY category
              ORDER BY count DESC
            `,
            loc.params
          ),
          db.pool.query(
            `
              SELECT status, COUNT(*)::int AS count
              FROM complaints
              WHERE ${loc.clause}
              GROUP BY status
            `,
            loc.params
          ),
          db.pool.query(
            `
              SELECT priority, COUNT(*)::int AS count
              FROM complaints
              WHERE ${loc.clause}
              GROUP BY priority
            `,
            loc.params
          )
        ]);

        const totals = totalsRes.rows[0] || {};
        const total = Number(totals.total || 0);
        const resolved = Number(totals.resolved || 0);
        const resolutionRate = total > 0 ? Math.round((resolved / total) * 100) : 0;

        return jsonResponse({
          assignedLocation: { city: adminUser.assigned_city, area: adminUser.assigned_area },
          totals: {
            total,
            pending: Number(totals.pending || 0),
            underReview: Number(totals.underReview || 0),
            inProgress: Number(totals.inProgress || 0),
            resolved,
            rejected: Number(totals.rejected || 0),
            highPriorityOpen: Number(totals.highPriorityOpen || 0),
            resolutionRate
          },
          byCategory: catRes.rows,
          byStatus: statusRes.rows,
          byPriority: priorityRes.rows
        });
      }

      if (method === 'GET' && pathname === '/api/admin/complaints') {
        const loc = buildPgAdminLocationClause(adminUser, 1, 'c');
        const category = String(url.searchParams.get('category') || '').trim();
        const status = String(url.searchParams.get('status') || '').trim();
        const priority = String(url.searchParams.get('priority') || '').trim();
        const search = String(url.searchParams.get('search') || '').trim();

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
          params.push(category);
          sql += ` AND c.category = $${params.length}`;
        }
        if (status && status !== 'All') {
          params.push(status);
          sql += ` AND c.status = $${params.length}`;
        }
        if (priority && priority !== 'All') {
          params.push(priority);
          sql += ` AND c.priority = $${params.length}`;
        }
        if (search) {
          const cleanedId = search.replace(/^#/, '');
          const likeTerm = `%${search}%`;
          if (/^\d+$/.test(cleanedId)) {
            params.push(Number(cleanedId), likeTerm);
            sql += ` AND (c.id = $${params.length - 1} OR c.title ILIKE $${params.length} OR c.park_name ILIKE $${params.length})`;
          } else {
            params.push(likeTerm);
            const idx = params.length;
            sql += ` AND (c.title ILIKE $${idx} OR c.park_name ILIKE $${idx} OR c.location ILIKE $${idx} OR c.area ILIKE $${idx} OR c.description ILIKE $${idx} OR u.name ILIKE $${idx})`;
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

        const complaintsRes = await db.pool.query(sql, params);
        return jsonResponse({
          assignedLocation: { city: adminUser.assigned_city, area: adminUser.assigned_area },
          complaints: complaintsRes.rows
        });
      }

      const adminComplaintMatch = pathname.match(/^\/api\/admin\/complaints\/(\d+)$/);
      if (adminComplaintMatch) {
        const complaintId = Number(adminComplaintMatch[1]);
        if (!Number.isInteger(complaintId) || complaintId <= 0) {
          return jsonResponse({ error: 'Invalid complaint ID.' }, 400);
        }

        if (method === 'GET') {
          const rows = await db.sql`
            SELECT
              c.*,
              u.name AS citizen_name,
              u.email AS citizen_email,
              u.phone AS citizen_phone
            FROM complaints c
            INNER JOIN users u ON u.id = c.user_id
            WHERE c.id = ${complaintId}
          `;
          const complaint = rows[0];
          if (!complaint) {
            return jsonResponse({ error: 'Complaint not found.' }, 404);
          }
          if (!canAdminAccessLocation(adminUser, complaint.city, complaint.area)) {
            return jsonResponse({
              error: 'Access denied. You can only access complaints from your assigned area.'
            }, 403);
          }

          const updates = await db.sql`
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
            WHERE cu.complaint_id = ${complaintId}
            ORDER BY cu.created_at ASC, cu.id ASC
          `;
          return jsonResponse({ complaint, updates });
        }

        if (method === 'PATCH') {
          const existingRows = await db.sql`SELECT * FROM complaints WHERE id = ${complaintId}`;
          const existing = existingRows[0];
          if (!existing) {
            return jsonResponse({ error: 'Complaint not found.' }, 404);
          }
          if (!canAdminAccessLocation(adminUser, existing.city, existing.area)) {
            return jsonResponse({
              error: 'Access denied. You cannot manage complaints outside your assigned area.'
            }, 403);
          }

          const body = await readJsonBody(req);
          const nextStatus = String(body.status || existing.status).trim();
          const nextPriority = String(body.priority || existing.priority).trim();
          const adminResponse = body.admin_response !== undefined
            ? String(body.admin_response).trim()
            : existing.admin_response;

          if (!ALLOWED_STATUSES.includes(nextStatus)) {
            return jsonResponse({ error: 'Invalid complaint status.' }, 400);
          }
          if (!ALLOWED_PRIORITIES.includes(nextPriority)) {
            return jsonResponse({ error: 'Invalid priority level.' }, 400);
          }
          if (adminResponse.length > 1000) {
            return jsonResponse({ error: 'Administrator response cannot exceed 1000 characters.' }, 400);
          }

          const loc = buildPgAdminLocationClause(adminUser, 5);
          const client = await db.pool.connect();
          try {
            await client.query('BEGIN');
            await client.query(
              `
                UPDATE complaints
                SET status = $1, priority = $2, admin_response = $3, updated_at = NOW()
                WHERE id = $4 AND ${loc.clause}
              `,
              [nextStatus, nextPriority, adminResponse, complaintId, ...loc.params]
            );

            const statusChanged = existing.status !== nextStatus;
            const responseChanged = existing.admin_response !== adminResponse && adminResponse.length > 0;
            const priorityChanged = existing.priority !== nextPriority;

            if (statusChanged || responseChanged || priorityChanged) {
              const message = adminResponse || `Status updated to ${nextStatus} (Priority: ${nextPriority}).`;
              await client.query(
                `
                  INSERT INTO complaint_updates (
                    complaint_id, admin_id, status, message, is_read
                  )
                  VALUES ($1, $2, $3, $4, 0)
                `,
                [complaintId, adminUser.id, nextStatus, message]
              );
            }
            await client.query('COMMIT');
          } catch (err) {
            await client.query('ROLLBACK');
            throw err;
          } finally {
            client.release();
          }

          const updatedRows = await db.sql`
            SELECT c.*, u.name AS citizen_name, u.email AS citizen_email, u.phone AS citizen_phone
            FROM complaints c
            INNER JOIN users u ON u.id = c.user_id
            WHERE c.id = ${complaintId}
          `;
          return jsonResponse({
            message: 'Complaint updated successfully.',
            complaint: updatedRows[0]
          });
        }
      }

      if (method === 'GET' && pathname === '/api/admin/support') {
        const tickets = await db.sql`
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
        `;
        return jsonResponse({ tickets });
      }

      const adminSupportMatch = pathname.match(/^\/api\/admin\/support\/(\d+)$/);
      if (method === 'PATCH' && adminSupportMatch) {
        const ticketId = Number(adminSupportMatch[1]);
        if (!Number.isInteger(ticketId) || ticketId <= 0) {
          return jsonResponse({ error: 'Invalid support ticket ID.' }, 400);
        }

        const existingRows = await db.sql`SELECT * FROM support_tickets WHERE id = ${ticketId}`;
        const existing = existingRows[0];
        if (!existing) {
          return jsonResponse({ error: 'Support ticket not found.' }, 404);
        }

        const body = await readJsonBody(req);
        const nextStatus = String(body.status || existing.status).trim();
        const adminReply = body.admin_reply !== undefined
          ? String(body.admin_reply).trim()
          : existing.admin_reply;

        if (!ALLOWED_SUPPORT_STATUSES.includes(nextStatus)) {
          return jsonResponse({ error: 'Invalid support ticket status.' }, 400);
        }
        if (adminReply.length > 1000) {
          return jsonResponse({ error: 'Support reply cannot exceed 1000 characters.' }, 400);
        }

        await db.sql`
          UPDATE support_tickets
          SET status = ${nextStatus}, admin_reply = ${adminReply}, replied_by = ${adminUser.id}, updated_at = NOW()
          WHERE id = ${ticketId}
        `;

        const updatedRows = await db.sql`
          SELECT
            st.*,
            u.name AS citizen_name,
            u.email AS citizen_email,
            u.phone AS citizen_phone
          FROM support_tickets st
          INNER JOIN users u ON u.id = st.user_id
          WHERE st.id = ${ticketId}
        `;
        return jsonResponse({
          message: 'Support ticket updated successfully.',
          ticket: updatedRows[0]
        });
      }

      if (method === 'GET' && pathname === '/api/admin/notifications') {
        const loc = buildPgAdminLocationClause(adminUser, 2, 'c');
        const notificationsRes = await db.pool.query(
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
            WHERE n.admin_id = $1 AND ${loc.clause}
            ORDER BY n.is_read ASC, n.created_at DESC, n.id DESC
          `,
          [adminUser.id, ...loc.params]
        );
        const notifications = notificationsRes.rows;
        const unreadCount = notifications.reduce((acc, item) => acc + (item.is_read === 0 ? 1 : 0), 0);
        return jsonResponse({ notifications, unreadCount });
      }

      if (method === 'POST' && pathname === '/api/admin/notifications/read') {
        const updated = await db.sql`
          UPDATE notifications
          SET is_read = 1
          WHERE admin_id = ${adminUser.id} AND is_read = 0
          RETURNING id
        `;
        return jsonResponse({
          message: 'All notifications marked as read.',
          updatedCount: updated.length
        });
      }

      const adminNotifReadMatch = pathname.match(/^\/api\/admin\/notifications\/(\d+)\/read$/);
      if (method === 'POST' && adminNotifReadMatch) {
        const notifId = Number(adminNotifReadMatch[1]);
        if (!Number.isInteger(notifId) || notifId <= 0) {
          return jsonResponse({ error: 'Invalid notification ID.' }, 400);
        }

        const existing = await db.sql`
          SELECT id, admin_id, is_read
          FROM notifications
          WHERE id = ${notifId} AND admin_id = ${adminUser.id}
        `;
        if (existing.length === 0) {
          return jsonResponse({ error: 'Notification not found.' }, 404);
        }

        await db.sql`
          UPDATE notifications
          SET is_read = 1
          WHERE id = ${notifId} AND admin_id = ${adminUser.id}
        `;
        return jsonResponse({
          message: 'Notification marked as read.',
          notificationId: notifId
        });
      }
    }

    return jsonResponse({ error: 'API route not found.' }, 404);
  } catch (err) {
    console.error('Netlify API error:', err);
    return jsonResponse({ error: 'Server database error occurred. Please try again.' }, 500);
  }
};

export const config = {
  path: ['/api/*', '/uploads/*']
};
