import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server.js';
import { openDatabase } from '../db/connection.js';
import { seedDatabase } from '../db/seed.js';
import { importMedicineCatalog } from '../db/medicineCatalog.js';

const sourceUrl = 'https://download.nlm.nih.gov/rxnorm/RxNorm_full_prescribe_12072026.zip';

function catalogRecord(overrides = {}) {
  return {
    sourceName: 'RxNorm Current Prescribable Content',
    sourceRecordId: '12345',
    sourceVersion: '2026-12-07',
    name: 'Example ingredient 10 MG Oral Tablet',
    termType: 'SCD',
    language: 'en',
    region: 'US',
    sourceUrl,
    terms: [
      { value: 'Example ingredient', kind: 'generic', language: 'en', sourceTermType: 'IN' },
      { value: 'Example tablet', kind: 'alias', language: 'en', sourceTermType: 'SY' }
    ],
    identifiers: [
      { system: 'RxNorm', value: '12345', relationship: 'concept' },
      { system: 'RxNorm', value: '67890', relationship: 'active_ingredient' }
    ],
    formulations: [{
      sourceRecordId: '12345:67891:10 MG',
      name: 'Example ingredient 10 MG Oral Tablet',
      dosageForm: 'Oral Tablet',
      strength: '10 MG'
    }],
    ...overrides
  };
}

test('catalog import stores source-backed terms, identifiers, and formulations', async () => {
  const db = await openDatabase(':memory:');
  const result = importMedicineCatalog(db, [catalogRecord()]);

  assert.deepEqual(result, { inserted: 1, updated: 0, skipped: 0 });
  const entry = db.prepare('SELECT * FROM medicine_catalog_entries').get();
  assert.equal(entry.source_record_id, '12345');
  assert.equal(entry.region, 'US');
  assert.equal(
    db.prepare('SELECT term FROM medicine_catalog_terms WHERE term_kind = ?').get('generic').term,
    'Example ingredient'
  );
  assert.equal(
    db.prepare('SELECT identifier_value FROM medicine_catalog_identifiers WHERE relationship = ?')
      .get('active_ingredient').identifier_value,
    '67890'
  );
  assert.equal(
    db.prepare('SELECT strength FROM medicine_catalog_formulations').get().strength,
    '10 MG'
  );
  db.close();
});

test('repeated imports skip identical source versions and update the same source record', async () => {
  const db = await openDatabase(':memory:');
  const first = catalogRecord();

  assert.deepEqual(importMedicineCatalog(db, [first]), { inserted: 1, updated: 0, skipped: 0 });
  assert.deepEqual(importMedicineCatalog(db, [first]), { inserted: 0, updated: 0, skipped: 1 });
  assert.deepEqual(
    importMedicineCatalog(db, [{
      ...first,
      sourceVersion: '2027-01-04',
      name: 'Updated source name',
      terms: [{ value: 'Updated alias', kind: 'alias', sourceTermType: 'SY' }]
    }]),
    { inserted: 0, updated: 1, skipped: 0 }
  );

  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM medicine_catalog_entries').get().count, 1);
  assert.equal(db.prepare('SELECT preferred_name FROM medicine_catalog_entries').get().preferred_name, 'Updated source name');
  assert.equal(db.prepare('SELECT term FROM medicine_catalog_terms').get().term, 'Updated alias');
  db.close();
});

test('a newer complete source snapshot removes records retired from that source', async () => {
  const db = await openDatabase(':memory:');
  const original = catalogRecord();
  const retired = catalogRecord({ sourceRecordId: 'retired-record' });

  assert.deepEqual(
    importMedicineCatalog(db, [original, retired]),
    { inserted: 2, updated: 0, skipped: 0 }
  );
  assert.deepEqual(
    importMedicineCatalog(db, [{ ...original, sourceVersion: '2027-01-04' }]),
    { inserted: 0, updated: 1, skipped: 0 }
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM medicine_catalog_entries').get().count, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM medicine_catalog_terms').get().count, 2);
  db.close();
});

