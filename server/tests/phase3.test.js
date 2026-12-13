import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp } from '../server.js';

// ── Helpers ──────────────────────────────────────────────────────────────────

async function startServer(overrides = {}) {
  const { app, db, config } = await createApp({ DB_PATH: ':memory:', DEMO_MODE: 'true', GEMINI_API_KEY:'', ...overrides });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  return { server, port, db, config, baseUrl: `http://127.0.0.1:${port}` };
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

test('authenticated dictation regressions through consultation, catalog, intent and provider reconciliation', async t => {
  let calls = 0;
  let response;
  const {server, db, baseUrl} = await startServer({
    MEDICINE_CATALOG_AUTO_INIT:true,
    GEMINI_API_KEY:'mock',
    GEMINI_FETCH_IMPL: async () => { calls++; return response(); }
  });
  t.after(() => stopServer(server,db));
  const login = await apiFetch(baseUrl+'/api/auth/login',{method:'POST',
    body:{email:'dr.ananya@demo.mediscribe.local',password:'DemoPass@2026'}});
  const cookie = extractCookie(login.setCookie);
  const post = async (url,body) => apiFetch(baseUrl+'/api/'+url,{method:'POST',body,cookie});
  const patient = {hospital_id:'00000000-0000-4000-8000-000000000401',patient_id:'00000000-0000-4000-8000-000000000602'};
  let id = (await post('consultations',patient)).json.consultation.id;
  async function analyze(transcript, consent=false) {
    const callsBeforeExtraction = calls;
    const body = {...patient,consultation_id:id,transcript,synthetic_context_consent:consent};
    const res = await post('prescriptions/extract',body);
    assert.equal(res.status,200);
    let draft = res.json.clinicalExtraction;
    if (consent) {
      assert.equal(draft.context.status,'pending');
      assert.equal(calls,callsBeforeExtraction,'local extraction must not wait for or invoke Gemini');
      const context = await post('prescriptions/extract/context',body);
      assert.equal(context.status,200);
      draft = context.json.clinicalExtraction;
    }
    assert.equal(draft.originalTranscript,transcript);
    assert.equal(draft.requiresClinicianReview,true);
    for (const m of draft.medicines) {
      assert.equal(m.reviewStatus,'proposed');
      for (const e of [...m.evidence,...Object.values(m.fields).flatMap(f=>f.evidence)]) {
        assert.equal(transcript.slice(e.start,e.end),e.text);
      }
    }
    return draft;
  }
  const active = draft => draft.medicines.filter(m=>m.activePrescriptionCandidate);
  const cases = [
    "patient को fever और headache है। Paracetamol 500 mg सुबह और शाम खाने के बाद 3 दिन तक पानी ज्यादा पीनी है।",
    "patientಗೆ ಜ್ವರ ಮತ್ತು ತಲೆನೋವು ಇದೆ. Paracetamol 500 mg ಬೆಳಿಗ್ಗೆ ಮತ್ತು ಸಂಜೆ ಊಟ ಆದಮೇಲೆ 3 ದಿನ.",
    "For 5 days after dinner, one tablet of Cetirizine 10 mg; patient complains of sneezing, known allergies. Sulfas drugs.",
    "Patient has a headache, paracetamol 650 mg, sorry, make that 500 mg, twice daily for three days.",
    "Patient complains of fever and headache. Paracetamol 500 milligrams twice daily for three days after food. Advise rest and hydration.",
    "Patient complaints of headache, prescribe paracetamol.",
  ];
  const expected = [
    ['500 mg','','Twice daily','3 days','After food'],
    ['500 mg','','Twice daily','3 days','After food'],
    ['10 mg','1 tablet','','5 days','After dinner'],
    ['500 mg','','Twice daily','3 days',''],
    ['500 mg','','Twice daily','3 days','After food'],
    ['','','','','']
  ];
  for (const [i,transcript] of cases.entries()) {
    const draft = await analyze(transcript);
    const rows = active(draft);
    assert.equal(rows.length,1,transcript);
    const [row] = rows;
    assert.equal(row.resolution.status,'matched');
    assert.deepEqual(['strength','dosage','frequency','duration','instructions'].map(f=>row.fields[f].value),expected[i]);
    assert.equal(draft.fields.chief_complaint.value,['fever और headache','ಜ್ವರ ಮತ್ತು ತಲೆನೋವು','sneezing','a headache','fever and headache','headache'][i]);
    if (i===0) assert.equal(draft.fields.general_advice.value,'पानी ज्यादा पीनी है');
    if (i===2) assert.equal(draft.reportedAllergies[0].value,'Sulfas drugs');
    if (i===3) {
      assert.equal(row.fields.strength.status,'corrected');
      assert.equal(row.fields.strength.correctionHistory[0].evidence.text,'650 mg');
      assert.match(row.fields.strength.correctionEvidence.text,/make that/);
    }
    if (i===4) assert.equal(draft.fields.general_advice.value,'rest and hydration');
  }
  const multiple = active(await analyze('Cetirizine 10 mg once daily for 4 days after dinner. Paracetamol 500 mg subah aur sham 2 dina ootada nantara.'));
  assert.deepEqual(multiple.map(m=>m.fields.duration.value),['4 days','2 days']);
  const joined = active(await analyze('Cetirizine 10 mg, once daily for three days and paracetamol 500 mg twice daily for five days.'));
  assert.deepEqual(joined.map(m=>[m.fields.duration.value,m.fields.frequency.value]),[['3 days','Once daily'],['5 days','Twice daily']]);
  const paired = active(await analyze('Paracetamol 500 mg morning and evening and cetirizine 10 mg once daily for three days.'));
  assert.deepEqual(paired.map(m=>m.fields.frequency.value),['Twice daily','Once daily']);
  const history = active(await analyze('Was taking paracetamol 500 mg twice daily, now start cetirizine 10 mg once daily.'));
  assert.deepEqual(history.map(m=>m.originalName),['cetirizine']);
  const contextual = await analyze('Patient ko fever hai. Paracetamol paanch sau mg subah aur sham teen din khane ke bad. Clinical notes: speech clear.');
  assert.equal(active(contextual)[0].fields.strength.value,'500 mg');
  assert.equal(contextual.fields.clinical_notes.value,'speech clear');
  const unrelated = active(await analyze('Patient reports fever for four days. Paracetamol 500 mg twice daily. Follow up in seven days.'));
  assert.equal(unrelated[0].fields.duration.value,'');
  const conflict = active(await analyze('Paracetamol 500 mg or 650 mg twice daily for 4 days.'))[0];
  assert.equal(conflict.fields.strength.status,'conflicting');
  assert.equal(conflict.fields.strength.value,'');
  for (const msg of ['Paracetamol 500 mg.', 'Allergy to Cetirizine 10 mg daily.',
    'Patient asked about Cetirizine 10 mg twice daily.', 'I am on Paracetamol 500 mg daily.',
    'History: Cetirizine 10 mg twice daily.', 'Patient reports a history of taking Metformin 500 mg twice daily.',
    'Cetirizine 10 mg. Patient has a cold. For three days.',
    'No paracetamol 500 mg twice daily.', 'Previously took Cetirizine 10 mg once daily.',
    'Patient is taking paracetamol 500 mg twice daily.', 'Stop Cetirizine 10 mg daily.',
    'पहले Paracetamol 500 mg सुबह और शाम लेते थे।', 'ಹಿಂದೆ Paracetamol 500 mg ಬೆಳಿಗ್ಗೆ ಮತ್ತು ಸಂಜೆ ತೆಗೆದುಕೊಳ್ಳುತ್ತಿದ್ದ.',
    'Avoid paracetamol 500 mg for 2 days.', 'Patient has fever for 5 days. Paracetamol 500 mg.']) {
    assert.equal(active(await analyze(msg)).length,0,msg);
  }
  assert.equal(calls,0);
  const mockQuote = (field,quote) => () => Response.json({candidates:[{finishReason:'STOP',content:{
    parts:[{text:JSON.stringify([{field,quote}])}]}}]});
  response=mockQuote('prescribed_medicine','Cetirizine 10 mg once daily');
const positive = 'Cetirizine 10 mg once daily.';
const pending = await analyze('Cetirizine 10 mg once daily.');
assert.equal(pending.context.status, 'local');
assert.equal(calls,0);
const assisted = await analyze(positive,true);
assert.equal(active(assisted)[0].intentSource,'context_and_directions');

response=mockQuote('current_medicine','Cetirizine 10 mg once daily');
const currentMedication = await analyze(positive,true);
assert.equal(active(currentMedication)[0].intentSource,'directions');
assert.equal(active(currentMedication)[0].requiresClinicianConfirmation,true);
  assert.equal(active(await analyze('Previously took '+positive,true)).length,0);
  response=mockQuote('historical_medicine','Cetirizine 10 mg once daily');
  assert.equal(active(await analyze(positive,true)).length,0);
  for (const [reason,fn] of [
    ['quota',()=>new Response('',{status:429})],
    ['timeout',()=>{throw new DOMException('Timeout','TimeoutError');}],
    ['invalid_response',()=>Response.json({})],
    ['unverified_quote',mockQuote('current_medicine','fabricated value')]
  ]) {
    response=fn;
    const fallback=await analyze(positive,true);
    assert.equal(fallback.context.reason,reason);
    assert.equal(active(fallback).length,1);
  }
  const previousCalls=calls;
  id=(await post('consultations',patient)).json.consultation.id;
  const repeated=await analyze(cases[0]);
  assert.equal(calls,previousCalls);
  assert.equal(repeated.context.status,'local');
  assert.equal(active(repeated).length,1);
});

// ── Phase 3 Tests ────────────────────────────────────────────────────────────

test('Phase 3: Unauthenticated requests to consultation endpoints return 401', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const res1 = await apiFetch(`${baseUrl}/api/consultations/patients?hospitalId=any`);
    assert.equal(res1.status, 401, 'Should reject patient search without auth');

    const res2 = await apiFetch(`${baseUrl}/api/consultations`, {
      method: 'POST',
      body: { hospital_id: 'any', patient_id: 'any' }
    });
    assert.equal(res2.status, 401, 'Should reject consultation creation without auth');

    const res3 = await apiFetch(`${baseUrl}/api/prescriptions`, {
      method: 'POST',
      body: { consultation_id: 'any', hospital_id: 'any', patient_id: 'any' }
    });
    assert.equal(res3.status, 401, 'Should reject prescription creation without auth');
  } finally {
    await stopServer(server, db);
  }
});

