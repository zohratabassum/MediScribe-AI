import express, { Router } from 'express';
import { requireAuth, requireVerifiedDoctor, checkDoctorHospitalAffiliation } from '../middleware/auth.js';

const router = Router();
const MAX_AUDIO_BYTES = 8 * 1024 * 1024;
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
        configured: req.app.locals.speechProviders.sarvamConfigured,
        model: 'saaras:v4',
        endpointType: 'REST',
        maximumClipSeconds: 30,
        modes: ['transcribe', 'codemix', 'verbatim']
      },
      browser: {
        serverManaged: false,
        notice: 'Browser Web Speech availability and processing are determined by the browser.'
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

export default router;
