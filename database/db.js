const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');
const { Pool } = require('pg');
const {
  ALLOWED_CATEGORIES,
  ALLOWED_STATUSES,
  ALLOWED_PRIORITIES,
  ALLOWED_SUPPORT_CATEGORIES,
  ALLOWED_SUPPORT_STATUSES
} = require('../config/constants');

const DATABASE_URL = String(process.env.DATABASE_URL || '').trim();
const isPostgres = Boolean(DATABASE_URL);
const DB_PATH = path.resolve(__dirname, 'parkcare.db');

let db = null;
let pool = null;

if (isPostgres) {
  const isLocalPg = /localhost|127\.0\.0\.1/i.test(DATABASE_URL);
  pool = new Pool({
    connectionString: DATABASE_URL,
    ssl: isLocalPg ? false : { rejectUnauthorized: false },
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000
  });
} else {
  fs.mkdirSync(__dirname, { recursive: true });
  db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA journal_mode = WAL;');
}

/**
 * Converts SQLite-style `?` placeholders outside string literals to `$1, $2, ...` for PostgreSQL.
 */
function toPgSql(sql) {
  let idx = 0;
  let inSingleQuote = false;
  let out = '';

  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    if (ch === "'") {
      out += ch;
      if (inSingleQuote && sql[i + 1] === "'") {
        out += sql[i + 1];
        i += 1;
      } else {
        inSingleQuote = !inSingleQuote;
      }
      continue;
    }
    if (ch === '?' && !inSingleQuote) {
      idx += 1;
      out += `$${idx}`;
      continue;
    }
    out += ch;
  }
  return out;
}

function createSqliteTx() {
  return {
    async queryOne(sql, params = []) {
      return db.prepare(sql).get(...params) || null;
    },
    async queryAll(sql, params = []) {
      return db.prepare(sql).all(...params);
    },
    async execute(sql, params = []) {
      const info = db.prepare(sql).run(...params);
      return {
        changes: Number(info.changes || 0),
        lastInsertRowid: info.lastInsertRowid !== undefined ? Number(info.lastInsertRowid) : null
      };
    },
    async insertReturningId(sql, params = []) {
      const cleanSql = sql.trim().replace(/;+$/, '');
      const info = db.prepare(cleanSql).run(...params);
      return Number(info.lastInsertRowid);
    }
  };
}

function createPgTx(client) {
  return {
    async queryOne(sql, params = []) {
      const res = await client.query(toPgSql(sql), params);
      return res.rows[0] || null;
    },
    async queryAll(sql, params = []) {
      const res = await client.query(toPgSql(sql), params);
      return res.rows;
    },
    async execute(sql, params = []) {
      const res = await client.query(toPgSql(sql), params);
      return {
        changes: Number(res.rowCount || 0),
        lastInsertRowid: res.rows[0]?.id !== undefined ? Number(res.rows[0].id) : null
      };
    },
    async insertReturningId(sql, params = []) {
      const cleanSql = sql.trim().replace(/;+$/, '');
      const pgSql = /\bRETURNING\b/i.test(cleanSql) ? cleanSql : `${cleanSql} RETURNING id`;
      const res = await client.query(toPgSql(pgSql), params);
      return Number(res.rows[0]?.id);
    }
  };
}

const rootTx = isPostgres
  ? {
      async queryOne(sql, params = []) {
        const res = await pool.query(toPgSql(sql), params);
        return res.rows[0] || null;
      },
      async queryAll(sql, params = []) {
        const res = await pool.query(toPgSql(sql), params);
        return res.rows;
      },
      async execute(sql, params = []) {
        const res = await pool.query(toPgSql(sql), params);
        return {
          changes: Number(res.rowCount || 0),
          lastInsertRowid: res.rows[0]?.id !== undefined ? Number(res.rows[0].id) : null
        };
      },
      async insertReturningId(sql, params = []) {
        const cleanSql = sql.trim().replace(/;+$/, '');
        const pgSql = /\bRETURNING\b/i.test(cleanSql) ? cleanSql : `${cleanSql} RETURNING id`;
        const res = await pool.query(toPgSql(pgSql), params);
        return Number(res.rows[0]?.id);
      }
    }
  : createSqliteTx();

