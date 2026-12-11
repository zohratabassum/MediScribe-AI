import crypto from 'node:crypto';
import fs from 'node:fs';

const TERM_KINDS = new Set(['generic', 'brand', 'alias', 'preferred']);

function requiredText(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`Catalog ${field} must be a non-empty string`);
  }
  return value.trim();
}

function optionalText(value, field) {
  if (value === undefined || value === null || value === '') return null;
  return requiredText(value, field);
}

function normalizeRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new TypeError('Catalog records must be objects');
  }

  const sourceUrl = requiredText(record.sourceUrl, 'sourceUrl');
  if (!sourceUrl.startsWith('https://')) {
    throw new TypeError('Catalog sourceUrl must use HTTPS');
  }

  const sourceName = requiredText(record.sourceName, 'sourceName');
  const sourceRecordId = requiredText(record.sourceRecordId, 'sourceRecordId');
  const termType = requiredText(record.termType, 'termType');
  const language = requiredText(record.language, 'language');
  const terms = record.terms ?? [];
  const identifiers = record.identifiers ?? [];
  const formulations = record.formulations ?? [];

  if (!Array.isArray(terms) || !Array.isArray(identifiers) || !Array.isArray(formulations)) {
    throw new TypeError('Catalog terms, identifiers, and formulations must be arrays');
  }

  return {
    id: `catalog:${crypto.createHash('sha256')
      .update(`${sourceName}\0${sourceRecordId}`)
      .digest('hex')}`,
    sourceName,
    sourceRecordId,
    sourceVersion: requiredText(record.sourceVersion, 'sourceVersion'),
    name: requiredText(record.name, 'name'),
    termType,
    language,
    region: requiredText(record.region, 'region'),
    sourceUrl,
    terms: terms.map((term) => {
      if (!term || typeof term !== 'object' || Array.isArray(term)) {
        throw new TypeError('Catalog terms must be objects');
      }
      const kind = requiredText(term.kind, 'term kind');
      if (!TERM_KINDS.has(kind)) {
        throw new TypeError(`Unsupported catalog term kind: ${kind}`);
      }
      return {
        value: requiredText(term.value, 'term value'),
        kind,
        language: optionalText(term.language, 'term language') || language,
        sourceTermType: optionalText(term.sourceTermType, 'source term type') || termType
      };
    }),
    identifiers: identifiers.map((identifier) => {
      if (!identifier || typeof identifier !== 'object' || Array.isArray(identifier)) {
        throw new TypeError('Catalog identifiers must be objects');
      }
      return {
        system: requiredText(identifier.system, 'identifier system'),
        value: requiredText(identifier.value, 'identifier value'),
        relationship: requiredText(identifier.relationship, 'identifier relationship')
      };
    }),
    formulations: formulations.map((formulation) => {
      if (!formulation || typeof formulation !== 'object' || Array.isArray(formulation)) {
        throw new TypeError('Catalog formulations must be objects');
      }
      return {
        sourceRecordId: requiredText(formulation.sourceRecordId, 'formulation sourceRecordId'),
        name: requiredText(formulation.name, 'formulation name'),
        dosageForm: optionalText(formulation.dosageForm, 'dosage form'),
        strength: optionalText(formulation.strength, 'strength')
      };
    })
  };
}

/**
 * Imports a complete source snapshot without changing clinical safety metadata.
 * Each source snapshot commits atomically and removes records absent from that release.
 */
