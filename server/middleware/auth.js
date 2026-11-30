import jwt from 'jsonwebtoken';

const COOKIE_NAME = 'mediscribe_token';

/**
 * requireAuth — Express middleware that enforces a valid login session.
 *
 * Reads the signed JWT from the HttpOnly cookie set at login.
 * Looks up the user record in the database on every request so that
 * a deactivated account is rejected immediately without waiting for
 * token expiry.
 *
 * Sets req.user = { id, email, full_name, role } on success.
 * Never exposes password_hash or the JWT secret.
 */
export function requireAuth(req, res, next) {
  const token = req.cookies?.[COOKIE_NAME];
  if (!token) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  const { config, db } = req.app.locals;

  let payload;
  try {
    payload = jwt.verify(token, config.jwtSecret);
  } catch {
    // Token is expired, tampered, or signed with a different secret
    res.clearCookie(COOKIE_NAME);
    return res.status(401).json({ error: 'Session expired or invalid' });
  }

  // Look up the actual user record — role comes from the database, not the token
  const user = db.prepare(
    'SELECT id, email, full_name, role, is_active FROM users WHERE id = ?'
  ).get(payload.sub);

  if (!user) {
    res.clearCookie(COOKIE_NAME);
    return res.status(401).json({ error: 'User account not found' });
  }

  if (user.is_active !== 1) {
    res.clearCookie(COOKIE_NAME);
    return res.status(403).json({ error: 'Account is deactivated' });
  }

  if (!['doctor', 'patient', 'hospital_admin'].includes(user.role)) {
    res.clearCookie(COOKIE_NAME);
    return res.status(403).json({ error: 'Account role is not authorized' });
  }

  // Confirm the role stored in the token still matches the DB
  // (guards against role changes between token issuance and this request)
  if (user.role !== payload.role) {
    res.clearCookie(COOKIE_NAME);
    return res.status(401).json({ error: 'Session role mismatch — please log in again' });
  }

  req.user = { id: user.id, email: user.email, full_name: user.full_name, role: user.role };
  return next();
}

/**
 * requireRole — Express middleware factory that restricts access to specific roles.
 * Always used after requireAuth (which populates req.user).
 *
 * @param {...string} roles  One or more allowed role strings
 */
export function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({
        error: `Access denied: requires one of [${roles.join(', ')}]`
      });
    }
    return next();
  };
}

/**
 * requireVerifiedDoctor — Middleware ensuring the authenticated user is a
 * doctor whose professional credentials have received manual demonstration
 * verification by a hospital administrator.
 *
 * Populates req.doctorProfile on success.
 */
export function requireVerifiedDoctor(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  if (req.user.role !== 'doctor') {
    return res.status(403).json({ error: 'Access restricted to doctors' });
  }

  const { db } = req.app.locals;
  const docProfile = db.prepare(
    `SELECT id, user_id, medical_reg_number, specialization, qualification, verification_status
     FROM doctor_profiles WHERE user_id = ?`
  ).get(req.user.id);

  if (!docProfile) {
    return res.status(403).json({ error: 'Doctor profile not found' });
  }

  if (docProfile.verification_status !== 'verified') {
    return res.status(403).json({
      error: 'Doctor verification pending: Requires manual demonstration verification by a hospital administrator before clinical actions.'
    });
  }

  req.doctorProfile = docProfile;
  return next();
}

/**
 * Validates whether a doctor holds an active affiliation with a specific hospital.
 */
export function checkDoctorHospitalAffiliation(db, doctorProfileId, hospitalId) {
  if (!hospitalId) return null;
  return db.prepare(
    `SELECT id, department, affiliation_status FROM doctor_hospitals
     WHERE doctor_id = ? AND hospital_id = ? AND affiliation_status = 'active'`
  ).get(doctorProfileId, hospitalId) || null;
}

export function findActivePatientConsent(db, patientId, hospitalId, doctorProfileId, now = new Date().toISOString()) {
  return db.prepare(`
    SELECT id, scope, expires_at, status
    FROM patient_consents
    WHERE patient_id = ?
      AND granted_to_hospital_id = ?
      AND status = 'active'
      AND (granted_to_doctor_id = ? OR granted_to_doctor_id IS NULL)
      AND (expires_at IS NULL OR julianday(expires_at) > julianday(?))
      AND scope IN ('full_history', 'prescriptions_only')
    ORDER BY granted_at DESC
    LIMIT 1
  `).get(patientId, hospitalId, doctorProfileId, now) || null;
}

export { COOKIE_NAME };
