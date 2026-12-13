import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../server.js';
import { createWakeWordSpotter, defaultWakeWordSpotter, pcmBufferToFloat32, KEYWORD_TO_COMMAND } from '../services/wakeWordSpotter.js';
import { downsampleToInt16 } from '../../client/src/services/speech/localKwsClient.js';

async function startServer(custom = {}) {
  const { app, db, config } = await createApp({
    DB_PATH: ':memory:',
    DEMO_MODE: 'true',
    MEDICINE_CATALOG_AUTO_INIT: 'false',
    ...custom
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  return { server, port, db, config, baseUrl: `http://127.0.0.1:${port}`, app };
}

async function stopServer(server, db) {
  await new Promise((resolve) => server.close(resolve));
  db.close();
}

async function apiFetch(url, { method = 'GET', body, cookie } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (cookie) headers['Cookie'] = cookie;
  const res = await fetch(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const json = await res.json().catch(() => ({}));
  const setCookie = res.headers.get('set-cookie') ?? '';
  return { status: res.status, json, setCookie };
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);
const sherpa = require('sherpa-onnx-node');
const MODEL_DIR = path.resolve(
  __dirname,
  '../../client/public/models/sherpa-kws/sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20'
);

function extractCookie(setCookieHeader) {
  if (!setCookieHeader) return '';
  const match = setCookieHeader.match(/mediscribe_token=([^;]+)/);
  return match ? `mediscribe_token=${match[1]}` : '';
}

test('Sherpa-ONNX local wakeWordSpotter uses reliable MediScribe-prefixed wake, pause and stop phrases', async () => {
  const status = defaultWakeWordSpotter.isAvailable();
  assert.equal(status.available, true);
  assert.equal(status.engine, 'sherpa-onnx-node');
  assert.deepEqual(status.keywords, ['MEDISCRIBE', 'MEDISCRIBE_PAUSE', 'MEDISCRIBE_STOP']);
  assert.deepEqual(status.modeKeywords, {
    wake: ['MEDISCRIBE'],
    commands: ['MEDISCRIBE_PAUSE', 'MEDISCRIBE_STOP']
  });
  assert.deepEqual(KEYWORD_TO_COMMAND, {
    MEDISCRIBE: 'wake',
    MEDISCRIBE_PAUSE: 'pause',
    MEDISCRIBE_STOP: 'stop',
    STOP: 'stop'
  });
  const configuredKeywords = (await import('node:fs')).readFileSync(
    path.resolve(__dirname, '../config/kws-keywords.txt'), 'utf8'
  );
  assert.match(configuredKeywords, /@MEDISCRIBE_PAUSE/);
  assert.match(configuredKeywords, /@MEDISCRIBE_STOP/);
  assert.doesNotMatch(configuredKeywords, /@PAUSE\b|@RESUME\b|@STOP\b|P R IH0 S K R IH1 P SH AH0 N/);
  const wakeKeywords = (await import('node:fs')).readFileSync(
    path.resolve(__dirname, '../config/kws-wake-keywords.txt'), 'utf8'
  );
  const commandKeywords = (await import('node:fs')).readFileSync(
    path.resolve(__dirname, '../config/kws-command-keywords.txt'), 'utf8'
  );
  const demoCommandKeywords = (await import('node:fs')).readFileSync(
    path.resolve(__dirname, '../config/kws-demo-command-keywords.txt'), 'utf8'
  );
  assert.match(wakeKeywords, /@MEDISCRIBE\s*$/m);
  assert.doesNotMatch(wakeKeywords, /@MEDISCRIBE_(?:PAUSE|STOP)/);
  assert.match(commandKeywords, /@MEDISCRIBE_PAUSE/);
  assert.match(commandKeywords, /@MEDISCRIBE_STOP/);
  assert.doesNotMatch(commandKeywords, /@MEDISCRIBE\s*$/m);
  assert.doesNotMatch(commandKeywords, /@PAUSE\b|@STOP\b|@RESUME\b/);
  assert.match(demoCommandKeywords, /S T AA1 P @STOP/);
  assert.doesNotMatch(commandKeywords, /S T AA1 P @STOP/);

  // Verify real ONNX acoustic decoding on the bundled test_wavs/en_0.wav sample
  const wavSpotter = createWakeWordSpotter({
    modelDir: MODEL_DIR,
    keywordsFile: path.join(MODEL_DIR, 'test_wavs', 'keywords.txt')
  });
  const wavResult = wavSpotter.detectFromWaveFile(path.join(MODEL_DIR, 'test_wavs', 'en_0.wav'));
  assert.equal(wavResult.detected, true);
  assert.equal(wavResult.keyword, 'LIGHT_UP');

  // Actual MediScribe phrases synthesized as synthetic WAVs exercise the shipped keyword config.
  const customSpotter = createWakeWordSpotter({ modelDir: MODEL_DIR });
  const demoStopSpotter = createWakeWordSpotter({ modelDir: MODEL_DIR, standaloneStopEnabled: true });
  const fixtures = path.resolve(__dirname, 'fixtures/wakeword');
  assert.equal(customSpotter.detectFromWaveFile(path.join(fixtures, 'mediscribe.wav'), 'wake').command, 'wake');
  assert.equal(customSpotter.detectFromWaveFile(path.join(fixtures, 'mediscribe-pause.wav'), 'commands').command, 'pause');
  assert.equal(customSpotter.detectFromWaveFile(path.join(fixtures, 'mediscribe-stop.wav'), 'commands').command, 'stop');
  assert.equal(customSpotter.detectFromWaveFile(path.join(fixtures, 'stop.wav'), 'commands').detected, false);
  assert.equal(demoStopSpotter.detectFromWaveFile(path.join(fixtures, 'stop.wav'), 'commands').command, 'stop');
  assert.equal(customSpotter.detectFromWaveFile(path.join(fixtures, 'mediscribe-resume.wav'), 'commands').detected, false);

  // Verify session lifecycle & cross-user isolation
  const session = defaultWakeWordSpotter.createSession('doctor-user-1');
  assert.ok(session.sessionId);
  const silence = defaultWakeWordSpotter.processAudioChunk(session.sessionId, 'doctor-user-1', new Float32Array(3200), 16000);
  assert.equal(silence.detected, false);
  assert.equal(defaultWakeWordSpotter.processAudioChunk(session.sessionId, 'other-user', new Float32Array(1600), 16000), null);
  assert.equal(defaultWakeWordSpotter.closeSession(session.sessionId, 'other-user'), false);
  assert.equal(defaultWakeWordSpotter.closeSession(session.sessionId, 'doctor-user-1'), true);

  // Verify Int16 PCM conversion
  const pcm = Buffer.alloc(4);
  pcm.writeInt16LE(16384, 0);
  pcm.writeInt16LE(-16384, 2);
  const floatSamples = pcmBufferToFloat32(pcm, 'int16');
  assert.equal(floatSamples.length, 2);
  assert.ok(Math.abs(floatSamples[0] - 0.5) < 0.001);
  assert.ok(Math.abs(floatSamples[1] + 0.5) < 0.001);

  const browserRateSignal = downsampleToInt16(new Float32Array(48000).fill(0.25), 48000);
  assert.equal(browserRateSignal.length, 16000);
  assert.ok(Math.abs(browserRateSignal[0] - 8192) <= 1);
});

test('KWS API endpoints require verified doctor auth and stream PCM chunks cleanly', async (t) => {
  const { server, db, baseUrl, app } = await startServer();
  t.after(() => stopServer(server, db));

  // Unauthenticated rejected
  const unauth = await apiFetch(`${baseUrl}/api/speech/kws/status`);
  assert.equal(unauth.status, 401);

  // Patient rejected
  const patLogin = await apiFetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    body: { email: 'aarav.patient@demo.mediscribe.local', password: 'DemoPass@2026' }
  });
  const patCookie = extractCookie(patLogin.setCookie);
  const patStatus = await apiFetch(`${baseUrl}/api/speech/kws/status`, { cookie: patCookie });
  assert.equal(patStatus.status, 403);

  // Verified doctor succeeds
  const docLogin = await apiFetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    body: { email: 'dr.ananya@demo.mediscribe.local', password: 'DemoPass@2026' }
  });
  const docCookie = extractCookie(docLogin.setCookie);

  const statusRes = await apiFetch(`${baseUrl}/api/speech/kws/status`, { cookie: docCookie });
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.json.available, true);

  const sessionRes = await apiFetch(`${baseUrl}/api/speech/kws/session`, {
    method: 'POST',
    cookie: docCookie
  });
  assert.equal(sessionRes.status, 201);
  assert.equal(sessionRes.json.mode, 'wake');
  assert.deepEqual(sessionRes.json.keywords, ['MEDISCRIBE']);
  const { sessionId } = sessionRes.json;
  assert.ok(sessionId);

  const pcmChunk = Buffer.alloc(3200 * 2);
  const chunkRes = await fetch(`${baseUrl}/api/speech/kws/chunk`, {
    method: 'POST',
    headers: {
      Cookie: docCookie,
      'Content-Type': 'application/octet-stream',
      'x-kws-session-id': sessionId,
      'x-pcm-format': 'int16',
      'x-sample-rate': '16000'
    },
    body: pcmChunk
  });
  assert.equal(chunkRes.status, 200);
  const chunkJson = await chunkRes.json();
  assert.equal(chunkJson.detected, false);

  // Stream a synthetic "MediScribe pause" recording through the same PCM conversion and API used by the browser.
  const commandSessionRes = await apiFetch(`${baseUrl}/api/speech/kws/session`, {
    method: 'POST', cookie: docCookie, body: { mode: 'commands' }
  });
  assert.equal(commandSessionRes.status, 201);
  assert.equal(commandSessionRes.json.mode, 'commands');
  assert.deepEqual(commandSessionRes.json.keywords, ['MEDISCRIBE_PAUSE', 'MEDISCRIBE_STOP']);
  const commandSessionId = commandSessionRes.json.sessionId;
  const wave = sherpa.readWave(path.resolve(__dirname, 'fixtures/wakeword/mediscribe-pause.wav'));
  const resampled = downsampleToInt16(wave.samples, wave.sampleRate);
  const samplesWithTail = new Int16Array(resampled.length + 16000 * 0.8);
  samplesWithTail.set(resampled);
  let pauseDetected = false;
  for (let offset = 0; offset < samplesWithTail.length; offset += 5120) {
    const chunk = samplesWithTail.subarray(offset, Math.min(offset + 5120, samplesWithTail.length));
    const audio = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const streamed = await fetch(`${baseUrl}/api/speech/kws/chunk`, {
      method: 'POST',
      headers: {
        Cookie: docCookie,
        'Content-Type': 'application/octet-stream',
        'x-kws-session-id': commandSessionId,
        'x-pcm-format': 'int16',
        'x-sample-rate': '16000'
      },
      body: audio
    });
    assert.equal(streamed.status, 200);
    const result = await streamed.json();
    if (result.command === 'pause') pauseDetected = true;
  }
  assert.equal(pauseDetected, true);

  // The standalone Stop phrase is absent by default and appears only with explicit demo opt-in.
  const standaloneStopSession = await apiFetch(`${baseUrl}/api/speech/kws/session`, {
    method: 'POST', cookie: docCookie, body: { mode: 'commands' }
  });
  assert.equal(standaloneStopSession.status, 201);
  assert.deepEqual(standaloneStopSession.json.keywords, ['MEDISCRIBE_PAUSE', 'MEDISCRIBE_STOP']);

  app.locals.wakeWordSpotter = createWakeWordSpotter({ standaloneStopEnabled: true });
  const demoStopSession = await apiFetch(`${baseUrl}/api/speech/kws/session`, {
    method: 'POST', cookie: docCookie, body: { mode: 'commands' }
  });
  assert.equal(demoStopSession.status, 201);
  assert.deepEqual(demoStopSession.json.keywords, ['MEDISCRIBE_PAUSE', 'MEDISCRIBE_STOP', 'STOP']);
  const closeRes = await apiFetch(`${baseUrl}/api/speech/kws/session/${demoStopSession.json.sessionId}`, {
    method: 'DELETE',
    cookie: docCookie
  });
  assert.equal(closeRes.status, 200);
  assert.equal(closeRes.json.closed, true);
});

