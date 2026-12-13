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

// ── Phase 4 Tests ────────────────────────────────────────────────────────────

test('Phase 4: 1. Patient viewing own approved prescriptions & 3. unapproved drafts are hidden', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    // Log in as Aarav (Patient)
    const login = await apiFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'aarav.patient@demo.mediscribe.local', password: 'DemoPass@2026' }
    });
    assert.equal(login.status, 200);
    const cookie = extractCookie(login.setCookie);

    // Fetch prescriptions via patient portal
    const rxRes = await apiFetch(`${baseUrl}/api/patients/prescriptions`, { cookie });
    assert.equal(rxRes.status, 200);
    assert.ok(Array.isArray(rxRes.json.prescriptions));

    // Aarav has 1 seeded approved prescription (RX-DEMO-0001)
    const aaravRxs = rxRes.json.prescriptions;
    assert.ok(aaravRxs.length >= 1, 'Should find seeded approved prescription');
    assert.equal(aaravRxs[0].prescription_number, 'RX-DEMO-0001');
    assert.equal(aaravRxs[0].status, 'approved');
    assert.ok(aaravRxs[0].items.length > 0, 'Prescription items must be included');

    // Verify unapproved drafts are hidden from patient portal
    // Insert a consultation and a draft prescription for Aarav to verify filtering
    const draftConsultId = '00000000-0000-4000-8000-000000000599';
    db.prepare(`
      INSERT INTO consultations (id, hospital_id, doctor_id, patient_id, status, chief_complaint, started_at, created_at, updated_at)
      VALUES (?, '00000000-0000-4000-8000-000000000402', '00000000-0000-4000-8000-000000000501', '00000000-0000-4000-8000-000000000601', 'in_progress', 'Draft test', '2026-11-30T10:00:00Z', '2026-11-30T10:00:00Z', '2026-11-30T10:00:00Z')
    `).run(draftConsultId);

    db.prepare(`
      INSERT INTO prescriptions (
        id, prescription_number, consultation_id, hospital_id, doctor_id, patient_id,
        status, speech_language, transcript_text, created_at, updated_at
      ) VALUES ('rx-draft-test-1', 'RX-DRAFT-HIDDEN', ?,
                '00000000-0000-4000-8000-000000000402', '00000000-0000-4000-8000-000000000501',
                '00000000-0000-4000-8000-000000000601', 'draft', 'en-IN', 'Test',
                '2026-11-30T10:00:00Z', '2026-11-30T10:00:00Z')
    `).run(draftConsultId);

    const rxResAfter = await apiFetch(`${baseUrl}/api/patients/prescriptions`, { cookie });
    const hiddenDraft = rxResAfter.json.prescriptions.find((r) => r.prescription_number === 'RX-DRAFT-HIDDEN');
    assert.equal(hiddenDraft, undefined, 'Unapproved draft must NEVER appear in patient portal');
    const directDraft = await apiFetch(`${baseUrl}/api/prescriptions/rx-draft-test-1`, { cookie });
    assert.equal(directDraft.status, 403, 'Patient must not fetch an unapproved draft directly');
  } finally {
    await stopServer(server, db);
  }
});

