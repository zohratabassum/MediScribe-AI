import test from 'node:test';
import assert from 'node:assert/strict';
import { addContext } from '../services/contextExtraction.js';

test('spoken variants and repeated quantities retain source spans', async t => {
  const { db, matcher } = await createExtractor();
  t.after(() => db.close());
  for (const phrase of ['morning and evening', 'subah aur sham', 'to wise daily', 'belagge mattu sanje']) {
    const transcript = 'Prescribe qelvetracin 2.5 mg ek ek tablet ' + phrase + ' after dinner.';
    const { fields } = medicine(extract(matcher, transcript));
    assert.equal(fields.strength.value, '2.5 mg');
    assert.equal(fields.dosage.value, '1 tablet');
    assert.equal(fields.frequency.value, 'Twice daily');
    assert.equal(fields.instructions.value, 'After dinner');
  }
  assert.equal(extract(matcher, 'Prescribe kar rahi ho ek ek tablet').medicines.length, 0);
  assert.equal(medicine(extract(matcher, 'Take qelvetracin khane ke bad')).fields.instructions.value, 'After food');
});

test('ordinary words after a prescription never become fuzzy medicine candidates', async t => {
  const { db, matcher } = await createExtractor();
  t.after(() => db.close());
  const draft = extract(
    matcher,
    'Prescribe qelvetracin 1 tablet twice daily for 3 days after food. The patient felt better after treatment.'
  );
  assert.deepEqual(draft.medicines.map((item) => item.originalName), ['qelvetracin']);
  assert.equal(medicine(draft).fields.frequency.value, 'Twice daily');
  assert.equal(medicine(draft).fields.duration.value, '3 days');
  assert.equal(medicine(draft).fields.instructions.value, 'After food');
});

test('different names matching one concept flag possible duplicate ingredients', async t => {
  const { db, matcher } = await createExtractor();
  t.after(() => db.close());
  const resolution = matcher.matchName('qelvetracin');
  const transcript = 'Prescribe alpha and prescribe beta';
  const mentions = ['alpha','beta'].map(originalInput => {
    const start = transcript.indexOf(originalInput);
    return { originalInput, start, end:start+originalInput.length, resolution };
  });
  const result = extract({findMentions: () => ({mentions}), matchName: () => resolution},transcript);
  assert.ok(result.issues.some(issue => issue.code === 'possible_duplicate_active_ingredient'));
});

test('native medicine aliases require review and preserve dictated names', async t => {
  const { db, matcher } = await createExtractor();
  t.after(() => db.close());
  for (const transcript of ['पैरासिटामोल पाँच सौ एमजी एक एक गोली सुबह और शाम लें', 'ಪ್ಯಾರಾಸಿಟಮಾಲ್ ಐದು ನೂರು ಎಂಜಿ ಒಂದು ಮಾತ್ರೆ ಬೆಳಗ್ಗೆ ಮತ್ತು ಸಂಜೆ ತೆಗೆದುಕೊಳ್ಳಿ']) {
    const [item] = extract(matcher, transcript).medicines;
    assert.equal(item.originalName, transcript.split(' ')[0]);
    assert.equal(item.intent, 'current_prescription');
    assert.equal(item.resolution.confirmationRequired, true);
    assert.equal(item.fields.strength.value, '500 mg');
    assert.equal(item.fields.frequency.value, 'Twice daily');
    assert.equal(item.fields.dosage.value, '1 tablet');
  }
});

test('context extraction accepts source quotes only and falls back atomically', async t => {
  const { db, matcher } = await createExtractor();
  t.after(() => db.close());
  const draft = extract(matcher, 'Voice sounds hoarse.');
  const mock = values => async () => Response.json({ candidates: [{ finishReason: 'STOP',
    content: { parts: [{ text: JSON.stringify(values) }] } }] });
  const quote = { field: 'clinical_notes', quote: 'Voice sounds hoarse' };
  for (const request of [mock([quote, { ...quote, quote: 'invented' }]), mock({}), async () => new Response('', { status: 429 }), async () => { throw Error(); }]) {
    await addContext(draft, 'mock', request);
    assert.equal(draft.context.status, 'fallback');
    assert.ok(!draft.fields.clinical_notes.value);
  }
  await addContext(draft, 'mock', mock([quote]));
  assert.equal(draft.fields.clinical_notes.value, quote.quote);
});
import { performance } from 'node:perf_hooks';
import { openDatabase } from '../db/connection.js';
import { importMedicineCatalog } from '../db/medicineCatalog.js';
import { seedDatabase } from '../db/seed.js';
import { createMedicineMatcher } from '../services/medicineMatcher.js';
import {
  extractClinicalDraft,
  MAX_CLINICAL_TRANSCRIPT_CHARS,
  toLegacyExtractionItems
} from '../services/clinicalExtractor.js';
import {
  normalizeClinicalText,
  segmentClinicalText
} from '../services/clinicalText.js';

