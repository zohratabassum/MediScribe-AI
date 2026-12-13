import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createApp } from '../server.js';
import { openDatabase } from '../db/connection.js';
import { seedDatabase } from '../db/seed.js';
import { loadConfig } from '../config/env.js';
import {
  appendTranscriptSegment,
  getDefaultSpeechProvider,
  isCurrentRecordingSession,
  RECORDING_STATES,
  transitionRecordingState
} from '../../client/src/services/speech/recordingState.js';
import { createBrowserSpeechSession } from '../../client/src/services/speech/browserSpeechProvider.js';
import {
  createSarvamSpeechProvider
} from '../services/speech/sarvamSpeechProvider.js';

const HOSPITAL_ID = '00000000-0000-4000-8000-000000000401';
const PATIENT_ID = '00000000-0000-4000-8000-000000000602';

async function startServer(overrides = {}) {
  const { app, db } = await createApp({
    DB_PATH: ':memory:',
    DEMO_MODE: 'true',
    ...overrides
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  return { server, db, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

async function stopServer(server, db) {
  await new Promise((resolve) => server.close(resolve));
  db.close();
}

function getCookie(response) {
  return (response.headers.get('set-cookie') || '').match(/mediscribe_token=([^;]+)/)?.[0] || '';
}

async function loginDoctor(baseUrl) {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'dr.ananya@demo.mediscribe.local',
      password: 'DemoPass@2026'
    })
  });
  return getCookie(response);
}

