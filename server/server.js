import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { loadConfig } from './config/env.js';
import { openDatabase } from './db/connection.js';
import { seedDatabase } from './db/seed.js';
import authRoutes from './routes/auth.routes.js';
import consultationRoutes from './routes/consultations.routes.js';
import prescriptionRoutes from './routes/prescriptions.routes.js';
import patientRoutes from './routes/patients.routes.js';
import medicineRoutes from './routes/medicines.routes.js';
import speechRoutes from './routes/speech.routes.js';
import hospitalRoutes from './routes/hospital.routes.js';
import { createSarvamSpeechProvider } from './services/speech/sarvamSpeechProvider.js';
import {
  createMedicineCatalogRuntime,
  DEFAULT_CATALOG_PATH,
  DEFAULT_MANIFEST_PATH
} from './services/medicineCatalogRuntime.js';

export async function createApp(customConfig = {}) {
  const config = loadConfig(customConfig);
  const db = await openDatabase(config.dbPath);

  if (config.demoMode) {
    seedDatabase(db);
  }

  const catalogAutoInitialize = customConfig.MEDICINE_CATALOG_AUTO_INIT ??
    process.env.MEDICINE_CATALOG_AUTO_INIT;
  const medicineCatalog = createMedicineCatalogRuntime(db, {
    catalogPath:
      customConfig.MEDICINE_CATALOG_PATH ||
      process.env.MEDICINE_CATALOG_PATH ||
      DEFAULT_CATALOG_PATH,
    manifestPath:
      customConfig.MEDICINE_CATALOG_MANIFEST_PATH ||
      process.env.MEDICINE_CATALOG_MANIFEST_PATH ||
      DEFAULT_MANIFEST_PATH,
    autoInitialize: catalogAutoInitialize === undefined
      ? config.dbPath !== ':memory:'
      : String(catalogAutoInitialize).toLowerCase() !== 'false'
  });
  await medicineCatalog.initialize();
  const sarvamSpeechProvider = createSarvamSpeechProvider({
    apiKey: config.externalSpeechEnabled ? config.sarvamApiKey : '',
    timeoutMs: config.sarvamSttTimeoutMs,
    fetchImpl: customConfig.SARVAM_FETCH_IMPL || globalThis.fetch
  });

  const app = express();
  app.locals.config = config;
  app.locals.contextRequest = customConfig.GEMINI_FETCH_IMPL;
  app.locals.db = db;
  app.locals.medicineCatalog = medicineCatalog;
  app.locals.speechProviders = {
    sarvam: sarvamSpeechProvider,
    sarvamConfigured: Boolean(config.externalSpeechEnabled && config.sarvamApiKey),
    externalSpeechEnabled: config.externalSpeechEnabled
  };

  app.use(
    helmet({
      contentSecurityPolicy: false
    })
  );
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());

  // ── API Routes ──────────────────────────────────────────────────────────────
  app.use('/api/auth', authRoutes);
  app.use('/api/consultations', consultationRoutes);
  app.use('/api/prescriptions', prescriptionRoutes);
  app.use('/api/patients', patientRoutes);
  app.use('/api/medicines', medicineRoutes);
  app.use('/api/speech', speechRoutes);
  app.use('/api/hospital', hospitalRoutes);

  // Healthcheck endpoint used by Docker and readiness tests
  app.get('/api/health', (req, res) => {
    try {
      const row = db.prepare('SELECT 1 AS ok').get();
      const counts = {
        hospitals: db.prepare('SELECT COUNT(*) AS c FROM hospitals').get().c,
        medicines: db.prepare('SELECT COUNT(*) AS c FROM medicines').get().c
      };
      return res.json({
        status: 'ok',
        db: row?.ok === 1 ? 'connected' : 'error',
        demoMode: config.demoMode,
        counts,
        medicineCatalog: medicineCatalog.getPublicState()
      });
    } catch (error) {
      return res.status(500).json({ status: 'error', db: 'disconnected' });
    }
  });

  // Public metadata for frontend status display (no secrets or PHI)
  app.get('/api/meta', (req, res) => {
    return res.json({
      app: 'MediScribe AI',
      phase: 1,
      demoMode: config.demoMode,
      medicineCatalog: medicineCatalog.getPublicState(),
      notices: {
        voicePrivacy:
          config.externalSpeechEnabled
            ? 'Browser speech may be processed by the browser vendor. Optional Sarvam audio is sent only after clinician consent. MediScribe AI does not persist raw audio recordings.'
            : 'External speech recognition is disabled. Manual and pasted transcript entry remain available. MediScribe AI does not persist raw audio recordings.',
        doctorVerification:
          'Doctor verification in this prototype is manual demonstration verification by a hospital administrator, not an external medical council check.'
      }
    });
  });

  // Serve built React static files when present (Docker / production mode)
  if (fs.existsSync(config.publicDir)) {
    app.use(express.static(config.publicDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) return next();
      return res.sendFile(path.join(config.publicDir, 'index.html'));
    });
  }

  app.use('/api/*', (req, res) => {
    return res.status(404).json({ error: 'API route not found' });
  });

  return { app, db, config };
}

const isMain = process.argv[1] && process.argv[1].endsWith('server.js');
if (isMain) {
  (async () => {
    const { app, config } = await createApp();
    if (config.ephemeralSecret) {
      console.log(
        '[MediScribe AI] DEMO MODE: Using ephemeral runtime JWT secret; login sessions reset on restart.'
      );
    }
    app.listen(config.port, () => {
      console.log(`[MediScribe AI] Server listening on http://localhost:${config.port}`);
    });
  })();
}
