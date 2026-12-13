import React, { useState, useEffect } from 'react';
import PrescriptionPrintModal from '../components/PrescriptionPrintModal.jsx';
import AppearanceControl from '../components/AppearanceControl.jsx';

const auditActionLabels = {
  USER_LOGIN: 'Signed in',
  PATIENT_VIEWED_PRESCRIPTIONS: 'Viewed prescription records',
  CONSENT_GRANTED: 'Granted record access',
  CONSENT_REVOKED: 'Revoked record access',
  AUTHORIZED_PATIENT_HISTORY_ACCESSED: 'Healthcare provider viewed records',
  UNAUTHORIZED_CROSS_HOSPITAL_HISTORY_ACCESS_BLOCKED: 'Blocked access attempt',
  UNAUTHORIZED_CONSENT_REVOKE_ATTEMPT: 'Blocked consent change attempt',
  CONSULTATION_STARTED: 'Consultation started',
  PRESCRIPTION_DRAFT_CREATED: 'Prescription draft created',
  PRESCRIPTION_DRAFT_UPDATED: 'Prescription draft updated',
  PRESCRIPTION_APPROVED: 'Prescription approved'
};

function friendlyAuditAction(action) {
  return auditActionLabels[action] || action.toLowerCase().replaceAll('_', ' ');
}

