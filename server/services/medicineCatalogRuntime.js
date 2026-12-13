import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { importMedicineCatalogFile } from '../db/medicineCatalog.js';
import { createMedicineMatcher } from './medicineMatcher.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CATALOG_DIR = path.join(__dirname, '../db/catalog-data');
const DEFAULT_CATALOG_PATH = path.join(CATALOG_DIR, 'rxnorm-cpc-20261207.jsonl');
const DEFAULT_MANIFEST_PATH = path.join(CATALOG_DIR, 'rxnorm-cpc-20261207.manifest.json');
const DEFAULT_SOURCE_NAME = 'RxNorm Current Prescribable Content';

function readManifest(manifestPath) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (
    !manifest ||
    typeof manifest.sourceName !== 'string' ||
    typeof manifest.sourceVersion !== 'string' ||
    !Number.isInteger(manifest.recordCount) ||
    !Number.isInteger(manifest.termCount)
  ) {
    throw new TypeError('Medicine catalog manifest is invalid');
  }
  return manifest;
}

function getCatalogCounts(db, sourceName, sourceVersion) {
  const versionClause = sourceVersion ? 'AND e.source_version = ?' : '';
  const params = sourceVersion ? [sourceName, sourceVersion] : [sourceName];
  const concepts = db.prepare(`
    SELECT COUNT(*) AS count
    FROM medicine_catalog_entries e
    WHERE e.source_name = ? ${versionClause}
  `).get(...params).count;
  const terms = db.prepare(`
    SELECT COUNT(*) AS count
    FROM medicine_catalog_terms t
    JOIN medicine_catalog_entries e ON e.id = t.entry_id
    WHERE e.source_name = ? ${versionClause}
  `).get(...params).count;
  return { concepts, terms };
}

function saveImportMarker(db, manifest, importedAt = new Date().toISOString()) {
  db.prepare(`
    INSERT INTO medicine_catalog_imports
      (source_name, source_version, record_count, term_count, imported_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(source_name) DO UPDATE SET
      source_version = excluded.source_version,
      record_count = excluded.record_count,
      term_count = excluded.term_count,
      imported_at = excluded.imported_at
  `).run(
    manifest.sourceName,
    manifest.sourceVersion,
    manifest.recordCount,
    manifest.termCount,
    importedAt
  );
}