test('Doctor appointment visibility and appointment-to-consultation navigation', async (t) => {
  const { server, db, baseUrl } = await startServer();
  t.after(() => stopServer(server, db));

  // Admin schedules an appointment for Dr. Ananya at Bengaluru Care Clinic
  const adminLogin = await apiFetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    body: { email: 'admin.bengaluru@demo.mediscribe.local', password: 'DemoPass@2026' }
  });
  assert.equal(adminLogin.status, 200);
  const adminCookie = extractCookie(adminLogin.setCookie);

  const hospitalRes = await apiFetch(`${baseUrl}/api/hospital`, { cookie: adminCookie });
  const hospitalId = hospitalRes.json.hospital.id;
  const drAnanya = hospitalRes.json.doctors.find((d) => d.full_name.includes('Ananya Rao'));
  assert.ok(drAnanya);

  const patientsRes = await apiFetch(`${baseUrl}/api/hospital/patients`, { cookie: adminCookie });
  const targetPatient = patientsRes.json.patients[0];
  assert.ok(targetPatient);

  const futureTime = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
  const createAppt = await apiFetch(`${baseUrl}/api/hospital/appointments`, {
    method: 'POST',
    cookie: adminCookie,
    body: {
      patient_id: targetPatient.id,
      doctor_id: drAnanya.id,
      scheduled_at: futureTime
    }
  });
  assert.equal(createAppt.status, 201);
  const appointmentId = createAppt.json.id;

  // Doctor views scheduled appointments at Bengaluru Care Clinic
  const docLogin = await apiFetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    body: { email: 'dr.ananya@demo.mediscribe.local', password: 'DemoPass@2026' }
  });
  const docCookie = extractCookie(docLogin.setCookie);

  const docAppts = await apiFetch(
    `${baseUrl}/api/consultations/appointments?hospitalId=${encodeURIComponent(hospitalId)}`,
    { cookie: docCookie }
  );
  assert.equal(docAppts.status, 200);
  const scheduled = docAppts.json.appointments.find((a) => a.id === appointmentId);
  assert.ok(scheduled);
  assert.equal(scheduled.status, 'scheduled');
  assert.equal(scheduled.patient_code, targetPatient.patient_code);

  // Unaffiliated hospital query is rejected
  const badHosp = await apiFetch(
    `${baseUrl}/api/consultations/appointments?hospitalId=nonexistent-hosp`,
    { cookie: docCookie }
  );
  assert.equal(badHosp.status, 403);

  // Starting a consultation from the appointment completes the appointment atomically
  const startConsult = await apiFetch(`${baseUrl}/api/consultations`, {
    method: 'POST',
    cookie: docCookie,
    body: {
      hospital_id: hospitalId,
      patient_id: targetPatient.id,
      appointment_id: appointmentId,
      chief_complaint: 'Scheduled follow-up'
    }
  });
  assert.equal(startConsult.status, 201);
  assert.ok(startConsult.json.consultation.id);

  // Verify appointment is now marked completed and cannot be started twice
  const afterAppts = await apiFetch(
    `${baseUrl}/api/consultations/appointments?hospitalId=${encodeURIComponent(hospitalId)}`,
    { cookie: docCookie }
  );
  const updatedAppt = afterAppts.json.appointments.find((a) => a.id === appointmentId);
  assert.equal(updatedAppt.status, 'completed');

  const duplicateStart = await apiFetch(`${baseUrl}/api/consultations`, {
    method: 'POST',
    cookie: docCookie,
    body: {
      hospital_id: hospitalId,
      patient_id: targetPatient.id,
      appointment_id: appointmentId
    }
  });
  assert.equal(duplicateStart.status, 409);
});