export default function PatientDashboard({ user, profile, onLogout, appearance = 'system', onAppearanceChange }) {
  // Navigation tabs: 'records' | 'consent' | 'activity'
  const [activeTab, setActiveTab] = useState('records');

  // Prescriptions state
  const [prescriptions, setPrescriptions] = useState([]);
  const [loadingPrescriptions, setLoadingPrescriptions] = useState(true);
  const [rxSearch, setRxSearch] = useState('');
  const [rxDateFilter, setRxDateFilter] = useState('');
  const [errorPrescriptions, setErrorPrescriptions] = useState('');

  // Print modal state
  const [printModalData, setPrintModalData] = useState(null);

  // Consents state
  const [consents, setConsents] = useState([]);
  const [loadingConsents, setLoadingConsents] = useState(false);
  const [availableHospitals, setAvailableHospitals] = useState([]);
  const [availableDoctors, setAvailableDoctors] = useState([]);
  const [showGrantModal, setShowGrantModal] = useState(false);
  const [grantHospitalId, setGrantHospitalId] = useState('');
  const [grantDoctorId, setGrantDoctorId] = useState('');
  const [grantScope, setGrantScope] = useState('full_history');
  const [grantExpiryDays, setGrantExpiryDays] = useState('30');
  const [granting, setGranting] = useState(false);
  const [consentActionMessage, setConsentActionMessage] = useState({ text: '', type: '' });

  // Activity log state
  const [activities, setActivities] = useState([]);
  const [loadingActivities, setLoadingActivities] = useState(false);

  // Parse allergies and chronic conditions
  let allergies = [];
  let conditions = [];
  try {
    allergies = profile?.allergies_json ? JSON.parse(profile.allergies_json) : [];
  } catch (_) {
    allergies = [];
  }
  try {
    conditions = profile?.chronic_conditions_json ? JSON.parse(profile.chronic_conditions_json) : [];
  } catch (_) {
    conditions = [];
  }

  // Load Prescriptions on mount
  useEffect(() => {
    loadPrescriptions();
    loadConsents();
    loadMetaHospitals();
  }, []);

  async function loadPrescriptions() {
    setLoadingPrescriptions(true);
    setErrorPrescriptions('');
    try {
      const res = await fetch('/api/patients/prescriptions', { credentials: 'include' });
      if (res.ok) {
        const data = await res.json();
        setPrescriptions(data.prescriptions || []);
      } else {
        const err = await res.json();
        setErrorPrescriptions(err.error || 'Failed to load prescriptions');
      }
    } catch (_) {
      setErrorPrescriptions('Network error loading medical records');
    }
    setLoadingPrescriptions(false);
  }

  async function loadConsents() {
    setLoadingConsents(true);
    try {
      const res = await fetch('/api/patients/consents', { credentials: 'include' });
      if (res.ok) {
        const data = await res.json();
        setConsents(data.consents || []);
      }
    } catch (_) {}
    setLoadingConsents(false);
  }

  async function loadMetaHospitals() {
    try {
      const res = await fetch('/api/patients/meta/hospitals', { credentials: 'include' });
      if (res.ok) {
        const data = await res.json();
        setAvailableHospitals(data.hospitals || []);
        setAvailableDoctors(data.doctors || []);
        if (data.hospitals?.length > 0) {
          setGrantHospitalId(data.hospitals[0].id);
        }
      }
    } catch (_) {}
  }

  async function loadActivities() {
    setLoadingActivities(true);
    try {
      const res = await fetch('/api/patients/activity', { credentials: 'include' });
      if (res.ok) {
        const data = await res.json();
        setActivities(data.activity || []);
      }
    } catch (_) {}
    setLoadingActivities(false);
  }

  async function handleGrantConsent(e) {
    e.preventDefault();
    if (!grantHospitalId) return;

    const confirmed = window.confirm(
      'Are you sure you want to grant this healthcare provider access to your medical records? You may revoke this access at any time.'
    );
    if (!confirmed) return;

    setGranting(true);
    setConsentActionMessage({ text: '', type: '' });

    let expiresAt = null;
    if (grantExpiryDays && grantExpiryDays !== 'never') {
      const d = new Date();
      d.setDate(d.getDate() + parseInt(grantExpiryDays, 10));
      expiresAt = d.toISOString();
    }

    try {
      const res = await fetch('/api/patients/consents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          granted_to_hospital_id: grantHospitalId,
          granted_to_doctor_id: grantDoctorId || null,
          scope: grantScope,
          expires_at: expiresAt
        })
      });

      const data = await res.json();
      if (res.ok) {
        setConsentActionMessage({ text: 'Access consent successfully granted.', type: 'success' });
        setShowGrantModal(false);
        loadConsents();
      } else {
        setConsentActionMessage({ text: data.error || 'Failed to grant consent', type: 'error' });
      }
    } catch (_) {
      setConsentActionMessage({ text: 'Network error granting consent', type: 'error' });
    }
    setGranting(false);
  }

  async function handleRevokeConsent(consentId) {
    const confirmed = window.confirm(
      'Are you sure you want to revoke this access permission? The provider will immediately be blocked from accessing your cross-hospital records.'
    );
    if (!confirmed) return;

    try {
      const res = await fetch(`/api/patients/consents/${consentId}/revoke`, {
        method: 'POST',
        credentials: 'include'
      });
      const data = await res.json();
      if (res.ok) {
        setConsentActionMessage({ text: 'Access consent revoked immediately.', type: 'info' });
        loadConsents();
      } else {
        alert(data.error || 'Failed to revoke consent');
      }
    } catch (_) {
      alert('Network error revoking consent');
    }
  }

  function handleOpenPrintModal(rx) {
    // Construct prescriptionData expected by PrescriptionPrintModal
    const modalPayload = {
      prescription: {
        id: rx.id,
        prescription_number: rx.prescription_number,
        status: rx.status,
        created_at: rx.created_at,
        approved_at: rx.approved_at,
        general_advice: rx.general_advice,
        follow_up_date: rx.follow_up_date
      },
      items: rx.items || [],
      hospital: {
        name: rx.hospital_name,
        city: rx.hospital_city,
        address: rx.hospital_address,
        registration_number: rx.hospital_reg_number,
        default_print_header: rx.default_print_header
      },
      patient: {
        full_name: user.full_name,
        patient_code: profile?.patient_code,
        date_of_birth: profile?.date_of_birth,
        gender: profile?.gender,
        blood_group: profile?.blood_group
      },
      doctor: {
        full_name: rx.doctor_name,
        medical_reg_number: rx.medical_reg_number,
        specialization: rx.specialization,
        qualification: rx.qualification
      }
    };
    setPrintModalData(modalPayload);
  }

  // Filtered prescriptions list
  const filteredPrescriptions = prescriptions.filter((rx) => {
    const matchSearch =
      !rxSearch.trim() ||
      rx.doctor_name?.toLowerCase().includes(rxSearch.toLowerCase()) ||
      rx.hospital_name?.toLowerCase().includes(rxSearch.toLowerCase()) ||
      rx.prescription_number?.toLowerCase().includes(rxSearch.toLowerCase());

    const matchDate =
      !rxDateFilter ||
      (rx.approved_at && rx.approved_at.slice(0, 10) === rxDateFilter) ||
      (rx.created_at && rx.created_at.slice(0, 10) === rxDateFilter);

    return matchSearch && matchDate;
  });

  return (
    <div className="min-h-screen bg-slate-50 text-slate-800">
      {/* Top Navbar */}
      <header className="border-b border-slate-200 bg-white shadow-sm">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-teal-600 text-lg font-bold text-white shadow-sm">
              ✚
            </span>
            <div>
              <h1 className="text-lg font-bold text-slate-900 leading-tight">MediScribe AI</h1>
              <p className="text-xs text-teal-700 font-medium">Patient Health Portal</p>
            </div>
          </div>
          <div className="flex items-center gap-3">
            <AppearanceControl appearance={appearance} onChange={onAppearanceChange} compact />
            <div className="text-right hidden sm:block">
              <div className="text-sm font-semibold text-slate-900">{user.full_name}</div>
              <div className="text-xs text-slate-500">{user.email}</div>
            </div>
            <button
              onClick={onLogout}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 shadow-sm transition hover:bg-slate-100 hover:text-slate-900"
            >
              Log Out
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="mx-auto max-w-6xl px-4 py-8 sm:px-6 space-y-6">
        {/* Profile Card */}
        <div className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <div className="flex items-center gap-3">
                <h2 className="text-2xl font-bold text-slate-900">{user.full_name}</h2>
                <span className="rounded-full bg-teal-50 border border-teal-200 px-3 py-0.5 text-xs font-mono font-bold text-teal-800">
                  {profile?.patient_code || 'DEMO-PAT'}
                </span>
              </div>
              <div className="mt-2 flex flex-wrap gap-4 text-xs text-slate-600">
                <div>DOB: <span className="font-semibold text-slate-800">{profile?.date_of_birth || 'N/A'}</span></div>
                <div>Gender: <span className="font-semibold text-slate-800">{profile?.gender || 'N/A'}</span></div>
                <div>Blood Group: <span className="font-semibold text-slate-800">{profile?.blood_group || 'N/A'}</span></div>
                <div>Account: <span className="font-semibold text-emerald-700">● {profile?.account_status || 'Active'}</span></div>
              </div>
            </div>

            <div className="rounded-lg bg-teal-50/80 p-3 border border-teal-100 text-xs text-teal-900 max-w-xs">
              <div className="font-bold">Patient Health Records</div>
              <div className="text-[11px] text-teal-800 mt-0.5">
                View chronological approved prescriptions and manage cross-hospital consent permissions.
              </div>
            </div>
          </div>
        </div>

        {/* Clinical Summary */}
        <div className="grid gap-6 sm:grid-cols-2">
          {/* Allergies */}
          <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
            <h3 className="text-sm font-bold text-slate-900 mb-2 flex items-center gap-2">
              <span>⚠️</span> Recorded Allergies
            </h3>
            {allergies.length === 0 ? (
              <p className="text-xs text-slate-500">No known drug allergies recorded.</p>
            ) : (
              <div className="flex flex-wrap gap-2">
                {allergies.map((alg, idx) => (
                  <span
                    key={idx}
                    className="rounded-md bg-red-50 border border-red-200 px-2.5 py-1 text-xs font-bold text-red-700"
                  >
                    ⚠ {alg}
                  </span>
                ))}
              </div>
            )}
          </div>

          {/* Chronic Conditions */}
          <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
            <h3 className="text-sm font-bold text-slate-900 mb-2 flex items-center gap-2">
              <span>🩺</span> Chronic Conditions
            </h3>
            {conditions.length === 0 ? (
              <p className="text-xs text-slate-500">No chronic conditions listed.</p>
            ) : (
              <div className="flex flex-wrap gap-2">
                {conditions.map((cond, idx) => (
                  <span
                    key={idx}
                    className="rounded-md bg-blue-50 border border-blue-200 px-2.5 py-1 text-xs font-semibold text-blue-700"
                  >
                    {cond}
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Navigation Tabs */}
        <div className="border-b border-slate-200">
          <nav className="flex space-x-6 text-sm font-semibold">
            <button
              onClick={() => setActiveTab('records')}
              className={`pb-3 transition ${
                activeTab === 'records'
                  ? 'border-b-2 border-teal-600 text-teal-700'
                  : 'text-slate-500 hover:text-slate-800'
              }`}
            >
              📜 Prescription History ({prescriptions.length})
            </button>
            <button
              onClick={() => {
                setActiveTab('consent');
                loadConsents();
              }}
              className={`pb-3 transition ${
                activeTab === 'consent'
                  ? 'border-b-2 border-teal-600 text-teal-700'
                  : 'text-slate-500 hover:text-slate-800'
              }`}
            >
              🔒 Consent Management ({consents.filter((c) => c.effectiveStatus === 'active').length} Active)
            </button>
            <button
              onClick={() => {
                setActiveTab('activity');
                loadActivities();
              }}
              className={`pb-3 transition ${
                activeTab === 'activity'
                  ? 'border-b-2 border-teal-600 text-teal-700'
                  : 'text-slate-500 hover:text-slate-800'
              }`}
            >
              🛡️ Access Audit Activity
            </button>
          </nav>
        </div>

        {/* TAB 1: Medical Records (Prescription History) */}
        {activeTab === 'records' && (
          <div className="space-y-4">
            {/* Search & Filter Bar */}
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 bg-white p-4 rounded-xl border border-slate-200 shadow-sm">
              <div className="flex flex-wrap items-center gap-3">
                <input
                  type="text"
                  placeholder="Search by doctor, hospital, or Rx #..."
                  value={rxSearch}
                  onChange={(e) => setRxSearch(e.target.value)}
                  className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs text-slate-800 outline-none focus:border-teal-500 w-64"
                />
                <input
                  type="date"
                  value={rxDateFilter}
                  onChange={(e) => setRxDateFilter(e.target.value)}
                  className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs text-slate-800 outline-none focus:border-teal-500"
                  title="Filter by consultation date"
                />
                {(rxSearch || rxDateFilter) && (
                  <button
                    onClick={() => {
                      setRxSearch('');
                      setRxDateFilter('');
                    }}
                    className="text-xs text-slate-500 hover:text-slate-800 underline"
                  >
                    Clear filters
                  </button>
                )}
              </div>

              <div className="text-xs text-slate-500">
                Showing {filteredPrescriptions.length} approved prescription{filteredPrescriptions.length === 1 ? '' : 's'}
              </div>
            </div>

            {/* Error state */}
            {errorPrescriptions && (
              <div className="rounded-lg bg-red-50 p-4 text-xs text-red-800 border border-red-200">
                ⚠️ {errorPrescriptions}
              </div>
            )}

            {/* Loading state */}
            {loadingPrescriptions ? (
              <div className="rounded-xl border border-slate-200 bg-white p-12 text-center text-xs text-slate-400">
                Loading approved medical records...
              </div>
            ) : filteredPrescriptions.length === 0 ? (
              /* Empty state */
              <div className="rounded-xl border border-dashed border-slate-300 bg-white p-12 text-center">
                <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-slate-100 text-2xl">
                  📄
                </div>
                <h4 className="mt-3 text-sm font-bold text-slate-800">No Approved Prescriptions Found</h4>
                <p className="mt-1 text-xs text-slate-500 max-w-sm mx-auto">
                  {rxSearch || rxDateFilter
                    ? 'No records match your active search filter. Try adjusting your search criteria.'
                    : 'You currently have no doctor-approved prescriptions. Unapproved drafts are strictly excluded from the patient health portal.'}
                </p>
              </div>
            ) : (
              /* Prescriptions List */
              <div className="space-y-4">
                {filteredPrescriptions.map((rx) => (
                  <div
                    key={rx.id}
                    className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm transition hover:shadow-md space-y-4"
                  >
                    {/* Header: Date, Hospital, Doctor & Print Trigger */}
                    <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4 border-b border-slate-100 pb-4">
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-xs font-bold text-teal-800 bg-teal-50 px-2.5 py-1 rounded border border-teal-200">
                            {rx.prescription_number}
                          </span>
                          <span className="rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-bold text-emerald-800">
                            ✓ Digitally Approved
                          </span>
                        </div>
                        <h4 className="text-base font-bold text-slate-900 mt-2">
                          {rx.hospital_name}
                        </h4>
                        <p className="text-xs text-slate-500">
                          {rx.hospital_city} · Prescribed by <span className="font-semibold text-slate-700">{rx.doctor_name}</span> ({rx.specialization || 'Medical Officer'}) · Reg: {rx.medical_reg_number}
                        </p>
                      </div>

                      <div className="flex items-center gap-3">
                        <div className="text-right text-xs text-slate-500">
                          <div>Consultation Date:</div>
                          <strong className="text-slate-800">
                            {new Date(rx.approved_at || rx.created_at).toLocaleDateString()}
                          </strong>
                        </div>
                        <button
                          onClick={() => handleOpenPrintModal(rx)}
                          className="rounded-lg bg-teal-600 px-3.5 py-1.5 text-xs font-semibold text-white shadow-sm transition hover:bg-teal-700 flex items-center gap-1.5"
                        >
                          <span>🖨️</span> View / Print / PDF
                        </button>
                      </div>
                    </div>

                    {/* Prescribed Medicines Table */}
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs border-collapse">
                        <thead>
                          <tr className="border-b border-slate-200 text-slate-500 bg-slate-50">
                            <th className="py-2 px-3 font-semibold w-10">#</th>
                            <th className="py-2 px-3 font-semibold">Medicine</th>
                            <th className="py-2 px-3 font-semibold w-24">Strength</th>
                            <th className="py-2 px-3 font-semibold w-28">Dosage</th>
                            <th className="py-2 px-3 font-semibold w-36">Frequency</th>
                            <th className="py-2 px-3 font-semibold w-24">Duration</th>
                            <th className="py-2 px-3 font-semibold">Instructions</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {rx.items?.length === 0 ? (
                            <tr>
                              <td colSpan={7} className="py-3 text-center text-slate-400">
                                No medicines recorded.
                              </td>
                            </tr>
                          ) : (
                            rx.items.map((item, idx) => (
                              <tr key={item.id || idx}>
                                <td className="py-2 px-3 font-mono text-slate-400">{idx + 1}</td>
                                <td className="py-2 px-3 font-bold text-slate-900">{item.medicine_name}</td>
                                <td className="py-2 px-3 text-slate-600">{item.strength || '—'}</td>
                                <td className="py-2 px-3 text-slate-700">{item.dosage || '—'}</td>
                                <td className="py-2 px-3 font-medium text-slate-900">{item.frequency || '—'}</td>
                                <td className="py-2 px-3 text-slate-700">{item.duration || '—'}</td>
                                <td className="py-2 px-3 text-slate-600 italic">{item.instructions || '—'}</td>
                              </tr>
                            ))
                          )}
                        </tbody>
                      </table>
                    </div>

                    {/* General Advice & Follow-up */}
                    {(rx.general_advice || rx.follow_up_date) && (
                      <div className="rounded-lg bg-slate-50 p-3 text-xs text-slate-700 border border-slate-200 space-y-1">
                        {rx.general_advice && (
                          <div>
                            <strong className="text-slate-900">Doctor's Advice: </strong>
                            <span>{rx.general_advice}</span>
                          </div>
                        )}
                        {rx.follow_up_date && (
                          <div>
                            <strong className="text-slate-900">Follow-up: </strong>
                            <span>{rx.follow_up_date}</span>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* TAB 2: Consent Management */}
        {activeTab === 'consent' && (
          <div className="space-y-6">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 bg-white p-5 rounded-xl border border-slate-200 shadow-sm">
              <div>
                <h3 className="text-base font-bold text-slate-900">Cross-Hospital Record Access Consent</h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Doctors at external hospitals cannot view your previous medical records or consultations unless you grant explicit consent.
                </p>
              </div>

              <button
                onClick={() => setShowGrantModal(true)}
                className="rounded-lg bg-teal-600 px-4 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-teal-700 flex items-center gap-1.5 self-start sm:self-auto"
              >
                <span>+</span> Grant New Consent
              </button>
            </div>

            {consentActionMessage.text && (
              <div
                className={`rounded-lg p-3 text-xs border ${
                  consentActionMessage.type === 'success'
                    ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                    : consentActionMessage.type === 'error'
                    ? 'bg-red-50 text-red-800 border-red-200'
                    : 'bg-blue-50 text-blue-800 border-blue-200'
                }`}
              >
                {consentActionMessage.text}
              </div>
            )}

            {/* Consents Table */}
            <div className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm space-y-4">
              <h4 className="text-sm font-bold text-slate-900">Granted Consent Permissions</h4>

              {loadingConsents ? (
                <div className="py-6 text-center text-xs text-slate-400">Loading consent records...</div>
              ) : consents.length === 0 ? (
                <div className="rounded-lg bg-slate-50 p-6 text-center text-xs text-slate-500 border border-slate-200">
                  You have not granted access consent to any external hospitals or doctors.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr className="border-b border-slate-200 text-slate-500 bg-slate-50">
                        <th className="py-2.5 px-3 font-semibold">Hospital</th>
                        <th className="py-2.5 px-3 font-semibold">Doctor (Optional)</th>
                        <th className="py-2.5 px-3 font-semibold">Scope</th>
                        <th className="py-2.5 px-3 font-semibold">Status</th>
                        <th className="py-2.5 px-3 font-semibold">Granted Date</th>
                        <th className="py-2.5 px-3 font-semibold">Expires</th>
                        <th className="py-2.5 px-3 font-semibold text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {consents.map((c) => (
                        <tr key={c.id} className="hover:bg-slate-50/50">
                          <td className="py-2.5 px-3 font-bold text-slate-900">
                            {c.hospital_name} <span className="font-normal text-slate-500">({c.hospital_city})</span>
                          </td>
                          <td className="py-2.5 px-3 text-slate-700">
                            {c.doctor_name ? (
                              <span>
                                {c.doctor_name}{' '}
                                <span className="text-[11px] text-slate-500">({c.doctor_specialization})</span>
                              </span>
                            ) : (
                              <span className="text-slate-500 italic">All affiliated doctors</span>
                            )}
                          </td>
                          <td className="py-2.5 px-3">
                            <span className="rounded bg-slate-100 px-2 py-0.5 font-mono text-[11px] text-slate-700">
                              {c.scope === 'full_history' ? 'Full Medical History' : 'Prescriptions Only'}
                            </span>
                          </td>
                          <td className="py-2.5 px-3">
                            <span
                              className={`rounded-full px-2.5 py-0.5 text-[11px] font-bold ${
                                c.effectiveStatus === 'active'
                                  ? 'bg-emerald-100 text-emerald-800'
                                  : c.effectiveStatus === 'expired'
                                  ? 'bg-amber-100 text-amber-800'
                                  : 'bg-slate-200 text-slate-600'
                              }`}
                            >
                              ● {c.effectiveStatus.toUpperCase()}
                            </span>
                          </td>
                          <td className="py-2.5 px-3 text-slate-600">
                            {new Date(c.granted_at).toLocaleDateString()}
                          </td>
                          <td className="py-2.5 px-3 text-slate-600">
                            {c.expires_at ? new Date(c.expires_at).toLocaleDateString() : 'Indefinite'}
                          </td>
                          <td className="py-2.5 px-3 text-right">
                            {c.effectiveStatus === 'active' ? (
                              <button
                                onClick={() => handleRevokeConsent(c.id)}
                                className="rounded border border-red-300 bg-red-50 px-2.5 py-1 text-xs font-semibold text-red-700 hover:bg-red-100 transition"
                              >
                                Revoke Access
                              </button>
                            ) : (
                              <span className="text-slate-400 text-xs italic">
                                {c.effectiveStatus === 'revoked' ? 'Revoked' : 'Expired'}
                              </span>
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

        {/* TAB 3: Access Activity (Audit Trail) */}
        {activeTab === 'activity' && (
          <div className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm space-y-4">
            <div>
              <h3 className="text-base font-bold text-slate-900">Medical Record Access Audit Trail</h3>
              <p className="text-xs text-slate-500">
                Transparent log of when your medical records or consent permissions were accessed, granted, or revoked.
              </p>
            </div>

            {loadingActivities ? (
              <div className="py-6 text-center text-xs text-slate-400">Loading activity trail...</div>
            ) : activities.length === 0 ? (
              <div className="rounded-lg bg-slate-50 p-6 text-center text-xs text-slate-500 border border-slate-200">
                No recent access events recorded.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-500 bg-slate-50">
                      <th className="py-2.5 px-3 font-semibold">Timestamp</th>
                      <th className="py-2.5 px-3 font-semibold">Action</th>
                      <th className="py-2.5 px-3 font-semibold">Actor Role</th>
                      <th className="py-2.5 px-3 font-semibold">Actor Name</th>
                      <th className="py-2.5 px-3 font-semibold">Hospital</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {activities.map((a) => (
                      <tr key={a.id} className="hover:bg-slate-50/50">
                        <td className="py-2.5 px-3 text-slate-600 font-mono">
                          {new Date(a.created_at).toLocaleString()}
                        </td>
                        <td className="py-2.5 px-3 font-semibold text-slate-900">
                          {friendlyAuditAction(a.action)}
                        </td>
                        <td className="py-2.5 px-3">
                          <span className="rounded bg-slate-100 px-2 py-0.5 text-[11px] font-mono text-slate-700">
                            {a.actor_role}
                          </span>
                        </td>
                        <td className="py-2.5 px-3 text-slate-700">
                          {a.actor_name || 'System / Patient'}
                        </td>
                        <td className="py-2.5 px-3 text-slate-600">
                          {a.hospital_name || '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </main>

      {/* Grant Consent Modal */}
      {showGrantModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="relative w-full max-w-lg rounded-2xl bg-white shadow-2xl p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <h3 className="text-base font-bold text-slate-900">Grant Cross-Hospital Access Consent</h3>
              <button
                onClick={() => setShowGrantModal(false)}
                className="text-slate-400 hover:text-slate-600 text-lg font-bold"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleGrantConsent} className="space-y-4 text-xs">
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Select Healthcare Facility:</label>
                <select
                  value={grantHospitalId}
                  onChange={(e) => setGrantHospitalId(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 p-2 text-xs text-slate-800 outline-none focus:border-teal-500"
                  required
                >
                  {availableHospitals.map((h) => (
                    <option key={h.id} value={h.id}>
                      {h.name} — {h.city} ({h.registration_number})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  Specific Doctor (Optional — leave blank for all facility doctors):
                </label>
                <select
                  value={grantDoctorId}
                  onChange={(e) => setGrantDoctorId(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 p-2 text-xs text-slate-800 outline-none focus:border-teal-500"
                >
                  <option value="">All affiliated doctors at this facility</option>
                  {availableDoctors
                    .filter((d) => !grantHospitalId || d.hospital_id === grantHospitalId)
                    .map((d) => (
                      <option key={d.doctor_id} value={d.doctor_id}>
                        {d.doctor_name} ({d.specialization}) - Reg: {d.medical_reg_number}
                      </option>
                    ))}
                </select>
              </div>

              <div>
                <label className="block font-semibold text-slate-700 mb-1">Permitted Access Scope:</label>
                <div className="space-y-1.5">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="radio"
                      name="scope"
                      value="full_history"
                      checked={grantScope === 'full_history'}
                      onChange={(e) => setGrantScope(e.target.value)}
                      className="text-teal-600"
                    />
                    <span>
                      <strong>Full Medical History:</strong> Approved prescriptions and past consultation clinical notes.
                    </span>
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="radio"
                      name="scope"
                      value="prescriptions_only"
                      checked={grantScope === 'prescriptions_only'}
                      onChange={(e) => setGrantScope(e.target.value)}
                      className="text-teal-600"
                    />
                    <span>
                      <strong>Prescriptions Only:</strong> Approved medicine records only; consultation notes hidden.
                    </span>
                  </label>
                </div>
              </div>

              <div>
                <label className="block font-semibold text-slate-700 mb-1">Consent Validity Duration:</label>
                <select
                  value={grantExpiryDays}
                  onChange={(e) => setGrantExpiryDays(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 p-2 text-xs text-slate-800 outline-none focus:border-teal-500"
                >
                  <option value="7">7 Days</option>
                  <option value="30">30 Days (Recommended)</option>
                  <option value="90">90 Days</option>
                  <option value="365">1 Year</option>
                  <option value="never">Indefinite (until explicitly revoked)</option>
                </select>
              </div>

              <div className="rounded-lg bg-amber-50 p-3 border border-amber-200 text-amber-900 text-[11px]">
                ℹ️ <strong>Patient Privacy Notice:</strong> Consent can be revoked at any time from this dashboard. Once revoked, external doctors are immediately blocked from viewing your records.
              </div>

              <div className="flex items-center justify-end gap-3 pt-3 border-t border-slate-200">
                <button
                  type="button"
                  onClick={() => setShowGrantModal(false)}
                  className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={granting}
                  className="rounded-lg bg-teal-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-teal-700 disabled:opacity-50"
                >
                  {granting ? 'Granting...' : 'Confirm & Grant Consent'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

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
