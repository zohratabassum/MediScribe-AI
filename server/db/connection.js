import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import initSqlJs from 'sql.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SCHEMA_PATH = path.join(__dirname, 'schema.sql');

/**
 * Wraps a sql.js in-memory database to provide:
 *   - A better-sqlite3-compatible API (db.prepare(sql).run/get/all)
 *   - File persistence: exported to disk ONLY after a transaction commits,
 *     never mid-transaction and never on individual non-transactional writes
 *     that happen inside a seeding loop.
 *   - Serialized writes: sql.js runs synchronously on Node.js's single thread,
 *     so JavaScript cannot interleave two synchronous operations. All prepare/run
 *     calls here are synchronous, which means concurrent HTTP requests are
 *     naturally serialized by the event loop — no additional mutex is required.
 *
 * @param {import('sql.js').Database} sqlDb  The raw sql.js database instance
 * @param {string} dbPath  Absolute path to the .db file, or ':memory:'
 */
function wrapDatabase(sqlDb, dbPath) {
  // Track nesting depth so saveIfFile() is a no-op during a transaction,
  // only flushing once after the outermost COMMIT.
  let transactionDepth = 0;

  /**
   * Exports the in-memory database and writes it to disk atomically using a
   * temp file + rename so a crash mid-write never corrupts the existing file.
   */
  function saveIfFile() {
    if (transactionDepth > 0) return;          // never save mid-transaction
    if (!dbPath || dbPath === ':memory:') return;

    const data = sqlDb.export();               // Uint8Array snapshot of full DB
    const tmpPath = dbPath + '.tmp';
    fs.writeFileSync(tmpPath, Buffer.from(data));
    fs.renameSync(tmpPath, dbPath);            // atomic on POSIX; best-effort on Windows
  }

  const db = {
    // Expose internals for the persistence test only — not for general use
    _sql: sqlDb,
    _dbPath: dbPath,

    pragma(statement) {
      // PRAGMA statements are not data writes, so no save needed.
      sqlDb.run(`PRAGMA ${statement}`);
    },

    /**
     * exec() is used for multi-statement SQL such as the full schema.
     * It saves after completing because it may be called outside a transaction
     * (e.g. during schema init).
     */
    exec(sql) {
      sqlDb.run(sql);
      saveIfFile();
    },

    prepare(sql) {
      function cleanParams(args) {
        const params = args.length === 1 && Array.isArray(args[0]) ? args[0] : args;
        return params.map((p) => (p === undefined ? null : p));
      }

      return {
        /**
         * run() executes a DML statement (INSERT/UPDATE/DELETE).
         * Does NOT save to disk here when inside a transaction — saveIfFile()
         * is a no-op when transactionDepth > 0, so the file is only written
         * once per committed transaction, not once per row in a seeding loop.
         * When called outside a transaction (rare, e.g. pragmas), it does save.
         */
        run(...args) {
          const params = cleanParams(args);
          sqlDb.run(sql, params.length > 0 ? params : undefined);
          saveIfFile();
          return { changes: sqlDb.getRowsModified() };
        },

        /**
         * get() returns the first matching row as a plain object, or undefined.
         * Read-only — no save needed.
         */
        get(...args) {
          const params = cleanParams(args);
          const stmt = sqlDb.prepare(sql);
          if (params.length > 0) stmt.bind(params);
          if (stmt.step()) {
            const cols = stmt.getColumnNames();
            const vals = stmt.get();
            stmt.free();
            const row = {};
            for (let i = 0; i < cols.length; i++) row[cols[i]] = vals[i];
            return row;
          }
          stmt.free();
          return undefined;
        },

        /**
         * all() returns all matching rows as an array of plain objects.
         * Read-only — no save needed.
         */
        all(...args) {
          const params = cleanParams(args);
          const stmt = sqlDb.prepare(sql);
          if (params.length > 0) stmt.bind(params);
          const results = [];
          while (stmt.step()) {
            const cols = stmt.getColumnNames();
            const vals = stmt.get();
            const row = {};
            for (let i = 0; i < cols.length; i++) row[cols[i]] = vals[i];
            results.push(row);
          }
          stmt.free();
          return results;
        }
      };
    },

    /**
     * transaction() wraps a function in BEGIN/COMMIT/ROLLBACK.
     * File persistence only happens once per COMMIT, not once per inner .run().
     * Supports nested calls: only the outermost COMMIT triggers a file save.
     */
    transaction(fn) {
      return (...args) => {
        sqlDb.run('BEGIN TRANSACTION');
        transactionDepth++;
        let result;
        try {
          result = fn(...args);
          sqlDb.run('COMMIT');
        } catch (err) {
          try { sqlDb.run('ROLLBACK'); } catch (_) { /* ignore rollback errors */ }
          transactionDepth--;
          throw err;
        }
        transactionDepth--;
        saveIfFile();   // flush once per committed transaction
        return result;
      };
    },

    /**
     * close() persists any unsaved state and closes the sql.js instance.
     */
    close() {
      saveIfFile();
      sqlDb.close();
    }
  };

  return db;
}

