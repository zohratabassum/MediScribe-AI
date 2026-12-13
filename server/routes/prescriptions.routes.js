import { Router } from 'express';
import crypto from 'node:crypto';
import {
  requireAuth,
  requireVerifiedDoctor,
  checkDoctorHospitalAffiliation,
  findActivePatientConsent
} from '../middleware/auth.js';
import { evaluateAllergyConflicts, INCOMPLETE_CATALOG_SAFETY_NOTICE } from '../services/allergyCheck.js';
import {
  extractClinicalDraft,
  MAX_CLINICAL_TRANSCRIPT_CHARS,
  toLegacyExtractionItems
} from '../services/clinicalExtractor.js';

import { addContext } from '../services/contextExtraction.js';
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

const REVIEW_STATUSES = new Set(['manual', 'proposed', 'confirmed']);
const EXTRACTION_REVIEW_STATUSES = new Set(['not_applicable', 'needs_review', 'reviewed']);

function validateExtractionReview(value, fallback = '{}') {
  if (value === undefined) return { serialized: fallback };
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { error: 'extraction_review must be an object' };
  }
  if (!EXTRACTION_REVIEW_STATUSES.has(value.status)) {
    return { error: 'extraction_review.status is invalid' };
  }
  const issues = value.unresolvedIssues ?? [];
  const resolvedIssues = value.resolvedIssues ?? [];
  if (
    !Array.isArray(issues) ||
    issues.length > 50 ||
    issues.some((issue) => typeof issue !== 'string' || issue.length > 100)
  ) {
    return { error: 'extraction_review.unresolvedIssues must contain at most 50 short issue codes' };
  }
  if (
    !Array.isArray(resolvedIssues) ||
    resolvedIssues.length > 50 ||
    resolvedIssues.some((issue) => typeof issue !== 'string' || issue.length > 100)
  ) {
    return { error: 'extraction_review.resolvedIssues must contain at most 50 short issue codes' };
  }
  if (value.status === 'reviewed' && issues.length > 0) {
    return { error: 'Reviewed extraction cannot contain unresolved issues' };
  }
  if (resolvedIssues.includes('patient_identity_mismatch') && value.identityMismatchAcknowledged !== true) {
    return { error: 'Patient identity mismatch must be explicitly acknowledged' };
  }
  const serialized = JSON.stringify({
    status: value.status,
    unresolvedIssues: issues,
    resolvedIssues,
    identityMismatchAcknowledged: value.identityMismatchAcknowledged === true
  });
  if (serialized.length > 10000) return { error: 'extraction_review is too large' };
  return { serialized };
}

function validateClinicalExtraction(value, fallback = '{}') {
  if (value === undefined || value === null) return { serialized: fallback };
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    value.schemaVersion !== 1 ||
    typeof value.originalTranscript !== 'string' ||
    value.originalTranscript.length > 10000 ||
    !Array.isArray(value.medicines) ||
    value.medicines.length > 30
  ) {
    return { error: 'clinical_extraction has an invalid or unsupported structure' };
  }
  const serialized = JSON.stringify(value);
  if (serialized.length > 250000) {
    return { error: 'clinical_extraction exceeds the 250,000 character limit' };
  }
  return { serialized };
}