export function createMedicineCatalogRuntime(db, {
  catalogPath = DEFAULT_CATALOG_PATH,
  manifestPath = DEFAULT_MANIFEST_PATH,
  autoInitialize = true
} = {}) {
  let initializationPromise = null;
  let matcherPromise = null;
  let matcher = null;
  let state = {
    status: 'not_initialized',
    matcherStatus: 'not_initialized',
    sourceName: DEFAULT_SOURCE_NAME,
    sourceVersion: null,
    conceptCount: 0,
    termCount: 0,
    legacyMedicineCount: 0,
    bundleAvailable: fs.existsSync(catalogPath),
    importedAt: null,
    initializationError: null,
    importRuns: 0,
    matcherBuilds: 0
  };

  function updateState(manifest, status, initializationError = null) {
    const sourceName = manifest?.sourceName || DEFAULT_SOURCE_NAME;
    const sourceVersion = manifest?.sourceVersion || null;
    const counts = getCatalogCounts(db, sourceName);
    const marker = db.prepare(`
      SELECT source_version, imported_at
      FROM medicine_catalog_imports
      WHERE source_name = ?
    `).get(sourceName);
    state = {
      ...state,
      status,
      sourceName,
      sourceVersion: marker?.source_version || sourceVersion,
      conceptCount: counts.concepts,
      termCount: counts.terms,
      legacyMedicineCount: db.prepare('SELECT COUNT(*) AS count FROM medicines').get().count,
      bundleAvailable: fs.existsSync(catalogPath),
      importedAt: marker?.imported_at || null,
      initializationError
    };
  }

  function isCurrent(manifest) {
    const counts = getCatalogCounts(db, manifest.sourceName, manifest.sourceVersion);
    return counts.concepts === manifest.recordCount && counts.terms === manifest.termCount;
  }

  function refreshReadinessState() {
    try {
      const manifest = readManifest(manifestPath);
      if (isCurrent(manifest)) {
        updateState(manifest, 'ready');
      } else {
        const existingCatalog = getCatalogCounts(db, manifest.sourceName).concepts > 0;
        updateState(manifest, existingCatalog ? 'degraded' : 'legacy_only', 'catalog_version_mismatch');
      }
    } catch (error) {
      console.error('[Medicine catalog status refresh failed]', error);
      const existingCatalog = getCatalogCounts(db, state.sourceName).concepts > 0;
      updateState(null, existingCatalog ? 'degraded' : 'legacy_only', 'initialization_failed');
    }
  }

  function initialize() {
    if (initializationPromise) return initializationPromise;
    state = { ...state, status: 'initializing', initializationError: null };
    initializationPromise = Promise.resolve().then(() => {
      const manifest = readManifest(manifestPath);
      const marker = db.prepare(`
        SELECT source_version, record_count, term_count, imported_at
        FROM medicine_catalog_imports
        WHERE source_name = ?
      `).get(manifest.sourceName);
      const current = isCurrent(manifest);

      if (current) {
        if (
          marker?.source_version !== manifest.sourceVersion ||
          marker?.record_count !== manifest.recordCount ||
          marker?.term_count !== manifest.termCount
        ) {
          const lastCatalogUpdate = db.prepare(`
            SELECT MAX(updated_at) AS updated_at
            FROM medicine_catalog_entries
            WHERE source_name = ? AND source_version = ?
          `).get(manifest.sourceName, manifest.sourceVersion).updated_at;
          saveImportMarker(
            db,
            manifest,
            marker?.imported_at || lastCatalogUpdate || new Date().toISOString()
          );
        }
        updateState(manifest, 'ready');
        return state;
      }

      if (autoInitialize && fs.existsSync(catalogPath)) {
        state.importRuns += 1;
        importMedicineCatalogFile(db, catalogPath);
        if (!isCurrent(manifest)) {
          throw new Error('Imported medicine catalog does not match its version manifest');
        }
        updateState(manifest, 'ready');
        return state;
      }

      const existingCatalog = getCatalogCounts(db, manifest.sourceName).concepts > 0;
      const initializationError =
        autoInitialize && !fs.existsSync(catalogPath) ? 'bundle_missing' : null;
      updateState(manifest, existingCatalog ? 'degraded' : 'legacy_only', initializationError);
      return state;
    }).catch((error) => {
      console.error('[Medicine catalog initialization failed]', error);
      try {
        const existingCatalog = getCatalogCounts(db, state.sourceName).concepts > 0;
        updateState(null, existingCatalog ? 'degraded' : 'legacy_only', 'initialization_failed');
      } catch (stateError) {
        console.error('[Medicine catalog status unavailable]', stateError);
        state = {
          ...state,
          status: 'degraded',
          initializationError: 'initialization_failed'
        };
      }
      return state;
    });
    return initializationPromise;
  }

  async function getMatcher() {
    await initialize();
    if (matcher) return matcher;
    if (!matcherPromise) {
      state = { ...state, matcherStatus: 'initializing' };
      matcherPromise = Promise.resolve().then(() => {
        const instance = createMedicineMatcher(db);
        matcher = instance;
        state = { ...state, matcherStatus: 'ready' };
        state.matcherBuilds += 1;
        return instance;
      }).catch((error) => {
        matcherPromise = null;
        state = { ...state, matcherStatus: 'unavailable' };
        console.error('[Medicine matcher initialization failed]', error);
        throw new Error('Medicine search is temporarily unavailable', { cause: error });
      });
    }
    return matcherPromise;
  }

  async function refreshMatcher() {
    await initialize();
    refreshReadinessState();
    matcher = null;
    matcherPromise = null;
    state = { ...state, matcherStatus: 'not_initialized' };
    return getMatcher();
  }

  return {
    initialize,
    getMatcher,
    refreshMatcher,
    getState: () => ({ ...state }),
    getPublicState: () => ({
      status: state.status,
      matcherStatus: state.matcherStatus,
      sourceName: state.sourceName,
      sourceVersion: state.sourceVersion,
      conceptCount: state.conceptCount,
      termCount: state.termCount,
      legacyMedicineCount: state.legacyMedicineCount,
      legacyFallbackAvailable: state.legacyMedicineCount > 0,
      bundleAvailable: state.bundleAvailable,
      importedAt: state.importedAt,
      initializationError: state.initializationError
    })
  };
}

export { DEFAULT_CATALOG_PATH, DEFAULT_MANIFEST_PATH };
