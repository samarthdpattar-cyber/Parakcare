/**
 * Secure CLI tool for creating an Area Administrator account.
 * Admin accounts can ONLY be created via this setup script (never via public registration).
 *
 * Interactive usage:
 *   npm.cmd run admin:create
 *
 * Non-interactive usage (CLI flags or environment variables):
 *   node scripts/create-admin.js --name="Aditi Rao" --email="aditi@parkcare.gov" --password="StrongPassword1!" --city="Bengaluru" --area="Indiranagar"
 */

require('dotenv').config();
const readline = require('readline');
const bcrypt = require('bcryptjs');
const { initDatabase, queryOne, insertReturningId } = require('../database/db');
const { LOCATIONS, getCities, isValidCityArea } = require('../config/locations');

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function parseArgs(argv) {
  const args = {};
  for (const raw of argv.slice(2)) {
    if (raw.startsWith('--') && raw.includes('=')) {
      const idx = raw.indexOf('=');
      const key = raw.slice(2, idx).trim();
      const val = raw.slice(idx + 1).trim();
      args[key] = val;
    }
  }
  return args;
}

function ask(rl, question) {
  return new Promise((resolve) => rl.question(question, (ans) => resolve(ans.trim())));
}

async function run() {
  await initDatabase();

  const args = parseArgs(process.argv);
  let name = args.name || process.env.ADMIN_NAME || '';
  let email = (args.email || process.env.ADMIN_EMAIL || '').toLowerCase();
  let password = args.password || process.env.ADMIN_PASSWORD || '';
  let city = args.city || process.env.ADMIN_CITY || '';
  let area = args.area || process.env.ADMIN_AREA || '';

  let rl = null;
  const needsPrompt = !name || !email || !password || !city || !area;

  if (needsPrompt) {
    rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    console.log('\n=== ParkCare Secure Administrator Setup ===');
    console.log('Available Cities & Areas:');
    for (const c of getCities()) {
      console.log(`  - ${c}: ${LOCATIONS[c].join(', ')}`);
    }
    console.log('');

    if (!name) name = await ask(rl, 'Admin Full Name: ');
    if (!email) email = (await ask(rl, 'Official Email: ')).toLowerCase();
    if (!password) password = await ask(rl, 'Password (min 8 characters): ');
    if (!city) {
      const cityInput = await ask(rl, 'Assigned City [Hubballi]: ');
      city = cityInput || 'Hubballi';
    }
    if (!area) {
      const areaInput = await ask(rl, 'Assigned Area/Corporation [HDMC]: ');
      area = areaInput || 'HDMC';
    }
    rl.close();
  }

  if (name.length < 2 || name.length > 80) {
    console.error('Error: Admin name must be 2-80 characters.');
    process.exit(1);
  }
  if (!EMAIL_REGEX.test(email)) {
    console.error('Error: Please provide a valid official email address.');
    process.exit(1);
  }
  if (password.length < 8) {
    console.error('Error: Admin password must be at least 8 characters long.');
    process.exit(1);
  }
  if (!isValidCityArea(city, area)) {
    console.error(`Error: Invalid city/area pair "${city}" / "${area}".`);
    console.error('Valid options:', JSON.stringify(LOCATIONS, null, 2));
    process.exit(1);
  }

  const existing = await queryOne('SELECT id, role FROM users WHERE email = ?', [email]);
  if (existing) {
    console.error(`Error: An account with email "${email}" already exists (role: ${existing.role}).`);
    process.exit(1);
  }

  const hashedPassword = await bcrypt.hash(password, 12);
  const newId = await insertReturningId(
    `
      INSERT INTO users (name, email, phone, password, role, assigned_city, assigned_area)
      VALUES (?, ?, '', ?, 'admin', ?, ?)
    `,
    [name, email, hashedPassword, city, area]
  );

  console.log('\nAdministrator created successfully!');
  console.log(`  ID:            ${newId}`);
  console.log(`  Name:          ${name}`);
  console.log(`  Email:         ${email}`);
  console.log(`  Assigned City: ${city}`);
  console.log(`  Assigned Area: ${area}`);
}

run().catch((err) => {
  console.error('Failed to create admin:', err);
  process.exit(1);
});
