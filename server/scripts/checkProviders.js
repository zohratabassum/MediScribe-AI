// Explicit opt-in live checks. Only embedded synthetic data is sent.
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { execFileSync } from 'node:child_process';
import { createSarvamSpeechProvider } from '../services/speech/sarvamSpeechProvider.js';
import { addContext } from '../services/contextExtraction.js';

const settings = parseEnv(readFileSync(new URL('../../.env.finale', import.meta.url), 'utf8'));
const speechKey = settings.SARVAM_API_KEY?.trim();
const contextKey = settings.GEMINI_API_KEY?.trim();
function report(provider, pass, details) {
  console.log(provider, pass ? 'PASS' : 'INCOMPLETE', details);
  if (!pass) process.exitCode = 1;
}

function monitoredFetch(service) {
  return async (url, options) => {
    try {
      const response = await fetch(url, { ...options, redirect: 'error' });
      console.log(service, 'HTTP', response.status);
      return response;
    } catch (error) {
      console.log(service, error.name === 'TimeoutError' ? 'timeout' : 'connection failed');
      throw error;
    }
  };
}

async function checkSpeech() {
  if (!speechKey || (settings.EXTERNAL_SPEECH_ENABLED ?? 'true').toLowerCase() !== 'true') {
    return report('Sarvam', false, 'Missing key or speech disabled');
  }
  // Generate a new WAV in memory. Never read a recording from the workspace.
  const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Speech
    $stream = New-Object System.IO.MemoryStream
    $voice = New-Object System.Speech.Synthesis.SpeechSynthesizer
    $voice.Rate = -2
    $voice.SetOutputToWaveStream($stream)
    $voice.Speak('Patient reports a sore throat. Clinical notes. Voice sounds hoarse. Advice. Rest.')
    $voice.SetOutputToNull()
    $voice.Dispose()
    [Console]::Write([Convert]::ToBase64String($stream.ToArray()))
  `;
  const audio = Buffer.from(execFileSync('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { windowsHide: true, timeout: 30000, maxBuffer: 4000000, encoding: 'utf8' }), 'base64');
  if (audio.toString('ascii', 0, 4) !== 'RIFF') throw Error();
  const provider = createSarvamSpeechProvider({ apiKey: speechKey, fetchImpl: monitoredFetch('Sarvam') });
  const result = await provider.transcribe({ audio, mimeType: 'audio/wav', languageCode: 'unknown', mode: 'codemix' });
  const detectedEnglish = /^en(?:-|$)/i.test(result.languageCode || '');
  const phraseMatched = /sore throat/i.test(result.transcript);
  report('Sarvam', detectedEnglish && phraseMatched, { detectedEnglish, phraseMatched });
}

async function checkContext() {
  if (!contextKey) return report('Gemini', false, 'Missing key');
  const draft = {
    originalTranscript: 'मुझे खांसी है। Voice sounds hoarse. ಸಲಹೆ: ನೀರು ಕುಡಿಯಿರಿ. Follow up on 2027-01-09.',
    fields: { chief_complaint: { status: 'missing' }, clinical_notes: { status: 'missing' } }
  };
  await addContext(draft, contextKey, monitoredFetch('Gemini'));
  const { status, suggestions } = draft.context;
  const notes = suggestions.some(s => s.field === 'clinical_notes' && s.text.includes('hoarse'));
  const evidence = suggestions.every(s => draft.originalTranscript.slice(s.start, s.end) === s.text);
  report('Gemini', status === 'review' && notes && evidence, { status, notes, evidence: suggestions.length && evidence,
    fields: suggestions.map(s => s.field) });
}

const choice = process.argv[2];
if (!choice || choice === 'gemini') await checkContext();
if (!choice || choice === 'sarvam') {
  await checkSpeech().catch(error => report('Sarvam', false,
    error.name === 'SpeechProviderError' ? error.code : 'Synthetic audio unavailable'));
}
