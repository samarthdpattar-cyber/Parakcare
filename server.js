require('dotenv').config();

const express = require('express');
const session = require('express-session');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');

const { initDatabase, db, checkpointDatabase, ALLOWED_CATEGORIES, ALLOWED_SUPPORT_CATEGORIES } = require('./database/db');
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

// Initialize SQLite tables (never seeds demo data)
initDatabase();

/**
 * Optional cloud-deployment helper (e.g., Render free tier without shell access):
 * If ADMIN_EMAIL and ADMIN_PASSWORD env vars are provided and no account exists
 * for that email yet, securely provision the Hubballi (HDMC) Admin on startup.
 */
function ensureAdminFromEnv() {
  const email = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const password = String(process.env.ADMIN_PASSWORD || '');
  const name = String(process.env.ADMIN_NAME || 'HDMC ParkCare Admin').trim();

  if (!email || password.length < 6) return;

  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (existing) return;

  const hash = bcrypt.hashSync(password, 12);
  db.prepare(`
    INSERT INTO users (name, email, phone, password, role, assigned_city, assigned_area)
    VALUES (?, ?, '', ?, 'admin', 'Hubballi', 'HDMC')
  `).run(name, email, hash);
  console.log(`  Cloud Admin provisioned for Hubballi (HDMC): ${email}`);
}

ensureAdminFromEnv();

const sessionSecret = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
if (!process.env.SESSION_SECRET) {
  console.warn('Warning: SESSION_SECRET not set in .env; using temporary runtime secret.');
}

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use(
  session({
    name: 'parkcare.sid',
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
function handleEntryRedirect(req, res) {
  const user = loadAuthenticatedUser(req);
  if (!user) {
    return res.redirect('/login.html');
  }
  return res.redirect(user.role === 'admin' ? '/admin-dashboard.html' : '/citizen-dashboard.html');
}

app.get('/', handleEntryRedirect);
app.get('/index.html', handleEntryRedirect);

// Server-side protection for dashboard HTML pages
app.get('/citizen-dashboard.html', (req, res, next) => {
  const user = loadAuthenticatedUser(req);
  if (!user) {
    return res.redirect('/login.html');
  }
  if (user.role === 'admin') {
    return res.redirect('/admin-dashboard.html');
  }
  return next();
});

app.get('/admin-dashboard.html', (req, res, next) => {
  const user = loadAuthenticatedUser(req);
  if (!user) {
    return res.redirect('/login.html?mode=admin');
  }
  if (user.role !== 'admin') {
    return res.redirect('/citizen-dashboard.html');
  }
  return next();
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

// Protected route for uploaded complaint photos:
// Citizens can only view photos of their own complaints.
// Admins can only view photos of complaints in their assigned_city & assigned_area.
app.get('/uploads/:filename', (req, res) => {
  const user = loadAuthenticatedUser(req);
  if (!user) {
    return res.status(401).json({ error: 'Authentication required to view complaint photos.' });
  }

  const safeFilename = path.basename(req.params.filename);
  const complaint = db
    .prepare('SELECT user_id, city, area FROM complaints WHERE image = ?')
    .get(safeFilename);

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

  const filePath = path.join(__dirname, 'uploads', safeFilename);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Image file missing on disk.' });
  }

  return res.sendFile(filePath);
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
  res.json({ status: 'ok', service: 'ParkCare' });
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

const server = app.listen(PORT, '0.0.0.0', () => {
  const lanUrls = getLanUrls(PORT);
  console.log('=====================================================');
  console.log('  ParkCare server started successfully!');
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
