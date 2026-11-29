import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import jwt from 'jsonwebtoken';
import { createApp } from '../server.js';
import { requireAuth, requireRole } from '../middleware/auth.js';

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Starts a fresh in-memory app and returns { server, port, db, config, baseUrl } */
async function startServer() {
  const { app, db, config } = await createApp({ DB_PATH: ':memory:', DEMO_MODE: 'true' });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  return { server, port, db, config, baseUrl: `http://127.0.0.1:${port}` };
}

/** Stops server and closes db */
async function stopServer(server, db) {
  await new Promise((resolve) => server.close(resolve));
  db.close();
}

/**
 * Makes a fetch call and parses the JSON body.
 * Passes cookies from a previous response Set-Cookie header when provided.
 */
async function apiFetch(url, { method = 'GET', body, cookie } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (cookie) headers['Cookie'] = cookie;
  const res = await fetch(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const json = await res.json();
  const setCookie = res.headers.get('set-cookie') ?? '';
  return { status: res.status, json, setCookie };
}

/** Extracts the mediscribe_token value from a Set-Cookie header */
function extractCookie(setCookieHeader) {
  const match = setCookieHeader.match(/mediscribe_token=([^;]+)/);
  return match ? `mediscribe_token=${match[1]}` : '';
}

// ── Tests ────────────────────────────────────────────────────────────────────

test('POST /api/auth/login — rejects missing body fields', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const { status, json } = await apiFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'test@test.com' }  // password missing
    });
    assert.equal(status, 400);
    assert.ok(json.error, 'should return an error message');
  } finally {
    await stopServer(server, db);
  }
});

test('POST /api/auth/login — rejects unknown email', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const { status, json } = await apiFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'nobody@nowhere.com', password: 'wrongpass' }
    });
    assert.equal(status, 401);
    assert.match(json.error, /Invalid email or password/i);
  } finally {
    await stopServer(server, db);
  }
});

test('POST /api/auth/login — rejects correct email with wrong password', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    // dr.ananya@demo.mediscribe.local is seeded with password DemoPass@2026
    const { status, json } = await apiFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'dr.ananya@demo.mediscribe.local', password: 'WrongPassword!' }
    });
    assert.equal(status, 401);
    assert.match(json.error, /Invalid email or password/i);
  } finally {
    await stopServer(server, db);
  }
});

test('POST /api/auth/login — succeeds for demo doctor with correct password', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const { status, json, setCookie } = await apiFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'dr.ananya@demo.mediscribe.local', password: 'DemoPass@2026' }
    });
    assert.equal(status, 200, `Expected 200 but got ${status}: ${JSON.stringify(json)}`);
    assert.ok(json.user, 'response should include user object');
    assert.equal(json.user.role, 'doctor', 'role must come from database, not request');
    assert.ok(!json.user.password_hash, 'password_hash must never be returned');
    assert.ok(!json.token, 'JWT token must not appear in response body');
    assert.match(setCookie, /mediscribe_token=/, 'HttpOnly session cookie must be set');
    assert.match(setCookie, /HttpOnly/, 'cookie must have HttpOnly flag');
  } finally {
    await stopServer(server, db);
  }
});

test('POST /api/auth/login — succeeds for demo hospital admin', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const { status, json } = await apiFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'admin.bengaluru@demo.mediscribe.local', password: 'DemoPass@2026' }
    });
    assert.equal(status, 200);
    assert.equal(json.user.role, 'hospital_admin');
  } finally {
    await stopServer(server, db);
  }
});

test('POST /api/auth/login — succeeds for demo patient', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const { status, json } = await apiFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'aarav.patient@demo.mediscribe.local', password: 'DemoPass@2026' }
    });
    assert.equal(status, 200);
    assert.equal(json.user.role, 'patient');
  } finally {
    await stopServer(server, db);
  }
});

test('GET /api/auth/me — returns 401 without a session cookie', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const { status } = await apiFetch(`${baseUrl}/api/auth/me`);
    assert.equal(status, 401);
  } finally {
    await stopServer(server, db);
  }
});

test('GET /api/auth/me — returns correct profile after login (doctor)', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const loginRes = await apiFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'dr.ananya@demo.mediscribe.local', password: 'DemoPass@2026' }
    });
    assert.equal(loginRes.status, 200);
    const cookie = extractCookie(loginRes.setCookie);
    assert.ok(cookie, 'must have extracted a valid cookie');

    const meRes = await apiFetch(`${baseUrl}/api/auth/me`, { cookie });
    assert.equal(meRes.status, 200);
    assert.equal(meRes.json.user.role, 'doctor');
    assert.ok(meRes.json.profile, 'doctor profile should be present');
    assert.ok(meRes.json.profile.verification_status, 'verification_status should be present');
    assert.ok(Array.isArray(meRes.json.profile.affiliations), 'affiliations should be an array');
    assert.ok(meRes.json.profile.affiliations.length > 0, 'Dr. Ananya should have affiliations');
    assert.ok(!meRes.json.user.password_hash, 'password_hash must never be returned');
  } finally {
    await stopServer(server, db);
  }
});

test('GET /api/auth/me — returns patient profile including patient_code', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const loginRes = await apiFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'aarav.patient@demo.mediscribe.local', password: 'DemoPass@2026' }
    });
    const cookie = extractCookie(loginRes.setCookie);

    const meRes = await apiFetch(`${baseUrl}/api/auth/me`, { cookie });
    assert.equal(meRes.status, 200);
    assert.ok(meRes.json.profile?.patient_code, 'patient_code should be present');
    assert.ok(meRes.json.profile?.account_status, 'account_status should be present');
  } finally {
    await stopServer(server, db);
  }
});

