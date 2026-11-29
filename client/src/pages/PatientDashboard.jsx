import React from 'react';

export default function PatientDashboard({ user, profile, onLogout }) {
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

  return (
    <div className="min-h-screen bg-slate-50 text-slate-800">
      {/* Top Navbar */}
      <header className="border-b border-slate-200 bg-white shadow-sm">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-teal-600 text-lg font-bold text-white">
              ✚
            </span>
            <div>
              <h1 className="text-lg font-bold text-slate-900 leading-tight">MediScribe AI</h1>
              <p className="text-xs text-slate-500">Patient Health Portal</p>
            </div>
          </div>
          <div className="flex items-center gap-4">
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
                <span className="rounded-full bg-slate-100 px-3 py-0.5 text-xs font-mono font-medium text-slate-700">
                  {profile?.patient_code || 'DEMO-PAT'}
                </span>
              </div>
              <div className="mt-2 flex flex-wrap gap-4 text-xs text-slate-600">
                <div>DOB: <span className="font-medium text-slate-800">{profile?.date_of_birth || 'N/A'}</span></div>
                <div>Gender: <span className="font-medium text-slate-800">{profile?.gender || 'N/A'}</span></div>
                <div>Blood Group: <span className="font-medium text-slate-800">{profile?.blood_group || 'N/A'}</span></div>
                <div>Account: <span className="font-medium text-emerald-700">{profile?.account_status || 'Active'}</span></div>
              </div>
            </div>

            <div className="rounded-lg bg-teal-50 p-3 border border-teal-100 text-xs text-teal-900">
              <div className="font-medium">Synthetic Demonstration Profile</div>
              <div>This record contains fictional patient data for hackathon demonstration.</div>
            </div>
          </div>
        </div>

        {/* Clinical Summary */}
        <div className="grid gap-6 sm:grid-cols-2">
          {/* Allergies */}
          <div className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
            <h3 className="text-base font-bold text-slate-900 mb-2">Known Allergies</h3>
            {allergies.length === 0 ? (
              <p className="text-xs text-slate-500">No known allergies recorded.</p>
            ) : (
              <div className="flex flex-wrap gap-2">
                {allergies.map((alg, idx) => (
                  <span
                    key={idx}
                    className="rounded-md bg-red-50 border border-red-200 px-2.5 py-1 text-xs font-semibold text-red-700"
                  >
                    ⚠ {alg}
                  </span>
                ))}
              </div>
            )}
          </div>

          {/* Chronic Conditions */}
          <div className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
            <h3 className="text-base font-bold text-slate-900 mb-2">Chronic Conditions</h3>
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

        {/* Medical Records Placeholder */}
        <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50/60 p-8 text-center">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-teal-100 text-2xl">
            📋
          </div>
          <h3 className="mt-3 text-base font-semibold text-slate-900">
            Medical Records &amp; Consent Management
          </h3>
          <p className="mt-1 text-sm text-slate-500 max-w-md mx-auto">
            (Placeholder for Phase 4) Chronological prescription history across hospitals, and granular consent management to grant or revoke access, will appear here.
          </p>
          <div className="mt-4">
            <span className="inline-block rounded-md bg-white px-3 py-1 text-xs font-medium text-slate-500 border border-slate-200">
              Feature Scheduled for Phase 4
            </span>
          </div>
        </div>
      </main>
    </div>
  );
}
