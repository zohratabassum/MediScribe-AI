import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { loadConfig } from '../config/env.js';
import { openDatabase } from '../db/connection.js';
import { seedDatabase } from '../db/seed.js';
import { createApp } from '../server.js';

// ─── Test 1: Config boots without secrets in demo mode ──────────────────────
test('env.js boots without .env or API keys in demo mode using ephemeral secret', () => {
  const cfg = loadConfig({ NODE_ENV: 'production', DEMO_MODE: 'true', JWT_SECRET: '' });
  assert.equal(cfg.demoMode, true);
  assert.equal(cfg.ephemeralSecret, true);
  assert.ok(cfg.jwtSecret.length >= 64, 'ephemeral secret should be 64+ hex chars');
});

// ─── Test 2: Config rejects production without JWT_SECRET ───────────────────
test('env.js refuses startup in non-demo production without JWT_SECRET', () => {
  assert.throws(() => {
    loadConfig({ NODE_ENV: 'production', DEMO_MODE: 'false', JWT_SECRET: '' });
  }, /JWT_SECRET must be set/);
});

// ─── Test 3: Schema, seed, source metadata, unclaimed patient, audit triggers ─
test('schema creates all 18 tables, seeds correctly, and audit_logs is append-only', async () => {  const db = await openDatabase(':memory:');

  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((r) => r.name);

  const expectedTables = [
    'users', 'admin_invitations', 'hospitals', 'doctor_profiles',
    'doctor_hospitals', 'patient_profiles', 'consultations', 'appointments', 'medicines',
    'medicine_catalog_entries', 'medicine_catalog_terms',
    'medicine_catalog_identifiers', 'medicine_catalog_formulations',
    'medicine_catalog_imports',
    'prescriptions', 'prescription_items', 'patient_consents', 'audit_logs'
  ];
  assert.equal(tables.length, 18, 'schema should contain the 13 application tables and 5 terminology tables');
  for (const name of expectedTables) {
    assert.ok(tables.includes(name), `Missing table: ${name}`);
  }

  const seedResult = seedDatabase(db);
  assert.equal(seedResult.seeded, true, 'First seed should insert data');

  // Idempotency: second call must skip gracefully
  const seedResult2 = seedDatabase(db);
  assert.equal(seedResult2.seeded, false, 'Second seed call should be a no-op');

  // Medicines must have traceable source metadata (no invented clinical info)
  const med = db.prepare(
    'SELECT source_name, source_url, verification_date, updated_at FROM medicines LIMIT 1'
  ).get();
  assert.ok(med.source_name, 'medicine must have source_name');
  assert.ok(med.source_url.startsWith('https://'), 'medicine source_url must be HTTPS');
  assert.ok(med.verification_date, 'medicine must have verification_date');
  assert.ok(med.updated_at, 'medicine must have updated_at');

  // Unclaimed walk-in patient must have user_id NULL
  const unclaimed = db.prepare(
    "SELECT user_id, account_status FROM patient_profiles WHERE patient_code = 'DEMO-PAT-1003'"
  ).get();
  assert.equal(unclaimed.user_id, null, 'unclaimed patient user_id must be NULL');
  assert.equal(unclaimed.account_status, 'unclaimed');

  // Audit log triggers must reject UPDATE and DELETE
  const logRow = db.prepare('SELECT id FROM audit_logs LIMIT 1').get();
  assert.ok(logRow, 'at least one audit log row must exist after seeding');

  assert.throws(
    () => db.prepare("UPDATE audit_logs SET action = 'TAMPERED' WHERE id = ?").run(logRow.id),
    /append-only/,
    'UPDATE on audit_logs must be rejected by trigger'
  );
  assert.throws(
    () => db.prepare('DELETE FROM audit_logs WHERE id = ?').run(logRow.id),
    /append-only/,
    'DELETE on audit_logs must be rejected by trigger'
  );

  db.close();
});

// ─── Test 4: Express /api/health and /api/meta ──────────────────────────────
test('Express /api/health and /api/meta respond correctly in demo mode', async () => {
  const { app, db } = await createApp({ DB_PATH: ':memory:', DEMO_MODE: 'true' });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();

  try {
    const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(healthRes.status, 200);
    const h = await healthRes.json();
    assert.equal(h.status, 'ok');
    assert.equal(h.db, 'connected');
    assert.equal(h.counts.hospitals, 2, 'should seed 2 demo hospitals');
    assert.equal(h.counts.medicines, 10, 'should seed 10 reference medicines');

    const metaRes = await fetch(`http://127.0.0.1:${port}/api/meta`);
    assert.equal(metaRes.status, 200);
    const m = await metaRes.json();
    assert.match(m.notices.voicePrivacy, /Browser speech may be processed by the browser vendor/i);
    assert.match(m.notices.voicePrivacy, /Sarvam audio is sent only after clinician consent/i);
    assert.match(m.notices.voicePrivacy, /does not persist raw audio recordings/i);
    assert.match(m.notices.doctorVerification, /manual demonstration verification/i);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
});

// ─── Test 5: File persistence — write → close → reopen → verify ─────────────
test('database persists records to disk and survives close/reopen', async () => {
  // Use a real temp file so we test actual disk I/O
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediscribe-test-'));
  const dbPath = path.join(tmpDir, 'persist-test.db');

  try {
    // Open fresh DB, insert a unique test row, close it
    const db1 = await openDatabase(dbPath);
    db1.prepare(
      "INSERT INTO users (id, email, password_hash, full_name, role, is_active, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)"
    ).run('persist-test-id-001', 'persist@test.local', 'hash', 'Persist Test User', 'patient', new Date().toISOString());
    assert.ok(fs.existsSync(dbPath), 'db file must exist after a write');
    db1.close();

    // Reopen from the saved file — verify the row is still there
    const db2 = await openDatabase(dbPath);
    const row = db2.prepare('SELECT email FROM users WHERE id = ?').get('persist-test-id-001');
    assert.ok(row, 'Row must survive close and reopen');
    assert.equal(row.email, 'persist@test.local', 'email must match what was written');
    db2.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ─── Test 6: Transaction atomicity — rollback on error leaves no partial writes ─
test('transaction rolls back cleanly on error leaving no partial writes', async () => {
  const db = await openDatabase(':memory:');

  // Insert a user to have a valid FK target
  db.prepare(
    "INSERT INTO users (id, email, password_hash, full_name, role, is_active, created_at) VALUES (?, ?, 'h', 'U', 'patient', 1, ?)"
  ).run('txn-user-1', 'txn@test.local', new Date().toISOString());

  const countBefore = db.prepare('SELECT COUNT(*) AS c FROM users').get().c;

  assert.throws(() => {
    db.transaction(() => {
      db.prepare(
        "INSERT INTO users (id, email, password_hash, full_name, role, is_active, created_at) VALUES (?, ?, 'h', 'U', 'patient', 1, ?)"
      ).run('txn-user-2', 'txn2@test.local', new Date().toISOString());

      // Force a constraint violation — duplicate email — to trigger rollback
      db.prepare(
        "INSERT INTO users (id, email, password_hash, full_name, role, is_active, created_at) VALUES (?, ?, 'h', 'U', 'patient', 1, ?)"
      ).run('txn-user-3', 'txn@test.local', new Date().toISOString()); // duplicate email
    })();
  });

  const countAfter = db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
  assert.equal(countAfter, countBefore, 'failed transaction must not leave partial inserts');

  db.close();
});
