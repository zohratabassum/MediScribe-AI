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
              verification_status, verified_at, print_preferences_json, speech_preferences_json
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

router.put('/speech-preferences', requireAuth, (req, res) => {
  if (req.user.role !== 'doctor') {
    return res.status(403).json({ error: 'Only doctors can update speech preferences' });
  }

  const { provider, language, transcriptionMode, providerConsents } = req.body ?? {};
  const validProviders = ['auto', 'manual', 'browser', 'sarvam'];
  const validLanguages = ['unknown', 'en-IN', 'hi-IN', 'kn-IN'];
  const validModes = ['transcribe', 'codemix', 'verbatim'];
  if (
    !validProviders.includes(provider) ||
    !validLanguages.includes(language) ||
    !validModes.includes(transcriptionMode) ||
    !providerConsents ||
    typeof providerConsents.browser !== 'boolean' ||
    typeof providerConsents.sarvam !== 'boolean'
  ) {
    return res.status(400).json({ error: 'Speech preferences contain invalid values' });
  }

  const { db } = req.app.locals;
  const doctor = db.prepare('SELECT id FROM doctor_profiles WHERE user_id = ?').get(req.user.id);
  if (!doctor) return res.status(404).json({ error: 'Doctor profile not found' });

  const preferences = {
    provider,
    language,
    transcriptionMode,
    providerConsents: {
      browser: providerConsents.browser,
      sarvam: providerConsents.sarvam
    }
  };
  db.prepare('UPDATE doctor_profiles SET speech_preferences_json = ? WHERE id = ?')
    .run(JSON.stringify(preferences), doctor.id);

  return res.json({ preferences });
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

/**
 * POST /api/auth/register-patient
 * Self-registration for patients (or claiming an existing unclaimed walk-in profile via claim_code).
 * Role is always hardcoded to 'patient' on the server.
 */
router.post('/register-patient', (req, res) => {
  const {
    full_name,
    email,
    password,
    phone = '',
    date_of_birth = '',
    gender = '',
    blood_group = null,
    claim_code = ''
  } = req.body ?? {};

  if (
    typeof full_name !== 'string' || !full_name.trim() ||
    typeof email !== 'string' || !email.trim() ||
    typeof password !== 'string' || password.length < 8
  ) {
    return res.status(400).json({
      error: 'full_name, valid email, and password (at least 8 characters) are required'
    });
  }

  const normalizedEmail = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(normalizedEmail)) {
    return res.status(400).json({ error: 'Please enter a valid email address' });
  }

  const { db, config } = req.app.locals;
  const existingUser = db.prepare('SELECT id FROM users WHERE email = ?').get(normalizedEmail);
  if (existingUser) {
    return res.status(409).json({ error: 'An account with this email already exists' });
  }

  const trimmedClaimCode = typeof claim_code === 'string' ? claim_code.trim() : '';
  const now = new Date().toISOString();
  let claimProfile = null;
  if (trimmedClaimCode) {
    const claimHash = crypto.createHash('sha256').update(trimmedClaimCode).digest('hex');
    claimProfile = db.prepare(
      `SELECT id, patient_code, full_name, claim_code_expires_at
       FROM patient_profiles
       WHERE claim_code_hash = ? AND account_status = 'unclaimed'`
    ).get(claimHash);
    if (!claimProfile) {
      return res.status(400).json({ error: 'Invalid or already used claim code' });
    }
    if (claimProfile.claim_code_expires_at && claimProfile.claim_code_expires_at < now) {
      return res.status(400).json({ error: 'Claim code has expired' });
    }
  } else if (
    typeof phone !== 'string' || !phone.trim() ||
    typeof date_of_birth !== 'string' || !date_of_birth.trim() ||
    typeof gender !== 'string' || !gender.trim()
  ) {
    return res.status(400).json({
      error: 'phone, date_of_birth, and gender are required when registering a new patient profile'
    });
  }

  const userId = crypto.randomUUID();
  const patientProfileId = claimProfile ? claimProfile.id : crypto.randomUUID();
  const passwordHash = bcrypt.hashSync(password, 10);

  db.transaction(() => {
    db.prepare(
      `INSERT INTO users (id, email, password_hash, full_name, phone, role, is_active, created_at)
       VALUES (?, ?, ?, ?, ?, 'patient', 1, ?)`
    ).run(userId, normalizedEmail, passwordHash, full_name.trim(), String(phone || '').trim() || null, now);

    if (claimProfile) {
      db.prepare(
        `UPDATE patient_profiles
         SET user_id = ?, account_status = 'active', claim_code_hash = NULL, claim_code_expires_at = NULL, updated_at = ?
         WHERE id = ?`
      ).run(userId, now, claimProfile.id);
    } else {
      const patientCode = `PAT-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;
      db.prepare(
        `INSERT INTO patient_profiles (
          id, user_id, patient_code, full_name, phone, date_of_birth, gender, blood_group,
          allergies_json, chronic_conditions_json, created_by_user_id, account_status, is_demo, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', '[]', ?, 'active', ?, ?, ?)`
      ).run(
        patientProfileId,
        userId,
        patientCode,
        full_name.trim(),
        phone.trim(),
        date_of_birth.trim(),
        gender.trim(),
        typeof blood_group === 'string' && blood_group.trim() ? blood_group.trim() : null,
        userId,
        config.demoMode ? 1 : 0,
        now,
        now
      );
    }

    db.prepare(
      `INSERT INTO audit_logs (id, actor_user_id, actor_role, action, entity_type, entity_id, metadata_json, created_at)
       VALUES (?, ?, 'patient', 'PATIENT_REGISTERED', 'user', ?, ?, ?)`
    ).run(crypto.randomUUID(), userId, userId, JSON.stringify({ claimed: Boolean(claimProfile) }), now);
  })();

  const token = jwt.sign(
    { sub: userId, role: 'patient' },
    config.jwtSecret,
    { expiresIn: '8h', issuer: 'mediscribe-ai' }
  );
  res.cookie(COOKIE_NAME, token, cookieOptions(config));

  const profile = db.prepare(
    `SELECT id, patient_code, date_of_birth, gender, blood_group, allergies_json, chronic_conditions_json, account_status
     FROM patient_profiles WHERE id = ?`
  ).get(patientProfileId);

  return res.status(201).json({
    user: {
      id: userId,
      email: normalizedEmail,
      full_name: full_name.trim(),
      role: 'patient'
    },
    profile
  });
});

export default router;
