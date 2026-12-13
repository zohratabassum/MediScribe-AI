import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp } from '../server.js';

const BCC_HOSPITAL_ID = '00000000-0000-4000-8000-000000000401';
const JANATA_HOSPITAL_ID = '00000000-0000-4000-8000-000000000402';
const DOC_ANANYA_PROFILE_ID = '00000000-0000-4000-8000-000000000501';
const AARAV_PATIENT_ID = '00000000-0000-4000-8000-000000000601';
const LAKSHMI_PATIENT_ID = '00000000-0000-4000-8000-000000000602';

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

async function loginDoctor(baseUrl) {
  const res = await apiFetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    body: { email: 'dr.ananya@demo.mediscribe.local', password: 'DemoPass@2026' }
  });
  assert.equal(res.status, 200);
  return extractCookie(res.setCookie);
}

test('Phase 1 Hardening: Revoked hospital affiliation blocks draft edits, approval, and transcript updates', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const cookie = await loginDoctor(baseUrl);

    const consultRes = await apiFetch(`${baseUrl}/api/consultations`, {
      method: 'POST',
      body: {
        hospital_id: BCC_HOSPITAL_ID,
        patient_id: LAKSHMI_PATIENT_ID,
        chief_complaint: 'Affiliation test'
      },
      cookie
    });
    assert.equal(consultRes.status, 201);
    const consultationId = consultRes.json.consultation.id;

    const draftRes = await apiFetch(`${baseUrl}/api/prescriptions`, {
      method: 'POST',
      body: {
        consultation_id: consultationId,
        hospital_id: BCC_HOSPITAL_ID,
        patient_id: LAKSHMI_PATIENT_ID,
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
    const rxId = draftRes.json.prescription.id;

    // Revoke Dr. Ananya's affiliation at Bengaluru Care Clinic
    db.prepare(
      `UPDATE doctor_hospitals SET affiliation_status = 'revoked' WHERE doctor_id = ? AND hospital_id = ?`
    ).run(DOC_ANANYA_PROFILE_ID, BCC_HOSPITAL_ID);

    const editAfterRevoke = await apiFetch(`${baseUrl}/api/prescriptions/${rxId}`, {
      method: 'PUT',
      body: { general_advice: 'Attempt after revocation' },
      cookie
    });
    assert.equal(editAfterRevoke.status, 403);
    assert.match(editAfterRevoke.json.error, /no active affiliation/i);

    const approveAfterRevoke = await apiFetch(`${baseUrl}/api/prescriptions/${rxId}/approve`, {
      method: 'POST',
      body: { doctor_verified: true },
      cookie
    });
    assert.equal(approveAfterRevoke.status, 403);
    assert.match(approveAfterRevoke.json.error, /no active affiliation/i);

    const transcriptAfterRevoke = await apiFetch(`${baseUrl}/api/consultations/${consultationId}/transcript`, {
      method: 'PATCH',
      body: { transcript_text: 'Attempt after affiliation revoked' },
      cookie
    });
    assert.equal(transcriptAfterRevoke.status, 403);
    assert.match(transcriptAfterRevoke.json.error, /no active affiliation/i);

    const stored = db.prepare('SELECT status, general_advice FROM prescriptions WHERE id = ?').get(rxId);
    assert.equal(stored.status, 'draft');
    assert.equal(stored.general_advice, '');
  } finally {
    await stopServer(server, db);
  }
});

test('Phase 1 Hardening: Approved and void prescriptions are immutable against edits and approval', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const cookie = await loginDoctor(baseUrl);

    const consult1 = await apiFetch(`${baseUrl}/api/consultations`, {
      method: 'POST',
      body: { hospital_id: BCC_HOSPITAL_ID, patient_id: LAKSHMI_PATIENT_ID, chief_complaint: 'Approved lock test' },
      cookie
    });
    const draft1 = await apiFetch(`${baseUrl}/api/prescriptions`, {
      method: 'POST',
      body: {
        consultation_id: consult1.json.consultation.id,
        hospital_id: BCC_HOSPITAL_ID,
        patient_id: LAKSHMI_PATIENT_ID,
        items: [
          {
            medicine_name: 'Paracetamol (Dolo 650)',
            strength: '650 mg',
            dosage: '1 tablet',
            frequency: 'Once daily (1-0-0)',
            duration: '3 days',
            instructions: 'After food'
          }
        ]
      },
      cookie
    });
    const approvedId = draft1.json.prescription.id;

    const approveRes = await apiFetch(`${baseUrl}/api/prescriptions/${approvedId}/approve`, {
      method: 'POST',
      body: { doctor_verified: true },
      cookie
    });
    assert.equal(approveRes.status, 200);

    const editApproved = await apiFetch(`${baseUrl}/api/prescriptions/${approvedId}`, {
      method: 'PUT',
      body: { general_advice: 'Tamper approved' },
      cookie
    });
    assert.equal(editApproved.status, 409);

    const reapprove = await apiFetch(`${baseUrl}/api/prescriptions/${approvedId}/approve`, {
      method: 'POST',
      body: { doctor_verified: true },
      cookie
    });
    assert.equal(reapprove.status, 400);

    // Void prescription immutability
    const consult2 = await apiFetch(`${baseUrl}/api/consultations`, {
      method: 'POST',
      body: { hospital_id: BCC_HOSPITAL_ID, patient_id: LAKSHMI_PATIENT_ID, chief_complaint: 'Void lock test' },
      cookie
    });
    const draft2 = await apiFetch(`${baseUrl}/api/prescriptions`, {
      method: 'POST',
      body: {
        consultation_id: consult2.json.consultation.id,
        hospital_id: BCC_HOSPITAL_ID,
        patient_id: LAKSHMI_PATIENT_ID,
        items: [
          {
            medicine_name: 'Paracetamol (Dolo 650)',
            strength: '650 mg',
            dosage: '1 tablet',
            frequency: 'Once daily (1-0-0)',
            duration: '3 days'
          }
        ]
      },
      cookie
    });
    const voidId = draft2.json.prescription.id;
    db.prepare(`UPDATE prescriptions SET status = 'void' WHERE id = ?`).run(voidId);

    const editVoid = await apiFetch(`${baseUrl}/api/prescriptions/${voidId}`, {
      method: 'PUT',
      body: { general_advice: 'Edit voided' },
      cookie
    });
    assert.equal(editVoid.status, 409);

    const approveVoid = await apiFetch(`${baseUrl}/api/prescriptions/${voidId}/approve`, {
      method: 'POST',
      body: { doctor_verified: true },
      cookie
    });
    assert.equal(approveVoid.status, 409);
  } finally {
    await stopServer(server, db);
  }
});

