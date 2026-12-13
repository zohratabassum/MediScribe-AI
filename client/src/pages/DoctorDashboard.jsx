import { useState, useEffect, useRef, useCallback } from 'react';
import VoiceDictation from '../components/VoiceDictation.jsx';
import MedicineAutocomplete from '../components/MedicineAutocomplete.jsx';
import PrescriptionPrintModal from '../components/PrescriptionPrintModal.jsx';
import { getBrowserSpeechConstructor } from '../services/speech/browserSpeechProvider.js';
import { fetchLocalKwsStatus, startLocalKwsListener } from '../services/speech/localKwsClient.js';

const DEFAULT_SPEECH_PREFERENCES = {
  provider: 'auto',
  language: 'unknown',
  transcriptionMode: 'codemix',
  providerConsents: { browser: false, sarvam: false }
};

function readSpeechPreferences(value) {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value || '{}') : value;
    if (!parsed || typeof parsed !== 'object') return DEFAULT_SPEECH_PREFERENCES;
    return {
      provider: ['auto', 'manual', 'browser', 'sarvam'].includes(parsed.provider)
        ? parsed.provider : DEFAULT_SPEECH_PREFERENCES.provider,
      language: ['unknown', 'en-IN', 'hi-IN', 'kn-IN'].includes(parsed.language)
        ? parsed.language : DEFAULT_SPEECH_PREFERENCES.language,
      transcriptionMode: ['transcribe', 'codemix', 'verbatim'].includes(parsed.transcriptionMode)
        ? parsed.transcriptionMode : DEFAULT_SPEECH_PREFERENCES.transcriptionMode,
      providerConsents: {
        browser: parsed.providerConsents?.browser === true,
        sarvam: parsed.providerConsents?.sarvam === true
      }
    };
  } catch {
    return DEFAULT_SPEECH_PREFERENCES;
  }
}

function readableList(value) {
  if (!value) return '';
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed.filter(Boolean).join(', ');
  } catch {}
  return value;
}

function readExtractionReview(value) {
  const fallback = {
    status: 'not_applicable',
    unresolvedIssues: [],
    resolvedIssues: [],
    identityMismatchAcknowledged: false
  };
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value || '{}') : value;
    if (!parsed || !['not_applicable', 'needs_review', 'reviewed'].includes(parsed.status)) return fallback;
    return {
      status: parsed.status,
      unresolvedIssues: Array.isArray(parsed.unresolvedIssues) ? parsed.unresolvedIssues : [],
      resolvedIssues: Array.isArray(parsed.resolvedIssues) ? parsed.resolvedIssues : [],
      identityMismatchAcknowledged: parsed.identityMismatchAcknowledged === true
    };
  } catch {
    return fallback;
  }
}

