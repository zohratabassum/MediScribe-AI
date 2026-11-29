import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { loadConfig } from '../config/env.js';
import { openDatabase } from '../db/connection.js';

/**
 * Controlled CLI helper for bootstrapping a hospital administrator outside demo mode.
 * Usage: node scripts/createAdmin.js <email> <fullName> <password>
 */
const [, , email, fullName, password] = process.argv;

if (!email || !fullName || !password) {
  console.error('Usage: node scripts/createAdmin.js <email> <fullName> <password>');
  process.exit(1);
}

if (password.length < 8) {
  console.error('Error: password must be at least 8 characters.');
  process.exit(1);
}

const config = loadConfig();
if (config.demoMode) {
  console.error('Error: This script must not run in demo mode.');
  process.exit(1);
}

(async () => {
  const db = await openDatabase(config.dbPath);

  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email.toLowerCase());
  if (existing) {
    console.error('Error: user with that email already exists.');
    db.close();
    process.exit(1);
  }

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const hash = bcrypt.hashSync(password, 10);

  db.prepare(`
    INSERT INTO users (id, email, password_hash, full_name, role, is_active, created_at)
    VALUES (?, ?, ?, ?, 'hospital_admin', 1, ?)
  `).run(id, email.toLowerCase(), hash, fullName, now);

  db.prepare(`
    INSERT INTO audit_logs (id, actor_user_id, actor_role, action, entity_type, entity_id, metadata_json, created_at)
    VALUES (?, ?, 'hospital_admin', 'ADMIN_BOOTSTRAPPED_CLI', 'user', ?, '{}', ?)
  `).run(crypto.randomUUID(), id, id, now);

  console.log(`Created hospital_admin account (${id}) for ${email.toLowerCase()}`);
  db.close();
})();