test('Phase 3: Patient role cannot start consultations (403 Forbidden)', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const login = await apiFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'aarav.patient@demo.mediscribe.local', password: 'DemoPass@2026' }
    });
    const cookie = extractCookie(login.setCookie);

    const res = await apiFetch(`${baseUrl}/api/consultations`, {
      method: 'POST',
      body: { hospital_id: '00000000-0000-4000-8000-000000000401', patient_id: 'any' },
      cookie
    });
    assert.equal(res.status, 403, 'Patient should be forbidden from creating consultations');
  } finally {
    await stopServer(server, db);
  }
});

test('Phase 3: Unverified doctor (Dr. Kabir Mehta) is blocked from clinical actions (403)', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    // Dr. Kabir Mehta is seeded with verification_status = 'pending'
    const login = await apiFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'dr.kabir@demo.mediscribe.local', password: 'DemoPass@2026' }
    });
    assert.equal(login.status, 200);
    const cookie = extractCookie(login.setCookie);

    const res = await apiFetch(`${baseUrl}/api/consultations/patients?hospitalId=00000000-0000-4000-8000-000000000401`, {
      cookie
    });
    assert.equal(res.status, 403, 'Unverified doctor should be rejected');
    assert.match(res.json.error, /Doctor verification pending/i);
  } finally {
    await stopServer(server, db);
  }
});