export function importMedicineCatalog(db, records) {
  if (!Array.isArray(records)) {
    throw new TypeError('Catalog import must be an array of records');
  }

  const runImport = db.transaction(() => {
    const seen = new Set();
    const selectEntry = db.prepare(`
      SELECT id, source_version FROM medicine_catalog_entries
      WHERE source_name = ? AND source_record_id = ?
    `);
    const insertEntry = db.prepare(`
      INSERT INTO medicine_catalog_entries (
        id, source_name, source_record_id, source_version, preferred_name,
        term_type, language, region, source_url, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const updateEntry = db.prepare(`
      UPDATE medicine_catalog_entries
      SET source_version = ?, preferred_name = ?, term_type = ?, language = ?,
          region = ?, source_url = ?, updated_at = ?
      WHERE id = ?
    `);
    const insertTerm = db.prepare(`
      INSERT INTO medicine_catalog_terms
        (entry_id, term, term_kind, language, source_term_type)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(entry_id, term, term_kind, language) DO NOTHING
    `);
    const insertIdentifier = db.prepare(`
      INSERT INTO medicine_catalog_identifiers
        (entry_id, identifier_system, identifier_value, relationship)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(entry_id, identifier_system, identifier_value, relationship) DO NOTHING
    `);
    const insertFormulation = db.prepare(`
      INSERT INTO medicine_catalog_formulations
        (entry_id, source_record_id, formulation_name, dosage_form, strength)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(entry_id, source_record_id) DO NOTHING
    `);
    const deleteChildren = db.prepare(`
      DELETE FROM medicine_catalog_terms WHERE entry_id = ?
    `);
    const deleteIdentifiers = db.prepare(`
      DELETE FROM medicine_catalog_identifiers WHERE entry_id = ?
    `);
    const deleteFormulations = db.prepare(`
      DELETE FROM medicine_catalog_formulations WHERE entry_id = ?
    `);
    const deleteEntry = db.prepare('DELETE FROM medicine_catalog_entries WHERE id = ?');

    let inserted = 0;
    let updated = 0;
    let skipped = 0;
    const now = new Date().toISOString();
    const sourceSnapshots = new Map();

    for (const rawRecord of records) {
      const record = normalizeRecord(rawRecord);
      const sourceKey = `${record.sourceName}\0${record.sourceRecordId}`;
      if (seen.has(sourceKey)) {
        throw new Error(`Duplicate source record in import: ${record.sourceName}/${record.sourceRecordId}`);
      }
      seen.add(sourceKey);
      const sourceSnapshot = sourceSnapshots.get(record.sourceName);
      if (sourceSnapshot && sourceSnapshot.version !== record.sourceVersion) {
        throw new Error(`An import batch cannot mix versions for source ${record.sourceName}`);
      }
      const snapshot = sourceSnapshot || {
        version: record.sourceVersion,
        recordIds: new Set()
      };
      snapshot.recordIds.add(record.sourceRecordId);
      sourceSnapshots.set(record.sourceName, snapshot);

      const existing = selectEntry.get(record.sourceName, record.sourceRecordId);
      if (existing?.source_version === record.sourceVersion) {
        skipped++;
        continue;
      }

      if (existing) {
        updateEntry.run(
          record.sourceVersion, record.name, record.termType, record.language,
          record.region, record.sourceUrl, now, existing.id
        );
        deleteChildren.run(existing.id);
        deleteIdentifiers.run(existing.id);
        deleteFormulations.run(existing.id);
        updated++;
      } else {
        insertEntry.run(
          record.id, record.sourceName, record.sourceRecordId, record.sourceVersion,
          record.name, record.termType, record.language, record.region,
          record.sourceUrl, now
        );
        inserted++;
      }

      for (const term of record.terms) {
        insertTerm.run(record.id, term.value, term.kind, term.language, term.sourceTermType);
      }
      for (const identifier of record.identifiers) {
        insertIdentifier.run(
          record.id, identifier.system, identifier.value, identifier.relationship
        );
      }
      for (const formulation of record.formulations) {
        insertFormulation.run(
          record.id, formulation.sourceRecordId, formulation.name,
          formulation.dosageForm, formulation.strength
        );
      }
    }

    for (const [sourceName, snapshot] of sourceSnapshots) {
      const existingEntries = db.prepare(`
        SELECT id, source_record_id FROM medicine_catalog_entries WHERE source_name = ?
      `).all(sourceName);
      for (const entry of existingEntries) {
        if (!snapshot.recordIds.has(entry.source_record_id)) {
          deleteEntry.run(entry.id);
        }
      }

      const termCount = db.prepare(`
        SELECT COUNT(*) AS count
        FROM medicine_catalog_terms t
        JOIN medicine_catalog_entries e ON e.id = t.entry_id
        WHERE e.source_name = ? AND e.source_version = ?
      `).get(sourceName, snapshot.version).count;
      db.prepare(`
        INSERT INTO medicine_catalog_imports
          (source_name, source_version, record_count, term_count, imported_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(source_name) DO UPDATE SET
          source_version = excluded.source_version,
          record_count = excluded.record_count,
          term_count = excluded.term_count,
          imported_at = excluded.imported_at
      `).run(sourceName, snapshot.version, snapshot.recordIds.size, termCount, now);
    }

    return { inserted, updated, skipped };
  });

  return runImport();
}

export function importMedicineCatalogFile(db, filePath) {
  const records = [];
  const contents = fs.readFileSync(filePath, 'utf8');
  for (const [index, line] of contents.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch (error) {
      throw new Error(`Invalid catalog JSONL at line ${index + 1}: ${error.message}`, { cause: error });
    }
  }
  return importMedicineCatalog(db, records);
}
