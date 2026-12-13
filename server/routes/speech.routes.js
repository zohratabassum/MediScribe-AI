import express, { Router } from 'express';
import { requireAuth, requireVerifiedDoctor, checkDoctorHospitalAffiliation } from '../middleware/auth.js';
import { defaultWakeWordSpotter, pcmBufferToFloat32 } from '../services/wakeWordSpotter.js';

const router = Router();
const MAX_AUDIO_BYTES = 8 * 1024 * 1024;
const MAX_KWS_CHUNK_BYTES = 256 * 1024;
const pcmParser = express.raw({ type: 'application/octet-stream', limit: MAX_KWS_CHUNK_BYTES });
const SUPPORTED_MIME_TYPES = new Set([
  'audio/webm',
  'audio/ogg',
  'audio/wav',
  'audio/x-wav',
  'audio/mpeg',
  'audio/mp4',
  'audio/aac',
  'audio/flac'
]);
const LANGUAGES = new Set(['unknown', 'en-IN', 'hi-IN', 'kn-IN']);
const MODES = new Set(['transcribe', 'codemix', 'verbatim']);
const audioParser = express.raw({ type: 'audio/*', limit: MAX_AUDIO_BYTES });

function parseAudio(req, res, next) {
  audioParser(req, res, (error) => {
    if (!error) return next();
    if (error.type === 'entity.too.large') {
      return res.status(413).json({ error: 'Audio exceeds the 8 MiB request limit' });
    }
    return res.status(400).json({ error: 'Audio request could not be read' });
  });
}

function getHeader(req, name) {
  const value = req.get(name);
  return typeof value === 'string' ? value.trim() : '';
}

router.get('/status', requireAuth, requireVerifiedDoctor, (req, res) => {
  res.set('Cache-Control', 'no-store');
  return res.json({
    providers: {
      sarvam: {
        enabled: req.app.locals.speechProviders.externalSpeechEnabled,
        configured: req.app.locals.speechProviders.sarvamConfigured,
        model: 'saaras:v4',
        endpointType: 'REST',
        maximumClipSeconds: 30,
        modes: ['transcribe', 'codemix', 'verbatim']
      },
      browser: {
        enabled: req.app.locals.speechProviders.externalSpeechEnabled,
        serverManaged: false,
        notice: req.app.locals.speechProviders.externalSpeechEnabled
          ? 'Browser Web Speech availability and audio processing are determined by the browser.'
          : 'External speech recognition is disabled by the application.'
      },
      manual: { available: true }
    }
  });
});

router.post(
  '/transcribe',
  requireAuth,
  requireVerifiedDoctor,
  (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const mimeType = (req.get('Content-Type') || '').split(';', 1)[0].trim().toLowerCase();
    if (!SUPPORTED_MIME_TYPES.has(mimeType)) {
      return res.status(415).json({ error: 'Use a supported audio format' });
    }
    return next();
  },
  parseAudio,
  async (req, res) => {
    const { db, speechProviders } = req.app.locals;
    if (!speechProviders.externalSpeechEnabled) {
      return res.status(503).json({
        error: 'External speech processing is disabled; use manual or pasted transcript entry',
        code: 'external_speech_disabled'
      });
    }
    const audio = req.body;
    if (!Buffer.isBuffer(audio) || audio.length === 0) {
      return res.status(400).json({ error: 'Audio data is required' });
    }
    if (getHeader(req, 'x-speech-audio-consent') !== 'true') {
      return res.status(400).json({ error: 'Explicit audio transmission consent is required' });
    }

    const consultationId = getHeader(req, 'x-consultation-id');
    const patientId = getHeader(req, 'x-patient-id');
    const hospitalId = getHeader(req, 'x-hospital-id');
    const languageCode = getHeader(req, 'x-speech-language') || 'unknown';
    const mode = getHeader(req, 'x-speech-mode') || 'transcribe';
    if (
      !consultationId || consultationId.length > 128 ||
      !patientId || patientId.length > 128 ||
      !hospitalId || hospitalId.length > 128
    ) {
      return res.status(400).json({ error: 'Active consultation context is required' });
    }
    if (!LANGUAGES.has(languageCode) || !MODES.has(mode)) {
      return res.status(400).json({ error: 'Speech language or transcription mode is invalid' });
    }

    const consultation = db.prepare(`
      SELECT id, doctor_id, patient_id, hospital_id, status
      FROM consultations
      WHERE id = ?
    `).get(consultationId);
    if (!consultation) {
      return res.status(404).json({ error: 'Active consultation was not found' });
    }
    if (
      consultation.doctor_id !== req.doctorProfile.id ||
      consultation.patient_id !== patientId ||
      consultation.hospital_id !== hospitalId
    ) {
      return res.status(403).json({ error: 'Audio context does not match the authorized consultation' });
    }
    if (consultation.status !== 'in_progress') {
      return res.status(409).json({ error: 'Audio can only be transcribed for an active consultation' });
    }
    if (!checkDoctorHospitalAffiliation(db, req.doctorProfile.id, hospitalId)) {
      return res.status(403).json({ error: 'Doctor has no active affiliation at this hospital' });
    }

    const abortController = new AbortController();
    const abortIfDisconnected = () => {
      if (!res.writableEnded) abortController.abort();
    };
    req.once('aborted', abortIfDisconnected);
    res.once('close', abortIfDisconnected);

    try {
      const result = await speechProviders.sarvam.transcribe({
        audio,
        mimeType: (req.get('Content-Type') || '').split(';', 1)[0].trim().toLowerCase(),
        languageCode,
        mode,
        signal: abortController.signal
      });
      if (res.destroyed || res.writableEnded) return;
      return res.json({
        transcript: result.transcript,
        languageCode: result.languageCode,
        provider: 'sarvam',
        model: result.model,
        mode: result.mode,
        requestId: result.requestId
      });
    } catch (error) {
      if (error.code === 'client_aborted' || res.destroyed || res.writableEnded) return;
      return res.status(error.status || 502).json({
        error: error.message || 'Speech transcription is unavailable',
        code: error.code || 'speech_provider_error'
      });
    } finally {
      req.removeListener('aborted', abortIfDisconnected);
      res.removeListener('close', abortIfDisconnected);
    }
  }
);

