import React from 'react';

export default function HospitalDashboard({ user, profile, onLogout }) {
  return (
    <div className="min-h-screen bg-slate-50 text-slate-800">
      {/* Top Navbar */}
      <header className="border-b border-slate-200 bg-white shadow-sm">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-indigo-600 text-lg font-bold text-white">
              ✚
            </span>
            <div>
              <h1 className="text-lg font-bold text-slate-900 leading-tight">MediScribe AI</h1>
              <p className="text-xs text-slate-500">Hospital Administration</p>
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
        {/* Hospital Card */}
        <div className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h2 className="text-2xl font-bold text-slate-900">
                {profile?.name || 'Registered Hospital'}
              </h2>
              <p className="text-sm text-slate-600 mt-1">
                Registration No: <span className="font-mono font-medium text-slate-800">{profile?.registration_number || 'N/A'}</span>
              </p>
              <p className="text-xs text-slate-500 mt-0.5">
                Location: {profile?.city || 'City'}, {profile?.state || 'State'}
              </p>
              <p className="text-xs text-slate-500 mt-0.5">
                Administrator: <span className="font-medium text-slate-700">{user.full_name}</span> ({user.email})
              </p>
            </div>

            <div className="rounded-lg bg-indigo-50 p-3 border border-indigo-100 text-xs text-indigo-900">
              <div className="font-medium">Hospital Admin Account</div>
              <div>Authorized to verify affiliated doctors and manage clinical settings.</div>
            </div>
          </div>
        </div>

        {/* Staff & Doctor Management Placeholder */}
        <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50/60 p-8 text-center">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-indigo-100 text-2xl">
            🏥
          </div>
          <h3 className="mt-3 text-base font-semibold text-slate-900">
            Doctor Verification &amp; Staff Management
          </h3>
          <p className="mt-1 text-sm text-slate-500 max-w-md mx-auto">
            (Placeholder for Doctor Management) The doctor verification approval queue, hospital affiliation approvals, and audit log inspection will appear here.
          </p>
          <div className="mt-4">
            <span className="inline-block rounded-md bg-white px-3 py-1 text-xs font-medium text-slate-500 border border-slate-200">
              Staff Management Queue Coming in Future Phase
            </span>
          </div>
        </div>
      </main>
    </div>
  );
}