async function createConsultation(baseUrl, cookie) {
  const response = await fetch(`${baseUrl}/api/consultations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({
      hospital_id: HOSPITAL_ID,
      patient_id: PATIENT_ID,
      chief_complaint: 'Synthetic speech test'
    })
  });
  assert.equal(response.status, 201);
  return (await response.json()).consultation.id;
}

function audioHeaders(cookie, consultationId, overrides = {}) {
  return {
    Cookie: cookie,
    'Content-Type': 'audio/webm',
    'X-Speech-Audio-Consent': 'true',
    'X-Consultation-Id': consultationId,
    'X-Patient-Id': PATIENT_ID,
    'X-Hospital-Id': HOSPITAL_ID,
    'X-Speech-Language': 'unknown',
    'X-Speech-Mode': 'codemix',
    ...overrides
  };
}

test('recording state machine covers permission, pause, resume, processing and interruption', () => {
  let state = RECORDING_STATES.IDLE;
  for (const event of ['START', 'PERMISSION_GRANTED', 'PAUSE', 'RESUME', 'RESUMED', 'STOP', 'COMPLETED']) {
    state = transitionRecordingState(state, event);
  }
  assert.equal(state, RECORDING_STATES.COMPLETED);
  state = transitionRecordingState(state, 'START');
  state = transitionRecordingState(state, 'STARTED');
  state = transitionRecordingState(state, 'INTERRUPTED');
  assert.equal(state, RECORDING_STATES.ERROR);
  assert.throws(() => transitionRecordingState(state, 'RESUMED'), /Invalid recording transition/);
});

test('transcript segments preserve exact text, deduplicate event IDs, and retain deliberate repeats', () => {
  const seen = new Set();
  const first = appendTranscriptSegment('', '  dose 1.5 mg\n', 'session-a:1', seen);
  assert.equal(first, '  dose 1.5 mg\n');
  assert.equal(appendTranscriptSegment(first, 'ignored duplicate', 'session-a:1', seen), first);
  assert.equal(appendTranscriptSegment(first, 'dose 1.5 mg', 'session-b:1', seen), '  dose 1.5 mg\ndose 1.5 mg');
});

test('stale recording events are rejected and provider selection never silently chooses Sarvam', () => {
  assert.equal(isCurrentRecordingSession(7, 7), true);
  assert.equal(isCurrentRecordingSession(8, 7), false);
  assert.equal(getDefaultSpeechProvider(true), 'browser');
  assert.equal(getDefaultSpeechProvider(false), 'manual');
});

test('browser speech adapter emits each final result once and retains provider identity', () => {
  let instance;
  class FakeRecognition {
    constructor() {
      instance = this;
    }
    start() {}
    stop() {}
    abort() {}
  }

  const finals = [];
  let interim = '';
  const session = createBrowserSpeechSession({
    language: 'kn-IN',
    onFinal: (text, id) => finals.push({ text, id }),
    onInterim: (text) => { interim = text; },
    target: { SpeechRecognition: FakeRecognition }
  });
  session.start();
  const result = { isFinal: true, 0: { transcript: 'ಮಾತ್ರೆ 1' } };
  instance.onresult({ resultIndex: 0, results: [result] });
  instance.onresult({ resultIndex: 0, results: [result] });
  assert.equal(finals.length, 1);
  assert.equal(finals[0].text, 'ಮಾತ್ರೆ 1');
  assert.equal(interim, '');
});

test('Sarvam adapter sends documented Saaras v4 fields and preserves the exact returned transcript', async () => {
  let captured;
  const provider = createSarvamSpeechProvider({
    apiKey: 'synthetic-mock-key',
    fetchImpl: async (url, options) => {
      const file = options.body.get('file');
      captured = {
        url,
        key: options.headers['api-subscription-key'],
        model: options.body.get('model'),
        mode: options.body.get('mode'),
        languageCode: options.body.get('language_code'),
        audio: Buffer.from(await file.arrayBuffer()).toString()
      };
      return new Response(JSON.stringify({
        transcript: '  Patient says "no fever"; 1.5 mg\n',
        language_code: 'hi-IN',
        request_id: 'synthetic-request-id'
      }), { status: 200 });
    }
  });

  const result = await provider.transcribe({
    audio: Buffer.from('synthetic audio bytes'),
    mimeType: 'audio/webm',
    languageCode: 'unknown',
    mode: 'codemix'
  });
  assert.equal(captured.url, 'https://api.sarvam.ai/speech-to-text');
  assert.equal(captured.key, 'synthetic-mock-key');
  assert.equal(captured.model, 'saaras:v4');
  assert.equal(captured.mode, 'codemix');
  assert.equal(captured.languageCode, 'unknown');
  assert.equal(captured.audio, 'synthetic audio bytes');
  assert.equal(result.transcript, '  Patient says "no fever"; 1.5 mg\n');
  assert.equal(result.languageCode, 'hi-IN');
});

test('Sarvam adapter handles missing credentials, invalid responses, quota errors and timeouts', async () => {
  let called = false;
  const unconfigured = createSarvamSpeechProvider({
    fetchImpl: async () => { called = true; }
  });
  await assert.rejects(
    unconfigured.transcribe({ audio: Buffer.from('x'), mimeType: 'audio/webm' }),
    (error) => error.code === 'provider_not_configured' && error.status === 503
  );
  assert.equal(called, false);

  const invalid = createSarvamSpeechProvider({
    apiKey: 'synthetic-mock-key',
    fetchImpl: async () => new Response(JSON.stringify({ transcript: 1 }), { status: 200 })
  });
  await assert.rejects(
    invalid.transcribe({ audio: Buffer.from('x'), mimeType: 'audio/webm' }),
    (error) => error.code === 'invalid_provider_response'
  );

  const limited = createSarvamSpeechProvider({
    apiKey: 'synthetic-mock-key',
    fetchImpl: async () => new Response('{}', { status: 429 })
  });
  await assert.rejects(
    limited.transcribe({ audio: Buffer.from('x'), mimeType: 'audio/webm' }),
    (error) => error.code === 'provider_rate_limited' && error.status === 429
  );

  const slow = createSarvamSpeechProvider({
    apiKey: 'synthetic-mock-key',
    timeoutMs: 5,
    fetchImpl: async (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      }, { once: true });
    })
  });
  await assert.rejects(
    slow.transcribe({ audio: Buffer.from('x'), mimeType: 'audio/webm' }),
    (error) => error.code === 'provider_timeout' && error.status === 504
  );
});

test('speech configuration remains zero-config and validates optional timeout settings', () => {
  const config = loadConfig({ NODE_ENV: 'development', DEMO_MODE: 'true', SARVAM_API_KEY: '' });
  assert.equal(config.sarvamApiKey, '');
  assert.equal(config.externalSpeechEnabled, true);
  assert.equal(config.sarvamSttTimeoutMs, 25000);
  assert.equal(loadConfig({ EXTERNAL_SPEECH_ENABLED: 'false' }).externalSpeechEnabled, false);
  assert.throws(
    () => loadConfig({ SARVAM_STT_TIMEOUT_MS: '1000ms' }),
    /SARVAM_STT_TIMEOUT_MS/
  );
});

test('existing prescription databases migrate transcript origin without losing draft text', async () => {
  const dbPath = path.join(os.tmpdir(), `mediscribe-speech-migration-${crypto.randomUUID()}.db`);
  let db;
  let migrated;
  try {
    db = await openDatabase(dbPath);
    seedDatabase(db);
    const doctorId = db.prepare('SELECT id FROM doctor_profiles LIMIT 1').get().id;
    const patientId = db.prepare(
      "SELECT id FROM patient_profiles WHERE patient_code = 'DEMO-PAT-1002'"
    ).get().id;
    const consultationId = crypto.randomUUID();
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO consultations (
        id, hospital_id, doctor_id, patient_id, status, started_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'in_progress', ?, ?, ?)
    `).run(consultationId, HOSPITAL_ID, doctorId, patientId, now, now, now);
    db.prepare(`
      INSERT INTO prescriptions (
        id, prescription_number, consultation_id, hospital_id, doctor_id, patient_id,
        status, speech_language, transcript_text, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'draft', 'hi-IN', ?, ?, ?)
    `).run(
      'speech-migration-prescription',
      'RX-SPEECH-MIGRATION',
      consultationId,
      HOSPITAL_ID,
      doctorId,
      patientId,
      'Original saved synthetic transcript',
      now,
      now
    );
    db._sql.run('ALTER TABLE prescriptions DROP COLUMN transcript_origin');
    db.close();
    db = null;

    migrated = await openDatabase(dbPath);
    const columns = migrated.prepare('PRAGMA table_info(prescriptions)').all();
    assert.ok(columns.some((column) => column.name === 'transcript_origin'));
    const prescription = migrated.prepare(
      'SELECT transcript_text, transcript_origin, speech_language FROM prescriptions WHERE id = ?'
    ).get('speech-migration-prescription');
    assert.equal(prescription.transcript_text, 'Original saved synthetic transcript');
    assert.equal(prescription.transcript_origin, 'unknown');
    assert.equal(prescription.speech_language, 'hi-IN');
  } finally {
    migrated?.close();
    db?.close();
    for (const file of [dbPath, `${dbPath}.tmp`]) {
      if (fs.existsSync(file)) fs.rmSync(file, { force: true });
    }
  }
});