test('Phase 1 Hardening: Partial draft updates preserve omitted fields and medicine items', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const cookie = await loginDoctor(baseUrl);

    const consultRes = await apiFetch(`${baseUrl}/api/consultations`, {
      method: 'POST',
      body: { hospital_id: BCC_HOSPITAL_ID, patient_id: LAKSHMI_PATIENT_ID, chief_complaint: 'Partial update test' },
      cookie
    });
    const draftRes = await apiFetch(`${baseUrl}/api/prescriptions`, {
      method: 'POST',
      body: {
        consultation_id: consultRes.json.consultation.id,
        hospital_id: BCC_HOSPITAL_ID,
        patient_id: LAKSHMI_PATIENT_ID,
        transcript_text: 'Initial dictated transcript',
        general_advice: 'Original advice',
        follow_up_date: '2026-12-20',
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
    const rxId = draftRes.json.prescription.id;

    // 1. Update ONLY general_advice — follow_up_date, transcript_text, and items must remain preserved
    const partial1 = await apiFetch(`${baseUrl}/api/prescriptions/${rxId}`, {
      method: 'PUT',
      body: { general_advice: 'Updated advice only' },
      cookie
    });
    assert.equal(partial1.status, 200);
    assert.equal(partial1.json.prescription.general_advice, 'Updated advice only');
    assert.equal(partial1.json.prescription.follow_up_date, '2026-12-20');
    assert.equal(partial1.json.prescription.transcript_text, 'Initial dictated transcript');
    assert.equal(partial1.json.items.length, 1);
    assert.equal(partial1.json.items[0].medicine_name, 'Paracetamol (Dolo 650)');

    // 2. Update ONLY items — general_advice, follow_up_date, transcript_text must remain preserved
    const partial2 = await apiFetch(`${baseUrl}/api/prescriptions/${rxId}`, {
      method: 'PUT',
      body: {
        items: [
          {
            medicine_name: 'Cetirizine Hydrochloride (Cetzine)',
            strength: '10 mg',
            dosage: '1 tablet',
            frequency: 'Once daily (1-0-0)',
            duration: '5 days',
            instructions: 'At night'
          }
        ]
      },
      cookie
    });
    assert.equal(partial2.status, 200);
    assert.equal(partial2.json.prescription.general_advice, 'Updated advice only');
    assert.equal(partial2.json.prescription.follow_up_date, '2026-12-20');
    assert.equal(partial2.json.prescription.transcript_text, 'Initial dictated transcript');
    assert.equal(partial2.json.items.length, 1);
    assert.equal(partial2.json.items[0].medicine_name, 'Cetirizine Hydrochloride (Cetzine)');
  } finally {
    await stopServer(server, db);
  }
});

test('Phase 1 Hardening: Completed consultations block transcript edits while active consultations allow them', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const cookie = await loginDoctor(baseUrl);

    const consultRes = await apiFetch(`${baseUrl}/api/consultations`, {
      method: 'POST',
      body: {
        hospital_id: BCC_HOSPITAL_ID,
        patient_id: LAKSHMI_PATIENT_ID,
        chief_complaint: 'Fever',
        clinical_notes: 'Original notes'
      },
      cookie
    });
    const consultationId = consultRes.json.consultation.id;

    // Active consultation allows transcript editing
    const activePatch = await apiFetch(`${baseUrl}/api/consultations/${consultationId}/transcript`, {
      method: 'PATCH',
      body: { transcript_text: 'Updated active notes', diagnosis: 'Viral fever' },
      cookie
    });
    assert.equal(activePatch.status, 200);

    // Create and approve prescription -> marks consultation completed
    const draftRes = await apiFetch(`${baseUrl}/api/prescriptions`, {
      method: 'POST',
      body: {
        consultation_id: consultationId,
        hospital_id: BCC_HOSPITAL_ID,
        patient_id: LAKSHMI_PATIENT_ID,
        items: [
          {
            medicine_name: 'Paracetamol (Dolo 650)',
            strength: '650 mg',
            dosage: '1 tablet',
            frequency: 'Twice daily (1-0-1)',
            duration: '3 days'
          }
        ]
      },
      cookie
    });
    const approveRes = await apiFetch(`${baseUrl}/api/prescriptions/${draftRes.json.prescription.id}/approve`, {
      method: 'POST',
      body: { doctor_verified: true },
      cookie
    });
    assert.equal(approveRes.status, 200);

    // Attempt transcript edit after consultation completion -> must be rejected (409)
    const completedPatch = await apiFetch(`${baseUrl}/api/consultations/${consultationId}/transcript`, {
      method: 'PATCH',
      body: { transcript_text: 'Tampered after completion', diagnosis: 'Changed diagnosis' },
      cookie
    });
    assert.equal(completedPatch.status, 409);

    const stored = db.prepare('SELECT clinical_notes, diagnosis, status FROM consultations WHERE id = ?').get(consultationId);
    assert.equal(stored.status, 'completed');
    assert.equal(stored.clinical_notes, 'Updated active notes');
    assert.equal(stored.diagnosis, 'Viral fever');

    // Also cannot create a new prescription draft on a completed consultation
    const newDraftOnCompleted = await apiFetch(`${baseUrl}/api/prescriptions`, {
      method: 'POST',
      body: {
        consultation_id: consultationId,
        hospital_id: BCC_HOSPITAL_ID,
        patient_id: LAKSHMI_PATIENT_ID,
        items: [{ medicine_name: 'Paracetamol', dosage: '1 tablet', frequency: 'OD', duration: '3 days' }]
      },
      cookie
    });
    assert.equal(newDraftOnCompleted.status, 409);
  } finally {
    await stopServer(server, db);
  }
});

