import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server.js';
import { importMedicineCatalog } from '../db/medicineCatalog.js';

function catalogRecord(sourceRecordId, name) {
  const terms = [{ value: name, kind: 'generic', language: 'en', sourceTermType: 'IN' }];
  if (sourceRecordId === 'SYN-SEARCH-1') {
    terms.push(
      { value: 'Brand Qelvetra', kind: 'brand', language: 'en', sourceTermType: 'BN' },
      { value: 'qelvetracin sodium', kind: 'alias', language: 'en', sourceTermType: 'SY' }
    );
  }
  return {
    sourceName: 'Synthetic medicine search fixture',
    sourceRecordId,
    sourceVersion: 'fixture-v1',
    name,
    termType: 'IN',
    language: 'en',
    region: 'TEST',
    sourceUrl: 'https://example.test/medicine-search',
    terms,
    identifiers: [{
      system: 'SyntheticCode',
      value: sourceRecordId,
      relationship: 'concept'
    }],
    formulations: []
  };
}

async function startServer({ withCatalog = true } = {}) {
  const { app, db } = await createApp({
    DB_PATH: ':memory:',
    DEMO_MODE: 'true',
    MEDICINE_CATALOG_AUTO_INIT: 'false'
  });
  if (withCatalog) {
    importMedicineCatalog(db, [
      catalogRecord('SYN-SEARCH-1', 'qelvetracin'),
      catalogRecord('SYN-SEARCH-2', 'qelvitracin')
    ]);
    await app.locals.medicineCatalog.refreshMatcher();
  }
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  return {
    app,
    db,
    server,
    baseUrl: `http://127.0.0.1:${server.address().port}`
  };
}

async function stopServer(server, db) {
  await new Promise((resolve) => server.close(resolve));
  db.close();
}

async function request(url, { method = 'GET', body, cookie } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (cookie) headers.Cookie = cookie;
  const response = await fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return {
    status: response.status,
    json: await response.json().catch(() => ({})),
    cacheControl: response.headers.get('cache-control'),
    setCookie: response.headers.get('set-cookie') || ''
  };
}

async function doctorCookie(baseUrl, email = 'dr.ananya@demo.mediscribe.local') {
  const response = await request(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    body: { email, password: 'DemoPass@2026' }
  });
  const match = response.setCookie.match(/mediscribe_token=([^;]+)/);
  return match ? `mediscribe_token=${match[1]}` : '';
}

test('medicine search and catalog status require an authenticated verified doctor', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const unauthenticated = await request(`${baseUrl}/api/medicines/search?q=qelv`);
    assert.equal(unauthenticated.status, 401);
    assert.equal((await request(`${baseUrl}/api/medicines/status`)).status, 401);

    const patientLogin = await request(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      body: { email: 'aarav.patient@demo.mediscribe.local', password: 'DemoPass@2026' }
    });
    const patientCookie = `mediscribe_token=${patientLogin.setCookie.match(/mediscribe_token=([^;]+)/)[1]}`;
    assert.equal((await request(`${baseUrl}/api/medicines/search?q=qelv`, { cookie: patientCookie })).status, 403);

    const pendingDoctorCookie = await doctorCookie(baseUrl, 'dr.kabir@demo.mediscribe.local');
    assert.equal((await request(`${baseUrl}/api/medicines/status`, { cookie: pendingDoctorCookie })).status, 403);

    const doctor = await doctorCookie(baseUrl);
    const status = await request(`${baseUrl}/api/medicines/status`, { cookie: doctor });
    assert.equal(status.status, 200);
    assert.equal(status.json.catalog.matcherStatus, 'ready');
    assert.equal(status.json.catalog.legacyFallbackAvailable, true);
  } finally {
    await stopServer(server, db);
  }
});