test('Phase 3: Doctor cannot create consultations at unaffiliated hospital (403)', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const login = await apiFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'dr.ananya@demo.mediscribe.local', password: 'DemoPass@2026' }
    });
    const cookie = extractCookie(login.setCookie);

    // Provide an unaffiliated dummy hospital ID
    const res = await apiFetch(`${baseUrl}/api/consultations`, {
      method: 'POST',
      body: {
        hospital_id: '00000000-0000-4000-8000-999999999999',
        patient_id: '00000000-0000-4000-8000-000000000602'
      },
      cookie
    });
    assert.equal(res.status, 403);
    assert.match(res.json.error, /no active affiliation/i);
  } finally {
    await stopServer(server, db);
  }
});

test('Phase 3: Verified doctor consultation lifecycle, voice extraction, prescription drafting & approval', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    // 1. Log in as verified Doctor (Dr. Ananya Rao)
    const login = await apiFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'dr.ananya@demo.mediscribe.local', password: 'DemoPass@2026' }
    });
    assert.equal(login.status, 200);
    const cookie = extractCookie(login.setCookie);

    const hospitalId = '00000000-0000-4000-8000-000000000401'; // Bengaluru Care Clinic
    const patientId = '00000000-0000-4000-8000-000000000602';  // Lakshmi Devi

    // 2. Search accessible patients
    const searchRes = await apiFetch(`${baseUrl}/api/consultations/patients?hospitalId=${hospitalId}`, { cookie });
    assert.equal(searchRes.status, 200);
    assert.ok(Array.isArray(searchRes.json.patients));
    assert.ok(searchRes.json.patients.length > 0);
    const lakshmi = searchRes.json.patients.find((p) => p.id === patientId);
    assert.ok(lakshmi, 'Lakshmi Devi should be accessible at Bengaluru Care Clinic');

    // 3. Start a Consultation
    const startRes = await apiFetch(`${baseUrl}/api/consultations`, {
      method: 'POST',
      body: {
        hospital_id: hospitalId,
        patient_id: patientId,
        chief_complaint: 'Seasonal cough and mild body aches',
        clinical_notes: 'Vitals stable. Throat mildly erythematous.',
        diagnosis: 'Upper respiratory tract infection'
      },
      cookie
    });
    assert.equal(startRes.status, 201);
    const consultation = startRes.json.consultation;
    assert.ok(consultation.id);
    assert.equal(consultation.status, 'in_progress');

    // 4. Update consultation transcript
    const patchTranscript = await apiFetch(`${baseUrl}/api/consultations/${consultation.id}/transcript`, {
      method: 'PATCH',
      body: {
        transcript_text: 'Paracetamol 650 mg twice daily for 3 days after food. Azithromycin 500 mg once daily for 5 days.',
        diagnosis: 'Acute URTI'
      },
      cookie
    });
    assert.equal(patchTranscript.status, 200);

    // 5. Test Voice Extraction & Allergy Warning
    // Note: Aarav Sharma has penicillin allergy. Let's test extraction on transcript with Augmentin for Aarav!
    db.prepare(`
      INSERT INTO patient_consents (id, patient_id, granted_to_hospital_id, scope, status, granted_at, expires_at)
      VALUES ('consent-phase3-extraction', '00000000-0000-4000-8000-000000000601', ?, 'full_history', 'active', ?, '2030-01-01T00:00:00.000Z')
    `).run(hospitalId, new Date().toISOString());
    const extractRes = await apiFetch(`${baseUrl}/api/prescriptions/extract`, {
      method: 'POST',
      body: {
        transcript: 'Patient has high fever and infection. Prescribing Augmentin 625 mg twice daily for 5 days after food and Dolo 650 mg SOS for 3 days.',
        patient_id: '00000000-0000-4000-8000-000000000601', // Aarav Sharma (Penicillin allergy)
        hospital_id: hospitalId
      },
      cookie
    });
    assert.equal(extractRes.status, 200);
    assert.ok(extractRes.json.extractedItems.length >= 2, 'Should match Augmentin and Dolo');
    assert.equal(extractRes.json.requiresManualReview, true);
    // Allergy warning check:
    assert.ok(extractRes.json.allergyWarnings.length > 0, 'Should trigger conservative allergy warning for Penicillin/Augmentin');
    assert.match(extractRes.json.allergyWarnings[0].warning, /Allergy Record Match.*Penicillin/i);

    // 6. Create Prescription Draft
    const draftRes = await apiFetch(`${baseUrl}/api/prescriptions`, {
      method: 'POST',
      body: {
        consultation_id: consultation.id,
        hospital_id: hospitalId,
        patient_id: patientId,
        speech_language: 'en-IN',
        transcript_text: 'Paracetamol 650 mg twice daily for 3 days after food.',
        general_advice: 'Drink warm water and rest well.',
        follow_up_date: '2026-12-05',
        items: [
          {
            medicine_name: 'Paracetamol (Dolo 650)',
            strength: '650 mg',
            dosage: '1 tablet',
            frequency: 'Twice daily (1-0-1)',
            duration: '3 days',
            instructions: 'After food'
          }
        ]
      },
      cookie
    });
    assert.equal(draftRes.status, 201);
    const rxDraft = draftRes.json.prescription;
    assert.equal(rxDraft.status, 'draft', 'Newly created prescription must be in draft status');
    assert.equal(draftRes.json.items.length, 1);

    // 7. Update Draft Items (Doctor edits draft)
    const updateRes = await apiFetch(`${baseUrl}/api/prescriptions/${rxDraft.id}`, {
      method: 'PUT',
      body: {
        general_advice: 'Drink warm fluids, steam inhalation twice daily.',
        follow_up_date: '2026-12-07',
        items: [
          {
            medicine_name: 'Paracetamol (Dolo 650)',
            strength: '650 mg',
            dosage: '1 tablet',
            frequency: 'Twice daily (1-0-1)',
            duration: '3 days',
            instructions: 'After food'
          },
          {
            medicine_name: 'Cetirizine (Cetzine 10)',
            strength: '10 mg',
            dosage: '1 tablet',
            frequency: 'Once daily at night (0-0-1)',
            duration: '5 days',
            instructions: 'At bedtime'
          }
        ]
      },
      cookie
    });
    assert.equal(updateRes.status, 200);
    assert.equal(updateRes.json.items.length, 2);

    // 8. Approve Prescription (Mandatory Doctor Sign-off)
    const approveRes = await apiFetch(`${baseUrl}/api/prescriptions/${rxDraft.id}/approve`, {
      method: 'POST',
      body: { doctor_verified: true },
      cookie
    });
    assert.equal(approveRes.status, 200);
    const approvedRx = approveRes.json.prescription;
    assert.equal(approvedRx.status, 'approved', 'Prescription must be marked approved');
    assert.ok(approvedRx.approved_at, 'approved_at timestamp must be set');
    assert.equal(approvedRx.safety_warnings_acknowledged, 1);

    // Linked consultation should now be completed
    const consultCheck = await apiFetch(`${baseUrl}/api/consultations/${consultation.id}?hospitalId=${hospitalId}`, { cookie });
    assert.equal(consultCheck.json.consultation.status, 'completed');

    // 9. Verify Immutability: Editing an approved prescription must fail with 409 Conflict
    const tamperRes = await apiFetch(`${baseUrl}/api/prescriptions/${rxDraft.id}`, {
      method: 'PUT',
      body: { general_advice: 'Tampered advice' },
      cookie
    });
    assert.equal(tamperRes.status, 409, 'Approved prescriptions must be locked against modification');

    // 10. Audit Log Verification: Check that PRESCRIPTION_APPROVED was logged in audit_logs
    const auditLogs = db.prepare(
      `SELECT action, entity_type, entity_id FROM audit_logs WHERE entity_id = ? AND action = 'PRESCRIPTION_APPROVED'`
    ).all(rxDraft.id);
    assert.equal(auditLogs.length, 1, 'Audit log must record prescription approval');
  } finally {
    await stopServer(server, db);
  }
});

