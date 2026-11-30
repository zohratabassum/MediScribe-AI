import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp } from '../server.js';

// ── Helpers ──────────────────────────────────────────────────────────────────

async function startServer() {
  const { app, db, config } = await createApp({ DB_PATH: ':memory:', DEMO_MODE: 'true' });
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
