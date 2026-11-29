import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import { requireAuth, COOKIE_NAME } from '../middleware/auth.js';

const router = Router();

/** Shared cookie options — used for both login and logout */
function cookieOptions(config) {
  return {
    httpOnly: true,              // JavaScript in the browser cannot read this cookie
    sameSite: 'lax',            // Prevents cross-site request forgery in most cases
    secure: config.cookieSecure, // Must be true in production over HTTPS
    path: '/',
    maxAge: 8 * 60 * 60 * 1000  // 8-hour session
  };
}

/**
 * POST /api/auth/login
 *
 * Body: { email: string, password: string }
 *
 * - Looks up user by email (normalized to lowercase).
 * - Uses constant-time bcrypt comparison whether user exists or not,
 *   to prevent email-enumeration via response-time differences.
 * - Role is authoritative from the database; the request cannot supply it.
 * - Signs a JWT containing only { sub: userId, role } and sets it as
 *   an HttpOnly cookie.
 * - Writes an audit log entry on successful login.
 * - Returns safe user summary; never exposes password_hash or the token value.
 */
router.post('/login', (req, res) => {
  const { email, password } = req.body ?? {};

  if (!email || typeof email !== 'string' || !password || typeof password !== 'string') {
    return res.status(400).json({ error: 'email and password are required' });
  }

  const { db, config } = req.app.locals;

  const user = db.prepare(
    'SELECT id, email, password_hash, full_name, phone, role, is_active FROM users WHERE email = ?'
  ).get(email.trim().toLowerCase());

  // Run bcrypt even when user is null so response time is consistent
  // and attackers cannot enumerate registered emails by timing.
  const DUMMY_HASH = '$2a$10$DummyHashForTimingNormalizationXXXXXXXXXXXXXXXXXXXXXXX';
  const hashToCheck = user ? user.password_hash : DUMMY_HASH;
  const passwordOk = bcrypt.compareSync(password, hashToCheck);

  if (!user || !passwordOk) {
    return res.status(401).json({ error: 'Invalid email or password' });
  }

  if (user.is_active !== 1) {
    return res.status(403).json({ error: 'Account is deactivated. Contact your administrator.' });
  }

  const token = jwt.sign(
    { sub: user.id, role: user.role },
    config.jwtSecret,
    { expiresIn: '8h', issuer: 'mediscribe-ai' }
  );

  // Audit log — no PHI in metadata_json
  try {
    db.prepare(
      `INSERT INTO audit_logs
         (id, actor_user_id, actor_role, action, entity_type, entity_id, metadata_json, created_at)
       VALUES (?, ?, ?, 'USER_LOGIN', 'user', ?, '{}', ?)`
    ).run(crypto.randomUUID(), user.id, user.role, user.id, new Date().toISOString());
  } catch (_) {
    // Never fail a login because the audit write had an issue
  }

  res.cookie(COOKIE_NAME, token, cookieOptions(config));

  return res.json({
    user: {
      id: user.id,
      email: user.email,
      full_name: user.full_name,
      role: user.role
    }
  });
});

/**
 * GET /api/auth/me
 *
 * Returns the authenticated user's base fields plus their role-specific profile:
 * - doctor:        verification_status, hospital affiliations
 * - patient:       patient_code, allergies, chronic_conditions, account_status
 * - hospital_admin: managed hospital summary
 *
 * Never returns password_hash.
 */
router.get('/me', requireAuth, (req, res) => {
  const { db } = req.app.locals;
  const { id, role } = req.user;

  const baseUser = db.prepare(
    'SELECT id, email, full_name, phone, role, created_at FROM users WHERE id = ?'
  ).get(id);

  if (!baseUser) {
    return res.status(404).json({ error: 'User record not found' });
  }

  let profile = null;

  if (role === 'doctor') {
    const dp = db.prepare(
      `SELECT id, medical_reg_number, specialization, qualification,
              verification_status, verified_at, print_preferences_json
       FROM doctor_profiles WHERE user_id = ?`
    ).get(id);

    const affiliations = dp
      ? db.prepare(
          `SELECT dh.id, dh.hospital_id, dh.department, dh.affiliation_status, dh.joined_at,
                  h.name AS hospital_name, h.city, h.state
           FROM doctor_hospitals dh
           JOIN hospitals h ON h.id = dh.hospital_id
           WHERE dh.doctor_id = ?
           ORDER BY dh.affiliation_status DESC, dh.joined_at`
        ).all(dp.id)
      : [];

    profile = dp ? { ...dp, affiliations } : null;

  } else if (role === 'patient') {
    profile = db.prepare(
      `SELECT id, patient_code, date_of_birth, gender, blood_group,
              allergies_json, chronic_conditions_json, account_status
       FROM patient_profiles WHERE user_id = ?`
    ).get(id);

  } else if (role === 'hospital_admin') {
    profile = db.prepare(
      `SELECT id, name, registration_number, city, state
       FROM hospitals WHERE admin_user_id = ?`
    ).get(id);
  }

  return res.json({ user: baseUser, profile });
});

/**
 * POST /api/auth/logout
 *
 * Clears the session cookie.
 * Always returns 200 — clearing a non-existent cookie is harmless.
 * Writes a best-effort audit log entry (failure does not block logout).
 */
router.post('/logout', (req, res) => {
  const { db } = req.app.locals;

  try {
    db.prepare(
      `INSERT INTO audit_logs
         (id, actor_user_id, actor_role, action, entity_type, entity_id, metadata_json, created_at)
       VALUES (?, NULL, 'system', 'USER_LOGOUT', 'session', 'cookie', '{}', ?)`
    ).run(crypto.randomUUID(), new Date().toISOString());
  } catch (_) {
    // Audit failure must never prevent logout
  }

  res.clearCookie(COOKIE_NAME, { path: '/' });
  return res.json({ message: 'Logged out successfully' });
});

export default router;