test('Phase 3 Regression: Extraction review placeholders, incomplete draft persistence, and approval guard', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const login = await apiFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'dr.ananya@demo.mediscribe.local', password: 'DemoPass@2026' }
    });
    assert.equal(login.status, 200);
    const cookie = extractCookie(login.setCookie);

    const hospitalId = '00000000-0000-4000-8000-000000000401';
    const patientId = '00000000-0000-4000-8000-000000000602';

    // Scenario A: Transcript contains medicine & strength but NO frequency, duration, or dosage
    const extractA = await apiFetch(`${baseUrl}/api/prescriptions/extract`, {
      method: 'POST',
      body: {
        transcript: 'Patient needs Paracetamol 650 mg.',
        patient_id: patientId,
        hospital_id: hospitalId
      },
      cookie
    });
    assert.equal(extractA.status, 200);
    const itemA = extractA.json.extractedItems.find((it) => it.medicine_name.includes('Paracetamol'));
    assert.ok(itemA, 'Paracetamol must be extracted');
    assert.equal(itemA.dosage, '', 'Missing dosage must be empty string, never inferred from form');
    assert.equal(itemA.frequency, '', 'Missing frequency must be empty string, never a placeholder');
    assert.equal(itemA.duration, '', 'Missing duration must be empty string, never a placeholder');
    assert.equal(itemA.needsReview, true, 'Item with missing fields must have needsReview: true');
    assert.ok(itemA.missingFields.includes('dosage'), 'missingFields must identify dosage');
    assert.ok(itemA.missingFields.includes('frequency'), 'missingFields must identify frequency');
    assert.ok(itemA.missingFields.includes('duration'), 'missingFields must identify duration');

    // Scenario B: Transcript explicitly contains dosage, frequency, and duration
    const extractB = await apiFetch(`${baseUrl}/api/prescriptions/extract`, {
      method: 'POST',
      body: {
        transcript: 'Prescribing Paracetamol 650 mg 1 tablet twice daily for 5 days after food.',
        patient_id: patientId,
        hospital_id: hospitalId
      },
      cookie
    });
    assert.equal(extractB.status, 200);
    const itemB = extractB.json.extractedItems.find((it) => it.medicine_name.includes('Paracetamol'));
    assert.ok(itemB);
    assert.equal(itemB.dosage, '1 tablet');
    assert.equal(itemB.frequency, 'Twice daily (1-0-1)');
    assert.equal(itemB.duration, '5 days');
    assert.equal(itemB.instructions, 'After food');
    assert.equal(itemB.needsReview, false);

    // Scenario C: Save an incomplete draft and retrieve it
    const consultRes = await apiFetch(`${baseUrl}/api/consultations`, {
      method: 'POST',
      body: { hospital_id: hospitalId, patient_id: patientId, chief_complaint: 'Testing incomplete draft' },
      cookie
    });
    assert.equal(consultRes.status, 201);
    const consultationId = consultRes.json.consultation.id;

    const draftRes = await apiFetch(`${baseUrl}/api/prescriptions`, {
      method: 'POST',
      body: {
        consultation_id: consultationId,
        hospital_id: hospitalId,
        patient_id: patientId,
        items: [
          {
            medicine_name: 'Paracetamol (Dolo 650)',
            strength: '650 mg',
            dosage: '',
            frequency: '',
            duration: '',
            instructions: ''
          }
        ]
      },
      cookie
    });
    assert.equal(draftRes.status, 201);
    const rxId = draftRes.json.prescription.id;

    // Retrieve and verify missing fields persist as empty strings (never fabricated placeholders)
    const getRx = await apiFetch(`${baseUrl}/api/prescriptions/${rxId}?hospitalId=${hospitalId}`, { cookie });
    assert.equal(getRx.status, 200);
    const retrievedItem = getRx.json.items[0];
    assert.equal(retrievedItem.frequency, '');
    assert.equal(retrievedItem.duration, '');
    assert.equal(retrievedItem.dosage, '');

    // Scenario E: Attempt to approve an incomplete prescription (must be blocked 400)
    const failApprove = await apiFetch(`${baseUrl}/api/prescriptions/${rxId}/approve`, {
      method: 'POST',
      body: { doctor_verified: true },
      cookie
    });
    assert.equal(failApprove.status, 400, 'Cannot approve prescription with missing clinical fields');
    assert.match(failApprove.json.error, /incomplete medicine details/i);

    // Scenario D: Complete the missing fields manually and save again
    const updateRx = await apiFetch(`${baseUrl}/api/prescriptions/${rxId}`, {
      method: 'PUT',
      body: {
        items: [
          {
            medicine_name: 'Paracetamol (Dolo 650)',
            strength: '650 mg',
            dosage: '1 tablet',
            frequency: 'Twice daily (1-0-1)',
            duration: '3 days',
            instructions: 'After food'
          }
        ]
      },
      cookie
    });
    assert.equal(updateRx.status, 200);
    assert.equal(updateRx.json.items[0].frequency, 'Twice daily (1-0-1)');

    const approvalWithoutVerification = await apiFetch(`${baseUrl}/api/prescriptions/${rxId}/approve`, {
      method: 'POST',
      body: { doctor_verified: false },
      cookie
    });
    assert.equal(approvalWithoutVerification.status, 400, 'Doctor verification must be explicit');

    // Now approval must succeed
    const succeedApprove = await apiFetch(`${baseUrl}/api/prescriptions/${rxId}/approve`, {
      method: 'POST',
      body: { doctor_verified: true },
      cookie
    });
    assert.equal(succeedApprove.status, 200);
    assert.equal(succeedApprove.json.prescription.status, 'approved');

    // Scenario F: Resuming draft / updating approved prescription must fail with 409 Conflict
    const editApproved = await apiFetch(`${baseUrl}/api/prescriptions/${rxId}`, {
      method: 'PUT',
      body: { general_advice: 'New advice after approval' },
      cookie
    });
    assert.equal(editApproved.status, 409, 'Editing approved prescription must fail with 409');

    // Scenario G: Unauthorized doctor cannot access or edit another doctor's draft
    // Dr. Kabir (if unverified or another doctor) or login as patient/another user
    const patientLogin = await apiFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'aarav.patient@demo.mediscribe.local', password: 'DemoPass@2026' }
    });
    const patientCookie = extractCookie(patientLogin.setCookie);

    const unauthorizedGet = await apiFetch(`${baseUrl}/api/prescriptions/${rxId}`, { cookie: patientCookie });
    // rx belongs to Lakshmi Devi, so Aarav must be blocked (403)
    assert.equal(unauthorizedGet.status, 403, 'Patient cannot access another patient/doctor prescription');
  } finally {
    await stopServer(server, db);
  }
});

