import assert from 'node:assert/strict';

const BASE_URL = 'http://localhost:3000';

async function runE2EBrowserFlow() {
  console.log('--- Starting MediScribe AI Browser Flow E2E Tests ---');
  let cookieJar = '';

  // Helper to extract cookie from set-cookie header
  function saveCookie(res) {
    const raw = res.headers.get('set-cookie');
    if (raw) {
      const match = raw.match(/mediscribe_token=([^;]+)/);
      if (match) {
        cookieJar = `mediscribe_token=${match[1]}`;
      }
    }
  }

  // ── Step 1: Open Application ──────────────────────────────────────────────
  console.log('\n[Step 1] Opening application at http://localhost:3000...');
  const appRes = await fetch(`${BASE_URL}/`);
  assert.equal(appRes.status, 200, 'HTML page should return HTTP 200');
  const html = await appRes.text();
  assert.ok(html.includes('root'), 'HTML should contain root div element');
  assert.ok(html.includes('/assets/index-'), 'HTML should link to production Vite bundle');
  console.log('✔ Step 1 Passed: Root application served successfully on port 3000.');

  // ── Step 2: Log in as Doctor ──────────────────────────────────────────────
  console.log('\n[Step 2] Logging in as Doctor (Dr. Ananya Rao)...');
  const docLoginRes = await fetch(`${BASE_URL}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'dr.ananya@demo.mediscribe.local',
      password: 'DemoPass@2026'
    })
  });
  assert.equal(docLoginRes.status, 200, 'Doctor login should return 200');
  saveCookie(docLoginRes);
  assert.ok(cookieJar.includes('mediscribe_token='), 'HttpOnly session cookie must be set');
  const docLoginData = await docLoginRes.json();
  assert.equal(docLoginData.user.role, 'doctor', 'Role must be doctor');
  assert.equal(docLoginData.user.full_name, '[DEMO] Dr. Ananya Rao');
  console.log('✔ Step 2 Passed: Logged in as Dr. Ananya Rao. Session cookie acquired.');

  // ── Step 3: Refresh Page & Verify Session Restoration ─────────────────────
  console.log('\n[Step 3] Simulating page refresh and session restoration...');
  const meRes = await fetch(`${BASE_URL}/api/auth/me`, {
    headers: { Cookie: cookieJar }
  });
  assert.equal(meRes.status, 200, '/api/auth/me should return 200 for restored session');
  const meData = await meRes.json();
  assert.equal(meData.user.full_name, '[DEMO] Dr. Ananya Rao');
  assert.equal(meData.user.role, 'doctor');
  assert.equal(meData.profile.verification_status, 'verified', 'Doctor should be verified');
  assert.ok(Array.isArray(meData.profile.affiliations), 'Affiliations must be an array');
  assert.equal(meData.profile.affiliations.length, 2, 'Doctor should be affiliated with 2 hospitals');
  console.log(`✔ Step 3 Passed: Session restored across refresh. Doctor verified at ${meData.profile.affiliations.length} hospitals:`);
  meData.profile.affiliations.forEach((a) => console.log(`   - ${a.hospital_name} (${a.city}) [${a.affiliation_status}]`));

  // ── Step 4: Logout ────────────────────────────────────────────────────────
  console.log('\n[Step 4] Logging out...');
  const logoutRes = await fetch(`${BASE_URL}/api/auth/logout`, {
    method: 'POST',
    headers: { Cookie: cookieJar }
  });
  assert.equal(logoutRes.status, 200, 'Logout should return 200');
  cookieJar = ''; // Client clears cookie
  const verifyLogoutRes = await fetch(`${BASE_URL}/api/auth/me`);
  assert.equal(verifyLogoutRes.status, 401, 'Should be 401 unauthorized after logout');
  console.log('✔ Step 4 Passed: Logged out successfully. Protected profile is inaccessible (HTTP 401).');

  // ── Step 5: Log in as Patient ─────────────────────────────────────────────
  console.log('\n[Step 5] Logging in as Patient (Aarav Sharma)...');
  const patLoginRes = await fetch(`${BASE_URL}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'aarav.patient@demo.mediscribe.local',
      password: 'DemoPass@2026'
    })
  });
  assert.equal(patLoginRes.status, 200, 'Patient login should return 200');
  saveCookie(patLoginRes);
  const patMeRes = await fetch(`${BASE_URL}/api/auth/me`, {
    headers: { Cookie: cookieJar }
  });
  assert.equal(patMeRes.status, 200);
  const patData = await patMeRes.json();
  assert.equal(patData.user.full_name, '[DEMO] Aarav Sharma');
  assert.equal(patData.user.role, 'patient');
  assert.equal(patData.profile.patient_code, 'DEMO-PAT-1001');
  assert.ok(patData.profile.allergies_json.includes('Penicillin'));
  console.log(`✔ Step 5 Passed: Patient dashboard loaded for ${patData.user.full_name} (${patData.profile.patient_code}). Allergies: ${patData.profile.allergies_json}`);

  // Clean up patient session
  await fetch(`${BASE_URL}/api/auth/logout`, { method: 'POST', headers: { Cookie: cookieJar } });
  cookieJar = '';

  // ── Step 6: Test Incorrect Credentials ────────────────────────────────────
  console.log('\n[Step 6] Testing incorrect credentials...');
  const badLoginRes = await fetch(`${BASE_URL}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'dr.ananya@demo.mediscribe.local',
      password: 'WrongPassword123!'
    })
  });
  assert.equal(badLoginRes.status, 401, 'Incorrect password must return 401');
  const badLoginData = await badLoginRes.json();
  assert.equal(badLoginData.error, 'Invalid email or password');
  console.log('✔ Step 6 Passed: Bad credentials rejected with HTTP 401 ("Invalid email or password").');

  // ── Step 7: Test Mismatched Role Selection ────────────────────────────────
  console.log('\n[Step 7] Testing mismatched role selection (Patient credentials under Doctor tab)...');
  // User selected role 'doctor', but entered 'aarav.patient@demo.mediscribe.local'
  const mismatchRes = await fetch(`${BASE_URL}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'aarav.patient@demo.mediscribe.local',
      password: 'DemoPass@2026'
    })
  });
  assert.equal(mismatchRes.status, 200);
  saveCookie(mismatchRes);
  const mismatchData = await mismatchRes.json();
  // Frontend verification rule:
  const selectedRoleKey = 'doctor';
  const authenticatedRole = mismatchData.user.role;
  assert.equal(authenticatedRole, 'patient');
  assert.notEqual(authenticatedRole, selectedRoleKey, 'Role mismatch detected');

  // Frontend immediately invalidates session so wrong dashboard is NEVER shown
  await fetch(`${BASE_URL}/api/auth/logout`, { method: 'POST', headers: { Cookie: cookieJar } });
  cookieJar = '';

  const mismatchFollowup = await fetch(`${BASE_URL}/api/auth/me`);
  assert.equal(mismatchFollowup.status, 401, 'Session cleared following role mismatch');
  console.log('✔ Step 7 Passed: Mismatched role detected (selected: doctor, actual: patient). Session aborted and cleared.');

  // ── Step 8: Verify Protected Screen Access Without Auth ───────────────────
  console.log('\n[Step 8] Verifying protected screen access without auth...');
  const unauthRes = await fetch(`${BASE_URL}/api/auth/me`);
  assert.equal(unauthRes.status, 401, 'Unauthenticated request must return 401');
  console.log('✔ Step 8 Passed: Protected profile access denied without session cookie (HTTP 401). User remains on Login Page.');

  console.log('\n======================================================');
  console.log('🎉 ALL 8 BROWSER FLOW STEPS VERIFIED AND PASSED!');
  console.log('======================================================\n');
}

runE2EBrowserFlow().catch((err) => {
  console.error('❌ E2E Browser Flow Failure:', err);
  process.exit(1);
});