/**
 * Opens or creates a SQLite database, applies the schema, and returns a
 * wrapped database object with a better-sqlite3-compatible API.
 *
 * - If dbPath is ':memory:', works entirely in memory (useful for tests).
 * - If dbPath points to an existing .db file, loads it into sql.js memory.
 * - If dbPath points to a non-existent file, creates the directory and
 *   initializes a fresh database (schema will be applied by this function).
 *
 * @param {string} dbPath  Absolute path to the .db file, or ':memory:'
 * @returns {Promise<ReturnType<wrapDatabase>>}
 */
export async function openDatabase(dbPath) {
  const SQL = await initSqlJs();

  let sqlDb;
  if (dbPath !== ':memory:' && fs.existsSync(dbPath)) {
    // Load existing database file into sql.js memory
    const fileBuffer = fs.readFileSync(dbPath);
    sqlDb = new SQL.Database(fileBuffer);
  } else {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    sqlDb = new SQL.Database();
  }

  const db = wrapDatabase(sqlDb, dbPath);

  // Enable foreign-key enforcement immediately after opening
  db.pragma('foreign_keys = ON');

  // Apply schema (CREATE TABLE IF NOT EXISTS — idempotent for existing DBs)
  const schemaSql = fs.readFileSync(SCHEMA_PATH, 'utf8');
  db.exec(schemaSql);
  const doctorProfileColumns = db.prepare('PRAGMA table_info(doctor_profiles)').all();
  if (!doctorProfileColumns.some((column) => column.name === 'speech_preferences_json')) {
    db.exec(`ALTER TABLE doctor_profiles ADD COLUMN speech_preferences_json TEXT NOT NULL DEFAULT '{"provider":"auto","language":"unknown","transcriptionMode":"codemix","providerConsents":{"browser":false,"sarvam":false}}'`);
  }
  const prescriptionColumns = db.prepare('PRAGMA table_info(prescriptions)').all();
  if (!prescriptionColumns.some((column) => column.name === 'transcript_origin')) {
    db.exec("ALTER TABLE prescriptions ADD COLUMN transcript_origin TEXT NOT NULL DEFAULT 'unknown'");
  }
  if (!prescriptionColumns.some((column) => column.name === 'extraction_review_json')) {
    db.exec("ALTER TABLE prescriptions ADD COLUMN extraction_review_json TEXT NOT NULL DEFAULT '{}'");
  }
  if (!prescriptionColumns.some((column) => column.name === 'clinical_extraction_json')) {
    db.exec("ALTER TABLE prescriptions ADD COLUMN clinical_extraction_json TEXT NOT NULL DEFAULT '{}'");
  }
  const consultationColumns = db.prepare('PRAGMA table_info(consultations)').all();
  if (!consultationColumns.some((column) => column.name === 'reported_allergies_json')) {
    db.exec("ALTER TABLE consultations ADD COLUMN reported_allergies_json TEXT NOT NULL DEFAULT '[]'");
  }
  const prescriptionItemColumns = db.prepare('PRAGMA table_info(prescription_items)').all();
  if (!prescriptionItemColumns.some((column) => column.name === 'review_status')) {
    db.exec("ALTER TABLE prescription_items ADD COLUMN review_status TEXT NOT NULL DEFAULT 'manual'");
  }
  if (!prescriptionItemColumns.some((column) => column.name === 'extraction_evidence_json')) {
    db.exec("ALTER TABLE prescription_items ADD COLUMN extraction_evidence_json TEXT NOT NULL DEFAULT '{}'");
  }

  return db;
}