test('authenticated search returns exact, prefix, fuzzy, phonetic, unknown, and bounded results', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const cookie = await doctorCookie(baseUrl);
    const exact = await request(`${baseUrl}/api/medicines/search?q=qelvetracin`, { cookie });
    assert.equal(exact.status, 200);
    assert.equal(exact.cacheControl, 'no-store');
    assert.equal(exact.json.match.matchingMethod, 'exact');
    assert.equal(exact.json.match.sourceIdentifier.system, 'SyntheticCode');
    assert.equal(exact.json.match.legacyMedicineId, null);
    assert.equal(exact.json.match.regionalApplicability, 'TEST');
    assert.equal(exact.json.match.strength, undefined);
    assert.equal(exact.json.match.dosage, undefined);
    assert.equal(exact.json.match.frequency, undefined);
    assert.equal(exact.json.match.duration, undefined);

    const brand = await request(`${baseUrl}/api/medicines/search?q=Brand%20Qel`, { cookie });
    assert.ok(brand.json.candidates.some((candidate) =>
      candidate.matchedTerminology.kind === 'brand' &&
      candidate.matchingMethod === 'prefix'
    ));

    const fuzzy = await request(`${baseUrl}/api/medicines/search?q=qelvetracim`, { cookie });
    assert.ok(fuzzy.json.candidates.some((candidate) => candidate.matchingMethod === 'fuzzy'));
    assert.equal(fuzzy.json.confirmationRequired, true);

    const phonetic = await request(`${baseUrl}/api/medicines/search?q=qilvitrucin`, { cookie });
    assert.equal(phonetic.json.status, 'ambiguous');
    assert.ok(phonetic.json.candidates.some((candidate) => candidate.matchingMethod === 'phonetic'));
    assert.equal(phonetic.json.confirmationRequired, true);

    const unknown = await request(`${baseUrl}/api/medicines/search?q=zzzzzzsynthetic`, { cookie });
    assert.equal(unknown.json.status, 'unknown');
    assert.deepEqual(unknown.json.candidates, []);

    const limited = await request(`${baseUrl}/api/medicines/search?q=qelv&limit=1`, { cookie });
    assert.equal(limited.json.candidates.length, 1);
    assert.equal(limited.json.candidatesTruncated, true);
  } finally {
    await stopServer(server, db);
  }
});

test('medicine search rejects invalid and oversized queries and result limits', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const cookie = await doctorCookie(baseUrl);
    for (const url of [
      '/api/medicines/search?q=a',
      `/api/medicines/search?q=${'x'.repeat(81)}`,
      '/api/medicines/search?q=qelv&limit=0',
      '/api/medicines/search?q=qelv&limit=11',
      '/api/medicines/search?q=qelv&limit=1.5',
      '/api/medicines/search?q=qelv&q=other'
    ]) {
      assert.equal((await request(`${baseUrl}${url}`, { cookie })).status, 400, url);
    }
  } finally {
    await stopServer(server, db);
  }
});

test('empty terminology remains searchable through the legacy fallback', async () => {
  const { server, db, baseUrl } = await startServer({ withCatalog: false });
  try {
    const cookie = await doctorCookie(baseUrl);
    const status = await request(`${baseUrl}/api/medicines/status`, { cookie });
    assert.equal(status.json.catalog.status, 'legacy_only');
    assert.equal(status.json.catalog.legacyFallbackAvailable, true);

    const result = await request(`${baseUrl}/api/medicines/search?q=Paracetamol`, { cookie });
    assert.equal(result.status, 200);
    assert.equal(result.json.status, 'matched');
    assert.ok(result.json.candidates.some((candidate) => candidate.legacyMedicineId));
  } finally {
    await stopServer(server, db);
  }
});

test('application remains available when the bundled catalog file is missing', async () => {
  const { app, db } = await createApp({
    DB_PATH: ':memory:',
    DEMO_MODE: 'true',
    MEDICINE_CATALOG_AUTO_INIT: 'true',
    MEDICINE_CATALOG_PATH: path.join(os.tmpdir(), `missing-catalog-${Date.now()}.jsonl`)
  });
  const server = http.createServer(app);

  try {
    assert.equal(app.locals.medicineCatalog.getState().status, 'legacy_only');
    assert.equal(app.locals.medicineCatalog.getState().initializationError, 'bundle_missing');
    await new Promise((resolve) => server.listen(0, resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/health`);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).status, 'ok');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
});
