import { Router } from 'express';
import crypto from 'node:crypto';
import {
  requireAuth,
  requireVerifiedDoctor,
  checkDoctorHospitalAffiliation,
  findActivePatientConsent
} from '../middleware/auth.js';
import { evaluateAllergyConflicts, INCOMPLETE_CATALOG_SAFETY_NOTICE } from '../services/allergyCheck.js';

const router = Router();
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const SPEECH_LANGUAGES = new Set(['unknown', 'en-IN', 'hi-IN', 'kn-IN']);
const TRANSCRIPT_ORIGINS = new Set([
  'unknown',
  'manual',
  'browser_web_speech',
  'sarvam',
  'demo',
  'mixed'
]);

function isValidSpeechLanguage(value) {
  return SPEECH_LANGUAGES.has(value) ||
    (typeof value === 'string' && /^[a-z]{2,3}-[A-Z]{2}$/u.test(value));
}

function uniqueMatches(text, regex, format = (match) => match[0]) {
  return [...new Set([...text.matchAll(regex)].map(format))];
}

function extractDosage(text) {
  const matches = uniqueMatches(
    text,
    /\b(\d+(?:\.\d+)?)\s*(tablets?|tabs?|capsules?|caps?|puffs?|drops?|teaspoons?|tsp|ml)\b/gi,
    (match) => {
      const quantity = match[1];
      const spokenUnit = match[2].toLowerCase();
      let unit = spokenUnit;
      if (spokenUnit.startsWith('tab')) unit = Number(quantity) === 1 ? 'tablet' : 'tablets';
      else if (spokenUnit.startsWith('cap')) unit = Number(quantity) === 1 ? 'capsule' : 'capsules';
      else if (spokenUnit.startsWith('puff')) unit = Number(quantity) === 1 ? 'puff' : 'puffs';
      else if (spokenUnit.startsWith('drop')) unit = Number(quantity) === 1 ? 'drop' : 'drops';
      else if (spokenUnit.startsWith('tsp') || spokenUnit.startsWith('teaspoon')) {
        unit = Number(quantity) === 1 ? 'teaspoon' : 'teaspoons';
      }
      return `${quantity} ${unit}`;
    }
  );
  return matches.length === 1 ? matches[0] : '';
}

function extractFrequency(text) {
  const boundary = '(?<![\\p{L}\\p{N}])(?:';
  const endBoundary = ')(?![\\p{L}\\p{N}])';
  const cues = [
    { pattern: new RegExp(`${boundary}three times (?:a )?day|three times daily|1-1-1|tds|subah dopahar shaam|din(?:e)? me(?:in)? teen baar|दिन में तीन बार${endBoundary}`, 'giu'), value: 'Three times daily (1-1-1)' },
    { pattern: new RegExp(`${boundary}twice (?:a )?day|twice daily|two times (?:a )?day|1-0-1|bd|subah shaam|din(?:e)? me(?:in)? do baar|दिन में दो बार|ಬೆಳಗ್ಗೆ ಮತ್ತು ರಾತ್ರಿ${endBoundary}`, 'giu'), value: 'Twice daily (1-0-1)' },
    { pattern: new RegExp(`${boundary}once (?:a )?day|once daily|1-0-0|od|ek baar|din(?:e)? me(?:in)? ek baar|ondhu sala|दिन में एक बार${endBoundary}`, 'giu'), value: 'Once daily (1-0-0)' },
    { pattern: new RegExp(`${boundary}sos|as needed|when required|jab zaroorat ho|आवश्यकतानुसार|ಅಗತ್ಯವಿದ್ದಾಗ${endBoundary}`, 'giu'), value: 'SOS (as needed)' }
  ];
  const values = [];
  for (const cue of cues) {
    if (cue.pattern.test(text)) values.push(cue.value);
    cue.pattern.lastIndex = 0;
  }
  const distinct = [...new Set(values)];
  return distinct.length === 1 ? distinct[0] : '';
}

