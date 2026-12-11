import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config/env.js';
import { openDatabase } from '../db/connection.js';
import { importMedicineCatalogFile } from '../db/medicineCatalog.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultCatalogPath = path.join(
  __dirname,
  '../db/catalog-data/rxnorm-cpc-20261207.jsonl'
);
const catalogPath = process.argv[2] ? path.resolve(process.argv[2]) : defaultCatalogPath;

let db;
try {
  const config = loadConfig();
  db = await openDatabase(config.dbPath);
  const result = importMedicineCatalogFile(db, catalogPath);
  console.log('[Medicine catalog import]', {
    file: catalogPath,
    ...result,
    total: db.prepare('SELECT COUNT(*) AS count FROM medicine_catalog_entries').get().count
  });
} catch (error) {
  console.error('[Medicine catalog import failed]', error);
  process.exitCode = 1;
} finally {
  db?.close();
}
