import { useCallback, useEffect, useRef, useState } from 'react';
import {
  appendTranscriptSegment,
  canTransitionRecordingState,
  getDefaultSpeechProvider,
  isCurrentRecordingSession,
  RECORDING_STATES,
  transitionRecordingState
} from '../services/speech/recordingState.js';
import { createBrowserSpeechSession, getBrowserSpeechConstructor } from '../services/speech/browserSpeechProvider.js';
import { transcribeWithSarvam } from '../services/speech/sarvamSpeechProvider.js';

const LANGUAGE_OPTIONS = [
  { value: 'unknown', label: 'Automatic language detection' },
  { value: 'en-IN', label: 'English (India) · en-IN' },
  { value: 'hi-IN', label: 'Hindi (India) · hi-IN' },
  { value: 'kn-IN', label: 'Kannada (India) · kn-IN' }
];
const BROWSER_LANGUAGE_OPTIONS = LANGUAGE_OPTIONS.filter((option) => option.value !== 'unknown');
const SARVAM_MODES = [
  { value: 'transcribe', label: 'Original-language transcription' },
  { value: 'codemix', label: 'Code-mixed text' },
  { value: 'verbatim', label: 'Verbatim (word-for-word)' }
];
const MAX_SARVAM_SEGMENT_MS = 25000;

const sampleDictations = [
  {
    label: 'Synthetic English: Fever and throat pain',
    text: 'Patient presents with viral fever, throat pain, and mild cough. Prescribing Paracetamol 650 mg twice daily for 3 days after food, and Azithromycin 500 mg once daily for 5 days. Advised adequate hydration and rest.'
  },
  {
    label: 'Synthetic Hindi-English: Acidity and body pain',
    text: 'Bukhar aur gale mein dard hai. Prescribing Dolo 650 mg subah shaam khane ke baad 3 din ke liye, aur Pan 40 khane se pehle subah ek baar 5 din ke liye.'
  },
  {
    label: 'Synthetic Kannada-English: Fever and rest',
    text: 'Jwara mattu kemmu ide. Paracetamol 650 mg belagge mattu raatri ootada nantara 3 dina tagoli. Bisi neeru kudiyiri mattu vishranti thagolli.'
  }
];

const STATE_LABELS = {
  idle: 'Idle',
  requesting_permission: 'Requesting microphone permission',
  recording: 'Recording',
  paused: 'Paused',
  resuming: 'Resuming',
  processing: 'Processing audio',
  completed: 'Completed',
  error: 'Error'
};

function getRecordingError(error) {
  if (error?.name === 'NotAllowedError' || error?.name === 'SecurityError') {
    return 'Microphone permission was denied. Allow access in the browser or continue by typing/pasting.';
  }
  if (error?.name === 'NotFoundError' || error?.name === 'DevicesNotFoundError') {
    return 'No microphone was found. Connect a microphone or continue by typing/pasting.';
  }
  if (error?.name === 'NotSupportedError') {
    return 'This browser cannot record this audio format. Use browser dictation if available or type/paste.';
  }
  return 'Could not start microphone recording. Your existing transcript is unchanged; you can type/paste or try another provider.';
}

function getSpeechErrorMessage(error) {
  if (error?.code === 'not-allowed' || error?.code === 'service-not-allowed') {
    return 'Microphone permission was denied. Allow access in the browser or continue by typing/pasting.';
  }
  if (error?.code === 'audio-capture') {
    return 'No microphone is available. Connect a microphone or continue by typing/pasting.';
  }
  if (error?.code === 'network') {
    return 'Browser speech recognition lost its network connection. No provider switch was made; retry or type/paste.';
  }
  if (error?.code === 'no-speech') {
    return 'No speech was detected. Captured transcript text has been retained.';
  }
  return `Browser speech recognition stopped (${error?.code || 'unknown error'}). Captured transcript text has been retained.`;
}

