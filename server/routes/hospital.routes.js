import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { requireAuth, requireRole } from '../middleware/auth.js';

const router = Router();
router.use(requireAuth, requireRole('hospital_admin'), (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  req.hospital = req.app.locals.db.prepare(
    'SELECT id,name,city,state,registration_number FROM hospitals WHERE admin_user_id=?'
  ).get(req.user.id);
  next();
});

router.post('/register', (req, res) => {
  if (req.hospital) {
    return res.status(409).json({ error: 'This administrator account already manages a hospital' });
  }
  const { db, config } = req.app.locals;
  const { name, registration_number, address, city, state, phone = '' } = req.body ?? {};
  const valid = (v) => typeof v === 'string' && v.trim() && v.trim().length <= 120;
  if (![name, registration_number, address, city, state].every(valid)) {
    return res.status(400).json({ error: 'name, registration_number, address, city, and state are required' });
  }
  const dup = db.prepare('SELECT id FROM hospitals WHERE registration_number = ?').get(registration_number.trim());
  if (dup) {
    return res.status(409).json({ error: 'A hospital with this registration number already exists' });
  }
  const id = randomUUID();
  const now = new Date().toISOString();
  db.transaction(() => {
    db.prepare(
      `INSERT INTO hospitals (id, admin_user_id, name, registration_number, address, city, state, phone, is_demo, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(id, req.user.id, name.trim(), registration_number.trim(), address.trim(), city.trim(), state.trim(), String(phone || '').trim() || null, config.demoMode ? 1 : 0, now);
    db.prepare(
      `INSERT INTO audit_logs (id, actor_user_id, actor_role, action, entity_type, entity_id, hospital_id, created_at, metadata_json)
       VALUES (?, ?, 'hospital_admin', 'hospital_register', 'hospital', ?, ?, ?, '{}')`
    ).run(randomUUID(), req.user.id, id, id, now);
  })();
  const hospital = db.prepare('SELECT id, name, city, state, registration_number FROM hospitals WHERE id = ?').get(id);
  return res.status(201).json({ hospital });
});

router.use((req, res, next) => {
  if (!req.hospital) return res.status(403).json({ error: 'No managed hospital' });
  next();
});

router.get('/', (req, res) => {
  const { db } = req.app.locals;
  const doctors = db.prepare(`SELECT d.id,u.full_name,d.medical_reg_number,d.specialization,
    d.verification_status,h.affiliation_status FROM doctor_hospitals h
    JOIN doctor_profiles d ON d.id=h.doctor_id JOIN users u ON u.id=d.user_id
    WHERE h.hospital_id=? ORDER BY u.full_name`).all(req.hospital.id);
  const activity = db.prepare(`SELECT action,created_at FROM audit_logs
    WHERE hospital_id=? AND actor_role='hospital_admin' AND entity_type='hospital'
    ORDER BY created_at DESC LIMIT 15`).all(req.hospital.id);
  res.json({ hospital: req.hospital, doctors, activity });
});

router.get('/patients', (req, res) => {
  const patients = req.app.locals.db.prepare(`
    SELECT DISTINCT p.id,p.patient_code,p.full_name,p.phone,p.date_of_birth
    FROM patient_profiles p
    LEFT JOIN consultations c ON c.patient_id=p.id AND c.hospital_id=?
    WHERE p.primary_hospital_id=? OR c.id IS NOT NULL
    ORDER BY p.full_name
    LIMIT 500
  `).all(req.hospital.id, req.hospital.id);
  res.json({ patients });
});

router.get('/appointments', (req, res) => {
  const { from, to, doctorId, status } = req.query;
  const appointments = req.app.locals.db.prepare(`
    SELECT a.id,a.scheduled_at,a.status,a.created_at,
      p.id AS patient_id,p.patient_code,p.full_name AS patient_name,
      d.id AS doctor_id,u.full_name AS doctor_name,d.medical_reg_number
    FROM appointments a
    JOIN patient_profiles p ON p.id=a.patient_id
    JOIN doctor_profiles d ON d.id=a.doctor_id
    JOIN users u ON u.id=d.user_id
    WHERE a.hospital_id=?
      AND (? IS NULL OR a.scheduled_at>=?)
      AND (? IS NULL OR a.scheduled_at<?)
      AND (? IS NULL OR a.doctor_id=?)
      AND (? IS NULL OR a.status=?)
    ORDER BY a.scheduled_at
    LIMIT 200
  `).all(req.hospital.id, from || null, from || null, to || null, to || null,
    doctorId || null, doctorId || null, status || null, status || null);
  const counts = req.app.locals.db.prepare(`SELECT
      SUM(CASE WHEN status='scheduled' AND scheduled_at>=datetime('now') THEN 1 ELSE 0 END) AS upcoming,
      SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) AS completed,
      SUM(CASE WHEN status='cancelled' THEN 1 ELSE 0 END) AS cancelled
    FROM appointments WHERE hospital_id=?`).get(req.hospital.id);
  res.json({ appointments, counts });
});

router.post('/appointments', (req, res) => {
  const { db } = req.app.locals;
  const { patient_id, doctor_id, scheduled_at } = req.body || {};
  if (typeof patient_id !== 'string' || typeof doctor_id !== 'string' ||
      typeof scheduled_at !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?$/.test(scheduled_at)) {
    return res.status(400).json({ error: 'Patient, affiliated doctor, and a valid appointment date and time are required.' });
  }
  const scheduledTime = Date.parse(scheduled_at);
  if (!Number.isFinite(scheduledTime) || scheduledTime <= Date.now()) {
    return res.status(400).json({ error: 'Appointment date and time must be in the future.' });
  }
  const doctor = db.prepare(`
    SELECT d.id FROM doctor_profiles d
    JOIN users u ON u.id=d.user_id
    JOIN doctor_hospitals h ON h.doctor_id=d.id
    WHERE d.id=? AND h.hospital_id=? AND h.affiliation_status='active'
      AND d.verification_status='verified' AND u.is_active=1
  `).get(doctor_id, req.hospital.id);
  if (!doctor) return res.status(404).json({ error: 'No active, verified affiliated doctor found.' });

  const patient = db.prepare(`
    SELECT p.id FROM patient_profiles p
    WHERE p.id=? AND (
      p.primary_hospital_id=? OR EXISTS (
        SELECT 1 FROM consultations c WHERE c.patient_id=p.id AND c.hospital_id=?
      )
    )
  `).get(patient_id, req.hospital.id, req.hospital.id);
  if (!patient) return res.status(404).json({ error: 'Patient is not registered with this hospital.' });

  const conflict = db.prepare(`SELECT id FROM appointments WHERE hospital_id=? AND doctor_id=?
    AND status='scheduled' AND scheduled_at=?`).get(req.hospital.id, doctor.id, new Date(scheduledTime).toISOString());
  if (conflict) return res.status(409).json({ error: 'This doctor already has an appointment at that time.' });

  const id = randomUUID();
  const now = new Date().toISOString();
  db.transaction(() => {
    db.prepare(`INSERT INTO appointments
      (id,hospital_id,doctor_id,patient_id,scheduled_at,status,created_by_user_id,created_at,updated_at)
      VALUES (?,?,?,?,?,'scheduled',?,?,?)`)
      .run(id, req.hospital.id, doctor.id, patient.id, new Date(scheduledTime).toISOString(), req.user.id, now, now);
    db.prepare(`INSERT INTO audit_logs
      (id,actor_user_id,actor_role,action,entity_type,entity_id,hospital_id,created_at,metadata_json)
      VALUES (?,?,'hospital_admin','HOSPITAL_APPOINTMENT_SCHEDULED','appointment',?,?,?,'{}')`)
      .run(randomUUID(), req.user.id, id, req.hospital.id, now);
  })();
  res.status(201).json({ id, scheduled_at: new Date(scheduledTime).toISOString(), status: 'scheduled' });
});

router.patch('/appointments/:appointmentId', (req, res) => {
  const { db } = req.app.locals;
  const { action, scheduled_at } = req.body || {};
  const appointment = db.prepare('SELECT * FROM appointments WHERE id=? AND hospital_id=?')
    .get(req.params.appointmentId, req.hospital.id);
  if (!appointment) return res.status(404).json({ error: 'Appointment not found.' });
  if (!['cancel', 'reschedule'].includes(action)) return res.status(400).json({ error: 'Choose cancel or reschedule.' });
  if (appointment.status !== 'scheduled') return res.status(409).json({ error: 'Only scheduled appointments can be changed.' });
  let nextTime = appointment.scheduled_at;
  if (action === 'reschedule') {
    if (typeof scheduled_at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(scheduled_at) ||
        !Number.isFinite(Date.parse(scheduled_at)) || Date.parse(scheduled_at) <= Date.now()) {
      return res.status(400).json({ error: 'Choose a valid future date and time.' });
    }
    nextTime = new Date(scheduled_at).toISOString();
    const conflict = db.prepare(`SELECT id FROM appointments WHERE hospital_id=? AND doctor_id=? AND status='scheduled'
      AND scheduled_at=? AND id<>?`).get(req.hospital.id, appointment.doctor_id, nextTime, appointment.id);
    if (conflict) return res.status(409).json({ error: 'This doctor already has an appointment at that time.' });
  }
  const now = new Date().toISOString();
  db.transaction(() => {
    db.prepare('UPDATE appointments SET status=?,scheduled_at=?,updated_at=? WHERE id=? AND hospital_id=?')
      .run(action === 'cancel' ? 'cancelled' : 'scheduled', nextTime, now, appointment.id, req.hospital.id);
    db.prepare(`INSERT INTO audit_logs (id,actor_user_id,actor_role,action,entity_type,entity_id,hospital_id,created_at,metadata_json)
      VALUES (?,?,'hospital_admin',?,'appointment',?,?,?,?)`).run(randomUUID(), req.user.id,
      action === 'cancel' ? 'HOSPITAL_APPOINTMENT_CANCELLED' : 'HOSPITAL_APPOINTMENT_RESCHEDULED',
      appointment.id, req.hospital.id, now, JSON.stringify({ scheduled_at: nextTime }));
  })();
  res.json({ id: appointment.id, status: action === 'cancel' ? 'cancelled' : 'scheduled', scheduled_at: nextTime });
});

router.get('/records', (req, res) => {
  const { from, to, doctorId } = req.query;
  const records = req.app.locals.db.prepare(`SELECT c.id,c.created_at,c.status,c.chief_complaint,c.diagnosis,
      p.id AS patient_id,p.patient_code,p.full_name AS patient_name,
      u.full_name AS doctor_name
    FROM consultations c JOIN patient_profiles p ON p.id=c.patient_id
    JOIN doctor_profiles d ON d.id=c.doctor_id JOIN users u ON u.id=d.user_id
    WHERE c.hospital_id=? AND (? IS NULL OR c.created_at>=?) AND (? IS NULL OR c.created_at<?)
      AND (? IS NULL OR c.doctor_id=?) ORDER BY c.created_at DESC LIMIT 200`)
    .all(req.hospital.id, from || null, from || null, to || null, to || null, doctorId || null, doctorId || null);
  res.json({ records });
});

router.post('/', (req, res) => {
  const { db } = req.app.locals;
  const {
    action,
    registration,
    name,
    city,
    state,
    full_name,
    email,
    password,
    specialization,
    qualification,
    department = 'General Medicine'
  } = req.body || {};
  const id = req.hospital.id;
  const now = new Date().toISOString();
  const valid = value => typeof value === 'string' && value.trim() && value.length <= 120;
  let change;
  let auditMeta = {};

  if (action === 'update' && [name, city, state].every(valid)) {
    change = () => db.prepare('UPDATE hospitals SET name=?, city=?, state=? WHERE id=?')
      .run(name.trim(), city.trim(), state.trim(), id);
  } else if (action === 'register_doctor' && [full_name, email, registration, specialization, qualification].every(valid) && typeof password === 'string' && password.length >= 8) {
    const normalizedEmail = email.trim().toLowerCase();
    if (db.prepare('SELECT id FROM users WHERE email = ?').get(normalizedEmail)) {
      return res.status(409).json({ error: 'A user with this email already exists' });
    }
    if (db.prepare('SELECT id FROM doctor_profiles WHERE medical_reg_number = ?').get(registration.trim())) {
      return res.status(409).json({ error: 'A doctor with this medical registration number already exists' });
    }
    const userId = randomUUID();
    const docProfileId = randomUUID();
    const hash = bcrypt.hashSync(password, 10);
    auditMeta = { registration: registration.trim() };
    change = () => {
      db.prepare(
        `INSERT INTO users (id, email, password_hash, full_name, role, is_active, created_at)
         VALUES (?, ?, ?, ?, 'doctor', 1, ?)`
      ).run(userId, normalizedEmail, hash, full_name.trim(), now);
      db.prepare(
        `INSERT INTO doctor_profiles (id, user_id, medical_reg_number, specialization, qualification, verification_status, verified_by_user_id, verified_at)
         VALUES (?, ?, ?, ?, ?, 'verified', ?, ?)`
      ).run(docProfileId, userId, registration.trim(), specialization.trim(), qualification.trim(), req.user.id, now);
      db.prepare(
        `INSERT INTO doctor_hospitals (id, doctor_id, hospital_id, department, affiliation_status, joined_at)
         VALUES (?, ?, ?, ?, 'active', ?)`
      ).run(randomUUID(), docProfileId, id, String(department || 'General Medicine').trim(), now);
    };
  } else if (action === 'verify_doctor' && valid(registration)) {
    const doctor = db.prepare(`SELECT d.id, d.verification_status, u.is_active, h.id AS affiliation_id
      FROM doctor_profiles d
      JOIN users u ON u.id = d.user_id
      JOIN doctor_hospitals h ON d.id = h.doctor_id AND h.hospital_id = ?
      WHERE d.medical_reg_number = ? AND u.role = 'doctor'`).get(id, registration.trim());
    if (!doctor || !doctor.is_active) {
      return res.status(400).json({ error: 'No eligible affiliated doctor found for verification at this hospital.' });
    }
    auditMeta = { registration: registration.trim() };
    change = () => {
      db.prepare(
        `UPDATE doctor_profiles SET verification_status = 'verified', verified_by_user_id = ?, verified_at = ? WHERE id = ?`
      ).run(req.user.id, now, doctor.id);
      db.prepare(
        `UPDATE doctor_hospitals SET affiliation_status = 'active' WHERE id = ?`
      ).run(doctor.affiliation_id);
    };
  } else if (['activate','revoke'].includes(action) && valid(registration)) {
    const doctor = db.prepare(`SELECT d.id,d.verification_status,u.is_active,h.affiliation_status
      FROM doctor_profiles d JOIN users u ON u.id=d.user_id
      LEFT JOIN doctor_hospitals h ON d.id=h.doctor_id AND h.hospital_id=?
      WHERE d.medical_reg_number=? AND u.role='doctor'`).get(id, registration.trim());
    if (!doctor || (action === 'activate' && (!doctor.is_active || doctor.verification_status !== 'verified')) ||
        (action === 'revoke' && !doctor.affiliation_status)) {
      return res.status(400).json({ error: 'No eligible doctor found for this action.' });
    }
    auditMeta = { registration: registration.trim() };
    change = () => db.prepare(`INSERT INTO doctor_hospitals
      (id,doctor_id,hospital_id,affiliation_status,joined_at) VALUES (?,?,?,?,?)
      ON CONFLICT(doctor_id,hospital_id) DO UPDATE SET affiliation_status=excluded.affiliation_status`)
      .run(randomUUID(),doctor.id,id,action === 'activate' ? 'active' : 'revoked',now);
  } else return res.status(400).json({ error: 'Check hospital details or registration number.' });

  db.transaction(() => {
    change();
    db.prepare(`INSERT INTO audit_logs
      (id,actor_user_id,actor_role,action,entity_type,entity_id,hospital_id,created_at,metadata_json)
      VALUES (?,?,'hospital_admin',?,'hospital',?,?,?,?)`)
      .run(randomUUID(),req.user.id,'hospital_' + action,id,id,now,JSON.stringify(auditMeta));
  })();
  res.json({ ok: true });
});

export default router;
