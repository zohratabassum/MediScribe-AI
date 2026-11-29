import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { loadConfig } from '../config/env.js';
import { openDatabase } from './connection.js';

function hashPassword(plainText) {
  return bcrypt.hashSync(plainText, 10);
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/**
 * Seeds clearly labeled synthetic [DEMO] organizations, users, consultations,
 * prescriptions, consents, and traceable medicine reference records.
 * Safe to call repeatedly: skips seeding if hospitals already exist.
 */
export function seedDatabase(db) {
  const existing = db.prepare('SELECT COUNT(*) AS count FROM hospitals').get();
  if (existing.count > 0) {
    return { seeded: false, reason: 'Database already contains data' };
  }

  const now = new Date().toISOString();
  const verificationDate = '2026-11-27';

  // Fixed deterministic UUIDs for repeatable synthetic demo records
  const ids = {
    admin1: '00000000-0000-4000-8000-000000000101',
    admin2: '00000000-0000-4000-8000-000000000102',
    docUser1: '00000000-0000-4000-8000-000000000201',
    docUser2: '00000000-0000-4000-8000-000000000202',
    patUser1: '00000000-0000-4000-8000-000000000301',
    patUser2: '00000000-0000-4000-8000-000000000302',
    hospital1: '00000000-0000-4000-8000-000000000401',
    hospital2: '00000000-0000-4000-8000-000000000402',
    docProfile1: '00000000-0000-4000-8000-000000000501',
    docProfile2: '00000000-0000-4000-8000-000000000502',
    patProfile1: '00000000-0000-4000-8000-000000000601',
    patProfile2: '00000000-0000-4000-8000-000000000602',
    patProfile3: '00000000-0000-4000-8000-000000000603',
    consult1: '00000000-0000-4000-8000-000000000701',
    rx1: '00000000-0000-4000-8000-000000000801'
  };

  const medicines = [
    {
      id: '10000000-0000-4000-8000-000000000001',
      generic_name: 'Paracetamol (Acetaminophen)',
      brand_names_json: JSON.stringify(['Dolo 650', 'Crocin', 'Calpol']),
      active_ingredients: 'Acetaminophen (Paracetamol)',
      common_strengths_json: JSON.stringify(['500 mg', '650 mg', '125 mg/5 mL']),
      dosage_form: 'Tablet / Oral Suspension',
      side_effects: 'Nausea, skin rash, hypersensitivity reactions (rare); hepatotoxicity in overdose.',
      contraindications: 'Hypersensitivity to acetaminophen/paracetamol; severe hepatic impairment or active severe liver disease.',
      warnings: 'Do not exceed maximum daily adult dose (4 g/day). Account for all combination medicines containing paracetamol. Use caution in chronic alcohol use or malnutrition.',
      keywords: 'paracetamol acetaminophen dolo crocin calpol fever pain',
      source_name: 'WHO Model List of Essential Medicines / DailyMed SPL',
      source_url: 'https://dailymed.nlm.nih.gov/dailymed/search.cfm?query=acetaminophen'
    },
    {
      id: '10000000-0000-4000-8000-000000000002',
      generic_name: 'Amoxicillin + Clavulanic Acid',
      brand_names_json: JSON.stringify(['Augmentin 625', 'Moxikind-CV']),
      active_ingredients: 'Amoxicillin, Clavulanate Potassium (Penicillin-class beta-lactam)',
      common_strengths_json: JSON.stringify(['625 mg (500/125 mg)', '375 mg (250/125 mg)']),
      dosage_form: 'Tablet',
      side_effects: 'Diarrhea, nausea, vomiting, mucocutaneous candidiasis, skin rash.',
      contraindications: 'Serious hypersensitivity (anaphylaxis) to penicillins or beta-lactam antibiotics; prior cholestatic jaundice or hepatic dysfunction with amoxicillin-clavulanate.',
      warnings: 'Discontinue immediately if allergic reaction occurs. Monitor for Clostridioides difficile-associated diarrhea and hepatic dysfunction.',
      keywords: 'amoxicillin clavulanate augmentin penicillin antibiotic infection',
      source_name: 'WHO Model List of Essential Medicines / DailyMed SPL',
      source_url: 'https://dailymed.nlm.nih.gov/dailymed/search.cfm?query=amoxicillin+clavulanate'
    },
    {
      id: '10000000-0000-4000-8000-000000000003',
      generic_name: 'Metformin Hydrochloride',
      brand_names_json: JSON.stringify(['Glycomet 500', 'Glucophage']),
      active_ingredients: 'Metformin Hydrochloride',
      common_strengths_json: JSON.stringify(['500 mg', '850 mg', '1000 mg']),
      dosage_form: 'Tablet',
      side_effects: 'Nausea, diarrhea, abdominal discomfort, metallic taste, decreased vitamin B12 levels with long-term therapy.',
      contraindications: 'Severe renal impairment (eGFR < 30 mL/min/1.73 m2); acute or chronic metabolic acidosis including diabetic ketoacidosis; hypersensitivity to metformin.',
      warnings: 'Rare risk of lactic acidosis. Assess renal function prior to initiation and periodically; temporarily hold around iodinated contrast procedures as clinically indicated.',
      keywords: 'metformin glycomet glucophage diabetes sugar blood glucose',
      source_name: 'WHO Model List of Essential Medicines / DailyMed SPL',
      source_url: 'https://dailymed.nlm.nih.gov/dailymed/search.cfm?query=metformin'
    },
    {
      id: '10000000-0000-4000-8000-000000000004',
      generic_name: 'Amlodipine Besylate',
      brand_names_json: JSON.stringify(['Amlong 5', 'Stamlo 5', 'Norvasc']),
      active_ingredients: 'Amlodipine Besylate',
      common_strengths_json: JSON.stringify(['2.5 mg', '5 mg', '10 mg']),
      dosage_form: 'Tablet',
      side_effects: 'Peripheral edema, dizziness, flushing, palpitations, fatigue.',
      contraindications: 'Known hypersensitivity to amlodipine.',
      warnings: 'Symptomatic hypotension may occur, particularly in severe aortic stenosis. Titrate slowly in patients with severe hepatic impairment.',
      keywords: 'amlodipine amlong stamlo norvasc blood pressure hypertension bp',
      source_name: 'WHO Model List of Essential Medicines / DailyMed SPL',
      source_url: 'https://dailymed.nlm.nih.gov/dailymed/search.cfm?query=amlodipine'
    },
    {
      id: '10000000-0000-4000-8000-000000000005',
      generic_name: 'Azithromycin',
      brand_names_json: JSON.stringify(['Azithral 500', 'Azee 500', 'Zithromax']),
      active_ingredients: 'Azithromycin',
      common_strengths_json: JSON.stringify(['250 mg', '500 mg']),
      dosage_form: 'Tablet',
      side_effects: 'Diarrhea, nausea, abdominal pain, headache.',
      contraindications: 'Hypersensitivity to azithromycin, erythromycin, or any macrolide antibiotic; history of cholestatic jaundice or hepatic dysfunction from prior azithromycin use.',
      warnings: 'May prolong QT interval (risk of torsades de pointes in susceptible patients). Monitor for hepatotoxicity and C. difficile-associated diarrhea.',
      keywords: 'azithromycin azithral azee zithromax macrolide throat cough antibiotic',
      source_name: 'WHO Model List of Essential Medicines / DailyMed SPL',
      source_url: 'https://dailymed.nlm.nih.gov/dailymed/search.cfm?query=azithromycin'
    },
    {
      id: '10000000-0000-4000-8000-000000000006',
      generic_name: 'Pantoprazole Sodium',
      brand_names_json: JSON.stringify(['Pan 40', 'Pantocid 40', 'Protonix']),
      active_ingredients: 'Pantoprazole Sodium',
      common_strengths_json: JSON.stringify(['20 mg', '40 mg']),
      dosage_form: 'Delayed-Release Tablet',
      side_effects: 'Headache, diarrhea, nausea, abdominal pain, flatulence.',
      contraindications: 'Known hypersensitivity to pantoprazole or substituted benzimidazoles; coadministration with rilpivirine-containing products.',
      warnings: 'Long-term proton pump inhibitor use is associated with hypomagnesemia, increased fracture risk, and vitamin B12 deficiency. Exclude gastric malignancy if alarm symptoms are present.',
      keywords: 'pantoprazole pan40 pan 40 pantocid acidity gastritis ppi',
      source_name: 'DailyMed SPL',
      source_url: 'https://dailymed.nlm.nih.gov/dailymed/search.cfm?query=pantoprazole'
    },
    {
      id: '10000000-0000-4000-8000-000000000007',
      generic_name: 'Salbutamol (Albuterol) Sulfate',
      brand_names_json: JSON.stringify(['Asthalin', 'Ventolin']),
      active_ingredients: 'Albuterol (Salbutamol) Sulfate',
      common_strengths_json: JSON.stringify(['100 mcg/actuation']),
      dosage_form: 'Metered-Dose Inhaler',
      side_effects: 'Fine skeletal muscle tremor, tachycardia, palpitations, nervousness, headache.',
      contraindications: 'Hypersensitivity to albuterol/salbutamol or inhaler excipients.',
      warnings: 'Discontinue if paradoxical bronchospasm occurs. Increasing need for rescue inhalations signals worsening asthma control. Use caution in cardiovascular disease.',
      keywords: 'salbutamol albuterol asthalin ventolin inhaler asthma wheezing',
      source_name: 'WHO Model List of Essential Medicines / DailyMed SPL',
      source_url: 'https://dailymed.nlm.nih.gov/dailymed/search.cfm?query=albuterol'
    },
    {
      id: '10000000-0000-4000-8000-000000000008',
      generic_name: 'Cetirizine Hydrochloride',
      brand_names_json: JSON.stringify(['Cetzine', 'Okacet', 'Zyrtec']),
      active_ingredients: 'Cetirizine Hydrochloride',
      common_strengths_json: JSON.stringify(['5 mg', '10 mg']),
      dosage_form: 'Tablet',
      side_effects: 'Somnolence/drowsiness, dry mouth, fatigue, headache.',
      contraindications: 'Known hypersensitivity to cetirizine, hydroxyzine, or levocetirizine.',
      warnings: 'May cause drowsiness; advise caution when driving or operating machinery and avoid alcohol or sedatives. Adjust dose in renal impairment.',
      keywords: 'cetirizine cetzine okacet zyrtec allergy cold sneeze antihistamine',
      source_name: 'WHO Model List of Essential Medicines / DailyMed SPL',
      source_url: 'https://dailymed.nlm.nih.gov/dailymed/search.cfm?query=cetirizine'
    },
    {
      id: '10000000-0000-4000-8000-000000000009',
      generic_name: 'Ibuprofen',
      brand_names_json: JSON.stringify(['Brufen 400', 'Advil']),
      active_ingredients: 'Ibuprofen (NSAID)',
      common_strengths_json: JSON.stringify(['200 mg', '400 mg']),
      dosage_form: 'Tablet',
      side_effects: 'Dyspepsia, nausea, GI ulceration/bleeding, dizziness, fluid retention.',
      contraindications: 'Hypersensitivity to ibuprofen, aspirin, or other NSAIDs; active GI bleeding or peptic ulcer; setting of CABG surgery.',
      warnings: 'NSAIDs carry cardiovascular thrombotic and serious GI bleeding risks; avoid in late pregnancy and use caution in renal impairment or dehydration.',
      keywords: 'ibuprofen brufen advil nsaid pain swelling inflammation',
      source_name: 'WHO Model List of Essential Medicines / DailyMed SPL',
      source_url: 'https://dailymed.nlm.nih.gov/dailymed/search.cfm?query=ibuprofen'
    },
    {
      id: '10000000-0000-4000-8000-000000000010',
      generic_name: 'Oral Rehydration Salts (ORS)',
      brand_names_json: JSON.stringify(['Electral', 'WHO-ORS']),
      active_ingredients: 'Sodium Chloride, Potassium Chloride, Trisodium Citrate, Glucose Anhydrous',
      common_strengths_json: JSON.stringify(['20.5 g sachet / 1 L water']),
      dosage_form: 'Oral Powder for Solution',
      side_effects: 'Mild nausea or vomiting if ingested too quickly; electrolyte imbalance if improperly diluted.',
      contraindications: 'Paralytic ileus, bowel obstruction, or intractable vomiting preventing oral intake.',
      warnings: 'Reconstitute strictly in the labeled volume of clean drinking water. Severe dehydration requires immediate intravenous rehydration.',
      keywords: 'ors electral rehydration dehydration diarrhea electrolytes',
      source_name: 'WHO Model List of Essential Medicines (23rd List)',
      source_url: 'https://list.essentialmeds.org/'
    }
  ];

  const runSeed = db.transaction(() => {
    const demoPassHash = hashPassword('DemoPass@2026');

    const insertUser = db.prepare(`
      INSERT INTO users (id, email, password_hash, full_name, phone, role, is_active, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?)
    `);

    insertUser.run(ids.admin1, 'admin.bengaluru@demo.mediscribe.local', demoPassHash, '[DEMO] Priya Nair (Admin)', '9000000101', 'hospital_admin', now);
    insertUser.run(ids.admin2, 'admin.janata@demo.mediscribe.local', demoPassHash, '[DEMO] Vikram Deshmukh (Admin)', '9000000102', 'hospital_admin', now);
    insertUser.run(ids.docUser1, 'dr.ananya@demo.mediscribe.local', demoPassHash, '[DEMO] Dr. Ananya Rao', '9000000201', 'doctor', now);
    insertUser.run(ids.docUser2, 'dr.kabir@demo.mediscribe.local', demoPassHash, '[DEMO] Dr. Kabir Mehta', '9000000202', 'doctor', now);
    insertUser.run(ids.patUser1, 'aarav.patient@demo.mediscribe.local', demoPassHash, '[DEMO] Aarav Sharma', '9000000301', 'patient', now);
    insertUser.run(ids.patUser2, 'lakshmi.patient@demo.mediscribe.local', demoPassHash, '[DEMO] Lakshmi Devi', '9000000302', 'patient', now);

    const insertHospital = db.prepare(`
      INSERT INTO hospitals (id, admin_user_id, name, registration_number, address, city, state, phone, default_print_header, is_demo, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
    `);

    insertHospital.run(
      ids.hospital1,
      ids.admin1,
      '[DEMO] Bengaluru Care Clinic',
      'DEMO-KA-BLR-1001',
      '12 MG Road, Indiranagar',
      'Bengaluru',
      'Karnataka',
      '080-4000-1001',
      '[DEMO] Bengaluru Care Clinic — Synthetic Hackathon Facility',
      now
    );
    insertHospital.run(
      ids.hospital2,
      ids.admin2,
      '[DEMO] Janata General Hospital',
      'DEMO-MH-PUN-2002',
      '45 FC Road, Shivajinagar',
      'Pune',
      'Maharashtra',
      '020-4000-2002',
      '[DEMO] Janata General Hospital — Synthetic Hackathon Facility',
      now
    );

    const insertDoctorProfile = db.prepare(`
      INSERT INTO doctor_profiles (id, user_id, medical_reg_number, specialization, qualification, verification_status, verified_by_user_id, verified_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    // Dr. Ananya is verified by manual demo verification; Dr. Kabir remains pending for demo approval testing
    insertDoctorProfile.run(ids.docProfile1, ids.docUser1, 'DEMO-KMC-45821', 'General Medicine', 'MBBS, MD', 'verified', ids.admin1, now);
    insertDoctorProfile.run(ids.docProfile2, ids.docUser2, 'DEMO-MMC-77319', 'Internal Medicine', 'MBBS', 'pending', null, null);

    const insertDocHospital = db.prepare(`
      INSERT INTO doctor_hospitals (id, doctor_id, hospital_id, department, affiliation_status, joined_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    insertDocHospital.run(crypto.randomUUID(), ids.docProfile1, ids.hospital1, 'Outpatient General Medicine', 'active', now);
    insertDocHospital.run(crypto.randomUUID(), ids.docProfile1, ids.hospital2, 'Visiting General Medicine', 'active', now);
    insertDocHospital.run(crypto.randomUUID(), ids.docProfile2, ids.hospital1, 'General OPD', 'pending', now);

    const insertPatient = db.prepare(`
      INSERT INTO patient_profiles (
        id, user_id, patient_code, full_name, phone, date_of_birth, gender, blood_group,
        allergies_json, chronic_conditions_json, emergency_contact_name, emergency_contact_phone,
        primary_hospital_id, created_by_user_id, account_status, claim_code_hash, claim_code_expires_at,
        is_demo, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    `);

    insertPatient.run(
      ids.patProfile1, ids.patUser1, 'DEMO-PAT-1001', '[DEMO] Aarav Sharma', '9000000301',
      '1990-05-14', 'Male', 'O+', JSON.stringify(['Penicillin']), JSON.stringify(['Hypertension']),
      '[DEMO] Meera Sharma', '9000000901', ids.hospital2, ids.patUser1, 'active', null, null, now, now
    );
    insertPatient.run(
      ids.patProfile2, ids.patUser2, 'DEMO-PAT-1002', '[DEMO] Lakshmi Devi', '9000000302',
      '1975-09-22', 'Female', 'B+', JSON.stringify(['Sulfa drugs']), JSON.stringify(['Type 2 Diabetes']),
      '[DEMO] Suresh Rao', '9000000902', ids.hospital1, ids.patUser2, 'active', null, null, now, now
    );
    // Unclaimed synthetic walk-in patient created by Dr. Ananya (demo claim code: CLAIM1003)
    insertPatient.run(
      ids.patProfile3, null, 'DEMO-PAT-1003', '[DEMO] Rohan Kulkarni (Unclaimed)', '9000000303',
      '1998-02-10', 'Male', 'A+', JSON.stringify([]), JSON.stringify(['Seasonal Asthma']),
      '[DEMO] Kavita Kulkarni', '9000000903', ids.hospital1, ids.docUser1, 'unclaimed',
      sha256('CLAIM1003'), '2027-12-31T23:59:59.000Z', now, now
    );

    const insertMedicine = db.prepare(`
      INSERT INTO medicines (
        id, generic_name, brand_names_json, active_ingredients, common_strengths_json,
        dosage_form, side_effects, contraindications, warnings, keywords,
        source_name, source_url, verification_date, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const med of medicines) {
      insertMedicine.run(
        med.id, med.generic_name, med.brand_names_json, med.active_ingredients,
        med.common_strengths_json, med.dosage_form, med.side_effects,
        med.contraindications, med.warnings, med.keywords,
        med.source_name, med.source_url, verificationDate, now
      );
    }

    // One completed consultation & approved prescription at Janata General Hospital for Aarav
    // (Demonstrates cross-hospital consent: Bengaluru Care Clinic cannot see this until Aarav grants consent)
    db.prepare(`
      INSERT INTO consultations (id, hospital_id, doctor_id, patient_id, status, chief_complaint, clinical_notes, diagnosis, started_at, completed_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?, ?, ?)
    `).run(
      ids.consult1, ids.hospital2, ids.docProfile1, ids.patProfile1,
      '[DEMO] Routine BP follow-up and mild fever',
      '[DEMO] BP 138/86 mmHg, Temp 100.2 F, chest clear.',
      '[DEMO] Essential hypertension (stable); viral fever',
      now, now, now, now
    );

    db.prepare(`
      INSERT INTO prescriptions (
        id, prescription_number, consultation_id, hospital_id, doctor_id, patient_id,
        status, speech_language, transcript_text, general_advice, follow_up_date,
        safety_warnings_acknowledged, client_draft_id, last_autosaved_at, approved_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'approved', 'en-IN', ?, ?, ?, 1, ?, ?, ?, ?, ?)
    `).run(
      ids.rx1, 'RX-DEMO-0001', ids.consult1, ids.hospital2, ids.docProfile1, ids.patProfile1,
      '[DEMO] Amlodipine 5 mg once daily morning, Paracetamol 650 mg SOS for fever after food.',
      '[DEMO] Low salt diet, adequate hydration, monitor BP twice weekly.',
      '2026-12-11', 'seed-rx-1', now, now, now, now
    );

    const insertItem = db.prepare(`
      INSERT INTO prescription_items (id, prescription_id, medicine_id, medicine_name, strength, dosage, frequency, duration, instructions, sort_order)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertItem.run(crypto.randomUUID(), ids.rx1, medicines[3].id, 'Amlodipine Besylate (Amlong 5)', '5 mg', '1 tablet', 'Once daily (1-0-0)', '30 days', 'Morning after breakfast', 1);
    insertItem.run(crypto.randomUUID(), ids.rx1, medicines[0].id, 'Paracetamol (Dolo 650)', '650 mg', '1 tablet', 'SOS (if fever > 100 F)', '3 days', 'After food', 2);

    db.prepare(`
      INSERT INTO audit_logs (id, actor_user_id, actor_role, action, entity_type, entity_id, hospital_id, metadata_json, created_at)
      VALUES (?, ?, 'hospital_admin', 'DEMO_SEED_INITIALIZED', 'system', 'seed', NULL, ?, ?)
    `).run(crypto.randomUUID(), ids.admin1, JSON.stringify({ demoMode: true }), now);
  });

  runSeed();
  return { seeded: true };
}

// Allow running directly via `npm run seed`
const isMain = process.argv[1] && process.argv[1].endsWith('seed.js');
if (isMain) {
  (async () => {
    const config = loadConfig();
    const db = await openDatabase(config.dbPath);
    const result = seedDatabase(db);
    console.log('[MediScribe Seed]', result);
    db.close();
  })();
}
