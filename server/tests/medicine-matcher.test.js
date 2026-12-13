import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../db/connection.js';
import { importMedicineCatalog } from '../db/medicineCatalog.js';
import { createMedicineMatcher, normalizeMedicineText } from '../services/medicineMatcher.js';

function catalogRecord(sourceRecordId, name, extraTerms = []) {
  return {
    sourceName: 'Synthetic matcher fixture',
    sourceRecordId,
    sourceVersion: 'fixture-v1',
    name,
    termType: 'IN',
    language: 'en',
    region: 'TEST',
    sourceUrl: 'https://example.test/synthetic-terminology',
    terms: [
      { value: name, kind: 'generic', language: 'en', sourceTermType: 'IN' },
      ...extraTerms
    ],
    identifiers: [{
      system: 'SyntheticCode',
      value: sourceRecordId,
      relationship: 'concept'
    }],
    formulations: []
  };
}

function insertLegacyFixture(db) {
  db.prepare(`
    INSERT INTO medicines (
      id, generic_name, brand_names_json, active_ingredients, common_strengths_json,
      dosage_form, side_effects, contraindications, warnings, keywords,
      source_name, source_url, verification_date, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'legacy-fixture-id',
    'Legacy Fixture Ingredient',
    JSON.stringify(['LegacyTestBrand']),
    '',
    '[]',
    '',
    '',
    '',
    '',
    '',
    'Synthetic test fixture',
    'https://example.test/legacy-fixture',
    '2026-12-11',
    '2026-12-11T00:00:00.000Z'
  );
}

async function createFixtureDb({ records = [], legacy = false } = {}) {
  const db = await openDatabase(':memory:');
  if (legacy) insertLegacyFixture(db);
  if (records.length) importMedicineCatalog(db, records);
  return db;
}

test('matches exact generic, brand, and alias terms with source identifiers', async () => {
  const db = await createFixtureDb({
    records: [catalogRecord('SYN-001', 'qelvetracin', [
      { value: 'Brand Qelvetra', kind: 'brand', language: 'en', sourceTermType: 'BN' },
      { value: 'qelvetracin sodium', kind: 'alias', language: 'en', sourceTermType: 'SY' }
    ])]
  });
  const matcher = createMedicineMatcher(db);

  const generic = matcher.matchName('qelvetracin');
  assert.equal(generic.status, 'matched');
  assert.equal(generic.match.matchedTerminology.kind, 'generic');
  assert.deepEqual(generic.match.sourceIdentifier, { system: 'SyntheticCode', value: 'SYN-001' });
  assert.equal(generic.match.legacyMedicineId, null);
  assert.equal(generic.autoSubstitutionAllowed, false);

  const brand = matcher.matchName('Brand Qelvetra');
  assert.equal(brand.match.matchedTerminology.kind, 'brand');
  assert.equal(brand.match.matchingMethod, 'exact');

  const alias = matcher.matchName('qelvetracin sodium');
  assert.equal(alias.match.matchedTerminology.sourceTermType, 'SY');
  db.close();
});

test('normalizes case, punctuation, whitespace, and canonically equivalent Unicode', async () => {
  const db = await createFixtureDb({
    records: [catalogRecord('SYN-002', 'qelvetracin sodium', [
      { value: 'qelvetracin', kind: 'generic', language: 'en', sourceTermType: 'IN' },
      { value: 'Café Sample', kind: 'alias', language: 'en', sourceTermType: 'SY' }
    ])]
  });
  const matcher = createMedicineMatcher(db);

  assert.equal(matcher.matchName('QELVETRACIN').match.matchingMethod, 'case_insensitive');
  assert.equal(matcher.matchName('  QELVETRACIN---SODIUM  ').match.matchingMethod, 'normalized');
  assert.equal(matcher.matchName('Cafe\u0301 Sample').match.matchingMethod, 'unicode_normalized');
  assert.equal(normalizeMedicineText('Cafe\u0301---SAMPLE'), 'café sample');
  assert.equal(normalizeMedicineText('औषधि'), 'औषधि');
  assert.equal(normalizeMedicineText('ಔಷಧಿ'), 'ಔಷಧಿ');
  db.close();
});

test('fuzzy spelling candidates are ranked as strings and require clinician confirmation', async () => {
  const db = await createFixtureDb({
    records: [catalogRecord('SYN-003', 'qelvetracin')]
  });
  const matcher = createMedicineMatcher(db);
  const result = matcher.matchName('qelvetracim');

  assert.equal(result.status, 'matched');
  assert.equal(result.match.matchingMethod, 'fuzzy');
  assert.ok(result.match.similarityScore > 0.8 && result.match.similarityScore < 1);
  assert.match(result.similarityScoreSemantics, /not a clinical probability/i);
  assert.equal(result.confirmationRequired, true);
  assert.equal(result.autoSubstitutionAllowed, false);
  db.close();
});

test('phonetic candidates remain ambiguous and require confirmation', async () => {
  const db = await createFixtureDb({
    records: [
      catalogRecord('SYN-004', 'qelvetracin'),
      catalogRecord('SYN-005', 'qelvitracin')
    ]
  });
  const matcher = createMedicineMatcher(db);
  const result = matcher.matchName('qilvitrucin');

  assert.equal(result.status, 'ambiguous');
  assert.ok(result.candidates.every((candidate) => candidate.matchingMethod === 'phonetic'));
  assert.equal(result.ambiguityStatus, 'ambiguous');
  assert.equal(result.confirmationRequired, true);
  assert.equal(result.candidates.length, 2);
  db.close();
});

test('multi-word and repeated medicine mentions retain the original transcript and offsets', async () => {
  const db = await createFixtureDb({
    records: [catalogRecord('SYN-006', 'qelvetracin', [
      { value: 'qelvetracin sodium', kind: 'alias', language: 'en', sourceTermType: 'SY' }
    ])]
  });
  const matcher = createMedicineMatcher(db);
  const transcript = 'Prescribe qelvetracin sodium; then qelvetracin 1 tablet.';
  const result = matcher.findMentions(transcript);

  assert.equal(result.originalTranscript, transcript);
  assert.equal(result.mentions.length, 2);
  assert.deepEqual(
    result.mentions.map(({ resolution }) => resolution.match.sourceRecordId),
    ['SYN-006', 'SYN-006']
  );
  assert.deepEqual(
    result.mentions.map(({ originalInput, start, end }) => ({
      originalInput,
      sourceSlice: transcript.slice(start, end)
    })),
    [
      { originalInput: 'qelvetracin sodium', sourceSlice: 'qelvetracin sodium' },
      { originalInput: 'qelvetracin', sourceSlice: 'qelvetracin' }
    ]
  );
  assert.equal(result.mentions[0].resolution.match.matchedTerminology.term, 'qelvetracin sodium');
  db.close();
});

test('unknown names and ordinary symptoms do not create medicine mentions', async () => {
  const db = await createFixtureDb({
    records: [catalogRecord('SYN-007', 'qelvetracin')]
  });
  const matcher = createMedicineMatcher(db);

  const unknown = matcher.matchName('unrecognized fictional name');
  assert.equal(unknown.status, 'unknown');
  assert.equal(unknown.match, null);
  assert.deepEqual(unknown.candidates, []);

  const transcript = 'Reports headache, fever, and tiredness.';
  assert.deepEqual(matcher.findMentions(transcript).mentions, []);
  db.close();
});

test('distinct clinical candidates sharing a term remain ambiguous', async () => {
  const db = await createFixtureDb({
    records: [
      catalogRecord('SYN-008', 'shared synthetic term'),
      catalogRecord('SYN-009', 'shared synthetic term (different formulation)', [
        { value: 'shared synthetic term', kind: 'generic', language: 'en', sourceTermType: 'IN' }
      ])
    ]
  });
  const matcher = createMedicineMatcher(db);
  const result = matcher.matchName('shared synthetic term');

  assert.equal(result.status, 'ambiguous');
  assert.equal(result.confirmationRequired, true);
  assert.equal(result.candidateCount, 2);
  assert.equal(result.alternatives.length, 1);
  db.close();
});

test('equivalent candidates with the same canonical medicine name are deduplicated', async () => {
  const db = await createFixtureDb({
    records: [
      catalogRecord('SYN-013', 'shared synthetic medicine'),
      catalogRecord('SYN-014', 'shared synthetic medicine')
    ]
  });
  const matcher = createMedicineMatcher(db);
  const result = matcher.matchName('shared synthetic medicine');

  assert.equal(result.status, 'matched');
  assert.equal(result.candidateCount, 1);
  assert.equal(result.candidates.length, 1);
  db.close();
});

test('fuzzy and phonetic transcript matches require supporting medicine context', async () => {
  const db = await createFixtureDb({
    records: [
      catalogRecord('SYN-015', 'PreserVision'),
      catalogRecord('SYN-016', 'Tabloid'),
      catalogRecord('SYN-017', 'Aftera'),
      catalogRecord('SYN-019', 'Afterpill'),
      catalogRecord('SYN-018', 'water'),
      catalogRecord('SYN-020', 'qelvetracin')
    ]
  });
  const matcher = createMedicineMatcher(db);

  assert.equal(matcher.matchName('Prescribing').match.matchingMethod, 'phonetic');
  assert.deepEqual(
    matcher.findMentions('Prescribing qelvetracin').mentions.map((mention) => mention.originalInput),
    ['qelvetracin']
  );
  assert.equal(matcher.findMentions('Prescribing is difficult.').mentions.length, 0);
  assert.equal(matcher.findMentions('one Tablet after food; drink water.').mentions.length, 0);
  assert.deepEqual(
    matcher.findMentions('Prescribe qelvetracin 1 tablet twice daily for 3 days after food.')
      .mentions.map((mention) => mention.originalInput),
    ['qelvetracin']
  );
  assert.deepEqual(
    matcher.findMentions('The patient felt better after treatment.').mentions,
    []
  );
  assert.equal(matcher.findMentions('Prescribe Preservision 1 tablet.').mentions[0].originalInput, 'Preservision');
  db.close();
});

test('empty terminology falls back to legacy IDs without mapping source IDs to medicine_id', async () => {
  const db = await createFixtureDb({ legacy: true });
  const matcher = createMedicineMatcher(db);
  const legacy = matcher.matchName('LegacyTestBrand');

  assert.equal(legacy.match.legacyMedicineId, 'legacy-fixture-id');
  assert.equal(legacy.match.terminologyId, null);
  assert.equal(legacy.match.sourceIdentifier.system, 'MediScribeMedicine');
  assert.equal(matcher.matchName('Unknown Fixture Brand').status, 'unknown');
  assert.equal(db.prepare('SELECT id FROM medicines').get().id, 'legacy-fixture-id');
  db.close();
});

test('matcher cache refreshes after a catalog import', async () => {
  const db = await createFixtureDb();
  const matcher = createMedicineMatcher(db);
  assert.equal(matcher.matchName('qelvetracin').status, 'unknown');

  importMedicineCatalog(db, [catalogRecord('SYN-010', 'qelvetracin')]);
  matcher.refresh();
  assert.equal(matcher.matchName('qelvetracin').status, 'matched');
  assert.equal(matcher.getStats().legacyAndCatalogTerms, 1);
  db.close();
});

test('search combines exact, prefix, fuzzy, and phonetic candidates within the requested limit', async () => {
  const db = await createFixtureDb({
    records: [
      catalogRecord('SYN-011', 'qelvetracin', [
        { value: 'Brand Qelvetra', kind: 'brand', language: 'en', sourceTermType: 'BN' },
        { value: 'qelvetracin sodium', kind: 'alias', language: 'en', sourceTermType: 'SY' }
      ]),
      catalogRecord('SYN-012', 'qelvitracin')
    ]
  });
  const matcher = createMedicineMatcher(db);

  assert.equal(matcher.search('qelvetracin').match.matchingMethod, 'exact');
  assert.equal(matcher.search('Brand Qel').match.matchingMethod, 'prefix');
  assert.equal(matcher.search('qelvetracim').match.matchingMethod, 'fuzzy');
  const phonetic = matcher.search('qilvitrucin');
  assert.equal(phonetic.status, 'ambiguous');
  assert.ok(phonetic.candidates.some((candidate) => candidate.matchingMethod === 'phonetic'));
  assert.equal(matcher.search('qelv', 1).candidates.length, 1);
  assert.equal(matcher.search('qelv', 1).candidatesTruncated, true);
  assert.equal(matcher.search('unmatched synthetic phrase').status, 'unknown');
  db.close();
});

test('large catalogs use bounded fuzzy candidate retrieval', async () => {
  const db = await openDatabase(':memory:');
  const insertEntry = db.prepare(`
    INSERT INTO medicine_catalog_entries (
      id, source_name, source_record_id, source_version, preferred_name,
      term_type, language, region, source_url, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertTerm = db.prepare(`
    INSERT INTO medicine_catalog_terms
      (entry_id, term, term_kind, language, source_term_type)
    VALUES (?, ?, ?, ?, ?)
  `);
  const count = 12000;
  db.transaction(() => {
    for (let index = 0; index < count; index += 1) {
      const sourceRecordId = `SYN-LARGE-${String(index).padStart(5, '0')}`;
      const name = `zzqcompound${String(index).padStart(5, '0')}`;
      const entryId = `large:${index}`;
      insertEntry.run(
        entryId, 'Synthetic large fixture', sourceRecordId, 'fixture-v1', name,
        'IN', 'en', 'TEST', 'https://example.test/large-fixture', '2026-12-11T00:00:00.000Z'
      );
      insertTerm.run(entryId, name, 'generic', 'en', 'IN');
    }
  })();

  const matcher = createMedicineMatcher(db);
  assert.equal(matcher.getStats().candidates, count);
  const result = matcher.matchName('zzqcompounf09999');
  assert.equal(result.match.sourceRecordId, 'SYN-LARGE-09999');
  assert.equal(matcher.getStats().lastFuzzyAliasesScored <= 64, true);
  const beforeCacheHit = matcher.getStats().cacheHits;
  matcher.matchName('zzqcompounf09999');
  assert.equal(matcher.getStats().cacheHits, beforeCacheHit + 1);
  db.close();
});
