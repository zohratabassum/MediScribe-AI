export class SpeechClientError extends Error {
  constructor(code, message, status = 0) {
    super(message);
    this.name = 'SpeechClientError';
    this.code = code;
    this.status = status;
  }
}

export async function transcribeWithSarvam({
  audioBlob,
  consultationId,
  patientId,
  hospitalId,
  languageCode,
  mode,
  signal,
  fetchImpl = globalThis.fetch
}) {
  if (!audioBlob || audioBlob.size === 0) {
    throw new SpeechClientError('empty_audio', 'No audio was captured');
  }

  let response;
  try {
    response = await fetchImpl('/api/speech/transcribe', {
      method: 'POST',
      credentials: 'include',
      signal,
      headers: {
        'Content-Type': audioBlob.type || 'audio/webm',
        'X-Speech-Audio-Consent': 'true',
        'X-Consultation-Id': consultationId,
        'X-Patient-Id': patientId,
        'X-Hospital-Id': hospitalId,
        'X-Speech-Language': languageCode,
        'X-Speech-Mode': mode
      },
      body: audioBlob
    });
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    throw new SpeechClientError('network_error', 'Could not reach the speech service');
  }

  let result;
  try {
    result = await response.json();
  } catch {
    throw new SpeechClientError('invalid_response', 'Speech service returned an invalid response', response.status);
  }
  if (!response.ok) {
    throw new SpeechClientError(
      result.code || 'provider_error',
      result.error || 'Speech transcription is unavailable',
      response.status
    );
  }
  if (typeof result.transcript !== 'string') {
    throw new SpeechClientError('invalid_response', 'Speech service returned an invalid transcript', response.status);
  }
  return result;
}