function validatePrescriptionItems(items) {
  if (!Array.isArray(items) || items.length > 50) {
    return 'items must be an array of at most 50 entries';
  }
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return 'Each prescription item must be an object';
    }
    if (item.medicine_name !== undefined && (
      typeof item.medicine_name !== 'string' || item.medicine_name.length > 300
    )) {
      return 'medicine_name must be a string of 300 characters or fewer';
    }
    for (const field of ['strength', 'dosage', 'frequency', 'duration', 'instructions']) {
      if (item[field] !== undefined && (
        typeof item[field] !== 'string' || item[field].length > 500
      )) {
        return `${field} must be a string of 500 characters or fewer`;
      }
    }
    if (item.medicine_id !== undefined && item.medicine_id !== null && typeof item.medicine_id !== 'string') {
      return 'medicine_id must be a string or null';
    }
    if (item.review_status !== undefined && !REVIEW_STATUSES.has(item.review_status)) {
      return 'Prescription item review_status is invalid';
    }
    const evidence = item.extraction_evidence ?? item.extraction_evidence_json ?? {};
    if (typeof evidence !== 'object' && typeof evidence !== 'string') {
      return 'extraction_evidence must be an object or JSON string';
    }
    const serialized = typeof evidence === 'string' ? evidence : JSON.stringify(evidence);
    if (serialized.length > 30000) return 'extraction_evidence exceeds the 30,000 character limit';
    if (typeof evidence === 'string') {
      try {
        JSON.parse(evidence);
      } catch {
        return 'extraction_evidence must be valid JSON';
      }
    }
  }
  return null;
}

