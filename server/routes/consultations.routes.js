import { Router } from 'express';
import crypto from 'node:crypto';
import {
  requireAuth,
  requireVerifiedDoctor,
  checkDoctorHospitalAffiliation,
  findActivePatientConsent
} from '../middleware/auth.js';

const router = Router();

/**
 * GET /api/consultations/patients
 * List patients accessible to the verified doctor at the selected hospital.
 * Enforces hospital affiliation and patient access boundaries.
 */
router.get('/patients', requireAuth, requireVerifiedDoctor, (req, res) => {
  const { hospitalId, query = '' } = req.query;
  const { db } = req.app.locals;

  if (typeof hospitalId !== 'string' || !hospitalId) {
    return res.status(400).json({ error: 'hospitalId query parameter is required' });
  }
  if (typeof query !== 'string') {
    return res.status(400).json({ error: 'query must be a string' });
  }

  // Enforce doctor active affiliation with the chosen hospital
  const affiliation = checkDoctorHospitalAffiliation(db, req.doctorProfile.id, hospitalId);
  if (!affiliation) {
    return res.status(403).json({ error: 'You are not actively affiliated with this hospital' });
  }

  const now = new Date().toISOString();
  const q = `%${query.trim()}%`;

  // Cross-hospital patient search is limited to this doctor’s active, unexpired consent.
  const patients = db.prepare(
    `SELECT id, patient_code, full_name, phone, date_of_birth, gender, blood_group,
            allergies_json, chronic_conditions_json, primary_hospital_id
     FROM patient_profiles
     WHERE (
       primary_hospital_id = ?
       OR id IN (SELECT patient_id FROM consultations WHERE hospital_id = ?)
       OR id IN (
         SELECT patient_id FROM patient_consents
         WHERE granted_to_hospital_id = ? AND status = 'active'
           AND (granted_to_doctor_id = ? OR granted_to_doctor_id IS NULL)
           AND (expires_at IS NULL OR julianday(expires_at) > julianday(?))
       )
     )
     AND (full_name LIKE ? OR patient_code LIKE ? OR phone LIKE ?)
     ORDER BY full_name ASC
     LIMIT 20`
  ).all(hospitalId, hospitalId, hospitalId, req.doctorProfile.id, now, q, q, q);

  return res.json({ patients });
});

/**
 * POST /api/consultations
 * Starts a new clinical consultation for an authorized patient.
 */
router.post('/', requireAuth, requireVerifiedDoctor, (req, res) => {
  const { hospital_id, patient_id, chief_complaint, clinical_notes, diagnosis } = req.body ?? {};
  const { db } = req.app.locals;

  if (typeof hospital_id !== 'string' || !hospital_id || typeof patient_id !== 'string' || !patient_id) {
    return res.status(400).json({ error: 'hospital_id and patient_id are required' });
  }
  // 1. Verify doctor affiliation at target hospital
  const affiliation = checkDoctorHospitalAffiliation(db, req.doctorProfile.id, hospital_id);
  if (!affiliation) {
    return res.status(403).json({ error: 'Doctor has no active affiliation at the specified hospital' });
  }

  // 2. Verify patient accessibility
  const patient = db.prepare(
    `SELECT id, patient_code, full_name, primary_hospital_id FROM patient_profiles WHERE id = ?`
  ).get(patient_id);

  if (!patient) {
    return res.status(404).json({ error: 'Patient not found' });
  }

  // A prior encounter permits local follow-up, but never substitutes for current cross-hospital consent.
  const isLocalPatient = patient.primary_hospital_id === hospital_id;
  const hasPriorEncounter = db.prepare(
    `SELECT id FROM consultations WHERE patient_id = ? AND hospital_id = ? LIMIT 1`
  ).get(patient_id, hospital_id);
  const activeConsent = findActivePatientConsent(db, patient_id, hospital_id, req.doctorProfile.id);
  if (!isLocalPatient && !hasPriorEncounter && !activeConsent) {
    return res.status(403).json({
      error: 'Patient belongs to an external hospital. Cross-hospital consultation requires explicit patient consent.'
    });
  }

  const consultationId = crypto.randomUUID();
  const now = new Date().toISOString();

  // Create consultation
  db.prepare(
    `INSERT INTO consultations (
      id, hospital_id, doctor_id, patient_id, status, chief_complaint, clinical_notes,
      diagnosis, started_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 'in_progress', ?, ?, ?, ?, ?, ?)`
  ).run(
    consultationId,
    hospital_id,
    req.doctorProfile.id,
    patient_id,
    chief_complaint || 'General Consultation',
    clinical_notes || '',
    diagnosis || '',
    now,
    now,
    now
  );

  // Append-only audit log
  try {
    db.prepare(
      `INSERT INTO audit_logs (id, actor_user_id, actor_role, action, entity_type, entity_id, hospital_id, metadata_json, created_at)
       VALUES (?, ?, 'doctor', 'CONSULTATION_STARTED', 'consultation', ?, ?, '{}', ?)`
    ).run(crypto.randomUUID(), req.user.id, consultationId, hospital_id, now);
  } catch (_) { }

  const created = db.prepare(
    `SELECT c.*, p.full_name AS patient_name, p.patient_code, p.allergies_json, p.chronic_conditions_json
     FROM consultations c
     JOIN patient_profiles p ON p.id = c.patient_id
     WHERE c.id = ?`
  ).get(consultationId);

  return res.status(201).json({ consultation: created });
});