function getSpotter(req) {
  return req.app.locals.wakeWordSpotter || defaultWakeWordSpotter;
}

router.get('/kws/status', requireAuth, requireVerifiedDoctor, (req, res) => {
  res.set('Cache-Control', 'no-store');
  return res.json(getSpotter(req).isAvailable());
});

router.post('/kws/session', requireAuth, requireVerifiedDoctor, (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const mode = req.body?.mode || 'wake';
    if (mode !== 'wake' && mode !== 'commands') {
      return res.status(400).json({ error: 'Unsupported KWS session mode' });
    }
    const session = getSpotter(req).createSession(req.user.id, mode);
    return res.status(201).json(session);
  } catch (error) {
    return res.status(503).json({
      error: error.message || 'Local wake-word engine is unavailable',
      code: 'kws_unavailable'
    });
  }
});

router.post(
  '/kws/chunk',
  requireAuth,
  requireVerifiedDoctor,
  (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    pcmParser(req, res, (error) => {
      if (!error) return next();
      if (error.type === 'entity.too.large') {
        return res.status(413).json({ error: 'PCM chunk exceeds size limit' });
      }
      return res.status(400).json({ error: 'PCM chunk could not be read' });
    });
  },
  (req, res) => {
    const sessionId = getHeader(req, 'x-kws-session-id');
    const format = getHeader(req, 'x-pcm-format') || 'int16';
    const sampleRateRaw = Number(getHeader(req, 'x-sample-rate') || '16000');
    const sampleRate = Number.isFinite(sampleRateRaw) && sampleRateRaw >= 8000 && sampleRateRaw <= 48000
      ? Math.round(sampleRateRaw)
      : 16000;

    if (!sessionId || !Buffer.isBuffer(req.body)) {
      return res.status(400).json({ error: 'KWS session id and PCM audio chunk are required' });
    }
    if (format !== 'int16' && format !== 'float32') {
      return res.status(400).json({ error: 'Unsupported PCM format' });
    }

    try {
      const samples = pcmBufferToFloat32(req.body, format);
      const result = getSpotter(req).processAudioChunk(sessionId, req.user.id, samples, sampleRate);
      if (!result) {
        return res.status(404).json({ error: 'KWS session not found or expired' });
      }
      return res.json(result);
    } catch (error) {
      return res.status(503).json({
        error: error.message || 'Local wake-word detection failed',
        code: 'kws_error'
      });
    }
  }
);

router.delete('/kws/session/:sessionId', requireAuth, requireVerifiedDoctor, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const closed = getSpotter(req).closeSession(req.params.sessionId, req.user.id);
  return res.json({ closed });
});

export default router;