function extractDuration(text) {
  const values = uniqueMatches(
    text,
    /(?<![\p{L}\p{N}])(\d+)\s*(days?|weeks?|din|dina|दिन|दिनों|ವಾರ|ವಾರಗಳು)(?![\p{L}\p{N}])/giu,
    (match) => {
      const quantity = match[1];
      const unit = match[2].toLowerCase();
      return unit.startsWith('week') || unit.includes('ವಾರ')
        ? `${quantity} week${Number(quantity) === 1 ? '' : 's'}`
        : `${quantity} days`;
    }
  );
  return values.length === 1 ? values[0] : '';
}

function extractInstructions(text) {
  const lower = text.toLowerCase();
  const after = /(?<![\p{L}\p{N}])(?:after food|after meals|khane ke baad|ootada nantara|खाने के बाद|ಊಟದ ನಂತರ)(?![\p{L}\p{N}])/u.test(lower);
  const before = /(?<![\p{L}\p{N}])(?:before food|empty stomach|khane se pehle|ootakkinta modalu|खाने से पहले|ಊಟಕ್ಕಿಂತ ಮೊದಲು)(?![\p{L}\p{N}])/u.test(lower);
  if (after === before) return '';
  return after ? 'After food' : 'Before food / Empty stomach';
}

function extractStrength(text) {
  const matches = uniqueMatches(text, /\b\d+(?:\.\d+)?\s*(?:mg|mcg|g)\b/giu, (match) => match[0].replace(/\s+/g, ' '));
  return matches.length === 1 ? matches[0] : '';
}

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
}

