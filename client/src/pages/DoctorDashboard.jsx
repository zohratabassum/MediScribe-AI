import { useState, useEffect, useRef, useCallback } from 'react';
import VoiceDictation from '../components/VoiceDictation.jsx';
import MedicineAutocomplete from '../components/MedicineAutocomplete.jsx';
import PrescriptionPrintModal from '../components/PrescriptionPrintModal.jsx';

function readableList(value) {
  if (!value) return '';
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed.filter(Boolean).join(', ');
  } catch {}
  return value;
}

export default function DoctorDashboard({ user, profile, onLogout }) {
  const isVerified = profile?.verification_status === 'verified';
  const affiliations = profile?.affiliations || [];

  // Active hospital context
  const [selectedHospitalId, setSelectedHospitalId] = useState(
    affiliations[0]?.hospital_id || ''
  );

  // Patient search state
  const [patientSearchQuery, setPatientSearchQuery] = useState('');
  const [patients, setPatients] = useState([]);
  const [loadingPatients, setLoadingPatients] = useState(false);
  const [selectedPatient, setSelectedPatient] = useState(null);

  // Active consultation state
  const [activeConsultation, setActiveConsultation] = useState(null);
  const [chiefComplaint, setChiefComplaint] = useState('');
  const [diagnosis, setDiagnosis] = useState('');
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

  function resetConsultationWorkspace() {
    workspaceSessionRef.current += 1;
    setActiveConsultation(null);
    setSelectedPatient(null);
    setPrescriptionDraft(null);
    setChiefComplaint('');
    setDiagnosis('');
    setTranscript('');
    transcriptRef.current = '';
    transcriptOriginRef.current = 'unknown';
    setTranscriptOrigin('unknown');
    setSpeechLanguage('unknown');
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
  }

  // Load patients when hospital changes
  useEffect(() => {
    if (!selectedHospitalId || !isVerified) {
      setPatients([]);
      setHistory([]);
      return;
    }
    loadAccessiblePatients();
    loadConsultationHistory();
  }, [selectedHospitalId, isVerified]);

  async function loadAccessiblePatients() {
    setLoadingPatients(true);
    try {
      const res = await fetch(
        `/api/consultations/patients?hospitalId=${selectedHospitalId}&query=${encodeURIComponent(patientSearchQuery)}`,
        { credentials: 'include' }
      );
      if (res.ok) {
        const data = await res.json();
        setPatients(data.patients || []);
      }
    } catch (_) {}
    setLoadingPatients(false);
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

  // Start new consultation
  async function handleStartConsultation(patient) {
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
      setPrescriptionDraft(null);
      setHasUnsavedChanges(false);

      // Load patient medical history (handles cross-hospital consent check)
      loadPatientMedicalHistory(patient.id, hospitalIdAtStart, requestSession);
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
    setTranscript(nextTranscript);
    setTranscriptOrigin(nextOrigin);
    setHasUnsavedChanges(true);
  }, []);

  // Extract from transcript
  async function handleExtractFromTranscript() {
    if (!transcript.trim() || !activeConsultation || !selectedPatient) return;
    const requestSession = workspaceSessionRef.current;
    setExtracting(true);
    setAllergyWarnings([]);
    try {
      const res = await fetch('/api/prescriptions/extract', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          transcript,
          patient_id: selectedPatient.id,
          hospital_id: activeConsultation.hospital_id || selectedHospitalId
        })
      });
      if (workspaceSessionRef.current !== requestSession) return;
      if (res.ok) {
        const data = await res.json();
        setMedicineItems((data.extractedItems || []).map(withMedicineRowKey));
        setAllergyWarnings(data.allergyWarnings || []);
        setSafetyNotice(data.safetyNotice || '');
        setHasUnsavedChanges(true);
        setActionMessage({
          text: `Extracted ${data.extractedItems?.length || 0} medicine suggestions. Review every field carefully.`,
          type: 'info'
        });
      } else {
        const err = await res.json().catch(() => ({}));
        setActionMessage({ text: err.error || 'Could not analyze transcript', type: 'error' });
      }
    } catch (_) {
      if (workspaceSessionRef.current === requestSession) {
        setActionMessage({ text: 'Network error analyzing transcript', type: 'error' });
      }
    }
    if (workspaceSessionRef.current === requestSession) {
      setExtracting(false);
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
    if (field === 'medicine_name' && value !== previous.medicine_name) {
      updated[index].medicine_id = null;
    }
    // Clear field from missingFields if user filled it
    if (updated[index].missingFields && value && value.trim()) {
      updated[index].missingFields = updated[index].missingFields.filter(f => f !== field);
      updated[index].needsReview = updated[index].missingFields.length > 0;
    }
    setMedicineItems(updated);
    setHasUnsavedChanges(true);
  }

  function handleSelectMedicine(index, candidate, selectedName) {
    const updated = [...medicineItems];
    updated[index] = {
      ...updated[index],
      medicine_name: selectedName,
      medicine_id: candidate.legacyMedicineId || null
    };
    setMedicineItems(updated);
    setHasUnsavedChanges(true);
  }

  function handleRemoveMedicineItem(index) {
    setMedicineItems(medicineItems.filter((_, i) => i !== index));
    setHasUnsavedChanges(true);
  }

  // Save Prescription Draft
  async function handleSaveDraft() {
    if (!activeConsultation || !selectedPatient) return;
    const requestSession = workspaceSessionRef.current;
    const hospitalIdForSave = activeConsultation.hospital_id || selectedHospitalId;
    setSavingDraft(true);
    setActionMessage({ text: '', type: '' });

    try {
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
            items: medicineItems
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
            items: medicineItems
          })
        });
      }

      if (workspaceSessionRef.current !== requestSession) return;
      const data = await res.json();
      if (!res.ok) {
        setActionMessage({ text: data.error || 'Failed to save draft', type: 'error' });
      } else {
        setPrescriptionDraft(data.prescription);
        setMedicineItems(data.items || []);
        setAllergyWarnings(data.allergyWarnings || []);
        setSafetyNotice(data.safetyNotice || '');
        setHasUnsavedChanges(false);
        setActionMessage({ text: `Draft saved successfully (${data.prescription.prescription_number})`, type: 'success' });
        loadConsultationHistory();
      }
    } catch (err) {
      if (workspaceSessionRef.current === requestSession) {
        setActionMessage({ text: 'Error saving prescription draft', type: 'error' });
      }
    }
    if (workspaceSessionRef.current === requestSession) {
      setSavingDraft(false);
    }
  }

  // Approve & Digitally Sign
  async function handleApprovePrescription() {
    if (!prescriptionDraft?.id) {
      alert('Please save the prescription draft first before approving.');
      return;
    }
    if (medicineItems.length === 0) {
      alert('Cannot approve an empty prescription. Add at least one medicine item.');
      return;
    }
    if (hasUnsavedChanges) {
      const proceedWithSaved = window.confirm(
        'You have unsaved draft edits in the editor. Please save the draft before approving, or press Cancel to return.'
      );
      if (!proceedWithSaved) return;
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
              onClick={onLogout}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 shadow-sm transition hover:bg-slate-100"
            >
              Log Out
            </button>
          </div>
        </div>
      </header>

      {/* Main Container */}
      <main className="mx-auto max-w-6xl px-4 py-6 sm:px-6 space-y-6">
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
            </div>
          </div>
        </div>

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

            {/* Patient Medical History & Cross-Hospital Consent Section */}
            <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm space-y-3">
              <div className="flex items-center justify-between border-b border-slate-100 pb-2">
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-bold text-slate-900 flex items-center gap-1.5">
                    <span>📋</span> Patient Medical &amp; Prescription History
                  </h3>
                  {patientHistory?.scope && (
                    <span className="rounded-full bg-teal-50 border border-teal-200 px-2 py-0.5 text-[10px] font-bold text-teal-800">
                      Scope: {patientHistory.scope === 'full_history'
                        ? 'Full History'
                        : patientHistory.scope === 'prescriptions_only'
                          ? 'Prescriptions Only'
                          : 'Local Hospital Records Only'}
                    </span>
                  )}
                  {patientHistory?.hasActiveConsent && (
                    <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-800">
                      ✓ Active Cross-Hospital Consent
                    </span>
                  )}
                </div>

                <button
                  type="button"
                  onClick={() => setShowHistorySection(!showHistorySection)}
                  className="text-xs font-semibold text-blue-600 hover:text-blue-800"
                >
                  {showHistorySection ? 'Hide History ▲' : 'Show History ▼'}
                </button>
              </div>

              {showHistorySection && (
                <div>
                  {loadingPatientHistory ? (
                    <div className="py-4 text-center text-xs text-slate-400">Loading patient records...</div>
                  ) : patientHistoryError ? (
                    <div className="rounded-lg bg-amber-50 border border-amber-200 p-3 text-xs text-amber-900 flex items-start gap-2">
                      <span className="text-base">🔒</span>
                      <div>
                        <strong>Cross-Hospital Consent Notice: </strong>
                        <span>{patientHistoryError}</span>
                        <p className="text-[11px] text-amber-800 mt-0.5">
                          Cross-hospital medical records remain private until the patient explicitly grants access via their Patient Portal.
                        </p>
                      </div>
                    </div>
                  ) : !patientHistory || patientHistory.prescriptions?.length === 0 ? (
                    <div className="rounded-lg bg-slate-50 p-4 text-center text-xs text-slate-500 border border-slate-200">
                      No prior approved prescriptions found for this patient.
                    </div>
                  ) : (
                    <div className="space-y-3">
                      <div className="text-xs text-slate-500">
                        {patientHistory.prescriptions.length} prior approved prescription{patientHistory.prescriptions.length === 1 ? '' : 's'} across authorized facilities:
                      </div>

                      <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
                        {patientHistory.prescriptions.map((rx) => (
                          <div
                            key={rx.id}
                            className="rounded-lg border border-slate-200 bg-slate-50/50 p-3 text-xs space-y-1.5"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-1">
                              <div>
                                <span className="font-mono font-bold text-slate-800">{rx.prescription_number}</span>
                                <span className="text-slate-500 ml-2">· {rx.hospital_name} ({rx.hospital_city})</span>
                              </div>
                              <div className="text-slate-600 text-[11px]">
                                Prescribed by <span className="font-semibold text-slate-800">{rx.doctor_name}</span> on{' '}
                                <strong>{new Date(rx.approved_at || rx.created_at).toLocaleDateString()}</strong>
                              </div>
                            </div>

                            <div className="text-[11px]">
                              <strong className="text-slate-700">Prescribed: </strong>
                              {rx.items?.map((it, idx) => (
                                <span key={idx} className="mr-3 text-slate-800">
                                  • {it.medicine_name} {it.strength ? `(${it.strength})` : ''} - {it.dosage || ''} {it.frequency || ''} ({it.duration || ''})
                                </span>
                              ))}
                            </div>

                            {rx.general_advice && (
                              <div className="text-[11px] text-slate-600 italic">
                                Advice: {rx.general_advice}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>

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

            {/* Voice Dictation Component */}
            <VoiceDictation
              transcript={transcript}
              transcriptOrigin={transcriptOrigin}
              speechLanguage={speechLanguage}
              onTranscriptChange={handleTranscriptChange}
              onSpeechLanguageChange={setSpeechLanguage}
              onExtract={handleExtractFromTranscript}
              extracting={extracting}
              patientId={selectedPatient.id}
              consultationId={activeConsultation.id}
              hospitalId={activeConsultation.hospital_id || selectedHospitalId}
            />

            {/* Prescription Draft Editor */}
            <div className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm space-y-5">
              <div className="flex items-center justify-between border-b border-slate-100 pb-3">
                <div className="flex items-center gap-2">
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
                <table className="w-full text-left text-xs">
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
                        const needsReview = item.needsReview || isMissingAny;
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
                            </td>
                            <td className="py-2 px-2">
                              <input
                                type="text"
                                value={item.strength || ''}
                                onChange={(e) => handleUpdateMedicineItem(idx, 'strength', e.target.value)}
                                disabled={prescriptionDraft?.status === 'approved'}
                                placeholder="e.g. 650 mg"
                                className="w-full rounded border border-slate-200 p-1.5 text-xs text-slate-800 outline-none focus:border-blue-500"
                              />
                            </td>
                            <td className="py-2 px-2">
                              <input
                                type="text"
                                value={item.dosage || ''}
                                onChange={(e) => handleUpdateMedicineItem(idx, 'dosage', e.target.value)}
                                disabled={prescriptionDraft?.status === 'approved'}
                                placeholder="e.g. 1 tablet"
                                className={`w-full rounded border p-1.5 text-xs text-slate-800 outline-none focus:border-blue-500 ${!item.dosage?.trim() ? 'border-amber-300 bg-amber-50/40' : 'border-slate-200'}`}
                              />
                            </td>
                            <td className="py-2 px-2">
                              <input
                                type="text"
                                value={item.frequency || ''}
                                onChange={(e) => handleUpdateMedicineItem(idx, 'frequency', e.target.value)}
                                disabled={prescriptionDraft?.status === 'approved'}
                                placeholder="e.g. Twice daily (1-0-1)"
                                className={`w-full rounded border p-1.5 text-xs text-slate-800 outline-none focus:border-blue-500 ${!item.frequency?.trim() ? 'border-amber-300 bg-amber-50/40' : 'border-slate-200'}`}
                              />
                            </td>
                            <td className="py-2 px-2">
                              <input
                                type="text"
                                value={item.duration || ''}
                                onChange={(e) => handleUpdateMedicineItem(idx, 'duration', e.target.value)}
                                disabled={prescriptionDraft?.status === 'approved'}
                                placeholder="e.g. 3 days"
                                className={`w-full rounded border p-1.5 text-xs text-slate-800 outline-none focus:border-blue-500 ${!item.duration?.trim() ? 'border-amber-300 bg-amber-50/40' : 'border-slate-200'}`}
                              />
                            </td>
                            <td className="py-2 px-2">
                              <input
                                type="text"
                                value={item.instructions || ''}
                                onChange={(e) => handleUpdateMedicineItem(idx, 'instructions', e.target.value)}
                                disabled={prescriptionDraft?.status === 'approved'}
                                placeholder="e.g. After food"
                                className="w-full rounded border border-slate-200 p-1.5 text-xs text-slate-800 outline-none focus:border-blue-500"
                              />
                            </td>
                            <td className="py-2 px-2 text-center">
                              {needsReview ? (
                                <span
                                  className="inline-flex items-center rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-800"
                                  title={`Missing: ${missingList.join(', ')}`}
                                >
                                  ⚠️ Needs Review
                                </span>
                              ) : (
                                <span className="inline-flex items-center rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-semibold text-emerald-800">
                                  ✓ Complete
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

              {/* General Advice & Follow-Up Date */}
              <div className="grid gap-4 sm:grid-cols-2 pt-2 border-t border-slate-100">
                <div>
                  <label className="text-xs font-semibold text-slate-700 block mb-1">
                    General Clinical Advice / Diet Instructions:
                  </label>
                  <textarea
                    rows={2}
                    value={generalAdvice}
                    onChange={(e) => {
                      setGeneralAdvice(e.target.value);
                      setHasUnsavedChanges(true);
                    }}
                    disabled={prescriptionDraft?.status === 'approved'}
                    placeholder="Enter general clinical advice only if clinically advised..."
                    className="w-full rounded-lg border border-slate-300 p-2 text-xs text-slate-800 outline-none focus:border-blue-500"
                  />
                </div>

                <div>
                  <label className="text-xs font-semibold text-slate-700 block mb-1">
                    Suggested Follow-Up Date:
                  </label>
                  <input
                    type="date"
                    value={followUpDate}
                    onChange={(e) => {
                      setFollowUpDate(e.target.value);
                      setHasUnsavedChanges(true);
                    }}
                    disabled={prescriptionDraft?.status === 'approved'}
                    className="w-full rounded-lg border border-slate-300 p-2 text-xs text-slate-800 outline-none focus:border-blue-500"
                  />
                </div>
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
        ) : (
          /* Normal Dashboard Flow: Patient Selection & History */
          <div className="space-y-6">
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
                    onClick={loadAccessiblePatients}
                    className="rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-900"
                  >
                    Search
                  </button>
                </div>
              </div>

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
