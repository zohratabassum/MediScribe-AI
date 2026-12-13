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
 * GET /api/consultations/appointments
 * List appointments assigned to the verified doctor at the selected hospital.
 */
router.get('/appointments', requireAuth, requireVerifiedDoctor, (req, res) => {
  const { hospitalId, status } = req.query;
  const { db } = req.app.locals;

  if (typeof hospitalId !== 'string' || !hospitalId) {
    return res.status(400).json({ error: 'hospitalId query parameter is required' });
  }
  const affiliation = checkDoctorHospitalAffiliation(db, req.doctorProfile.id, hospitalId);
  if (!affiliation) {
    return res.status(403).json({ error: 'You are not actively affiliated with this hospital' });
  }

  const filterStatus = typeof status === 'string' && ['scheduled', 'completed', 'cancelled'].includes(status)
    ? status
    : null;

  const appointments = db.prepare(
    `SELECT a.id, a.hospital_id, a.doctor_id, a.patient_id, a.scheduled_at, a.status, a.created_at,
            p.patient_code, p.full_name, p.phone, p.date_of_birth, p.gender, p.blood_group,
            p.allergies_json, p.chronic_conditions_json, p.primary_hospital_id
     FROM appointments a
     JOIN patient_profiles p ON p.id = a.patient_id
     WHERE a.hospital_id = ? AND a.doctor_id = ?
       AND (? IS NULL OR a.status = ?)
     ORDER BY CASE WHEN a.status = 'scheduled' THEN 0 ELSE 1 END ASC, a.scheduled_at ASC
     LIMIT 100`
  ).all(hospitalId, req.doctorProfile.id, filterStatus, filterStatus);

  return res.json({ appointments });
});

router.post('/patients', requireAuth, requireVerifiedDoctor, (req, res) => {
  const { db, config } = req.app.locals;
  const { hospitalId, full_name, phone, date_of_birth, gender, allergies = '' } = req.body || {};
  if (typeof hospitalId !== 'string' || !checkDoctorHospitalAffiliation(db, req.doctorProfile.id, hospitalId)) {
    return res.status(403).json({ error: 'An active affiliation is required.' });
  }
  const now = new Date().toISOString();
  if (![full_name,phone,date_of_birth,gender].every(v => typeof v === 'string' && v.trim() && v.length <= 120) ||
      !/^\+?\d{7,15}$/.test(phone) || typeof allergies !== 'string' || allergies.length > 500 ||
      !/^\d{4}-\d{2}-\d{2}$/.test(date_of_birth) || !Number.isFinite(Date.parse(date_of_birth)) ||
      new Date(date_of_birth).toISOString().slice(0,10) !== date_of_birth || date_of_birth > now.slice(0,10)) {
    return res.status(400).json({ error: 'Check patient details, birth date and phone digits.' });
  }
  if (db.prepare('SELECT id FROM patient_profiles WHERE primary_hospital_id=? AND lower(full_name)=lower(?) AND date_of_birth=? AND phone=?')
    .get(hospitalId,full_name.trim(),date_of_birth,phone)) {
    return res.status(409).json({ error: 'Matching local record exists. Search before registering.' });
  }
  const id = crypto.randomUUID();
  const patient_code = 'MS-' + crypto.randomBytes(6).toString('hex').toUpperCase();
  db.transaction(() => {
    db.prepare('INSERT INTO patient_profiles (id,patient_code,full_name,phone,date_of_birth,gender,allergies_json,primary_hospital_id,created_by_user_id,is_demo,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id,patient_code,full_name.trim(),phone,date_of_birth,gender.trim(),
        JSON.stringify(allergies.split(',').map(s => s.trim()).filter(Boolean)),hospitalId,req.user.id,Number(config.demoMode),now,now);
    db.prepare("INSERT INTO audit_logs (id,actor_user_id,actor_role,action,entity_type,entity_id,hospital_id,created_at) VALUES (?,?,'doctor','PATIENT_REGISTERED','patient',?,?,?)")
      .run(crypto.randomUUID(),req.user.id,id,hospitalId,now);
  })();
  res.status(201).json({ patient_code });
});

