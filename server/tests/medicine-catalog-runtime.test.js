import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../db/connection.js';
import { importMedicineCatalog } from '../db/medicineCatalog.js';
import { seedDatabase } from '../db/seed.js';
import { createMedicineCatalogRuntime } from '../services/medicineCatalogRuntime.js';

function catalogRecord(sourceVersion = 'fixture-v1') {
  return {
    sourceName: 'Synthetic runtime catalog',
    sourceRecordId: 'SYN-RUNTIME-1',
    sourceVersion,
    name: 'synthetic runtime medicine',
    termType: 'IN',
    language: 'en',
    region: 'TEST',
    sourceUrl: 'https://example.test/synthetic-runtime',
    terms: [{
      value: 'synthetic runtime medicine',
      kind: 'generic',
      language: 'en',
      sourceTermType: 'IN'
    }],
    identifiers: [{
      system: 'SyntheticCode',
      value: 'SYN-RUNTIME-1',
      relationship: 'concept'
    }],
    formulations: []
  };
}

function writeBundle(directory, record) {
  const catalogPath = path.join(directory, 'catalog.jsonl');
  const manifestPath = path.join(directory, 'catalog.manifest.json');
  fs.writeFileSync(catalogPath, `${JSON.stringify(record)}\n`);
  fs.writeFileSync(manifestPath, JSON.stringify({
    sourceName: record.sourceName,
    sourceVersion: record.sourceVersion,
    recordCount: 1,
    termCount: record.terms.length
  }));
  return { catalogPath, manifestPath };
}

function insertPrescriptionReference(db) {
  const doctorId = db.prepare('SELECT id FROM doctor_profiles LIMIT 1').get().id;
  const hospitalId = db.prepare('SELECT id FROM hospitals LIMIT 1').get().id;
  const patientId = db.prepare('SELECT id FROM patient_profiles LIMIT 1').get().id;
  const medicineId = db.prepare('SELECT id FROM medicines LIMIT 1').get().id;
  const now = new Date().toISOString();
  const consultationId = 'synthetic-runtime-consultation';
  const prescriptionId = 'synthetic-runtime-prescription';

  db.prepare(`
    INSERT INTO consultations
      (id, hospital_id, doctor_id, patient_id, status, started_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'in_progress', ?, ?, ?)
  `).run(consultationId, hospitalId, doctorId, patientId, now, now, now);
  db.prepare(`
    INSERT INTO prescriptions (
      id, prescription_number, consultation_id, hospital_id, doctor_id, patient_id,
      status, speech_language, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'draft', 'en-IN', ?, ?)
  `).run(
    prescriptionId, 'SYN-RUNTIME-RX-1', consultationId, hospitalId,
    doctorId, patientId, now, now
  );
  db.prepare(`
    INSERT INTO prescription_items (
      id, prescription_id, medicine_id, medicine_name, sort_order
    ) VALUES (?, ?, ?, ?, 1)
  `).run('synthetic-runtime-item', prescriptionId, medicineId, 'Synthetic legacy medicine');
  return db.prepare(`
    SELECT id, prescription_id, medicine_id, medicine_name
    FROM prescription_items WHERE id = ?
  `).get('synthetic-runtime-item');
}

