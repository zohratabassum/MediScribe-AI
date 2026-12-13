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
import { fetchLocalKwsStatus, startLocalKwsListener } from '../services/speech/localKwsClient.js';

function removeVoiceControlPhrases(text) {
  return String(text || '')
    .replace(/\bmediscribe\b[\s,;:.-]{0,16}\b(?:pause|resume|stop)\b[.!?,;:]?/giu, ' ')
    .replace(/\s{2,}/gu, ' ')
    .trim();
}

const LANGUAGE_OPTIONS = [
  { value: 'unknown', label: 'Automatic language detection' },
  { value: 'en-IN', label: 'English (India)' },
  { value: 'hi-IN', label: 'Hindi (India)' },
  { value: 'kn-IN', label: 'Kannada (India)' }
];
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
  hospitalId,
  speechPreferences,
  onSpeechPreferencesChange,
  onOpenSpeechSettings,
  geminiConsent = false,
  localKwsAudioContext = null,
  voiceCommandsEnabled = false,
  wakeAutoStartCount = 0,
  onRecordingStateChange,
}) {
  const [recordingState, setRecordingState] = useState(RECORDING_STATES.IDLE);
  const [audioFeedback, setAudioFeedback] = useState(() => {
    try { return localStorage.getItem('mediscribe.voice.feedback') !== 'false'; } catch { return true; }
  });
  const [localKwsAvailable, setLocalKwsAvailable] = useState(false);
  const [voiceCommandNotice, setVoiceCommandNotice] = useState('');
  const lastWakeAutoStartRef = useRef(wakeAutoStartCount);
  const commandActionRefs = useRef({});
  const [selectedProvider, setSelectedProvider] = useState(
    speechPreferences?.provider && speechPreferences.provider !== 'auto'
      ? speechPreferences.provider : 'manual'
  );
  const [selectedLanguage, setSelectedLanguage] = useState(
    LANGUAGE_OPTIONS.some((option) => option.value === speechPreferences?.language)
      ? speechPreferences.language
      : LANGUAGE_OPTIONS.some((option) => option.value === speechLanguage) ? speechLanguage : 'unknown'
  );
  const [selectedMode, setSelectedMode] = useState(speechPreferences?.transcriptionMode || 'codemix');
  const [providerStatus, setProviderStatus] = useState(null);
  const [externalSpeechEnabled, setExternalSpeechEnabled] = useState(false);
  const [statusError, setStatusError] = useState('');
  const browserConsentGiven = speechPreferences?.providerConsents?.browser === true;
  const sarvamConsentGiven = speechPreferences?.providerConsents?.sarvam === true;
  const [errorMessage, setErrorMessage] = useState('');
  const [interimTranscript, setInterimTranscript] = useState('');
  const [unconfirmedTranscript, setUnconfirmedTranscript] = useState('');
  const [elapsedMs, setElapsedMs] = useState(0);
  const clips = useRef([]);
  const clipStart = useRef(0);
  const rotating = useRef(false);

  const sessionIdRef = useRef(0);
  const previousProviderRef = useRef(selectedProvider);
  const speechSessionRef = useRef(null);
  const mediaRecorderRef = useRef(null);
  const mediaStreamRef = useRef(null);
  const audioChunksRef = useRef([]);
  const abortControllerRef = useRef(null);
  const seenSegmentsRef = useRef(new Set());
  const stopReasonRef = useRef('unexpected');
  const interimTranscriptRef = useRef('');
  const unconfirmedSegmentIdRef = useRef(null);
  const finalTranscriptAvailableRef = useRef(false);
  const autoExtractedSessionRef = useRef(null);
  const onExtractRef = useRef(onExtract);
  const timerRef = useRef(null);
  const activeStartedAtRef = useRef(null);
  const elapsedBeforeStartRef = useRef(0);
  const noSpeechRef = useRef(false);

  onExtractRef.current = onExtract;


  useEffect(() => {
    try { localStorage.setItem('mediscribe.voice.feedback', String(audioFeedback)); } catch { }
  }, [audioFeedback]);

  function speakConfirmation(message) {
    if (!audioFeedback || !('speechSynthesis' in window)) return;
    // Never play assistant audio while either capture path still owns the microphone.
    if (mediaStreamRef.current || mediaRecorderRef.current?.state === 'recording' ||
        mediaRecorderRef.current?.state === 'paused' || speechSessionRef.current) return;
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(message);
    utterance.rate = 1.05;
    window.speechSynthesis.speak(utterance);
  }

  const browserSupported = Boolean(getBrowserSpeechConstructor());
  const sarvamStatusKnown = providerStatus !== null;
  const sarvamConfigured = providerStatus?.sarvam?.configured === true;
  const consentGiven = selectedProvider === 'browser'
    ? browserConsentGiven
    : selectedProvider === 'sarvam' && sarvamConsentGiven;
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
        if (!response.ok) throw new Error(result.error || 'Dictation options are unavailable');
        setProviderStatus(result.providers);
        const speechEnabled = result.providers?.browser?.enabled === true &&
          result.providers?.sarvam?.enabled === true;
        setExternalSpeechEnabled(speechEnabled);
        setStatusError('');
      })
      .catch((error) => {
        if (error.name === 'AbortError') return;
        setStatusError('Dictation options are unavailable. Manual transcript entry remains available.');
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    let active = true;
    fetchLocalKwsStatus()
      .then((status) => {
        if (active) setLocalKwsAvailable(status?.available === true);
      })
      .catch(() => {
        if (active) setLocalKwsAvailable(false);
      });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    const preferredProvider = speechPreferences?.provider || 'auto';
    if (preferredProvider === 'auto') {
      if (providerStatus) {
        const speechEnabled = providerStatus.browser?.enabled === true &&
          providerStatus.sarvam?.enabled === true;
        setSelectedProvider(speechEnabled && providerStatus.sarvam?.configured
          ? 'sarvam' : getDefaultSpeechProvider(browserSupported && speechEnabled));
      }
    } else {
      setSelectedProvider(preferredProvider);
    }

    if (LANGUAGE_OPTIONS.some((option) => option.value === speechPreferences?.language)) {
      setSelectedLanguage(speechPreferences.language);
    }
    if (SARVAM_MODES.some((mode) => mode.value === speechPreferences?.transcriptionMode)) {
      setSelectedMode(speechPreferences.transcriptionMode);
    }
  }, [
    speechPreferences?.provider,
    speechPreferences?.language,
    speechPreferences?.transcriptionMode,
    providerStatus,
    browserSupported
  ]);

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
        currentElapsed - clipStart.current >= MAX_SARVAM_SEGMENT_MS &&
        mediaRecorderRef.current?.state === 'recording'
      ) {
        if (clips.current.length >= 11) stopSarvamRecording('limit');
        else {
          clipStart.current = currentElapsed;
          const recorder = mediaRecorderRef.current;
          recorder.stop();
          try {
            recorder.start();
            rotating.current = true;
          } catch { stopReasonRef.current = 'unexpected'; }
        }
      }
    }, 250);
  }, [selectedProvider]);

  const releaseMediaStream = useCallback(() => {
    for (const track of mediaStreamRef.current?.getTracks() || []) track.stop();
    mediaStreamRef.current = null;
  }, []);

  function preserveUnconfirmedInterim(sessionId) {
    const text = interimTranscriptRef.current.trim();
    interimTranscriptRef.current = '';
    setInterimTranscript('');
    if (!text) return;
    if (!unconfirmedSegmentIdRef.current) {
      unconfirmedSegmentIdRef.current = `browser-interim:${sessionId}:${Date.now()}`;
    }
    setUnconfirmedTranscript((current) => current ? `${current}\n${text}` : text);
  }

  const cancelCurrentSession = useCallback(() => {
    sessionIdRef.current += 1;
    clips.current = [];
    preserveUnconfirmedInterim(sessionIdRef.current - 1);
    stopTimer();
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    try {
      speechSessionRef.current?.abort();
    } catch { }
    speechSessionRef.current = null;
    const recorder = mediaRecorderRef.current;
    mediaRecorderRef.current = null;
    if (recorder && recorder.state !== 'inactive') {
      stopReasonRef.current = 'context_change';
      recorder.ondataavailable = null;
      recorder.onstop = null;
      try {
        recorder.stop();
      } catch { }
    }
    audioChunksRef.current = [];
    releaseMediaStream();
    interimTranscriptRef.current = '';
    setInterimTranscript('');
    setRecordingState(RECORDING_STATES.IDLE);
  }, [releaseMediaStream, stopTimer]);

  useEffect(() => {
    const providerChanged = previousProviderRef.current !== selectedProvider;
    previousProviderRef.current = selectedProvider;
    if (busy && (providerChanged || (selectedProvider !== 'manual' && !consentGiven))) {
      cancelCurrentSession();
      setErrorMessage(providerChanged
        ? 'Dictation provider changed. The active recording was stopped.'
        : 'Provider consent was revoked. The active recording was stopped.');
    }
  }, [busy, cancelCurrentSession, consentGiven, selectedProvider]);

  useEffect(() => {
    setUnconfirmedTranscript('');
    unconfirmedSegmentIdRef.current = null;
    return cancelCurrentSession;
  }, [patientId, consultationId, hospitalId, cancelCurrentSession]);

  const handleProviderFailure = useCallback((sessionId, message) => {
    if (!isCurrentRecordingSession(sessionIdRef.current, sessionId)) return;
    preserveUnconfirmedInterim(sessionId);
    stopTimer();
    setErrorMessage(message);
    moveState('FAILED');
  }, [moveState, stopTimer]);

  const appendFinalTranscript = useCallback((text, segmentId, source) => {
    if (!text) return;
    finalTranscriptAvailableRef.current = true;
    onTranscriptChange(
      (current) => appendTranscriptSegment(current, text, segmentId, seenSegmentsRef.current),
      source
    );
    interimTranscriptRef.current = '';
    setInterimTranscript('');
  }, [onTranscriptChange]);

  const triggerAutoExtraction = useCallback((sessionId) => {
    if (
      !isCurrentRecordingSession(sessionIdRef.current, sessionId) ||
      !finalTranscriptAvailableRef.current ||
      autoExtractedSessionRef.current === sessionId
    ) return;
    autoExtractedSessionRef.current = sessionId;
    onExtractRef.current?.();
  }, []);

  const finishSarvamTranscription = useCallback(async (blob, sessionId, stopReason) => {
    if (!isCurrentRecordingSession(sessionIdRef.current, sessionId)) return;
    const pending = [...clips.current, blob];
    clips.current = [];
    if (!pending.some(part => part.size)) {
      setErrorMessage('No audio was captured. Previously entered transcript text is unchanged.');
      moveState('FAILED');
      return;
    }

    moveState('STOP');
    stopTimer();
    const controller = new AbortController();
    abortControllerRef.current = controller;
    try {
      const missing = [];
      for (const [index, audioBlob] of pending.entries()) {
        if (controller.signal.aborted || sessionIdRef.current !== sessionId) return;
        if (!audioBlob.size) { missing.push(index + 1); continue; }
        try {
          const result = await transcribeWithSarvam({
            audioBlob, consultationId, patientId, hospitalId,
            languageCode: selectedLanguage, mode: selectedMode, signal: controller.signal
          });
          if (!isCurrentRecordingSession(sessionIdRef.current, sessionId)) return;
          const cleanTranscript = removeVoiceControlPhrases(result.transcript);
          if (cleanTranscript) {
            appendFinalTranscript(cleanTranscript, `sarvam:${sessionId}:${index}`, 'sarvam');
            onSpeechLanguageChange?.(result.languageCode || selectedLanguage);
          } else missing.push(index + 1);
        } catch (error) {
          if (controller.signal.aborted || sessionIdRef.current !== sessionId) return;
          if (pending.length === 1) throw error;
          missing.push(index + 1);
        }
      }
      if (missing.length) {
        selectProvider('manual');
        setErrorMessage(`Incomplete transcript. Missing clips: ${missing.join(', ')}. Manual input selected. Add missing speech and analyze again, or choose a microphone in Speech & API Settings.`);
      }
      else if (stopReason === 'manual') triggerAutoExtraction(sessionId);
      else if (stopReason === 'limit') setErrorMessage('Five-minute limit reached. Check the transcript and analyze or continue recording.');
      moveState('COMPLETED');
    } catch (error) {
      if (error.name === 'AbortError' || !isCurrentRecordingSession(sessionIdRef.current, sessionId)) return;
      selectProvider('manual');
      setErrorMessage(`${error.message || 'External transcription failed'}. Manual input selected. Existing text is safe. Choose a microphone in Speech & API Settings to retry.`);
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
    stopTimer,
    triggerAutoExtraction
  ]);

  function startSarvamRecording() {
    if (!consentGiven) {
      setErrorMessage('Explicitly consent to send this recording segment to the external speech service before recording.');
      return;
    }
    if (!sarvamConfigured) {
      setErrorMessage('The external speech service is not configured. Continue with manual input or choose browser speech explicitly.');
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setErrorMessage('Microphone recording is unsupported in this browser. Manual transcript entry remains available.');
      moveState('FAILED');
      return;
    }

    const sessionId = ++sessionIdRef.current;
    stopReasonRef.current = 'unexpected';
    clips.current = [];
    clipStart.current = 0;
    rotating.current = false;
    finalTranscriptAvailableRef.current = false;
    audioChunksRef.current = [];
    elapsedBeforeStartRef.current = 0;
    setElapsedMs(0);
    setErrorMessage('');
    interimTranscriptRef.current = '';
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
          if (clipStart.current) return;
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
          } catch { }
          releaseMediaStream();
        };
        recorder.onstop = () => {
          if (sessionIdRef.current !== sessionId) return;
          if (rotating.current) {
            rotating.current = false;
            clips.current.push(new Blob(audioChunksRef.current, { type: recorder.mimeType || 'audio/webm' }));
            audioChunksRef.current = [];
            return;
          }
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
          void finishSarvamTranscription(audioBlob, sessionId, reason);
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
      setErrorMessage('This browser does not support browser speech recognition. Continue with manual input or choose the external service.');
      moveState('FAILED');
      return;
    }
    const sessionId = ++sessionIdRef.current;
    stopReasonRef.current = 'unexpected';
    noSpeechRef.current = false;
    if (!resume) {
      finalTranscriptAvailableRef.current = false;
      elapsedBeforeStartRef.current = 0;
      setElapsedMs(0);
      moveState('START');
    } else {
      moveState('RESUME');
    }
    setErrorMessage('');
    interimTranscriptRef.current = '';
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
          if (isCurrentRecordingSession(sessionIdRef.current, sessionId)) {
            interimTranscriptRef.current = text;
            setInterimTranscript(text);
          }
        },
        onFinal: (text, resultId) => {
          if (isCurrentRecordingSession(sessionIdRef.current, sessionId)) {
            const command = text.trim().toLocaleLowerCase().replace(/[.,!?]/gu, ' ').replace(/\s+/gu, ' ');
            if (/\bmediscribe\s+(?:pause|stop|resume)\b/iu.test(command)) {
              if (/\bmediscribe\s+pause\b/iu.test(command)) handlePause();
              else if (/\bmediscribe\s+resume\b/iu.test(command)) handleResume();
              else handleStop();
              return;
            }
            const cleanTranscript = removeVoiceControlPhrases(text);
            if (cleanTranscript) appendFinalTranscript(cleanTranscript, `browser:${resultId}`, 'browser_web_speech');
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
          } catch { }
          handleProviderFailure(sessionId, getSpeechErrorMessage(error));
        },
        onEnded: ({ reason }) => {
          if (!isCurrentRecordingSession(sessionIdRef.current, sessionId)) return;
          stopTimer();
          if (speechSessionRef.current) speechSessionRef.current = null;
          if (reason === 'abort') {
            interimTranscriptRef.current = '';
            setInterimTranscript('');
            return;
          }
          if (reason === 'pause' || reason === 'error') {
            preserveUnconfirmedInterim(sessionId);
            return;
          }
          if (reason === 'stop') {
            preserveUnconfirmedInterim(sessionId);
            moveState('COMPLETED');
            triggerAutoExtraction(sessionId);
            speakConfirmation('Recording stopped. Draft prepared. Please review.');
            return;
          }
          if (noSpeechRef.current) {
            preserveUnconfirmedInterim(sessionId);
            moveState('COMPLETED');
            return;
          }
          preserveUnconfirmedInterim(sessionId);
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
      } catch { }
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
    else {
      setErrorMessage('Select Sarvam or Browser dictation in Speech & API Settings to record with your microphone.');
    }
  }

  useEffect(() => {
    onRecordingStateChange?.(busy);
    return () => {
      onRecordingStateChange?.(false);
    };
  }, [busy, onRecordingStateChange]);

  useEffect(() => {
    if (wakeAutoStartCount > lastWakeAutoStartRef.current) {
      lastWakeAutoStartRef.current = wakeAutoStartCount;
      if (!busy) {
        handleStart();
      }
    }
  });

  // Live local voice commands ("Pause", "Resume", "Stop") during active Sarvam/Browser recording.
  const isActivelyRecording = recordingState === RECORDING_STATES.RECORDING;

  useEffect(() => {
    commandActionRefs.current = {
      recordingState,
      handlePause,
      handleResume,
      handleStop
    };
  });

  useEffect(() => {
    if (!localKwsAvailable || !voiceCommandsEnabled || !isActivelyRecording) {
      setVoiceCommandNotice('');
      return;
    }
    let cancelled = false;
    let stopHandle = null;
    setVoiceCommandNotice('Starting local voice commands…');
    startLocalKwsListener({
      mode: 'commands',
      audioContext: localKwsAudioContext,
      existingStream: mediaStreamRef.current || null,
      onCommand: ({ command }) => {
        if (cancelled) return;
        const current = commandActionRefs.current;
        if (command === 'pause' && current.recordingState === RECORDING_STATES.RECORDING) {
          setVoiceCommandNotice('Voice command "MediScribe pause" detected');
          current.handlePause?.();
        } else if (command === 'resume' && current.recordingState === RECORDING_STATES.PAUSED) {
          setVoiceCommandNotice('Resume manually to continue recording.');
          current.handleResume?.();
        } else if (command === 'stop' && (
          current.recordingState === RECORDING_STATES.RECORDING ||
          current.recordingState === RECORDING_STATES.PAUSED
        )) {
          setVoiceCommandNotice('Voice command "Stop" detected — processing audio...');
          current.handleStop?.();
        }
      },
      onStatus: (status) => {
        if (!cancelled && status === 'ready') {
          setVoiceCommandNotice('Local commands active: say "MediScribe pause" or "MediScribe stop". Resume manually.');
        }
      },
      onError: (error) => {
        if (!cancelled) setVoiceCommandNotice(`${error?.message || 'Local voice commands unavailable.'} Use manual controls.`);
      }
    }).then((handle) => {
      if (cancelled) handle?.stop?.();
      else stopHandle = handle?.stop;
    });
    return () => {
      cancelled = true;
      stopHandle?.();
    };
  }, [localKwsAvailable, localKwsAudioContext, voiceCommandsEnabled, isActivelyRecording]);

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
      triggerAutoExtraction(sessionIdRef.current);
    } else if (selectedProvider === 'browser') stopBrowserRecognition('stop');
  }

  function handleAppendUnconfirmedTranscript() {
    const text = unconfirmedTranscript.trim();
    if (!text) return;
    const segmentId = unconfirmedSegmentIdRef.current ||
      `browser-interim:${sessionIdRef.current}:${Date.now()}`;
    onTranscriptChange(
      (current) => appendTranscriptSegment(current, text, segmentId, seenSegmentsRef.current),
      'browser_web_speech'
    );
    onExtractRef.current?.();
    setUnconfirmedTranscript('');
    unconfirmedSegmentIdRef.current = null;
  }

  function handleCancelProcessing() {
    cancelCurrentSession();
    setErrorMessage('Speech processing cancelled. Existing transcript text is unchanged.');
    setRecordingState(RECORDING_STATES.ERROR);
  }

  function selectProvider(provider) {
    setSelectedProvider(provider);
    onSpeechPreferencesChange?.({ ...speechPreferences, provider });
  }

  function handleTranscriptEdit(event) {
    onTranscriptChange(event.target.value, 'manual');
  }

  const minute = String(Math.floor(elapsedMs / 60000)).padStart(2, '0');
  const second = String(Math.floor((elapsedMs % 60000) / 1000)).padStart(2, '0');
  const originLabels = {
    unknown: 'Existing transcript — origin not recorded',
    manual: 'Manual or pasted text (external dictation source is not verifiable)',
    browser_web_speech: 'Browser speech recognition',
    sarvam: 'External speech service',
    demo: 'Synthetic demo sample',
    mixed: 'Mixed sources or manually edited speech text'
  };
  const displayedLanguage = LANGUAGE_OPTIONS.find((option) => (
    option.value === (selectedLanguage === 'unknown' && selectedProvider !== 'sarvam' ? 'en-IN' : selectedLanguage)
  ))?.label || 'Language not selected';

  return (
    <section className="space-y-4 rounded-xl border border-slate-200 bg-white p-5 shadow-sm" aria-labelledby="voice-dictation-heading">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 id="voice-dictation-heading" className="flex items-center gap-2 text-base font-bold text-slate-900">
            <span aria-hidden="true">🎙️</span> Voice Consultation Dictation
          </h3>
          <p className="mt-0.5 text-xs text-slate-500">
            Start recording → Natural consultation → Stop → Editable draft.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className="rounded-full bg-slate-100 px-2.5 py-1 text-[11px] font-semibold text-slate-700" role="status" aria-live="polite">
            {STATE_LABELS[recordingState]}
          </span>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600" aria-live="polite">
        <span>
          Method: <strong>{selectedProvider === 'sarvam' ? 'Sarvam' : selectedProvider === 'browser' ? 'Browser' : 'Manual'}</strong> · Language: <strong>{displayedLanguage}</strong> · Gemini context consent: <strong>{geminiConsent ? 'Granted for this consultation' : 'Not granted'}</strong>
        </span>
        {(selectedProvider === 'sarvam' || selectedProvider === 'browser') && !consentGiven && (
          <button
            type="button"
            onClick={onOpenSpeechSettings}
            className="font-semibold text-amber-800 underline hover:text-amber-950"
          >
            Grant {selectedProvider === 'sarvam' ? 'Sarvam' : 'microphone'} consent in Speech &amp; API Settings
          </button>
        )}
      </div>

      {!externalSpeechEnabled && (
        <p className="rounded-lg border border-slate-200 bg-slate-50 p-2.5 text-[11px] text-slate-700" role="status">
          External speech requests are disabled. Type or paste a transcript; audio is not sent by MediScribe.
        </p>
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
        <label className="ml-auto inline-flex items-center gap-1.5 text-[11px] text-slate-600">
          <input type="checkbox" checked={audioFeedback} onChange={(event) => setAudioFeedback(event.target.checked)} />
          Spoken confirmations
        </label>
      </div>
      {voiceCommandNotice && (
        <p className="text-[11px] font-medium text-indigo-700" role="status">
          {voiceCommandNotice}
        </p>
      )}
      {selectedProvider === 'sarvam' && recordingState === 'paused' && (
        <p className="text-[11px] text-amber-800" role="status">
          Recording is paused; microphone permission remains active until you stop or leave this consultation.
        </p>
      )}

      {statusError && <p className="text-xs text-amber-800" role="status">{statusError}</p>}
      {selectedProvider === 'sarvam' && !sarvamStatusKnown && !statusError && (
        <p className="text-xs text-slate-600" role="status">Checking external transcription availability...</p>
      )}
      {selectedProvider === 'sarvam' && sarvamStatusKnown && !sarvamConfigured && (
        <p className="text-xs text-amber-800" role="status">
          External transcription is unavailable because the service is not configured. No audio has been sent.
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
      {unconfirmedTranscript && (
        <div className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-3">
          <label htmlFor="unconfirmed-speech-fragment" className="block text-xs font-semibold text-amber-900">
            Unconfirmed speech fragment (not yet in the transcript)
          </label>
          <textarea
            id="unconfirmed-speech-fragment"
            rows={2}
            value={unconfirmedTranscript}
            onChange={(event) => setUnconfirmedTranscript(event.target.value)}
            className="w-full rounded border border-amber-300 bg-white p-2 text-xs text-slate-800"
          />
          <div className="flex gap-2">
            <button
              type="button"
              onClick={handleAppendUnconfirmedTranscript}
              disabled={!unconfirmedTranscript.trim()}
              className="rounded border border-amber-500 bg-white px-2.5 py-1 text-[11px] font-semibold text-amber-900 disabled:opacity-50"
            >
              Append fragment to transcript
            </button>
            <button
              type="button"
              onClick={() => {
                setUnconfirmedTranscript('');
                unconfirmedSegmentIdRef.current = null;
              }}
              className="rounded px-2.5 py-1 text-[11px] font-semibold text-slate-700"
            >
              Dismiss fragment
            </button>
          </div>
        </div>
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