test('Phase 4: 2. Patient denied access to another patient records', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    // Log in as Aarav (Patient)
    const loginAarav = await apiFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'aarav.patient@demo.mediscribe.local', password: 'DemoPass@2026' }
    });
    const aaravCookie = extractCookie(loginAarav.setCookie);

    // Create a prescription belonging to Lakshmi Devi
    const rxLakshmiId = 'rx-lakshmi-test';
    const lakshmiConsultId = '00000000-0000-4000-8000-000000000598';
    db.prepare(`
      INSERT INTO consultations (id, hospital_id, doctor_id, patient_id, status, chief_complaint, started_at, created_at, updated_at)
      VALUES (?, '00000000-0000-4000-8000-000000000401', '00000000-0000-4000-8000-000000000501', '00000000-0000-4000-8000-000000000602', 'completed', 'Lakshmi consult', '2026-11-30T10:00:00Z', '2026-11-30T10:00:00Z', '2026-11-30T10:00:00Z')
    `).run(lakshmiConsultId);

    db.prepare(`
      INSERT INTO prescriptions (
        id, prescription_number, consultation_id, hospital_id, doctor_id, patient_id,
        status, speech_language, transcript_text, approved_at, created_at, updated_at
      ) VALUES (?, 'RX-LAKSHMI-1', ?,
                '00000000-0000-4000-8000-000000000401', '00000000-0000-4000-8000-000000000501',
                '00000000-0000-4000-8000-000000000602', 'approved', 'en-IN', 'Notes',
                '2026-11-30T10:00:00Z', '2026-11-30T10:00:00Z', '2026-11-30T10:00:00Z')
    `).run(rxLakshmiId, lakshmiConsultId);

    // Aarav attempts to access Lakshmi's prescription directly via /api/prescriptions/:id
    const directAccess = await apiFetch(`${baseUrl}/api/prescriptions/${rxLakshmiId}`, { cookie: aaravCookie });
    assert.equal(directAccess.status, 403, 'Patient must be rejected when accessing another patient prescription');
    const consultationAccess = await apiFetch(`${baseUrl}/api/consultations/${lakshmiConsultId}`, {
      cookie: aaravCookie
    });
    assert.equal(consultationAccess.status, 403, 'Patient must be rejected when accessing another patient consultation');

    // Aarav attempts to access doctor consultation patient list
    const doctorEndpoint = await apiFetch(`${baseUrl}/api/consultations/patients?hospitalId=00000000-0000-4000-8000-000000000401`, {
      cookie: aaravCookie
    });
    assert.equal(doctorEndpoint.status, 403, 'Patient must be rejected from doctor consultation routes');
  } finally {
    await stopServer(server, db);
  }
});

test('Phase 4: 4. Granting consent, 5. Authorized cross-hospital access, 6. Denial without consent', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    // Dr. Ananya login (affiliated with Bengaluru Care Clinic 401 & Janata General Hospital 402)
    const docLogin = await apiFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'dr.ananya@demo.mediscribe.local', password: 'DemoPass@2026' }
    });
    const docCookie = extractCookie(docLogin.setCookie);

    const bccHospitalId = '00000000-0000-4000-8000-000000000401'; // Bengaluru Care Clinic
    const aaravPatientId = '00000000-0000-4000-8000-000000000601'; // Aarav (primary hospital: Janata General 402)

    // 6. DENIAL WITHOUT CONSENT: Dr. Ananya at Bengaluru Care Clinic (401) attempts to view Aarav's history without consent
    const accessWithoutConsent = await apiFetch(
      `${baseUrl}/api/consultations/patient-history/${aaravPatientId}?hospitalId=${bccHospitalId}`,
      { cookie: docCookie }
    );
    assert.equal(accessWithoutConsent.status, 403, 'Cross-hospital access must be rejected without active consent');
    assert.equal(accessWithoutConsent.json.requiresConsent, true);

    // 4. GRANTING VALID CONSENT: Aarav logs in and grants consent to Bengaluru Care Clinic (401)
    const aaravLogin = await apiFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'aarav.patient@demo.mediscribe.local', password: 'DemoPass@2026' }
    });
    const aaravCookie = extractCookie(aaravLogin.setCookie);

    const grantRes = await apiFetch(`${baseUrl}/api/patients/consents`, {
      method: 'POST',
      body: {
        granted_to_hospital_id: bccHospitalId,
        scope: 'full_history',
        expires_at: '2030-01-01T00:00:00.000Z'
      },
      cookie: aaravCookie
    });
    assert.equal(grantRes.status, 201, 'Consent should be created successfully');
    const consentId = grantRes.json.consent.id;
    assert.ok(consentId);

    // 5. AUTHORIZED CROSS-HOSPITAL ACCESS: Dr. Ananya at Bengaluru Care Clinic tries again
    const accessWithConsent = await apiFetch(
      `${baseUrl}/api/consultations/patient-history/${aaravPatientId}?hospitalId=${bccHospitalId}`,
      { cookie: docCookie }
    );
    assert.equal(accessWithConsent.status, 200, 'Cross-hospital access must be allowed with active consent');
    assert.equal(accessWithConsent.json.hasActiveConsent, true);
    assert.equal(accessWithConsent.json.scope, 'full_history');
    assert.ok(accessWithConsent.json.prescriptions.length > 0, 'Prescriptions should now be viewable');
  } finally {
    await stopServer(server, db);
  }
});

