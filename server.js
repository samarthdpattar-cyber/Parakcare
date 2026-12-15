require('dotenv').config();

const express = require('express');
const session = require('express-session');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');

const {
  initDatabase,
  isPostgres,
  queryOne,
  execute,
  checkpointDatabase,
  ALLOWED_CATEGORIES,
  ALLOWED_SUPPORT_CATEGORIES
} = require('./database/db');
const bcrypt = require('bcryptjs');
const { LOCATIONS, canAdminAccessLocation } = require('./config/locations');
const { loadAuthenticatedUser } = require('./middleware/auth');
const authRoutes = require('./routes/auth');
const complaintRoutes = require('./routes/complaints');
const adminRoutes = require('./routes/admin');
const supportRoutes = require('./routes/support');

const app = express();
const PORT = Number(process.env.PORT) || 3000;

// Trust reverse proxy headers (enables HTTPS tunnels & cloud hosting)
app.set('trust proxy', 1);

/**
 * Persistent SQLite / PostgreSQL session store so logins survive server restarts and Render sleeps.
 */
class DatabaseSessionStore extends session.Store {
  get(sid, callback) {
    const now = Date.now();
    queryOne('SELECT sess, expire_at FROM user_sessions WHERE sid = ?', [sid])
      .then((row) => {
        if (!row) return callback(null, null);
        if (Number(row.expire_at) <= now) {
          execute('DELETE FROM user_sessions WHERE sid = ?', [sid]).catch(() => {});
          return callback(null, null);
        }
        return callback(null, JSON.parse(row.sess));
      })
      .catch((err) => callback(err));
  }

  set(sid, sess, callback) {
    const maxAgeMs = Number(sess?.cookie?.originalMaxAge || 1000 * 60 * 60 * 24);
    const expireAt = Date.now() + maxAgeMs;
    const payload = JSON.stringify(sess);

    const sql = isPostgres
      ? `
          INSERT INTO user_sessions (sid, sess, expire_at)
          VALUES (?, ?, ?)
          ON CONFLICT (sid) DO UPDATE SET sess = EXCLUDED.sess, expire_at = EXCLUDED.expire_at
        `
      : `
          INSERT OR REPLACE INTO user_sessions (sid, sess, expire_at)
          VALUES (?, ?, ?)
        `;

    execute(sql, [sid, payload, expireAt])
      .then(() => callback && callback(null))
      .catch((err) => callback && callback(err));
  }

  destroy(sid, callback) {
    execute('DELETE FROM user_sessions WHERE sid = ?', [sid])
      .then(() => callback && callback(null))
      .catch((err) => callback && callback(err));
  }

  touch(sid, sess, callback) {
    this.set(sid, sess, callback);
  }
}

/**
 * Provision Hubballi (HDMC) Admin from ADMIN_EMAIL / ADMIN_PASSWORD environment variables if not present yet.
 */
async function ensureAdminFromEnv() {
  const email = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const password = String(process.env.ADMIN_PASSWORD || '');
  const name = String(process.env.ADMIN_NAME || 'HDMC ParkCare Admin').trim();

  if (!email || password.length < 6) return;

  const existing = await queryOne('SELECT id FROM users WHERE email = ?', [email]);
  if (existing) return;

  const hash = await bcrypt.hash(password, 12);
  await execute(
    `
      INSERT INTO users (name, email, phone, password, role, assigned_city, assigned_area)
      VALUES (?, ?, '', ?, 'admin', 'Hubballi', 'HDMC')
    `,
    [name, email, hash]
  );
  console.log(`  Cloud Admin provisioned for Hubballi (HDMC): ${email}`);
}

const sessionSecret =
  process.env.SESSION_SECRET ||
  (process.env.DATABASE_URL
    ? crypto.createHash('sha256').update(`parkcare:${process.env.DATABASE_URL}`).digest('hex')
    : crypto.randomBytes(32).toString('hex'));

