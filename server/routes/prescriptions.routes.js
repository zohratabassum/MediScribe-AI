import { Router } from 'express';
import crypto from 'node:crypto';
import { requireAuth, requireVerifiedDoctor, checkDoctorHospitalAffiliation } from '../middleware/auth.js';

const router = Router();

/**
 * Helper to match spoken dosage in transcript.
 * Conservative rule matching; only extracts if explicitly dictated.
 * Never infers quantity from the dosage form.
 * Returns null if not explicitly detected.
 */
function extractDosage(text) {
  const match = text.match(/(\d+(?:\.\d+)?)\s*(tablets?|tabs?|capsules?|caps?|puffs?|drops?|teaspoons?|tsp|ml)\b/i);
  if (match) {
    const qty = match[1];
    let unit = match[2].toLowerCase();
    if (unit.startsWith('tab')) unit = Number(qty) > 1 ? 'tablets' : 'tablet';
    else if (unit.startsWith('cap')) unit = Number(qty) > 1 ? 'capsules' : 'capsule';
    else if (unit.startsWith('puff')) unit = Number(qty) > 1 ? 'puffs' : 'puff';
    else if (unit.startsWith('drop')) unit = Number(qty) > 1 ? 'drops' : 'drop';
    else if (unit.startsWith('tsp') || unit.startsWith('teaspoon')) unit = Number(qty) > 1 ? 'teaspoons' : 'teaspoon';
    return `${qty} ${unit}`;
  }
  return null;
}

/**
 * Helper to match spoken frequency in transcript.
 * Conservative rule matching; never fabricates a frequency without evidence.
 * Returns null if not explicitly detected.
 */
function extractFrequency(text) {
  const lower = text.toLowerCase();
  if (lower.includes('twice daily') || lower.includes('two times') || lower.includes('1-0-1') || lower.includes('bd') || lower.includes('subah shaam') || lower.includes('दिन में दो बार') || lower.includes('belagge mattu raatri')) {
    return 'Twice daily (1-0-1)';
  }
  if (lower.includes('three times') || lower.includes('1-1-1') || lower.includes('tds') || lower.includes('subah dopahar shaam') || lower.includes('दिन में तीन बार')) {
    return 'Three times daily (1-1-1)';
  }
  if (lower.includes('once daily') || lower.includes('once a day') || lower.includes('1-0-0') || lower.includes('od') || lower.includes('ek baar') || lower.includes('din me ek bar') || lower.includes('ondhu sala')) {
    return 'Once daily (1-0-0)';
  }
  if (lower.includes('sos') || lower.includes('as needed') || lower.includes('jab zaroorat ho') || lower.includes('aavashyakategondu')) {
    return 'SOS (as needed)';
  }
  return null;
}

/**
 * Helper to match spoken duration in transcript.
 * Returns null if not explicitly detected.
 */
function extractDuration(text) {
  const match = text.match(/(\d+)\s*(days?|weeks?|din|dina|दिन|ವಾರ)/i);
  if (match) {
    const num = match[1];
    const unit = match[2].toLowerCase();
    if (unit.startsWith('week') || unit.includes('ವಾರ')) {
      return `${num} week${num > 1 ? 's' : ''}`;
    }
    return `${num} days`;
  }
  return null;
}

/**
 * Helper to match spoken instructions in transcript.
 * Returns empty/null if not detected.
 */
function extractInstructions(text) {
  const lower = text.toLowerCase();
  if (lower.includes('after food') || lower.includes('after meals') || lower.includes('khane ke baad') || lower.includes('ootada nantara') || lower.includes('खाने के बाद') || lower.includes('ಊಟದ ನಂತರ')) {
    return 'After food';
  }
  if (lower.includes('before food') || lower.includes('empty stomach') || lower.includes('khane se pehle') || lower.includes('ootakkinta modalu') || lower.includes('खाने से पहले')) {
    return 'Before food / Empty stomach';
  }
  return '';
}