test('Phase 4: 7. Denial after expiration & 8. Denial immediately after revocation & 9. Unauthorized modification', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const bccHospitalId = '00000000-0000-4000-8000-000000000401';
    const aaravPatientId = '00000000-0000-4000-8000-000000000601';

    // Doctor login
    const docLogin = await apiFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'dr.ananya@demo.mediscribe.local', password: 'DemoPass@2026' }
    });
    const docCookie = extractCookie(docLogin.setCookie);

    // Aarav login
    const aaravLogin = await apiFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'aarav.patient@demo.mediscribe.local', password: 'DemoPass@2026' }
    });
    const aaravCookie = extractCookie(aaravLogin.setCookie);

    // 7. EXPIRATION TEST: Insert expired consent
    const expiredConsentId = 'consent-expired-test';
    db.prepare(`
      INSERT INTO patient_consents (id, patient_id, granted_to_hospital_id, scope, status, granted_at, expires_at)
      VALUES (?, ?, ?, 'full_history', 'active', '2025-01-01T00:00:00Z', '2025-01-02T00:00:00Z')
    `).run(expiredConsentId, aaravPatientId, bccHospitalId);

    const accessExpired = await apiFetch(
      `${baseUrl}/api/consultations/patient-history/${aaravPatientId}?hospitalId=${bccHospitalId}`,
      { cookie: docCookie }
    );
    assert.equal(accessExpired.status, 403, 'Expired consent must be rejected');

    // 4b. Grant fresh active consent
    const freshGrant = await apiFetch(`${baseUrl}/api/patients/consents`, {
      method: 'POST',
      body: {
        granted_to_hospital_id: bccHospitalId,
        scope: 'full_history',
        expires_at: '2030-01-01T00:00:00.000Z'
      },
      cookie: aaravCookie
    });
    assert.equal(freshGrant.status, 201);
    const activeConsentId = freshGrant.json.consent.id;

    // Verify accessible right now
    const checkActive = await apiFetch(
      `${baseUrl}/api/consultations/patient-history/${aaravPatientId}?hospitalId=${bccHospitalId}`,
      { cookie: docCookie }
    );
    assert.equal(checkActive.status, 200);

    // 9. UNAUTHORIZED CONSENT MODIFICATION: Doctor or another patient attempts to revoke Aarav's consent
    const unauthorizedRevoke = await apiFetch(`${baseUrl}/api/patients/consents/${activeConsentId}/revoke`, {
      method: 'POST',
      cookie: docCookie // Doctor role trying patient consent endpoint
    });
    assert.equal(unauthorizedRevoke.status, 403, 'Doctor cannot modify patient consent');

    // 8. REVOCATION TEST: Aarav revokes his own consent
    const revokeRes = await apiFetch(`${baseUrl}/api/patients/consents/${activeConsentId}/revoke`, {
      method: 'POST',
      cookie: aaravCookie
    });
    assert.equal(revokeRes.status, 200, 'Patient can revoke own consent');

    // Immediately verify doctor access is blocked
    const checkAfterRevoke = await apiFetch(
      `${baseUrl}/api/consultations/patient-history/${aaravPatientId}?hospitalId=${bccHospitalId}`,
      { cookie: docCookie }
    );
    assert.equal(checkAfterRevoke.status, 403, 'Access must be blocked IMMEDIATELY following revocation');
  } finally {
    await stopServer(server, db);
  }
});