test('Phase 3B: Extraction proposals, evidence, consultation notes, and review guards persist', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const unauthorized = await apiFetch(`${baseUrl}/api/prescriptions/extract`, {
      method: 'POST',
      body: { transcript: 'Prescribe qelvetracin.', patient_id: 'any', hospital_id: 'any' }
    });
    assert.equal(unauthorized.status, 401);

    const login = await apiFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'dr.ananya@demo.mediscribe.local', password: 'DemoPass@2026' }
    });
    assert.equal(login.status, 200);
    const cookie = extractCookie(login.setCookie);
    const hospitalId = '00000000-0000-4000-8000-000000000401';
    const patientId = '00000000-0000-4000-8000-000000000602';

    const consultationResponse = await apiFetch(`${baseUrl}/api/consultations`, {
      method: 'POST',
      body: { hospital_id: hospitalId, patient_id: patientId, chief_complaint: 'Synthetic symptom review' },
      cookie
    });
    assert.equal(consultationResponse.status, 201);
    const consultationId = consultationResponse.json.consultation.id;
    db.prepare('UPDATE consultations SET started_at = ? WHERE id = ?')
      .run('2026-12-10T18:45:00.000Z', consultationId);
    db.prepare('UPDATE patient_profiles SET allergies_json = ? WHERE id = ?')
      .run(JSON.stringify(['penicillin']), patientId);

    const transcript = 'Patient reports allergy to synthetic dye. General advice is drink water and rest. Prescribe qelvetracin 1 tablet twice daily for 3 days. Come back after five days.';
    const extraction = await apiFetch(`${baseUrl}/api/prescriptions/extract`, {
      method: 'POST',
      body: { transcript, hospital_id: hospitalId, patient_id: patientId, consultation_id: consultationId },
      cookie
    });
    assert.equal(extraction.status, 200);
    assert.equal(extraction.json.clinicalExtraction.originalTranscript, transcript);
    assert.equal(extraction.json.clinicalExtraction.medicines[0].resolution.status, 'unknown');
    assert.deepEqual(extraction.json.clinicalExtraction.medicines.map((item) => item.originalName), ['qelvetracin']);
    assert.equal(extraction.json.clinicalExtraction.fields.follow_up_date.value, '2026-12-15');
    assert.equal(extraction.json.clinicalExtraction.reportedAllergies[0].value, 'synthetic dye');
    assert.ok(extraction.json.clinicalExtraction.issues.some((issue) => issue.code === 'reported_allergy_requires_review'));

    const mismatchContext = await apiFetch(`${baseUrl}/api/prescriptions/extract`, {
      method: 'POST',
      body: {
        transcript,
        hospital_id: hospitalId,
        patient_id: '00000000-0000-4000-8000-000000000601',
        consultation_id: consultationId
      },
      cookie
    });
    assert.equal(mismatchContext.status, 403);

    const contextWithoutConsent = await apiFetch(`${baseUrl}/api/prescriptions/extract/context`, {
      method: 'POST',
      body: {
        transcript,
        hospital_id: hospitalId,
        patient_id: patientId,
        consultation_id: consultationId,
        synthetic_context_consent: false
      },
      cookie
    });
    assert.equal(contextWithoutConsent.status, 403);

    const mismatchedContextAnalysis = await apiFetch(`${baseUrl}/api/prescriptions/extract/context`, {
      method: 'POST',
      body: {
        transcript,
        hospital_id: hospitalId,
        patient_id: '00000000-0000-4000-8000-000000000601',
        consultation_id: consultationId,
        synthetic_context_consent: true
      },
      cookie
    });
    assert.equal(mismatchedContextAnalysis.status, 403);

    const consultationPatch = await apiFetch(`${baseUrl}/api/consultations/${consultationId}/transcript`, {
      method: 'PATCH',
      body: {
        clinical_notes: 'Synthetic note, clinician reviewed.',
        reported_allergies: ['Reported: synthetic-dye allergy']
      },
      cookie
    });
    assert.equal(consultationPatch.status, 200);
    const storedConsultation = db.prepare(
      'SELECT clinical_notes, reported_allergies_json FROM consultations WHERE id = ?'
    ).get(consultationId);
    assert.equal(storedConsultation.clinical_notes, 'Synthetic note, clinician reviewed.');
    assert.deepEqual(JSON.parse(storedConsultation.reported_allergies_json), ['Reported: synthetic-dye allergy']);
    const storedPatient = db.prepare('SELECT allergies_json FROM patient_profiles WHERE id = ?').get(patientId);
    assert.deepEqual(JSON.parse(storedPatient.allergies_json), ['penicillin']);

    const clinicalExtraction = extraction.json.clinicalExtraction;
    const draft = await apiFetch(`${baseUrl}/api/prescriptions`, {
      method: 'POST',
      body: {
        consultation_id: consultationId,
        hospital_id: hospitalId,
        patient_id: patientId,
        transcript_text: transcript,
        clinical_extraction: clinicalExtraction,
        extraction_review: {
          status: 'reviewed',
          unresolvedIssues: [],
          resolvedIssues: [],
          identityMismatchAcknowledged: false
        },
        items: [{
          medicine_id: null,
          medicine_name: 'qelvetracin',
          strength: '',
          dosage: '1 tablet',
          frequency: 'Twice daily',
          duration: '3 days',
          instructions: '',
          review_status: 'proposed',
          extraction_evidence: {
            source: 'clinical-extractor',
            sourceMedicineKey: clinicalExtraction.medicines[0].key,
            sourceTranscript: transcript,
            originalName: 'qelvetracin',
            originalEvidence: clinicalExtraction.medicines[0].evidence,
            extractionKey: `${clinicalExtraction.medicines[0].key}:original`,
            originalNameAccepted: false,
            selectedCandidate: {
              terminologyId: 'forged-catalog-id',
              sourceRecordId: 'forged-record-id',
              canonicalName: 'Unrelated medicine',
              matchingMethod: 'exact'
            },
            unresolvedIssues: [],
            reviewConfirmed: false
          }
        }]
      },
      cookie
    });
    assert.equal(draft.status, 201);
    const prescriptionId = draft.json.prescription.id;
    assert.equal(draft.json.items[0].medicine_id, null);
    assert.equal(draft.json.items[0].review_status, 'proposed');

    const staleTranscriptUpdate = await apiFetch(`${baseUrl}/api/prescriptions/${prescriptionId}`, {
      method: 'PUT',
      body: { transcript_text: `${transcript} Patient denies allergy.` },
      cookie
    });
    assert.equal(staleTranscriptUpdate.status, 409);

    const blockedApproval = await apiFetch(`${baseUrl}/api/prescriptions/${prescriptionId}/approve`, {
      method: 'POST',
      body: { doctor_verified: true },
      cookie
    });
    assert.equal(blockedApproval.status, 400);
    assert.equal(blockedApproval.json.requiresExtractionReview, true);

    const reviewedDraft = await apiFetch(`${baseUrl}/api/prescriptions/${prescriptionId}`, {
      method: 'PUT',
      body: {
        extraction_review: {
          status: 'reviewed',
          unresolvedIssues: [],
          resolvedIssues: ['clinical_extraction_issues', 'reported_allergy_0'],
          identityMismatchAcknowledged: false
        },
        clinical_extraction: clinicalExtraction,
        items: [{
          medicine_id: null,
          medicine_name: 'qelvetracin',
          strength: '',
          dosage: '1 tablet',
          frequency: 'Twice daily',
          duration: '3 days',
          instructions: '',
          review_status: 'confirmed',
          extraction_evidence: {
            source: 'clinical-extractor',
            sourceMedicineKey: clinicalExtraction.medicines[0].key,
            sourceTranscript: transcript,
            originalName: 'qelvetracin',
            originalEvidence: clinicalExtraction.medicines[0].evidence,
            extractionKey: `${clinicalExtraction.medicines[0].key}:original`,
            originalNameAccepted: false,
            selectedCandidate: {
              terminologyId: 'forged-catalog-id',
              sourceRecordId: 'forged-record-id',
              canonicalName: 'Unrelated medicine',
              matchingMethod: 'exact'
            },
            unresolvedIssues: [],
            reviewConfirmed: true
          }
        }]
      },
      cookie
    });
    assert.equal(reviewedDraft.status, 200);
    const storedExtraction = JSON.parse(reviewedDraft.json.prescription.clinical_extraction_json);
    assert.equal(storedExtraction.originalTranscript, transcript);

    const forgedSelectionApproval = await apiFetch(`${baseUrl}/api/prescriptions/${prescriptionId}/approve`, {
      method: 'POST',
      body: { doctor_verified: true, review_confirmation: true },
      cookie
    });
    assert.equal(forgedSelectionApproval.status, 400);
    assert.ok(forgedSelectionApproval.json.unresolvedIssues.includes('medicine_candidate_mismatch'));

    const acceptedOriginal = await apiFetch(`${baseUrl}/api/prescriptions/${prescriptionId}`, {
      method: 'PUT',
      body: {
        extraction_review: {
          status: 'reviewed',
          unresolvedIssues: [],
          resolvedIssues: ['clinical_extraction_issues', 'reported_allergy_0'],
          identityMismatchAcknowledged: false
        },
        clinical_extraction: clinicalExtraction,
        items: [{
          medicine_id: null,
          medicine_name: 'qelvetracin',
          strength: '',
          dosage: '1 tablet',
          frequency: 'Twice daily',
          duration: '3 days',
          instructions: '',
          review_status: 'proposed',
          extraction_evidence: {
            source: 'clinical-extractor',
            sourceMedicineKey: clinicalExtraction.medicines[0].key,
            sourceTranscript: transcript,
            originalName: 'qelvetracin',
            originalEvidence: clinicalExtraction.medicines[0].evidence,
            extractionKey: `${clinicalExtraction.medicines[0].key}:original`,
            originalNameAccepted: true,
            unresolvedIssues: [],
            reviewConfirmed: false
          }
        }]
      },
      cookie
    });
    assert.equal(acceptedOriginal.status, 200);

    const confirmed = await apiFetch(`${baseUrl}/api/prescriptions/${prescriptionId}/approve`, {
      method: 'POST',
      body: { doctor_verified: true, review_confirmation: true },
      cookie
    });
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.json.items[0].review_status, 'confirmed');
  } finally {
    await stopServer(server, db);
  }
});