test('speech status and transcription require an authenticated verified doctor', async () => {
  const { server, db, baseUrl } = await startServer({
    SARVAM_API_KEY: 'synthetic-mock-key',
    SARVAM_FETCH_IMPL: async () => new Response(JSON.stringify({
      transcript: 'synthetic response',
      language_code: 'en-IN',
      request_id: 'synthetic-api-test'
    }), { status: 200 })
  });
  try {
    const status = await fetch(`${baseUrl}/api/speech/status`);
    assert.equal(status.status, 401);
    const unauthenticated = await fetch(`${baseUrl}/api/speech/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/webm' },
      body: Buffer.from('synthetic audio')
    });
    assert.equal(unauthenticated.status, 401);

    const patientLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'aarav.patient@demo.mediscribe.local',
        password: 'DemoPass@2026'
      })
    });
    const patientCookie = getCookie(patientLogin);
    const patientStatus = await fetch(`${baseUrl}/api/speech/status`, {
      headers: { Cookie: patientCookie }
    });
    assert.equal(patientStatus.status, 403);

    const doctorCookie = await loginDoctor(baseUrl);
    const doctorStatus = await fetch(`${baseUrl}/api/speech/status`, {
      headers: { Cookie: doctorCookie }
    });
    assert.equal(doctorStatus.status, 200);
    const providers = (await doctorStatus.json()).providers;
    assert.equal(providers.sarvam.configured, true);
    assert.equal(providers.sarvam.enabled, true);
    assert.equal(providers.browser.enabled, true);
  } finally {
    await stopServer(server, db);
  }
});

test('external speech disable blocks browser availability and server audio requests', async () => {
  let upstreamCalls = 0;
  const { server, db, baseUrl } = await startServer({
    EXTERNAL_SPEECH_ENABLED: 'false',
    SARVAM_API_KEY: 'synthetic-mock-key',
    SARVAM_FETCH_IMPL: async () => {
      upstreamCalls += 1;
      return new Response('{}', { status: 200 });
    }
  });
  try {
    const cookie = await loginDoctor(baseUrl);
    const consultationId = await createConsultation(baseUrl, cookie);
    const status = await fetch(`${baseUrl}/api/speech/status`, {
      headers: { Cookie: cookie }
    });
    const providers = (await status.json()).providers;
    assert.equal(providers.browser.enabled, false);
    assert.equal(providers.sarvam.enabled, false);
    assert.equal(providers.sarvam.configured, false);

    const response = await fetch(`${baseUrl}/api/speech/transcribe`, {
      method: 'POST',
      headers: audioHeaders(cookie, consultationId),
      body: Buffer.from('synthetic audio bytes')
    });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, 'external_speech_disabled');
    assert.equal(upstreamCalls, 0);
  } finally {
    await stopServer(server, db);
  }
});

test('transcription is consultation-bound, consent-gated, and does not persist audio', async () => {
  let upstreamCalls = 0;
  let upstreamAudio = '';
  const { server, db, baseUrl } = await startServer({
    SARVAM_API_KEY: 'synthetic-mock-key',
    SARVAM_FETCH_IMPL: async (_url, options) => {
      upstreamCalls += 1;
      upstreamAudio = Buffer.from(await options.body.get('file').arrayBuffer()).toString();
      return new Response(JSON.stringify({
        transcript: '  synthetic Hindi-English transcript  ',
        language_code: 'hi-IN',
        request_id: 'synthetic-route-test'
      }), { status: 200 });
    }
  });
  try {
    const cookie = await loginDoctor(baseUrl);
    const consultationId = await createConsultation(baseUrl, cookie);
    const noConsent = await fetch(`${baseUrl}/api/speech/transcribe`, {
      method: 'POST',
      headers: audioHeaders(cookie, consultationId, { 'X-Speech-Audio-Consent': 'false' }),
      body: Buffer.from('synthetic audio')
    });
    assert.equal(noConsent.status, 400);
    assert.equal(upstreamCalls, 0);

    const mismatchedContext = await fetch(`${baseUrl}/api/speech/transcribe`, {
      method: 'POST',
      headers: audioHeaders(cookie, consultationId, {
        'X-Patient-Id': '00000000-0000-4000-8000-000000000601'
      }),
      body: Buffer.from('synthetic audio')
    });
    assert.equal(mismatchedContext.status, 403);
    assert.equal(upstreamCalls, 0);

    const unsupportedMedia = await fetch(`${baseUrl}/api/speech/transcribe`, {
      method: 'POST',
      headers: audioHeaders(cookie, consultationId, { 'Content-Type': 'text/plain' }),
      body: Buffer.from('synthetic audio')
    });
    assert.equal(unsupportedMedia.status, 415);

    const oversizedAudio = await fetch(`${baseUrl}/api/speech/transcribe`, {
      method: 'POST',
      headers: audioHeaders(cookie, consultationId),
      body: Buffer.alloc((8 * 1024 * 1024) + 1)
    });
    assert.equal(oversizedAudio.status, 413);
    assert.equal(upstreamCalls, 0);

    const response = await fetch(`${baseUrl}/api/speech/transcribe`, {
      method: 'POST',
      headers: audioHeaders(cookie, consultationId),
      body: Buffer.from('synthetic audio bytes')
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const result = await response.json();
    assert.equal(result.transcript, '  synthetic Hindi-English transcript  ');
    assert.equal(result.languageCode, 'hi-IN');
    assert.equal(result.provider, 'sarvam');
    assert.equal(upstreamCalls, 1);
    assert.equal(upstreamAudio, 'synthetic audio bytes');
    assert.equal(db.prepare(
      'SELECT COUNT(*) AS count FROM prescriptions WHERE transcript_text = ?'
    ).get(upstreamAudio).count, 0);
  } finally {
    await stopServer(server, db);
  }
});

test('prescription drafts persist and update speech language and transcript origin', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const cookie = await loginDoctor(baseUrl);
    const consultationId = await createConsultation(baseUrl, cookie);
    const draftResponse = await fetch(`${baseUrl}/api/prescriptions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        consultation_id: consultationId,
        hospital_id: HOSPITAL_ID,
        patient_id: PATIENT_ID,
        transcript_text: 'Synthetic spoken phrase',
        speech_language: 'kn-IN',
        transcript_origin: 'sarvam',
        items: []
      })
    });
    assert.equal(draftResponse.status, 201);
    const draft = (await draftResponse.json()).prescription;
    assert.equal(draft.transcript_origin, 'sarvam');
    assert.equal(draft.speech_language, 'kn-IN');

    const invalidOrigin = await fetch(`${baseUrl}/api/prescriptions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        consultation_id: consultationId,
        hospital_id: HOSPITAL_ID,
        patient_id: PATIENT_ID,
        transcript_origin: 'wispr'
      })
    });
    assert.equal(invalidOrigin.status, 400);

    const updateResponse = await fetch(`${baseUrl}/api/prescriptions/${draft.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        transcript_origin: 'mixed',
        speech_language: 'unknown'
      })
    });
    assert.equal(updateResponse.status, 200);
    const updated = (await updateResponse.json()).prescription;
    assert.equal(updated.transcript_origin, 'mixed');
    assert.equal(updated.speech_language, 'unknown');
    assert.equal(updated.transcript_text, 'Synthetic spoken phrase');
    assert.equal(
      db.prepare('SELECT transcript_origin FROM prescriptions WHERE id = ?').get(draft.id).transcript_origin,
      'mixed'
    );
  } finally {
    await stopServer(server, db);
  }
});

test('missing Sarvam configuration is reported without disabling manual input', async () => {
  const { server, db, baseUrl } = await startServer();
  try {
    const cookie = await loginDoctor(baseUrl);
    const consultationId = await createConsultation(baseUrl, cookie);
    const statusResponse = await fetch(`${baseUrl}/api/speech/status`, {
      headers: { Cookie: cookie }
    });
    assert.equal((await statusResponse.json()).providers.sarvam.configured, false);

    const response = await fetch(`${baseUrl}/api/speech/transcribe`, {
      method: 'POST',
      headers: audioHeaders(cookie, consultationId),
      body: Buffer.from('synthetic audio')
    });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, 'provider_not_configured');
  } finally {
    await stopServer(server, db);
  }
});