test('Phase 4: 10. Audit log creation on consent grant, revoke, and access attempts', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const bccHospitalId = '00000000-0000-4000-8000-000000000401';
    const aaravPatientId = '00000000-0000-4000-8000-000000000601';

    // Doctor login
    const docLogin = await apiFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'dr.ananya@demo.mediscribe.local', password: 'DemoPass@2026' }
    });
    const docCookie = extractCookie(docLogin.setCookie);

    // Trigger unauthorized attempt
    await apiFetch(
      `${baseUrl}/api/consultations/patient-history/${aaravPatientId}?hospitalId=${bccHospitalId}`,
      { cookie: docCookie }
    );

    // Verify audit log has the blocked attempt
    const blockedLogs = db.prepare(
      `SELECT * FROM audit_logs WHERE action = 'UNAUTHORIZED_CROSS_HOSPITAL_HISTORY_ACCESS_BLOCKED'`
    ).all();
    assert.ok(blockedLogs.length >= 1, 'Audit log must record unauthorized cross-hospital access attempts');

    // Patient logs in and grants consent
    const aaravLogin = await apiFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'aarav.patient@demo.mediscribe.local', password: 'DemoPass@2026' }
    });
    const aaravCookie = extractCookie(aaravLogin.setCookie);

    const grant = await apiFetch(`${baseUrl}/api/patients/consents`, {
      method: 'POST',
      body: { granted_to_hospital_id: bccHospitalId, scope: 'prescriptions_only' },
      cookie: aaravCookie
    });
    const consentId = grant.json.consent.id;

    // Verify audit log recorded CONSENT_GRANTED
    const grantLogs = db.prepare(
      `SELECT * FROM audit_logs WHERE action = 'CONSENT_GRANTED' AND entity_id = ?`
    ).all(consentId);
    assert.equal(grantLogs.length, 1, 'Audit log must record CONSENT_GRANTED');

    // Doctor accesses authorized records
    await apiFetch(
      `${baseUrl}/api/consultations/patient-history/${aaravPatientId}?hospitalId=${bccHospitalId}`,
      { cookie: docCookie }
    );

    const accessLogs = db.prepare(
      `SELECT * FROM audit_logs WHERE action = 'AUTHORIZED_PATIENT_HISTORY_ACCESSED'`
    ).all();
    assert.ok(accessLogs.length >= 1, 'Audit log must record AUTHORIZED_PATIENT_HISTORY_ACCESSED');

    // Patient revokes consent
    await apiFetch(`${baseUrl}/api/patients/consents/${consentId}/revoke`, {
      method: 'POST',
      cookie: aaravCookie
    });

    const revokeLogs = db.prepare(
      `SELECT * FROM audit_logs WHERE action = 'CONSENT_REVOKED' AND entity_id = ?`
    ).all(consentId);
    assert.equal(revokeLogs.length, 1, 'Audit log must record CONSENT_REVOKED');
  } finally {
    await stopServer(server, db);
  }
});

test('Phase 4 regression: revoked cross-hospital consent leaves only existing local records accessible', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const hospitalId = '00000000-0000-4000-8000-000000000401';
    const patientId = '00000000-0000-4000-8000-000000000601';
    const doctorLogin = await apiFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'dr.ananya@demo.mediscribe.local', password: 'DemoPass@2026' }
    });
    const doctorCookie = extractCookie(doctorLogin.setCookie);
    const patientLogin = await apiFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'aarav.patient@demo.mediscribe.local', password: 'DemoPass@2026' }
    });
    const patientCookie = extractCookie(patientLogin.setCookie);

    const grant = await apiFetch(`${baseUrl}/api/patients/consents`, {
      method: 'POST',
      body: { granted_to_hospital_id: hospitalId, scope: 'full_history' },
      cookie: patientCookie
    });
    assert.equal(grant.status, 201);

    const localConsultation = await apiFetch(`${baseUrl}/api/consultations`, {
      method: 'POST',
      body: {
        hospital_id: hospitalId,
        patient_id: patientId,
        chief_complaint: 'Synthetic local follow-up',
        clinical_notes: 'Synthetic local note'
      },
      cookie: doctorCookie
    });
    assert.equal(localConsultation.status, 201);
    const localConsultationId = localConsultation.json.consultation.id;
    db.prepare(
      `UPDATE consultations SET status = 'completed', completed_at = ? WHERE id = ?`
    ).run(new Date().toISOString(), localConsultationId);

    const revoke = await apiFetch(`${baseUrl}/api/patients/consents/${grant.json.consent.id}/revoke`, {
      method: 'POST',
      cookie: patientCookie
    });
    assert.equal(revoke.status, 200);

    const history = await apiFetch(
      `${baseUrl}/api/consultations/patient-history/${patientId}?hospitalId=${hospitalId}`,
      { cookie: doctorCookie }
    );
    assert.equal(history.status, 200, 'Existing same-hospital records remain available');
    assert.equal(history.json.scope, 'local_only');
    assert.equal(history.json.hasActiveConsent, false);
    assert.ok(history.json.consultations.some((item) => item.id === localConsultationId));
    assert.ok(history.json.consultations.every((item) => item.hospital_id === hospitalId));
    assert.ok(history.json.prescriptions.every((item) => item.hospital_id === hospitalId));

    const remotePrescription = await apiFetch(
      `${baseUrl}/api/prescriptions/00000000-0000-4000-8000-000000000801?hospitalId=${hospitalId}`,
      { cookie: doctorCookie }
    );
    assert.equal(remotePrescription.status, 403);
    const remoteConsultation = await apiFetch(
      `${baseUrl}/api/consultations/00000000-0000-4000-8000-000000000701?hospitalId=${hospitalId}`,
      { cookie: doctorCookie }
    );
    assert.equal(remoteConsultation.status, 403);
  } finally {
    await stopServer(server, db);
  }
});