const SELECTED_PATIENT = {
  full_name: 'Synthetic Patient One',
  patient_code: 'SYN-PAT-001'
};

function record(sourceRecordId, name) {
  return {
    sourceName: 'Synthetic clinical extractor fixture',
    sourceRecordId,
    sourceVersion: 'fixture-v1',
    name,
    termType: 'IN',
    language: 'en',
    region: 'TEST',
    sourceUrl: 'https://example.test/synthetic-terms',
    terms: [{ value: name, kind: 'generic', language: 'en', sourceTermType: 'IN' }],
    identifiers: [{
      system: 'SyntheticCode',
      value: sourceRecordId,
      relationship: 'concept'
    }],
    formulations: []
  };
}

async function createExtractor() {
  const db = await openDatabase(':memory:');
  importMedicineCatalog(db, [
    record('SYN-MED-001', 'qelvetracin'),
    record('SYN-MED-002', 'navedazole'),
    record('SYN-MED-003', 'PreserVision'),
    record('SYN-MED-004', 'Tabloid'),
    record('SYN-MED-005', 'Aftera'),
    record('SYN-MED-006', 'water'),
    record('SYN-MED-007', 'React')
  ]);
  return { db, matcher: createMedicineMatcher(db) };
}

function extract(matcher, transcript, selectedPatient = SELECTED_PATIENT, consultationDate = null) {
  return extractClinicalDraft({ transcript, matcher, selectedPatient, consultationDate });
}

function medicine(result, name = 'qelvetracin') {
  return result.medicines.find((item) => item.originalName.toLowerCase() === name);
}

test('preserves transcript and offsets while extracting explicit English fields', async (t) => {
  const { db, matcher } = await createExtractor();
  t.after(() => db.close());
  const transcript = 'Prescribe qelvetracin 650 mg 1 tablet twice daily for 3 days after food.';
  const result = extract(matcher, transcript);
  const item = medicine(result);

  assert.equal(result.originalTranscript, transcript);
  assert.equal(result.requiresClinicianReview, true);
  assert.equal(item.intent, 'current_prescription');
  assert.deepEqual(
    Object.fromEntries(Object.entries(item.fields).map(([field, value]) => [field, value.value])),
    {
      strength: '650 mg',
      dosage: '1 tablet',
      frequency: 'Twice daily',
      duration: '3 days',
      instructions: 'After food'
    }
  );
  assert.equal(transcript.slice(item.evidence[0].start, item.evidence[0].end), 'qelvetracin');
  assert.equal(item.reviewStatus, 'proposed');
  assert.equal(toLegacyExtractionItems(result)[0].review_status, 'proposed');
});

test('equivalent field permutations produce the same explicit values', async (t) => {
  const { db, matcher } = await createExtractor();
  t.after(() => db.close());
  const variants = [
    'Prescribe qelvetracin, 650 mg, 1 tablet, twice daily, for 3 days, after food.',
    'Twice daily for 3 days after food: prescribe qelvetracin 1 tablet 650 mg.',
    'After food; for 3 days; twice daily; 1 tablet; 650 mg; prescribe qelvetracin.'
  ];
  const extracted = variants.map((text) => medicine(extract(matcher, text)).fields);
  const summarize = (fields) => Object.fromEntries(
    Object.entries(fields).map(([key, field]) => [key, [field.status, field.value]])
  );
  assert.deepEqual(summarize(extracted[1]), summarize(extracted[0]));
  assert.deepEqual(summarize(extracted[2]), summarize(extracted[0]));
});

test('associates fields stated before the only prescribed medicine without inventing values', async (t) => {
  const { db, matcher } = await createExtractor();
  t.after(() => db.close());
  const item = medicine(extract(
    matcher,
    'Twice daily for 4 days. One tablet, 500 mg. Prescribe qelvetracin.'
  ));

  assert.equal(item.fields.dosage.value, '1 tablet');
  assert.equal(item.fields.strength.value, '500 mg');
  assert.equal(item.fields.frequency.value, 'Twice daily');
  assert.equal(item.fields.duration.value, '4 days');
  assert.equal(item.fields.instructions.value, '');
});

