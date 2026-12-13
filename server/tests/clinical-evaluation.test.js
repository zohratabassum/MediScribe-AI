import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { openDatabase } from '../db/connection.js';
import { createMedicineCatalogRuntime } from '../services/medicineCatalogRuntime.js';
import { extractClinicalDraft } from '../services/clinicalExtractor.js';

const PATIENT = {
  full_name: 'Synthetic Evaluation Patient',
  patient_code: 'SYN-EVAL-001'
};

function candidateNames(resolution) {
  return [
    resolution.match?.canonicalName,
    ...(resolution.candidates || []).map((candidate) => candidate.canonicalName),
    ...(resolution.alternatives || []).map((candidate) => candidate.canonicalName)
  ].filter(Boolean).map((name) => name.toLowerCase());
}

test('independent synthetic evaluation against the complete bundled RxNorm catalog', async (t) => {
  const db = await openDatabase(':memory:');
  t.after(() => db.close());
  const runtime = createMedicineCatalogRuntime(db);
  const state = await runtime.initialize();
  const matcher = await runtime.getMatcher();

  assert.equal(state.status, 'ready');
  assert.equal(state.conceptCount, 47682);
  assert.equal(state.termCount, 93556);

  for (const [transcript, strength, duration] of [
    ['Prescribe Cetirizine 10 mg ek ek tablet subah aur sham for four days after dinner.', '10 mg', '4 days'],
    ['मेटफॉर्मिन पाँच सौ एमजी एक गोली सुबह और शाम सात दिन खाने के बाद लें।', '500 mg', '7 days'],
    ['ಪ್ಯಾರಾಸಿಟಮಾಲ್ ಐದು ನೂರು ಎಂಜಿ ಒಂದು ಮಾತ್ರೆ ಬೆಳಗ್ಗೆ ಮತ್ತು ಸಂಜೆ ಎರಡು ದಿನ ಊಟದ ನಂತರ ತೆಗೆದುಕೊಳ್ಳಿ.', '500 mg', '2 days']
  ]) {
    const draft = extractClinicalDraft({ transcript, matcher });
    const current = draft.medicines.filter(m => m.intent === 'current_prescription');
    assert.equal(current.length, 1, transcript);
    const [item] = current;
    assert.ok(candidateNames(item.resolution).length, transcript);
    assert.equal(item.fields.strength.value, strength);
    assert.equal(item.fields.dosage.value, '1 tablet');
    assert.equal(item.fields.frequency.value, 'Twice daily');
    assert.equal(item.fields.duration.value, duration);
    assert.equal(draft.requiresClinicianReview, true);
    for (const span of [...item.evidence, ...Object.values(item.fields).flatMap(field => field.evidence)]) {
      assert.equal(transcript.slice(span.start, span.end), span.text);
    }
  }
  const catalogNames = db.prepare(`
    SELECT preferred_name
    FROM medicine_catalog_entries
    WHERE source_name = ?
  `).all(state.sourceName);
  const catalogStart = performance.now();
  let recognizedCatalogConcepts = 0;
  for (const { preferred_name: name } of catalogNames) {
    if (matcher.matchName(name).status !== 'unknown') recognizedCatalogConcepts += 1;
  }
  const catalogLookupMs = performance.now() - catalogStart;
  assert.equal(recognizedCatalogConcepts, state.conceptCount);

  const cases = [
    {
      transcript: 'Prescribe Azithromycin 250 mg 1 tablet once daily for 3 days after food.',
      canonical: 'azithromycin',
      method: 'exact',
      fields: ['250 mg', '1 tablet', 'Once daily', '3 days', 'After food']
    },
    {
      transcript: 'Prescribe Acetaminophen 500 mg 1 tablet twice daily for 5 days before food.',
      canonical: 'acetaminophen',
      method: 'exact',
      fields: ['500 mg', '1 tablet', 'Twice daily', '5 days', 'Before food / empty stomach']
    },
    {
      transcript: 'Prescribe Metformin 500 mg 1 tablet once daily for 30 days with food.',
      canonical: 'metformin',
      method: 'exact',
      fields: ['500 mg', '1 tablet', 'Once daily', '30 days', 'With food']
    },
    {
      transcript: 'Prescribe Ibuprofen 200 mg 1 tablet three times daily for 2 days.',
      canonical: 'ibuprofen',
      method: 'exact',
      fields: ['200 mg', '1 tablet', 'Three times daily', '2 days', '']
    },
    {
      transcript: 'Prescribe Azithromicin 250 mg 1 tablet once daily for 3 days after food.',
      canonical: 'azithromycin',
      method: 'fuzzy',
      fields: ['250 mg', '1 tablet', 'Once daily', '3 days', 'After food']
    },
    {
      transcript: 'Prescribe metformine 500 mg 1 tablet once daily for 30 days with food.',
      canonical: 'metformin',
      method: 'phonetic',
      fields: ['500 mg', '1 tablet', 'Once daily', '30 days', 'With food']
    },
    {
      transcript: 'Prescribe inventedqelvetracin 1 tablet twice daily for 3 days.',
      canonical: null,
      method: 'unknown',
      fields: ['', '1 tablet', 'Twice daily', '3 days', '']
    }
  ];
  const fieldNames = ['strength', 'dosage', 'frequency', 'duration', 'instructions'];
  const extractionStart = performance.now();
  let truePositives = 0;
  let fieldMatches = 0;
  let fieldCount = 0;
  for (const evaluationCase of cases) {
    const extraction = extractClinicalDraft({
      transcript: evaluationCase.transcript,
      matcher,
      selectedPatient: PATIENT
    });
    const item = extraction.medicines[0];
    assert.ok(item, evaluationCase.transcript);
    if (evaluationCase.canonical) {
      assert.ok(
        candidateNames(item.resolution).some((name) =>
          name === evaluationCase.canonical || name.startsWith(`${evaluationCase.canonical} `)),
        `${evaluationCase.transcript}: ${JSON.stringify(candidateNames(item.resolution))}`
      );
      if (evaluationCase.method === 'exact') {
        assert.ok(
          ['exact', 'case_insensitive', 'normalized', 'unicode_normalized']
            .includes(item.resolution.match?.matchingMethod),
          evaluationCase.transcript
        );
      } else {
        assert.equal(item.resolution.match?.matchingMethod, evaluationCase.method, evaluationCase.transcript);
      }
      assert.equal(item.requiresMedicineSelection, evaluationCase.method !== 'exact');
    } else {
      assert.equal(item.unknownMedicine, true);
      assert.equal(item.originalName, 'inventedqelvetracin');
    }
    truePositives += 1;
    for (let index = 0; index < fieldNames.length; index += 1) {
      assert.equal(item.fields[fieldNames[index]].value, evaluationCase.fields[index], evaluationCase.transcript);
      if (evaluationCase.canonical) {
        fieldCount += 1;
        if (item.fields[fieldNames[index]].value === evaluationCase.fields[index]) fieldMatches += 1;
      }
    }
    assert.equal(
      evaluationCase.transcript.slice(item.evidence[0].start, item.evidence[0].end),
      item.originalName
    );
  }
  const extractionLatencyMs = (performance.now() - extractionStart) / cases.length;

  const negativeTranscripts = [
    'Prescribing is difficult.',
    'Take one Tablet after food.',
    'Please drink water and rest.',
    'After the visit, drink water.',
    'The patient prescribed nothing today.'
  ];
  let falsePositives = 0;
  for (const transcript of negativeTranscripts) {
    const extraction = extractClinicalDraft({ transcript, matcher, selectedPatient: PATIENT });
    falsePositives += extraction.medicines.length;
  }
  const precision = truePositives / (truePositives + falsePositives);
  const recall = truePositives / cases.length;
  assert.equal(falsePositives, 0);
  assert.equal(precision, 1);
  assert.equal(recall, 1);
  assert.equal(fieldMatches, fieldCount);

  const sharedTerm = matcher.matchName('Azithromycin');
  assert.equal(sharedTerm.candidates.length, 1);
  console.log(JSON.stringify({
    evaluation: 'synthetic-only, independent RxNorm snapshot checks',
    catalog: {
      concepts: state.conceptCount,
      terms: state.termCount,
      canonicalNamesRecognized: recognizedCatalogConcepts,
      lookupMs: Number(catalogLookupMs.toFixed(2))
    },
    prescriptionCases: cases.length,
    truePositives,
    falsePositives,
    precision,
    recall,
    fieldMatches,
    fieldCount,
    meanExtractionLatencyMs: Number(extractionLatencyMs.toFixed(2)),
    negativeTranscripts: negativeTranscripts.length
  }));
});