test('Phase 4 regression: direct record retrieval enforces hospital context and prescriptions-only scope', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const hospitalId = '00000000-0000-4000-8000-000000000401';
    const patientId = '00000000-0000-4000-8000-000000000601';
    const consultationId = '00000000-0000-4000-8000-000000000701';
    const prescriptionId = '00000000-0000-4000-8000-000000000801';
    const doctorLogin = await apiFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'dr.ananya@demo.mediscribe.local', password: 'DemoPass@2026' }
    });
    const doctorCookie = extractCookie(doctorLogin.setCookie);
    const patientLogin = await apiFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'aarav.patient@demo.mediscribe.local', password: 'DemoPass@2026' }
    });
    const patientCookie = extractCookie(patientLogin.setCookie);

    const missingContext = await apiFetch(`${baseUrl}/api/prescriptions/${prescriptionId}`, { cookie: doctorCookie });
    assert.equal(missingContext.status, 400);
    const unauthorizedPrescription = await apiFetch(
      `${baseUrl}/api/prescriptions/${prescriptionId}?hospitalId=${hospitalId}`,
      { cookie: doctorCookie }
    );
    assert.equal(unauthorizedPrescription.status, 403);
    const unauthorizedConsultation = await apiFetch(
      `${baseUrl}/api/consultations/${consultationId}?hospitalId=${hospitalId}`,
      { cookie: doctorCookie }
    );
    assert.equal(unauthorizedConsultation.status, 403);
    const unauthorizedConsultationPrescription = await apiFetch(
      `${baseUrl}/api/prescriptions/consultation/${consultationId}?hospitalId=${hospitalId}`,
      { cookie: doctorCookie }
    );
    assert.equal(unauthorizedConsultationPrescription.status, 403);

    db.prepare(`
      INSERT INTO patient_consents
        (id, patient_id, granted_to_hospital_id, scope, status, granted_at, expires_at)
      VALUES ('consent-expired-direct', ?, ?, 'full_history', 'active', '2025-01-01T00:00:00.000Z', '2025-01-02T00:00:00.000Z')
    `).run(patientId, hospitalId);
    const expiredDirectPrescription = await apiFetch(
      `${baseUrl}/api/prescriptions/${prescriptionId}?hospitalId=${hospitalId}`,
      { cookie: doctorCookie }
    );
    assert.equal(expiredDirectPrescription.status, 403);

    const grant = await apiFetch(`${baseUrl}/api/patients/consents`, {
      method: 'POST',
      body: { granted_to_hospital_id: hospitalId, scope: 'prescriptions_only' },
      cookie: patientCookie
    });
    assert.equal(grant.status, 201);

    const directPrescription = await apiFetch(
      `${baseUrl}/api/prescriptions/${prescriptionId}?hospitalId=${hospitalId}`,
      { cookie: doctorCookie }
    );
    assert.equal(directPrescription.status, 200);
    assert.equal(directPrescription.json.prescription.status, 'approved');
    assert.equal(directPrescription.json.prescription.transcript_text, undefined);
    assert.equal(directPrescription.json.prescription.general_advice, undefined);
    assert.equal(directPrescription.json.patient.allergies_json, undefined);

    const consultationPrescription = await apiFetch(
      `${baseUrl}/api/prescriptions/consultation/${consultationId}?hospitalId=${hospitalId}`,
      { cookie: doctorCookie }
    );
    assert.equal(consultationPrescription.status, 200);
    assert.equal(consultationPrescription.json.prescription.transcript_text, undefined);
    assert.equal(consultationPrescription.json.prescription.general_advice, undefined);

    const directConsultation = await apiFetch(
      `${baseUrl}/api/consultations/${consultationId}?hospitalId=${hospitalId}`,
      { cookie: doctorCookie }
    );
    assert.equal(directConsultation.status, 403, 'Prescriptions-only consent cannot expose consultation notes');

    const patientHistory = await apiFetch(
      `${baseUrl}/api/consultations/patient-history/${patientId}?hospitalId=${hospitalId}`,
      { cookie: doctorCookie }
    );
    assert.equal(patientHistory.status, 200);
    assert.equal(patientHistory.json.consultations.length, 0);
    assert.ok(patientHistory.json.prescriptions.length > 0);
  } finally {
    await stopServer(server, db);
  }
});