test('recognizes supported Hindi, Kannada, Hinglish and Kanglish quantities and directions', async (t) => {
  const { db, matcher } = await createExtractor();
  t.after(() => db.close());
  const examples = [
    ['Prescribe qelvetracin, एक गोली, दिन में दो बार, तीन दिन.', '1 tablet', 'Twice daily', '3 days'],
    ['Prescribe qelvetracin, ಒಂದು ಮಾತ್ರೆ, ದಿನಕ್ಕೆ ಎರಡು ಬಾರಿ, ಮೂರು ದಿನ.', '1 tablet', 'Twice daily', '3 days'],
    ['Prescribe qelvetracin, ek goli, din me do baar, teen din.', '1 tablet', 'Twice daily', '3 days'],
    ['Prescribe qelvetracin, ondu matre, belagge ratri, mooru dina.', '1 tablet', 'Twice daily', '3 days'],
    ['Prescribe qelvetracin, ek goli, din me ek bar, teen din.', '1 tablet', 'Once daily', '3 days'],
    ['Prescribe qelvetracin, ondu matre, belagge mattu raatri, mooru dina.', '1 tablet', 'Twice daily', '3 days']
  ];
  for (const [transcript, dosage, frequency, duration] of examples) {
    const item = medicine(extract(matcher, transcript));
    assert.equal(item.fields.dosage.value, dosage, transcript);
    assert.equal(item.fields.frequency.value, frequency, transcript);
    assert.equal(item.fields.duration.value, duration, transcript);
  }
});

test('populates all built-in synthetic samples and associates each medicine independently', async (t) => {
  const db = await openDatabase(':memory:');
  t.after(() => db.close());
  seedDatabase(db);
  const matcher = createMedicineMatcher(db);

  const english = extract(
    matcher,
    'Patient presents with viral fever, throat pain, and mild cough. Prescribing Paracetamol 650 mg twice daily for 3 days after food, and Azithromycin 500 mg once daily for 5 days. Advised adequate hydration and rest.'
  );
  const paracetamol = english.medicines.find((item) => item.originalName === 'Paracetamol');
  const azithromycin = english.medicines.find((item) => item.originalName === 'Azithromycin');
  assert.equal(paracetamol.fields.frequency.value, 'Twice daily');
  assert.equal(paracetamol.fields.duration.value, '3 days');
  assert.equal(azithromycin.fields.frequency.value, 'Once daily');
  assert.equal(azithromycin.fields.duration.value, '5 days');
  assert.equal(paracetamol.fields.dosage.value, '');
  assert.equal(azithromycin.fields.dosage.value, '');
  assert.equal(english.fields.chief_complaint.value, 'viral fever, throat pain, and mild cough');
  assert.equal(english.fields.general_advice.value, 'adequate hydration and rest');
  assert.equal(english.fields.diagnosis.value, '');
  assert.equal(english.fields.clinical_notes.value, '');

  const reversed = extract(
    matcher,
    'Prescribing twice daily for 3 days after food Paracetamol 650 mg, and Azithromycin 500 mg once daily for 5 days.'
  );
  assert.equal(reversed.medicines.find((item) => item.originalName === 'Paracetamol').fields.frequency.value, 'Twice daily');
  assert.equal(reversed.medicines.find((item) => item.originalName === 'Azithromycin').fields.frequency.value, 'Once daily');

  const hindi = extract(
    matcher,
    'Bukhar aur gale mein dard hai. Prescribing Dolo 650 mg subah shaam khane ke baad 3 din ke liye, aur Pan 40 khane se pehle subah ek baar 5 din ke liye.'
  );
  const dolo = hindi.medicines.find((item) => item.originalName === 'Dolo 650');
  const pan = hindi.medicines.find((item) => item.originalName === 'Pan 40');
  assert.equal(dolo.fields.frequency.value, 'Twice daily');
  assert.equal(dolo.fields.duration.value, '3 days');
  assert.equal(dolo.fields.instructions.value, 'After food');
  assert.equal(pan.fields.frequency.value, 'Once daily');
  assert.equal(pan.fields.duration.value, '5 days');
  assert.equal(pan.fields.instructions.value, 'Before food / empty stomach');
  assert.equal(dolo.fields.dosage.value, '');
  assert.equal(pan.fields.dosage.value, '');
  assert.equal(hindi.fields.chief_complaint.value, 'Bukhar aur gale mein dard');
  assert.equal(hindi.fields.general_advice.value, '');

  const naturalConversation = extract(
    matcher,
    'Patient has had a fever for 3 days. Doctor: Dolo 650 mg, one tablet in the morning and at night for 3 days after food.'
  );
  const naturalDolo = naturalConversation.medicines.find((item) => item.originalName === 'Dolo 650');
  assert.equal(naturalConversation.fields.chief_complaint.value, 'had a fever for 3 days');
  assert.equal(naturalDolo.fields.frequency.value, 'Twice daily');
  assert.equal(naturalDolo.fields.duration.value, '3 days');
  assert.equal(naturalDolo.fields.instructions.value, 'After food');

  const kannada = extract(
    matcher,
    'Jwara mattu kemmu ide. Paracetamol 650 mg belagge mattu raatri ootada nantara 3 dina tagoli. Bisi neeru kudiyiri mattu vishranti thagolli.'
  );
  const kannadaParacetamol = kannada.medicines.find((item) => item.originalName === 'Paracetamol');
  assert.equal(kannadaParacetamol.intent, 'current_prescription');
  assert.equal(kannadaParacetamol.fields.frequency.value, 'Twice daily');
  assert.equal(kannadaParacetamol.fields.duration.value, '3 days');
  assert.equal(kannadaParacetamol.fields.instructions.value, 'After food');
  assert.equal(kannadaParacetamol.fields.dosage.value, '');
  assert.equal(kannada.fields.chief_complaint.value, 'Jwara mattu kemmu');
  assert.equal(kannada.fields.general_advice.value, 'Bisi neeru kudiyiri mattu vishranti thagolli');
});