export default function VoiceDictation({
  transcript,
  transcriptOrigin = 'unknown',
  speechLanguage = 'unknown',
  onTranscriptChange,
  onTranscriptOriginChange,
  onSpeechLanguageChange,
  onExtract,
  extracting,
  patientId,
  consultationId,
  hospitalId
}) {
  const [recordingState, setRecordingState] = useState(RECORDING_STATES.IDLE);
  const [selectedProvider, setSelectedProvider] = useState(
    () => getDefaultSpeechProvider(Boolean(getBrowserSpeechConstructor()))
  );
  const [selectedLanguage, setSelectedLanguage] = useState(
    LANGUAGE_OPTIONS.some((option) => option.value === speechLanguage) ? speechLanguage : 'unknown'
  );
  const [selectedMode, setSelectedMode] = useState('verbatim');
  const [providerStatus, setProviderStatus] = useState(null);
  const [statusError, setStatusError] = useState('');
  const [consentGiven, setConsentGiven] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [interimTranscript, setInterimTranscript] = useState('');
  const [elapsedMs, setElapsedMs] = useState(0);

  const sessionIdRef = useRef(0);
  const speechSessionRef = useRef(null);
  const mediaRecorderRef = useRef(null);
  const mediaStreamRef = useRef(null);
  const audioChunksRef = useRef([]);
  const abortControllerRef = useRef(null);
  const seenSegmentsRef = useRef(new Set());
  const stopReasonRef = useRef('unexpected');
  const timerRef = useRef(null);
  const activeStartedAtRef = useRef(null);
  const elapsedBeforeStartRef = useRef(0);
  const noSpeechRef = useRef(false);

  const browserSupported = Boolean(getBrowserSpeechConstructor());
  const sarvamStatusKnown = providerStatus !== null;
  const sarvamConfigured = providerStatus?.sarvam?.configured === true;
  const busy = [
    RECORDING_STATES.REQUESTING_PERMISSION,
    RECORDING_STATES.RECORDING,
    RECORDING_STATES.PAUSED,
    RECORDING_STATES.RESUMING,
    RECORDING_STATES.PROCESSING
  ].includes(recordingState);

  const moveState = useCallback((event) => {
    setRecordingState((current) => (
      canTransitionRecordingState(current, event)
        ? transitionRecordingState(current, event)
        : current
    ));
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/speech/status', {
      credentials: 'include',
      signal: controller.signal
    })
      .then(async (response) => {
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Speech provider status unavailable');
        setProviderStatus(result.providers);
        setStatusError('');
      })
      .catch((error) => {
        if (error.name === 'AbortError') return;
        setStatusError('Speech provider status is unavailable. Manual transcript entry remains available.');
      });
    return () => controller.abort();
  }, []);

  const stopTimer = useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (activeStartedAtRef.current !== null) {
      elapsedBeforeStartRef.current += Date.now() - activeStartedAtRef.current;
      activeStartedAtRef.current = null;
      setElapsedMs(elapsedBeforeStartRef.current);
    }
  }, []);

  const startTimer = useCallback((sessionId) => {
    if (!isCurrentRecordingSession(sessionIdRef.current, sessionId)) return;
    if (timerRef.current) clearInterval(timerRef.current);
    activeStartedAtRef.current = Date.now();
    timerRef.current = setInterval(() => {
      if (!isCurrentRecordingSession(sessionIdRef.current, sessionId) || activeStartedAtRef.current === null) return;
      const currentElapsed = elapsedBeforeStartRef.current + Date.now() - activeStartedAtRef.current;
      setElapsedMs(currentElapsed);
      if (
        selectedProvider === 'sarvam' &&
        currentElapsed >= MAX_SARVAM_SEGMENT_MS &&
        mediaRecorderRef.current?.state === 'recording'
      ) {
        stopSarvamRecording('limit');
      }
    }, 250);
  }, [selectedProvider]);

  const releaseMediaStream = useCallback(() => {
    for (const track of mediaStreamRef.current?.getTracks() || []) track.stop();
    mediaStreamRef.current = null;
  }, []);

  const cancelCurrentSession = useCallback(() => {
    sessionIdRef.current += 1;
    stopTimer();
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    try {
      speechSessionRef.current?.abort();
    } catch {}
    speechSessionRef.current = null;
    const recorder = mediaRecorderRef.current;
    mediaRecorderRef.current = null;
    if (recorder && recorder.state !== 'inactive') {
      stopReasonRef.current = 'context_change';
      recorder.ondataavailable = null;
      recorder.onstop = null;
      try {
        recorder.stop();
      } catch {}
    }
    audioChunksRef.current = [];
    releaseMediaStream();
    setInterimTranscript('');
    setRecordingState(RECORDING_STATES.IDLE);
  }, [releaseMediaStream, stopTimer]);

  useEffect(() => cancelCurrentSession, [
    patientId,
    consultationId,
    hospitalId,
    cancelCurrentSession
  ]);

  const handleProviderFailure = useCallback((sessionId, message) => {
    if (!isCurrentRecordingSession(sessionIdRef.current, sessionId)) return;
    stopTimer();
    setErrorMessage(message);
    setInterimTranscript('');
    moveState('FAILED');
  }, [moveState, stopTimer]);

  const appendFinalTranscript = useCallback((text, segmentId, source) => {
    if (!text) return;
    onTranscriptChange(
      (current) => appendTranscriptSegment(current, text, segmentId, seenSegmentsRef.current),
      source
    );
    setInterimTranscript('');
  }, [onTranscriptChange]);

  const finishSarvamTranscription = useCallback(async (blob, sessionId) => {
    if (!isCurrentRecordingSession(sessionIdRef.current, sessionId)) return;
    if (!blob.size) {
      setErrorMessage('No audio was captured. Previously entered transcript text is unchanged.');
      moveState('FAILED');
      return;
    }

    moveState('STOP');
    stopTimer();
    const controller = new AbortController();
    abortControllerRef.current = controller;
    try {
      const result = await transcribeWithSarvam({
        audioBlob: blob,
        consultationId,
        patientId,
        hospitalId,
        languageCode: selectedLanguage,
        mode: selectedMode,
        signal: controller.signal
      });
      if (!isCurrentRecordingSession(sessionIdRef.current, sessionId)) return;
      if (result.transcript.trim()) {
        appendFinalTranscript(result.transcript, `sarvam:${sessionId}`, 'sarvam');
        const detectedLanguage = result.languageCode || selectedLanguage;
        onSpeechLanguageChange?.(detectedLanguage);
      } else {
        setErrorMessage('Sarvam returned no speech for this segment. Existing transcript text is unchanged.');
      }
      moveState('COMPLETED');
    } catch (error) {
      if (error.name === 'AbortError' || !isCurrentRecordingSession(sessionIdRef.current, sessionId)) return;
      setErrorMessage(`${error.message || 'Sarvam transcription failed'}. No provider switch was made; retry or use manual/browser input.`);
      moveState('FAILED');
    } finally {
      if (abortControllerRef.current === controller) abortControllerRef.current = null;
    }
  }, [
    appendFinalTranscript,
    consultationId,
    hospitalId,
    moveState,
    onSpeechLanguageChange,
    patientId,
    selectedLanguage,
    selectedMode,
    stopTimer
  ]);

  function startSarvamRecording() {
    if (!consentGiven) {
      setErrorMessage('Confirm audio transmission consent before recording with Sarvam.');
      return;
    }
    if (!sarvamConfigured) {
      setErrorMessage('Sarvam is not configured. Continue with manual input or choose browser speech explicitly.');
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setErrorMessage('Microphone recording is unsupported in this browser. Manual transcript entry remains available.');
      moveState('FAILED');
      return;
    }

    const sessionId = ++sessionIdRef.current;
    stopReasonRef.current = 'unexpected';
    audioChunksRef.current = [];
    elapsedBeforeStartRef.current = 0;
    setElapsedMs(0);
    setErrorMessage('');
    setInterimTranscript('');
    moveState('START');

    (async () => {
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (!isCurrentRecordingSession(sessionIdRef.current, sessionId)) {
          for (const track of stream.getTracks()) track.stop();
          return;
        }
        mediaStreamRef.current = stream;
        const supportedTypes = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];
        const mimeType = supportedTypes.find((type) => MediaRecorder.isTypeSupported(type));
        const recorder = mimeType
          ? new MediaRecorder(stream, { mimeType })
          : new MediaRecorder(stream);
        mediaRecorderRef.current = recorder;
        recorder.onstart = () => {
          if (!isCurrentRecordingSession(sessionIdRef.current, sessionId)) return;
          moveState('PERMISSION_GRANTED');
          startTimer(sessionId);
        };
        recorder.onresume = () => {
          if (!isCurrentRecordingSession(sessionIdRef.current, sessionId)) return;
          moveState('RESUMED');
          startTimer(sessionId);
        };
        recorder.onpause = stopTimer;
        recorder.ondataavailable = (event) => {
          if (isCurrentRecordingSession(sessionIdRef.current, sessionId) && event.data?.size) {
            audioChunksRef.current.push(event.data);
          }
        };
        recorder.onerror = (event) => {
          handleProviderFailure(sessionId, getRecordingError(event.error));
          stopReasonRef.current = 'error';
          try {
            recorder.stop();
          } catch {}
          releaseMediaStream();
        };
        recorder.onstop = () => {
          if (mediaRecorderRef.current === recorder) mediaRecorderRef.current = null;
          releaseMediaStream();
          if (!isCurrentRecordingSession(sessionIdRef.current, sessionId)) return;
          stopTimer();
          const reason = stopReasonRef.current;
          const audioChunks = audioChunksRef.current;
          audioChunksRef.current = [];
          if (reason === 'context_change' || reason === 'error') return;
          if (reason === 'unexpected') {
            setErrorMessage('Recording ended unexpectedly. Attempting to process the captured segment; previous transcript text is retained.');
            moveState('STOP');
          }
          const audioBlob = new Blob(audioChunks, { type: recorder.mimeType || 'audio/webm' });
          void finishSarvamTranscription(audioBlob, sessionId);
        };
        recorder.start();
      } catch (error) {
        for (const track of stream?.getTracks() || []) track.stop();
        if (isCurrentRecordingSession(sessionIdRef.current, sessionId)) {
          handleProviderFailure(sessionId, getRecordingError(error));
          releaseMediaStream();
        }
      }
    })();
  }

  function stopSarvamRecording(reason = 'manual') {
    const recorder = mediaRecorderRef.current;
    if (!recorder || recorder.state === 'inactive') return;
    stopReasonRef.current = reason;
    stopTimer();
    if (reason === 'limit') moveState('LIMIT_REACHED');
    else moveState('STOP');
    try {
      recorder.stop();
    } catch (error) {
      handleProviderFailure(sessionIdRef.current, getRecordingError(error));
      releaseMediaStream();
    }
  }

  function startBrowserRecognition({ resume = false } = {}) {
    if (!consentGiven) {
      setErrorMessage('Confirm browser speech recognition consent before activating the microphone.');
      return;
    }
    if (!browserSupported) {
      setErrorMessage('This browser does not support Web Speech API. Continue with manual input or configure Sarvam.');
      moveState('FAILED');
      return;
    }
    const sessionId = ++sessionIdRef.current;
    stopReasonRef.current = 'unexpected';
    noSpeechRef.current = false;
    if (!resume) {
      elapsedBeforeStartRef.current = 0;
      setElapsedMs(0);
      moveState('START');
    } else {
      moveState('RESUME');
    }
    setErrorMessage('');
    setInterimTranscript('');

    try {
      const session = createBrowserSpeechSession({
        language: selectedLanguage === 'unknown' ? 'en-IN' : selectedLanguage,
        onStarted: () => {
          if (!isCurrentRecordingSession(sessionIdRef.current, sessionId)) return;
          moveState(resume ? 'RESUMED' : 'STARTED');
          onSpeechLanguageChange?.(selectedLanguage === 'unknown' ? 'en-IN' : selectedLanguage);
          startTimer(sessionId);
        },
        onInterim: (text) => {
          if (isCurrentRecordingSession(sessionIdRef.current, sessionId)) setInterimTranscript(text);
        },
        onFinal: (text, resultId) => {
          if (isCurrentRecordingSession(sessionIdRef.current, sessionId)) {
            appendFinalTranscript(text, `browser:${resultId}`, 'browser_web_speech');
          }
        },
        onError: (error) => {
          if (!isCurrentRecordingSession(sessionIdRef.current, sessionId)) return;
          if (error.code === 'no-speech') {
            noSpeechRef.current = true;
            setErrorMessage(getSpeechErrorMessage(error));
            return;
          }
          stopReasonRef.current = 'error';
          try {
            speechSessionRef.current?.stop('error');
          } catch {}
          handleProviderFailure(sessionId, getSpeechErrorMessage(error));
        },
        onEnded: ({ reason }) => {
          if (!isCurrentRecordingSession(sessionIdRef.current, sessionId)) return;
          stopTimer();
          setInterimTranscript('');
          if (speechSessionRef.current) speechSessionRef.current = null;
          if (reason === 'pause' || reason === 'abort') return;
          if (reason === 'error') return;
          if (reason === 'stop') {
            moveState('COMPLETED');
            return;
          }
          if (noSpeechRef.current) {
            moveState('COMPLETED');
            return;
          }
          handleProviderFailure(
            sessionId,
            'Browser speech recognition ended unexpectedly. Captured transcript text is retained; resume or use manual input.'
          );
        }
      });
      speechSessionRef.current = session;
      session.start();
    } catch (error) {
      try {
        speechSessionRef.current?.abort();
      } catch {}
      speechSessionRef.current = null;
      handleProviderFailure(sessionId, getRecordingError(error));
    }
  }

  function stopBrowserRecognition(reason = 'stop') {
    const session = speechSessionRef.current;
    if (!session) return;
    stopReasonRef.current = reason;
    stopTimer();
    if (reason === 'pause') moveState('PAUSE');
    else if (reason === 'stop') moveState('STOP');
    try {
      session.stop(reason);
    } catch (error) {
      handleProviderFailure(sessionIdRef.current, getRecordingError(error));
    }
  }

  function handleStart() {
    if (selectedProvider === 'sarvam') startSarvamRecording();
    else if (selectedProvider === 'browser') startBrowserRecognition();
  }

  function handlePause() {
    if (selectedProvider === 'sarvam') {
      if (mediaRecorderRef.current?.state === 'recording') {
        stopTimer();
        moveState('PAUSE');
        mediaRecorderRef.current.pause();
      }
    } else if (selectedProvider === 'browser') {
      stopBrowserRecognition('pause');
    }
  }

  function handleResume() {
    if (selectedProvider === 'sarvam' && mediaRecorderRef.current?.state === 'paused') {
      moveState('RESUME');
      try {
        mediaRecorderRef.current.resume();
      } catch (error) {
        handleProviderFailure(sessionIdRef.current, getRecordingError(error));
      }
    } else if (selectedProvider === 'browser') {
      startBrowserRecognition({ resume: true });
    }
  }

  function handleStop() {
    if (selectedProvider === 'sarvam') stopSarvamRecording('manual');
    else if (selectedProvider === 'browser' && recordingState === 'paused') {
      stopTimer();
      moveState('STOP');
      moveState('COMPLETED');
    } else if (selectedProvider === 'browser') stopBrowserRecognition('stop');
  }

  function handleCancelProcessing() {
    cancelCurrentSession();
    setErrorMessage('Speech processing cancelled. Existing transcript text is unchanged.');
    setRecordingState(RECORDING_STATES.ERROR);
  }

  function handleProviderChange(event) {
    cancelCurrentSession();
    setSelectedProvider(event.target.value);
    setConsentGiven(false);
    setErrorMessage('');
    setElapsedMs(0);
    elapsedBeforeStartRef.current = 0;
    setRecordingState(RECORDING_STATES.IDLE);
  }

  function handleTranscriptEdit(event) {
    onTranscriptChange(event.target.value, 'manual');
  }

  const minute = String(Math.floor(elapsedMs / 60000)).padStart(2, '0');
  const second = String(Math.floor((elapsedMs % 60000) / 1000)).padStart(2, '0');
  const originLabels = {
    unknown: 'Existing transcript — origin not recorded',
    manual: 'Manual or pasted text (external dictation source is not verifiable)',
    browser_web_speech: 'Browser Web Speech API',
    sarvam: 'Sarvam Saaras v4',
    demo: 'Synthetic demo sample',
    mixed: 'Mixed sources or manually edited speech text'
  };
  const languageOptions = selectedProvider === 'sarvam'
    ? LANGUAGE_OPTIONS
    : BROWSER_LANGUAGE_OPTIONS;
  const providerLabels = {
    browser: 'Browser Web Speech API',
    sarvam: 'Sarvam Saaras v4',
    manual: 'Manual / pasted input'
  };
  const displayedLanguage = languageOptions.find((option) => (
    option.value === (
      selectedLanguage === 'unknown' && selectedProvider !== 'sarvam'
        ? 'en-IN'
        : selectedLanguage
    )
  ))?.label || 'Language not selected';

  return (
    <section className="space-y-4 rounded-xl border border-slate-200 bg-white p-5 shadow-sm" aria-labelledby="voice-dictation-heading">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h3 id="voice-dictation-heading" className="flex items-center gap-2 text-base font-bold text-slate-900">
            <span aria-hidden="true">🎙️</span> Voice Consultation Dictation
          </h3>
          <p className="mt-1 text-xs text-slate-500">
            Speech recognition only creates editable transcript text. It does not create or approve prescriptions.
          </p>
        </div>
        <span className="rounded-full bg-slate-100 px-2.5 py-1 text-[11px] font-semibold text-slate-700" role="status" aria-live="polite">
          {STATE_LABELS[recordingState]}
        </span>
      </div>
      <p className="text-[11px] text-slate-600" aria-live="polite">
        Provider: {providerLabels[selectedProvider]} · Language: {displayedLanguage}
      </p>

      <div className="grid gap-3 sm:grid-cols-3">
        <label className="text-xs font-semibold text-slate-700">
          Speech provider
          <select
            value={selectedProvider}
            onChange={handleProviderChange}
            disabled={busy}
            className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-xs"
          >
            <option value="browser" disabled={!browserSupported}>
              Browser Web Speech API{browserSupported ? '' : ' (unsupported)'}
            </option>
            <option value="sarvam">
              Sarvam Saaras v4{!sarvamStatusKnown ? ' (checking)' : sarvamConfigured ? '' : ' (not configured)'}
            </option>
            <option value="manual">Manual / pasted transcript</option>
          </select>
        </label>

        <label className="text-xs font-semibold text-slate-700">
          Spoken language
          <select
            value={selectedLanguage === 'unknown' && selectedProvider !== 'sarvam' ? 'en-IN' : selectedLanguage}
            onChange={(event) => {
              setSelectedLanguage(event.target.value);
              onSpeechLanguageChange?.(event.target.value);
            }}
            disabled={busy || selectedProvider === 'manual'}
            className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-xs"
          >
            {languageOptions.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
        </label>

        {selectedProvider === 'sarvam' ? (
          <label className="text-xs font-semibold text-slate-700">
            Transcription mode
            <select
              value={selectedMode}
              onChange={(event) => setSelectedMode(event.target.value)}
              disabled={busy}
              className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-xs"
            >
              {SARVAM_MODES.map((mode) => (
                <option key={mode.value} value={mode.value}>{mode.label}</option>
              ))}
            </select>
          </label>
        ) : (
          <div className="rounded-lg bg-slate-50 p-2 text-[11px] text-slate-600">
            {selectedProvider === 'browser'
              ? 'Browser transcription behavior and network processing depend on the browser vendor.'
              : 'No microphone is used. Typing, pasting, and external desktop dictation remain available.'}
          </div>
        )}
      </div>

      {selectedProvider === 'sarvam' && (
        <p className="rounded-lg border border-amber-200 bg-amber-50 p-2.5 text-[11px] text-amber-900">
          Saaras v4 REST supports clips up to 30 seconds. MediScribe records at most 25 seconds per segment.
          Verbatim is selected by default to reduce normalization. Code-mix mode is available, but mixed-language clinical accuracy and arbitrary mid-sentence language switching have not been validated with live audio.
        </p>
      )}

      {(selectedProvider === 'sarvam' || selectedProvider === 'browser') && (
        <label className="flex items-start gap-2 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700">
          <input
            type="checkbox"
            checked={consentGiven}
            onChange={(event) => setConsentGiven(event.target.checked)}
            disabled={busy}
            className="mt-0.5"
          />
          <span>
            {selectedProvider === 'sarvam'
              ? 'I explicitly permit this recording segment to be sent to Sarvam AI for transcription.'
              : 'I explicitly permit browser speech recognition to use the microphone; the browser vendor may process audio externally.'}
          </span>
        </label>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {(recordingState === 'idle' || recordingState === 'completed' || recordingState === 'error') && (
          <button
            type="button"
            onClick={handleStart}
            disabled={selectedProvider === 'manual' || (selectedProvider === 'sarvam' && (!sarvamStatusKnown || !sarvamConfigured)) || (selectedProvider === 'browser' && !browserSupported)}
            className="rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Start microphone
          </button>
        )}
        {recordingState === 'recording' && (
          <>
            <button type="button" onClick={handlePause} className="rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700">
              Pause
            </button>
            <button type="button" onClick={handleStop} className="rounded-lg bg-red-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-red-700">
              Stop and process
            </button>
          </>
        )}
        {recordingState === 'paused' && (
          <>
            <button type="button" onClick={handleResume} className="rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-semibold text-white">
              Resume
            </button>
            <button type="button" onClick={handleStop} className="rounded-lg bg-red-600 px-3.5 py-2 text-xs font-semibold text-white">
              Stop and process
            </button>
          </>
        )}
        {recordingState === 'requesting_permission' && (
          <button type="button" onClick={cancelCurrentSession} className="rounded-lg border border-slate-300 px-3.5 py-2 text-xs font-semibold text-slate-700">
            Cancel
          </button>
        )}
        {recordingState === 'processing' && (
          <button type="button" onClick={handleCancelProcessing} className="rounded-lg border border-slate-300 px-3.5 py-2 text-xs font-semibold text-slate-700">
            Cancel processing
          </button>
        )}
        <span className="font-mono text-xs text-slate-600" aria-label="Recording elapsed time">
          {minute}:{second}
        </span>
        {recordingState === 'recording' && (
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-red-700">
            <span className="h-2 w-2 animate-pulse rounded-full bg-red-600" aria-hidden="true" />
            Microphone active
          </span>
        )}
      </div>
      {selectedProvider === 'sarvam' && recordingState === 'paused' && (
        <p className="text-[11px] text-amber-800" role="status">
          Recording is paused; microphone permission remains active until you stop or leave this consultation.
        </p>
      )}

      {statusError && <p className="text-xs text-amber-800" role="status">{statusError}</p>}
      {selectedProvider === 'sarvam' && !sarvamStatusKnown && !statusError && (
        <p className="text-xs text-slate-600" role="status">Checking server-side Sarvam configuration...</p>
      )}
      {selectedProvider === 'sarvam' && sarvamStatusKnown && !sarvamConfigured && (
        <p className="text-xs text-amber-800" role="status">
          Sarvam is unavailable until the server is configured with SARVAM_API_KEY. No audio has been sent.
        </p>
      )}
      {errorMessage && (
        <p className="rounded-lg border border-amber-200 bg-amber-50 p-2.5 text-xs text-amber-900" role="alert">
          {errorMessage}
        </p>
      )}
      {interimTranscript && recordingState === 'recording' && (
        <p className="rounded-lg bg-blue-50 p-2 text-xs text-blue-800" aria-live="polite">
          Live interim text: {interimTranscript}
        </p>
      )}

      <div>
        <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
          <label htmlFor="consultation-transcript" className="text-xs font-semibold text-slate-700">
            Consultation transcript (editable)
          </label>
          <span className="text-[11px] text-slate-500">
            Source: {originLabels[transcriptOrigin] || originLabels.unknown}
          </span>
        </div>
        <textarea
          id="consultation-transcript"
          rows={5}
          value={transcript}
          onChange={handleTranscriptEdit}
          placeholder="Type, paste, use browser dictation, or dictate with an external desktop app (for example, Wispr Flow)..."
          className="w-full rounded-lg border border-slate-300 p-3 text-sm text-slate-800 outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500 font-sans"
        />
        <p className="mt-1 text-[10px] text-slate-500">
          External desktop dictation can insert text into this focused field. MediScribe cannot verify the external app or attribute that text to Wispr.
          {selectedProvider === 'sarvam' && ' Captured audio remains in memory only and is sent after consent; this app does not save raw audio.'}
        </p>
      </div>

      <div className="flex flex-col gap-2 pt-1 sm:flex-row sm:items-center sm:justify-between">
        <label className="flex items-center gap-2 text-xs font-medium text-slate-600">
          Synthetic demo sample
          <select
            onChange={(event) => {
              const sample = sampleDictations.find((entry) => entry.text === event.target.value);
              if (!sample) return;
              onTranscriptChange(sample.text, 'demo');
              event.target.value = '';
            }}
            defaultValue=""
            className="rounded-lg border border-dashed border-blue-300 bg-blue-50/50 px-2.5 py-1 text-xs text-blue-800"
          >
            <option value="" disabled>Select a synthetic sample...</option>
            {sampleDictations.map((sample) => (
              <option key={sample.label} value={sample.text}>{sample.label}</option>
            ))}
          </select>
        </label>
        <button
          type="button"
          onClick={onExtract}
          disabled={extracting || busy || !transcript.trim()}
          className="rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-indigo-700 disabled:opacity-50"
        >
          {extracting ? 'Analyzing transcript...' : 'Extract prescription suggestions'}
        </button>
      </div>
    </section>
  );
}
