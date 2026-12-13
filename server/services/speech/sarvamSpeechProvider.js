export class SpeechProviderError extends Error {
  constructor(code, status, message) {
    super(message);
    this.name = 'SpeechProviderError';
    this.code = code;
    this.status = status;
  }
}

const FILE_EXTENSIONS = new Map([
  ['audio/webm', 'webm'],
  ['audio/ogg', 'ogg'],
  ['audio/wav', 'wav'],
  ['audio/x-wav', 'wav'],
  ['audio/mpeg', 'mp3'],
  ['audio/mp4', 'm4a'],
  ['audio/aac', 'aac'],
  ['audio/flac', 'flac']
]);

export function createSarvamSpeechProvider({
  apiKey = '',
  timeoutMs = 25000,
  fetchImpl = globalThis.fetch
} = {}) {
  const configured = Boolean(String(apiKey).trim());

  async function transcribe({
    audio,
    mimeType,
    languageCode = 'unknown',
    mode = 'transcribe',
    signal
  }) {
    if (!configured) {
      throw new SpeechProviderError(
        'provider_not_configured',
        503,
        'Sarvam transcription is not configured'
      );
    }
    if (!Buffer.isBuffer(audio) || audio.length === 0) {
      throw new SpeechProviderError('invalid_audio', 400, 'Audio data is empty or invalid');
    }
    const extension = FILE_EXTENSIONS.get(mimeType);
    if (!extension) {
      throw new SpeechProviderError('unsupported_audio_type', 415, 'Audio format is not supported');
    }
    if (!['unknown', 'en-IN', 'hi-IN', 'kn-IN'].includes(languageCode)) {
      throw new SpeechProviderError('invalid_language', 400, 'Speech language is not supported');
    }
    if (!['transcribe', 'codemix', 'verbatim'].includes(mode)) {
      throw new SpeechProviderError('invalid_mode', 400, 'Speech transcription mode is not supported');
    }

    const body = new FormData();
    body.append('file', new Blob([audio], { type: mimeType }), `dictation.${extension}`);
    body.append('model', 'saaras:v4');
    body.append('mode', mode);
    body.append('language_code', languageCode);

    const timeoutController = new AbortController();
    let timedOut = false;
    const abortFromCaller = () => timeoutController.abort();
    const timeout = setTimeout(() => {
      timedOut = true;
      timeoutController.abort();
    }, timeoutMs);
    signal?.addEventListener('abort', abortFromCaller, { once: true });

    try {
      const response = await fetchImpl('https://api.sarvam.ai/speech-to-text', {
        method: 'POST',
        redirect: 'error',
        headers: { 'api-subscription-key': String(apiKey).trim() },
        body,
        signal: timeoutController.signal
      });

      if (!response.ok) {
        if (response.status === 429) {
          throw new SpeechProviderError('provider_rate_limited', 429, 'Sarvam rate limit reached');
        }
        if (response.status === 401 || response.status === 403) {
          throw new SpeechProviderError('provider_auth_failed', 503, 'Sarvam credentials were rejected');
        }
        throw new SpeechProviderError('provider_request_failed', 502, 'Sarvam transcription failed');
      }

      let result;
      try {
        result = await response.json();
      } catch {
        throw new SpeechProviderError('invalid_provider_response', 502, 'Sarvam returned an invalid response');
      }
      if (!result || typeof result.transcript !== 'string') {
        throw new SpeechProviderError('invalid_provider_response', 502, 'Sarvam returned an invalid response');
      }

      return {
        transcript: result.transcript,
        languageCode: typeof result.language_code === 'string' ? result.language_code : null,
        requestId: typeof result.request_id === 'string' ? result.request_id : null,
        model: 'saaras:v4',
        mode
      };
    } catch (error) {
      if (error instanceof SpeechProviderError) throw error;
      if (timedOut) {
        throw new SpeechProviderError('provider_timeout', 504, 'Sarvam transcription timed out');
      }
      if (signal?.aborted) {
        throw new SpeechProviderError('client_aborted', 499, 'Speech request was cancelled');
      }
      throw new SpeechProviderError('provider_unavailable', 502, 'Sarvam is temporarily unavailable');
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abortFromCaller);
    }
  }

  return {
    configured,
    transcribe
  };
}