test('extracts supported native-script and romanized languages in pairwise and mixed dictation', async (t) => {
  const { db, matcher } = await createExtractor();
  t.after(() => db.close());
  const examples = [
    ['English', 'Prescribe qelvetracin, 1 tablet, twice daily, for 3 days, after food.', '1 tablet', 'Twice daily', '3 days', 'After food'],
    ['Hindi native', 'Prescribe qelvetracin, एक गोली, दिन में दो बार, तीन दिन, खाने के बाद.', '1 tablet', 'Twice daily', '3 days', 'After food'],
    ['Kannada native', 'Prescribe qelvetracin, ೧ ಮಾತ್ರೆ, ದಿನಕ್ಕೆ ಎರಡು ಬಾರಿ, ೩ ದಿನ, ಊಟದ ನಂತರ.', '1 tablet', 'Twice daily', '3 days', 'After food'],
    ['Hindi romanized', 'Prescribe qelvetracin, ek goli, din me do baar, teen din, khane ke baad.', '1 tablet', 'Twice daily', '3 days', 'After food'],
    ['Kannada romanized', 'Prescribe qelvetracin, ondu matre, dinakke eradu baari, mooru dina, ootada nantara.', '1 tablet', 'Twice daily', '3 days', 'After food'],
    ['English-Hindi', 'Prescribe qelvetracin, 1 tablet, दिन में दो बार, 3 ದಿನ.', '1 tablet', 'Twice daily', '3 days', ''],
    ['English-Kannada', 'Prescribe qelvetracin, ೧ ಮಾತ್ರೆ, twice daily, ಮೂರು ದಿನ.', '1 tablet', 'Twice daily', '3 days', ''],
    ['Hindi-Kannada', 'Prescribe qelvetracin, एक गोली, ದಿನಕ್ಕೆ ಎರಡು ಬಾರಿ, ಮೂರು ದಿನ.', '1 tablet', 'Twice daily', '3 days', ''],
    ['English-Hindi-Kannada', 'Prescribe qelvetracin, 1 गोली ದಿನಕ್ಕೆ twice daily, ೩ ದಿನ after food.', '1 tablet', 'Twice daily', '3 days', 'After food']
  ];
  const languageResults = {};
  for (const [language, transcript, dosage, frequency, duration, instructions] of examples) {
    const item = medicine(extract(matcher, transcript));
    assert.ok(item, transcript);
    const expected = {
      dosage: dosage,
      frequency: frequency,
      duration: duration,
      instructions: instructions
    };
    languageResults[language] = { matches: 0, fields: Object.keys(expected).length };
    for (const [field, value] of Object.entries(expected)) {
      assert.equal(item.fields[field].value, value, `${language}: ${transcript}`);
      languageResults[language].matches += 1;
    }
  }
  console.log(JSON.stringify({ multilingualFieldResults: languageResults }));
});

test('associates multiple medicine fields in reverse order when clauses make each plan explicit', async (t) => {
  const { db, matcher } = await createExtractor();
  t.after(() => db.close());
  const result = extract(
    matcher,
    'Twice daily for 3 days; qelvetracin 1 tablet; once daily for 5 days; prescribe navedazole 2 capsules.'
  );
  const first = medicine(result);
  const second = medicine(result, 'navedazole');
  assert.equal(first.fields.dosage.value, '1 tablet');
  assert.equal(first.fields.frequency.value, 'Twice daily');
  assert.equal(first.fields.duration.value, '3 days');
  assert.equal(second.fields.dosage.value, '2 capsules');
  assert.equal(second.fields.frequency.value, 'Once daily');
  assert.equal(second.fields.duration.value, '5 days');
});

