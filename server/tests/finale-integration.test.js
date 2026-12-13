import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp } from '../server.js';
import { extractClinicalDraft, toLegacyExtractionItems } from '../services/clinicalExtractor.js';
import { addContext } from '../services/contextExtraction.js';

async function startServer(custom = {}) {
  const { app, db, config } = await createApp({
    DB_PATH: ':memory:',
    DEMO_MODE: 'true',
    MEDICINE_CATALOG_AUTO_INIT: 'false',
    ...custom
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  return { server, port, db, config, baseUrl: `http://127.0.0.1:${port}`, app };
}

async function stopServer(server, db) {
  await new Promise((resolve) => server.close(resolve));
  db.close();
}

async function apiFetch(url, { method = 'GET', body, cookie } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (cookie) headers['Cookie'] = cookie;
  const res = await fetch(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const json = await res.json().catch(() => ({}));
  const setCookie = res.headers.get('set-cookie') ?? '';
  return { status: res.status, json, setCookie };
}

function extractCookie(setCookieHeader) {
  const match = setCookieHeader.match(/mediscribe_token=([^;]+)/);
  return match ? `mediscribe_token=${match[1]}` : '';
}

test('doctor speech preferences and provider consent persist in the profile', async (t) => {
  const { server, db, baseUrl } = await startServer();
  t.after(() => stopServer(server, db));
  const login = await apiFetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    body: { email: 'dr.ananya@demo.mediscribe.local', password: 'DemoPass@2026' }
  });
  assert.equal(login.status, 200);
  const cookie = extractCookie(login.setCookie);
  const preferences = {
    provider: 'sarvam',
    language: 'kn-IN',
    transcriptionMode: 'codemix',
    providerConsents: { browser: false, sarvam: true }
  };

  const saved = await apiFetch(`${baseUrl}/api/auth/speech-preferences`, {
    method: 'PUT',
    body: preferences,
    cookie
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.json.preferences, preferences);

  const restored = await apiFetch(`${baseUrl}/api/auth/me`, { cookie });
  assert.equal(restored.status, 200);
  assert.deepEqual(JSON.parse(restored.json.profile.speech_preferences_json), preferences);

  const invalid = await apiFetch(`${baseUrl}/api/auth/speech-preferences`, {
    method: 'PUT',
    body: { ...preferences, provider: 'gemini' },
    cookie
  });
  assert.equal(invalid.status, 400);
});

test('Finale P0: Extracts natural English, Hindi-English, Kannada-English, order-independent, correction, and incomplete inputs', async (t) => {
  const { server, db, app } = await startServer({
  MEDICINE_CATALOG_AUTO_INIT: 'true'
});
  t.after(() => stopServer(server, db));
  const matcher = await app.locals.medicineCatalog.getMatcher();

  // 1. English natural speech (no "prescribe" keyword)
  const d1 = extractClinicalDraft({
    transcript: 'Paracetamol 500 mg twice daily for three days after food; fever, headache, rest and hydration.',
    matcher
  });
  assert.equal(d1.medicines[0].intent, 'current_prescription');
  assert.equal(d1.medicines[0].activePrescriptionCandidate, true);
  assert.equal(d1.medicines[0].fields.strength.value, '500 mg');
  assert.equal(d1.medicines[0].fields.frequency.value, 'Twice daily');
  assert.equal(d1.medicines[0].fields.duration.value, '3 days');
  assert.equal(d1.medicines[0].fields.instructions.value, 'After food');
  assert.match(d1.fields.chief_complaint.value, /fever.*headache/i);
  assert.match(d1.fields.general_advice.value, /rest and hydration/i);
  assert.equal(d1.issues.some((i) => i.code === 'verify_prescribing_intent'), false);

  // 2. Hindi-English
  const d2 = extractClinicalDraft({
    transcript: 'Paracetamol 500 mg सुबह और शाम खाने के बाद 3 दिन तक.',
    matcher
  });
  assert.equal(d2.medicines[0].activePrescriptionCandidate, true);
  assert.equal(d2.medicines[0].fields.frequency.value, 'Twice daily');
  assert.equal(d2.medicines[0].fields.instructions.value, 'After food');
  assert.equal(d2.medicines[0].fields.duration.value, '3 days');

  // 3. Kannada-English
  const d3 = extractClinicalDraft({
    transcript: 'Paracetamol 500 mg ಬೆಳಿಗ್ಗೆ ಮತ್ತು ಸಂಜೆ ಊಟ ಆದಮೇಲೆ 3 ದಿನ.',
    matcher
  });
  assert.equal(d3.medicines[0].activePrescriptionCandidate, true);
  assert.equal(d3.medicines[0].fields.frequency.value, 'Twice daily');
  assert.equal(d3.medicines[0].fields.instructions.value, 'After food');
  assert.equal(d3.medicines[0].fields.duration.value, '3 days');

  // 4. Order-independent
  const d4 = extractClinicalDraft({
    transcript: 'For five days after dinner, one tablet of Cetirizine 10 mg.',
    matcher
  });
  assert.equal(d4.medicines[0].activePrescriptionCandidate, true);
  assert.equal(d4.medicines[0].fields.duration.value, '5 days');
  assert.equal(d4.medicines[0].fields.instructions.value, 'After dinner');
  assert.equal(d4.medicines[0].fields.dosage.value, '1 tablet');
  assert.equal(d4.medicines[0].fields.strength.value, '10 mg');

  // 5. Explicit correction
  const d5 = extractClinicalDraft({
    transcript: 'Paracetamol 650 mg, sorry, make that 500 mg.',
    matcher
  });
  assert.equal(d5.medicines[0].activePrescriptionCandidate, true);
  assert.equal(d5.medicines[0].fields.strength.status, 'corrected');
  assert.equal(d5.medicines[0].fields.strength.value, '500 mg');

  // 6. Incomplete instructions ("Prescribe paracetamol.")
  const d6 = extractClinicalDraft({
    transcript: 'Prescribe paracetamol.',
    matcher
  });
  assert.equal(d6.medicines[0].activePrescriptionCandidate, true);
  assert.equal(d6.medicines[0].fields.strength.status, 'missing');
  assert.equal(d6.medicines[0].fields.dosage.status, 'missing');
  assert.equal(d6.medicines[0].fields.frequency.status, 'missing');
  assert.equal(d6.medicines[0].fields.duration.status, 'missing');
  assert.equal(toLegacyExtractionItems(d6).length, 1);

  // 7. Natural conversation with speaker labels, allergy, ongoing med, advice, and follow-up
  const d7 = extractClinicalDraft({
    transcript: 'Doctor: What brings you in? Patient: I have fever and body pain since yesterday, and I am allergic to penicillin. I take Metformin 500 mg daily. Doctor: Take Paracetamol 500 mg twice daily for 3 days after food, drink plenty of water, and come back on 2026-12-20.',
    matcher
  });
  assert.equal(d7.fields.follow_up_date.value, '2026-12-20');
  assert.ok(!d7.fields.chief_complaint.value.includes('allergic'));
  assert.equal(d7.reportedAllergies.length, 1);
  const metformin = d7.medicines.find((m) => /metformin/i.test(m.originalName));
  const paracetamol = d7.medicines.find((m) => /paracetamol/i.test(m.originalName));
  assert.equal(metformin.activePrescriptionCandidate, false);
  assert.equal(paracetamol.activePrescriptionCandidate, true);
});

test('Finale P0: Gemini reconciliation supports prescribed_medicine, avoids false conflict on current_medicine, and populates diagnosis/follow_up_date', async (t) => {
  const { server, db, app } = await startServer();
  t.after(() => stopServer(server, db));
  const matcher = await app.locals.medicineCatalog.getMatcher();

  const transcript = 'Patient has fever. Diagnosis is acute viral fever. Give Paracetamol 500 mg twice daily for 3 days. Follow up 2026-12-28.';
  const draft = extractClinicalDraft({ transcript, matcher });

  const mockGemini = async () => Response.json({
    candidates: [{
      finishReason: 'STOP',
      content: {
        parts: [{
          text: JSON.stringify([
            { field: 'diagnosis', quote: 'acute viral fever' },
            { field: 'prescribed_medicine', quote: 'Give Paracetamol 500 mg twice daily for 3 days' },
            { field: 'follow_up_date', quote: '2026-12-28' }
          ])
        }]
      }
    }]
  });

  await addContext(draft, 'mock-key', mockGemini);
  assert.equal(draft.context.status, 'review');
  assert.equal(draft.fields.diagnosis.value, 'acute viral fever');
  assert.equal(draft.fields.follow_up_date.value, '2026-12-28');
  assert.equal(draft.medicines[0].activePrescriptionCandidate, true);
  assert.equal(draft.issues.some((i) => i.code === 'verify_non_current_medicine'), false);
});

test('Finale P2: Patient self-registration (new & walk-in claim) and Hospital Admin verify/register doctor workflows', async (t) => {
  const { server, db, baseUrl } = await startServer();
  t.after(() => stopServer(server, db));

  // 1. New patient registration
  const regRes = await apiFetch(`${baseUrl}/api/auth/register-patient`, {
    method: 'POST',
    body: {
      full_name: 'Synthetic Registered Patient',
      email: 'new.patient@demo.mediscribe.local',
      password: 'DemoPass@2026',
      phone: '9000000888',
      date_of_birth: '1995-03-15',
      gender: 'Female'
    }
  });
  assert.equal(regRes.status, 201);
  assert.equal(regRes.json.user.role, 'patient');
  assert.ok(regRes.json.profile.patient_code);

  // 2. Claim existing walk-in synthetic patient (CLAIM1003)
  const claimRes = await apiFetch(`${baseUrl}/api/auth/register-patient`, {
    method: 'POST',
    body: {
      full_name: '[DEMO] Rohan Kulkarni',
      email: 'rohan.claimed@demo.mediscribe.local',
      password: 'DemoPass@2026',
      claim_code: 'CLAIM1003'
    }
  });
  assert.equal(claimRes.status, 201);
  assert.equal(claimRes.json.profile.patient_code, 'DEMO-PAT-1003');
  assert.equal(claimRes.json.profile.account_status, 'active');

  // 3. Hospital Admin verifies pending doctor (Dr. Kabir Mehta, DEMO-MMC-77319) and registers a new doctor
  const adminLogin = await apiFetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    body: { email: 'admin.bengaluru@demo.mediscribe.local', password: 'DemoPass@2026' }
  });
  assert.equal(adminLogin.status, 200);
  const adminCookie = extractCookie(adminLogin.setCookie);

  const verifyKabir = await apiFetch(`${baseUrl}/api/hospital`, {
    method: 'POST',
    body: { action: 'verify_doctor', registration: 'DEMO-MMC-77319' },
    cookie: adminCookie
  });
  assert.equal(verifyKabir.status, 200);

  const registerDoc = await apiFetch(`${baseUrl}/api/hospital`, {
    method: 'POST',
    body: {
      action: 'register_doctor',
      full_name: 'Dr. Meera Iyer (Demo)',
      email: 'dr.meera@demo.mediscribe.local',
      password: 'DemoPass@2026',
      registration: 'DEMO-KMC-99102',
      specialization: 'Pediatrics',
      qualification: 'MBBS, MD'
    },
    cookie: adminCookie
  });
  assert.equal(registerDoc.status, 200);

  // New doctor can sign in and access their active hospital
  const docLogin = await apiFetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    body: { email: 'dr.meera@demo.mediscribe.local', password: 'DemoPass@2026' }
  });
  assert.equal(docLogin.status, 200);
  const docMe = await apiFetch(`${baseUrl}/api/auth/me`, { cookie: extractCookie(docLogin.setCookie) });
  assert.equal(docMe.json.profile.verification_status, 'verified');
  assert.equal(docMe.json.profile.affiliations.length, 1);

  // Non-admin cannot access hospital endpoints
  const forbidden = await apiFetch(`${baseUrl}/api/hospital`, { cookie: extractCookie(docLogin.setCookie) });
  assert.equal(forbidden.status, 403);
});
