const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');

const DB_PATH = path.resolve(__dirname, 'parkcare.db');

// Ensure database directory exists
fs.mkdirSync(__dirname, { recursive: true });

// Connect to SQLite database file using Node's built-in SQLite engine
const db = new DatabaseSync(DB_PATH);

// Enable foreign key constraints, busy timeout, and write-ahead logging
db.exec('PRAGMA foreign_keys = ON;');
db.exec('PRAGMA busy_timeout = 5000;');
db.exec('PRAGMA journal_mode = WAL;');

const ALLOWED_CATEGORIES = [
  'Garbage and Waste',
  'Broken Benches',
  'Damaged Playground Equipment',
  'Streetlight Problems',
  'Water Supply Problems',
  'Damaged Walking Paths',
  'Garden Maintenance',
  'Other'
];

const ALLOWED_STATUSES = [
  'Submitted',
  'Under Review',
  'In Progress',
  'Resolved',
  'Rejected'
];

const ALLOWED_PRIORITIES = ['Low', 'Medium', 'High', 'Urgent'];

const ALLOWED_SUPPORT_CATEGORIES = [
  'Complaint Follow-up',
  'Location / Park Request',
  'Account Help',
  'Technical Issue',
  'Feedback'
];

const ALLOWED_SUPPORT_STATUSES = ['Open', 'In Review', 'Resolved'];

/**
 * Safely adds new columns to existing SQLite tables without deleting user data.
 */
function ensureColumn(tableName, columnName, columnDef) {
  const cols = db.prepare(`PRAGMA table_info(${tableName})`).all();
  const exists = cols.some((c) => c.name === columnName);
  if (!exists) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDef};`);
  }
}

/**
 * Creates the SQLite tables and indexes if they do not exist,
 * and safely migrates existing schemas without removing data.
 */
function initDatabase() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      phone TEXT NOT NULL DEFAULT '',
      password TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'citizen' CHECK(role IN ('citizen', 'admin')),
      assigned_city TEXT DEFAULT NULL,
      assigned_area TEXT DEFAULT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      CHECK (
        (role = 'citizen' AND assigned_city IS NULL AND assigned_area IS NULL)
        OR
        (role = 'admin' AND assigned_city IS NOT NULL AND assigned_area IS NOT NULL)
      )
    );

    CREATE TABLE IF NOT EXISTS complaints (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      category TEXT NOT NULL,
      city TEXT NOT NULL,
      area TEXT NOT NULL,
      park_name TEXT NOT NULL,
      location TEXT NOT NULL DEFAULT '',
      latitude REAL DEFAULT NULL,
      longitude REAL DEFAULT NULL,
      image TEXT DEFAULT NULL,
      status TEXT NOT NULL DEFAULT 'Submitted'
        CHECK(status IN ('Submitted', 'Under Review', 'In Progress', 'Resolved', 'Rejected')),
      priority TEXT NOT NULL DEFAULT 'Medium'
        CHECK(priority IN ('Low', 'Medium', 'High', 'Urgent')),
      admin_response TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS complaint_updates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      complaint_id INTEGER NOT NULL,
      admin_id INTEGER DEFAULT NULL,
      status TEXT NOT NULL,
      message TEXT NOT NULL DEFAULT '',
      is_read INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (complaint_id) REFERENCES complaints(id) ON DELETE CASCADE,
      FOREIGN KEY (admin_id) REFERENCES users(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS support_tickets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      subject TEXT NOT NULL,
      category TEXT NOT NULL,
      message TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Open' CHECK(status IN ('Open', 'In Review', 'Resolved')),
      admin_reply TEXT NOT NULL DEFAULT '',
      replied_by INTEGER DEFAULT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (replied_by) REFERENCES users(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      admin_id INTEGER NOT NULL,
      complaint_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      message TEXT NOT NULL DEFAULT '',
      city TEXT NOT NULL,
      area TEXT NOT NULL,
      is_read INTEGER NOT NULL DEFAULT 0 CHECK(is_read IN (0, 1)),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (admin_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (complaint_id) REFERENCES complaints(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_complaints_city_area ON complaints(city, area);
    CREATE INDEX IF NOT EXISTS idx_complaints_user_id ON complaints(user_id);
    CREATE INDEX IF NOT EXISTS idx_updates_complaint_id ON complaint_updates(complaint_id);
    CREATE INDEX IF NOT EXISTS idx_support_user_id ON support_tickets(user_id);
    CREATE INDEX IF NOT EXISTS idx_notifications_admin_read ON notifications(admin_id, is_read, created_at);
    CREATE INDEX IF NOT EXISTS idx_notifications_complaint_id ON notifications(complaint_id);
  `);

  // Safe migrations for databases created prior to location/GPS fields
  ensureColumn('complaints', 'location', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('complaints', 'latitude', 'REAL DEFAULT NULL');
  ensureColumn('complaints', 'longitude', 'REAL DEFAULT NULL');
}

/**
 * Executes a synchronous callback inside an explicit SQLite transaction.
 */
function runInTransaction(work) {
  db.exec('BEGIN IMMEDIATE;');
  try {
    const result = work();
    db.exec('COMMIT;');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch (_rollbackErr) {
      // Ignore rollback errors if transaction already closed
    }
    throw err;
  }
}

/**
 * Flushes SQLite WAL frames into the main database file safely.
 */
function checkpointDatabase() {
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } catch (err) {
    console.error('SQLite checkpoint warning:', err.message);
  }
}

module.exports = {
  db,
  DB_PATH,
  initDatabase,
  runInTransaction,
  checkpointDatabase,
  ALLOWED_CATEGORIES,
  ALLOWED_STATUSES,
  ALLOWED_PRIORITIES,
  ALLOWED_SUPPORT_CATEGORIES,
  ALLOWED_SUPPORT_STATUSES
};