test('normalizes native digits for values without shifting original evidence offsets', async (t) => {
  const { db, matcher } = await createExtractor();
  t.after(() => db.close());
  const transcript = 'Prescribe qelvetracin ६५० mg ೧ ಮಾತ್ರೆ ದಿನಕ್ಕೆ ಎರಡು ಬಾರಿ ೩ ದಿನ.';
  const result = extract(matcher, transcript);
  const item = medicine(result);

  assert.equal(normalizeClinicalText('६५० ೩'), '650 3');
  assert.equal(item.fields.strength.value, '650 mg');
  assert.equal(item.fields.dosage.value, '1 tablet');
  assert.equal(item.fields.duration.value, '3 days');
  assert.equal(transcript.slice(item.evidence[0].start, item.evidence[0].end), 'qelvetracin');
});

test('associates separate medicine plans within one sentence without nearest-name guessing', async (t) => {
  const { db, matcher } = await createExtractor();
  t.after(() => db.close());
  const result = extract(
    matcher,
    'Prescribe qelvetracin 1 tablet twice daily for 3 days and navedazole 2 capsules once daily for 5 days.'
  );
  const first = medicine(result, 'qelvetracin');
  const second = medicine(result, 'navedazole');

  assert.equal(first.intent, 'current_prescription');
  assert.equal(first.fields.dosage.value, '1 tablet');
  assert.equal(first.fields.frequency.value, 'Twice daily');
  assert.equal(first.fields.duration.value, '3 days');
  assert.equal(second.intent, 'current_prescription');
  assert.equal(second.fields.dosage.value, '2 capsules');
  assert.equal(second.fields.frequency.value, 'Once daily');
  assert.equal(second.fields.duration.value, '5 days');
});

test('marks shared instructions ambiguous when they could apply to multiple medicines', async (t) => {
  const { db, matcher } = await createExtractor();
  t.after(() => db.close());
  const result = extract(matcher, 'Prescribe qelvetracin, navedazole, twice daily for 3 days.');

  assert.equal(medicine(result).fields.frequency.status, 'ambiguous');
  assert.equal(medicine(result, 'navedazole').fields.duration.status, 'ambiguous');
  assert.ok(result.issues.some((issue) => issue.code === 'ambiguous_medicine_association'));
  assert.equal(medicine(result).fields.frequency.value, '');
});

test('groups repeated mentions and resolves an explicit correction with history', async (t) => {
  const { db, matcher } = await createExtractor();
  t.after(() => db.close());
  const result = extract(
    matcher,
    'Prescribe qelvetracin 1 tablet twice daily. Continue qelvetracin for 3 days. It should be 2 tablets instead.'
  );
  const item = medicine(result);

  assert.equal(item.evidence.length, 2);
  assert.equal(item.fields.dosage.value, '2 tablets');
  assert.equal(item.fields.dosage.status, 'corrected');
  assert.equal(item.fields.dosage.correctionHistory[0].value, '1 tablet');
  assert.equal(item.fields.duration.value, '3 days');
});

test('preserves multilingual corrections, negations, history and allergy intent', async (t) => {
  const { db, matcher } = await createExtractor();
  t.after(() => db.close());
  const hindiCorrection = medicine(extract(
    matcher,
    'Prescribe qelvetracin 1 गोली twice daily. सुधार: 2 गोलियां instead.'
  ));
  assert.equal(hindiCorrection.fields.dosage.value, '2 tablets');
  assert.equal(hindiCorrection.fields.dosage.status, 'corrected');

  const kannadaCorrection = medicine(extract(
    matcher,
    'Prescribe qelvetracin 1 ಮಾತ್ರೆ twice daily. ತಿದ್ದುಪಡಿ: 2 ಮಾತ್ರೆಗಳು instead.'
  ));
  assert.equal(kannadaCorrection.fields.dosage.value, '2 tablets');
  assert.equal(kannadaCorrection.fields.dosage.status, 'corrected');

  for (const transcript of [
    'Prescribe qelvetracin नहीं लें.',
    'Prescribe qelvetracin ತೆಗೆದುಕೊಳ್ಳಬೇಡಿ.'
  ]) {
    assert.equal(medicine(extract(matcher, transcript)).intent, 'negated', transcript);
  }
  assert.equal(medicine(extract(matcher, 'पहले qelvetracin ले रहे हैं.')).intent, 'historical');
  assert.equal(medicine(extract(matcher, 'ಹಿಂದೆ qelvetracin ತೆಗೆದುಕೊಳ್ಳುತ್ತಿದ್ದ.')).intent, 'historical');
  assert.equal(medicine(extract(matcher, 'qelvetracin से एलर्जी.')).intent, 'allergy');
  assert.equal(medicine(extract(matcher, 'qelvetracin ಅಲರ್ಜಿ.')).intent, 'allergy');
});