function findMedicineMentions(transcript, medicines) {
  const mentions = [];
  for (const medicine of medicines) {
    let brands = [];
    try {
      brands = JSON.parse(medicine.brand_names_json);
    } catch {}

    const parentheticalNames = [...medicine.generic_name.matchAll(/\(([^)]+)\)/g)].map((match) => match[1]);
    const aliases = [
      medicine.generic_name,
      medicine.generic_name.replace(/\s*\([^)]*\)/g, '').trim(),
      ...medicine.generic_name.matchAll(/^([^(]+)/g).map((match) => match[1].trim()),
      ...parentheticalNames,
      ...brands
    ].filter(Boolean);
    const matches = [];
    for (const alias of aliases) {
      const regex = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(alias)}(?![\\p{L}\\p{N}])`, 'giu');
      const match = regex.exec(transcript);
      if (match) matches.push({ start: match.index, length: match[0].length });
    }
    if (matches.length) {
      matches.sort((a, b) => a.start - b.start || b.length - a.length);
      mentions.push({ ...matches[0], medicine, brands });
    }
  }

  return mentions.sort((a, b) => a.start - b.start);
}

/**
 * POST /api/prescriptions/extract
 * Assumes a consultation transcript and checks against the medicines catalog.
 * Performs a conservative allergy-record check against patient profile.
 * Explicitly marks fields for mandatory manual doctor review.
 */
router.post('/extract', requireAuth, requireVerifiedDoctor, (req, res) => {
  const { transcript = '', patient_id, hospital_id } = req.body ?? {};
  const { db } = req.app.locals;

  if (typeof transcript !== 'string' || !transcript.trim()) {
    return res.status(400).json({ error: 'Transcript text is required for extraction' });
  }
  if (typeof hospital_id !== 'string' || !hospital_id || !db.prepare('SELECT id FROM hospitals WHERE id = ?').get(hospital_id)) {
    return res.status(400).json({ error: 'A valid hospital_id is required for extraction' });
  }
  if (!checkDoctorHospitalAffiliation(db, req.doctorProfile.id, hospital_id)) {
    return res.status(403).json({ error: 'Doctor is not actively affiliated with this hospital' });
  }

  // Load and authorize patient record when patient_id is provided
  if (patient_id) {
    const patient = db.prepare('SELECT id, primary_hospital_id FROM patient_profiles WHERE id = ?').get(patient_id);
    if (!patient) return res.status(404).json({ error: 'Patient not found' });
    const hasLocalEncounter = db.prepare(
      'SELECT id FROM consultations WHERE patient_id = ? AND hospital_id = ? LIMIT 1'
    ).get(patient_id, hospital_id);
    const activeConsent = findActivePatientConsent(db, patient_id, hospital_id, req.doctorProfile.id);
    if (patient.primary_hospital_id !== hospital_id && !hasLocalEncounter && !activeConsent) {
      return res.status(403).json({ error: 'Patient is not accessible at this hospital' });
    }
  }

  // Match exact catalog names, then limit field extraction to that medicine’s transcript segment.
  const allMeds = db.prepare(
    `SELECT id, generic_name, brand_names_json, active_ingredients
     FROM medicines`
  ).all();

  const mentions = findMedicineMentions(transcript, allMeds);
  const matchedMedicines = [];

  for (let index = 0; index < mentions.length; index += 1) {
    const { medicine: med, brands, start } = mentions[index];
    const end = mentions[index + 1]?.start ?? transcript.length;
    const segment = transcript.slice(start, end);
    const strength = extractStrength(segment);
    const dosage = extractDosage(segment);
    const frequency = extractFrequency(segment);
    const duration = extractDuration(segment);
    const instructions = extractInstructions(segment);
    const missingFields = [];
    if (!strength) missingFields.push('strength');
    if (!dosage) missingFields.push('dosage');
    if (!frequency) missingFields.push('frequency');
    if (!duration) missingFields.push('duration');

    matchedMedicines.push({
      medicine_id: med.id,
      medicine_name: `${med.generic_name}${brands.length ? ` (${brands[0]})` : ''}`,
      strength,
      dosage,
      frequency,
      duration,
      instructions,
      needsReview: missingFields.length > 0,
      missingFields
    });
  }

  const { allergyWarnings, safetyNotice } = evaluateAllergyConflicts(db, patient_id, matchedMedicines);

  return res.json({
    extractedItems: matchedMedicines,
    allergyWarnings,
    safetyNotice,
    requiresManualReview: true,
    disclaimer: `Extracted suggestions are assistive only. The consulting doctor must verify all medicine names, doses, and directions. ${INCOMPLETE_CATALOG_SAFETY_NOTICE}`
  });
});

/**
 * POST /api/prescriptions
 * Creates an initial prescription draft linked to a consultation.
 */
router.post('/', requireAuth, requireVerifiedDoctor, (req, res) => {
  const {
    consultation_id,
    hospital_id,
    patient_id,
    speech_language = 'en-IN',
    transcript_origin = 'manual',
    transcript_text = '',
    general_advice = '',
    follow_up_date = null,
    items = []
  } = req.body ?? {};

  const { db } = req.app.locals;

  if (!consultation_id || !hospital_id || !patient_id) {
    return res.status(400).json({ error: 'consultation_id, hospital_id, and patient_id are required' });
  }
  if (typeof hospital_id !== 'string' || typeof patient_id !== 'string' || typeof consultation_id !== 'string') {
    return res.status(400).json({ error: 'consultation_id, hospital_id, and patient_id must be strings' });
  }
  if (!isValidSpeechLanguage(speech_language) || !TRANSCRIPT_ORIGINS.has(transcript_origin)) {
    return res.status(400).json({ error: 'speech_language or transcript_origin is invalid' });
  }
  if (!db.prepare('SELECT id FROM hospitals WHERE id = ?').get(hospital_id)) {
    return res.status(400).json({ error: 'hospital_id must identify an existing hospital' });
  }

  // 1. Verify doctor affiliation at target hospital
  const affiliation = checkDoctorHospitalAffiliation(db, req.doctorProfile.id, hospital_id);
  if (!affiliation) {
    return res.status(403).json({ error: 'Doctor is not actively affiliated with this hospital' });
  }

  // 2. Verify consultation exists and belongs to this doctor & hospital
  const consultation = db.prepare(
    'SELECT id, doctor_id, hospital_id, patient_id, status FROM consultations WHERE id = ?'
  ).get(consultation_id);

  if (!consultation) {
    return res.status(404).json({ error: 'Consultation not found' });
  }
  if (consultation.doctor_id !== req.doctorProfile.id || consultation.hospital_id !== hospital_id) {
    return res.status(403).json({ error: 'Consultation does not match doctor or hospital authorization' });
  }
  if (consultation.patient_id !== patient_id) {
    return res.status(400).json({ error: 'patient_id must match the linked consultation' });
  }
  if (consultation.status !== 'in_progress') {
    return res.status(409).json({ error: `Cannot create prescription draft for a consultation with status '${consultation.status}'` });
  }

  const prescriptionId = crypto.randomUUID();
  const prescriptionNumber = `RX-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;
  const now = new Date().toISOString();

  // Insert draft in a transaction
  db.transaction(() => {
    db.prepare(
      `INSERT INTO prescriptions (
        id, prescription_number, consultation_id, hospital_id, doctor_id, patient_id,
        status, speech_language, transcript_origin, transcript_text, general_advice, follow_up_date,
        safety_warnings_acknowledged, last_autosaved_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, 0, ?, ?, ?)`
    ).run(
      prescriptionId,
      prescriptionNumber,
      consultation_id,
      hospital_id,
      req.doctorProfile.id,
      patient_id,
      speech_language,
      transcript_origin,
      transcript_text,
      general_advice,
      follow_up_date,
      now,
      now,
      now
    );

    const insertItem = db.prepare(
      `INSERT INTO prescription_items (
        id, prescription_id, medicine_id, medicine_name, strength, dosage, frequency, duration, instructions, sort_order
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    let sortOrder = 1;
    for (const item of items) {
      if (item.medicine_name?.trim()) {
        insertItem.run(
          crypto.randomUUID(),
          prescriptionId,
          item.medicine_id || null,
          item.medicine_name.trim(),
          item.strength || '',
          item.dosage || '',
          item.frequency || '',
          item.duration || '',
          item.instructions || '',
          sortOrder++
        );
      }
    }

    // Append-only audit log
    db.prepare(
      `INSERT INTO audit_logs (id, actor_user_id, actor_role, action, entity_type, entity_id, hospital_id, metadata_json, created_at)
       VALUES (?, ?, 'doctor', 'PRESCRIPTION_DRAFT_CREATED', 'prescription', ?, ?, '{}', ?)`
    ).run(crypto.randomUUID(), req.user.id, prescriptionId, hospital_id, now);
  })();

  const prescription = db.prepare('SELECT * FROM prescriptions WHERE id = ?').get(prescriptionId);
  const prescriptionItems = db.prepare('SELECT * FROM prescription_items WHERE prescription_id = ? ORDER BY sort_order ASC').all(prescriptionId);
  const { allergyWarnings, safetyNotice } = evaluateAllergyConflicts(db, patient_id, prescriptionItems);

  return res.status(201).json({ prescription, items: prescriptionItems, allergyWarnings, safetyNotice });
});

/**
 * PUT /api/prescriptions/:id
 * Updates an editable draft prescription and its medicine items.
 * Rejects modifications if already approved or void, or if hospital affiliation is inactive.
 * Preserves existing fields/items when omitted in partial updates.
 */
router.put('/:id', requireAuth, requireVerifiedDoctor, (req, res) => {
  const body = req.body ?? {};
  const { db } = req.app.locals;

  const existing = db.prepare('SELECT * FROM prescriptions WHERE id = ?').get(req.params.id);
  if (!existing) {
    return res.status(404).json({ error: 'Prescription not found' });
  }

  if (existing.doctor_id !== req.doctorProfile.id) {
    return res.status(403).json({ error: 'Only the prescribing doctor can update this draft' });
  }

  const affiliation = checkDoctorHospitalAffiliation(db, req.doctorProfile.id, existing.hospital_id);
  if (!affiliation) {
    return res.status(403).json({ error: 'Doctor has no active affiliation at this hospital' });
  }

  // Permit modifications only when status is 'draft'
  if (existing.status !== 'draft') {
    return res.status(409).json({
      error: existing.status === 'approved'
        ? 'Approved prescriptions are locked and cannot be edited'
        : `Prescriptions with status '${existing.status}' are locked and cannot be edited`
    });
  }

  const hasItems = hasOwn(body, 'items');
  if (hasItems && !Array.isArray(body.items)) {
    return res.status(400).json({ error: 'items must be an array when provided' });
  }

  const nextGeneralAdvice = hasOwn(body, 'general_advice')
    ? (body.general_advice ?? '')
    : existing.general_advice;
  const nextFollowUpDate = hasOwn(body, 'follow_up_date')
    ? (body.follow_up_date || null)
    : existing.follow_up_date;
  const nextTranscriptText = hasOwn(body, 'transcript_text')
    ? (body.transcript_text ?? '')
    : existing.transcript_text;
  const nextSpeechLanguage = hasOwn(body, 'speech_language')
    ? body.speech_language
    : existing.speech_language;
  const nextTranscriptOrigin = hasOwn(body, 'transcript_origin')
    ? body.transcript_origin
    : existing.transcript_origin;
  if (!isValidSpeechLanguage(nextSpeechLanguage) || !TRANSCRIPT_ORIGINS.has(nextTranscriptOrigin)) {
    return res.status(400).json({ error: 'speech_language or transcript_origin is invalid' });
  }

  const now = new Date().toISOString();

  db.transaction(() => {
    db.prepare(
      `UPDATE prescriptions
       SET general_advice = ?,
           follow_up_date = ?,
           transcript_text = ?,
           speech_language = ?,
           transcript_origin = ?,
           last_autosaved_at = ?,
           updated_at = ?
       WHERE id = ?`
    ).run(
      nextGeneralAdvice,
      nextFollowUpDate,
      nextTranscriptText,
      nextSpeechLanguage,
      nextTranscriptOrigin,
      now,
      now,
      req.params.id
    );

    if (hasItems) {
      db.prepare('DELETE FROM prescription_items WHERE prescription_id = ?').run(req.params.id);

      const insertItem = db.prepare(
        `INSERT INTO prescription_items (
          id, prescription_id, medicine_id, medicine_name, strength, dosage, frequency, duration, instructions, sort_order
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );

      let sortOrder = 1;
      for (const item of body.items) {
        if (item?.medicine_name?.trim()) {
          insertItem.run(
            crypto.randomUUID(),
            req.params.id,
            item.medicine_id || null,
            item.medicine_name.trim(),
            item.strength || '',
            item.dosage || '',
            item.frequency || '',
            item.duration || '',
            item.instructions || '',
            sortOrder++
          );
        }
      }
    }

    db.prepare(
      `INSERT INTO audit_logs (id, actor_user_id, actor_role, action, entity_type, entity_id, hospital_id, metadata_json, created_at)
       VALUES (?, ?, 'doctor', 'PRESCRIPTION_DRAFT_UPDATED', 'prescription', ?, ?, '{}', ?)`
    ).run(crypto.randomUUID(), req.user.id, req.params.id, existing.hospital_id, now);
  })();

  const updated = db.prepare('SELECT * FROM prescriptions WHERE id = ?').get(req.params.id);
  const updatedItems = db.prepare('SELECT * FROM prescription_items WHERE prescription_id = ? ORDER BY sort_order ASC').all(req.params.id);
  const { allergyWarnings, safetyNotice } = evaluateAllergyConflicts(db, existing.patient_id, updatedItems);

  return res.json({ prescription: updated, items: updatedItems, allergyWarnings, safetyNotice });
});