test('duplicate source records and invalid rows roll back the entire import', async () => {
  const db = await openDatabase(':memory:');

  assert.throws(
    () => importMedicineCatalog(db, [catalogRecord(), catalogRecord()]),
    /Duplicate source record/
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM medicine_catalog_entries').get().count, 0);

  assert.throws(
    () => importMedicineCatalog(db, [
      catalogRecord(),
      catalogRecord({ sourceRecordId: 'invalid', sourceUrl: 'http://example.test/source' })
    ]),
    /sourceUrl must use HTTPS/
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM medicine_catalog_entries').get().count, 0);
  db.close();
});

test('terminology imports do not require or fabricate clinical safety metadata', async () => {
  const db = await openDatabase(':memory:');
  const { terms, identifiers, formulations, ...record } = catalogRecord();

  assert.deepEqual(importMedicineCatalog(db, [record]), { inserted: 1, updated: 0, skipped: 0 });
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM medicine_catalog_formulations').get().count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM medicines').get().count, 0);

  const medicineColumns = db.prepare('PRAGMA table_info(medicines)').all();
  for (const column of ['side_effects', 'contraindications', 'warnings']) {
    assert.equal(medicineColumns.find((item) => item.name === column).notnull, 1);
  }
  db.close();
});

test('existing database migration preserves medicine IDs and prescription references', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mediscribe-catalog-migration-'));
  const dbPath = path.join(directory, 'legacy.db');

  try {
    const original = await openDatabase(dbPath);
    seedDatabase(original);
    const preservedCounts = {
      hospitals: original.prepare('SELECT COUNT(*) AS count FROM hospitals').get().count,
      patients: original.prepare('SELECT COUNT(*) AS count FROM patient_profiles').get().count
    };
    const medicineIds = original.prepare('SELECT id FROM medicines ORDER BY id').all().map((row) => row.id);
    const prescriptionItems = original.prepare(
      'SELECT id, prescription_id, medicine_id FROM prescription_items ORDER BY id'
    ).all();
    importMedicineCatalog(original, [catalogRecord()]);
    assert.deepEqual(
      original.prepare('SELECT id FROM medicines ORDER BY id').all().map((row) => row.id),
      medicineIds
    );
    assert.deepEqual(
      original.prepare('SELECT id, prescription_id, medicine_id FROM prescription_items ORDER BY id').all(),
      prescriptionItems
    );

    original.exec(`
      DROP TABLE medicine_catalog_formulations;
      DROP TABLE medicine_catalog_identifiers;
      DROP TABLE medicine_catalog_terms;
      DROP TABLE medicine_catalog_entries;
    `);
    original.close();

    const migrated = await openDatabase(dbPath);
    assert.equal(
      migrated.prepare('SELECT COUNT(*) AS count FROM medicine_catalog_entries').get().count,
      0
    );
    assert.deepEqual({
      hospitals: migrated.prepare('SELECT COUNT(*) AS count FROM hospitals').get().count,
      patients: migrated.prepare('SELECT COUNT(*) AS count FROM patient_profiles').get().count
    }, preservedCounts);
    assert.deepEqual(
      migrated.prepare('SELECT id FROM medicines ORDER BY id').all().map((row) => row.id),
      medicineIds
    );
    assert.deepEqual(
      migrated.prepare('SELECT id, prescription_id, medicine_id FROM prescription_items ORDER BY id').all(),
      prescriptionItems
    );
    assert.deepEqual(migrated.prepare('PRAGMA foreign_key_check').all(), []);
    migrated.close();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('an imported local catalog remains available when the app starts without network credentials', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mediscribe-catalog-offline-'));
  const dbPath = path.join(directory, 'offline.db');

  try {
    const catalogDb = await openDatabase(dbPath);
    importMedicineCatalog(catalogDb, [catalogRecord()]);
    catalogDb.close();

    const { app, db } = await createApp({
      DB_PATH: dbPath,
      NODE_ENV: 'development',
      DEMO_MODE: 'true',
      JWT_SECRET: '',
      MEDICINE_CATALOG_AUTO_INIT: 'false'
    });
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM medicine_catalog_entries').get().count, 1);

    const server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/health`);
      assert.equal(response.status, 200);
      assert.equal((await response.json()).status, 'ok');
    } finally {
      await new Promise((resolve) => server.close(resolve));
      db.close();
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