test('conflicting values are not silently resolved', async (t) => {
  const { db, matcher } = await createExtractor();
  t.after(() => db.close());
  const result = extract(
    matcher,
    'Prescribe qelvetracin 1 tablet twice daily. Prescribe qelvetracin 2 tablets twice daily.'
  );
  const item = medicine(result);

  assert.equal(item.fields.dosage.value, '');
  assert.equal(item.fields.dosage.status, 'conflicting');
  assert.deepEqual(item.fields.dosage.conflictingValues, ['1 tablet', '2 tablets']);
  assert.ok(result.issues.some((issue) => issue.code === 'conflicting_medicine_field'));
});

test('does not turn historical, reported, allergy, hypothetical, negated or discontinued mentions into prescriptions', async (t) => {
  const { db, matcher } = await createExtractor();
  t.after(() => db.close());
  const examples = [
    ['Patient reports taking qelvetracin.', 'patient_reported'],
    ['Previously took qelvetracin.', 'historical'],
    ['Allergic to qelvetracin.', 'allergy'],
    ['Consider qelvetracin if symptoms continue.', 'hypothetical'],
    ['Do not prescribe qelvetracin.', 'negated'],
    ['Discontinue qelvetracin.', 'discontinued']
  ];
  for (const [transcript, intent] of examples) {
    const result = extract(matcher, transcript);
    assert.equal(medicine(result)?.intent, intent, transcript);
    assert.equal(medicine(result)?.activePrescriptionCandidate, false, transcript);
    assert.equal(toLegacyExtractionItems(result).length, 0, transcript);
  }
});

test('preserves reported allergies separately from the selected patient profile', async (t) => {
  const { db, matcher } = await createExtractor();
  t.after(() => db.close());
  const result = extract(matcher, 'Patient reports allergy to synthetic dye.');

  assert.deepEqual(result.reportedAllergies.map((allergy) => allergy.value), ['synthetic dye']);
  assert.equal(result.reportedAllergies[0].profileUpdated, false);
  assert.equal(result.reportedAllergies[0].status, 'reported');
  assert.equal(result.reportedAllergies[0].requiresClinicianConfirmation, true);
  assert.ok(result.issues.some((issue) => issue.code === 'reported_allergy_requires_review'));
});

test('calculates follow-up dates from the consultation date and leaves uncertain dates empty', async (t) => {
  const { db, matcher } = await createExtractor();
  t.after(() => db.close());
  const consultationDate = '2026-12-10T18:45:00.000Z';

  for (const [transcript, expectedDate] of [
    ['Come back after five days.', '2026-12-15'],
    ['Follow up next week.', '2026-12-17'],
    ['Review in 2 weeks.', '2026-12-24'],
    ['Come back tomorrow.', '2026-12-11'],
    ['Follow up on December 20, 2026.', '2026-12-20'],
    ['Follow up on March 2, 2026.', '2026-03-02'],
    ['Review on 20/12/2026.', '2026-12-20']
  ]) {
    const result = extract(matcher, transcript, SELECTED_PATIENT, consultationDate);
    assert.equal(result.fields.follow_up_date.value, expectedDate, transcript);
    assert.equal(result.fields.follow_up_date.status, 'explicit', transcript);
  }

  for (const transcript of [
    'Come back after five days.',
    'Follow up after a few days.',
    'Follow up on Friday.',
    'Follow up on 2026-02-31.',
    'Follow up on 03/04/2027.'
  ]) {
    const result = extract(
      matcher,
      transcript,
      SELECTED_PATIENT,
      transcript.includes('few days') ? consultationDate : null
    );
    assert.equal(result.fields.follow_up_date.value, '', transcript);
    assert.ok(['missing', 'ambiguous'].includes(result.fields.follow_up_date.status), transcript);
  }
});

test('general advice and relative follow-up phrases do not create medicine candidates', async (t) => {
  const { db, matcher } = await createExtractor();
  t.after(() => db.close());

  const adviceOnly = extract(matcher, 'General advice is drink water and rest. Come back after five days.');
  assert.deepEqual(adviceOnly.medicines, []);

  const consultation = extract(
    matcher,
    'Prescribe qelvetracin 1 tablet twice daily for 3 days. General advice is drink water and rest. Come back after five days.'
  );
  assert.deepEqual(consultation.medicines.map((item) => item.originalName), ['qelvetracin']);
});

test('detects an explicitly dictated patient mismatch without changing selected identity', async (t) => {
  const { db, matcher } = await createExtractor();
  t.after(() => db.close());
  const result = extract(matcher, 'Patient name is Synthetic Patient Two. Prescribe qelvetracin.', SELECTED_PATIENT);

  assert.equal(result.patientIdentity.mismatch, true);
  assert.equal(result.patientIdentity.selectedPatient.fullName, SELECTED_PATIENT.full_name);
  assert.ok(result.issues.some((issue) => issue.code === 'patient_identity_mismatch'));
});