/**
 * POST /api/prescriptions/:id/approve
 * Mandatory doctor sign-off: Validates items, revalidates allergies, locks the prescription,
 * marks consultation completed, and records append-only audit trail.
 */
router.post('/:id/approve', requireAuth, requireVerifiedDoctor, (req, res) => {
  const { db } = req.app.locals;
  if (req.body?.doctor_verified !== true) {
    return res.status(400).json({ error: 'Doctor verification is required before approving this prescription' });
  }

  const rx = db.prepare('SELECT * FROM prescriptions WHERE id = ?').get(req.params.id);
  if (!rx) {
    return res.status(404).json({ error: 'Prescription not found' });
  }

  if (rx.doctor_id !== req.doctorProfile.id) {
    return res.status(403).json({ error: 'Only the prescribing doctor can approve this prescription' });
  }

  if (rx.status === 'approved') {
    return res.status(400).json({ error: 'Prescription is already approved' });
  }
  if (rx.status !== 'draft') {
    return res.status(409).json({ error: `Cannot approve prescription with status '${rx.status}'` });
  }

  // Ensure doctor is still actively affiliated at the hospital
  const affiliation = checkDoctorHospitalAffiliation(db, req.doctorProfile.id, rx.hospital_id);
  if (!affiliation) {
    return res.status(403).json({ error: 'Doctor has no active affiliation at this hospital' });
  }

  // Check that at least one valid medicine item is present
  const items = db.prepare('SELECT * FROM prescription_items WHERE prescription_id = ?').all(rx.id);
  if (items.length === 0) {
    return res.status(400).json({ error: 'Cannot approve an empty prescription. Add at least one medicine item.' });
  }

  // Validate that all medicine items have clinically required fields completed before approval
  const incompleteItems = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const missing = [];
    if (!it.medicine_name || !it.medicine_name.trim()) missing.push('medicine name');
    if (!it.dosage || !it.dosage.trim()) missing.push('dosage');
    if (!it.frequency || !it.frequency.trim()) missing.push('frequency');
    if (!it.duration || !it.duration.trim()) missing.push('duration');

    // Also guard against any old placeholder texts if previously saved
    const isPlaceholder = (val) => val && /review|specify/i.test(val);
    if (isPlaceholder(it.dosage) || isPlaceholder(it.frequency) || isPlaceholder(it.duration)) {
      missing.push('valid clinical values (review placeholders must be replaced)');
    }

    if (missing.length > 0) {
      incompleteItems.push(`Item #${i + 1} (${it.medicine_name || 'Unnamed'}): missing ${missing.join(', ')}`);
    }
  }

  if (incompleteItems.length > 0) {
    return res.status(400).json({
      error: `Cannot approve prescription with incomplete medicine details. All clinically required fields (dosage, frequency, duration) must be completed by the doctor before approval:\n${incompleteItems.join('\n')}`,
      incompleteItems
    });
  }

  // Revalidate entered medicine items against patient's recorded allergies
  const { allergyWarnings, safetyNotice } = evaluateAllergyConflicts(db, rx.patient_id, items);
  if (allergyWarnings.length > 0 && req.body?.allergy_warnings_acknowledged !== true) {
    return res.status(409).json({
      error: 'Potential allergy conflicts detected. Explicit clinician acknowledgment is required before approval.',
      requiresAllergyAcknowledgment: true,
      allergyWarnings,
      safetyNotice
    });
  }

  const now = new Date().toISOString();

  db.transaction(() => {
    // 1. Lock prescription
    db.prepare(
      `UPDATE prescriptions
       SET status = 'approved',
           approved_at = ?,
           safety_warnings_acknowledged = 1,
           updated_at = ?
       WHERE id = ?`
    ).run(now, now, rx.id);

    // 2. Mark consultation completed
    db.prepare(
      `UPDATE consultations
       SET status = 'completed',
           completed_at = ?,
           updated_at = ?
       WHERE id = ?`
    ).run(now, now, rx.consultation_id);

    // 3. Append-only audit log (no PHI)
    db.prepare(
      `INSERT INTO audit_logs (id, actor_user_id, actor_role, action, entity_type, entity_id, hospital_id, metadata_json, created_at)
       VALUES (?, ?, 'doctor', 'PRESCRIPTION_APPROVED', 'prescription', ?, ?, ?, ?)`
    ).run(
      crypto.randomUUID(),
      req.user.id,
      rx.id,
      rx.hospital_id,
      JSON.stringify({
        itemCount: items.length,
        prescriptionNumber: rx.prescription_number,
        allergyConflictCount: allergyWarnings.length,
        allergyAcknowledged: allergyWarnings.length > 0
      }),
      now
    );
  })();

  const approved = db.prepare('SELECT * FROM prescriptions WHERE id = ?').get(rx.id);
  const approvedItems = db.prepare('SELECT * FROM prescription_items WHERE prescription_id = ? ORDER BY sort_order ASC').all(rx.id);

  // Return full clinical context for instant display & printing
  const hospital = db.prepare('SELECT * FROM hospitals WHERE id = ?').get(rx.hospital_id);
  const patient = db.prepare('SELECT * FROM patient_profiles WHERE id = ?').get(rx.patient_id);
  const doctor = {
    full_name: req.user.full_name,
    medical_reg_number: req.doctorProfile.medical_reg_number,
    specialization: req.doctorProfile.specialization,
    qualification: req.doctorProfile.qualification
  };

  return res.json({
    prescription: approved,
    items: approvedItems,
    hospital,
    patient,
    doctor,
    allergyWarnings,
    safetyNotice,
    message: 'Prescription digitally approved and locked'
  });
});

