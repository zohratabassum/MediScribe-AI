import React from 'react';

function renderClinicalCell(value, { isApproved, required = true }) {
  if (value && String(value).trim()) {
    return value;
  }
  if (!isApproved) {
    return (
      <span className="inline-block rounded border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[11px] font-semibold italic text-amber-800">
        {required ? 'Missing (Required)' : 'Not specified'}
      </span>
    );
  }
  return <span className="text-slate-400">—</span>;
}

export default function PrescriptionPrintModal({ prescriptionData, onClose }) {
  if (!prescriptionData) return null;

  const { prescription, items = [], hospital, patient, doctor } = prescriptionData;

  function handlePrint() {
    window.print();
  }

  const isApproved = prescription.status === 'approved';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 overflow-y-auto">
      {/* Modal Card */}
      <div className="relative w-full max-w-3xl rounded-2xl bg-white shadow-2xl overflow-hidden my-6">
        {/* Modal Controls (Hidden when printing via CSS @media print) */}
        <div className="no-print flex items-center justify-between border-b border-slate-200 bg-slate-100 px-6 py-3">
          <div className="flex items-center gap-2">
            <span className="font-semibold text-slate-800 text-sm">Prescription Print &amp; PDF View</span>
            <span className={`rounded-full px-2 py-0.5 text-xs font-bold ${isApproved ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'}`}>
              {isApproved ? '● Approved Clinical Record' : '● Unapproved Draft'}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={handlePrint}
              className="rounded-lg bg-blue-600 px-4 py-1.5 text-xs font-semibold text-white shadow hover:bg-blue-700 flex items-center gap-1.5"
            >
              <span>🖨️</span> Print / Save PDF
            </button>
            <button
              onClick={onClose}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              Close
            </button>
          </div>
        </div>

        {/* Prescription Paper Sheet */}
        <div className="relative overflow-hidden p-8 sm:p-12 text-slate-900 bg-white print:p-0 print:m-0" id="printable-prescription">
          {!isApproved && (
            <>
              <div
                aria-hidden="true"
                className="print-draft-watermark pointer-events-none absolute inset-0 z-10 flex items-center justify-center select-none"
              >
                <div className="-rotate-[30deg] border-4 border-amber-700/25 px-8 py-4 text-center text-3xl sm:text-5xl font-black uppercase tracking-widest text-amber-700/25">
                  DRAFT — NOT APPROVED
                </div>
              </div>
              <div className="relative z-20 mb-4 rounded-lg border-2 border-amber-600 bg-amber-50 px-4 py-2 text-center text-xs font-extrabold uppercase tracking-wider text-amber-900">
                DRAFT — NOT APPROVED · FOR CLINICIAN REVIEW ONLY
              </div>
            </>
          )}

          {/* Header */}
          <div className="relative z-20 border-b-2 border-slate-900 pb-4">
            <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4">
              <div>
                <h1 className="text-2xl font-bold tracking-tight text-slate-950 uppercase">
                  {hospital?.name || 'Hospital Not Specified'}
                </h1>
                <p className="text-xs text-slate-600 mt-0.5">
                  {[hospital?.address, hospital?.city, hospital?.state].filter(Boolean).join(', ') || 'Address not specified'}
                </p>
                <p className="text-xs text-slate-500 font-mono mt-0.5">
                  Reg No: {hospital?.registration_number || 'N/A'} {hospital?.phone ? `· Tel: ${hospital.phone}` : ''}
                </p>
              </div>

              <div className="text-right sm:border-l sm:border-slate-200 sm:pl-4">
                <div className="text-lg font-bold text-slate-900">{doctor?.full_name || 'Clinician Not Specified'}</div>
                <div className="text-xs text-slate-600">
                  {[doctor?.qualification, doctor?.specialization].filter(Boolean).join(' · ') || 'Credentials not specified'}
                </div>
                <div className="text-xs font-mono text-slate-500">Council Reg: {doctor?.medical_reg_number || 'N/A'}</div>
              </div>
            </div>

            {hospital?.default_print_header && (
              <div className="mt-2 text-xs italic text-slate-600 border-t border-slate-100 pt-1">
                {hospital.default_print_header}
              </div>
            )}
          </div>

          {/* Patient Details & Prescription Meta */}
          <div className="my-5 grid grid-cols-2 sm:grid-cols-4 gap-3 bg-slate-50 p-3.5 rounded-lg border border-slate-200 text-xs">
            <div>
              <span className="text-slate-500 block">Patient Name:</span>
              <strong className="text-slate-900 text-sm">{patient?.full_name || 'N/A'}</strong>
            </div>
            <div>
              <span className="text-slate-500 block">Patient ID / Code:</span>
              <span className="font-mono font-bold text-slate-800">{patient?.patient_code || 'N/A'}</span>
            </div>
            <div>
              <span className="text-slate-500 block">DOB / Gender:</span>
              <span className="text-slate-800">{patient?.date_of_birth || 'N/A'} ({patient?.gender || 'N/A'})</span>
            </div>
            <div>
              <span className="text-slate-500 block">Rx Number &amp; Date:</span>
              <span className="font-mono font-medium text-slate-800">{prescription.prescription_number}</span>
              <div className="text-[11px] text-slate-500">{new Date(prescription.created_at).toLocaleDateString()}</div>
            </div>
          </div>

          {/* Rx Symbol */}
          <div className="text-3xl font-serif font-black text-slate-900 mb-3 select-none">
            ℞
          </div>

          {/* Medicines Table */}
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead>
                <tr className="border-b-2 border-slate-300 text-slate-600 bg-slate-100">
                  <th className="py-2.5 px-3 font-bold w-12">#</th>
                  <th className="py-2.5 px-3 font-bold">Medicine / Strength</th>
                  <th className="py-2.5 px-3 font-bold">Dosage</th>
                  <th className="py-2.5 px-3 font-bold">Frequency</th>
                  <th className="py-2.5 px-3 font-bold">Duration</th>
                  <th className="py-2.5 px-3 font-bold">Instructions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {items.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-4 text-center text-slate-500">
                      No medicines prescribed.
                    </td>
                  </tr>
                ) : (
                  items.map((item, idx) => (
                    <tr key={item.id || idx}>
                      <td className="py-2.5 px-3 font-mono text-slate-500">{idx + 1}</td>
                      <td className="py-2.5 px-3">
                        <strong className="text-slate-950 font-semibold">
                          {item.medicine_name?.trim() || (
                            !isApproved
                              ? <span className="text-amber-800 italic">Missing (Required)</span>
                              : <span className="text-slate-400">—</span>
                          )}
                        </strong>
                        {item.strength?.trim() ? (
                          <span className="ml-1.5 text-slate-600">({item.strength})</span>
                        ) : !isApproved ? (
                          <span className="ml-1.5 text-[11px] italic text-amber-700">(Strength not specified)</span>
                        ) : null}
                      </td>
                      <td className="py-2.5 px-3 text-slate-700">
                        {renderClinicalCell(item.dosage, { isApproved, required: true })}
                      </td>
                      <td className="py-2.5 px-3 font-medium text-slate-900">
                        {renderClinicalCell(item.frequency, { isApproved, required: true })}
                      </td>
                      <td className="py-2.5 px-3 text-slate-700">
                        {renderClinicalCell(item.duration, { isApproved, required: true })}
                      </td>
                      <td className="py-2.5 px-3 text-slate-700 italic">
                        {renderClinicalCell(item.instructions, { isApproved, required: false })}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          {/* Advice & Follow-up */}
          <div className="mt-6 border-t border-slate-200 pt-4 text-xs space-y-2">
            {prescription.general_advice && (
              <div>
                <strong className="text-slate-800">General Advice / Instructions: </strong>
                <span className="text-slate-700">{prescription.general_advice}</span>
              </div>
            )}
            {prescription.follow_up_date && (
              <div>
                <strong className="text-slate-800">Follow-up Date: </strong>
                <span className="text-slate-700 font-medium">{prescription.follow_up_date}</span>
              </div>
            )}
          </div>

          {/* Signature / Approval Stamp */}
          <div className="mt-10 pt-4 border-t-2 border-slate-200 flex flex-col sm:flex-row items-center justify-between gap-4">
            <div className="text-[11px] text-slate-400">
              Generated via MediScribe AI · Build for Bharat Prototype · Browser Print Output
            </div>

            <div className="text-right">
              {isApproved ? (
                <div className="inline-block border border-emerald-600 bg-emerald-50 px-3.5 py-1.5 rounded text-left">
                  <div className="text-[11px] font-bold text-emerald-800 uppercase tracking-wide">
                    ✓ Digitally Approved
                  </div>
                  <div className="text-[10px] text-emerald-700">
                    {doctor?.full_name} ({doctor?.medical_reg_number})
                  </div>
                  <div className="text-[9px] text-emerald-600">
                    {prescription.approved_at ? new Date(prescription.approved_at).toLocaleString() : ''}
                  </div>
                </div>
              ) : (
                <div className="text-xs text-amber-700 italic font-semibold">
                  [Unapproved Draft — Requires Doctor Sign-off]
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