/**
 * POST /api/consultations
 * Starts a new clinical consultation for an authorized patient.
 */
router.post('/', requireAuth, requireVerifiedDoctor, (req, res) => {
  const { hospital_id, patient_id, appointment_id, chief_complaint, clinical_notes, diagnosis } = req.body ?? {};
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

  let linkedAppointment = null;
  if (typeof appointment_id === 'string' && appointment_id.trim()) {
    linkedAppointment = db.prepare(
      `SELECT id, status FROM appointments
       WHERE id = ? AND hospital_id = ? AND doctor_id = ? AND patient_id = ?`
    ).get(appointment_id.trim(), hospital_id, req.doctorProfile.id, patient_id);
    if (!linkedAppointment) {
      return res.status(404).json({ error: 'Assigned appointment was not found for this doctor and patient' });
    }
    if (linkedAppointment.status !== 'scheduled') {
      return res.status(409).json({ error: 'Only scheduled appointments can be started as a consultation' });
    }
  }

  // Create consultation (and mark linked appointment completed atomically)
  db.transaction(() => {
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

    if (linkedAppointment) {
      db.prepare(
        `UPDATE appointments SET status = 'completed', updated_at = ? WHERE id = ?`
      ).run(now, linkedAppointment.id);
    }

    try {
      db.prepare(
        `INSERT INTO audit_logs (id, actor_user_id, actor_role, action, entity_type, entity_id, hospital_id, metadata_json, created_at)
         VALUES (?, ?, 'doctor', 'CONSULTATION_STARTED', 'consultation', ?, ?, ?, ?)`
      ).run(
        crypto.randomUUID(),
        req.user.id,
        consultationId,
        hospital_id,
        linkedAppointment ? JSON.stringify({ appointment_id: linkedAppointment.id }) : '{}',
        now
      );
    } catch (_) { }
  })();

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
  const body = req.body ?? {};
  const { transcript_text, diagnosis, chief_complaint, clinical_notes } = body;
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
  if (clinical_notes !== undefined && typeof clinical_notes !== 'string') {
    return res.status(400).json({ error: 'clinical_notes must be a string' });
  }
  if (clinical_notes !== undefined && clinical_notes.length > 20000) {
    return res.status(400).json({ error: 'clinical_notes must be 20,000 characters or fewer' });
  }
  for (const [field, value] of [['diagnosis', diagnosis], ['chief_complaint', chief_complaint]]) {
    if (value !== undefined && (typeof value !== 'string' || value.length > 1000)) {
      return res.status(400).json({ error: `${field} must be a string of 1,000 characters or fewer` });
    }
  }
  if (body.reported_allergies !== undefined && (
    !Array.isArray(body.reported_allergies) ||
    body.reported_allergies.length > 30 ||
    body.reported_allergies.some((allergy) => typeof allergy !== 'string' || allergy.length > 200)
  )) {
    return res.status(400).json({ error: 'reported_allergies must be an array of at most 30 strings of 200 characters or fewer' });
  }

  const now = new Date().toISOString();
  db.prepare(
    `UPDATE consultations
     SET clinical_notes = COALESCE(?, ?, clinical_notes),
         diagnosis = COALESCE(?, diagnosis),
         chief_complaint = COALESCE(?, chief_complaint),
         reported_allergies_json = COALESCE(?, reported_allergies_json),
         updated_at = ?
     WHERE id = ?`
  ).run(
    clinical_notes ?? null,
    transcript_text ?? null,
    diagnosis ?? null,
    chief_complaint ?? null,
    body.reported_allergies === undefined ? null : JSON.stringify(body.reported_allergies),
    now,
    req.params.id
  );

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