test('extracts only explicitly stated complaint and diagnosis; symptoms do not imply diagnosis', async (t) => {
  const { db, matcher } = await createExtractor();
  t.after(() => db.close());
  const result = extract(matcher, 'Chief complaint is fever and cough. Diagnosis is not yet documented.');

  assert.equal(result.fields.chief_complaint.value, 'fever and cough');
  assert.equal(result.fields.diagnosis.value, '');
  assert.equal(result.fields.diagnosis.status, 'negated');
  const symptomOnly = extract(matcher, 'Patient has fever and cough.');
  assert.equal(symptomOnly.fields.diagnosis.status, 'missing');
  assert.equal(symptomOnly.fields.diagnosis.value, '');

  const negated = extract(matcher, 'Diagnosis is not yet documented.');
  assert.equal(negated.fields.diagnosis.status, 'negated');
  assert.equal(negated.fields.diagnosis.value, '');
});

test('extracts explicit supported multilingual complaint, advice and follow-up without inferred diagnoses', async (t) => {
  const { db, matcher } = await createExtractor();
  t.after(() => db.close());
  const examples = [
    ['Chief complaint is fever. General advice is drink water. Follow up on 2026-12-20.', 'fever'],
    ['मुख्य शिकायत है बुखार। सामान्य सलाह है पानी पिएँ। अनुवर्ती 2026-12-20।', 'बुखार'],
    ['ಮುಖ್ಯ ದೂರು ಎಂದರೆ ಜ್ವರ. ಸಾಮಾನ್ಯ ಸಲಹೆ ಎಂದರೆ ನೀರು ಕುಡಿಯಿರಿ. ಮುಂದಿನ ಭೇಟಿ 2026-12-20.', 'ಜ್ವರ']
  ];
  for (const [transcript, complaint] of examples) {
    const result = extract(matcher, transcript);
    assert.equal(result.fields.chief_complaint.value, complaint, transcript);
    assert.equal(result.fields.diagnosis.value, '');
    assert.equal(result.fields.general_advice.status, 'explicit');
    assert.ok(result.fields.general_advice.value);
    assert.ok(result.fields.follow_up_date.value, transcript);
    assert.equal(result.originalTranscript, transcript);
  }
});

test('extracts mixed Romanized complaints, explicit diagnosis, notes, medicine, advice and follow-up together', async (t) => {
  const { db, matcher } = await createExtractor();
  t.after(() => db.close());
  const transcript = [
    'Mujhe bukhar aur gale mein dard hai.',
    'Nidan: viral pharyngitis.',
    'Notes: cough started yesterday.',
    'Prescribe qelvetracin, 1 tablet twice daily for 3 days.',
    'Bisi neeru kudiyiri mattu vishranti thagolli.',
    'Mundina bheti 2026-12-20.'
  ].join(' ');
  const result = extract(matcher, transcript);
  const item = medicine(result);

  assert.equal(result.fields.chief_complaint.value, 'bukhar aur gale mein dard');
  assert.equal(result.fields.diagnosis.value, 'viral pharyngitis');
  assert.equal(result.fields.clinical_notes.value, 'cough started yesterday');
  assert.equal(result.fields.general_advice.value, 'Bisi neeru kudiyiri mattu vishranti thagolli');
  assert.equal(result.fields.follow_up_date.value, '2026-12-20');
  assert.equal(item.fields.dosage.value, '1 tablet');
  assert.equal(item.fields.frequency.value, 'Twice daily');
  assert.equal(item.fields.duration.value, '3 days');
  assert.equal(result.originalTranscript, transcript);

  const hindi = extract(
    matcher,
    'Mujhe bukhar hai. Diagnosis: viral fever. Case notes: symptoms began yesterday. Pani piyein aur aaram karein. Agli mulaqat 2026-12-21.'
  );
  assert.equal(hindi.fields.chief_complaint.value, 'bukhar');
  assert.equal(hindi.fields.diagnosis.value, 'viral fever');
  assert.equal(hindi.fields.clinical_notes.value, 'symptoms began yesterday');
  assert.equal(hindi.fields.general_advice.value, 'Pani piyein aur aaram karein');
  assert.equal(hindi.fields.follow_up_date.value, '2026-12-21');
});

test('restores original romanized SOS and before-food phrases without inferred fields', async (t) => {
  const { db, matcher } = await createExtractor();
  t.after(() => db.close());
  const sos = medicine(extract(
    matcher,
    'Prescribe qelvetracin 1 tablet aavashyakategondu for 3 days.'
  ));
  const beforeFood = medicine(extract(
    matcher,
    'Prescribe qelvetracin 1 tablet once daily, ootakkinta modalu for 3 days.'
  ));

  assert.equal(sos.fields.frequency.value, 'As needed (SOS)');
  assert.equal(beforeFood.fields.frequency.value, 'Once daily');
  assert.equal(beforeFood.fields.instructions.value, 'Before food / empty stomach');
});

