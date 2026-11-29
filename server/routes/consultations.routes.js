import { Router } from 'express';
import crypto from 'node:crypto';
import { requireAuth, requireVerifiedDoctor, checkDoctorHospitalAffiliation } from '../middleware/auth.js';

const router = Router();

/**
 * GET /api/consultations/patients
 * List patients accessible to the verified doctor at the selected hospital.
 * Enforces hospital affiliation and patient access boundaries.
 */
router.get('/patients', requireAuth, requireVerifiedDoctor, (req, res) => {
  const { hospitalId, query = '' } = req.query;
  const { db } = req.app.locals;

  if (!hospitalId) {
    return res.status(400).json({ error: 'hospitalId query parameter is required' });
  }

  // Enforce doctor active affiliation with the chosen hospital
  const affiliation = checkDoctorHospitalAffiliation(db, req.doctorProfile.id, hospitalId);
  if (!affiliation) {
    return res.status(403).json({ error: 'You are not actively affiliated with this hospital' });
  }

  const q = `%${query.trim()}%`;

  // Return patients registered at this hospital, or with past consultations here, or with active consent
  const patients = db.prepare(
    `SELECT id, patient_code, full_name, phone, date_of_birth, gender, blood_group,
            allergies_json, chronic_conditions_json, primary_hospital_id
     FROM patient_profiles
     WHERE (
       primary_hospital_id = ?
       OR id IN (SELECT patient_id FROM consultations WHERE hospital_id = ?)
       OR id IN (SELECT patient_id FROM patient_consents WHERE granted_to_hospital_id = ? AND status = 'active')
     )
     AND (full_name LIKE ? OR patient_code LIKE ? OR phone LIKE ?)
     ORDER BY full_name ASC
     LIMIT 20`
  ).all(hospitalId, hospitalId, hospitalId, q, q, q);

  return res.json({ patients });
});

/**
 * POST /api/consultations
 * Starts a new clinical consultation for an authorized patient.
 */
router.post('/', requireAuth, requireVerifiedDoctor, (req, res) => {
  const { hospital_id, patient_id, chief_complaint, clinical_notes, diagnosis } = req.body ?? {};
  const { db } = req.app.locals;

  if (!hospital_id || !patient_id) {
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

  // Cross-hospital access guard: If patient primary hospital is different, ensure past consultation or consent
  if (patient.primary_hospital_id && patient.primary_hospital_id !== hospital_id) {
    const hasConsent = db.prepare(
      `SELECT id FROM patient_consents
       WHERE patient_id = ? AND granted_to_hospital_id = ? AND status = 'active'`
    ).get(patient_id, hospital_id);

    const hasPriorEncounter = db.prepare(
      `SELECT id FROM consultations WHERE patient_id = ? AND hospital_id = ? LIMIT 1`
    ).get(patient_id, hospital_id);

    if (!hasConsent && !hasPriorEncounter) {
      return res.status(403).json({
        error: 'Patient belongs to an external hospital. Cross-hospital consultation requires explicit patient consent.'
      });
    }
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
  } catch (_) {}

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

  if (!hospitalId) {
    return res.status(400).json({ error: 'hospitalId query parameter is required' });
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

  // Access check: Doctor must be author or hospital-affiliated; Patient must be the owner
  if (req.user.role === 'doctor') {
    const docProfile = db.prepare('SELECT id FROM doctor_profiles WHERE user_id = ?').get(req.user.id);
    if (!docProfile || (docProfile.id !== consultation.doctor_id && !checkDoctorHospitalAffiliation(db, docProfile.id, consultation.hospital_id))) {
      return res.status(403).json({ error: 'Access denied to this consultation' });
    }
  } else if (req.user.role === 'patient') {
    const patProfile = db.prepare('SELECT id FROM patient_profiles WHERE user_id = ?').get(req.user.id);
    if (!patProfile || patProfile.id !== consultation.patient_id) {
      return res.status(403).json({ error: 'Access denied to this consultation' });
    }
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
    'SELECT id, doctor_id, status FROM consultations WHERE id = ?'
  ).get(req.params.id);

  if (!consultation) {
    return res.status(404).json({ error: 'Consultation not found' });
  }

  if (consultation.doctor_id !== req.doctorProfile.id) {
    return res.status(403).json({ error: 'Only the consulting doctor can update this consultation' });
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

export default router;