test('Phase 1 Hardening: Allergy validation revalidates manual/edited medicines on save and requires explicit acknowledgment on approval', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const cookie = await loginDoctor(baseUrl);

    // Aarav Sharma has primary hospital Janata General (402) and recorded Penicillin allergy
    const consultRes = await apiFetch(`${baseUrl}/api/consultations`, {
      method: 'POST',
      body: {
        hospital_id: JANATA_HOSPITAL_ID,
        patient_id: AARAV_PATIENT_ID,
        chief_complaint: 'Dental pain'
      },
      cookie
    });
    assert.equal(consultRes.status, 201);
    const consultationId = consultRes.json.consultation.id;

    // 1. Save manually entered safe medicine first -> 0 allergy warnings
    const safeSave = await apiFetch(`${baseUrl}/api/prescriptions`, {
      method: 'POST',
      body: {
        consultation_id: consultationId,
        hospital_id: JANATA_HOSPITAL_ID,
        patient_id: AARAV_PATIENT_ID,
        items: [
          {
            medicine_name: 'Paracetamol',
            strength: '650 mg',
            dosage: '1 tablet',
            frequency: 'Twice daily (1-0-1)',
            duration: '3 days'
          }
        ]
      },
      cookie
    });
    assert.equal(safeSave.status, 201);
    assert.equal(safeSave.json.allergyWarnings.length, 0);
    assert.match(safeSave.json.safetyNotice, /does not guarantee medication safety/i);
    const rxId = safeSave.json.prescription.id;

    // 2. Doctor manually edits item to Amoxicillin (no medicine_id supplied) -> PUT surfaces allergy warning
    const conflictEdit = await apiFetch(`${baseUrl}/api/prescriptions/${rxId}`, {
      method: 'PUT',
      body: {
        items: [
          {
            medicine_name: 'Amoxicillin',
            strength: '500 mg',
            dosage: '1 capsule',
            frequency: 'Three times daily (1-1-1)',
            duration: '5 days'
          }
        ]
      },
      cookie
    });
    assert.equal(conflictEdit.status, 200);
    assert.equal(conflictEdit.json.allergyWarnings.length, 1);
    assert.match(conflictEdit.json.allergyWarnings[0].warning, /Allergy Record Match.*Penicillin/i);
    assert.match(conflictEdit.json.safetyNotice, /limited built-in reference catalog/i);

    // 3. Approval without explicit allergy acknowledgment must be blocked (409)
    const blockedApprove = await apiFetch(`${baseUrl}/api/prescriptions/${rxId}/approve`, {
      method: 'POST',
      body: { doctor_verified: true },
      cookie
    });
    assert.equal(blockedApprove.status, 409);
    assert.equal(blockedApprove.json.requiresAllergyAcknowledgment, true);
    assert.equal(blockedApprove.json.allergyWarnings.length, 1);

    // 4. Approval with explicit clinician allergy acknowledgment succeeds and audits acknowledgment
    const ackApprove = await apiFetch(`${baseUrl}/api/prescriptions/${rxId}/approve`, {
      method: 'POST',
      body: { doctor_verified: true, allergy_warnings_acknowledged: true },
      cookie
    });
    assert.equal(ackApprove.status, 200);
    assert.equal(ackApprove.json.prescription.status, 'approved');
    assert.equal(ackApprove.json.allergyWarnings.length, 1);

    const audit = db.prepare(
      `SELECT metadata_json FROM audit_logs WHERE entity_id = ? AND action = 'PRESCRIPTION_APPROVED'`
    ).get(rxId);
    const meta = JSON.parse(audit.metadata_json);
    assert.equal(meta.allergyConflictCount, 1);
    assert.equal(meta.allergyAcknowledged, true);
  } finally {
    await stopServer(server, db);
  }
});