/**
 * GET /api/consultations/history
 * Retrieves consultation history for the verified doctor at a specific hospital.
 */
router.get('/history', requireAuth, requireVerifiedDoctor, (req, res) => {
  const { hospitalId } = req.query;
  const { db } = req.app.locals;

  if (typeof hospitalId !== 'string' || !hospitalId) {
    return res.status(400).json({ error: 'hospitalId query parameter is required' });
  }
  if (!db.prepare('SELECT id FROM hospitals WHERE id = ?').get(hospitalId)) {
    return res.status(400).json({ error: 'hospitalId must identify an existing hospital' });
  }

  const affiliation = checkDoctorHospitalAffiliation(db, req.doctorProfile.id, hospitalId);
  if (!affiliation) {
    return res.status(403).json({ error: 'You are not actively affiliated with this hospital' });
  }

  const consultations = db.prepare(
    `SELECT c.id, c.hospital_id, c.patient_id, c.status, c.chief_complaint, c.diagnosis,
            c.started_at, c.completed_at,
            p.full_name AS patient_name, p.patient_code,
            rx.id AS prescription_id, rx.prescription_number, rx.status AS prescription_status
     FROM consultations c
     JOIN patient_profiles p ON p.id = c.patient_id
     LEFT JOIN prescriptions rx ON rx.consultation_id = c.id
     WHERE c.doctor_id = ? AND c.hospital_id = ?
     ORDER BY c.started_at DESC
     LIMIT 30`
  ).all(req.doctorProfile.id, hospitalId);

  return res.json({ consultations });
});

/**
 * GET /api/consultations/:id
 * Retrieve a specific consultation record.
 */
router.get('/:id', requireAuth, (req, res) => {
  const { db } = req.app.locals;
  const consultation = db.prepare(
    `SELECT c.*, p.full_name AS patient_name, p.patient_code, p.allergies_json, p.chronic_conditions_json,
            h.name AS hospital_name,
            u.full_name AS doctor_name, dp.medical_reg_number
     FROM consultations c
     JOIN patient_profiles p ON p.id = c.patient_id
     JOIN hospitals h ON h.id = c.hospital_id
     JOIN doctor_profiles dp ON dp.id = c.doctor_id
     JOIN users u ON u.id = dp.user_id
     WHERE c.id = ?`
  ).get(req.params.id);

  if (!consultation) {
    return res.status(404).json({ error: 'Consultation not found' });
  }

  // Doctors must explicitly select an affiliated hospital context. Remote consultations
  // require active full-history consent; prescriptions-only consent never reveals notes.
  if (req.user.role === 'doctor') {
    const docProfile = db.prepare('SELECT id, verification_status FROM doctor_profiles WHERE user_id = ?').get(req.user.id);
    const { hospitalId } = req.query;
    const hospital = hospitalId && db.prepare('SELECT id FROM hospitals WHERE id = ?').get(hospitalId);
    if (!hospital) {
      return res.status(400).json({ error: 'A valid hospitalId query parameter is required' });
    }
    if (!docProfile || docProfile.verification_status !== 'verified' || !checkDoctorHospitalAffiliation(db, docProfile.id, hospitalId)) {
      return res.status(403).json({ error: 'Access denied to this consultation' });
    }
    if (hospitalId !== consultation.hospital_id) {
      const consent = findActivePatientConsent(db, consultation.patient_id, hospitalId, docProfile.id);
      if (!consent || consent.scope !== 'full_history' || consultation.status !== 'completed') {
        return res.status(403).json({ error: 'Active full-history consent is required to view this consultation' });
      }
    }
  } else if (req.user.role === 'patient') {
    const patProfile = db.prepare('SELECT id FROM patient_profiles WHERE user_id = ?').get(req.user.id);
    if (!patProfile || patProfile.id !== consultation.patient_id || consultation.status !== 'completed') {
      return res.status(403).json({ error: 'Access denied to this consultation' });
    }
  } else if (req.user.role === 'hospital_admin') {
    const hospital = db.prepare('SELECT id FROM hospitals WHERE id = ? AND admin_user_id = ?').get(
      consultation.hospital_id,
      req.user.id
    );
    if (!hospital || (req.query.hospitalId && req.query.hospitalId !== consultation.hospital_id)) {
      return res.status(403).json({ error: 'Access denied to this consultation' });
    }
  } else {
    return res.status(403).json({ error: 'Access denied to this consultation' });
  }

  return res.json({ consultation });
});