test('concurrent catalog and matcher initialization shares one import and one index', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mediscribe-runtime-concurrent-'));
  const bundle = writeBundle(directory, catalogRecord());
  const db = await openDatabase(':memory:');

  try {
    const runtime = createMedicineCatalogRuntime(db, bundle);
    const firstInitialization = runtime.initialize();
    assert.equal(runtime.initialize(), firstInitialization);
    const [stateA, stateB] = await Promise.all([firstInitialization, runtime.initialize()]);
    assert.equal(stateA.status, 'ready');
    assert.equal(stateB.importRuns, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM medicine_catalog_entries').get().count, 1);

    const [matcherA, matcherB] = await Promise.all([
      runtime.getMatcher(),
      runtime.getMatcher()
    ]);
    assert.equal(matcherA, matcherB);
    assert.equal(runtime.getState().matcherBuilds, 1);

    const refreshedMatcher = await runtime.refreshMatcher();
    assert.notEqual(refreshedMatcher, matcherA);
    assert.equal(runtime.getState().matcherBuilds, 2);
    assert.equal(runtime.getState().importRuns, 1);
  } finally {
    db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('versioned initialization upgrades terminology without changing existing prescription references', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mediscribe-runtime-upgrade-'));
  const db = await openDatabase(':memory:');
  let prescriptionReference;

  try {
    seedDatabase(db);
    prescriptionReference = insertPrescriptionReference(db);
    const patientCount = db.prepare('SELECT COUNT(*) AS count FROM patient_profiles').get().count;
    const hospitalCount = db.prepare('SELECT COUNT(*) AS count FROM hospitals').get().count;
    importMedicineCatalog(db, [catalogRecord('fixture-v1')]);
    const bundle = writeBundle(directory, catalogRecord('fixture-v2'));

    const runtime = createMedicineCatalogRuntime(db, bundle);
    const state = await runtime.initialize();
    assert.equal(state.status, 'ready');
    assert.equal(state.sourceVersion, 'fixture-v2');
    assert.equal(state.importRuns, 1);
    assert.equal(db.prepare('SELECT source_version FROM medicine_catalog_entries').get().source_version, 'fixture-v2');
    assert.deepEqual(
      db.prepare(`
        SELECT id, prescription_id, medicine_id, medicine_name
        FROM prescription_items WHERE id = ?
      `).get(prescriptionReference.id),
      prescriptionReference
    );
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM patient_profiles').get().count, patientCount);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM hospitals').get().count, hospitalCount);

    const secondRuntime = createMedicineCatalogRuntime(db, bundle);
    const secondState = await secondRuntime.initialize();
    assert.equal(secondState.status, 'ready');
    assert.equal(secondState.importRuns, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM medicine_catalog_entries').get().count, 1);
  } finally {
    db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('existing database migration adds clinical extraction persistence without losing prior prescription rows', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mediscribe-extraction-migration-'));
  const databasePath = path.join(directory, 'legacy.db');
  let db;

  try {
    db = await openDatabase(databasePath);
    seedDatabase(db);
    const reference = insertPrescriptionReference(db);
    db.exec('ALTER TABLE prescriptions DROP COLUMN clinical_extraction_json');
    db.close();
    db = null;

    db = await openDatabase(databasePath);
    const prescriptionColumns = db.prepare('PRAGMA table_info(prescriptions)').all();
    assert.ok(prescriptionColumns.some((column) => column.name === 'clinical_extraction_json'));
    assert.deepEqual(
      db.prepare(`
        SELECT id, prescription_id, medicine_id, medicine_name
        FROM prescription_items WHERE id = ?
      `).get('synthetic-runtime-item'),
      reference
    );
  } finally {
    db?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('existing complete catalog without a marker is verified rather than reimported', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mediscribe-runtime-reconcile-'));
  const record = catalogRecord();
  const bundle = writeBundle(directory, record);
  const db = await openDatabase(':memory:');

  try {
    importMedicineCatalog(db, [record]);
    db.prepare('DELETE FROM medicine_catalog_imports WHERE source_name = ?').run(record.sourceName);
    const runtime = createMedicineCatalogRuntime(db, bundle);
    const state = await runtime.initialize();
    assert.equal(state.status, 'ready');
    assert.equal(state.importRuns, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM medicine_catalog_imports').get().count, 1);
  } finally {
    db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('missing bundled data degrades to legacy-only readiness without throwing', async () => {
  const db = await openDatabase(':memory:');
  seedDatabase(db);
  const runtime = createMedicineCatalogRuntime(db, {
    catalogPath: path.join(os.tmpdir(), 'missing-mediscribe-catalog.jsonl')
  });

  try {
    const state = await runtime.initialize();
    assert.equal(state.status, 'legacy_only');
    assert.equal(state.initializationError, 'bundle_missing');
    assert.equal(state.legacyMedicineCount, 10);
    assert.equal(state.bundleAvailable, false);
    const matcher = await runtime.getMatcher();
    assert.equal(matcher.matchName('Paracetamol').status, 'matched');
  } finally {
    db.close();
  }
});
