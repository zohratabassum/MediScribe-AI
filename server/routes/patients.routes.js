import { Router } from 'express';
import crypto from 'node:crypto';
import { requireAuth, requireRole } from '../middleware/auth.js';

const router = Router();

/**
 * Helper to log audit events with parameter sanitization (no PHI, passwords, or secrets).
 */
function logAudit(db, actorUserId, actorRole, action, entityType, entityId, hospitalId, metadata = {}) {
  try {
    db.prepare(`
      INSERT INTO audit_logs (id, actor_user_id, actor_role, action, entity_type, entity_id, hospital_id, metadata_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      crypto.randomUUID(),
      actorUserId,
      actorRole,
      action,
      entityType,
      entityId,
      hospitalId || null,
      JSON.stringify(metadata),
      new Date().toISOString()
    );
  } catch (err) {
    console.error('Audit log failure:', err.message);
  }
}

/**
 * Helper to retrieve patient profile for the authenticated patient user.
 */
function getPatientProfile(db, userId) {
  return db.prepare('SELECT * FROM patient_profiles WHERE user_id = ?').get(userId);
}

// All patient portal endpoints strictly require role 'patient'
router.use(requireAuth, requireRole('patient'));

/**
 * GET /api/patients/prescriptions
 * Returns approved prescription history for the authenticated patient only.
 * Unapproved drafts are strictly excluded.
 */
router.get('/prescriptions', (req, res) => {
  const { db } = req.app.locals;
  const patient = getPatientProfile(db, req.user.id);

  if (!patient) {
    return res.status(404).json({ error: 'Patient profile not found' });
  }

  // Chronological approved prescriptions only
  const prescriptions = db.prepare(`
    SELECT rx.id, rx.prescription_number, rx.consultation_id, rx.hospital_id, rx.doctor_id,
           rx.status, rx.speech_language, rx.general_advice, rx.follow_up_date,
           rx.approved_at, rx.created_at,
           h.name AS hospital_name, h.city AS hospital_city, h.address AS hospital_address,
           h.registration_number AS hospital_reg_number, h.default_print_header,
           u.full_name AS doctor_name, dp.medical_reg_number, dp.specialization, dp.qualification
    FROM prescriptions rx
    JOIN hospitals h ON h.id = rx.hospital_id
    JOIN doctor_profiles dp ON dp.id = rx.doctor_id
    JOIN users u ON u.id = dp.user_id
    WHERE rx.patient_id = ? AND rx.status = 'approved'
    ORDER BY rx.approved_at DESC, rx.created_at DESC
  `).all(patient.id);

  // Attach items to each approved prescription
  const itemStmt = db.prepare(`
    SELECT id, prescription_id, medicine_id, medicine_name, strength, dosage, frequency, duration, instructions, sort_order
    FROM prescription_items
    WHERE prescription_id = ?
    ORDER BY sort_order ASC
  `);

  const results = prescriptions.map((rx) => ({
    ...rx,
    items: itemStmt.all(rx.id)
  }));

  logAudit(db, req.user.id, 'patient', 'PATIENT_VIEWED_PRESCRIPTIONS', 'prescription', patient.id, null, {
    count: results.length
  });

  return res.json({ prescriptions: results });
});

/**
 * GET /api/patients/consents
 * Lists all consents (active, expired, revoked) granted by the authenticated patient.
 */
router.get('/consents', (req, res) => {
  const { db } = req.app.locals;
  const patient = getPatientProfile(db, req.user.id);

  if (!patient) {
    return res.status(404).json({ error: 'Patient profile not found' });
  }

  const consents = db.prepare(`
    SELECT c.id, c.patient_id, c.granted_to_hospital_id, c.granted_to_doctor_id,
           c.scope, c.status, c.granted_at, c.expires_at, c.revoked_at,
           h.name AS hospital_name, h.city AS hospital_city,
           u.full_name AS doctor_name, dp.specialization AS doctor_specialization
    FROM patient_consents c
    JOIN hospitals h ON h.id = c.granted_to_hospital_id
    LEFT JOIN doctor_profiles dp ON dp.id = c.granted_to_doctor_id
    LEFT JOIN users u ON u.id = dp.user_id
    WHERE c.patient_id = ?
    ORDER BY c.granted_at DESC
  `).all(patient.id);

  // Compute effective status if expired
  const now = new Date().toISOString();
  const enhancedConsents = consents.map((c) => {
    let effectiveStatus = c.status;
    if (c.status === 'active' && c.expires_at && c.expires_at < now) {
      effectiveStatus = 'expired';
    }
    return {
      ...c,
      effectiveStatus
    };
  });

  return res.json({ consents: enhancedConsents });
});

/**
 * POST /api/patients/consents
 * Grants cross-hospital consent to a hospital or specific doctor.
 */
router.post('/consents', (req, res) => {
  const { db } = req.app.locals;
  const patient = getPatientProfile(db, req.user.id);

  if (!patient) {
    return res.status(404).json({ error: 'Patient profile not found' });
  }

  const { granted_to_hospital_id, granted_to_doctor_id = null, scope = 'full_history', expires_at = null } = req.body ?? {};

  if (typeof granted_to_hospital_id !== 'string' || !granted_to_hospital_id) {
    return res.status(400).json({ error: 'granted_to_hospital_id is required' });
  }

  // Validate hospital exists
  const hospital = db.prepare('SELECT id, name FROM hospitals WHERE id = ?').get(granted_to_hospital_id);
  if (!hospital) {
    return res.status(404).json({ error: 'Target hospital not found' });
  }

  // Validate doctor if specified
  if (granted_to_doctor_id) {
    const doctor = db.prepare(
      `SELECT dp.id
       FROM doctor_profiles dp
       JOIN doctor_hospitals dh ON dh.doctor_id = dp.id
       WHERE dp.id = ? AND dh.hospital_id = ? AND dh.affiliation_status = 'active'`
    ).get(granted_to_doctor_id, granted_to_hospital_id);
    if (!doctor) {
      return res.status(400).json({ error: 'Target doctor is not actively affiliated with this hospital' });
    }
  }

  if (!['full_history', 'prescriptions_only'].includes(scope)) {
    return res.status(400).json({ error: 'scope must be full_history or prescriptions_only' });
  }
  if (expires_at !== null && expires_at !== '') {
    if (typeof expires_at !== 'string') {
      return res.status(400).json({ error: 'expires_at must be a date string' });
    }
    const expiryTime = Date.parse(expires_at);
    if (!Number.isFinite(expiryTime) || expiryTime <= Date.now()) {
      return res.status(400).json({ error: 'expires_at must be a valid future date' });
    }
  }

  const now = new Date().toISOString();
  const consentId = crypto.randomUUID();

  // If there is an existing active consent for this exact hospital + doctor pair, revoke it first
  db.prepare(`
    UPDATE patient_consents
    SET status = 'revoked', revoked_at = ?
    WHERE patient_id = ? AND granted_to_hospital_id = ?
      AND (granted_to_doctor_id = ? OR (granted_to_doctor_id IS NULL AND ? IS NULL))
      AND status = 'active'
  `).run(now, patient.id, granted_to_hospital_id, granted_to_doctor_id, granted_to_doctor_id);

  db.prepare(`
    INSERT INTO patient_consents (id, patient_id, granted_to_hospital_id, granted_to_doctor_id, scope, status, granted_at, expires_at)
    VALUES (?, ?, ?, ?, ?, 'active', ?, ?)
  `).run(consentId, patient.id, granted_to_hospital_id, granted_to_doctor_id || null, scope, now, expires_at || null);

  logAudit(db, req.user.id, 'patient', 'CONSENT_GRANTED', 'patient_consent', consentId, granted_to_hospital_id, {
    scope,
    expires_at: expires_at || null
  });

  const created = db.prepare(`
    SELECT c.*, h.name AS hospital_name, h.city AS hospital_city
    FROM patient_consents c
    JOIN hospitals h ON h.id = c.granted_to_hospital_id
    WHERE c.id = ?
  `).get(consentId);

  return res.status(201).json({ consent: created, message: 'Consent successfully granted' });
});

/**
 * POST /api/patients/consents/:id/revoke
 * Revokes previously granted consent immediately.
 */
router.post('/consents/:id/revoke', (req, res) => {
  const { db } = req.app.locals;
  const patient = getPatientProfile(db, req.user.id);

  if (!patient) {
    return res.status(404).json({ error: 'Patient profile not found' });
  }

  const consent = db.prepare('SELECT * FROM patient_consents WHERE id = ?').get(req.params.id);
  if (!consent) {
    return res.status(404).json({ error: 'Consent record not found' });
  }

  if (consent.patient_id !== patient.id) {
    logAudit(db, req.user.id, 'patient', 'UNAUTHORIZED_CONSENT_REVOKE_ATTEMPT', 'patient_consent', req.params.id, null, {
      attempted_by: req.user.id
    });
    return res.status(403).json({ error: 'You are not authorized to revoke this consent' });
  }

  if (consent.status === 'revoked') {
    return res.status(400).json({ error: 'Consent is already revoked' });
  }

  const now = new Date().toISOString();
  db.prepare(`
    UPDATE patient_consents
    SET status = 'revoked', revoked_at = ?
    WHERE id = ?
  `).run(now, consent.id);

  logAudit(db, req.user.id, 'patient', 'CONSENT_REVOKED', 'patient_consent', consent.id, consent.granted_to_hospital_id, {
    revoked_at: now
  });

  return res.json({ message: 'Consent revoked successfully' });
});

/**
 * GET /api/patients/meta/hospitals
 * Helper endpoint returning list of hospitals and active doctors for the consent granting selector.
 */
router.get('/meta/hospitals', (req, res) => {
  const { db } = req.app.locals;
  const hospitals = db.prepare(`
    SELECT id, name, city, state, registration_number
    FROM hospitals
    ORDER BY name ASC
  `).all();

  const doctors = db.prepare(`
    SELECT dp.id AS doctor_id, dp.specialization, dp.qualification, dp.medical_reg_number,
           u.full_name AS doctor_name, dh.hospital_id
    FROM doctor_profiles dp
    JOIN users u ON u.id = dp.user_id
    JOIN doctor_hospitals dh ON dh.doctor_id = dp.id AND dh.affiliation_status = 'active'
    WHERE dp.verification_status = 'verified'
  `).all();

  return res.json({ hospitals, doctors });
});

/**
 * GET /api/patients/activity
 * Retrieves recent audit access logs for the patient's records.
 */
router.get('/activity', (req, res) => {
  const { db } = req.app.locals;
  const patient = getPatientProfile(db, req.user.id);

  if (!patient) {
    return res.status(404).json({ error: 'Patient profile not found' });
  }

  // Show audit events relating to this patient's consents or medical records
  const logs = db.prepare(`
    SELECT a.id, a.actor_role, a.action, a.entity_type, a.entity_id, a.hospital_id, a.created_at,
           h.name AS hospital_name,
           u.full_name AS actor_name
    FROM audit_logs a
    LEFT JOIN hospitals h ON h.id = a.hospital_id
    LEFT JOIN users u ON u.id = a.actor_user_id
    WHERE a.actor_user_id = ?
       OR (a.entity_type = 'patient' AND a.entity_id = ?)
       OR (a.entity_type = 'prescription' AND a.entity_id IN (SELECT id FROM prescriptions WHERE patient_id = ?))
       OR (a.entity_type = 'patient_consent' AND a.entity_id IN (SELECT id FROM patient_consents WHERE patient_id = ?))
    ORDER BY a.created_at DESC
    LIMIT 30
  `).all(req.user.id, patient.id, patient.id, patient.id);

  return res.json({ activity: logs });
});

export default router;