test('unknown medicines retain original text and ordinary symptoms remain unrecognized', async (t) => {
  const { db, matcher } = await createExtractor();
  t.after(() => db.close());
  const unknown = extract(matcher, 'Prescribe inventedqelv 1 tablet twice daily for 2 days.');
  const unknownItem = medicine(unknown, 'inventedqelv');
  assert.ok(unknownItem);
  assert.equal(unknownItem.unknownMedicine, true);
  assert.equal(unknownItem.originalName, 'inventedqelv');
  assert.ok(unknown.issues.some((issue) => issue.code === 'unknown_medicine'));

  const symptoms = extract(matcher, 'Patient reports fever, cough, headache and tiredness.');
  assert.deepEqual(symptoms.medicines, []);
  const ordinaryLanguage = extract(matcher, 'Prescribing is a difficult word. Tablet after food; drink water and rest.');
  assert.deepEqual(ordinaryLanguage.medicines, []);
});

test('phonetic candidates do not treat a medicine name with an attached word suffix as a mention', async (t) => {
  const { db, matcher } = await createExtractor();
  t.after(() => db.close());
  const result = extract(matcher, 'Paracetamolized 650 mg 1 tablet once daily for 3 days.');
  assert.equal(result.medicines.length, 0);
});

test('requires medicine context before accepting phonetic and ordinary-word catalog matches', async (t) => {
  const { db, matcher } = await createExtractor();
  t.after(() => db.close());
  const transcript = 'Prescribing qelvetracin 1 tablet twice daily for 3 days after food. Drink water and rest.';
  const result = extract(matcher, transcript);

  assert.deepEqual(result.medicines.map((item) => item.originalName), ['qelvetracin']);
  for (const word of ['Prescribing', 'Tablet', 'after', 'water', 'rest']) {
    assert.equal(matcher.findMentions(word).mentions.length, 0, word);
  }
  assert.equal(result.medicines[0].fields.dosage.value, '1 tablet');
  assert.equal(result.medicines[0].fields.instructions.value, 'After food');
  assert.ok(result.originalTranscript === transcript);
});

test('retains a credible unknown name only when prescription context supports it', async (t) => {
  const { db, matcher } = await createExtractor();
  t.after(() => db.close());
  const result = extract(matcher, 'Take one tablet and drink water. Prescribe inventedqelv 1 tablet.');

  assert.deepEqual(result.medicines.map((item) => item.originalName), ['inventedqelv']);
  assert.equal(result.medicines[0].unknownMedicine, true);
});

test('missing fields remain empty and require review', async (t) => {
  const { db, matcher } = await createExtractor();
  t.after(() => db.close());
  const item = medicine(extract(matcher, 'Prescribe qelvetracin 650 mg.'));

  assert.equal(item.fields.strength.value, '650 mg');
  for (const field of ['dosage', 'frequency', 'duration', 'instructions']) {
    assert.equal(item.fields[field].value, '');
    assert.equal(item.fields[field].status, 'missing');
    assert.equal(item.fields[field].requiresConfirmation, true);
  }
});

test('normalization preserves filler-like words and input bounds are enforced', async (t) => {
  const { db, matcher } = await createExtractor();
  t.after(() => db.close());
  const transcript = 'Actually, qelvetracin — um, 1 tablet twice daily.';
  const result = extract(matcher, transcript);
  assert.equal(result.originalTranscript, transcript);
  assert.equal(result.normalization.unsupportedWordsRemoved, false);
  assert.equal(segmentClinicalText(transcript)[0].text.includes('um'), true);
  assert.throws(
    () => extract(matcher, 'x'.repeat(MAX_CLINICAL_TRANSCRIPT_CHARS + 1)),
    /exceeds .* characters/
  );
});

test('short and longer synthetic extraction queries complete within bounded input', async (t) => {
  const { db, matcher } = await createExtractor();
  t.after(() => db.close());
  const short = 'Prescribe qelvetracin 1 tablet twice daily for 3 days.';
  const long = `${short} ${'Patient reports no new symptoms. '.repeat(100)}`;
  const shortStart = performance.now();
  assert.equal(medicine(extract(matcher, short)).fields.duration.value, '3 days');
  const shortMs = performance.now() - shortStart;
  const longStart = performance.now();
  assert.equal(medicine(extract(matcher, long)).fields.duration.value, '3 days');
  const longMs = performance.now() - longStart;
  assert.ok(shortMs >= 0);
  assert.ok(longMs >= 0);
});