test('clean automatic draft still requires an explicit clinician approval confirmation', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const login = await apiFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'dr.ananya@demo.mediscribe.local', password: 'DemoPass@2026' }
    });
    const cookie = extractCookie(login.setCookie);
    const hospitalId = '00000000-0000-4000-8000-000000000401';
    const patientId = '00000000-0000-4000-8000-000000000602';
    const consultation = await apiFetch(`${baseUrl}/api/consultations`, {
      method: 'POST',
      body: { hospital_id: hospitalId, patient_id: patientId, chief_complaint: 'Synthetic review' },
      cookie
    });
    assert.equal(consultation.status, 201);

    const transcript = 'Prescribe Dolo 650 650 mg 1 tablet twice daily for 3 days after food.';
    const extraction = await apiFetch(`${baseUrl}/api/prescriptions/extract`, {
      method: 'POST',
      body: {
        transcript,
        hospital_id: hospitalId,
        patient_id: patientId,
        consultation_id: consultation.json.consultation.id
      },
      cookie
    });
    assert.equal(extraction.status, 200);
    assert.equal(extraction.json.clinicalExtraction.issues.length, 0);
    const source = extraction.json.clinicalExtraction.medicines[0];
    const draft = await apiFetch(`${baseUrl}/api/prescriptions`, {
      method: 'POST',
      body: {
        consultation_id: consultation.json.consultation.id,
        hospital_id: hospitalId,
        patient_id: patientId,
        transcript_text: transcript,
        clinical_extraction: extraction.json.clinicalExtraction,
        extraction_review: {
          status: 'needs_review',
          unresolvedIssues: [],
          resolvedIssues: [],
          identityMismatchAcknowledged: false
        },
        items: [{
          ...extraction.json.extractedItems[0],
          review_status: 'proposed',
          extraction_evidence: {
            source: 'clinical-extractor',
            sourceMedicineKey: source.key,
            sourceTranscript: transcript,
            originalName: source.originalName,
            originalEvidence: source.evidence,
            unresolvedIssues: []
          }
        }]
      },
      cookie
    });
    assert.equal(draft.status, 201);

    const missingConfirmation = await apiFetch(
      `${baseUrl}/api/prescriptions/${draft.json.prescription.id}/approve`,
      { method: 'POST', body: { doctor_verified: true }, cookie }
    );
    assert.equal(missingConfirmation.status, 400);
    assert.equal(missingConfirmation.json.requiresExtractionReview, true);

    const approved = await apiFetch(
      `${baseUrl}/api/prescriptions/${draft.json.prescription.id}/approve`,
      {
        method: 'POST',
        body: { doctor_verified: true, review_confirmation: true },
        cookie
      }
    );
    assert.equal(approved.status, 200);
    assert.equal(approved.json.prescription.status, 'approved');
    assert.equal(approved.json.items[0].review_status, 'confirmed');
  } finally {
    await stopServer(server, db);
  }
});