test('Phase 4 regression: patient search excludes expired and doctor-specific consent for other doctors', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const hospitalId = '00000000-0000-4000-8000-000000000401';
    const patientId = '00000000-0000-4000-8000-000000000601';
    db.prepare(`
      INSERT INTO patient_consents
        (id, patient_id, granted_to_hospital_id, granted_to_doctor_id, scope, status, granted_at, expires_at)
      VALUES
        ('consent-other-doctor', ?, ?, '00000000-0000-4000-8000-000000000502', 'full_history', 'active', ?, '2030-01-01T00:00:00.000Z'),
        ('consent-expired-search', ?, ?, NULL, 'full_history', 'active', '2025-01-01T00:00:00.000Z', '2025-01-02T00:00:00.000Z')
    `).run(patientId, hospitalId, new Date().toISOString(), patientId, hospitalId);

    const doctorLogin = await apiFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'dr.ananya@demo.mediscribe.local', password: 'DemoPass@2026' }
    });
    const search = await apiFetch(
      `${baseUrl}/api/consultations/patients?hospitalId=${hospitalId}`,
      { cookie: extractCookie(doctorLogin.setCookie) }
    );
    assert.equal(search.status, 200);
    assert.equal(search.json.patients.some((patient) => patient.id === patientId), false);
  } finally {
    await stopServer(server, db);
  }
});

test('Phase 4 regression: prescription patient identity must match its consultation', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const hospitalId = '00000000-0000-4000-8000-000000000401';
    const doctorLogin = await apiFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'dr.ananya@demo.mediscribe.local', password: 'DemoPass@2026' }
    });
    const cookie = extractCookie(doctorLogin.setCookie);
    const consult = await apiFetch(`${baseUrl}/api/consultations`, {
      method: 'POST',
      body: {
        hospital_id: hospitalId,
        patient_id: '00000000-0000-4000-8000-000000000602'
      },
      cookie
    });
    assert.equal(consult.status, 201);

    const mismatchedDraft = await apiFetch(`${baseUrl}/api/prescriptions`, {
      method: 'POST',
      body: {
        consultation_id: consult.json.consultation.id,
        hospital_id: hospitalId,
        patient_id: '00000000-0000-4000-8000-000000000601',
        items: [{ medicine_name: 'Synthetic medicine' }]
      },
      cookie
    });
    assert.equal(mismatchedDraft.status, 400);
    assert.match(mismatchedDraft.json.error, /patient_id must match/i);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM prescriptions WHERE consultation_id = ?')
      .get(consult.json.consultation.id).count, 0);
  } finally {
    await stopServer(server, db);
  }
});