function readItemEvidence(item) {
  const value = item?.extraction_evidence ?? item?.extraction_evidence_json;
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function extractionFieldNotice(proposal) {
  if (proposal?.status === 'corrected') return 'Spoken correction: ' + (proposal.correctionEvidence?.text || proposal.value);
  if (!proposal || ['explicit', 'corrected'].includes(proposal.status)) return '';
  if (proposal.status === 'missing') return 'Not stated; left empty.';
  if (proposal.status === 'negated') return 'Negated; left empty.';
  return `Needs review: ${proposal.status}.`;
}

export default function DoctorDashboard({ user, profile, onLogout, appearance: appAppearance, onAppearanceChange }) {
  const isVerified = profile?.verification_status === 'verified';
  const affiliations = profile?.affiliations || [];

  // Active hospital context
  const [selectedHospitalId, setSelectedHospitalId] = useState(
    affiliations[0]?.hospital_id || ''
  );

  // Patient search & appointments state
  const [patientSearchQuery, setPatientSearchQuery] = useState('');
  const [patients, setPatients] = useState([]);
  const [loadingPatients, setLoadingPatients] = useState(false);
  const [appointments, setAppointments] = useState([]);
  const [loadingAppointments, setLoadingAppointments] = useState(false);
  const [selectedPatient, setSelectedPatient] = useState(null);

  // Active consultation state
  const [activeConsultation, setActiveConsultation] = useState(null);
  const [chiefComplaint, setChiefComplaint] = useState('');
  const [diagnosis, setDiagnosis] = useState('');
  const [clinicalNotes, setClinicalNotes] = useState('');
  const [reportedAllergies, setReportedAllergies] = useState([]);
  const [clinicalExtraction, setClinicalExtraction] = useState(null);
  const [extractionReview, setExtractionReview] = useState({
    status: 'not_applicable',
    unresolvedIssues: [],
    resolvedIssues: [],
    identityMismatchAcknowledged: false
  });
  const [reviewedAllergies, setReviewedAllergies] = useState([]);
  const [transcript, setTranscript] = useState('');
  const [transcriptOrigin, setTranscriptOrigin] = useState('unknown');
  const [speechLanguage, setSpeechLanguage] = useState('unknown');
  const [extracting, setExtracting] = useState(false);
  const [allergyWarnings, setAllergyWarnings] = useState([]);
  const [safetyNotice, setSafetyNotice] = useState('');
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);

  // Guard against stale async responses across hospital/patient switches
  const workspaceSessionRef = useRef(0);
  const medicineRowKeyRef = useRef(0);
  const transcriptRef = useRef('');
  const transcriptOriginRef = useRef('unknown');
  const extractionRequestRef = useRef(0);
  const extractionInFlightRef = useRef(new Map());
  const contextRequestControllerRef = useRef(null);
  const autoPopulatedFieldsRef = useRef({});
  const editedFields = useRef(new Set());
  const [contextConsent, setContextConsent] = useState(null);
  const [speechPreferences, setSpeechPreferences] = useState(() =>
    readSpeechPreferences(profile?.speech_preferences_json)
  );
  const [speechSettingsOpen, setSpeechSettingsOpen] = useState(false);
  const [speechSettingsStatus, setSpeechSettingsStatus] = useState('idle');
  const [speechSettingsError, setSpeechSettingsError] = useState('');
  const [localAppearance, setLocalAppearance] = useState(() => {
    try { return localStorage.getItem('mediscribe.appearance') || 'system'; } catch { return 'system'; }
  });
  const appearance = appAppearance ?? localAppearance;
  const setAppearance = onAppearanceChange ?? setLocalAppearance;
  const [speechProviderStatus, setSpeechProviderStatus] = useState(null);
  const [wakeWordPref, setWakeWordPref] = useState(() => {
    try {
      const saved = localStorage.getItem('mediscribe.wakeWord.enabled');
      return saved === 'true' || saved === 'false' ? saved : null;
    } catch { return null; }
  });
  const [localKwsAvailable, setLocalKwsAvailable] = useState(false);
  const [micPermission, setMicPermission] = useState('unknown');
  const [wakeStandbyState, setWakeStandbyState] = useState('idle');
  const [wakeWordPrompt, setWakeWordPrompt] = useState('');
  const [isDictationCapturing, setIsDictationCapturing] = useState(false);
  const [wakeAutoStartCount, setWakeAutoStartCount] = useState(0);
  const activeConsultationRef = useRef(null);
  const portalKwsStopRef = useRef(null);
  const wakeAudioContextRef = useRef(null);
  const speechPreferenceRequestRef = useRef(0);
  const speechPreferenceQueueRef = useRef(Promise.resolve());
  const browserSpeechSupported = Boolean(getBrowserSpeechConstructor());

  useEffect(() => () => {
    portalKwsStopRef.current?.();
    portalKwsStopRef.current = null;
    try { void wakeAudioContextRef.current?.close(); } catch { }
    wakeAudioContextRef.current = null;
  }, []);

  useEffect(() => {
    if (onAppearanceChange) return;
    try { localStorage.setItem('mediscribe.appearance', appearance); } catch { }
    const root = document.documentElement;
    const apply = () => root.classList.toggle('dark', appearance === 'dark' ||
      (appearance === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches));
    apply();
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    media.addEventListener?.('change', apply);
    return () => media.removeEventListener?.('change', apply);
  }, [appearance, onAppearanceChange]);

  useEffect(() => {
    activeConsultationRef.current = activeConsultation;
    if (activeConsultation) setWakeWordPrompt('');
  }, [activeConsultation]);

  // Check local Sherpa-ONNX KWS availability and browser microphone permission on entering Doctor Portal.
  useEffect(() => {
    if (!isVerified) {
      portalKwsStopRef.current?.();
      portalKwsStopRef.current = null;
      try { void wakeAudioContextRef.current?.close(); } catch { }
      wakeAudioContextRef.current = null;
      setLocalKwsAvailable(false);
      return;
    }
    let active = true;
    fetchLocalKwsStatus()
      .then((res) => { if (active) setLocalKwsAvailable(res?.available === true); })
      .catch(() => { if (active) setLocalKwsAvailable(false); });

    let permStatus = null;
    if (navigator.permissions?.query) {
      navigator.permissions.query({ name: 'microphone' })
        .then((status) => {
          if (!active) return;
          permStatus = status;
          setMicPermission(status.state);
          status.onchange = () => {
            if (active) setMicPermission(status.state);
          };
        })
        .catch(() => { if (active) setMicPermission('unknown'); });
    }
    return () => {
      active = false;
      if (permStatus) permStatus.onchange = null;
    };
  }, [isVerified]);

  function setWakeWordPreference(nextValue) {
    try { localStorage.setItem('mediscribe.wakeWord.enabled', nextValue); } catch { }
    setWakeWordPref(nextValue);
    if (nextValue === 'false') {
      portalKwsStopRef.current?.();
      portalKwsStopRef.current = null;
      if (!isDictationCapturing) {
        try { void wakeAudioContextRef.current?.close(); } catch { }
        wakeAudioContextRef.current = null;
      }
      setWakeWordPrompt('');
      setWakeStandbyState('off');
    }
  }

  useEffect(() => {
    if (isVerified && micPermission === 'granted' && wakeWordPref === null) {
      setWakeWordPreference('true');
    }
  }, [isVerified, micPermission, wakeWordPref]);

  async function enableWakeWordWithPermission() {
    setWakeWordPrompt('');
    let audioContext = wakeAudioContextRef.current;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) throw new Error('Web Audio API is unavailable in this browser.');
      if (!audioContext || audioContext.state === 'closed') {
        audioContext = new AudioCtx();
        wakeAudioContextRef.current = audioContext;
      }
      // Prime the exact context used by Sherpa while this explicit user gesture is active.
      const audioReady = audioContext.state === 'suspended'
        ? audioContext.resume().then(() => null, (error) => error)
        : Promise.resolve(null);
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('Microphone access is unavailable in this browser.');
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      for (const track of stream.getTracks()) track.stop();
      const audioError = await audioReady;
      if (audioError) throw audioError;
      if (audioContext.state !== 'running') throw new Error('Browser audio processing could not start.');
      setMicPermission('granted');
      setWakeWordPreference('true');
    } catch (error) {
      try { await audioContext?.close(); } catch { }
      wakeAudioContextRef.current = null;
      const denied = error?.name === 'NotAllowedError' || /permission denied|denied/i.test(error?.message || '');
      setMicPermission(denied ? 'denied' : 'unknown');
      setWakeStandbyState(denied ? 'denied' : 'unavailable');
      setWakeWordPrompt(denied
        ? 'Microphone permission was denied. Allow microphone access in your browser to use "MediScribe" wake-word standby.'
        : `${error?.message || 'Wake-word audio could not start.'} Manual recording controls remain available.`);
    }
  }

  // Automatic portal-wide local wake-word standby: initializes on portal entry, pauses during active recording, resumes on stop.
  useEffect(() => {
    if (!isVerified || wakeWordPref !== 'true') {
      portalKwsStopRef.current?.();
      portalKwsStopRef.current = null;
      setWakeStandbyState(!isVerified ? 'idle' : 'off');
      return;
    }
    if (!localKwsAvailable) {
      setWakeStandbyState('unavailable');
      return;
    }
    if (micPermission === 'denied') {
      portalKwsStopRef.current?.();
      portalKwsStopRef.current = null;
      setWakeStandbyState('denied');
      return;
    }
    if (isDictationCapturing) {
      portalKwsStopRef.current?.();
      portalKwsStopRef.current = null;
      setWakeStandbyState('paused_for_recording');
      return;
    }

    let cancelled = false;
    let stopHandle = null;
    setWakeStandbyState('starting');
    startLocalKwsListener({
      audioContext: wakeAudioContextRef.current,
      retainAudioContext: true,
      onStatus: (status) => {
        if (!cancelled && status === 'ready') setWakeStandbyState('listening');
      },
      onCommand: async ({ command }) => {
        if (cancelled || command !== 'wake') return;
        // Release the standby capture before Sarvam requests its recording stream.
        const stopStandby = portalKwsStopRef.current;
        portalKwsStopRef.current = null;
        await stopStandby?.();
        if (cancelled) return;
        if (activeConsultationRef.current) {
          setWakeWordPrompt('');
          setWakeAutoStartCount((count) => count + 1);
        } else {
          setWakeWordPrompt('Wake word "MediScribe" detected — please select a patient or start a scheduled appointment to begin recording.');
        }
      },
      onError: (err) => {
        if (!cancelled) {
          const denied = /denied|notallowed/i.test(err?.message || '') || err?.name === 'NotAllowedError';
          if (denied) setMicPermission('denied');
          setWakeStandbyState(denied ? 'denied' : 'unavailable');
          setWakeWordPrompt(`${err?.message || 'Wake-word audio could not start.'} Manual recording controls remain available.`);
        }
      }
    }).then((handle) => {
      if (cancelled) {
        handle?.stop?.();
      } else {
        if (handle?.audioContext && (!wakeAudioContextRef.current || wakeAudioContextRef.current.state === 'closed')) {
          wakeAudioContextRef.current = handle.audioContext;
        }
        stopHandle = handle?.stop;
        portalKwsStopRef.current = stopHandle;
      }
    });

    return () => {
      cancelled = true;
      stopHandle?.();
      if (portalKwsStopRef.current === stopHandle) {
        portalKwsStopRef.current = null;
      }
    };
  }, [isVerified, wakeWordPref, localKwsAvailable, micPermission, isDictationCapturing]);

  function handleDoctorLogout() {
    portalKwsStopRef.current?.();
    portalKwsStopRef.current = null;
    try { void wakeAudioContextRef.current?.close(); } catch { }
    wakeAudioContextRef.current = null;
    onLogout();
  }

  function withMedicineRowKey(item) {
    medicineRowKeyRef.current += 1;
    return { ...item, _uiKey: `medicine-row-${medicineRowKeyRef.current}` };
  }

  // Prescription items & advice
  const [prescriptionDraft, setPrescriptionDraft] = useState(null);
  const [medicineItems, setMedicineItems] = useState([]);
  const [medicineCatalogStatus, setMedicineCatalogStatus] = useState(null);
  const [medicineCatalogStatusError, setMedicineCatalogStatusError] = useState('');
  const [generalAdvice, setGeneralAdvice] = useState('');
  const [followUpDate, setFollowUpDate] = useState('');
  const [savingDraft, setSavingDraft] = useState(false);
  const [autoSaveStatus, setAutoSaveStatus] = useState('idle');
  const [lastSavedAt, setLastSavedAt] = useState('');
  const [autoSaveError, setAutoSaveError] = useState('');
  const [showNotesPanel, setShowNotesPanel] = useState(false);
  const [approving, setApproving] = useState(false);
  const [actionMessage, setActionMessage] = useState({ text: '', type: '' });

  // Print view state
  const [printModalData, setPrintModalData] = useState(null);

  // Consultation history state
  const [history, setHistory] = useState([]);
  const [loadingHistory, setLoadingHistory] = useState(false);

  // Patient Medical History (Cross-hospital / longitudinal view) state
  const [patientHistory, setPatientHistory] = useState(null);
  const [loadingPatientHistory, setLoadingPatientHistory] = useState(false);
  const [patientHistoryError, setPatientHistoryError] = useState('');
  const [showHistorySection, setShowHistorySection] = useState(true);

  useEffect(() => {
    if (!isVerified) {
      setMedicineCatalogStatus(null);
      setMedicineCatalogStatusError('');
      return undefined;
    }

    const controller = new AbortController();
    fetch('/api/medicines/status', {
      credentials: 'include',
      signal: controller.signal
    })
      .then(async (response) => {
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Catalog status is unavailable');
        setMedicineCatalogStatus(result.catalog);
        setMedicineCatalogStatusError('');
      })
      .catch((error) => {
        if (error.name === 'AbortError') return;
        setMedicineCatalogStatusError('Catalog status is unavailable. Manual medicine entry remains available.');
      });

    return () => controller.abort();
  }, [isVerified]);

  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/speech/status', {
      credentials: 'include',
      signal: controller.signal
    })
      .then(async (response) => {
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Speech provider status is unavailable');
        setSpeechProviderStatus(result.providers || {});
      })
      .catch((error) => {
        if (error.name !== 'AbortError') setSpeechSettingsError(error.message);
      });
    return () => controller.abort();
  }, []);

  async function handleSpeechPreferencesChange(nextValue) {
    const nextPreferences = readSpeechPreferences(nextValue);
    const requestId = ++speechPreferenceRequestRef.current;
    setSpeechPreferences(nextPreferences);
    setSpeechLanguage(nextPreferences.language);
    setSpeechSettingsStatus('saving');
    setSpeechSettingsError('');

    const save = async () => {
      const response = await fetch('/api/auth/speech-preferences', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(nextPreferences)
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Speech preferences could not be saved');
    };

    const queuedSave = speechPreferenceQueueRef.current.catch(() => {}).then(save);
    speechPreferenceQueueRef.current = queuedSave;
    try {
      await queuedSave;
      if (speechPreferenceRequestRef.current === requestId) setSpeechSettingsStatus('saved');
    } catch (error) {
      if (speechPreferenceRequestRef.current === requestId) {
        setSpeechSettingsStatus('error');
        setSpeechSettingsError(error.message);
      }
    }
  }

  function handleGeminiConsentChange(granted) {
    if (!activeConsultation) return;
    if (!granted) {
      contextRequestControllerRef.current?.abort();
      contextRequestControllerRef.current = null;
    }
    setContextConsent(granted ? activeConsultation.id : null);
  }

  function resetConsultationWorkspace() {
    for (const request of extractionInFlightRef.current.values()) request.controller.abort();
    contextRequestControllerRef.current?.abort();
    contextRequestControllerRef.current = null;
    extractionInFlightRef.current.clear();
    workspaceSessionRef.current += 1;
    setActiveConsultation(null);
    setSelectedPatient(null);
    setPrescriptionDraft(null);
    setChiefComplaint('');
    setDiagnosis('');
    setClinicalNotes('');
    setReportedAllergies([]);
    setClinicalExtraction(null);
    extractionRequestRef.current += 1;
    autoPopulatedFieldsRef.current = {};
    editedFields.current.clear();
    setContextConsent(null);
    setExtractionReview({
      status: 'not_applicable',
      unresolvedIssues: [],
      resolvedIssues: [],
      identityMismatchAcknowledged: false
    });
    setReviewedAllergies([]);
    setTranscript('');
    transcriptRef.current = '';
    transcriptOriginRef.current = 'unknown';
    setTranscriptOrigin('unknown');
    setSpeechLanguage(speechPreferences.language);
    setExtracting(false);
    setMedicineItems([]);
    setGeneralAdvice('');
    setFollowUpDate('');
    setAllergyWarnings([]);
    setSafetyNotice('');
    setActionMessage({ text: '', type: '' });
    setPatientHistory(null);
    setPatientHistoryError('');
    setLoadingPatientHistory(false);
    setPrintModalData(null);
    setHasUnsavedChanges(false);
    setAutoSaveStatus('idle');
    setLastSavedAt('');
    setAutoSaveError('');
  }

  // Load patients, appointments, and history when hospital changes
  useEffect(() => {
    if (!selectedHospitalId || !isVerified) {
      setPatients([]);
      setAppointments([]);
      setHistory([]);
      return;
    }
    loadAccessiblePatients();
    loadDoctorAppointments();
    loadConsultationHistory();
  }, [selectedHospitalId, isVerified]);

  const searchVersion = useRef(0);
  async function registerPatient(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const session = workspaceSessionRef.current;
    try {
      const response = await fetch('/api/consultations/patients', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hospitalId: selectedHospitalId, ...Object.fromEntries(new FormData(form)) })
      });
      const result = await response.json();
      if (session !== workspaceSessionRef.current) return;
      if (!response.ok) throw Error(result.error || 'Registration failed');
      form.reset();
      setPatientSearchQuery(result.patient_code);
      await loadAccessiblePatients(result.patient_code);
    } catch (error) { alert(error.message); }
  }

  async function loadAccessiblePatients(query = patientSearchQuery) {
    const version = ++searchVersion.current;
    setLoadingPatients(true);
    try {
      const res = await fetch(
        `/api/consultations/patients?hospitalId=${selectedHospitalId}&query=${encodeURIComponent(query)}`,
        { credentials: 'include' }
      );
      if (res.ok) {
        const data = await res.json();
        if (version === searchVersion.current) setPatients(data.patients || []);
      } else if (version === searchVersion.current) {
        setPatients([]);
        setActionMessage({ type:'error', text:'Search unavailable. Check your session and hospital access.' });
      }
    } catch {
      if (version === searchVersion.current) setActionMessage({ type:'error', text:'Patient search failed. Check your connection.' });
    }
    if (version === searchVersion.current) setLoadingPatients(false);
  }

  async function loadDoctorAppointments() {
    setLoadingAppointments(true);
    try {
      const res = await fetch(
        `/api/consultations/appointments?hospitalId=${encodeURIComponent(selectedHospitalId)}`,
        { credentials: 'include' }
      );
      if (res.ok) {
        const data = await res.json();
        setAppointments(data.appointments || []);
      } else {
        setAppointments([]);
      }
    } catch (_) {
      setAppointments([]);
    }
    setLoadingAppointments(false);
  }

  async function loadConsultationHistory() {
    setLoadingHistory(true);
    try {
      const res = await fetch(
        `/api/consultations/history?hospitalId=${selectedHospitalId}`,
        { credentials: 'include' }
      );
      if (res.ok) {
        const data = await res.json();
        setHistory(data.consultations || []);
      }
    } catch (_) {}
    setLoadingHistory(false);
  }

  // Start new consultation (optionally linked to a scheduled appointment)
  async function handleStartConsultation(patient, { appointmentId = null } = {}) {
    if (!isVerified) {
      alert('Your doctor account is pending manual demonstration verification by a hospital administrator.');
      return;
    }
    if (activeConsultation && hasUnsavedChanges) {
      const discard = window.confirm(
        'You have unsaved changes in the current consultation. Start a new consultation and discard unsaved edits?'
      );
      if (!discard) return;
    }

    resetConsultationWorkspace();
    const requestSession = workspaceSessionRef.current;
    const hospitalIdAtStart = selectedHospitalId;
    setSelectedPatient(patient);

    try {
      const res = await fetch('/api/consultations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          hospital_id: hospitalIdAtStart,
          patient_id: patient.id,
          ...(appointmentId ? { appointment_id: appointmentId } : {}),
          chief_complaint: 'Outpatient Consultation'
        })
      });

      if (workspaceSessionRef.current !== requestSession) return;

      if (!res.ok) {
        const err = await res.json();
        resetConsultationWorkspace();
        alert(err.error || 'Could not start consultation');
        return;
      }

      const data = await res.json();
      setActiveConsultation(data.consultation);
      setChiefComplaint(data.consultation.chief_complaint || '');
      setDiagnosis(data.consultation.diagnosis || '');
      setClinicalNotes(data.consultation.clinical_notes || '');
      try {
        setReportedAllergies(JSON.parse(data.consultation.reported_allergies_json || '[]'));
      } catch {
        setReportedAllergies([]);
      }
      setPrescriptionDraft(null);
      setHasUnsavedChanges(false);

      // Load patient medical history (handles cross-hospital consent check)
      loadPatientMedicalHistory(patient.id, hospitalIdAtStart, requestSession);
      if (appointmentId) {
        loadDoctorAppointments();
      }
    } catch (err) {
      if (workspaceSessionRef.current === requestSession) {
        resetConsultationWorkspace();
        alert('Network error starting consultation');
      }
    }
  }

  // Load longitudinal patient history & cross-hospital records
  async function loadPatientMedicalHistory(patientId, hospitalId, requestSession = workspaceSessionRef.current) {
    setLoadingPatientHistory(true);
    setPatientHistoryError('');
    setPatientHistory(null);
    try {
      const res = await fetch(
        `/api/consultations/patient-history/${patientId}?hospitalId=${hospitalId}`,
        { credentials: 'include' }
      );
      if (workspaceSessionRef.current !== requestSession) return;
      if (res.ok) {
        const data = await res.json();
        setPatientHistory(data);
      } else {
        const err = await res.json();
        setPatientHistory(null);
        setPatientHistoryError(err.error || 'Unable to retrieve medical history');
      }
    } catch (_) {
      if (workspaceSessionRef.current !== requestSession) return;
      setPatientHistory(null);
      setPatientHistoryError('Network error retrieving patient history');
    }
    if (workspaceSessionRef.current === requestSession) {
      setLoadingPatientHistory(false);
    }
  }

  const handleTranscriptChange = useCallback((nextValueOrUpdater, source = 'manual') => {
    const previousTranscript = transcriptRef.current;
    const nextTranscript = typeof nextValueOrUpdater === 'function'
      ? nextValueOrUpdater(previousTranscript)
      : nextValueOrUpdater;
    const previousOrigin = transcriptOriginRef.current;
    let nextOrigin = previousOrigin;
    if (!nextTranscript) {
      nextOrigin = 'unknown';
    } else if (source === 'demo') {
      nextOrigin = 'demo';
    } else if (!previousTranscript) {
      nextOrigin = source;
    } else if (nextTranscript !== previousTranscript) {
      nextOrigin = previousOrigin === source ? source : 'mixed';
    }

    transcriptRef.current = nextTranscript;
    transcriptOriginRef.current = nextOrigin;
    if (nextTranscript !== previousTranscript) {
      for (const request of extractionInFlightRef.current.values()) request.controller.abort();
      contextRequestControllerRef.current?.abort();
      contextRequestControllerRef.current = null;
      extractionRequestRef.current += 1;
      setExtracting(false);
    }
    setTranscript(nextTranscript);
    setTranscriptOrigin(nextOrigin);
    setHasUnsavedChanges(true);
  }, []);

  // Extract from transcript
  async function handleExtractFromTranscript() {
    const transcriptAtRequest = transcriptRef.current;
    if (!transcriptAtRequest.trim() || !activeConsultation || !selectedPatient) return;
    const requestSession = workspaceSessionRef.current;
    const extractionKey = JSON.stringify([
      requestSession,
      activeConsultation.id,
      selectedPatient.id,
      transcriptAtRequest
    ]);
    const currentRequest = extractionInFlightRef.current.get(extractionKey);
    if (currentRequest?.requestId === extractionRequestRef.current) return;
    const requestId = ++extractionRequestRef.current;
    contextRequestControllerRef.current?.abort();
    contextRequestControllerRef.current = null;
    const controller = new AbortController();
    extractionInFlightRef.current.set(extractionKey, { requestId, requestSession, controller });
    setExtracting(true);
    setAllergyWarnings([]);
    try {
      const res = await fetch('/api/prescriptions/extract', {
        signal: controller.signal,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          transcript: transcriptAtRequest,
          synthetic_context_consent: contextConsent === activeConsultation.id,
          patient_id: selectedPatient.id,
          hospital_id: activeConsultation.hospital_id || selectedHospitalId,
          consultation_id: activeConsultation.id
        })
      });
      if (workspaceSessionRef.current !== requestSession) return;
      if (
        extractionRequestRef.current !== requestId ||
        transcriptRef.current !== transcriptAtRequest
      ) {
        return;
      }
      if (res.ok) {
        const data = await res.json();
        const extraction = data.clinicalExtraction;
        if (workspaceSessionRef.current !== requestSession || extractionRequestRef.current !== requestId ||
            transcriptRef.current !== transcriptAtRequest) return;
        if (!extraction) {
          setActionMessage({ text: 'The extraction response did not include reviewable evidence.', type: 'error' });
          return;
        }
        setClinicalExtraction(extraction);
        const requestGeminiContext = contextConsent === activeConsultation.id;
        const unresolvedIssues = new Set();
        if (extraction.issues?.length) unresolvedIssues.add('clinical_extraction_issues');
        if (extraction.patientIdentity?.mismatch) unresolvedIssues.add('patient_identity_mismatch');
        for (const [field, proposal] of Object.entries(extraction.fields || {})) {
          if (proposal.status === 'conflicting' || proposal.status === 'ambiguous') {
            unresolvedIssues.add(`clinical_field_conflict_${field}`);
          }
        }
        (extraction.reportedAllergies || []).forEach((_, index) => {
          unresolvedIssues.add(`reported_allergy_${index}`);
        });
        setReviewedAllergies([]);
        const nextFields = {
          chief_complaint: [chiefComplaint, setChiefComplaint],
          diagnosis: [diagnosis, setDiagnosis],
          clinical_notes: [clinicalNotes, setClinicalNotes],
          general_advice: [generalAdvice, setGeneralAdvice],
          follow_up_date: [followUpDate, setFollowUpDate]
        };
        for (const [field, [currentValue, setter]] of Object.entries(nextFields)) {
          if (editedFields.current.has(field)) continue;
          const proposal = extraction.fields?.[field];
          const nextValue = ['explicit', 'corrected'].includes(proposal?.status)
            ? proposal.value
            : '';
          const previousAutoValue = autoPopulatedFieldsRef.current[field];
          const defaultComplaint = field === 'chief_complaint' &&
            currentValue === 'Outpatient Consultation';
          if (
            !currentValue?.trim() ||
            currentValue === previousAutoValue ||
            defaultComplaint
          ) {
            setter(nextValue);
            autoPopulatedFieldsRef.current[field] = nextValue;
          }
        }

        const generatedItems = (extraction.medicines || [])
          .filter((item) => item.activePrescriptionCandidate === true)
          .map((item) => createExtractionMedicineDraft(item));
        setMedicineItems((previous) => {
          const currentKeys = new Set(generatedItems.map((item) =>
            readItemEvidence(item).sourceMedicineKey
          ));
          const updated = previous.filter(entry => {
            const evidence = readItemEvidence(entry);
            if (evidence.source !== 'clinical-extractor' || !evidence.sourceMedicineKey ||
                currentKeys.has(evidence.sourceMedicineKey)) return true;
            return evidence.originalNameAccepted || evidence.manualChanges ||
              (entry.medicine_name !== evidence.originalName && entry.medicine_name !== evidence.selectedCandidate?.canonicalName) ||
              ['strength','dosage','frequency','duration','instructions'].some(field =>
                (entry[field] || '') !== (evidence.fieldEvidence?.[field]?.value || ''));
          }).map((entry) => {
            const evidence = readItemEvidence(entry);
            if (
              evidence.source === 'clinical-extractor' &&
              evidence.sourceMedicineKey &&
              !currentKeys.has(evidence.sourceMedicineKey)
            ) {
              return {
                ...entry,
                review_status: 'proposed',
                extraction_evidence: {
                  ...evidence,
                  stale: true,
                  unresolvedIssues: [...new Set([
                    ...(evidence.unresolvedIssues || []),
                    'stale_extraction_evidence'
                  ])]
                }
              };
            }
            return entry;
          });
          for (const generated of generatedItems) {
            const generatedEvidence = readItemEvidence(generated);
            const existingIndex = updated.findIndex((entry) => {
              const evidence = readItemEvidence(entry);
              return evidence.sourceMedicineKey === generatedEvidence.sourceMedicineKey ||
                evidence.extractionKey === generatedEvidence.extractionKey;
            });
            const sameNameManualIndex = existingIndex < 0
              ? updated.findIndex((entry) =>
                !readItemEvidence(entry).source &&
                entry.medicine_name?.trim().toLowerCase() === generated.medicine_name.trim().toLowerCase()
              )
              : -1;
            const index = existingIndex >= 0 ? existingIndex : sameNameManualIndex;
            if (index >= 0) {
              const current = updated[index];
              const currentEvidence = readItemEvidence(current);
              const source = extraction.medicines.find(m => m.key === generatedEvidence.sourceMedicineKey);
              const refreshed = createExtractionMedicineDraft(source, current);
              const refreshedEvidence = readItemEvidence(refreshed);
              const generatedFields = ['strength', 'dosage', 'frequency', 'duration', 'instructions'];
              const merged = { ...current, ...refreshed, _uiKey: current._uiKey };
              for (const field of generatedFields) {
                const oldProposal = currentEvidence.fieldEvidence?.[field];
                const wasAutoPopulated = currentEvidence.source === 'clinical-extractor' &&
                  (current[field] || '') === (oldProposal?.value || '');
                if (currentEvidence.edits?.includes(field) || (!wasAutoPopulated && current[field]?.trim())) {
                  merged[field] = current[field];
                }
              }
              if (
                current.medicine_name?.trim() &&
                currentEvidence.source === 'clinical-extractor' &&
                current.medicine_name !== currentEvidence.originalName &&
                current.medicine_name !== currentEvidence.selectedCandidate?.canonicalName
              ) {
                merged.medicine_name = current.medicine_name;
                merged.medicine_id = current.medicine_id;
                refreshedEvidence.selectedCandidate = null;
                refreshedEvidence.unresolvedIssues = [...new Set([...refreshedEvidence.unresolvedIssues, 'medicine_name_unresolved'])];
              }
              updated[index] = {
                ...merged,
                review_status: 'proposed',
                extraction_evidence: {
                  ...currentEvidence,
                  ...refreshedEvidence,
                  stale: false
                }
              };
            } else {
              updated.push(generated);
            }
          }
          return updated;
        });
        setExtractionReview({
          status: unresolvedIssues.size || generatedItems.length ? 'needs_review' : 'not_applicable',
          unresolvedIssues: [...unresolvedIssues],
          resolvedIssues: [],
          identityMismatchAcknowledged: false
        });
        setAllergyWarnings(data.allergyWarnings || []);
        setSafetyNotice(data.safetyNotice || '');
        setHasUnsavedChanges(true);
        setActionMessage({
          text: `Extraction populated the editable draft with ${generatedItems.length} prescription suggestion(s). Verify every highlighted field before explicit approval.`,
          type: 'info'
        });
        if (requestGeminiContext) {
          const contextController = new AbortController();
          contextRequestControllerRef.current = contextController;
          fetch('/api/prescriptions/extract/context', {
            signal: contextController.signal,
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({
              transcript: transcriptAtRequest,
              synthetic_context_consent: true,
              patient_id: selectedPatient.id,
              hospital_id: activeConsultation.hospital_id || selectedHospitalId,
              consultation_id: activeConsultation.id
            })
          })
            .then(async (contextResponse) => {
              const contextData = await contextResponse.json();
              if (!contextResponse.ok) throw new Error(contextData.error || 'Context analysis failed');
              return contextData.clinicalExtraction;
            })
            .then((contextExtraction) => {
              if (!contextExtraction || contextController.signal.aborted ||
                  workspaceSessionRef.current !== requestSession ||
                  extractionRequestRef.current !== requestId ||
                  transcriptRef.current !== transcriptAtRequest) return;
              const contextMedicines = contextExtraction.medicines || [];
              const changedIntentKeys = new Set(extraction.medicines
                .filter((item) => item.activePrescriptionCandidate &&
                  !contextMedicines.find((contextItem) =>
                    contextItem.key === item.key && contextItem.activePrescriptionCandidate
                  ))
                .map((item) => item.key));
              const contextAllergies = contextExtraction.reportedAllergies || [];
              const newAllergyIndices = contextAllergies
                .map((allergy, index) => ({ allergy, index }))
                .filter(({ allergy }) => !extraction.reportedAllergies.some((local) =>
                  local.evidence?.start === allergy.evidence?.start &&
                  local.evidence?.end === allergy.evidence?.end &&
                  local.value === allergy.value
                ))
                .map(({ index }) => index);
              if (changedIntentKeys.size) {
                setMedicineItems((previous) => previous.flatMap((item) => {
                  const evidence = readItemEvidence(item);
                  if (evidence.source !== 'clinical-extractor' ||
                      !changedIntentKeys.has(evidence.sourceMedicineKey)) return [item];
                  const hasClinicianEdits = evidence.manualChanges ||
                    evidence.originalNameAccepted ||
                    (evidence.edits || []).length > 0;
                  if (!hasClinicianEdits) return [];
                  return [{
                    ...item,
                    review_status: 'proposed',
                    extraction_evidence: {
                      ...evidence,
                      stale: true,
                      unresolvedIssues: [...new Set([
                        ...(evidence.unresolvedIssues || []),
                        'gemini_context_intent_review'
                      ])]
                    }
                  }];
                }));
              }
              if (changedIntentKeys.size || newAllergyIndices.length) {
                setExtractionReview((previous) => {
                  const unresolvedIssues = new Set(previous.unresolvedIssues);
                  if (changedIntentKeys.size) unresolvedIssues.add('clinical_extraction_issues');
                  for (const index of newAllergyIndices) unresolvedIssues.add(`reported_allergy_${index}`);
                  return {
                    ...previous,
                    status: 'needs_review',
                    unresolvedIssues: [...unresolvedIssues]
                  };
                });
              }
              setClinicalExtraction((current) => {
                if (!current || current.originalTranscript !== transcriptAtRequest) return current;
                const fields = { ...current.fields };
                for (const field of ['chief_complaint', 'diagnosis', 'clinical_notes', 'general_advice', 'follow_up_date']) {
                  if (editedFields.current.has(field) ||
                      !['explicit', 'corrected'].includes(contextExtraction.fields?.[field]?.status)) continue;
                  if (extraction.fields?.[field]?.status === 'missing') {
                    fields[field] = contextExtraction.fields[field];
                  }
                }
                return {
                  ...current,
                  fields,
                  context: contextExtraction.context,
                  medicines: contextMedicines,
                  issues: contextExtraction.issues || current.issues,
                  reportedAllergies: contextAllergies
                };
              });
              const delayedFields = {
                chief_complaint: [setChiefComplaint, 'chief_complaint'],
                diagnosis: [setDiagnosis, 'diagnosis'],
                clinical_notes: [setClinicalNotes, 'clinical_notes'],
                general_advice: [setGeneralAdvice, 'general_advice'],
                follow_up_date: [setFollowUpDate, 'follow_up_date']
              };
              for (const [field, [setter, key]] of Object.entries(delayedFields)) {
                if (extraction.fields?.[key]?.status !== 'missing' ||
                    editedFields.current.has(key) ||
                    !['explicit', 'corrected'].includes(contextExtraction.fields?.[key]?.status)) continue;
                const value = contextExtraction.fields[key].value;
                setter(value);
                autoPopulatedFieldsRef.current[key] = value;
              }
            })
            .catch(() => {
              if (contextController.signal.aborted ||
                  workspaceSessionRef.current !== requestSession ||
                  extractionRequestRef.current !== requestId ||
                  transcriptRef.current !== transcriptAtRequest) return;
              setClinicalExtraction((current) => current?.originalTranscript === transcriptAtRequest
                ? { ...current, context: { status: 'fallback', reason: 'network', suggestions: [] } }
                : current);
            });
        }
      } else {
        const err = await res.json().catch(() => ({}));
        if (controller.signal.aborted || extractionRequestRef.current !== requestId) return;
        setActionMessage({ text: err.error || 'Could not analyze transcript', type: 'error' });
      }
    } catch (_) {
      if (workspaceSessionRef.current === requestSession && extractionRequestRef.current === requestId) {
        setActionMessage({ text: 'Network error analyzing transcript', type: 'error' });
      }
    } finally {
      if (extractionInFlightRef.current.get(extractionKey)?.requestId === requestId) {
        extractionInFlightRef.current.delete(extractionKey);
      }
      if (workspaceSessionRef.current === requestSession) {
        setExtracting([...extractionInFlightRef.current.values()].some((request) =>
          request.requestSession === requestSession && request.requestId === extractionRequestRef.current
        ));
      }
    }
  }

  function createExtractionMedicineDraft(item, previousItem = null) {
    const candidate = !item.requiresMedicineSelection && item.resolution?.status === 'matched' &&
      !item.resolution.confirmationRequired
      ? item.resolution.match
      : null;
    const priorEvidence = previousItem ? readItemEvidence(previousItem) : {};
    const retainedCandidate = priorEvidence.selectedCandidate &&
      (item.resolution?.candidates || []).find((option) =>
        option.canonicalName === priorEvidence.selectedCandidate.canonicalName &&
        option.sourceRecordId === priorEvidence.selectedCandidate.sourceRecordId &&
        (option.terminologyId || null) === (priorEvidence.selectedCandidate.terminologyId || null)
      );
    const originalNameAccepted = priorEvidence.originalNameAccepted === true &&
      previousItem?.medicine_name === item.originalName;
    const extractionKey = `${item.key}:original`;
    const itemFields = item.fields || {};
    const valueFor = (field) => {
      const proposal = itemFields[field];
      return proposal && ['explicit', 'corrected'].includes(proposal.status) ? proposal.value : '';
    };
    const unresolvedIssues = Object.entries(itemFields)
      .filter(([, proposal]) => ['conflicting', 'ambiguous'].includes(proposal.status))
      .map(([field]) => `field:${field}`);
    const selectedCandidate = retainedCandidate || candidate;
    if (!selectedCandidate && !originalNameAccepted) unresolvedIssues.push('medicine_name_unresolved');
    const medicineName = (retainedCandidate ? previousItem.medicine_name :
      candidate?.canonicalName || item.originalName) || '';
    const evidence = {
      schemaVersion: 1,
      source: 'clinical-extractor',
      sourceMedicineKey: item.key,
      originalName: item.originalName,
      originalEvidence: item.evidence,
      intent: item.intent,
      extractionKey,
      sourceTranscript: transcriptRef.current,
      selectedCandidate: selectedCandidate ? {
        terminologyId: selectedCandidate.terminologyId || null,
        sourceRecordId: selectedCandidate.sourceRecordId || null,
        canonicalName: selectedCandidate.canonicalName,
        sourceIdentifier: selectedCandidate.sourceIdentifier || null,
        matchingMethod: selectedCandidate.matchingMethod,
        source: selectedCandidate.source || null,
        regionalApplicability: selectedCandidate.regionalApplicability || null
      } : null,
      originalNameAccepted,
      fieldEvidence: itemFields,
      unresolvedIssues: [...new Set(unresolvedIssues)],
      reviewConfirmed: false
    };
    const suggestion = {
      ...(previousItem || {}),
      _uiKey: previousItem?._uiKey || withMedicineRowKey({})._uiKey,
      medicine_id: selectedCandidate?.legacyMedicineId || null,
      medicine_name: medicineName,
      strength: valueFor('strength'),
      dosage: valueFor('dosage'),
      frequency: valueFor('frequency'),
      duration: valueFor('duration'),
      instructions: valueFor('instructions'),
      review_status: 'proposed',
      extraction_evidence: evidence,
      needsReview: true
    };
    for (const field of ['strength', 'dosage', 'frequency', 'duration', 'instructions']) {
      const oldProposal = priorEvidence.fieldEvidence?.[field];
      if (
        previousItem &&
        previousItem[field]?.trim() &&
        (previousItem[field] !== (oldProposal?.value || '') ||
          !['explicit', 'corrected'].includes(oldProposal?.status))
      ) {
        suggestion[field] = previousItem[field];
        evidence.unresolvedIssues = evidence.unresolvedIssues.filter((issue) => issue !== `field:${field}`);
      }
    }
    if (
      previousItem?.medicine_name?.trim() &&
      priorEvidence.source === 'clinical-extractor' &&
      previousItem.medicine_name !== priorEvidence.originalName &&
      previousItem.medicine_name !== priorEvidence.selectedCandidate?.canonicalName
    ) {
      suggestion.medicine_name = previousItem.medicine_name;
    }
    return suggestion;
  }

  function handleAcknowledgePatientIdentity() {
    setExtractionReview((previous) => ({
      ...previous,
      status: previous.unresolvedIssues.filter((issue) => issue !== 'patient_identity_mismatch').length
        ? 'needs_review'
        : clinicalExtraction ? 'reviewed' : 'not_applicable',
      unresolvedIssues: previous.unresolvedIssues.filter((issue) => issue !== 'patient_identity_mismatch'),
      resolvedIssues: [...new Set([...previous.resolvedIssues, 'patient_identity_mismatch'])],
      identityMismatchAcknowledged: true
    }));
    setHasUnsavedChanges(true);
  }

  function handleReviewReportedAllergy(index, allergy) {
    const report = `${allergy.status === 'explicitly_denied' ? 'Denied: ' : ''}${allergy.value}`;
    setReportedAllergies((previous) => previous.includes(report) ? previous : [...previous, report]);
    setReviewedAllergies((previous) => [...new Set([...previous, index])]);
    const issue = `reported_allergy_${index}`;
    setExtractionReview((previous) => {
      const unresolvedIssues = previous.unresolvedIssues.filter((entry) => entry !== issue);
      return {
        ...previous,
        status: unresolvedIssues.length
          ? 'needs_review'
          : clinicalExtraction ? 'reviewed' : 'not_applicable',
        unresolvedIssues,
        resolvedIssues: [...new Set([...previous.resolvedIssues, issue])]
      };
    });
    setHasUnsavedChanges(true);
  }

  function handleReviewExtractionIssues() {
    const issue = 'clinical_extraction_issues';
    setExtractionReview((previous) => {
      const unresolvedIssues = previous.unresolvedIssues.filter((entry) => entry !== issue);
      return {
        ...previous,
        status: unresolvedIssues.length
          ? 'needs_review'
          : clinicalExtraction ? 'reviewed' : 'not_applicable',
        unresolvedIssues,
        resolvedIssues: [...new Set([...previous.resolvedIssues, issue])]
      };
    });
    setHasUnsavedChanges(true);
  }

  function handleUpdateTopLevelField(field, value, setter) {
    editedFields.current.add(field);
    setter(value);
    setHasUnsavedChanges(true);
    const proposal = clinicalExtraction?.fields?.[field];
    if (
      ['conflicting', 'ambiguous'].includes(proposal?.status) &&
      value.trim()
    ) {
      const issue = `clinical_field_conflict_${field}`;
      setExtractionReview((previous) => ({
        ...previous,
        unresolvedIssues: previous.unresolvedIssues.filter((entry) => entry !== issue),
        resolvedIssues: [...new Set([...previous.resolvedIssues, issue])],
        status: previous.unresolvedIssues.filter((entry) => entry !== issue).length
          ? 'needs_review'
          : 'reviewed'
      }));
    }
  }

  // Add empty medicine row
  function handleAddMedicineRow() {
    setMedicineItems([
      ...medicineItems,
      withMedicineRowKey({
        medicine_id: null,
        medicine_name: '',
        strength: '',
        dosage: '',
        frequency: '',
        duration: '',
        instructions: ''
      })
    ]);
    setHasUnsavedChanges(true);
  }

  function handleUpdateMedicineItem(index, field, value) {
    const updated = [...medicineItems];
    const previous = updated[index];
    updated[index] = { ...previous, [field]: value };
    const prior = readItemEvidence(previous);
    if (prior.source === 'clinical-extractor') {
      updated[index].extraction_evidence = { ...prior, manualChanges: true,
        edits: [...new Set([...(prior.edits || []), field])] };
    }
    if (field === 'medicine_name' && value !== previous.medicine_name) {
      updated[index].medicine_id = null;
    }
    // Clear field from missingFields if user filled it
    if (updated[index].missingFields && value && value.trim()) {
      updated[index].missingFields = updated[index].missingFields.filter(f => f !== field);
      updated[index].needsReview = updated[index].missingFields.length > 0;
    }
    if (updated[index].review_status === 'proposed' && value?.trim() && (
      updated[index].extraction_evidence || updated[index].extraction_evidence_json
    )) {
      const evidence = readItemEvidence(updated[index]);
      const resolvedField = field === 'medicine_name' ? 'medicine_name_unresolved' : `field:${field}`;
      const sourceMention = clinicalExtraction?.medicines?.find((proposal) =>
        proposal.key === evidence.sourceMedicineKey
      );
      const unresolvedIssues = (evidence.unresolvedIssues || []).filter((issue) =>
        issue !== resolvedField &&
        !(field === 'medicine_name' && issue === 'stale_extraction_evidence')
      );
      if (
        field === 'medicine_name' &&
        (value !== evidence.originalName || sourceMention?.requiresMedicineSelection)
      ) {
        unresolvedIssues.push('medicine_name_unresolved');
      }
      updated[index].extraction_evidence = {
        ...evidence,
        ...(field === 'medicine_name' ? {
          selectedCandidate: null,
          originalNameAccepted: false
        } : {}),
        unresolvedIssues: [...new Set(unresolvedIssues)],
        ...(field === 'medicine_name' ? { stale: false } : {})
      };
    }
    setMedicineItems(updated);
    setHasUnsavedChanges(true);
  }

  async function handleSaveConsultationNotes() {
    if (!activeConsultation) return;
    const requestSession = workspaceSessionRef.current;
    try {
      const response = await fetch(`/api/consultations/${activeConsultation.id}/transcript`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          chief_complaint: chiefComplaint,
          diagnosis,
          clinical_notes: clinicalNotes,
          reported_allergies: reportedAllergies
        })
      });
      if (workspaceSessionRef.current !== requestSession) return;
      const result = await response.json();
      setActionMessage({
        text: response.ok ? 'Consultation notes saved.' : (result.error || 'Failed to save consultation notes'),
        type: response.ok ? 'success' : 'error'
      });
    } catch {
      if (workspaceSessionRef.current === requestSession) {
        setActionMessage({ text: 'Network error saving consultation notes', type: 'error' });
      }
    }
  }

  function handleSelectMedicine(index, candidate, selectedName) {
    const updated = [...medicineItems];
    const evidence = readItemEvidence(updated[index]);
    updated[index] = {
      ...updated[index],
      medicine_name: selectedName,
      medicine_id: candidate.legacyMedicineId || null,
      ...(updated[index].review_status === 'proposed' ? {
        extraction_evidence: {
          ...evidence,
            manualChanges: true,
            originalNameAccepted: false,
          selectedCandidate: {
            terminologyId: candidate.terminologyId || null,
            sourceRecordId: candidate.sourceRecordId || null,
            canonicalName: candidate.canonicalName,
            sourceIdentifier: candidate.sourceIdentifier || null,
            matchingMethod: candidate.matchingMethod,
            source: candidate.source || null,
            regionalApplicability: candidate.regionalApplicability || null
          },
          stale: false,
          unresolvedIssues: (evidence.unresolvedIssues || []).filter((issue) =>
            issue !== 'medicine_name_unresolved' && issue !== 'stale_extraction_evidence'
          )
        }
      } : {})
    };
    setMedicineItems(updated);
    setHasUnsavedChanges(true);
  }

  function handleKeepOriginalMedicineName(index) {
    const updated = [...medicineItems];
    const evidence = readItemEvidence(updated[index]);
    updated[index] = {
      ...updated[index],
      extraction_evidence: {
        ...evidence,
        originalNameAccepted: true,
        unresolvedIssues: (evidence.unresolvedIssues || []).filter((issue) =>
          issue !== 'medicine_name_unresolved'
        )
      }
    };
    setMedicineItems(updated);
    setHasUnsavedChanges(true);
  }

  function handleRemoveMedicineItem(index) {
    const updated = medicineItems.filter((_, i) => i !== index);
    setMedicineItems(updated);
    setExtractionReview((previous) => ({
      ...previous,
      status: previous.unresolvedIssues.length
        ? 'needs_review'
        : clinicalExtraction ? 'reviewed' : 'not_applicable'
    }));
    setHasUnsavedChanges(true);
  }

  // Save Prescription Draft (manual or debounced autosave)
  async function handleSaveDraft({ isAutoSave = false } = {}) {
    if (!activeConsultation || !selectedPatient || prescriptionDraft?.status === 'approved') return;
    const requestSession = workspaceSessionRef.current;
    const hospitalIdForSave = activeConsultation.hospital_id || selectedHospitalId;
    setSavingDraft(true);
    setAutoSaveStatus('saving');
    setAutoSaveError('');
    if (!isAutoSave) setActionMessage({ text: '', type: '' });

    try {
      const consultationRes = await fetch(`/api/consultations/${activeConsultation.id}/transcript`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          chief_complaint: chiefComplaint,
          diagnosis,
          clinical_notes: clinicalNotes,
          reported_allergies: reportedAllergies
        })
      });
      if (workspaceSessionRef.current !== requestSession) return;
      const consultationData = await consultationRes.json();
      if (!consultationRes.ok) {
        const msg = consultationData.error || 'Failed to save consultation notes';
        setAutoSaveStatus('error');
        setAutoSaveError(msg);
        if (!isAutoSave) setActionMessage({ text: msg, type: 'error' });
        setSavingDraft(false);
        return;
      }

      // If no prescription draft exists and no medicine items yet, only notes were saved
      if (!prescriptionDraft?.id && medicineItems.length === 0) {
        setAutoSaveStatus('saved');
        setLastSavedAt(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
        setHasUnsavedChanges(false);
        setSavingDraft(false);
        return;
      }

      let res;
      if (prescriptionDraft?.id) {
        // Update existing draft
        res = await fetch(`/api/prescriptions/${prescriptionDraft.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({
            general_advice: generalAdvice,
            follow_up_date: followUpDate,
            transcript_text: transcript,
            transcript_origin: transcriptOrigin,
            speech_language: speechLanguage,
            items: medicineItems,
            extraction_review: extractionReview,
            clinical_extraction: clinicalExtraction
          })
        });
      } else {
        // Create new draft
        res = await fetch('/api/prescriptions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({
            consultation_id: activeConsultation.id,
            hospital_id: hospitalIdForSave,
            patient_id: selectedPatient.id,
            transcript_text: transcript,
            transcript_origin: transcriptOrigin,
            speech_language: speechLanguage,
            general_advice: generalAdvice,
            follow_up_date: followUpDate,
            items: medicineItems,
            extraction_review: extractionReview,
            clinical_extraction: clinicalExtraction
          })
        });
      }

      if (workspaceSessionRef.current !== requestSession) return;
      const data = await res.json();
      if (!res.ok) {
        const msg = data.error || 'Failed to save draft';
        setAutoSaveStatus('error');
        setAutoSaveError(msg);
        if (!isAutoSave) setActionMessage({ text: msg, type: 'error' });
      } else {
        setPrescriptionDraft(data.prescription);
        setMedicineItems(data.items || []);
        try {
          setClinicalExtraction(JSON.parse(data.prescription.clinical_extraction_json || '{}').schemaVersion === 1
            ? JSON.parse(data.prescription.clinical_extraction_json)
            : null);
        } catch {
          setClinicalExtraction(null);
        }
        setExtractionReview(readExtractionReview(data.prescription.extraction_review_json));
        setAllergyWarnings(data.allergyWarnings || []);
        setSafetyNotice(data.safetyNotice || '');
        setHasUnsavedChanges(false);
        setAutoSaveStatus('saved');
        setLastSavedAt(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
        if (!isAutoSave) {
          setActionMessage({ text: `Draft saved successfully (${data.prescription.prescription_number})`, type: 'success' });
        }
        loadConsultationHistory();
      }
    } catch (err) {
      if (workspaceSessionRef.current === requestSession) {
        setAutoSaveStatus('error');
        setAutoSaveError('Network error saving draft');
        if (!isAutoSave) setActionMessage({ text: 'Error saving prescription draft', type: 'error' });
      }
    }
    if (workspaceSessionRef.current === requestSession) {
      setSavingDraft(false);
    }
  }

  // Debounced reliable draft autosave
  useEffect(() => {
    if (
      !activeConsultation ||
      !selectedPatient ||
      prescriptionDraft?.status === 'approved' ||
      !hasUnsavedChanges ||
      savingDraft ||
      approving ||
      extracting
    ) {
      return undefined;
    }
    const timer = setTimeout(() => {
      void handleSaveDraft({ isAutoSave: true });
    }, 2500);
    return () => clearTimeout(timer);
  }, [
    activeConsultation,
    selectedPatient,
    prescriptionDraft?.id,
    prescriptionDraft?.status,
    hasUnsavedChanges,
    savingDraft,
    approving,
    extracting,
    transcript,
    medicineItems,
    chiefComplaint,
    diagnosis,
    clinicalNotes,
    generalAdvice,
    followUpDate
  ]);

  // Approve & Digitally Sign
  async function handleApprovePrescription() {
    if (extracting || (clinicalExtraction && clinicalExtraction.originalTranscript !== transcriptRef.current)) {
      alert('Finish analyzing the current transcript before approving.');
      return;
    }
    if (!prescriptionDraft?.id) {
      alert('Please save the prescription draft first before approving.');
      return;
    }
    if (medicineItems.length === 0) {
      alert('Cannot approve an empty prescription. Add at least one medicine item.');
      return;
    }
    if (hasUnsavedChanges) {
      alert('Save the current draft before approving so your edits are included.');
      return;
    }

    let allergyAcknowledged = false;
    if (allergyWarnings.length > 0) {
      const conflictSummary = allergyWarnings.map((w) => `• ${w.warning}`).join('\n');
      const ackAllergy = window.confirm(
        `POTENTIAL ALLERGY CONFLICTS DETECTED:\n\n${conflictSummary}\n\nNote: Reference catalog allergy checks do not guarantee medication safety.\n\nConfirm that you have reviewed these conflicts and still wish to approve this prescription?`
      );
      if (!ackAllergy) return;
      allergyAcknowledged = true;
    } else {
      const confirmed = window.confirm(
        'Have you personally reviewed and verified every medicine, strength, dosage, frequency, duration, and instruction? Confirm to digitally approve and lock this prescription.'
      );
      if (!confirmed) return;
    }

    const requestSession = workspaceSessionRef.current;
    setApproving(true);
    try {
      let res = await fetch(`/api/prescriptions/${prescriptionDraft.id}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          doctor_verified: true,
          review_confirmation: true,
          allergy_warnings_acknowledged: allergyAcknowledged
        })
      });
      if (workspaceSessionRef.current !== requestSession) return;
      let data = await res.json();

      if (res.status === 409 && data.requiresAllergyAcknowledgment) {
        const serverWarnings = data.allergyWarnings || [];
        setAllergyWarnings(serverWarnings);
        setSafetyNotice(data.safetyNotice || '');
        const ackServerConflicts = window.confirm(
          `POTENTIAL ALLERGY CONFLICTS DETECTED:\n\n${serverWarnings.map((w) => `• ${w.warning}`).join('\n')}\n\n${data.safetyNotice || ''}\n\nConfirm explicit clinician acknowledgment to approve anyway?`
        );
        if (!ackServerConflicts) {
          setApproving(false);
          return;
        }
        res = await fetch(`/api/prescriptions/${prescriptionDraft.id}/approve`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({
            doctor_verified: true,
            review_confirmation: true,
            allergy_warnings_acknowledged: true
          })
        });
        if (workspaceSessionRef.current !== requestSession) return;
        data = await res.json();
      }

      if (!res.ok) {
        alert(data.error || 'Could not approve prescription');
      } else {
        setPrescriptionDraft(data.prescription);
        setAllergyWarnings(data.allergyWarnings || []);
        setSafetyNotice(data.safetyNotice || '');
        setHasUnsavedChanges(false);
        setActionMessage({ text: 'Prescription approved and locked. Opening print preview...', type: 'success' });
        // Open print view
        setPrintModalData(data);
        loadConsultationHistory();
      }
    } catch (err) {
      if (workspaceSessionRef.current === requestSession) {
        alert('Network error approving prescription');
      }
    }
    if (workspaceSessionRef.current === requestSession) {
      setApproving(false);
    }
  }

  // View / Print specific prescription from history
  async function handleViewPrescription(prescriptionId) {
    try {
      const res = await fetch(`/api/prescriptions/${prescriptionId}?hospitalId=${encodeURIComponent(selectedHospitalId)}`, {
        credentials: 'include'
      });
      if (res.ok) {
        const data = await res.json();
        setPrintModalData(data);
      }
    } catch (_) {}
  }

  // Resume Draft functionality: reopens an existing unapproved draft in the consultation workspace
  async function handleResumeDraft(prescriptionId, consultationId) {
    if (!isVerified) {
      alert('Your doctor account is pending manual demonstration verification by a hospital administrator.');
      return;
    }
    if (activeConsultation && hasUnsavedChanges) {
      const discard = window.confirm(
        'You have unsaved changes in the current consultation. Reopen this draft and discard unsaved edits?'
      );
      if (!discard) return;
    }

    resetConsultationWorkspace();
    const requestSession = workspaceSessionRef.current;

    try {
      // 1. Fetch prescription details (including items, patient, hospital)
      const res = await fetch(`/api/prescriptions/${prescriptionId}?hospitalId=${encodeURIComponent(selectedHospitalId)}`, {
        credentials: 'include'
      });
      if (workspaceSessionRef.current !== requestSession) return;
      if (!res.ok) {
        const err = await res.json();
        alert(err.error || 'Could not load prescription draft');
        return;
      }
      const data = await res.json();
      const rx = data.prescription;

      if (rx.status === 'approved') {
        alert('This prescription is already approved and locked.');
        return;
      }

      // 2. Fetch full consultation details
      let consult = null;
      try {
        const consultRes = await fetch(
          `/api/consultations/${consultationId || rx.consultation_id}?hospitalId=${encodeURIComponent(selectedHospitalId)}`,
          { credentials: 'include' }
        );
        if (workspaceSessionRef.current !== requestSession) return;
        if (consultRes.ok) {
          const cData = await consultRes.json();
          consult = cData.consultation;
        }
      } catch (_) {}

      if (workspaceSessionRef.current !== requestSession) return;

      // Fallback consultation object if fetch failed
      if (!consult) {
        consult = {
          id: rx.consultation_id,
          hospital_id: rx.hospital_id,
          doctor_id: rx.doctor_id,
          patient_id: rx.patient_id,
          status: 'in_progress',
          chief_complaint: 'Outpatient Consultation'
        };
      }

      // 3. Set patient & workspace state
      setSelectedPatient(data.patient);
      setActiveConsultation(consult);
      setPrescriptionDraft(rx);
      try {
        const savedExtraction = JSON.parse(rx.clinical_extraction_json || '{}');
        setClinicalExtraction(savedExtraction.schemaVersion === 1 ? savedExtraction : null);
        autoPopulatedFieldsRef.current = Object.fromEntries(
          Object.entries(savedExtraction.fields || {}).map(([field, proposal]) => [field, proposal?.value || ''])
        );
        const savedReview = readExtractionReview(rx.extraction_review_json);
        setReviewedAllergies((savedExtraction.reportedAllergies || [])
          .map((_, index) => savedReview.resolvedIssues?.includes(`reported_allergy_${index}`) ? index : null)
          .filter((index) => index !== null));
      } catch {
        setClinicalExtraction(null);
      }
      setChiefComplaint(consult.chief_complaint || '');
      setDiagnosis(consult.diagnosis || '');
      setClinicalNotes(consult.clinical_notes || '');
      try {
        setReportedAllergies(JSON.parse(consult.reported_allergies_json || '[]'));
      } catch {
        setReportedAllergies([]);
      }
      setExtractionReview(readExtractionReview(rx.extraction_review_json));
      setTranscript(rx.transcript_text || '');
      transcriptRef.current = rx.transcript_text || '';
      transcriptOriginRef.current = rx.transcript_origin || 'unknown';
      setTranscriptOrigin(rx.transcript_origin || 'unknown');
      setSpeechLanguage(rx.speech_language || 'unknown');
      setGeneralAdvice(rx.general_advice || '');
      setFollowUpDate(rx.follow_up_date || '');
      setAllergyWarnings(data.allergyWarnings || []);
      setSafetyNotice(data.safetyNotice || '');
      setHasUnsavedChanges(false);

      // Load patient medical history
      loadPatientMedicalHistory(data.patient.id, rx.hospital_id, requestSession);

      // 4. Restore medicine items with missingFields & needsReview state
      const restoredItems = (data.items || []).map((it) => {
        const missing = [];
        if (!it.medicine_name?.trim()) missing.push('name');
        if (!it.dosage?.trim()) missing.push('dosage');
        if (!it.frequency?.trim()) missing.push('frequency');
        if (!it.duration?.trim()) missing.push('duration');
        return {
          ...it,
          needsReview: missing.length > 0,
          missingFields: missing
        };
      });
      setMedicineItems(restoredItems);

      setActionMessage({
        text: `Resumed draft ${rx.prescription_number}. You can complete missing fields, edit items, or approve.`,
        type: 'info'
      });
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (err) {
      alert('Error loading draft for editing');
    }
  }

  const selectedHospital = affiliations.find((a) => a.hospital_id === selectedHospitalId) || affiliations[0];

  return (
    <div className="min-h-screen bg-slate-50 text-slate-800">
      {/* Top Navbar */}
      <header className="border-b border-slate-200 bg-white shadow-sm">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-blue-600 text-lg font-bold text-white">
              ✚
            </span>
            <div>
              <h1 className="text-lg font-bold text-slate-900 leading-tight">MediScribe AI</h1>
              <p className="text-xs text-slate-500">Doctor Clinical Workspace</p>
            </div>
          </div>

          <div className="flex items-center gap-4">
            <div className="text-right hidden sm:block">
              <div className="text-sm font-semibold text-slate-900">{user.full_name}</div>
              <div className="text-xs text-slate-500">{user.email}</div>
            </div>
            <button
              onClick={handleDoctorLogout}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 shadow-sm transition hover:bg-slate-100"
            >
              Log Out
            </button>
          </div>
        </div>
      </header>

      {/* Main Container */}
      <main className={`mx-auto w-full px-4 py-6 sm:px-6 space-y-6 ${
        activeConsultation
          ? `max-w-screen-2xl ${showNotesPanel ? 'lg:pr-[22rem]' : ''}`
          : 'max-w-6xl'
      }`}>
        {/* Doctor & Hospital Context Bar */}
        <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-xl font-bold text-slate-900">{user.full_name}</h2>
                <span
                  className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                    isVerified ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'
                  }`}
                >
                  {isVerified ? '● Verified Doctor (Demo)' : '● Pending Verification'}
                </span>
              </div>
              <p className="text-xs text-slate-500 mt-1">
                {profile?.qualification || 'MBBS'} · {profile?.specialization || 'General Medicine'} · Council Reg: <span className="font-mono text-slate-700">{profile?.medical_reg_number}</span>
              </p>
            </div>

            {/* Hospital Context Switcher */}
            <div className="flex items-center gap-2">
              <label className="text-xs font-semibold text-slate-600">Active Hospital:</label>
              <select
                value={selectedHospitalId}
                onChange={(e) => {
                  const nextHospitalId = e.target.value;
                  if (nextHospitalId === selectedHospitalId) return;
                  if (activeConsultation && hasUnsavedChanges) {
                    const discard = window.confirm(
                      'You have unsaved changes in the active consultation. Switch hospital and discard unsaved edits?'
                    );
                    if (!discard) return;
                  }
                  resetConsultationWorkspace();
                  setPatients([]);
                  setHistory([]);
                  setPatientSearchQuery('');
                  setSelectedHospitalId(nextHospitalId);
                }}
                className="rounded-lg border border-slate-300 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-800 outline-none focus:border-blue-500"
              >
                {affiliations.map((aff) => (
                  <option key={aff.id} value={aff.hospital_id}>
                    {aff.hospital_name} ({aff.city})
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => setSpeechSettingsOpen((open) => !open)}
                aria-expanded={speechSettingsOpen}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                Speech &amp; API Settings
              </button>
              {isVerified && (
                <span
                  role="status"
                  className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-semibold ${
                    wakeStandbyState === 'listening'
                      ? 'bg-teal-50 text-teal-800 border border-teal-200'
                      : wakeStandbyState === 'paused_for_recording'
                        ? 'bg-indigo-50 text-indigo-800 border border-indigo-200'
                        : 'bg-slate-100 text-slate-600 border border-slate-200'
                  }`}
                >
                  <span
                    className={`h-2 w-2 rounded-full ${
                      wakeStandbyState === 'listening'
                        ? 'animate-pulse bg-teal-600'
                        : wakeStandbyState === 'paused_for_recording'
                          ? 'animate-pulse bg-indigo-600'
                          : 'bg-slate-400'
                    }`}
                    aria-hidden="true"
                  />
                  {wakeStandbyState === 'listening'
                    ? 'Wake-Word Standby ("MediScribe")'
                    : wakeStandbyState === 'starting'
                      ? 'Wake-Word Starting…'
                    : wakeStandbyState === 'paused_for_recording'
                      ? 'Voice Commands Active'
                      : wakeStandbyState === 'denied'
                        ? 'Wake-Word Mic Denied'
                        : 'Wake-Word Off'}
                  {wakeWordPref === 'true' ? (
                    <button
                      type="button"
                      onClick={() => setWakeWordPreference('false')}
                      className="ml-1 underline hover:opacity-80"
                    >
                      Disable
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={enableWakeWordWithPermission}
                      className="ml-1 underline hover:opacity-80"
                    >
                      Enable
                    </button>
                  )}
                </span>
              )}
            </div>
          </div>
        </div>

        {/* First-time Wake-Word Setup Prompt */}
        {isVerified && localKwsAvailable && wakeWordPref === null && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-teal-200 bg-teal-50 p-4 text-xs text-teal-900">
            <div>
              <strong>Hands-Free "MediScribe" Wake-Word Setup:</strong> Grant microphone access once to keep local wake-word standby active across logins. Saying "MediScribe" automatically starts recording during an active consultation.
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={enableWakeWordWithPermission}
                className="rounded-lg bg-teal-700 px-3 py-1.5 font-semibold text-white hover:bg-teal-800"
              >
                Allow Wake Word &amp; Microphone
              </button>
              <button
                type="button"
                onClick={() => setWakeWordPreference('false')}
                className="rounded-lg border border-teal-300 bg-white px-3 py-1.5 font-semibold text-teal-800 hover:bg-teal-100"
              >
                Not Now
              </button>
            </div>
          </div>
        )}

        {/* Wake-word prompt when triggered without an active patient consultation */}
        {wakeWordPrompt && (
          <div className="flex items-center justify-between gap-3 rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs font-medium text-amber-950" role="alert">
            <span>🎙️ {wakeWordPrompt}</span>
            <button
              type="button"
              onClick={() => setWakeWordPrompt('')}
              className="rounded px-2 py-1 font-semibold hover:bg-amber-200"
            >
              Dismiss
            </button>
          </div>
        )}

        {speechSettingsOpen && (
          <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm" aria-label="Speech and API settings">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-bold text-slate-900">Speech &amp; API Settings</h3>
                <p className="mt-1 text-[11px] text-slate-600">
                  Doctor preferences and provider consent persist across consultations. Gemini consent remains consultation-specific.
                </p>
              </div>
              <div className="text-xs" role="status" aria-live="polite">
                {speechSettingsStatus === 'saving' ? 'Saving preferences…' :
                  speechSettingsStatus === 'saved' ? 'Preferences saved' :
                    speechSettingsStatus === 'error' ? 'Could not save preferences' : ''}
              </div>
            </div>

            <div className="mt-4 grid gap-3 md:grid-cols-3">
              <label className="text-xs font-semibold text-slate-700">Appearance
                <select value={appearance} onChange={event => setAppearance(event.target.value)} className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-xs">
                  <option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option>
                </select>
              </label>
              <label className="text-xs font-semibold text-slate-700">
                Dictation method
                <select
                  value={speechPreferences.provider}
                  onChange={(event) => handleSpeechPreferencesChange({ ...speechPreferences, provider: event.target.value })}
                  className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-xs"
                >
                  <option value="auto">Automatic (recommended)</option>
                  <option value="browser" disabled={!browserSpeechSupported || speechProviderStatus?.browser?.enabled !== true}>
                    Browser speech recognition{!browserSpeechSupported ? ' (unsupported)' : speechProviderStatus?.browser?.enabled !== true ? ' (disabled)' : ''}
                  </option>
                  <option value="sarvam" disabled={speechProviderStatus?.sarvam?.enabled !== true || speechProviderStatus?.sarvam?.configured !== true}>
                    Sarvam AI{speechProviderStatus?.sarvam?.enabled !== true ? ' (disabled)' : speechProviderStatus?.sarvam?.configured !== true ? ' (not configured)' : ''}
                  </option>
                  <option value="manual">Manual / pasted transcript</option>
                </select>
              </label>

              <label className="text-xs font-semibold text-slate-700">
                Spoken language
                <select
                  value={speechPreferences.language}
                  onChange={(event) => handleSpeechPreferencesChange({ ...speechPreferences, language: event.target.value })}
                  className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-xs"
                >
                  <option value="unknown">Automatic language detection (Sarvam)</option>
                  <option value="en-IN">English (India)</option>
                  <option value="hi-IN">Hindi (India)</option>
                  <option value="kn-IN">Kannada (India)</option>
                </select>
              </label>

              <label className="text-xs font-semibold text-slate-700">
                Sarvam transcription mode
                <select
                  value={speechPreferences.transcriptionMode}
                  onChange={(event) => handleSpeechPreferencesChange({ ...speechPreferences, transcriptionMode: event.target.value })}
                  disabled={speechPreferences.provider !== 'sarvam'}
                  className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-xs disabled:bg-slate-100"
                >
                  <option value="transcribe">Original-language transcription</option>
                  <option value="codemix">Code-mixed text</option>
                  <option value="verbatim">Verbatim (word-for-word)</option>
                </select>
              </label>
            </div>

            <div className="mt-4 grid gap-2 md:grid-cols-2">
              <label className="flex items-start gap-2 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700">
                <input
                  type="checkbox"
                  checked={speechPreferences.providerConsents.sarvam}
                  onChange={(event) => handleSpeechPreferencesChange({
                    ...speechPreferences,
                    providerConsents: { ...speechPreferences.providerConsents, sarvam: event.target.checked }
                  })}
                  className="mt-0.5"
                />
                <span>Consent to send synthetic consultation audio to Sarvam for transcription across consultations until revoked. No raw audio is saved.</span>
              </label>
              <label className="flex items-start gap-2 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700">
                <input
                  type="checkbox"
                  checked={speechPreferences.providerConsents.browser}
                  onChange={(event) => handleSpeechPreferencesChange({
                    ...speechPreferences,
                    providerConsents: { ...speechPreferences.providerConsents, browser: event.target.checked }
                  })}
                  className="mt-0.5"
                />
                <span>Consent to browser speech recognition processing for this clinician across consultations until revoked.</span>
              </label>
            </div>

            {activeConsultation ? (
              <label className="mt-3 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
                <input
                  type="checkbox"
                  checked={contextConsent === activeConsultation.id}
                  onChange={(event) => handleGeminiConsentChange(event.target.checked)}
                  disabled={extracting}
                  className="mt-0.5"
                />
                <span>Allow Gemini context and intent analysis for this consultation only (synthetic transcript content without identifiers). This consent is not carried to another consultation and can be revoked here.</span>
              </label>
            ) : (
              <p className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
                Gemini remains off until consent is granted separately during an active consultation.
              </p>
            )}

            {speechSettingsError && (
              <p className="mt-3 text-xs font-medium text-red-700" role="alert">{speechSettingsError}</p>
            )}
          </section>
        )}

        {/* Verification Warning if unverified */}
        {!isVerified && (
          <div className="rounded-xl bg-amber-50 border border-amber-200 p-4 text-xs text-amber-800">
            ⚠️ <strong>Doctor Verification Required:</strong> Your account is currently pending manual demonstration verification by a hospital administrator. Clinical actions (starting consultations, drafting, and approving prescriptions) are disabled until approved.
          </div>
        )}

        {/* Consultation Workspace (When Active) */}
        {activeConsultation && selectedPatient ? (
          <div className="space-y-6">
            {/* Consultation Header Banner */}
            <div className="rounded-xl border border-blue-200 bg-blue-50/50 p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 shadow-sm">
              <div>
                <span className="text-[11px] font-bold text-blue-700 uppercase tracking-wider">Active Clinical Consultation</span>
                <h3 className="text-lg font-bold text-slate-900 mt-0.5">
                  Patient: {selectedPatient.full_name} <span className="font-mono text-sm text-slate-600">({selectedPatient.patient_code})</span>
                </h3>
                <div className="text-xs text-slate-600 mt-0.5 flex flex-wrap gap-3">
                  <span>DOB: {selectedPatient.date_of_birth}</span>
                  <span>Gender: {selectedPatient.gender}</span>
                  <span>Blood: {selectedPatient.blood_group || 'N/A'}</span>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <button
                  onClick={() => {
                    const promptText = hasUnsavedChanges
                      ? 'Leave consultation? You have unsaved edits that will be lost.'
                      : 'Close this consultation workspace?';
                    if (window.confirm(promptText)) {
                      resetConsultationWorkspace();
                    }
                  }}
                  className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100"
                >
                  Close Workspace
                </button>
              </div>
            </div>

            {/* Patient Allergy Alert Banner */}
            {selectedPatient.allergies_json && selectedPatient.allergies_json !== '[]' && (
              <div className="rounded-xl bg-red-50 border border-red-200 p-4 text-xs text-red-900 flex items-start gap-3">
                <span className="text-lg">⚠️</span>
                <div>
                  <strong className="font-bold">Recorded Patient Allergies: </strong>
                  <span>{readableList(selectedPatient.allergies_json)}</span>
                  <p className="mt-0.5 text-red-700 text-[11px]">
                    Prescription extraction cross-checks against these documented allergies.
                  </p>
                </div>
              </div>
            )}

            {/* Full-width prescription workspace with a floating consultation note */}
            <div className="space-y-6">
              <div className="space-y-5">
            {/* Conservative Allergy Warning Box from Extraction / Save / Approval */}
            {allergyWarnings.length > 0 && (
              <div className="rounded-xl bg-amber-50 border-2 border-amber-400 p-4 text-xs text-amber-950 space-y-1">
                <div className="font-bold text-amber-900 flex items-center gap-1.5">
                  <span>🛑</span> Clinical Record Warning — Doctor Review Required:
                </div>
                {allergyWarnings.map((w, idx) => (
                  <div key={idx} className="font-medium">
                    • {w.warning}
                  </div>
                ))}
                <div className="text-[11px] text-amber-800 pt-1 italic">
                  {safetyNotice || 'Warning is derived only from recorded patient allergies and the limited reference catalog. Absence or presence of warnings does not substitute for independent clinical judgment.'}
                </div>
              </div>
            )}

            {clinicalExtraction?.patientIdentity?.mismatch && (
              <div className="rounded-lg border border-red-300 bg-red-50 p-3 text-xs text-red-950" role="alert">
                <strong>Patient identity differs from the dictated name.</strong>
                <span className="ml-1">
                  Selected: {clinicalExtraction.patientIdentity.selectedPatient?.fullName || 'not selected'}; stated: {clinicalExtraction.patientIdentity.mismatches.map((item) => item.value).join(', ')}.
                </span>
                {extractionReview.identityMismatchAcknowledged ? (
                  <span className="ml-2 font-semibold">Selected patient retained and acknowledged.</span>
                ) : (
                  <button
                    type="button"
                    onClick={handleAcknowledgePatientIdentity}
                    className="ml-2 rounded border border-red-400 bg-white px-2 py-1 font-semibold"
                  >
                    Confirm selected patient; keep identity unchanged
                  </button>
                )}
              </div>
            )}

            {clinicalExtraction?.reportedAllergies?.length > 0 && (
              <div className="rounded-lg border border-orange-300 bg-orange-50 p-3 text-xs text-orange-950">
                <strong>Dictated allergy statements — not verified profile data</strong>
                <ul className="mt-2 space-y-1">
                  {clinicalExtraction.reportedAllergies.map((allergy, index) => (
                    <li key={`${allergy.evidence.start}:${index}`} className="flex flex-wrap items-center gap-2">
                      <span>
                        {allergy.status === 'explicitly_denied' ? 'Denied: ' : 'Reported: '}
                        {allergy.value} — “{allergy.evidence.text}”
                      </span>
                      {reviewedAllergies.includes(index) ? (
                        <span className="font-semibold text-emerald-800">Reviewed for this consultation</span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => handleReviewReportedAllergy(index, allergy)}
                          className="rounded border border-orange-400 bg-white px-2 py-1 font-semibold"
                        >
                          Record as consultation report only
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* Voice Dictation Component (Settings & Consent tucked in ⚙️) */}
            <VoiceDictation
              key={activeConsultation.id}
              transcript={transcript}
              transcriptOrigin={transcriptOrigin}
              speechLanguage={speechLanguage}
              speechPreferences={speechPreferences}
              onSpeechPreferencesChange={handleSpeechPreferencesChange}
              onOpenSpeechSettings={() => setSpeechSettingsOpen(true)}
              onTranscriptChange={handleTranscriptChange}
              onSpeechLanguageChange={setSpeechLanguage}
              onExtract={handleExtractFromTranscript}
              extracting={extracting}
              patientId={selectedPatient.id}
              consultationId={activeConsultation.id}
              hospitalId={activeConsultation.hospital_id || selectedHospitalId}
              geminiConsent={contextConsent === activeConsultation.id}
              localKwsAudioContext={wakeAudioContextRef.current}
              voiceCommandsEnabled={wakeWordPref === 'true'}
              wakeAutoStartCount={wakeAutoStartCount}
              onRecordingStateChange={setIsDictationCapturing}
            />

            {clinicalExtraction && clinicalExtraction.originalTranscript !== transcript ?
              <p role="alert" className="rounded bg-amber-100 p-3 text-xs font-medium">Transcript changed. Re-analyze before approving.</p> :
              clinicalExtraction && <section role="status" className="rounded-lg bg-blue-50 px-3 py-2 text-xs text-slate-700">
                {clinicalExtraction.elapsedMs != null && <span>Analysis: {(clinicalExtraction.elapsedMs / 1000).toFixed(2)}s · </span>}
                {!clinicalExtraction.context ? 'Local analysis only (Gemini off in Settings).' :
                clinicalExtraction.context.status === 'pending' ?
                  'Local draft ready; Gemini context review is processing.' :
                clinicalExtraction.context.status === 'review' ?
                  <span>Gemini context active ({clinicalExtraction.context.suggestions.length} classified span(s) reconciled).</span>
                  : clinicalExtraction.context.status === 'local' ?
                    <span>Local extraction only (Gemini context was not requested).</span>
                    : <span>Local extraction retained; Gemini fallback: {(clinicalExtraction.context.reason || 'unavailable').replaceAll('_',' ')}.</span>}
              </section>}
            {/* Prescription Draft Editor */}
            <div className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-base font-bold text-slate-900">℞ Structured Prescription Draft</h3>
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-xs font-bold ${
                      prescriptionDraft?.status === 'approved'
                        ? 'bg-emerald-100 text-emerald-800'
                        : 'bg-amber-100 text-amber-800'
                    }`}
                  >
                    {prescriptionDraft?.status === 'approved'
                      ? '● Approved & Locked'
                      : '● Draft (Requires Doctor Sign-Off)'}
                  </span>
                  {prescriptionDraft?.status !== 'approved' && (
                    <span
                      role="status"
                      className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                        autoSaveStatus === 'saving'
                          ? 'bg-blue-50 text-blue-700'
                          : autoSaveStatus === 'error'
                            ? 'bg-red-50 text-red-700'
                            : autoSaveStatus === 'saved' && !hasUnsavedChanges
                              ? 'bg-emerald-50 text-emerald-700'
                              : hasUnsavedChanges
                                ? 'bg-amber-50 text-amber-700'
                                : 'bg-slate-100 text-slate-500'
                      }`}
                    >
                      {autoSaveStatus === 'saving'
                        ? 'Saving draft...'
                        : autoSaveStatus === 'error'
                          ? `Save failed: ${autoSaveError || 'retry'}`
                          : autoSaveStatus === 'saved' && !hasUnsavedChanges
                            ? `Saved ${lastSavedAt}`
                            : hasUnsavedChanges
                              ? 'Unsaved changes'
                              : 'Ready'}
                    </span>
                  )}
                </div>

                {prescriptionDraft?.status !== 'approved' && (
                  <button
                    type="button"
                    onClick={handleAddMedicineRow}
                    className="rounded-lg border border-blue-600 bg-blue-50 px-3 py-1.5 text-xs font-semibold text-blue-700 hover:bg-blue-100 transition"
                  >
                    + Add Medicine Item
                  </button>
                )}
              </div>

              {actionMessage.text && (
                <div
                  className={`rounded-lg p-3 text-xs ${
                    actionMessage.type === 'success'
                      ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                      : actionMessage.type === 'error'
                      ? 'bg-red-50 text-red-800 border border-red-200'
                      : 'bg-blue-50 text-blue-800 border border-blue-200'
                  }`}
                >
                  {actionMessage.text}
                </div>
              )}

              {clinicalExtraction?.issues?.length > 0 && (
                <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-950">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span>
                      Review transcript flags; unresolved mentions are not prescriptions.
                      {' '}{clinicalExtraction.issues.length} flagged item(s).
                    </span>
                    {extractionReview.unresolvedIssues.includes('clinical_extraction_issues') ? (
                      <button
                        type="button"
                        onClick={handleReviewExtractionIssues}
                        className="rounded border border-amber-500 bg-white px-2 py-1 font-semibold"
                      >
                        I reviewed these flags
                      </button>
                    ) : (
                      <span className="font-semibold text-emerald-800">Flags reviewed</span>
                    )}
                  </div>
                  <ul className="mt-1 flex flex-wrap gap-x-3 gap-y-1">
                    {clinicalExtraction.issues.map((issue, index) => (
                      <li key={`${issue.code}:${issue.medicineKey || issue.field || ''}:${index}`}>
                        {String(issue.code || 'review_required').replaceAll('_', ' ')}
                        {issue.evidence?.text ? ` — “${issue.evidence.text}”` : ''}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {(medicineCatalogStatusError || medicineCatalogStatus) && (
                <div
                  className={`rounded-md border px-3 py-2 text-xs ${
                    medicineCatalogStatusError ||
                    medicineCatalogStatus?.status !== 'ready' ||
                    medicineCatalogStatus?.matcherStatus === 'unavailable'
                      ? 'border-amber-200 bg-amber-50 text-amber-900'
                      : 'border-blue-200 bg-blue-50 text-blue-900'
                  }`}
                  role="status"
                  aria-live="polite"
                >
                  {medicineCatalogStatusError
                    ? medicineCatalogStatusError
                    : medicineCatalogStatus.matcherStatus === 'unavailable'
                      ? 'Medicine search is unavailable. Manual medicine entry remains available.'
                      : medicineCatalogStatus.status === 'ready'
                        ? `Terminology catalog ready (${medicineCatalogStatus.termCount.toLocaleString()} terms, ${medicineCatalogStatus.sourceVersion}). ${
                          medicineCatalogStatus.matcherStatus === 'ready'
                            ? 'Search index ready.'
                            : 'Search index initializes when you search.'
                        }`
                        : medicineCatalogStatus.status === 'degraded'
                          ? 'Terminology catalog is incomplete or out of date. Existing entries and legacy references remain available; verify medicine names manually.'
                          : 'Full terminology catalog is unavailable. Legacy references and manual medicine entry remain available.'}
                </div>
              )}

              {/* Medicine Table / Rows */}
              <div className="overflow-x-auto">
                <table className="w-full min-w-[1440px] text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-500 bg-slate-50">
                      <th className="py-2 px-3 font-semibold w-10">#</th>
                      <th className="py-2 px-3 font-semibold">Medicine Name</th>
                      <th className="py-2 px-3 font-semibold w-24">Strength</th>
                      <th className="py-2 px-3 font-semibold w-28">Dosage</th>
                      <th className="py-2 px-3 font-semibold w-36">Frequency</th>
                      <th className="py-2 px-3 font-semibold w-24">Duration</th>
                      <th className="py-2 px-3 font-semibold">Instructions</th>
                      <th className="py-2 px-3 font-semibold w-24 text-center">Review Status</th>
                      {prescriptionDraft?.status !== 'approved' && (
                        <th className="py-2 px-3 font-semibold w-12 text-center">Action</th>
                      )}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {medicineItems.length === 0 ? (
                      <tr>
                        <td colSpan={9} className="py-8 text-center text-slate-400">
                          No medicines added yet. Speak into the microphone above or click "+ Add Medicine Item".
                        </td>
                      </tr>
                    ) : (
                      medicineItems.map((item, idx) => {
                        const isMissingAny = !item.medicine_name?.trim() || !item.dosage?.trim() || !item.frequency?.trim() || !item.duration?.trim();
                        const isApproved = prescriptionDraft?.status === 'approved';
                        const isProposed = item.review_status === 'proposed' && !isApproved;
                        const itemEvidence = readItemEvidence(item);
                        const sourceExtractionItem = clinicalExtraction?.medicines?.find((proposal) =>
                          proposal.key === itemEvidence.sourceMedicineKey
                        );
                        const needsReview = !isApproved && (item.needsReview || isMissingAny || isProposed);
                        const missingList = item.missingFields?.length > 0 ? item.missingFields : [
                          !item.medicine_name?.trim() ? 'name' : null,
                          !item.dosage?.trim() ? 'dosage' : null,
                          !item.frequency?.trim() ? 'frequency' : null,
                          !item.duration?.trim() ? 'duration' : null
                        ].filter(Boolean);

                        return (
                          <tr key={item.id || item._uiKey || idx} className={`hover:bg-slate-50/50 ${needsReview ? 'bg-amber-50/30' : ''}`}>
                            <td className="py-2 px-3 font-mono text-slate-400">{idx + 1}</td>
                            <td className="py-2 px-2">
                              <MedicineAutocomplete
                                label={`Medicine name for item ${idx + 1}`}
                                value={item.medicine_name || ''}
                                onChange={(value) => handleUpdateMedicineItem(idx, 'medicine_name', value)}
                                onSelect={(candidate, selectedName) => handleSelectMedicine(idx, candidate, selectedName)}
                                onCatalogStatus={setMedicineCatalogStatus}
                                disabled={prescriptionDraft?.status === 'approved'}
                              />
                              {!isApproved && sourceExtractionItem?.resolution?.candidates?.length > 0 && (
                                <div className="mt-1 flex flex-wrap gap-1">
                                  <span className="w-full text-[10px] text-slate-500">Possible catalog matches:</span>
                                  {sourceExtractionItem.resolution.candidates.slice(0, 5).map((candidate) => (
                                    <button
                                      key={candidate.terminologyId || candidate.legacyMedicineId || candidate.canonicalName}
                                      type="button"
                                      onClick={() => handleSelectMedicine(idx, candidate, candidate.canonicalName)}
                                      disabled={prescriptionDraft?.status === 'approved'}
                                      className={`rounded border px-1.5 py-0.5 text-[10px] disabled:opacity-50 ${
                                        item.medicine_name === candidate.canonicalName
                                          ? 'border-indigo-500 bg-indigo-50 font-semibold text-indigo-900'
                                          : 'border-slate-300 bg-white text-slate-700'
                                      }`}
                                    >
                                      {candidate.canonicalName}
                                    </button>
                                  ))}
                                </div>
                              )}
                              {!isApproved && sourceExtractionItem?.requiresMedicineSelection &&
                                item.medicine_name === itemEvidence.originalName &&
                                !itemEvidence.originalNameAccepted &&
                                !itemEvidence.stale && (
                                  <button
                                    type="button"
                                    onClick={() => handleKeepOriginalMedicineName(idx)}
                                    disabled={prescriptionDraft?.status === 'approved'}
                                    className="mt-1 rounded border border-amber-400 bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-900 disabled:opacity-50"
                                  >
                                    Keep dictated name for clinician review
                                  </button>
                                )}
                              {!isApproved && itemEvidence.unresolvedIssues?.includes('medicine_name_unresolved') && (
                                <p className="mt-1 text-[10px] font-semibold text-amber-800">
                                  Select a medicine candidate or confirm the dictated name for clinician review.
                                </p>
                              )}
                              {!isApproved && ['directions','context_and_directions'].includes(sourceExtractionItem?.intentSource) && (
                                <p className="mt-1 text-[11px] font-semibold text-amber-800">
                                  {sourceExtractionItem.intentSource === 'context_and_directions' ? 'Gemini and directions' : 'Directions'} suggest a new prescription. Verify or remove.
                                </p>
                              )}
                              {!isApproved && itemEvidence.stale && (
                                <p className="mt-1 text-[10px] font-semibold text-red-700">
                                  Dictation changed; verify or remove this older suggestion.
                                </p>
                              )}
                              {sourceExtractionItem?.evidence?.length > 0 && (
                                <details className="mt-1 text-[10px] text-slate-500">
                                  <summary className="cursor-pointer">Transcript evidence</summary>
                                  <p className="mt-1">
                                    {sourceExtractionItem.evidence.map((entry) => `“${entry.text}”`).join(' · ')}
                                  </p>
                                </details>
                              )}
                            </td>
                            <td className="py-2 px-2">
                              <input
                                type="text"
                                value={item.strength || ''}
                                onChange={(e) => handleUpdateMedicineItem(idx, 'strength', e.target.value)}
                                disabled={prescriptionDraft?.status === 'approved'}
                                placeholder="e.g. 650 mg"
                                className="min-w-[100px] w-full rounded border border-slate-200 p-2 text-sm text-slate-800 outline-none focus:border-blue-500"
                              />
                              {extractionFieldNotice(itemEvidence.fieldEvidence?.strength) && (
                                <span className="text-[10px] text-amber-700">{extractionFieldNotice(itemEvidence.fieldEvidence?.strength)}</span>
                              )}
                            </td>
                            <td className="py-2 px-2">
                              <input
                                type="text"
                                value={item.dosage || ''}
                                onChange={(e) => handleUpdateMedicineItem(idx, 'dosage', e.target.value)}
                                disabled={prescriptionDraft?.status === 'approved'}
                                placeholder="e.g. 1 tablet"
                                className={`min-w-[110px] w-full rounded border p-2 text-sm text-slate-800 outline-none focus:border-blue-500 ${!item.dosage?.trim() ? 'border-amber-300 bg-amber-50/40' : 'border-slate-200'}`}
                              />
                              {extractionFieldNotice(itemEvidence.fieldEvidence?.dosage) && (
                                <span className="text-[10px] text-amber-700">{extractionFieldNotice(itemEvidence.fieldEvidence?.dosage)}</span>
                              )}
                            </td>
                            <td className="py-2 px-2">
                              <input
                                type="text"
                                value={item.frequency || ''}
                                onChange={(e) => handleUpdateMedicineItem(idx, 'frequency', e.target.value)}
                                disabled={prescriptionDraft?.status === 'approved'}
                                placeholder="e.g. Twice daily (1-0-1)"
                                className={`min-w-[150px] w-full rounded border p-2 text-sm text-slate-800 outline-none focus:border-blue-500 ${!item.frequency?.trim() ? 'border-amber-300 bg-amber-50/40' : 'border-slate-200'}`}
                              />
                              {extractionFieldNotice(itemEvidence.fieldEvidence?.frequency) && (
                                <span className="text-[10px] text-amber-700">{extractionFieldNotice(itemEvidence.fieldEvidence?.frequency)}</span>
                              )}
                            </td>
                            <td className="py-2 px-2">
                              <input
                                type="text"
                                value={item.duration || ''}
                                onChange={(e) => handleUpdateMedicineItem(idx, 'duration', e.target.value)}
                                disabled={prescriptionDraft?.status === 'approved'}
                                placeholder="e.g. 3 days"
                                className={`min-w-[100px] w-full rounded border p-2 text-sm text-slate-800 outline-none focus:border-blue-500 ${!item.duration?.trim() ? 'border-amber-300 bg-amber-50/40' : 'border-slate-200'}`}
                              />
                              {extractionFieldNotice(itemEvidence.fieldEvidence?.duration) && (
                                <span className="text-[10px] text-amber-700">{extractionFieldNotice(itemEvidence.fieldEvidence?.duration)}</span>
                              )}
                            </td>
                            <td className="py-2 px-2">
                              <input
                                type="text"
                                value={item.instructions || ''}
                                onChange={(e) => handleUpdateMedicineItem(idx, 'instructions', e.target.value)}
                                disabled={prescriptionDraft?.status === 'approved'}
                                placeholder="e.g. After food"
                                className="min-w-[150px] w-full rounded border border-slate-200 p-2 text-sm text-slate-800 outline-none focus:border-blue-500"
                              />
                              {extractionFieldNotice(itemEvidence.fieldEvidence?.instructions) && (
                                <span className="text-[10px] text-amber-700">{extractionFieldNotice(itemEvidence.fieldEvidence?.instructions)}</span>
                              )}
                            </td>
                            <td className="py-2 px-2 text-center">
                              {isApproved ? (
                                <span className="inline-flex items-center rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-semibold text-emerald-800">
                                  ✓ Clinician approved
                                </span>
                              ) : isProposed ? (
                                <span
                                  className="inline-flex items-center rounded-full bg-indigo-100 px-2 py-0.5 text-[10px] font-semibold text-indigo-900"
                                  title="Extraction suggestion is not yet clinician-confirmed"
                                >
                                  Draft suggestion — review at approval
                                </span>
                              ) : needsReview ? (
                                <span
                                  className="inline-flex items-center rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-800"
                                  title={`Missing: ${missingList.join(', ')}`}
                                >
                                  ⚠️ Needs Review
                                </span>
                              ) : (
                                <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                                  item.review_status === 'confirmed'
                                    ? 'bg-emerald-100 text-emerald-800'
                                    : 'bg-slate-100 text-slate-700'
                                }`}>
                                  {item.review_status === 'confirmed' ? '✓ Clinician confirmed' : 'Manual entry'}
                                </span>
                              )}
                            </td>
                            {prescriptionDraft?.status !== 'approved' && (
                              <td className="py-2 px-2 text-center">
                                <button
                                  type="button"
                                  onClick={() => handleRemoveMedicineItem(idx)}
                                  className="text-red-500 hover:text-red-700 font-bold text-sm px-1.5"
                                  title="Remove item"
                                >
                                  ✕
                                </button>
                              </td>
                            )}
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>

              <div className="grid gap-3 border-t border-slate-100 pt-4 md:grid-cols-2">
                <label className="block text-xs font-semibold text-slate-700">
                  General Advice / Diet Instructions
                  <textarea
                    rows={2}
                    value={generalAdvice}
                    onChange={(event) => handleUpdateTopLevelField('general_advice', event.target.value, setGeneralAdvice)}
                    disabled={prescriptionDraft?.status === 'approved'}
                    placeholder="Clinician-directed advice only"
                    className="mt-1 w-full resize-y rounded border border-slate-200 p-2 text-sm font-normal text-slate-800 outline-none focus:border-blue-500 disabled:opacity-60"
                  />
                </label>

                <label className="block text-xs font-semibold text-slate-700">
                  Follow-up Date
                  <input
                    type="date"
                    value={followUpDate}
                    onChange={(event) => handleUpdateTopLevelField('follow_up_date', event.target.value, setFollowUpDate)}
                    disabled={prescriptionDraft?.status === 'approved'}
                    className="mt-1 w-full rounded border border-slate-200 p-2 text-sm font-normal text-slate-800 outline-none focus:border-blue-500 disabled:opacity-60"
                  />
                </label>
              </div>

              {/* Action Buttons */}
              <div className="flex flex-wrap items-center justify-between gap-3 pt-4 border-t border-slate-200">
                <div className="text-xs text-slate-500 italic">
                  * All fields must be verified by the doctor before approval.
                </div>

                <div className="flex items-center gap-3">
                  {prescriptionDraft?.status !== 'approved' && (
                    <>
                      <button
                        type="button"
                        onClick={handleSaveDraft}
                        disabled={savingDraft || medicineItems.length === 0}
                        className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 shadow-sm transition hover:bg-slate-50 disabled:opacity-50"
                      >
                        {savingDraft ? 'Saving Draft...' : '💾 Save Draft'}
                      </button>

                      <button
                        type="button"
                        onClick={handleApprovePrescription}
                        disabled={approving || !prescriptionDraft}
                        className="rounded-lg bg-emerald-600 px-5 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-emerald-700 disabled:opacity-50"
                      >
                        {approving ? 'Signing...' : '✓ Approve & Digitally Sign'}
                      </button>
                    </>
                  )}

                  {prescriptionDraft?.status === 'approved' && (
                    <button
                      type="button"
                      onClick={() => handleViewPrescription(prescriptionDraft.id)}
                      className="rounded-lg bg-blue-600 px-5 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-blue-700"
                    >
                      🖨️ View &amp; Print Prescription
                    </button>
                  )}
                </div>
              </div>
            </div>
              </div>

              {showNotesPanel ? (
                <aside
                  aria-label="Consultation note"
                  className="fixed bottom-4 right-4 z-40 w-80 max-w-[calc(100vw-2rem)] overflow-hidden rounded-xl border border-amber-300 border-l-4 border-l-orange-400 bg-amber-100 shadow-xl"
                >
                  <div className="flex items-center justify-between border-b border-amber-300/80 px-3 py-2.5">
                    <div className="flex items-center gap-2">
                      <span aria-hidden="true" className="h-3.5 w-3.5 rounded-full border-2 border-red-800 bg-red-500 shadow-sm" />
                      <h3 className="text-sm font-bold text-amber-950">Consultation note</h3>
                    </div>
                    <button
                      type="button"
                      aria-expanded="true"
                      onClick={() => setShowNotesPanel(false)}
                      className="rounded px-2 py-1 text-xs font-semibold text-amber-950 hover:bg-amber-200"
                    >
                      Collapse
                    </button>
                  </div>
                  <div className="max-h-[calc(70vh-3.5rem)] space-y-3 overflow-y-auto p-3 text-xs">
                    <label className="block font-semibold text-amber-950">
                      Chief complaint
                      {clinicalExtraction?.fields?.chief_complaint?.status &&
                        !['explicit', 'corrected'].includes(clinicalExtraction.fields.chief_complaint.status) && (
                          <span className="ml-1.5 font-normal text-amber-800">
                            ({clinicalExtraction.fields.chief_complaint.status === 'missing' ? 'Not stated' : clinicalExtraction.fields.chief_complaint.status})
                          </span>
                        )}
                      <textarea
                        rows={2}
                        value={chiefComplaint}
                        onChange={(event) => handleUpdateTopLevelField('chief_complaint', event.target.value, setChiefComplaint)}
                        maxLength={1000}
                        className="mt-1 w-full resize-y rounded border border-amber-300 bg-yellow-50 p-2 font-normal text-slate-800 outline-none focus:border-amber-600"
                      />
                    </label>

                    <label className="block font-semibold text-amber-950">
                      Diagnosis (clinician confirmed)
                      {clinicalExtraction?.fields?.diagnosis?.status &&
                        !['explicit', 'corrected'].includes(clinicalExtraction.fields.diagnosis.status) && (
                          <span className="ml-1.5 font-normal text-amber-800">
                            ({clinicalExtraction.fields.diagnosis.status === 'missing' ? 'Not stated' : clinicalExtraction.fields.diagnosis.status})
                          </span>
                        )}
                      <textarea
                        rows={2}
                        value={diagnosis}
                        onChange={(event) => handleUpdateTopLevelField('diagnosis', event.target.value, setDiagnosis)}
                        maxLength={1000}
                        className="mt-1 w-full resize-y rounded border border-amber-300 bg-yellow-50 p-2 font-normal text-slate-800 outline-none focus:border-amber-600"
                      />
                    </label>

                    <label className="block font-semibold text-amber-950">
                      Clinical notes
                      <textarea
                        rows={3}
                        value={clinicalNotes}
                        onChange={(event) => handleUpdateTopLevelField('clinical_notes', event.target.value, setClinicalNotes)}
                        maxLength={20000}
                        placeholder="Auto-populated or clinician-entered observations..."
                        className="mt-1 w-full resize-y rounded border border-amber-300 bg-yellow-50 p-2 font-normal text-slate-800 outline-none focus:border-amber-600"
                      />
                    </label>

                    <label className="block font-semibold text-amber-950">
                      Reported allergies (consultation only)
                      <textarea
                        rows={2}
                        value={reportedAllergies.join('\n')}
                        onChange={(event) => {
                          setReportedAllergies(event.target.value.split('\n').map((item) => item.trim()).filter(Boolean));
                          setHasUnsavedChanges(true);
                        }}
                        maxLength={2000}
                        placeholder="One reported allergy per line"
                        className="mt-1 w-full resize-y rounded border border-amber-300 bg-yellow-50 p-2 font-normal text-slate-800 outline-none focus:border-amber-600"
                      />
                      <span className="mt-1 block font-normal text-amber-900">
                        This does not change the patient’s verified allergy profile.
                      </span>
                    </label>

                    <button
                      type="button"
                      onClick={handleSaveConsultationNotes}
                      className="w-full rounded border border-amber-400 bg-amber-200 px-3 py-2 text-xs font-semibold text-amber-950 hover:bg-amber-300"
                    >
                      Save consultation note
                    </button>

                    <section className="space-y-2 border-t border-amber-300 pt-3">
                      <div className="flex items-center justify-between">
                        <h4 className="font-semibold text-amber-950">📋 Medical History</h4>
                        <button
                          type="button"
                          onClick={() => setShowHistorySection(!showHistorySection)}
                          className="rounded px-2 py-1 font-semibold text-amber-900 hover:bg-amber-200"
                        >
                          {showHistorySection ? 'Hide ▲' : 'Show ▼'}
                        </button>
                      </div>

                      {patientHistory?.scope && (
                        <div className="flex flex-wrap gap-1.5">
                          <span className="rounded-full border border-teal-200 bg-teal-50 px-2 py-0.5 text-[10px] font-bold text-teal-800">
                            {patientHistory.scope === 'full_history'
                              ? 'Full History'
                              : patientHistory.scope === 'prescriptions_only'
                                ? 'Prescriptions Only'
                                : 'Local Records Only'}
                          </span>
                          {patientHistory?.hasActiveConsent && (
                            <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-800">
                              ✓ Cross-Hospital Consent
                            </span>
                          )}
                        </div>
                      )}

                      {showHistorySection && (
                        <div>
                          {loadingPatientHistory ? (
                            <div className="py-3 text-center text-xs text-amber-900">Loading records...</div>
                          ) : patientHistoryError ? (
                            <div className="rounded-lg border border-amber-300 bg-amber-50 p-2.5 text-[11px] text-amber-900">
                              🔒 {patientHistoryError}
                            </div>
                          ) : !patientHistory || patientHistory.prescriptions?.length === 0 ? (
                            <div className="rounded-lg border border-amber-300 bg-yellow-50 p-3 text-center text-xs text-amber-900">
                              No prior approved prescriptions found.
                            </div>
                          ) : (
                            <div className="max-h-72 space-y-2 overflow-y-auto pr-1">
                              {patientHistory.prescriptions.map((rx) => (
                                <div key={rx.id} className="space-y-1 rounded-lg border border-amber-300 bg-yellow-50/80 p-2.5 text-[11px]">
                                  <div className="flex items-center justify-between gap-1 font-semibold text-slate-800">
                                    <span className="font-mono">{rx.prescription_number}</span>
                                    <span className="text-[10px] text-slate-500">{new Date(rx.approved_at || rx.created_at).toLocaleDateString()}</span>
                                  </div>
                                  <div className="text-slate-600">{rx.hospital_name} · {rx.doctor_name}</div>
                                  <div>
                                    {rx.items?.map((it, idx) => (
                                      <div key={idx} className="text-slate-800">
                                        • {it.medicine_name} {it.strength ? `(${it.strength})` : ''} — {it.dosage || ''} {it.frequency || ''} {it.duration ? `(${it.duration})` : ''}
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </section>
                  </div>
                </aside>
              ) : (
                <button
                  type="button"
                  aria-label="Expand consultation note"
                  aria-expanded="false"
                  onClick={() => setShowNotesPanel(true)}
                  className="fixed bottom-4 right-4 z-40 flex h-16 w-16 flex-col items-center justify-center rounded-xl border border-amber-400 border-l-4 border-l-orange-400 bg-yellow-300 text-xs font-bold text-amber-950 shadow-lg transition hover:bg-yellow-200 focus:outline-none focus:ring-2 focus:ring-amber-600 focus:ring-offset-2"
                >
                  <span aria-hidden="true" className="mb-1 h-3 w-3 rounded-full border-2 border-red-800 bg-red-500 shadow-sm" />
                  Note
                </button>
              )}
            </div>
          </div>
        ) : (
          /* Normal Dashboard Flow: Appointments, Patient Selection & History */
          <div className="space-y-6">
            {/* Scheduled Appointments */}
            <div className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                <div>
                  <h3 className="text-base font-bold text-slate-900">Scheduled Appointments</h3>
                  <p className="text-xs text-slate-500">
                    Your assigned appointments at {selectedHospital?.hospital_name || 'selected hospital'}.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={loadDoctorAppointments}
                  disabled={loadingAppointments || !isVerified}
                  className="self-start rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                >
                  {loadingAppointments ? 'Refreshing...' : 'Refresh'}
                </button>
              </div>
              {loadingAppointments ? (
                <div className="py-4 text-center text-xs text-slate-400">Loading appointments...</div>
              ) : appointments.filter((appt) => appt.status === 'scheduled').length === 0 ? (
                <div className="rounded-lg bg-slate-50 p-4 text-center text-xs text-slate-500 border border-slate-200">
                  No scheduled appointments at this hospital.
                </div>
              ) : (
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {appointments
                    .filter((appt) => appt.status === 'scheduled')
                    .map((appt) => (
                      <div
                        key={appt.id}
                        className="rounded-xl border border-teal-200 bg-teal-50/40 p-4 flex flex-col justify-between"
                      >
                        <div>
                          <div className="flex items-start justify-between gap-2">
                            <h4 className="font-bold text-slate-900 text-sm">{appt.full_name}</h4>
                            <span className="font-mono text-[11px] font-semibold text-teal-800 bg-teal-100 px-2 py-0.5 rounded">
                              {appt.patient_code}
                            </span>
                          </div>
                          <p className="mt-1.5 text-xs font-medium text-slate-700">
                            {new Date(appt.scheduled_at).toLocaleString()}
                          </p>
                          {appt.allergies_json && appt.allergies_json !== '[]' && (
                            <p className="mt-1 text-[11px] font-semibold text-red-700">
                              Allergies: {readableList(appt.allergies_json)}
                            </p>
                          )}
                        </div>
                        <button
                          type="button"
                          disabled={!isVerified}
                          onClick={() => handleStartConsultation(
                            {
                              id: appt.patient_id,
                              patient_code: appt.patient_code,
                              full_name: appt.full_name,
                              phone: appt.phone,
                              date_of_birth: appt.date_of_birth,
                              gender: appt.gender,
                              blood_group: appt.blood_group,
                              allergies_json: appt.allergies_json,
                              chronic_conditions_json: appt.chronic_conditions_json,
                              primary_hospital_id: appt.primary_hospital_id
                            },
                            { appointmentId: appt.id }
                          )}
                          className="mt-3 w-full rounded-lg bg-teal-700 py-1.5 text-xs font-semibold text-white transition hover:bg-teal-800 disabled:opacity-50"
                        >
                          Start Consultation
                        </button>
                      </div>
                    ))}
                </div>
              )}
            </div>

            {/* Find & Select Patient */}
            <div className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                <div>
                  <h3 className="text-base font-bold text-slate-900">Accessible Clinic Patients</h3>
                  <p className="text-xs text-slate-500">
                    Showing patients accessible at {selectedHospital?.hospital_name || 'selected hospital'}.
                  </p>
                </div>

                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    placeholder="Search by name, code, or phone..."
                    value={patientSearchQuery}
                    onChange={(e) => setPatientSearchQuery(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && loadAccessiblePatients()}
                    className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs text-slate-800 outline-none focus:border-blue-500 w-64"
                  />
                  <button
                    onClick={() => loadAccessiblePatients()}
                    className="rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-900"
                  >
                    Search
                  </button>
                </div>
              </div>

              <details key={selectedHospitalId} className="rounded-lg bg-slate-50 p-3 text-sm">
                <summary className="cursor-pointer font-semibold text-blue-700">Register a synthetic patient</summary>
                <form onSubmit={registerPatient} className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {Object.entries({full_name:'Full name', phone:'Phone digits', date_of_birth:'Birth date', gender:'Gender', allergies:'Reported allergies (comma separated, optional)'}).map(([field,label]) =>
                    <label key={field} className="text-xs">{label}
                      <input name={field} type={field === 'date_of_birth' ? 'date' : 'text'} required={field !== 'allergies'}
                        maxLength={field === 'allergies' ? 500 : 120} className="mt-1 block w-full rounded border p-2"/>
                    </label>)}
                  <button className="self-end rounded-lg bg-blue-700 p-2 text-white">Register and show record</button>
                </form>
              </details>
              {loadingPatients ? (
                <div className="py-6 text-center text-xs text-slate-400">Loading patients...</div>
              ) : patients.length === 0 ? (
                <div className="rounded-lg bg-slate-50 p-6 text-center text-xs text-slate-500 border border-slate-200">
                  No patients found for this hospital query.
                </div>
              ) : (
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {patients.map((pat) => (
                    <div
                      key={pat.id}
                      className="rounded-xl border border-slate-200 p-4 transition hover:border-blue-400 hover:shadow-sm bg-white flex flex-col justify-between"
                    >
                      <div>
                        <div className="flex items-start justify-between">
                          <h4 className="font-bold text-slate-900 text-sm">{pat.full_name}</h4>
                          <span className="font-mono text-xs font-semibold text-slate-500 bg-slate-100 px-2 py-0.5 rounded">
                            {pat.patient_code}
                          </span>
                        </div>
                        <div className="mt-2 text-xs text-slate-600 space-y-0.5">
                          <div>DOB: {pat.date_of_birth} · {pat.gender}</div>
                          <div>Blood: <span className="font-medium">{pat.blood_group || 'N/A'}</span></div>
                          {pat.allergies_json && pat.allergies_json !== '[]' && (
                            <div className="text-red-700 font-semibold text-[11px]">
                              Allergies: {readableList(pat.allergies_json)}
                            </div>
                          )}
                        </div>
                      </div>

                      <button
                        onClick={() => handleStartConsultation(pat)}
                        disabled={!isVerified}
                        className="mt-4 w-full rounded-lg bg-blue-600 py-1.5 text-xs font-semibold text-white transition hover:bg-blue-700 disabled:opacity-50"
                      >
                        Start Consultation
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Consultation History Table */}
            <div className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm space-y-4">
              <h3 className="text-base font-bold text-slate-900">Recent Consultations at this Hospital</h3>
              {loadingHistory ? (
                <div className="py-4 text-center text-xs text-slate-400">Loading history...</div>
              ) : history.length === 0 ? (
                <div className="rounded-lg bg-slate-50 p-6 text-center text-xs text-slate-500 border border-slate-200">
                  No consultation records at this hospital yet.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr className="border-b border-slate-200 text-slate-500 bg-slate-50">
                        <th className="py-2.5 px-3 font-semibold">Date</th>
                        <th className="py-2.5 px-3 font-semibold">Patient</th>
                        <th className="py-2.5 px-3 font-semibold">Chief Complaint / Notes</th>
                        <th className="py-2.5 px-3 font-semibold">Status</th>
                        <th className="py-2.5 px-3 font-semibold">Prescription</th>
                        <th className="py-2.5 px-3 font-semibold text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {history.map((h) => (
                        <tr key={h.id} className="hover:bg-slate-50/50">
                          <td className="py-2.5 px-3 text-slate-600">
                            {new Date(h.started_at).toLocaleDateString()}
                          </td>
                          <td className="py-2.5 px-3 font-semibold text-slate-900">
                            {h.patient_name} <span className="font-mono text-slate-400 font-normal">({h.patient_code})</span>
                          </td>
                          <td className="py-2.5 px-3 text-slate-600 max-w-xs truncate">
                            {h.chief_complaint || 'General Checkup'}
                          </td>
                          <td className="py-2.5 px-3">
                            <span
                              className={`rounded px-2 py-0.5 text-[11px] font-semibold ${
                                h.status === 'completed' ? 'bg-emerald-100 text-emerald-800' : 'bg-blue-100 text-blue-800'
                              }`}
                            >
                              {h.status}
                            </span>
                          </td>
                          <td className="py-2.5 px-3">
                            {h.prescription_number ? (
                              <span className="font-mono text-[11px] font-medium text-slate-800">
                                {h.prescription_number} ({h.prescription_status})
                              </span>
                            ) : (
                              <span className="text-slate-400 italic">None</span>
                            )}
                          </td>
                          <td className="py-2.5 px-3 text-right">
                            {h.prescription_id && (
                              <div className="flex items-center justify-end gap-1.5">
                                {h.prescription_status === 'draft' ? (
                                  <>
                                    <button
                                      onClick={() => handleResumeDraft(h.prescription_id, h.id)}
                                      className="rounded bg-blue-600 px-2.5 py-1 text-xs font-semibold text-white shadow-sm transition hover:bg-blue-700"
                                      title="Reopen saved draft to edit and complete"
                                    >
                                      ✏️ Resume Draft
                                    </button>
                                    <button
                                      onClick={() => handleViewPrescription(h.prescription_id)}
                                      className="rounded border border-slate-300 bg-white px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                                      title="Preview draft"
                                    >
                                      Preview
                                    </button>
                                  </>
                                ) : (
                                  <button
                                    onClick={() => handleViewPrescription(h.prescription_id)}
                                    className="rounded border border-blue-200 bg-blue-50 px-2.5 py-1 text-xs font-semibold text-blue-700 hover:bg-blue-100"
                                  >
                                    🖨️ View/Print
                                  </button>
                                )}
                              </div>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}
      </main>

      {/* Prescription Printable Modal */}
      {printModalData && (
        <PrescriptionPrintModal
          prescriptionData={printModalData}
          onClose={() => setPrintModalData(null)}
        />
      )}
    </div>
  );
}
