import React from 'react';
import AppearanceControl from '../components/AppearanceControl.jsx';

export default function HospitalDashboard({ user, profile: initial, onLogout, appearance = 'system', onAppearanceChange }) {
  const [data, setData] = React.useState(null);
  const [message, setMessage] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const profile = data?.hospital || initial;
  async function refresh(payload) {
    setBusy(true);
    setMessage('');
    try {
      if (payload) {
        const response = payload.appointmentAction
          ? await fetch(`/api/hospital/appointments/${encodeURIComponent(payload.appointmentAction.id)}`, {
            method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload.appointmentAction)
          })
          : payload.appointment
          ? await fetch('/api/hospital/appointments', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload.appointment)
          })
          : await fetch('/api/hospital', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
          });
        if (!response.ok) throw Error((await response.json()).error || 'Could not save changes');
      }
      const response = await fetch('/api/hospital');
      if (!response.ok) throw Error('Unable to read hospital details. Check your session.');
      const core = await response.json();
      const [patientsResponse, appointmentsResponse] = await Promise.all([
        fetch('/api/hospital/patients'), fetch('/api/hospital/appointments'), fetch('/api/hospital/records')
      ]);
      const patients = patientsResponse.ok ? (await patientsResponse.json()).patients : [];
      const appointments = appointmentsResponse.ok ? await appointmentsResponse.json() : { appointments: [], counts: {} };
      const records = await fetch('/api/hospital/records');
      setData({ ...core, patients, ...appointments, records: records.ok ? (await records.json()).records : [] });
      if (payload) setMessage('Changes saved.');
    } catch (error) { setMessage(error.message); }
    finally { setBusy(false); }
  }
  React.useEffect(() => { refresh(); }, []);
  function submit(event, action) {
    event.preventDefault();
    refresh({ action, ...Object.fromEntries(new FormData(event.currentTarget)) });
  }
  function submitAppointment(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = Object.fromEntries(new FormData(form));
    refresh({ appointment: values });
    form.reset();
  }
  const button = 'rounded-lg bg-indigo-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50';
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
        {data && <section className="grid gap-4 rounded-xl border bg-white p-5 md:grid-cols-4">
          <div><strong>Upcoming appointments</strong><p>{data.counts?.upcoming || 0}</p></div>
          <div><strong>Completed consultations</strong><p>{data.counts?.completed || 0}</p></div>
          <div><strong>Cancelled appointments</strong><p>{data.counts?.cancelled || 0}</p></div>
          <div><strong>Recent appointments listed</strong><p>{data.appointments?.length || 0}</p></div>
        </section>}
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
              <div>Manage this hospital’s details and staff access.</div>
            </div>
          </div>
        </div>

        <p role="status">{busy ? 'Updating…' : message}</p>
        {data && <fieldset disabled={busy} className="space-y-6">
          <form onSubmit={e => submit(e,'update')} className="flex flex-wrap items-end gap-4 rounded-xl bg-white p-5">
            {['name','city','state'].map(field => <label key={field} className="text-sm capitalize">{field}
              <input className="mt-1 block rounded border p-2" required maxLength={120} name={field} defaultValue={profile[field]}/>
            </label>)}
            <button className={button}>Save details</button>
          </form>
          <section className="space-y-4 rounded-xl bg-white p-5">
            <h2 className="text-lg font-bold">Doctor access</h2>
            <form onSubmit={e => submit(e,'activate')} className="flex flex-wrap gap-2">
              <input name="registration" required maxLength={120} aria-label="Medical registration number" placeholder="Medical registration number" className="w-64 rounded border p-2 text-sm"/>
              <button className={button}>Link verified doctor</button>
            </form>
            {data.doctors.map(d => {
              const active = d.affiliation_status === 'active';
              const pendingVerify = d.verification_status === 'pending';
              return <div key={d.medical_reg_number} className="flex flex-wrap items-center justify-between gap-2 border-t pt-3 text-sm">
                <div><strong>{d.full_name}</strong> · {d.specialization} · {d.medical_reg_number}
                  <p className="text-xs text-slate-600">Verification: {d.verification_status} · Affiliation: {d.affiliation_status}</p></div>
                <div className="flex items-center gap-2">
                  {pendingVerify && (
                    <button type="button" className="rounded-lg bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white"
                      onClick={() => refresh({ action: 'verify_doctor', registration: d.medical_reg_number })}>
                      Verify &amp; Activate
                    </button>
                  )}
                  <button type="button" className={button} disabled={!active && d.verification_status !== 'verified'}
                    onClick={() => refresh({action: active ? 'revoke' : 'activate', registration:d.medical_reg_number})}>
                    {active ? 'Revoke access' : 'Activate'}</button>
                </div>
              </div>;
            })}
            <details className="border-t pt-3 text-sm">
              <summary className="cursor-pointer font-semibold text-indigo-700">Register &amp; verify a new doctor for this hospital</summary>
              <form onSubmit={e => { submit(e, 'register_doctor'); e.currentTarget.reset(); }} className="mt-3 grid gap-2 sm:grid-cols-3">
                <input name="full_name" required maxLength={120} placeholder="Full name" className="rounded border p-2 text-xs"/>
                <input name="email" type="email" required maxLength={120} placeholder="Email" className="rounded border p-2 text-xs"/>
                <input name="password" type="password" required minLength={8} maxLength={120} placeholder="Temp password (8+ chars)" className="rounded border p-2 text-xs"/>
                <input name="registration" required maxLength={120} placeholder="Medical reg number" className="rounded border p-2 text-xs"/>
                <input name="specialization" required maxLength={120} placeholder="Specialization" className="rounded border p-2 text-xs"/>
                <input name="qualification" required maxLength={120} placeholder="Qualification (e.g. MBBS, MD)" className="rounded border p-2 text-xs"/>
                <button className={button}>Register &amp; Link Doctor</button>
              </form>
            </details>
          </section>
          <section className="space-y-4 rounded-xl bg-white p-5">
            <h2 className="text-lg font-bold">Appointments</h2>
            <form onSubmit={submitAppointment} className="grid gap-2 md:grid-cols-4">
              <label className="text-xs">Doctor<select required name="doctor_id" className="mt-1 block w-full rounded border p-2">
                <option value="">Choose doctor</option>{data.doctors.filter(d => d.verification_status === 'verified' && d.affiliation_status === 'active')
                  .map(d => <option key={d.id} value={d.id}>{d.full_name} · {d.specialization}</option>)}
              </select></label>
              <label className="text-xs">Patient<select required name="patient_id" className="mt-1 block w-full rounded border p-2">
                <option value="">Choose patient</option>{data.patients.map(p => <option key={p.id} value={p.id}>{p.full_name} · {p.patient_code}</option>)}
              </select></label>
              <label className="text-xs">Date and time<input required type="datetime-local" name="scheduled_at" className="mt-1 block w-full rounded border p-2" /></label>
              <button className={button}>Schedule appointment</button>
            </form>
            <div className="overflow-x-auto"><table className="w-full text-left text-sm"><thead><tr><th>When</th><th>Patient</th><th>Doctor</th><th>Status</th><th>Actions</th></tr></thead>
              <tbody>{(data.appointments || []).map(a => <tr key={a.id} className="border-t"><td>{new Date(a.scheduled_at).toLocaleString()}</td><td>{a.patient_name}</td><td>{a.doctor_name}</td><td>{a.status}</td><td className="space-x-2">
                {a.status === 'scheduled' && <><button type="button" className="text-indigo-700 underline" onClick={() => {
                  const value = window.prompt('Enter a new date and time in YYYY-MM-DDTHH:mm format');
                  if (value) refresh({ appointmentAction: { id: a.id, action: 'reschedule', scheduled_at: value } });
                }}>Reschedule</button><button type="button" className="text-red-700 underline" onClick={() => refresh({ appointmentAction: { id: a.id, action: 'cancel' } })}>Cancel</button></>}
              </td></tr>)}</tbody></table></div>
          </section>
          <section className="space-y-3 rounded-xl bg-white p-5">
            <h2 className="text-lg font-bold">Hospital consultation directory</h2>
            <p className="text-xs text-slate-600">Authorized summary fields for consultations at this hospital.</p>
            {(data.records || []).map(r => <div key={r.id} className="border-t pt-2 text-sm">{new Date(r.created_at).toLocaleString()} · {r.patient_name} ({r.patient_code}) · {r.doctor_name} · {r.status}</div>)}
          </section>
          <section className="rounded-xl bg-white p-5 text-sm">
            <h2 className="mb-3 font-bold">Recent administration</h2>
            {!data.activity.length && 'No administrative changes yet.'}
            {data.activity.map((a,i) => <p key={i}>{new Date(a.created_at).toLocaleString()} · {a.action.replaceAll('_',' ')}</p>)}
          </section>
        </fieldset>}
      </main>
    </div>
  );
}