test('Phase 4 regression: medicine fields stay with each explicit medicine mention', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const doctorLogin = await apiFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'dr.ananya@demo.mediscribe.local', password: 'DemoPass@2026' }
    });
    const cookie = extractCookie(doctorLogin.setCookie);
    const extract = (transcript) => apiFetch(`${baseUrl}/api/prescriptions/extract`, {
      method: 'POST',
      body: {
        transcript,
        patient_id: '00000000-0000-4000-8000-000000000602',
        hospital_id: '00000000-0000-4000-8000-000000000401'
      },
      cookie
    });

    const response = await extract(
      'Paracetamol 650 mg 1 tablet twice daily for 3 days after food. Azithromycin 250 mg 2 tablets once daily for 5 days before food.'
    );
    assert.equal(response.status, 200);
    assert.equal(response.json.extractedItems.length, 2);
    const paracetamol = response.json.extractedItems.find((item) =>
      `${item.canonical_medicine_name} ${item.medicine_name}`.toLowerCase().includes('paracetamol'));
    const azithromycin = response.json.extractedItems.find((item) =>
      `${item.canonical_medicine_name} ${item.medicine_name}`.toLowerCase().includes('azithromycin'));
    assert.deepEqual(
      [paracetamol.strength, paracetamol.dosage, paracetamol.frequency, paracetamol.duration, paracetamol.instructions],
      ['650 mg', '1 tablet', 'Twice daily (1-0-1)', '3 days', 'After food']
    );
    assert.deepEqual(
      [azithromycin.strength, azithromycin.dosage, azithromycin.frequency, azithromycin.duration, azithromycin.instructions],
      ['250 mg', '2 tablets', 'Once daily (1-0-0)', '5 days', 'Before food / Empty stomach']
    );

    const ambiguous = await extract(
      'Prescribe Paracetamol 500 mg or 650 mg, 1 tablet once daily or twice daily. Prescribe Azithromycin.'
    );
    const unclearParacetamol = ambiguous.json.extractedItems.find((item) =>
      `${item.canonical_medicine_name} ${item.medicine_name}`.toLowerCase().includes('paracetamol'));
    const unclearAzithromycin = ambiguous.json.extractedItems.find((item) =>
      `${item.canonical_medicine_name} ${item.medicine_name}`.toLowerCase().includes('azithromycin'));
    assert.equal(unclearParacetamol.strength, '');
    assert.equal(unclearParacetamol.frequency, '');
    assert.equal(unclearParacetamol.duration, '');
    assert.equal(unclearParacetamol.needsReview, true);
    assert.deepEqual(unclearAzithromycin.missingFields, ['strength', 'dosage', 'frequency', 'duration']);

    const partialName = await extract('Paracetamolized 650 mg 1 tablet once daily for 3 days.');
    assert.equal(partialName.json.extractedItems.length, 0, 'Partial medicine-name matches must be rejected');

    const multilingual = await extract(
      'Paracetamol 650 mg 1 tablet din mein do baar 3 din खाने के बाद. Azithromycin 250 mg 1 tablet ondhu sala 2 dina ಊಟದ ನಂತರ.'
    );
    assert.equal(multilingual.status, 200);
    const hindi = multilingual.json.extractedItems.find((item) =>
      `${item.canonical_medicine_name} ${item.medicine_name}`.toLowerCase().includes('paracetamol'));
    const kannada = multilingual.json.extractedItems.find((item) =>
      `${item.canonical_medicine_name} ${item.medicine_name}`.toLowerCase().includes('azithromycin'));
    assert.equal(hindi.frequency, 'Twice daily (1-0-1)');
    assert.equal(hindi.duration, '3 days');
    assert.equal(hindi.instructions, 'After food');
    assert.equal(kannada.frequency, 'Once daily (1-0-0)');
    assert.equal(kannada.duration, '2 days');
    assert.equal(kannada.instructions, 'After food');
  } finally {
    await stopServer(server, db);
  }
});