if (!process.env.SESSION_SECRET) {
  console.warn('Warning: SESSION_SECRET not set in .env; using derived/runtime secret.');
}

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use(
  session({
    name: 'parkcare.sid',
    store: new DatabaseSessionStore(),
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: 'auto',
      maxAge: 1000 * 60 * 60 * 24 // 24 hours
    }
  })
);

// Redirect root and legacy index.html directly to login or authenticated dashboard
async function handleEntryRedirect(req, res) {
  try {
    const user = await loadAuthenticatedUser(req);
    if (!user) {
      return res.redirect('/login.html');
    }
    return res.redirect(user.role === 'admin' ? '/admin-dashboard.html' : '/citizen-dashboard.html');
  } catch (_err) {
    return res.redirect('/login.html');
  }
}

app.get('/', handleEntryRedirect);
app.get('/index.html', handleEntryRedirect);

// Server-side protection for dashboard HTML pages
app.get('/citizen-dashboard.html', async (req, res, next) => {
  try {
    const user = await loadAuthenticatedUser(req);
    if (!user) {
      return res.redirect('/login.html');
    }
    if (user.role === 'admin') {
      return res.redirect('/admin-dashboard.html');
    }
    return next();
  } catch (_err) {
    return res.redirect('/login.html');
  }
});

app.get('/admin-dashboard.html', async (req, res, next) => {
  try {
    const user = await loadAuthenticatedUser(req);
    if (!user) {
      return res.redirect('/login.html?mode=admin');
    }
    if (user.role !== 'admin') {
      return res.redirect('/citizen-dashboard.html');
    }
    return next();
  } catch (_err) {
    return res.redirect('/login.html?mode=admin');
  }
});

// Serve static frontend files (HTML, CSS, JS)
app.use(express.static(path.join(__dirname, 'public')));

// Controlled city/area and category metadata endpoint
app.get('/api/locations', (_req, res) => {
  res.json({
    locations: LOCATIONS,
    categories: ALLOWED_CATEGORIES,
    supportCategories: ALLOWED_SUPPORT_CATEGORIES
  });
});

// Protected route for uploaded complaint photos
app.get('/uploads/:filename', async (req, res) => {
  try {
    const user = await loadAuthenticatedUser(req);
    if (!user) {
      return res.status(401).json({ error: 'Authentication required to view complaint photos.' });
    }

    const safeFilename = path.basename(req.params.filename);
    const complaint = await queryOne(
      'SELECT user_id, city, area FROM complaints WHERE image = ?',
      [safeFilename]
    );

    if (!complaint) {
      return res.status(404).json({ error: 'Image not found.' });
    }

    if (user.role === 'citizen' && complaint.user_id !== user.id) {
      return res.status(403).json({ error: 'Access denied to this photograph.' });
    }

    if (
      user.role === 'admin' &&
      !canAdminAccessLocation(user, complaint.city, complaint.area)
    ) {
      return res.status(403).json({ error: 'Access denied. Complaint belongs to another area.' });
    }

    if (isPostgres) {
      const imageRow = await queryOne(
        'SELECT mime_type, data FROM complaint_images WHERE filename = ?',
        [safeFilename]
      );
      if (!imageRow || !imageRow.data) {
        return res.status(404).json({ error: 'Image file missing in database.' });
      }
      res.set('Cache-Control', 'private, no-store');
      res.type(imageRow.mime_type || 'image/jpeg');
      return res.send(imageRow.data);
    }

    const filePath = path.join(__dirname, 'uploads', safeFilename);
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'Image file missing on disk.' });
    }

    return res.sendFile(filePath);
  } catch (err) {
    console.error('Serve upload error:', err);
    return res.status(500).json({ error: 'Unable to load complaint photograph.' });
  }
});

// Mount API routes (disable HTTP caching on dynamic database APIs)
app.use('/api', (_req, res, next) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  next();
});
app.use('/api/auth', authRoutes);
app.use('/api/complaints', complaintRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/support', supportRoutes);

// Health check endpoint
app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: 'ParkCare',
    storage: isPostgres ? 'postgresql' : 'sqlite'
  });
});

