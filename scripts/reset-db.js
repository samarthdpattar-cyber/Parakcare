/**
 * Safe one-time database reset utility.
 * Removes all rows from complaint_updates, complaints, and users,
 * resets AUTOINCREMENT counters, and cleans uploaded images while
 * keeping the SQLite schema intact.
 *
 * Usage:
 *   npm.cmd run db:reset
 */

const fs = require('fs');
const path = require('path');
const { db, DB_PATH, initDatabase } = require('../database/db');

function resetDatabase() {
  // Close WAL checkpoint before rebuilding tables cleanly if old schema exists
  db.exec('PRAGMA foreign_keys = OFF;');
  db.exec(`
    DROP TABLE IF EXISTS complaint_updates;
    DROP TABLE IF EXISTS complaints;
    DROP TABLE IF EXISTS users;
  `);
  db.exec('PRAGMA foreign_keys = ON;');

  // Re-create clean schema with zero records
  initDatabase();

  // Remove any leftover uploaded images except .gitkeep
  const uploadsDir = path.join(__dirname, '..', 'uploads');
  if (fs.existsSync(uploadsDir)) {
    for (const file of fs.readdirSync(uploadsDir)) {
      if (file !== '.gitkeep') {
        fs.unlinkSync(path.join(uploadsDir, file));
      }
    }
  }

  const userCount = db.prepare('SELECT COUNT(*) AS count FROM users').get().count;
  const complaintCount = db.prepare('SELECT COUNT(*) AS count FROM complaints').get().count;
  const updateCount = db.prepare('SELECT COUNT(*) AS count FROM complaint_updates').get().count;

  console.log('=====================================================');
  console.log('  ParkCare database reset complete (clean schema).');
  console.log(`  Database file: ${DB_PATH}`);
  console.log(`  users: ${userCount}, complaints: ${complaintCount}, complaint_updates: ${updateCount}`);
  console.log('=====================================================');
}

resetDatabase();