test('POST /api/auth/logout — succeeds and clears cookie', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const loginRes = await apiFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'dr.ananya@demo.mediscribe.local', password: 'DemoPass@2026' }
    });
    const cookie = extractCookie(loginRes.setCookie);

    const logoutRes = await apiFetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      cookie
    });
    assert.equal(logoutRes.status, 200);
    assert.match(logoutRes.json.message, /logged out/i);
    // Cookie should be cleared (Max-Age=0 or expires in past)
    assert.ok(
      logoutRes.setCookie.includes('mediscribe_token=;') ||
      logoutRes.setCookie.includes('Max-Age=0') ||
      logoutRes.setCookie.includes('Expires=') ||
      logoutRes.setCookie === '',
      'cookie should be cleared on logout'
    );
  } finally {
    await stopServer(server, db);
  }
});

test('GET /api/auth/me — returns 401 after logout', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const loginRes = await apiFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'dr.ananya@demo.mediscribe.local', password: 'DemoPass@2026' }
    });
    const cookie = extractCookie(loginRes.setCookie);

    await apiFetch(`${baseUrl}/api/auth/logout`, { method: 'POST', cookie });

    // The cookie is now gone on the client side; simulate by not sending it
    const meRes = await apiFetch(`${baseUrl}/api/auth/me`);
    assert.equal(meRes.status, 401, 'should be 401 after logout cookie is cleared');
  } finally {
    await stopServer(server, db);
  }
});

test('GET /api/auth/me — rejects a tampered JWT token', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const meRes = await apiFetch(`${baseUrl}/api/auth/me`, {
      cookie: 'mediscribe_token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmYWtlIn0.tampered'
    });
    assert.equal(meRes.status, 401);
  } finally {
    await stopServer(server, db);
  }
});

test('requireAuth — deactivated account is rejected even with valid token', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    // Log in first to get a valid token
    const loginRes = await apiFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'dr.ananya@demo.mediscribe.local', password: 'DemoPass@2026' }
    });
    assert.equal(loginRes.status, 200);
    const cookie = extractCookie(loginRes.setCookie);

    // Deactivate the account directly in the DB
    db.prepare("UPDATE users SET is_active = 0 WHERE email = ?")
      .run('dr.ananya@demo.mediscribe.local');

    // /me should now reject the still-valid token because the DB says inactive
    const meRes = await apiFetch(`${baseUrl}/api/auth/me`, { cookie });
    assert.equal(meRes.status, 403, 'deactivated account must be rejected with 403');
  } finally {
    await stopServer(server, db);
  }
});

test('requireAuth — rejects manipulated role in valid JWT token', async () => {
  const { server, db, config, baseUrl } = await startServer();
  try {
    // Find patient user id
    const patientUser = db.prepare("SELECT id FROM users WHERE role = 'patient' LIMIT 1").get();
    assert.ok(patientUser, 'patient user should exist');

    // Forge a valid token signed with server secret, but with role manipulated to 'doctor'
    const forgedToken = jwt.sign(
      { sub: patientUser.id, role: 'doctor' },
      config.jwtSecret,
      { expiresIn: '1h', issuer: 'mediscribe-ai' }
    );

    const meRes = await apiFetch(`${baseUrl}/api/auth/me`, {
      cookie: `mediscribe_token=${forgedToken}`
    });
    // The DB role is 'patient', but token claims 'doctor' -> mismatch rejected!
    assert.equal(meRes.status, 401);
    assert.match(meRes.json.error, /mismatch/i);
  } finally {
    await stopServer(server, db);
  }
});

test('requireAuth — rejects expired JWT token', async () => {
  const { server, db, config, baseUrl } = await startServer();
  try {
    const user = db.prepare("SELECT id, role FROM users LIMIT 1").get();
    const expiredToken = jwt.sign(
      { sub: user.id, role: user.role, exp: Math.floor(Date.now() / 1000) - 30 },
      config.jwtSecret
    );

    const meRes = await apiFetch(`${baseUrl}/api/auth/me`, {
      cookie: `mediscribe_token=${expiredToken}`
    });
    assert.equal(meRes.status, 401);
    assert.match(meRes.json.error, /expired|invalid/i);
  } finally {
    await stopServer(server, db);
  }
});

test('requireRole — allows authorized role and rejects unauthorized role', () => {
  const doctorOnly = requireRole('doctor');

  // 1. Unauthenticated request -> 401
  let resStatus = 0;
  let resJson = null;
  const res1 = {
    status(code) { resStatus = code; return this; },
    json(data) { resJson = data; return this; }
  };
  let nextCalled = false;
  doctorOnly({}, res1, () => { nextCalled = true; });
  assert.equal(resStatus, 401);
  assert.equal(nextCalled, false);
  assert.match(resJson.error, /Authentication required/i);

  // 2. Patient tries doctor-only endpoint -> 403 Forbidden
  const res2 = {
    status(code) { resStatus = code; return this; },
    json(data) { resJson = data; return this; }
  };
  nextCalled = false;
  doctorOnly({ user: { id: 'p1', role: 'patient' } }, res2, () => { nextCalled = true; });
  assert.equal(resStatus, 403);
  assert.equal(nextCalled, false);
  assert.match(resJson.error, /Access denied/i);

  // 3. Doctor tries doctor-only endpoint -> next() called
  nextCalled = false;
  doctorOnly({ user: { id: 'd1', role: 'doctor' } }, {}, () => { nextCalled = true; });
  assert.equal(nextCalled, true);
});

test('existing /api/health still returns 200 after auth routes added', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const { status, json } = await apiFetch(`${baseUrl}/api/health`);
    assert.equal(status, 200);
    assert.equal(json.status, 'ok');
  } finally {
    await stopServer(server, db);
  }
});
