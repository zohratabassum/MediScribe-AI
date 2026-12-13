import { useState } from 'react';

const FIELD_LABELS = {
  chief_complaint: 'Chief complaint',
  diagnosis: 'Explicit diagnosis',
  clinical_notes: 'Clinical notes',
  general_advice: 'General advice',
  follow_up_date: 'Follow-up date'
};

function statusLabel(status) {
  return {
    explicit: 'Explicitly extracted',
    corrected: 'Explicit correction',
    missing: 'Missing',
    ambiguous: 'Ambiguous',
    conflicting: 'Conflicting',
    negated: 'Negated'
  }[status] || status;
}

export default function ClinicalExtractionReview({
  extraction,
  onAddMedicine,
  onApplyField,
  onResolveField,
  onAcknowledgeIdentity,
  onReviewAllergy,
  onReviewExtractionIssues,
  onClose,
  identityMismatchAcknowledged = false,
  reviewedAllergies = [],
  confirmedExtractionKeys = [],
  extractionIssuesReviewed = false
}) {
  const [addedKeys, setAddedKeys] = useState(new Set());
  if (!extraction) return null;

  function addMedicine(item, candidate) {
    onAddMedicine(item, candidate);
    setAddedKeys((previous) => new Set(previous).add(`${item.key}:${candidate?.terminologyId || candidate?.legacyMedicineId || 'original'}`));
  }

  return (
    <section className="space-y-4 rounded-xl border-2 border-indigo-300 bg-indigo-50/60 p-4" aria-labelledby="extraction-review-heading">
      <header className="flex items-start justify-between gap-3">
        <div>
          <h3 id="extraction-review-heading" className="font-bold text-indigo-950">
            Clinical extraction proposals — clinician review required
          </h3>
          <p className="mt-1 text-xs text-indigo-900">
            Nothing below is automatically added to the draft, used to change patient identity, or saved to the allergy profile.
          </p>
        </div>
        <button type="button" onClick={onClose} className="rounded border border-indigo-300 bg-white px-2 py-1 text-xs font-semibold text-indigo-900">
          Close review
        </button>
      </header>

      {extraction.patientIdentity?.mismatch && (
        <div className="space-y-2 rounded-lg border-2 border-red-500 bg-red-50 p-3 text-sm text-red-950" role="alert">
          <strong>Patient identity mismatch — do not change the selected patient automatically.</strong>
          <p className="text-xs">
            Selected patient: {extraction.patientIdentity.selectedPatient?.fullName || 'not selected'}.
            Dictation refers to: {extraction.patientIdentity.mismatches.map((item) => item.value).join(', ')}.
          </p>
          {identityMismatchAcknowledged ? (
            <p className="font-semibold">Selected identity explicitly confirmed for this consultation.</p>
          ) : (
            <button type="button" onClick={onAcknowledgeIdentity} className="rounded bg-red-800 px-3 py-1.5 text-xs font-bold text-white">
              Confirm selected patient; keep identity unchanged
            </button>
          )}
        </div>
      )}

      {extraction.issues?.length > 0 && (
        <div className="space-y-2 rounded-lg border border-red-300 bg-white p-3" role="status">
          <strong className="text-sm text-red-900">Extraction flags</strong>
          <ul className="space-y-2 text-xs">
            {extraction.issues.map((issue, index) => {
              const evidence = Array.isArray(issue.evidence)
                ? issue.evidence
                : issue.evidence ? [issue.evidence] : [];
              return (
                <li key={`${issue.code}:${index}`} className="border-t border-slate-100 pt-2">
                  <span className="font-semibold text-red-800">
                    {String(issue.code || 'review_required').replaceAll('_', ' ')}
                  </span>
                  <span className="ml-2 text-slate-600">({issue.severity || 'review'})</span>
                  {evidence.map((entry, evidenceIndex) => (
                    <blockquote key={`${entry.start}:${evidenceIndex}`} className="mt-1 border-l-2 border-red-200 pl-2 text-slate-600">
                      “{entry.text}”
                    </blockquote>
                  ))}
                </li>
              );
            })}
          </ul>
          {extractionIssuesReviewed ? (
            <p className="text-xs font-semibold text-emerald-800">Flags reviewed. Unselected mentions remain outside the prescription.</p>
          ) : (
            <button
              type="button"
              onClick={onReviewExtractionIssues}
              className="rounded border border-red-300 px-2 py-1 font-semibold text-red-900 hover:bg-red-50"
            >
              I reviewed these flags; keep unselected mentions out of the prescription
            </button>
          )}
        </div>
      )}

      <div className="grid gap-3 md:grid-cols-2">
        {Object.entries(extraction.fields || {}).map(([field, proposal]) => (
          <article key={field} className="rounded-lg border border-slate-200 bg-white p-3 text-xs">
            <div className="flex items-center justify-between gap-2">
              <strong>{FIELD_LABELS[field] || field}</strong>
              <span className={proposal.status === 'conflicting' || proposal.status === 'ambiguous'
                ? 'font-bold text-red-700'
                : proposal.status === 'missing' ? 'text-amber-700' : 'text-slate-600'}>
                {statusLabel(proposal.status)}
              </span>
            </div>
            {proposal.value && <p className="mt-1 text-slate-900">{proposal.value}</p>}
            {proposal.conflictingValues?.length > 0 && (
              <p className="mt-1 text-red-800">Conflicting values: {proposal.conflictingValues.join(' / ')}</p>
            )}
            {proposal.correctionHistory?.length > 0 && (
              <p className="mt-1 text-slate-600">Earlier value(s): {proposal.correctionHistory.map((entry) => entry.value).join(', ')}</p>
            )}
            {proposal.evidence?.map((evidence, index) => (
              <blockquote key={`${evidence.start}:${index}`} className="mt-2 border-l-2 border-indigo-300 pl-2 text-slate-600">
                “{evidence.text}” <span className="font-mono text-[10px]">[{evidence.start}:{evidence.end}]</span>
              </blockquote>
            ))}
            {(proposal.status === 'conflicting' || proposal.status === 'ambiguous') && (
              <button
                type="button"
                onClick={() => onResolveField(field)}
                className="mt-2 rounded border border-red-300 px-2 py-1 font-semibold text-red-800 hover:bg-red-50"
              >
                Mark reviewed after resolving manually
              </button>
            )}
            {(proposal.status === 'explicit' || proposal.status === 'corrected') && proposal.value && (
              <button
                type="button"
                onClick={() => onApplyField(field, proposal)}
                className="mt-2 rounded border border-indigo-300 px-2 py-1 font-semibold text-indigo-800 hover:bg-indigo-100"
              >
                Use only if this field is empty
              </button>
            )}
          </article>
        ))}
      </div>

      {extraction.reportedAllergies?.length > 0 && (
        <div className="space-y-2 rounded-lg border border-amber-400 bg-amber-50 p-3">
          <strong className="text-sm text-amber-950">Reported allergy statements — not profile-confirmed</strong>
          {extraction.reportedAllergies.map((allergy, index) => (
            <div key={`${allergy.evidence.start}:${index}`} className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span>
                {allergy.status === 'explicitly_denied' ? 'Denied: ' : 'Reported: '}
                <strong>{allergy.value}</strong> — “{allergy.evidence.text}”
              </span>
              {reviewedAllergies.includes(index) ? (
                <span className="font-semibold text-emerald-800">Reviewed for this consultation</span>
              ) : (
                <button type="button" onClick={() => onReviewAllergy(index, allergy)} className="rounded border border-amber-500 bg-white px-2 py-1 font-semibold text-amber-900">
                  Record as consultation report only
                </button>
              )}
            </div>
          ))}
          <p className="text-[11px] text-amber-900">This review does not modify the patient’s verified allergy profile.</p>
        </div>
      )}

      {extraction.medicines?.length > 0 && (
        <div className="space-y-3">
          <h4 className="font-semibold text-indigo-950">Medicine mentions and candidates</h4>
          {extraction.medicines.map((item) => {
            const candidates = item.resolution?.candidates || [];
            const currentIntent = item.intent === 'current_prescription';
            const canKeepOriginal = item.resolution?.status === 'unknown';
            return (
              <article key={item.key} className="space-y-2 rounded-lg border border-slate-200 bg-white p-3 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <strong className="text-sm text-slate-950">{item.originalName}</strong>
                  <span className="rounded bg-slate-100 px-2 py-0.5">{item.intent.replaceAll('_', ' ')}</span>
                  <span className={item.resolution?.ambiguityStatus === 'ambiguous' ? 'font-semibold text-amber-800' : 'text-slate-600'}>
                    Match: {item.resolution?.ambiguityStatus || 'unknown'}
                  </span>
                </div>
                {item.evidence?.map((evidence, index) => (
                  <blockquote key={`${evidence.start}:${index}`} className="border-l-2 border-indigo-300 pl-2 text-slate-600">
                    “{evidence.text}” <span className="font-mono text-[10px]">[{evidence.start}:{evidence.end}]</span>
                  </blockquote>
                ))}
                {!currentIntent && item.intent !== 'unspecified' && (
                  <p className="font-medium text-amber-800">
                    This mention is {item.intent.replaceAll('_', ' ')} and is not offered as a prescription item.
                  </p>
                )}
                {item.intent === 'unspecified' && (
                  <p className="text-amber-800">Intent is unclear. Adding it requires explicit clinician action and later confirmation.</p>
                )}
                {candidates.map((candidate) => {
                  const key = `${item.key}:${candidate.terminologyId || candidate.legacyMedicineId || 'candidate'}`;
                  const kind = candidate.matchedTerminology?.kind || 'terminology';
                  return (
                    <div key={key} className="flex flex-wrap items-center justify-between gap-2 rounded border border-slate-200 p-2">
                      <span>
                        <strong>{candidate.canonicalName}</strong> <span className="text-slate-500">({kind}, {candidate.matchingMethod})</span>
                        <span className="block text-[10px] text-slate-500">
                          {candidate.source?.name} · {candidate.sourceIdentifier?.system}:{candidate.sourceIdentifier?.value} · region {candidate.regionalApplicability}
                        </span>
                      </span>
                      {currentIntent || item.intent === 'unspecified' ? (
                        confirmedExtractionKeys.includes(key) ? (
                          <span className="font-semibold text-emerald-800">Clinician confirmed</span>
                        ) : addedKeys.has(key) ? (
                          <span className="font-semibold text-emerald-800">Added as an unconfirmed draft suggestion</span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => addMedicine(item, candidate)}
                            className="rounded bg-indigo-700 px-2 py-1 font-semibold text-white"
                          >
                            Use this candidate in draft
                          </button>
                        )
                      ) : null}
                    </div>
                  );
                })}
                {canKeepOriginal && (currentIntent || item.intent === 'unspecified') && (
                  confirmedExtractionKeys.includes(`${item.key}:original`) ? (
                    <span className="font-semibold text-emerald-800">Clinician confirmed</span>
                  ) : addedKeys.has(`${item.key}:original`) ? (
                    <span className="font-semibold text-emerald-800">Original name kept as an unconfirmed draft suggestion</span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => addMedicine(item, null)}
                      className="rounded border border-amber-500 px-2 py-1 font-semibold text-amber-900"
                    >
                      Keep original name for clinician review
                    </button>
                  )
                )}
                <div className="grid gap-1 text-[11px] text-slate-600 sm:grid-cols-2">
                  {Object.entries(item.fields || {}).map(([field, value]) => (
                    <p key={field}>
                      <strong>{field}:</strong> {value.value || statusLabel(value.status)}
                      {value.conflictingValues?.length > 0 && ` — ${value.conflictingValues.join(' / ')}`}
                    </p>
                  ))}
                </div>
              </article>
            );
          })}
        </div>
      )}

      <p className="text-[11px] text-slate-600">
        Original transcript retained. Similarity is not a clinical probability. Unrecognized or ambiguous medicine names are never silently substituted.
      </p>
    </section>
  );
}