// Global error handler (including Multer upload validation errors)
app.use((err, _req, res, _next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(400).json({ error: 'Uploaded image exceeds the 5 MB size limit.' });
  }
  if (err) {
    return res.status(400).json({ error: err.message || 'Invalid request.' });
  }
  return res.status(500).json({ error: 'Internal server error.' });
});

function getLanUrls(port) {
  const nets = os.networkInterfaces();
  const urls = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        urls.push(`http://${net.address}:${port}`);
      }
    }
  }
  return urls;
}

let tunnelProcess = null;

function startPublicTunnel(port) {
  if (process.env.DISABLE_TUNNEL === 'true' || process.env.NODE_ENV === 'production') {
    return;
  }

  try {
    tunnelProcess = spawn('ssh', [
      '-o', 'StrictHostKeyChecking=no',
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=8',
      '-o', 'ServerAliveInterval=30',
      '-R', `80:localhost:${port}`,
      'nokey@localhost.run'
    ], { stdio: ['pipe', 'pipe', 'pipe'] });

    let announced = false;
    const handleOutput = (chunk) => {
      if (announced) return;
      const text = chunk.toString();
      const match = text.match(/https:\/\/[a-z0-9.-]+\.lhr\.life/i);
      if (match) {
        announced = true;
        const publicUrl = match[0];
        console.log('-----------------------------------------------------');
        console.log(`  Public Phone Link: ${publicUrl}`);
        console.log('  Open this link on ANY phone & tap "Install Now"!');
        console.log('-----------------------------------------------------');
      }
    };

    tunnelProcess.stdout.on('data', handleOutput);
    tunnelProcess.stderr.on('data', handleOutput);

    tunnelProcess.on('error', () => {
      console.log('  Note: Public tunnel unavailable; local & Wi-Fi URLs remain active.');
    });

    tunnelProcess.on('exit', () => {
      if (!announced) {
        console.log('  Note: Public tunnel closed; local & Wi-Fi URLs remain active.');
      }
      tunnelProcess = null;
    });
  } catch (_err) {
    // Non-fatal fallback
  }
}

function stopTunnel() {
  if (tunnelProcess && !tunnelProcess.killed) {
    tunnelProcess.kill();
    tunnelProcess = null;
  }
}

function gracefulShutdown() {
  stopTunnel();
  checkpointDatabase();
}

process.on('SIGINT', () => {
  gracefulShutdown();
  process.exit(0);
});
process.on('SIGTERM', () => {
  gracefulShutdown();
  process.exit(0);
});
process.on('exit', gracefulShutdown);

async function bootstrap() {
  await initDatabase();
  await ensureAdminFromEnv();

  const server = app.listen(PORT, '0.0.0.0', () => {
    const lanUrls = getLanUrls(PORT);
    console.log('=====================================================');
    console.log('  ParkCare server started successfully!');
    console.log(`  Database Mode:    ${isPostgres ? 'PostgreSQL (Persistent Cloud)' : 'SQLite (Local)'}`);
    console.log(`  PC URL:           http://localhost:${PORT}`);
    if (lanUrls.length > 0) {
      console.log(`  Phone Wi-Fi URL:  ${lanUrls[0]}`);
    }
    console.log('  Connecting public phone link automatically...');
    console.log('=====================================================');
    startPublicTunnel(PORT);
  });

  server.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
      console.error(`\nError: Port ${PORT} is already in use by another running server.`);
      console.error('Close the other terminal running Node, or run in PowerShell:');
      console.error('  Get-Process node -ErrorAction SilentlyContinue | Stop-Process -Force');
      console.error('Then run: npm.cmd start\n');
      process.exit(1);
    }
    throw err;
  });
}

bootstrap().catch((err) => {
  console.error('Failed to start ParkCare server:', err);
  process.exit(1);
});