/**
 * PATCH /api/consultations/:id/transcript
 * Updates consultation notes / speech transcript text.
 */
router.patch('/:id/transcript', requireAuth, requireVerifiedDoctor, (req, res) => {
  const { transcript_text, diagnosis, chief_complaint } = req.body ?? {};
  const { db } = req.app.locals;

  const consultation = db.prepare(
    'SELECT id, doctor_id, hospital_id, status FROM consultations WHERE id = ?'
  ).get(req.params.id);

  if (!consultation) {
    return res.status(404).json({ error: 'Consultation not found' });
  }

  if (consultation.doctor_id !== req.doctorProfile.id) {
    return res.status(403).json({ error: 'Only the consulting doctor can update this consultation' });
  }

  if (!checkDoctorHospitalAffiliation(db, req.doctorProfile.id, consultation.hospital_id)) {
    return res.status(403).json({ error: 'Doctor has no active affiliation at this hospital' });
  }

  if (consultation.status === 'completed') {
    return res.status(409).json({ error: 'Completed consultations are locked and transcript cannot be modified' });
  }
  if (consultation.status !== 'in_progress') {
    return res.status(409).json({ error: `Consultations with status '${consultation.status}' cannot be modified` });
  }

  const now = new Date().toISOString();
  db.prepare(
    `UPDATE consultations
     SET clinical_notes = COALESCE(?, clinical_notes),
         diagnosis = COALESCE(?, diagnosis),
         chief_complaint = COALESCE(?, chief_complaint),
         updated_at = ?
     WHERE id = ?`
  ).run(transcript_text, diagnosis, chief_complaint, now, req.params.id);

  return res.json({ message: 'Transcript and consultation notes updated' });
});

/**
 * GET /api/consultations/patient-history/:patientId
 * Doctor retrieves patient medical history (approved prescriptions & past consultations).
 * Enforces cross-hospital consent boundaries:
 *  - Same hospital or prior encounter: accessible.
 *  - Different hospital: requires an ACTIVE unexpired patient_consent.
 *  - Enforces scope: 'prescriptions_only' vs 'full_history'.
 *  - Emits audit log for both authorized access and unauthorized attempts.
 */