function getItemEvidenceJson(item) {
  const evidence = item.extraction_evidence ?? item.extraction_evidence_json ?? {};
  return typeof evidence === 'string' ? evidence : JSON.stringify(evidence);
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
router.post('/extract', requireAuth, requireVerifiedDoctor, async (req, res) => {
  const started = performance.now();
  res.set('Cache-Control', 'no-store');
  const { transcript = '', patient_id, hospital_id, consultation_id } = req.body ?? {};
  const { db } = req.app.locals;

  if (typeof transcript !== 'string' || !transcript.trim()) {
    return res.status(400).json({ error: 'Transcript text is required for extraction' });
  }
  if (transcript.length > MAX_CLINICAL_TRANSCRIPT_CHARS) {
    return res.status(413).json({
      error: `Transcript exceeds the ${MAX_CLINICAL_TRANSCRIPT_CHARS} character extraction limit`
    });
  }
  if (patient_id !== undefined && patient_id !== null && typeof patient_id !== 'string') {
    return res.status(400).json({ error: 'patient_id must be a string when provided' });
  }
  if (typeof hospital_id !== 'string' || !hospital_id || !db.prepare('SELECT id FROM hospitals WHERE id = ?').get(hospital_id)) {
    return res.status(400).json({ error: 'A valid hospital_id is required for extraction' });
  }
  if (!checkDoctorHospitalAffiliation(db, req.doctorProfile.id, hospital_id)) {
    return res.status(403).json({ error: 'Doctor is not actively affiliated with this hospital' });
  }

  let selectedPatient = null;
  if (patient_id) {
    const patient = db.prepare(
      'SELECT id, full_name, patient_code, primary_hospital_id FROM patient_profiles WHERE id = ?'
    ).get(patient_id);
    if (!patient) return res.status(404).json({ error: 'Patient not found' });
    selectedPatient = patient;
    const hasLocalEncounter = db.prepare(
      'SELECT id FROM consultations WHERE patient_id = ? AND hospital_id = ? LIMIT 1'
    ).get(patient_id, hospital_id);
    const activeConsent = findActivePatientConsent(db, patient_id, hospital_id, req.doctorProfile.id);
    if (patient.primary_hospital_id !== hospital_id && !hasLocalEncounter && !activeConsent) {
      return res.status(403).json({ error: 'Patient is not accessible at this hospital' });
    }
  }

  let consultationDate = null;
  if (consultation_id !== undefined) {
    if (typeof consultation_id !== 'string' || !consultation_id) {
      return res.status(400).json({ error: 'consultation_id must be a non-empty string' });
    }
    const consultation = db.prepare(
      'SELECT id, doctor_id, patient_id, hospital_id, status, started_at FROM consultations WHERE id = ?'
    ).get(consultation_id);
    if (!consultation) return res.status(404).json({ error: 'Consultation not found' });
    if (
      consultation.doctor_id !== req.doctorProfile.id ||
      consultation.hospital_id !== hospital_id ||
      consultation.patient_id !== patient_id
    ) {
      return res.status(403).json({ error: 'Extraction context does not match the authorized consultation' });
    }
    if (consultation.status !== 'in_progress') {
      return res.status(409).json({ error: 'Extraction requires an active consultation' });
    }
    consultationDate = consultation.started_at;
  }

  let matcher;
  try {
    matcher = await req.app.locals.medicineCatalog.getMatcher();
  } catch {
    return res.status(503).json({ error: 'Medicine matching is temporarily unavailable; the transcript was not extracted' });
  }

  let clinicalExtraction;
  try {
    clinicalExtraction = extractClinicalDraft({ transcript, matcher, selectedPatient, consultationDate });
  } catch (error) {
    if (error instanceof RangeError) {
      return res.status(413).json({ error: error.message });
    }
    return res.status(500).json({ error: 'Clinical extraction could not process this transcript' });
  }

  clinicalExtraction.context = consultation_id && req.body.synthetic_context_consent === true
    ? { status: 'pending', reason: 'analysis_pending', suggestions: [] }
    : { status: 'local', reason: 'consent_not_granted', suggestions: [] };
  clinicalExtraction.elapsedMs = Math.round(performance.now() - started);
  const extractedItems = toLegacyExtractionItems(clinicalExtraction);
  const activeItems = extractedItems.filter((item) => item.intent === 'current_prescription');
  const { allergyWarnings, safetyNotice } = evaluateAllergyConflicts(db, patient_id, activeItems);

  return res.json({
    extractedItems,
    clinicalExtraction,
    allergyWarnings,
    safetyNotice,
    requiresManualReview: true,
    disclaimer: `Extracted suggestions are assistive only. The consulting doctor must verify all medicine names, doses, and directions. ${INCOMPLETE_CATALOG_SAFETY_NOTICE}`
  });
});

router.post('/extract/context', requireAuth, requireVerifiedDoctor, async (req, res) => {
  const { transcript, patient_id, hospital_id, consultation_id } = req.body ?? {};
  const { db } = req.app.locals;
  if (req.body?.synthetic_context_consent !== true) {
    return res.status(403).json({ error: 'Explicit Gemini context consent is required' });
  }
  if (typeof transcript !== 'string' || !transcript.trim()) {
    return res.status(400).json({ error: 'Transcript text is required for context analysis' });
  }
  if (transcript.length > MAX_CLINICAL_TRANSCRIPT_CHARS) {
    return res.status(413).json({
      error: `Transcript exceeds the ${MAX_CLINICAL_TRANSCRIPT_CHARS} character analysis limit`
    });
  }
  if (typeof hospital_id !== 'string' || !hospital_id ||
      typeof patient_id !== 'string' || !patient_id ||
      typeof consultation_id !== 'string' || !consultation_id) {
    return res.status(400).json({ error: 'An authorized consultation, patient, and hospital are required' });
  }
  if (!db.prepare('SELECT id FROM hospitals WHERE id = ?').get(hospital_id) ||
      !checkDoctorHospitalAffiliation(db, req.doctorProfile.id, hospital_id)) {
    return res.status(403).json({ error: 'Doctor is not authorized for this hospital' });
  }
  const patient = db.prepare(
    'SELECT id, full_name, patient_code, primary_hospital_id FROM patient_profiles WHERE id = ?'
  ).get(patient_id);
  if (!patient) return res.status(404).json({ error: 'Patient not found' });
  const consultation = db.prepare(
    'SELECT id, doctor_id, patient_id, hospital_id, status, started_at FROM consultations WHERE id = ?'
  ).get(consultation_id);
  if (!consultation) return res.status(404).json({ error: 'Consultation not found' });
  if (consultation.doctor_id !== req.doctorProfile.id ||
      consultation.patient_id !== patient_id ||
      consultation.hospital_id !== hospital_id) {
    return res.status(403).json({ error: 'Context analysis does not match the authorized consultation' });
  }
  if (consultation.status !== 'in_progress') {
    return res.status(409).json({ error: 'Context analysis requires an active consultation' });
  }
  const hasLocalEncounter = db.prepare(
    'SELECT id FROM consultations WHERE patient_id = ? AND hospital_id = ? LIMIT 1'
  ).get(patient_id, hospital_id);
  const activeConsent = findActivePatientConsent(db, patient_id, hospital_id, req.doctorProfile.id);
  if (patient.primary_hospital_id !== hospital_id && !hasLocalEncounter && !activeConsent) {
    return res.status(403).json({ error: 'Patient is not accessible at this hospital' });
  }

  try {
    const matcher = await req.app.locals.medicineCatalog.getMatcher();
    const clinicalExtraction = extractClinicalDraft({
      transcript,
      matcher,
      selectedPatient: patient,
      consultationDate: consultation.started_at
    });
    await addContext(
      clinicalExtraction,
      req.app.locals.config.geminiApiKey,
      req.app.locals.contextRequest
    );
    return res.json({ clinicalExtraction });
  } catch {
    return res.status(503).json({ error: 'Context analysis is temporarily unavailable' });
  }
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
    extraction_review,
    clinical_extraction,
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
  if (typeof transcript_text !== 'string') {
    return res.status(400).json({ error: 'transcript_text must be a string' });
  }
  if (transcript_text.length > MAX_CLINICAL_TRANSCRIPT_CHARS) {
    return res.status(413).json({
      error: `Transcript exceeds the ${MAX_CLINICAL_TRANSCRIPT_CHARS} character limit`
    });
  }
  const itemError = validatePrescriptionItems(items);
  if (itemError) return res.status(400).json({ error: itemError });
  const extractionReviewValidation = validateExtractionReview(
    extraction_review,
    JSON.stringify({
      status: items.some((item) => item?.review_status === 'proposed') ? 'needs_review' : 'not_applicable',
      unresolvedIssues: [],
      resolvedIssues: [],
      identityMismatchAcknowledged: false
    })
  );
  if (extractionReviewValidation.error) {
    return res.status(400).json({ error: extractionReviewValidation.error });
  }
  const clinicalExtractionValidation = validateClinicalExtraction(clinical_extraction);
  if (clinicalExtractionValidation.error) {
    return res.status(400).json({ error: clinicalExtractionValidation.error });
  }
  const extractionReviewState = JSON.parse(extractionReviewValidation.serialized);
  const clinicalExtractionState = JSON.parse(clinicalExtractionValidation.serialized);
  if (
    clinicalExtractionState.schemaVersion === 1 &&
    clinicalExtractionState.originalTranscript !== transcript_text
  ) {
    return res.status(409).json({
      error: 'Clinical extraction evidence does not match the saved transcript; analyze the current transcript again'
    });
  }
  if (
    items.some((item) => item.review_status === 'proposed') &&
    clinicalExtractionState.schemaVersion !== 1
  ) {
    return res.status(400).json({ error: 'Proposed medicine items require source-backed clinical extraction evidence' });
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
        status, speech_language, transcript_origin, transcript_text, extraction_review_json, clinical_extraction_json, general_advice, follow_up_date,
        safety_warnings_acknowledged, last_autosaved_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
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
      extractionReviewValidation.serialized,
      clinicalExtractionValidation.serialized,
      general_advice,
      follow_up_date,
      now,
      now,
      now
    );

    const insertItem = db.prepare(
      `INSERT INTO prescription_items (
        id, prescription_id, medicine_id, medicine_name, strength, dosage, frequency, duration, instructions,
        review_status, extraction_evidence_json, sort_order
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
          item.review_status || 'manual',
          getItemEvidenceJson(item),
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
  if (hasItems) {
    const itemError = validatePrescriptionItems(body.items);
    if (itemError) return res.status(400).json({ error: itemError });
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
  if (typeof nextTranscriptText !== 'string') {
    return res.status(400).json({ error: 'transcript_text must be a string' });
  }
  if (nextTranscriptText.length > MAX_CLINICAL_TRANSCRIPT_CHARS) {
    return res.status(413).json({
      error: `Transcript exceeds the ${MAX_CLINICAL_TRANSCRIPT_CHARS} character limit`
    });
  }
  if (!isValidSpeechLanguage(nextSpeechLanguage) || !TRANSCRIPT_ORIGINS.has(nextTranscriptOrigin)) {
    return res.status(400).json({ error: 'speech_language or transcript_origin is invalid' });
  }
  const extractionReviewValidation = validateExtractionReview(
    body.extraction_review,
    existing.extraction_review_json || '{}'
  );
  if (extractionReviewValidation.error) {
    return res.status(400).json({ error: extractionReviewValidation.error });
  }
  const clinicalExtractionValidation = validateClinicalExtraction(
    body.clinical_extraction,
    existing.clinical_extraction_json || '{}'
  );
  if (clinicalExtractionValidation.error) {
    return res.status(400).json({ error: clinicalExtractionValidation.error });
  }
  const clinicalExtractionState = JSON.parse(clinicalExtractionValidation.serialized);
  if (
    clinicalExtractionState.schemaVersion === 1 &&
    clinicalExtractionState.originalTranscript !== nextTranscriptText
  ) {
    return res.status(409).json({
      error: 'Clinical extraction evidence does not match the saved transcript; analyze the current transcript again'
    });
  }
  const extractionReviewState = JSON.parse(extractionReviewValidation.serialized);
  if (
    hasItems &&
    body.items.some((item) => item.review_status === 'proposed') &&
    clinicalExtractionState.schemaVersion !== 1
  ) {
    return res.status(400).json({ error: 'Proposed medicine items require source-backed clinical extraction evidence' });
  }

  const now = new Date().toISOString();

  db.transaction(() => {
    db.prepare(
      `UPDATE prescriptions
       SET general_advice = ?,
           follow_up_date = ?,
           transcript_text = ?,
           extraction_review_json = ?,
           clinical_extraction_json = ?,
           speech_language = ?,
           transcript_origin = ?,
           last_autosaved_at = ?,
           updated_at = ?
       WHERE id = ?`
    ).run(
      nextGeneralAdvice,
      nextFollowUpDate,
      nextTranscriptText,
      extractionReviewValidation.serialized,
      clinicalExtractionValidation.serialized,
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
            id, prescription_id, medicine_id, medicine_name, strength, dosage, frequency, duration, instructions,
            review_status, extraction_evidence_json, sort_order
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
            item.review_status || 'manual',
            getItemEvidenceJson(item),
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
router.post('/:id/approve', requireAuth, requireVerifiedDoctor, async (req, res) => {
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

  let extractionReview;
  try {
    extractionReview = JSON.parse(rx.extraction_review_json || '{}');
  } catch {
    return res.status(409).json({
      error: 'Cannot approve because extraction review metadata is invalid',
      requiresExtractionReview: true
    });
  }
  const proposedItems = items.filter((item) => item.review_status === 'proposed');
  const unresolvedEvidence = [];
  const confirmedExtractedItems = [];
  let clinicalExtraction = {};
  let freshExtraction = null;
  try {
    clinicalExtraction = JSON.parse(rx.clinical_extraction_json || '{}');
  } catch {
    return res.status(409).json({
      error: 'Cannot approve because clinical extraction evidence is invalid',
      requiresExtractionReview: true
    });
  }

  if (clinicalExtraction.schemaVersion === 1) {
    if (clinicalExtraction.originalTranscript !== rx.transcript_text) {
      return res.status(409).json({
        error: 'The transcript changed after extraction. Analyze the current transcript before approval.',
        requiresExtractionReview: true,
        staleEvidence: true
      });
    }
    if (req.body?.review_confirmation !== true) {
      return res.status(400).json({
        error: 'Explicit clinician review confirmation is required before approving extracted suggestions',
        requiresExtractionReview: true
      });
    }
    if (extractionReview.unresolvedIssues?.length > 0) {
      return res.status(400).json({
        error: 'Review the inline extraction flags before approval',
        requiresExtractionReview: true,
        unresolvedIssues: extractionReview.unresolvedIssues || []
      });
    }

    let matcher;
    try {
      matcher = await req.app.locals.medicineCatalog.getMatcher();
    } catch {
      return res.status(503).json({
        error: 'Clinical evidence could not be revalidated; approval is unavailable',
        requiresExtractionReview: true
      });
    }
    const patient = db.prepare(
      'SELECT id, full_name, patient_code FROM patient_profiles WHERE id = ?'
    ).get(rx.patient_id);
    const consultationDate = db.prepare(
      'SELECT started_at FROM consultations WHERE id = ?'
    ).get(rx.consultation_id)?.started_at ?? null;
    try {
      freshExtraction = extractClinicalDraft({
        transcript: rx.transcript_text,
        matcher,
        selectedPatient: patient,
        consultationDate
      });
    } catch {
      return res.status(409).json({
        error: 'Clinical evidence could not be revalidated; analyze the transcript again',
        requiresExtractionReview: true
      });
    }

    const resolvedIssues = new Set(extractionReview.resolvedIssues || []);
    if (freshExtraction.issues.length && !resolvedIssues.has('clinical_extraction_issues')) {
      return res.status(400).json({
        error: 'Review and resolve the extraction flags before approval',
        requiresExtractionReview: true,
        unresolvedIssues: freshExtraction.issues.map((issue) => issue.code)
      });
    }
    if (
      freshExtraction.patientIdentity.mismatch &&
      (!extractionReview.identityMismatchAcknowledged ||
        !resolvedIssues.has('patient_identity_mismatch'))
    ) {
      return res.status(400).json({
        error: 'The dictated patient identity mismatch requires explicit acknowledgment',
        requiresExtractionReview: true,
        unresolvedIssues: ['patient_identity_mismatch']
      });
    }
    const unresolvedClinicalFields = Object.entries(freshExtraction.fields)
      .filter(([, proposal]) => ['conflicting', 'ambiguous'].includes(proposal.status))
      .map(([field]) => `clinical_field_conflict_${field}`)
      .filter((issue) => !resolvedIssues.has(issue));
    if (unresolvedClinicalFields.length) {
      return res.status(400).json({
        error: 'Resolve conflicting clinical fields before approval',
        requiresExtractionReview: true,
        unresolvedIssues: unresolvedClinicalFields
      });
    }
    const unresolvedAllergies = freshExtraction.reportedAllergies
      .map((_, index) => `reported_allergy_${index}`)
      .filter((issue) => !resolvedIssues.has(issue));
    if (unresolvedAllergies.length) {
      return res.status(400).json({
        error: 'Review dictated allergy statements before approval',
        requiresExtractionReview: true,
        unresolvedIssues: unresolvedAllergies
      });
    }

    const extractedByKey = new Map(freshExtraction.medicines.map((item) => [item.key, item]));
    for (const item of items) {
      let evidence;
      try {
        evidence = JSON.parse(item.extraction_evidence_json || '{}');
      } catch {
        unresolvedEvidence.push('invalid_extraction_evidence');
        continue;
      }
      if (evidence.source !== 'clinical-extractor') {
        if (item.review_status === 'proposed') unresolvedEvidence.push('unverifiable_proposed_item');
        continue;
      }

      const sourceMention = extractedByKey.get(evidence.sourceMedicineKey);
      if (sourceMention && sourceMention.intent !== 'current_prescription') {
        const supported = sourceMention.intent === 'unspecified' &&
          sourceMention.resolution.status === 'matched' && !sourceMention.resolution.confirmationRequired &&
          ['frequency','instructions','dosage','duration'].some(field =>
            ['explicit','corrected'].includes(sourceMention.fields[field].status));
        if (!supported) unresolvedEvidence.push('unsupported_prescribing_intent');
      }
      if (
        evidence.stale === true ||
        evidence.sourceTranscript !== rx.transcript_text ||
        !sourceMention ||
        evidence.originalName !== sourceMention.originalName ||
        JSON.stringify(evidence.originalEvidence) !== JSON.stringify(sourceMention.evidence)
      ) {
        unresolvedEvidence.push('stale_extraction_evidence');
        continue;
      }
      if (Array.isArray(evidence.unresolvedIssues) && evidence.unresolvedIssues.length) {
        unresolvedEvidence.push(...evidence.unresolvedIssues);
      }
      const currentNameResolution = matcher.matchName(item.medicine_name || '');
      const selectedCandidateMatches = evidence.selectedCandidate &&
        currentNameResolution.candidates.some((candidate) =>
          candidate.canonicalName === evidence.selectedCandidate.canonicalName &&
          candidate.sourceRecordId === evidence.selectedCandidate.sourceRecordId &&
          (candidate.terminologyId || null) === (evidence.selectedCandidate.terminologyId || null) &&
          (candidate.legacyMedicineId || null) === (item.medicine_id || null)
        );
      const originalNameAccepted = evidence.originalNameAccepted === true &&
        item.medicine_name === sourceMention.originalName;
      if (evidence.selectedCandidate && !selectedCandidateMatches) {
        unresolvedEvidence.push('medicine_candidate_mismatch');
      }
      if (
        sourceMention.requiresMedicineSelection &&
        !selectedCandidateMatches &&
        !originalNameAccepted
      ) {
        unresolvedEvidence.push('medicine_name_unresolved');
      }
      if (item.medicine_name !== sourceMention.originalName && !selectedCandidateMatches) {
        unresolvedEvidence.push('medicine_name_unresolved');
      }
      if (
        item.medicine_id &&
        !currentNameResolution.candidates.some((candidate) =>
          candidate.legacyMedicineId === item.medicine_id
        )
      ) {
        unresolvedEvidence.push('medicine_identity_mismatch');
      }
      for (const field of ['strength', 'dosage', 'frequency', 'duration', 'instructions']) {
        if (
          ['conflicting', 'ambiguous'].includes(sourceMention.fields[field].status) &&
          !item[field]?.trim()
        ) {
          unresolvedEvidence.push(`field:${field}`);
        }
      }
      confirmedExtractedItems.push(item);
    }
  } else if (proposedItems.length > 0) {
    unresolvedEvidence.push('unverifiable_proposed_item');
  }

  for (const item of items) {
    try {
      const evidence = JSON.parse(item.extraction_evidence_json || '{}');
      if (Array.isArray(evidence.unresolvedIssues) && evidence.unresolvedIssues.length > 0) {
        unresolvedEvidence.push(...evidence.unresolvedIssues);
      }
    } catch {
      unresolvedEvidence.push('invalid_extraction_evidence');
    }
  }
  const unresolvedReviewIssues = [
    ...(Array.isArray(extractionReview.unresolvedIssues) ? extractionReview.unresolvedIssues : []),
    ...unresolvedEvidence
  ];
  if (unresolvedReviewIssues.length > 0) {
    return res.status(400).json({
      error: 'Cannot approve while extracted items or clinical conflicts remain unresolved',
      requiresExtractionReview: true,
      unresolvedIssues: [...new Set(unresolvedReviewIssues)],
      proposedItemCount: proposedItems.length
    });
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
    const confirmItem = db.prepare(`
      UPDATE prescription_items
      SET review_status = 'confirmed', extraction_evidence_json = ?
      WHERE id = ? AND prescription_id = ?
    `);
    for (const item of confirmedExtractedItems) {
      const evidence = JSON.parse(item.extraction_evidence_json || '{}');
      confirmItem.run(
        JSON.stringify({ ...evidence, reviewConfirmed: true }),
        item.id,
        rx.id
      );
    }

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