/**
 * POST /api/prescriptions/extract
 * Assumes a consultation transcript and checks against the medicines catalog.
 * Performs a conservative allergy-record check against patient profile.
 * Explicitly marks fields for mandatory manual doctor review.
 */
router.post('/extract', requireAuth, requireVerifiedDoctor, (req, res) => {
  const { transcript = '', patient_id } = req.body ?? {};
  const { db } = req.app.locals;

  if (!transcript.trim()) {
    return res.status(400).json({ error: 'Transcript text is required for extraction' });
  }

  // Load patient allergy records for conservative safety check
  let patientAllergies = [];
  if (patient_id) {
    const patient = db.prepare('SELECT allergies_json FROM patient_profiles WHERE id = ?').get(patient_id);
    if (patient?.allergies_json) {
      try {
        patientAllergies = JSON.parse(patient.allergies_json);
      } catch (_) {
        patientAllergies = [];
      }
    }
  }

  // Retrieve all reference medicines
  const allMeds = db.prepare(
    `SELECT id, generic_name, brand_names_json, active_ingredients, common_strengths_json, dosage_form, warnings, keywords
     FROM medicines`
  ).all();

  const lowerTranscript = transcript.toLowerCase();
  const matchedMedicines = [];
  const allergyWarnings = [];

  for (const med of allMeds) {
    let brandNames = [];
    try {
      brandNames = JSON.parse(med.brand_names_json);
    } catch (_) {
      brandNames = [];
    }

    // Check if generic name, brands, or keywords appear in transcript
    const nameMatches = lowerTranscript.includes(med.generic_name.toLowerCase().split(' ')[0]);
    const brandMatches = brandNames.some((b) => lowerTranscript.includes(b.toLowerCase().split(' ')[0]));
    const keywordMatches = med.keywords ? med.keywords.split(' ').some((k) => k.length > 3 && lowerTranscript.includes(k.toLowerCase())) : false;

    if (nameMatches || brandMatches || keywordMatches) {
      // Pick common strength
      let defaultStrength = '';
      try {
        const strengths = JSON.parse(med.common_strengths_json);
        defaultStrength = strengths[0] || '';
      } catch (_) {}

      // Search if a specific strength number was mentioned nearby
      const strengthMatch = transcript.match(new RegExp(`(\\d+\\s*(?:mg|mcg|g))`, 'i'));
      const strength = strengthMatch ? strengthMatch[1] : defaultStrength || null;

      const detectedDosage = extractDosage(transcript);
      const detectedFreq = extractFrequency(transcript);
      const detectedDuration = extractDuration(transcript);
      const detectedInstructions = extractInstructions(transcript);

      const missingFields = [];
      if (!strength) missingFields.push('strength');
      if (!detectedDosage) missingFields.push('dosage');
      if (!detectedFreq) missingFields.push('frequency');
      if (!detectedDuration) missingFields.push('duration');

      matchedMedicines.push({
        medicine_id: med.id,
        medicine_name: `${med.generic_name}${brandNames.length > 0 ? ` (${brandNames[0]})` : ''}`,
        strength: strength || '',
        dosage: detectedDosage || '',
        frequency: detectedFreq || '',
        duration: detectedDuration || '',
        instructions: detectedInstructions || '',
        needsReview: missingFields.length > 0,
        missingFields
      });

      // Conservative allergy comparison
      for (const allergy of patientAllergies) {
        const algLower = allergy.toLowerCase();
        if (
          med.active_ingredients.toLowerCase().includes(algLower) ||
          med.generic_name.toLowerCase().includes(algLower) ||
          (algLower.includes('penicillin') && med.active_ingredients.toLowerCase().includes('penicillin')) ||
          (algLower.includes('sulfa') && med.active_ingredients.toLowerCase().includes('sulfa'))
        ) {
          allergyWarnings.push({
            medicine_name: med.generic_name,
            allergy_term: allergy,
            warning: `Allergy Record Match: Patient is recorded as allergic to ${allergy}. Review ${med.generic_name} carefully before prescribing.`
          });
        }
      }
    }
  }

  return res.json({
    extractedItems: matchedMedicines,
    allergyWarnings,
    requiresManualReview: true,
    disclaimer: 'Extracted suggestions are assistive only. The consulting doctor must verify all medicine names, doses, and directions.'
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
    transcript_text = '',
    general_advice = '',
    follow_up_date = null,
    items = []
  } = req.body ?? {};

  const { db } = req.app.locals;

  if (!consultation_id || !hospital_id || !patient_id) {
    return res.status(400).json({ error: 'consultation_id, hospital_id, and patient_id are required' });
  }

  // 1. Verify doctor affiliation at target hospital
  const affiliation = checkDoctorHospitalAffiliation(db, req.doctorProfile.id, hospital_id);
  if (!affiliation) {
    return res.status(403).json({ error: 'Doctor is not actively affiliated with this hospital' });
  }

  // 2. Verify consultation exists and belongs to this doctor & hospital
  const consultation = db.prepare(
    'SELECT id, doctor_id, hospital_id, patient_id FROM consultations WHERE id = ?'
  ).get(consultation_id);

  if (!consultation) {
    return res.status(404).json({ error: 'Consultation not found' });
  }
  if (consultation.doctor_id !== req.doctorProfile.id || consultation.hospital_id !== hospital_id) {
    return res.status(403).json({ error: 'Consultation does not match doctor or hospital authorization' });
  }

  const prescriptionId = crypto.randomUUID();
  const prescriptionNumber = `RX-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;
  const now = new Date().toISOString();

  // Insert draft in a transaction
  db.transaction(() => {
    db.prepare(
      `INSERT INTO prescriptions (
        id, prescription_number, consultation_id, hospital_id, doctor_id, patient_id,
        status, speech_language, transcript_text, general_advice, follow_up_date,
        safety_warnings_acknowledged, last_autosaved_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, 0, ?, ?, ?)`
    ).run(
      prescriptionId,
      prescriptionNumber,
      consultation_id,
      hospital_id,
      req.doctorProfile.id,
      patient_id,
      speech_language,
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

  return res.status(201).json({ prescription, items: prescriptionItems });
});

/**
 * PUT /api/prescriptions/:id
 * Updates an editable draft prescription and its medicine items.
 * Rejects modifications if already approved (locking clinical records).
 */
router.put('/:id', requireAuth, requireVerifiedDoctor, (req, res) => {
  const { general_advice, follow_up_date, transcript_text, items = [] } = req.body ?? {};
  const { db } = req.app.locals;

  const existing = db.prepare('SELECT * FROM prescriptions WHERE id = ?').get(req.params.id);
  if (!existing) {
    return res.status(404).json({ error: 'Prescription not found' });
  }

  if (existing.doctor_id !== req.doctorProfile.id) {
    return res.status(403).json({ error: 'Only the prescribing doctor can update this draft' });
  }

  // Prevent modifying finalized/approved prescriptions
  if (existing.status === 'approved') {
    return res.status(409).json({ error: 'Approved prescriptions are locked and cannot be edited' });
  }

  const now = new Date().toISOString();

  db.transaction(() => {
    db.prepare(
      `UPDATE prescriptions
       SET general_advice = ?,
           follow_up_date = ?,
           transcript_text = COALESCE(?, transcript_text),
           last_autosaved_at = ?,
           updated_at = ?
       WHERE id = ?`
    ).run(general_advice ?? existing.general_advice, follow_up_date, transcript_text, now, now, req.params.id);

    // Replace items
    db.prepare('DELETE FROM prescription_items WHERE prescription_id = ?').run(req.params.id);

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

    db.prepare(
      `INSERT INTO audit_logs (id, actor_user_id, actor_role, action, entity_type, entity_id, hospital_id, metadata_json, created_at)
       VALUES (?, ?, 'doctor', 'PRESCRIPTION_DRAFT_UPDATED', 'prescription', ?, ?, '{}', ?)`
    ).run(crypto.randomUUID(), req.user.id, req.params.id, existing.hospital_id, now);
  })();

  const updated = db.prepare('SELECT * FROM prescriptions WHERE id = ?').get(req.params.id);
  const updatedItems = db.prepare('SELECT * FROM prescription_items WHERE prescription_id = ? ORDER BY sort_order ASC').all(req.params.id);

  return res.json({ prescription: updated, items: updatedItems });
});

/**
 * POST /api/prescriptions/:id/approve
 * Mandatory doctor sign-off: Validates items, locks the prescription,
 * marks consultation completed, and records append-only audit trail.
 */
router.post('/:id/approve', requireAuth, requireVerifiedDoctor, (req, res) => {
  const { db } = req.app.locals;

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

    // 3. Append-only audit log
    db.prepare(
      `INSERT INTO audit_logs (id, actor_user_id, actor_role, action, entity_type, entity_id, hospital_id, metadata_json, created_at)
       VALUES (?, ?, 'doctor', 'PRESCRIPTION_APPROVED', 'prescription', ?, ?, ?, ?)`
    ).run(
      crypto.randomUUID(),
      req.user.id,
      rx.id,
      rx.hospital_id,
      JSON.stringify({ itemCount: items.length, prescriptionNumber: rx.prescription_number }),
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

  // Authorization check:
  // - Doctors: must be the prescribing doctor or actively affiliated with the hospital
  // - Patients: must be the patient to whom the prescription belongs
  // - Hospital Admin: must be the admin of the hospital where the prescription was created
  if (req.user.role === 'doctor') {
    const docProfile = db.prepare('SELECT id FROM doctor_profiles WHERE user_id = ?').get(req.user.id);
    if (!docProfile || (docProfile.id !== rx.doctor_id && !checkDoctorHospitalAffiliation(db, docProfile.id, rx.hospital_id))) {
      return res.status(403).json({ error: 'Access denied: You are not authorized to view this prescription' });
    }
  } else if (req.user.role === 'patient') {
    const patProfile = db.prepare('SELECT id FROM patient_profiles WHERE user_id = ?').get(req.user.id);
    if (!patProfile || patProfile.id !== rx.patient_id) {
      return res.status(403).json({ error: 'Access denied: You are not authorized to view this prescription' });
    }
  } else if (req.user.role === 'hospital_admin') {
    const hosp = db.prepare('SELECT id FROM hospitals WHERE id = ? AND admin_user_id = ?').get(rx.hospital_id, req.user.id);
    if (!hosp) {
      return res.status(403).json({ error: 'Access denied to this hospital record' });
    }
  }

  const items = db.prepare('SELECT * FROM prescription_items WHERE prescription_id = ? ORDER BY sort_order ASC').all(rx.id);
  const hospital = db.prepare('SELECT id, name, registration_number, address, city, state, phone, default_print_header FROM hospitals WHERE id = ?').get(rx.hospital_id);
  const patient = db.prepare('SELECT id, patient_code, full_name, date_of_birth, gender, blood_group, allergies_json, chronic_conditions_json FROM patient_profiles WHERE id = ?').get(rx.patient_id);
  const doctor = db.prepare(
    `SELECT u.full_name, dp.medical_reg_number, dp.specialization, dp.qualification
     FROM doctor_profiles dp
     JOIN users u ON u.id = dp.user_id
     WHERE dp.id = ?`
  ).get(rx.doctor_id);

  return res.json({ prescription: rx, items, hospital, patient, doctor });
});

/**
 * GET /api/prescriptions/consultation/:consultationId
 * Retrieves existing prescription draft or approved record for a consultation.
 */
router.get('/consultation/:consultationId', requireAuth, (req, res) => {
  const { db } = req.app.locals;
  const rx = db.prepare('SELECT * FROM prescriptions WHERE consultation_id = ?').get(req.params.consultationId);
  if (!rx) {
    return res.json({ prescription: null, items: [] });
  }

  const items = db.prepare('SELECT * FROM prescription_items WHERE prescription_id = ? ORDER BY sort_order ASC').all(rx.id);
  return res.json({ prescription: rx, items });
});

export default router;