router.get('/patient-history/:patientId', requireAuth, requireVerifiedDoctor, (req, res) => {
  const { hospitalId } = req.query;
  const { patientId } = req.params;
  const { db } = req.app.locals;

  if (typeof hospitalId !== 'string' || !hospitalId) {
    return res.status(400).json({ error: 'hospitalId query parameter is required' });
  }
  if (!db.prepare('SELECT id FROM hospitals WHERE id = ?').get(hospitalId)) {
    return res.status(400).json({ error: 'hospitalId must identify an existing hospital' });
  }

  // Doctor must be affiliated with the requested hospital
  const affiliation = checkDoctorHospitalAffiliation(db, req.doctorProfile.id, hospitalId);
  if (!affiliation) {
    return res.status(403).json({ error: 'You are not actively affiliated with this hospital' });
  }

  const patient = db.prepare('SELECT * FROM patient_profiles WHERE id = ?').get(patientId);
  if (!patient) {
    return res.status(404).json({ error: 'Patient not found' });
  }

  const now = new Date().toISOString();

  // Check relationship:
  // Is this patient registered at this hospital? Or has prior consultation here?
  const isLocalPatient = patient.primary_hospital_id === hospitalId;
  const hasPriorLocalConsult = db.prepare(
    'SELECT id FROM consultations WHERE patient_id = ? AND hospital_id = ? LIMIT 1'
  ).get(patientId, hospitalId);

  const activeConsent = findActivePatientConsent(db, patientId, hospitalId, req.doctorProfile.id, now);

  const accessAllowed = Boolean(
    isLocalPatient || hasPriorLocalConsult || activeConsent
  );

  const grantedScope = activeConsent?.scope || 'local_only';
  if (!accessAllowed) {
    // Audit unauthorized attempt
    try {
      db.prepare(`
        INSERT INTO audit_logs (id, actor_user_id, actor_role, action, entity_type, entity_id, hospital_id, metadata_json, created_at)
        VALUES (?, ?, 'doctor', 'UNAUTHORIZED_CROSS_HOSPITAL_HISTORY_ACCESS_BLOCKED', 'patient', ?, ?, ?, ?)
      `).run(
        crypto.randomUUID(),
        req.user.id,
        patientId,
        hospitalId,
        JSON.stringify({ reason: 'No active consent or prior hospital encounter' }),
        now
      );
    } catch (_) { }

    return res.status(403).json({
      error: 'Cross-hospital access denied: Patient has not granted active consent to view medical records at this hospital.',
      requiresConsent: true,
      patient_name: patient.full_name
    });
  }

  // Audit authorized access
  try {
    db.prepare(`
      INSERT INTO audit_logs (id, actor_user_id, actor_role, action, entity_type, entity_id, hospital_id, metadata_json, created_at)
      VALUES (?, ?, 'doctor', 'AUTHORIZED_PATIENT_HISTORY_ACCESSED', 'patient', ?, ?, ?, ?)
    `).run(
      crypto.randomUUID(),
      req.user.id,
      patientId,
      hospitalId,
      JSON.stringify({ scope: grantedScope, consentId: activeConsent?.id || null }),
      now
    );
  } catch (_) { }

  // Fetch approved prescriptions (all approved prescriptions for patient, ordered chronologically)
  const prescriptions = db.prepare(`
    SELECT rx.id, rx.prescription_number, rx.consultation_id, rx.hospital_id, rx.doctor_id,
           rx.status, rx.general_advice, rx.follow_up_date, rx.approved_at, rx.created_at,
           h.name AS hospital_name, h.city AS hospital_city,
           u.full_name AS doctor_name, dp.medical_reg_number, dp.specialization
    FROM prescriptions rx
    JOIN hospitals h ON h.id = rx.hospital_id
    JOIN doctor_profiles dp ON dp.id = rx.doctor_id
    JOIN users u ON u.id = dp.user_id
    WHERE rx.patient_id = ?
  AND rx.status = 'approved'
  AND (rx.hospital_id = ? OR ? = 1)
ORDER BY rx.approved_at DESC
`).all(patientId, hospitalId, activeConsent ? 1 : 0);

  const itemStmt = db.prepare(`
    SELECT id, prescription_id, medicine_name, strength, dosage, frequency, duration, instructions
    FROM prescription_items
    WHERE prescription_id = ?
    ORDER BY sort_order ASC
  `);

  const prescriptionsWithItems = prescriptions.map((r) => ({
    ...r,
    items: itemStmt.all(r.id)
  }));

  // Fetch past consultations only if scope is full_history
  let consultations = [];
  if (accessAllowed && (!activeConsent || activeConsent.scope === 'full_history')) {
    consultations = db.prepare(`
      SELECT c.id, c.hospital_id, c.doctor_id, c.status, c.chief_complaint, c.clinical_notes, c.diagnosis,
             c.started_at, c.completed_at,
             h.name AS hospital_name,
             u.full_name AS doctor_name
      FROM consultations c
      JOIN hospitals h ON h.id = c.hospital_id
      JOIN doctor_profiles dp ON dp.id = c.doctor_id
      JOIN users u ON u.id = dp.user_id
      WHERE c.patient_id = ?
  AND c.status = 'completed'
  AND (c.hospital_id = ? OR ? = 1)
ORDER BY c.started_at DESC
`).all(
      patientId,
      hospitalId,
      grantedScope === 'full_history' ? 1 : 0
    );
  }

  return res.json({
    patient: {
      id: patient.id,
      patient_code: patient.patient_code,
      full_name: patient.full_name,
      date_of_birth: patient.date_of_birth,
      gender: patient.gender,
      blood_group: patient.blood_group,
      allergies_json: patient.allergies_json,
      chronic_conditions_json: patient.chronic_conditions_json
    },
    scope: grantedScope,
    hasActiveConsent: !!activeConsent,
    prescriptions: prescriptionsWithItems,
    consultations
  });
});

export default router;