/**
 * GET /api/prescriptions/:id
 * Fetches prescription details, items, and linked hospital/doctor/patient records
 * for preview, edit/resume, and @media print rendering.
 * Enforces ownership and hospital affiliation authorization.
 */
router.get('/:id', requireAuth, (req, res) => {
  const { db } = req.app.locals;

  const rx = db.prepare('SELECT * FROM prescriptions WHERE id = ?').get(req.params.id);
  if (!rx) {
    return res.status(404).json({ error: 'Prescription not found' });
  }

  let remoteConsent = null;
  // A doctor’s selected hospital context is authoritative and must be a real,
  // actively affiliated hospital. Remote records require current patient consent.
  if (req.user.role === 'doctor') {
    const docProfile = db.prepare('SELECT id, verification_status FROM doctor_profiles WHERE user_id = ?').get(req.user.id);
    const { hospitalId } = req.query;
    const hospital = typeof hospitalId === 'string'
      ? db.prepare('SELECT id FROM hospitals WHERE id = ?').get(hospitalId)
      : null;
    if (!hospital) {
      return res.status(400).json({ error: 'A valid hospitalId query parameter is required' });
    }
    if (!docProfile || docProfile.verification_status !== 'verified' || !checkDoctorHospitalAffiliation(db, docProfile.id, hospitalId)) {
      return res.status(403).json({ error: 'Access denied: You are not authorized to view this prescription' });
    }
    if (hospitalId !== rx.hospital_id) {
      remoteConsent = findActivePatientConsent(db, rx.patient_id, hospitalId, docProfile.id);
      if (!remoteConsent || rx.status !== 'approved') {
        return res.status(403).json({ error: 'Active consent is required to view this cross-hospital prescription' });
      }
    } else if (rx.status !== 'approved' && rx.doctor_id !== docProfile.id) {
      return res.status(403).json({ error: 'Only the prescribing doctor can access this draft' });
    }
  } else if (req.user.role === 'patient') {
    const patProfile = db.prepare('SELECT id FROM patient_profiles WHERE user_id = ?').get(req.user.id);
    if (!patProfile || patProfile.id !== rx.patient_id || rx.status !== 'approved') {
      return res.status(403).json({ error: 'Access denied: You are not authorized to view this prescription' });
    }
  } else if (req.user.role === 'hospital_admin') {
    const hosp = db.prepare('SELECT id FROM hospitals WHERE id = ? AND admin_user_id = ?').get(rx.hospital_id, req.user.id);
    if (!hosp || (req.query.hospitalId && req.query.hospitalId !== rx.hospital_id)) {
      return res.status(403).json({ error: 'Access denied to this hospital record' });
    }
  } else {
    return res.status(403).json({ error: 'Access denied to this prescription' });
  }

  const items = db.prepare('SELECT * FROM prescription_items WHERE prescription_id = ? ORDER BY sort_order ASC').all(rx.id);
  const hospital = db.prepare('SELECT id, name, registration_number, address, city, state, phone, default_print_header FROM hospitals WHERE id = ?').get(rx.hospital_id);
  const patientFields = remoteConsent?.scope === 'prescriptions_only'
    ? 'id, patient_code, full_name'
    : 'id, patient_code, full_name, date_of_birth, gender, blood_group, allergies_json, chronic_conditions_json';
  const patient = db.prepare(`SELECT ${patientFields} FROM patient_profiles WHERE id = ?`).get(rx.patient_id);
  const doctor = db.prepare(
    `SELECT u.full_name, dp.medical_reg_number, dp.specialization, dp.qualification
     FROM doctor_profiles dp
     JOIN users u ON u.id = dp.user_id
     WHERE dp.id = ?`
  ).get(rx.doctor_id);

  const prescription = { ...rx };
  if (remoteConsent?.scope === 'prescriptions_only') {
    delete prescription.transcript_text;
    delete prescription.general_advice;
  }
  const allergyEval = remoteConsent?.scope === 'prescriptions_only'
    ? { allergyWarnings: [], safetyNotice: INCOMPLETE_CATALOG_SAFETY_NOTICE }
    : evaluateAllergyConflicts(db, rx.patient_id, items);

  return res.json({
    prescription,
    items,
    hospital,
    patient,
    doctor,
    allergyWarnings: allergyEval.allergyWarnings,
    safetyNotice: allergyEval.safetyNotice
  });
});