function ensureSqliteColumn(tableName, columnName, columnDef) {
  const cols = db.prepare(`PRAGMA table_info(${tableName})`).all();
  const exists = cols.some((c) => c.name === columnName);
  if (!exists) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDef};`);
  }
}

/**
 * Creates tables and indexes if missing, safely preserving existing records.
 */
async function initDatabase() {
  if (isPostgres) {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        phone TEXT NOT NULL DEFAULT '',
        password TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'citizen' CHECK(role IN ('citizen', 'admin')),
        assigned_city TEXT DEFAULT NULL,
        assigned_area TEXT DEFAULT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CHECK (
          (role = 'citizen' AND assigned_city IS NULL AND assigned_area IS NULL)
          OR
          (role = 'admin' AND assigned_city IS NOT NULL AND assigned_area IS NOT NULL)
        )
      );

      CREATE TABLE IF NOT EXISTS complaints (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        category TEXT NOT NULL,
        city TEXT NOT NULL,
        area TEXT NOT NULL,
        park_name TEXT NOT NULL,
        location TEXT NOT NULL DEFAULT '',
        latitude DOUBLE PRECISION DEFAULT NULL,
        longitude DOUBLE PRECISION DEFAULT NULL,
        image TEXT DEFAULT NULL,
        status TEXT NOT NULL DEFAULT 'Submitted'
          CHECK(status IN ('Submitted', 'Under Review', 'In Progress', 'Resolved', 'Rejected')),
        priority TEXT NOT NULL DEFAULT 'Medium'
          CHECK(priority IN ('Low', 'Medium', 'High', 'Urgent')),
        admin_response TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS complaint_updates (
        id SERIAL PRIMARY KEY,
        complaint_id INTEGER NOT NULL REFERENCES complaints(id) ON DELETE CASCADE,
        admin_id INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
        status TEXT NOT NULL,
        message TEXT NOT NULL DEFAULT '',
        is_read INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS support_tickets (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        subject TEXT NOT NULL,
        category TEXT NOT NULL,
        message TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'Open' CHECK(status IN ('Open', 'In Review', 'Resolved')),
        admin_reply TEXT NOT NULL DEFAULT '',
        replied_by INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS notifications (
        id SERIAL PRIMARY KEY,
        admin_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        complaint_id INTEGER NOT NULL REFERENCES complaints(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        message TEXT NOT NULL DEFAULT '',
        city TEXT NOT NULL,
        area TEXT NOT NULL,
        is_read INTEGER NOT NULL DEFAULT 0 CHECK(is_read IN (0, 1)),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS complaint_images (
        filename TEXT PRIMARY KEY,
        mime_type TEXT NOT NULL,
        data BYTEA NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS user_sessions (
        sid TEXT PRIMARY KEY,
        sess TEXT NOT NULL,
        expire_at BIGINT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_complaints_city_area ON complaints(city, area);
      CREATE INDEX IF NOT EXISTS idx_complaints_user_id ON complaints(user_id);
      CREATE INDEX IF NOT EXISTS idx_updates_complaint_id ON complaint_updates(complaint_id);
      CREATE INDEX IF NOT EXISTS idx_support_user_id ON support_tickets(user_id);
      CREATE INDEX IF NOT EXISTS idx_notifications_admin_read ON notifications(admin_id, is_read, created_at);
      CREATE INDEX IF NOT EXISTS idx_notifications_complaint_id ON notifications(complaint_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_expire_at ON user_sessions(expire_at);
    `);
    return;
  }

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

    CREATE TABLE IF NOT EXISTS user_sessions (
      sid TEXT PRIMARY KEY,
      sess TEXT NOT NULL,
      expire_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_complaints_city_area ON complaints(city, area);
    CREATE INDEX IF NOT EXISTS idx_complaints_user_id ON complaints(user_id);
    CREATE INDEX IF NOT EXISTS idx_updates_complaint_id ON complaint_updates(complaint_id);
    CREATE INDEX IF NOT EXISTS idx_support_user_id ON support_tickets(user_id);
    CREATE INDEX IF NOT EXISTS idx_notifications_admin_read ON notifications(admin_id, is_read, created_at);
    CREATE INDEX IF NOT EXISTS idx_notifications_complaint_id ON notifications(complaint_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_expire_at ON user_sessions(expire_at);
  `);

  ensureSqliteColumn('complaints', 'location', "TEXT NOT NULL DEFAULT ''");
  ensureSqliteColumn('complaints', 'latitude', 'REAL DEFAULT NULL');
  ensureSqliteColumn('complaints', 'longitude', 'REAL DEFAULT NULL');
}

let sqliteTxQueue = Promise.resolve();

/**
 * Executes an async callback inside a SQLite or PostgreSQL transaction.
 */
async function runInTransaction(work) {
  if (isPostgres) {
    const client = await pool.connect();
    const tx = createPgTx(client);
    try {
      await client.query('BEGIN');
      const result = await work(tx);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch (_rollbackErr) {
        // Ignore rollback failure
      }
      throw err;
    } finally {
      client.release();
    }
  }

  const run = async () => {
    db.exec('BEGIN IMMEDIATE;');
    try {
      const result = await work(rootTx);
      db.exec('COMMIT;');
      return result;
    } catch (err) {
      try {
        db.exec('ROLLBACK;');
      } catch (_rollbackErr) {
        // Ignore rollback failure
      }
      throw err;
    }
  };

  const next = sqliteTxQueue.then(run, run);
  sqliteTxQueue = next.catch(() => {});
  return next;
}

/**
 * Flushes SQLite WAL frames cleanly or closes Postgres pool on shutdown.
 */
function checkpointDatabase() {
  if (isPostgres || !db) return;
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } catch (err) {
    console.error('SQLite checkpoint warning:', err.message);
  }
}

module.exports = {
  db,
  pool,
  isPostgres,
  DB_PATH,
  initDatabase,
  queryOne: rootTx.queryOne,
  queryAll: rootTx.queryAll,
  execute: rootTx.execute,
  insertReturningId: rootTx.insertReturningId,
  runInTransaction,
  checkpointDatabase,
  ALLOWED_CATEGORIES,
  ALLOWED_STATUSES,
  ALLOWED_PRIORITIES,
  ALLOWED_SUPPORT_CATEGORIES,
  ALLOWED_SUPPORT_STATUSES
};