test('Phase 1 Hardening: Missing prescription fields and advice stay empty instead of being fabricated', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const cookie = await loginDoctor(baseUrl);

    const extractRes = await apiFetch(`${baseUrl}/api/prescriptions/extract`, {
      method: 'POST',
      body: {
        transcript: 'Paracetamol 650 mg.',
        patient_id: LAKSHMI_PATIENT_ID,
        hospital_id: BCC_HOSPITAL_ID
      },
      cookie
    });
    assert.equal(extractRes.status, 200);
    const item = extractRes.json.extractedItems[0];
    assert.equal(item.dosage, '');
    assert.equal(item.frequency, '');
    assert.equal(item.duration, '');
    assert.equal(item.instructions, '');
    assert.equal(item.needsReview, true);

    const consultRes = await apiFetch(`${baseUrl}/api/consultations`, {
      method: 'POST',
      body: { hospital_id: BCC_HOSPITAL_ID, patient_id: LAKSHMI_PATIENT_ID, chief_complaint: 'Missing fields test' },
      cookie
    });
    const draftRes = await apiFetch(`${baseUrl}/api/prescriptions`, {
      method: 'POST',
      body: {
        consultation_id: consultRes.json.consultation.id,
        hospital_id: BCC_HOSPITAL_ID,
        patient_id: LAKSHMI_PATIENT_ID,
        transcript_text: 'Paracetamol 650 mg.',
        clinical_extraction: extractRes.json.clinicalExtraction,
        extraction_review: {
          status: 'needs_review',
          unresolvedIssues: [],
          resolvedIssues: [],
          identityMismatchAcknowledged: false
        },
        items: [item]
      },
      cookie
    });
    assert.equal(draftRes.status, 201);

    const fetched = await apiFetch(
      `${baseUrl}/api/prescriptions/${draftRes.json.prescription.id}?hospitalId=${BCC_HOSPITAL_ID}`,
      { cookie }
    );
    assert.equal(fetched.status, 200);
    assert.equal(fetched.json.prescription.general_advice, '');
    assert.equal(fetched.json.items[0].dosage, '');
    assert.equal(fetched.json.items[0].frequency, '');
    assert.equal(fetched.json.items[0].duration, '');
    assert.equal(fetched.json.items[0].instructions, '');

    const blockedApprove = await apiFetch(`${baseUrl}/api/prescriptions/${draftRes.json.prescription.id}/approve`, {
      method: 'POST',
      body: { doctor_verified: true },
      cookie
    });
    assert.equal(blockedApprove.status, 400);
  } finally {
    await stopServer(server, db);
  }
});