/**
 * GET /api/prescriptions/consultation/:consultationId
 * Retrieves existing prescription draft or approved record for a consultation.
 */
router.get('/consultation/:consultationId', requireAuth, (req, res) => {
  const { db } = req.app.locals;
  const consultation = db.prepare(
    'SELECT id, doctor_id, hospital_id, patient_id, status FROM consultations WHERE id = ?'
  ).get(req.params.consultationId);
  if (!consultation) {
    return res.status(404).json({ error: 'Consultation not found' });
  }

  let remoteConsent = null;
  const doctorProfile = req.user.role === 'doctor'
    ? db.prepare('SELECT id, verification_status FROM doctor_profiles WHERE user_id = ?').get(req.user.id)
    : null;
  if (req.user.role === 'doctor') {
    const { hospitalId } = req.query;
    const hospital = typeof hospitalId === 'string'
      ? db.prepare('SELECT id FROM hospitals WHERE id = ?').get(hospitalId)
      : null;
    if (!hospital) return res.status(400).json({ error: 'A valid hospitalId query parameter is required' });
    if (!doctorProfile || doctorProfile.verification_status !== 'verified' || !checkDoctorHospitalAffiliation(db, doctorProfile.id, hospitalId)) {
      return res.status(403).json({ error: 'Access denied to this consultation' });
    }
    if (hospitalId !== consultation.hospital_id) {
      remoteConsent = findActivePatientConsent(db, consultation.patient_id, hospitalId, doctorProfile.id);
      if (!remoteConsent || consultation.status !== 'completed') {
        return res.status(403).json({ error: 'Active consent is required to view this consultation record' });
      }
    }
  } else if (req.user.role === 'patient') {
    const patient = db.prepare('SELECT id FROM patient_profiles WHERE user_id = ?').get(req.user.id);
    if (!patient || patient.id !== consultation.patient_id || consultation.status !== 'completed') {
      return res.status(403).json({ error: 'Access denied to this consultation' });
    }
  } else if (req.user.role === 'hospital_admin') {
    const hospital = db.prepare(
      'SELECT id FROM hospitals WHERE id = ? AND admin_user_id = ?'
    ).get(consultation.hospital_id, req.user.id);
    if (!hospital || (req.query.hospitalId && req.query.hospitalId !== consultation.hospital_id)) {
      return res.status(403).json({ error: 'Access denied to this consultation' });
    }
  } else {
    return res.status(403).json({ error: 'Access denied to this consultation' });
  }

  const rx = db.prepare('SELECT * FROM prescriptions WHERE consultation_id = ?').get(req.params.consultationId);
  if (!rx || (req.user.role === 'patient' && rx.status !== 'approved') || (remoteConsent && rx.status !== 'approved')) {
    return res.json({ prescription: null, items: [] });
  }
  if (req.user.role === 'doctor' && rx.status !== 'approved' && rx.doctor_id !== doctorProfile?.id) {
    return res.status(403).json({ error: 'Only the prescribing doctor can access this draft' });
  }

  const items = db.prepare('SELECT * FROM prescription_items WHERE prescription_id = ? ORDER BY sort_order ASC').all(rx.id);
  const prescription = { ...rx };
  if (remoteConsent?.scope === 'prescriptions_only') {
    delete prescription.transcript_text;
    delete prescription.general_advice;
  }
  return res.json({ prescription, items });
});

export default router;
