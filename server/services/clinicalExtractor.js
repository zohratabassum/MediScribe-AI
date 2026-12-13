import {
  classifyMedicineIntent,
  extractClinicalEntities,
  hasExplicitCorrection,
  hasExplicitMedicineReference
} from './clinicalEntities.js';
import {
  normalizeClinicalText,
  normalizeComparableText,
  segmentClinicalText
} from './clinicalText.js';

export const MAX_CLINICAL_TRANSCRIPT_CHARS = 10000;
export const MAX_CLINICAL_MEDICINE_MENTIONS = 40;
const MEDICINE_FIELDS = ['strength', 'dosage', 'frequency', 'duration', 'instructions'];
const NON_MEDICINE_LEADING_WORDS = new Set([
  'a', 'an', 'and', 'are', 'after', 'before', 'be', 'been', 'being', 'but',
  'daily', 'day', 'days', 'each', 'every', 'for', 'if', 'is', 'it',
  'drug', 'drugs', 'may', 'maybe', 'medication', 'medications', 'medicine',
  'medicines', 'month', 'months', 'morning', 'no', 'night', 'not', 'nothing',
  'once', 'or', 'please', 'should', 'the', 'then', 'three', 'times', 'this',
  'that', 'to', 'twice', 'was', 'week', 'weeks', 'were', 'when', 'which', 'who',
  'with', 'um', 'uh', 'kar', 'karo', 'rahi', 'raha', 'hai', 'ho', 'ek', 'do',
  'one', 'two', 'ondu', 'eradu', 'rest', 'care', 'plenty', 'some', 'deep', 'more'
]);

function getContaining(items, start, end) {
  return items.find((item) => start >= item.start && end <= item.end) || null;
}

function makeEvidence(text, start, end) {
  return { text: text.slice(start, end), start, end };
}

function isAttachedWordExtension(mention) {
  const match = mention.resolution.match;
  if (!match || !['fuzzy', 'phonetic'].includes(match.matchingMethod)) return false;
  const input = normalizeComparableText(mention.originalInput).replace(/\s/gu, '');
  const term = normalizeComparableText(match.matchedTerminology?.term || '').replace(/\s/gu, '');
  return input.startsWith(term) &&
    input.length > term.length &&
    /^(?:s|es|ed|ing|ized|ization|less|like|ness|able|ation|ment)$/u
      .test(input.slice(term.length));
}

function unknownMedicineMentions(transcript, knownMentions, matcher) {
  const mentions = [];
  const cues = /(?<![\p{L}\p{N}])(?:prescrib(?:e|ing|ed)|start|begin|give|take|consider|use|medicine\s+named|drug\s+called|दवा\s+(?:लिखें|दें|शुरू)|ಔಷಧಿ\s+(?:ನೀಡಿ|ಬಳಸಿ))\s+(?:(?:the|a|an)\s+)?([\p{L}\p{M}][\p{L}\p{M}-]*(?:\s+(?!for\b|daily\b|twice\b|once\b|after\b|before\b|and\b|then\b|with\b|ಎಂದು\b|और\b|ಮತ್ತು\b|tablet\b|tablets\b|capsule\b|capsules\b|गोली\b|ಮಾತ್ರೆ\b)[\p{L}\p{M}][\p{L}\p{M}-]*){0,2})/giu;
  for (const match of transcript.matchAll(cues)) {
    const raw = match[1]?.trim();
    if (!raw) continue;
    if (/^(?:one|two|three|एक|दो|तीन|ಒಂದು|ಎರಡು|ಮೂರು)$/iu.test(raw)) continue;
    if (NON_MEDICINE_LEADING_WORDS.has(raw.split(/\s+/u)[0].toLowerCase())) continue;
    const start = match.index + match[0].lastIndexOf(match[1]);
    const end = start + match[1].length;
    if (knownMentions.some((mention) => start < mention.end && end > mention.start)) continue;
    const resolution = matcher.matchName(raw);
    if (resolution.status !== 'unknown') continue;
    mentions.push({
      originalInput: raw,
      start,
      end,
      resolution,
      unknown: true
    });
  }
  return mentions;
}

function getMedicineKey(mention, intent) {
  const match = mention.resolution.match;
  if (match && mention.resolution.status === 'matched') {
    const identifier = match.legacyMedicineId
      ? `legacy:${match.legacyMedicineId}`
      : `catalog:${match.terminologyId}`;
    return `${identifier}:${intent}`;
  }
  return `unresolved:${normalizeComparableText(mention.originalInput)}:${intent}`;
}

function fieldEntityWasNegated(transcript, entity) {
  const prefix = transcript.slice(Math.max(0, entity.start - 32), entity.start);
  return /(?:\bnot|\bno|\bnever|\bdon't|\bdo\s+not|नहीं|मत|ಬೇಡ)\s*$/iu.test(prefix);
}

function resolveField(entities, transcript, associationStatus = 'associated') {
  if (associationStatus === 'ambiguous') {
    return {
      value: '',
      status: 'ambiguous',
      associationStatus,
      evidence: entities.map((entity) => makeEvidence(transcript, entity.start, entity.end)),
      conflictingValues: [...new Set(entities.map((entity) => entity.value).filter(Boolean))],
      requiresConfirmation: true
    };
  }
  if (!entities.length) {
    return {
      value: '',
      status: 'missing',
      associationStatus: 'not_applicable',
      evidence: [],
      conflictingValues: [],
      requiresConfirmation: true
    };
  }

  const effective = entities.filter((entity) => !fieldEntityWasNegated(transcript, entity));
  if (!effective.length) {
    return {
      value: '',
      status: 'negated',
      associationStatus,
      evidence: entities.map((entity) => makeEvidence(transcript, entity.start, entity.end)),
      conflictingValues: [],
      requiresConfirmation: true
    };
  }

  const distinct = new Map();
  for (const entity of effective) {
    const key = normalizeComparableText(entity.value);
    if (!distinct.has(key)) distinct.set(key, []);
    distinct.get(key).push(entity);
  }
  if (distinct.size === 1) {
    const [entity] = effective;
    return {
      value: entity.value,
      status: entity.status === 'ambiguous' ? 'ambiguous' : 'explicit',
      associationStatus,
      evidence: effective.map((item) => makeEvidence(transcript, item.start, item.end)),
      conflictingValues: [],
      requiresConfirmation: true
    };
  }

  const ordered = [...effective].sort((left, right) => left.start - right.start);
  const latest = ordered[ordered.length - 1];
  const previous = ordered.at(-2);
  const between = transcript.slice(previous.end, latest.start);
  const marker = between.split(/[.!?।;\n]/u).at(-1);
  const replacesPrevious = hasExplicitCorrection(marker) &&
    !/[\p{N}]/u.test(marker) && marker.length <= 90;
  if (replacesPrevious || /^\s+instead\b/iu.test(transcript.slice(latest.end))) {
    return {
      value: latest.value,
      status: 'corrected',
      associationStatus,
      evidence: [makeEvidence(transcript, latest.start, latest.end)],
      correctionEvidence: makeEvidence(transcript, previous.start, latest.end),
      correctionHistory: ordered.slice(0, -1).map((entity) => ({
        value: entity.value,
        evidence: makeEvidence(transcript, entity.start, entity.end)
      })),
      conflictingValues: [],
      requiresConfirmation: true
    };
  }
  return {
    value: '',
    status: 'conflicting',
    associationStatus,
    evidence: ordered.map((entity) => makeEvidence(transcript, entity.start, entity.end)),
    conflictingValues: [...distinct.values()].map((values) => values[0].value),
    requiresConfirmation: true
  };
}

function resolveTopLevelField(entities, transcript) {
  if (!entities.length) {
    return {
      value: '',
      status: 'missing',
      evidence: [],
      conflictingValues: [],
      requiresConfirmation: true
    };
  }
  const ordered = [...entities].sort((left, right) => left.start - right.start);
  const negated = ordered.filter((entity) =>
    entity.status === 'negated' ||
    /^(?:no\b|not\b|none\b|नहीं\b|कोई\s+नहीं|ಇಲ್ಲ\b)/iu.test(entity.value.trim())
  );
  if (negated.length) {
    return {
      value: '',
      status: 'negated',
      evidence: negated.map((entity) => makeEvidence(transcript, entity.start, entity.end)),
      conflictingValues: [],
      requiresConfirmation: true
    };
  }
  if (ordered.some((entity) => entity.status === 'ambiguous')) {
    return {
      value: '',
      status: 'ambiguous',
      evidence: ordered.map((entity) => makeEvidence(transcript, entity.start, entity.end)),
      conflictingValues: [],
      requiresConfirmation: true
    };
  }
  const distinct = new Map();
  for (const entity of ordered) {
    const key = normalizeComparableText(entity.value);
    if (!distinct.has(key)) distinct.set(key, []);
    distinct.get(key).push(entity);
  }
  if (distinct.size === 1) {
    return {
      value: ordered[0].value,
      status: 'explicit',
      evidence: ordered.map((entity) => makeEvidence(transcript, entity.start, entity.end)),
      conflictingValues: [],
      requiresConfirmation: true
    };
  }
  const latest = ordered[ordered.length - 1];
  if (hasExplicitCorrection(transcript.slice(
    ordered[0].end,
    Math.min(transcript.length, latest.end + 40)
  ))) {
    return {
      value: latest.value,
      status: 'corrected',
      evidence: [makeEvidence(transcript, latest.start, latest.end)],
      correctionHistory: ordered.slice(0, -1).map((entity) => ({
        value: entity.value,
        evidence: makeEvidence(transcript, entity.start, entity.end)
      })),
      conflictingValues: [],
      requiresConfirmation: true
    };
  }
  return {
    value: '',
    status: 'conflicting',
    evidence: ordered.map((entity) => makeEvidence(transcript, entity.start, entity.end)),
    conflictingValues: [...distinct.values()].map((values) => values[0].value),
    requiresConfirmation: true
  };
}

function identifyPatient(transcript, selectedPatient) {
  const patterns = [
    /(?<![\p{L}\p{N}])patient\s+name\s*(?:is|:)\s*([^,.;!?\n।॥]+)/giu,
    /(?<![\p{L}\p{N}])patient\s+(?:code|id)\s*(?:is|:)\s*([A-Z0-9-]+)/giu,
    /मरीज\s+का\s+नाम\s*(?:है|:)?\s*([^,.;!?\n।॥]+)/gu,
    /रोगी\s+का\s+नाम\s*(?:है|:)?\s*([^,.;!?\n।॥]+)/gu,
    /ರೋಗಿಯ\s+ಹೆಸರು\s*(?:ಇದು|:)?\s*([^,.;!?\n।॥]+)/gu
  ];
  const references = [];
  for (const pattern of patterns) {
    for (const match of transcript.matchAll(new RegExp(pattern.source, pattern.flags))) {
      const value = match[1]?.trim();
      if (!value) continue;
      const start = match.index + match[0].lastIndexOf(match[1]);
      references.push({
        value,
        evidence: makeEvidence(transcript, start, start + match[1].length)
      });
    }
  }
  const name = selectedPatient?.full_name || '';
  const patientCode = selectedPatient?.patient_code || '';
  const mismatches = references.filter(({ value }) => {
    const normalized = normalizeComparableText(value);
    return normalized !== normalizeComparableText(name) &&
      normalized !== normalizeComparableText(patientCode);
  });
  return {
    selectedPatient: name ? { fullName: name, patientCode } : null,
    references,
    mismatch: mismatches.length > 0,
    mismatches,
    status: mismatches.length ? 'mismatch' : references.length ? 'consistent' : 'not_stated',
    requiresConfirmation: mismatches.length > 0
  };
}

function assignEntitiesToMedicineGroups(transcript, sentences, groups, mentions, entities) {
  const assigned = new Map(groups.map((group) => [group.key, []]));
  const unresolvedAssociations = [];
  const eligible = mention => ['current_prescription','unspecified'].includes(mention.intent);
  const activeGroups = groups.filter(eligible);
  for (const entity of entities.filter((item) => MEDICINE_FIELDS.includes(item.field))) {
    const sentence = getContaining(sentences, entity.start, entity.end);
    if (!sentence) continue;
    if (entity.field === 'duration') {
      const prefix = transcript.slice(sentence.start, entity.start);
      if (/(?:follow[\s-]?up|review|return|revisit|since)\s*(?:(?:in|after|for)\s*)?$/iu.test(prefix) ||
          (/(?:complain|reports?|symptoms?|fever|cough|pain|headache|ज्वर|बुखार|ಜ್ವರ)/iu.test(prefix) &&
            !mentions.some(m => m.start >= sentence.start && m.end <= entity.start))) continue;
    }
    // A schedule like "morning and evening" can span two clause tokens.
    const clause = getContaining(sentence.clauses, entity.start, entity.end) ||
      getContaining(sentence.clauses, entity.start, entity.start);
    const clauseGroupKeys = new Set(
      mentions
        .filter((mention) => mention.start >= (clause?.start ?? sentence.start) &&
          mention.end <= (clause?.end ?? sentence.end))
        .map((mention) => mention.groupKey)
    );
    const sentenceGroupKeys = new Set(
      mentions
        .filter((mention) => mention.start >= sentence.start && mention.end <= sentence.end)
        .map((mention) => mention.groupKey)
    );

    if (clauseGroupKeys.size === 1) {
      assigned.get([...clauseGroupKeys][0]).push(entity);
      continue;
    }
    if (clauseGroupKeys.size > 1) {
      unresolvedAssociations.push({
        field: entity.field,
        candidateMedicineKeys: [...clauseGroupKeys],
        status: 'ambiguous',
        evidence: makeEvidence(transcript, entity.start, entity.end)
      });
      continue;
    }
    if (sentenceGroupKeys.size > 1 && clause) {
      const left = mentions.filter(m => m.start >= sentence.start && m.end <= entity.start).at(-1);
      const right = mentions.find(m => m.start >= entity.end && m.end <= sentence.end);
      if (left && right) {
        // Split two independent plans at a conjunction, never inside a field.
        const boundary = /(?:\b(?:and|then|also|aur|mattu)\b|और|ಮತ್ತು)(?:\s+(?:start|take|give|prescribe))?\s*$/iu;
        if (boundary.test(transcript.slice(entity.end,right.start))) {
          assigned.get(left.groupKey).push(entity);
          continue;
        }
        if (boundary.test(transcript.slice(left.end,entity.start))) {
          assigned.get(right.groupKey).push(entity);
          continue;
        }
      }
      const clauseIndex = sentence.clauses.indexOf(clause);
      const adjacentClauseGroups = (direction) => {
        const candidates = new Set();
        for (let index = clauseIndex + direction; index >= 0 && index < sentence.clauses.length; index += direction) {
          const adjacent = sentence.clauses[index];
          const keys = new Set(mentions
            .filter((mention) => mention.start >= adjacent.start &&
              mention.end <= adjacent.end &&
              eligible(mention))
            .map((mention) => mention.groupKey));
          const containsOtherField = entities.some((candidate) =>
            candidate.start >= adjacent.start && candidate.end <= adjacent.end
          );
          if (direction < 0 && containsOtherField) break;
          for (const key of keys) candidates.add(key);
          if (containsOtherField) break;
        }
        return candidates;
      };
      const previousGroups = adjacentClauseGroups(-1);
      const nextGroups = adjacentClauseGroups(1);
      const adjacentCandidates = new Set([...previousGroups, ...nextGroups]);
      if (
        adjacentCandidates.size === 1 &&
        (!previousGroups.size || !nextGroups.size || [...previousGroups][0] === [...nextGroups][0])
      ) {
        assigned.get([...adjacentCandidates][0]).push(entity);
        continue;
      }
      if (previousGroups.size || nextGroups.size) {
        unresolvedAssociations.push({
          field: entity.field,
          candidateMedicineKeys: [...adjacentCandidates],
          status: 'ambiguous',
          evidence: makeEvidence(transcript, entity.start, entity.end)
        });
        continue;
      }
    }
    if (sentenceGroupKeys.size === 1) {
      assigned.get([...sentenceGroupKeys][0]).push(entity);
      continue;
    }
    if (sentenceGroupKeys.size > 1) {
      unresolvedAssociations.push({
        field: entity.field,
        candidateMedicineKeys: [...sentenceGroupKeys],
        status: 'ambiguous',
        evidence: makeEvidence(transcript, entity.start, entity.end)
      });
      continue;
    }

    // Do not borrow durations or schedules from unrelated history or advice.
    if (activeGroups.length === 1 &&
        !/(?:complain|reports?|history|symptoms?|advi[cs]e|follow[\s-]?up|review|rest|fever|cough|pain|headache|बुखार|ಜ್ವರ)/iu.test(sentence.text) &&
        (hasExplicitCorrection(sentence.text) || hasExplicitMedicineReference(sentence.text) ||
          entities.some(e => MEDICINE_FIELDS.includes(e.field) && e.start === sentence.start) ||
          /^(?:for|take|after|before|use)\s/iu.test(sentence.text))) {
      const activeGroup = activeGroups[0];
      const medicineSentenceIndexes = activeGroup.mentions.map((mention) => mention.sentenceIndex);
      if (medicineSentenceIndexes.some(index => {
        if (Math.abs(index - sentence.index) > 2) return false;
        return sentences.slice(Math.min(index,sentence.index)+1,Math.max(index,sentence.index))
          .every(s => !mentions.some(m => m.sentenceIndex === s.index) &&
            entities.some(e => MEDICINE_FIELDS.includes(e.field) && e.start === s.start));
      })) {
        assigned.get(activeGroup.key).push(entity);
        continue;
      }
    }

    // Cross-sentence explicit correction (e.g., "Paracetamol 650 mg. Sorry, make that 500 mg.")
    if (hasExplicitCorrection(sentence.text) && sentenceGroupKeys.size === 0) {
      const priorEligible = mentions.filter((mention) =>
        mention.start < entity.start &&
        sentence.index - mention.sentenceIndex <= 1 &&
        eligible(mention)
      );
      const priorGroups = new Set(priorEligible.map((mention) => mention.groupKey));
      if (priorGroups.size === 1) {
        assigned.get([...priorGroups][0]).push(entity);
        continue;
      }
    }

    const referenceContext = sentence.text;
    if (hasExplicitMedicineReference(referenceContext)) {
      const earlier = mentions.filter((mention) =>
        mention.start < entity.start &&
        sentence.index - mention.sentenceIndex <= 2 &&
        eligible(mention)
      );
      const previousGroups = new Set(earlier.map((mention) => mention.groupKey));
      if (previousGroups.size === 1) {
        assigned.get([...previousGroups][0]).push(entity);
        continue;
      }
      unresolvedAssociations.push({
        field: entity.field,
        candidateMedicineKeys: [...previousGroups],
        status: 'ambiguous',
        evidence: makeEvidence(transcript, entity.start, entity.end)
      });
      continue;
    }

    if (hasExplicitCorrection(sentence.text)) {
      unresolvedAssociations.push({
        field: entity.field,
        candidateMedicineKeys: [],
        status: 'ambiguous',
        evidence: makeEvidence(transcript, entity.start, entity.end)
      });
    }
  }
  return { assigned, unresolvedAssociations };
}

const spokenNames = new Map([
  ['पैरासिटामोल', 'paracetamol'], ['पेरासिटामोल', 'paracetamol'], ['पैरासीटामोल', 'paracetamol'],
  ['ಪ್ಯಾರಾಸಿಟಮಾಲ್', 'paracetamol'], ['ಪ್ಯಾರಾಸಿಟಾಮಾಲ್', 'paracetamol'],
  ['डोलो', 'Dolo'], ['ಡೋಲೋ', 'Dolo'], ['क्रोसिन', 'Crocin'], ['ಕ್ರೋಸಿನ್', 'Crocin'],
  ['सेटिरिजिन', 'cetirizine'], ['सिट्रीज़िन', 'cetirizine'], ['ಸೆಟಿರಿಜಿನ್', 'cetirizine'],
  ['मेटफॉर्मिन', 'metformin'], ['ಮೆಟ್ಫಾರ್ಮಿನ್', 'metformin'],
  ['अमोक्सिसिलिन', 'amoxicillin'], ['ಅಮಾಕ್ಸಿಸಿಲಿನ್', 'amoxicillin']
]);

function detectSpeakerRole(transcript, position) {
  const before = transcript.slice(0, position);
  const matches = [...before.matchAll(/(?:^|\n|\.\s+)(doctor|dr\.?|clinician|patient|pt\.?)\s*:/giu)];
  if (!matches.length) return 'unverified';
  const label = matches[matches.length - 1][1].toLowerCase();
  return label.startsWith('p') ? 'patient' : 'doctor';
}

function createMedicineGroups(transcript, sentences, matcher, entities, allergies) {
  const directions = entities.filter(e => MEDICINE_FIELDS.includes(e.field));
  // Reuse the multilingual quantity parser instead of a second list of units.
  const besideDirection = m => {
    if (!m.resolution.match || ['phonetic','fuzzy'].includes(m.resolution.match.matchingMethod)) return false;
    if (/^(?:water|rest|tablet|capsule|food|daily|morning|evening|after|before|one|two|three|day|days|mg|ml)$/iu.test(m.originalInput)) return false;
    return directions.some(e =>
      (e.start >= m.end && e.start - m.end <= 8 && /^[\s,:-]*$/u.test(transcript.slice(m.end,e.start)) && e.field !== 'duration') ||
      (e.end <= m.start && m.start - e.end <= 10 && /^(?:dosage|strength|frequency)$/u.test(e.field) &&
        /^\s*(?:of\s+|,\s*)?$/iu.test(transcript.slice(e.end,m.start))));
  };
  const known = matcher.findMentions(transcript, besideDirection).mentions.filter((mention) =>
    !isAttachedWordExtension(mention) && !/^(?:kar|rahi|raha|karo|ho|hai)(?:\s|$)/iu.test(mention.originalInput));
  const cache = new Map();
  for (const token of transcript.matchAll(/[\p{L}\p{M}]+/gu)) {
    const name = spokenNames.get(token[0]);
    if (!name) continue;
    const start = token.index;
    const end = start + token[0].length;
    if (known.some(m => m.start < end && m.end > start)) continue;
    if (!cache.has(name)) {
      let result = matcher.matchName(name);
      // US RxNorm snapshots may index only the US generic name.
      if (name === 'paracetamol' && result.status === 'unknown') {
        result = matcher.matchName('acetaminophen');
      }
      cache.set(name, result);
    }
    const resolution = { ...cache.get(name), confirmationRequired: true, transliteration: name };
    known.push({ start, end, originalInput: token[0], resolution, unknown: resolution.status === 'unknown' });
  }
  const combined = [
    ...known,
    ...unknownMedicineMentions(transcript, known, matcher)
  ].sort((left, right) => left.start - right.start || left.end - right.end);

  const mentionRecords = combined.map((mention, index) => {
    const sentence = getContaining(sentences, mention.start, mention.end);
    const clause = sentence && getContaining(sentence.clauses, mention.start, mention.end);
    const start = Math.max(sentence?.start ?? mention.start, combined[index-1]?.end ?? 0);
    const end = Math.min(sentence?.end ?? mention.end, combined[index+1]?.start ?? transcript.length);
    const before = transcript.slice(start, mention.start).split(';').at(-1);
    const after = transcript.slice(mention.end, end).split(/;|,\s*(?=patient|known allerg|advi[cs]e|diagnosis|notes|history)|(?:,|\band\b)\s*(?=stop|avoid|start|prescribe|discontinue|do not)/iu)[0];
    const local = before + ' ' + mention.originalInput + after;
    let intent = classifyMedicineIntent(clause?.text || local);
    const scoped = classifyMedicineIntent(local);
    const prior = transcript.slice(Math.max(0,mention.start-65),mention.start);
    const speakerRole = detectSpeakerRole(transcript, mention.start);
    const blocked = value => !['unspecified','current_prescription'].includes(value);
    if (allergies.some(a => a.start <= mention.start && a.end >= mention.end)) intent = 'allergy';
    else if (!blocked(intent) && blocked(scoped)) intent = scoped;
    else if (!blocked(intent) && /\b(?:stop|hold|stopped)\s*$/iu.test(before)) intent = 'discontinued';
    else if (!blocked(intent) && /\b(?:taking|takes|on|uses|using)\s*$/iu.test(before) &&
        !/\b(?:start|continue|begin)\s+(?:taking|using)\s*$/iu.test(before)) intent = 'patient_reported';
    else if (!blocked(intent) && /(?:history|past medications?|home meds|previous treatment|history of|current medications?)[.:]\s*$/iu.test(prior)) intent = 'historical';
    else if (intent === 'unspecified' && speakerRole === 'patient') intent = 'patient_reported';
    else if (intent === 'unspecified' && sentence) {
      const sentenceIntent = classifyMedicineIntent(sentence.text);
      if (scoped === 'current_prescription' || sentenceIntent === 'current_prescription') intent = 'current_prescription';
      else if (blocked(sentenceIntent) && !sentence.text.includes(';')) intent = sentenceIntent;
    }
    return {
      ...mention,
      sentenceIndex: sentence?.index ?? -1,
      clause,
      intent,
      speakerRole,
      groupKey: getMedicineKey(mention, intent)
    };
  });

  const explicitKeys = new Set(mentionRecords.filter(m => m.intent === 'current_prescription').map(m => m.groupKey));
  const groups = new Map();
  for (const mention of mentionRecords) {
    const activeKey = getMedicineKey(mention, 'current_prescription');
    if (mention.intent === 'unspecified' && explicitKeys.has(activeKey)) {
      mention.groupKey = activeKey;
      mention.intent = 'current_prescription';
    }
    const group = groups.get(mention.groupKey) || {
      key: mention.groupKey,
      intent: mention.intent,
      mentions: [],
      resolution: mention.resolution,
      originalInput: mention.originalInput,
      unknown: Boolean(mention.unknown)
    };
    group.mentions.push(mention);
    groups.set(mention.groupKey, group);
  }
  return { groups: [...groups.values()], mentions: mentionRecords };
}

export function extractClinicalDraft({ transcript, matcher, selectedPatient = null, consultationDate = null }) {
  if (typeof transcript !== 'string' || !transcript.trim()) {
    throw new TypeError('Clinical extraction requires a non-empty transcript');
  }
  if (transcript.length > MAX_CLINICAL_TRANSCRIPT_CHARS) {
    throw new RangeError(`Transcript exceeds ${MAX_CLINICAL_TRANSCRIPT_CHARS} characters`);
  }
  if (!matcher || typeof matcher.findMentions !== 'function' || typeof matcher.matchName !== 'function') {
    throw new TypeError('Clinical extraction requires the shared medicine matcher');
  }

  const sentences = segmentClinicalText(transcript);
  const { entities, reportedAllergies } = extractClinicalEntities(transcript, consultationDate);
  const { groups, mentions } = createMedicineGroups(transcript, sentences, matcher, entities, reportedAllergies);
  // Cut off narrative captures at the first independently located plan, allergy, or follow-up.
  for (const entity of entities.filter(e => ['chief_complaint','clinical_notes','general_advice'].includes(e.field))) {
    const boundary = mentions.find(m => m.start > entity.start && m.start < entity.end);
    const value = transcript.slice(entity.start, boundary?.start ?? entity.end)
      .split(/[,;]\s*(?=(?:and\s+)?(?:i\s+am\s+|patient\s+is\s+)?(?:known\s+)?allerg|prescrib|start\b|give\b|take\b|advi[cs]e|notes|diagnosis|follow[\s-]?up|come\s+back|return\s+on|visit\s+again)/iu)[0]
      .replace(/[\s,;]+$/u,'');
    if (entity.field === 'chief_complaint' &&
        /^(?:(?:a\s+)?history of|(?:an? )?allerg|taking\b|using\b|on\s+medication|(?:was|is) taking|(?:no )?known allerg)/iu.test(value)) {
      entity.field = 'clinical_notes';
    }
    entity.value = entity.evidence = value;
    entity.end = entity.start + value.length;
  }
  const association = assignEntitiesToMedicineGroups(transcript, sentences, groups, mentions, entities);
  const issues = [];

  const medicines = groups.slice(0, MAX_CLINICAL_MEDICINE_MENTIONS).map((group) => {
    const groupMentions = group.mentions;
    const groupEntities = association.assigned.get(group.key) || [];
    const ambiguousForGroup = association.unresolvedAssociations.filter((item) =>
      item.candidateMedicineKeys.includes(group.key)
    );
    const fields = {};
    for (const field of MEDICINE_FIELDS) {
      const fieldEntities = groupEntities.filter((entity) => entity.field === field);
      const ambiguousEntities = ambiguousForGroup.filter((item) => item.field === field);
      fields[field] = ambiguousEntities.length
        ? resolveField(
          [...fieldEntities, ...ambiguousEntities.map((item) => ({
            ...item.evidence,
            field,
            value: '',
            status: 'ambiguous'
          }))],
          transcript,
          'ambiguous'
        )
        : resolveField(fieldEntities, transcript);
    }

    const resolution = group.resolution;
    const schedule = ['frequency','duration','instructions','dosage'].some(field =>
      ['explicit','corrected'].includes(fields[field].status));
    const hasCorrectedField = Object.values(fields).some((f) => f.status === 'corrected');
    const supported = Object.values(fields).filter(f =>
      ['explicit','corrected','conflicting'].includes(f.status)).length;
    const contextual = group.intent === 'unspecified' && (
      (!group.unknown && ((schedule && supported >= 1) || (hasCorrectedField && supported >= 1))) ||
      (group.unknown && schedule && supported >= 2)
    );
    const intent = contextual ? 'current_prescription' : group.intent;
    const resolutionRequiresConfirmation = resolution.confirmationRequired ||
      resolution.status !== 'matched' ||
      ['fuzzy', 'phonetic'].includes(resolution.match?.matchingMethod);
    const item = {
      key: group.key,
      originalName: group.originalInput,
      evidence: groupMentions.map((mention) => ({
        ...makeEvidence(transcript, mention.start, mention.end),
        intent: mention.intent
      })),
      intent,
      intentSource: contextual ? 'directions' : 'rules',
      activePrescriptionCandidate: intent === 'current_prescription',
      resolution,
      unknownMedicine: group.unknown,
      fields,
      requiresClinicianConfirmation: true,
      requiresMedicineSelection: resolutionRequiresConfirmation,
      reviewStatus: 'proposed'
    };

    if (group.unknown) issues.push({
      code: 'unknown_medicine',
      severity: 'review',
      evidence: item.evidence[0],
      medicineKey: group.key
    });
    if (resolution.ambiguityStatus === 'ambiguous') issues.push({
      code: 'ambiguous_medicine_match',
      severity: 'critical',
      evidence: item.evidence[0],
      medicineKey: group.key
    });
    if (group.intent === 'unspecified' && !(contextual && schedule && supported >= 2)) issues.push({
      code: contextual ? 'verify_prescribing_intent' : 'medicine_intent_unspecified',
      severity: 'review',
      evidence: item.evidence[0],
      medicineKey: group.key
    });
    for (const field of Object.values(fields)) {
      if (field.status === 'conflicting') issues.push({
        code: 'conflicting_medicine_field',
        severity: 'critical',
        medicineKey: group.key,
        evidence: field.evidence
      });
      if (field.status === 'ambiguous') issues.push({
        code: 'ambiguous_medicine_association',
        severity: 'critical',
        medicineKey: group.key,
        evidence: field.evidence
      });
    }
    return item;
  });

  // Keep both dictated names visible even when aliases share a concept.
  const ingredients = new Map();
  for (const item of medicines) {
    if (item.intent !== 'current_prescription') continue;
    const candidate = item.resolution.match;
    if (!candidate || ['phonetic', 'fuzzy'].includes(candidate.matchingMethod)) continue;
    const names = new Set(item.evidence.map(e => normalizeComparableText(e.text)));
    const key = normalizeComparableText(candidate.canonicalName);
    const prior = ingredients.get(key);
    if (names.size > 1 || prior) {
      issues.push({ code: 'possible_duplicate_active_ingredient', severity: 'critical',
        medicineKey: item.key, evidence: [...(prior || []), ...item.evidence] });
    }
    ingredients.set(key, item.evidence);
  }
  if (groups.length > MAX_CLINICAL_MEDICINE_MENTIONS) {
    issues.push({ code: 'medicine_mention_limit_reached', severity: 'critical' });
  }
  for (const associationIssue of association.unresolvedAssociations) {
    issues.push({
      code: 'ambiguous_medicine_association',
      severity: 'critical',
      field: associationIssue.field,
      candidateMedicineKeys: associationIssue.candidateMedicineKeys,
      evidence: associationIssue.evidence
    });
  }

  const topFields = Object.fromEntries(
    ['chief_complaint', 'diagnosis', 'clinical_notes', 'general_advice', 'follow_up_date']
      .map((field) => [field, resolveTopLevelField(
        entities.filter((entity) => entity.field === field),
        transcript
      )])
  );
  const patientIdentity = identifyPatient(transcript, selectedPatient);
  if (patientIdentity.mismatch) {
    issues.push({
      code: 'patient_identity_mismatch',
      severity: 'critical',
      mismatches: patientIdentity.mismatches
    });
  }

  for (const field of Object.values(topFields)) {
    if (field.status === 'conflicting' || field.status === 'ambiguous') {
      issues.push({ code: 'conflicting_clinical_field', severity: 'critical', evidence: field.evidence });
    }
  }
  for (const allergy of reportedAllergies) {
    issues.push({
      code: allergy.polarity === 'denied' ? 'allergy_denial_reported' : 'reported_allergy_requires_review',
      severity: 'review',
      evidence: makeEvidence(transcript, allergy.start, allergy.end)
    });
  }

  const uniqueIssues = new Map();
  for (const issue of issues) {
    const evidenceText = Array.isArray(issue.evidence)
      ? issue.evidence.map((entry) => normalizeComparableText(entry.text)).join('|')
      : normalizeComparableText(issue.evidence?.text || '');
    const key = [
      issue.code,
      issue.medicineKey || '',
      issue.field || '',
      (issue.candidateMedicineKeys || []).join('|'),
      evidenceText
    ].join(':');
    if (!uniqueIssues.has(key)) uniqueIssues.set(key, issue);
  }

  return {
    schemaVersion: 1,
    originalTranscript: transcript,
    normalization: {
      method: 'NFKC and native-digit normalization for comparisons; transcript and evidence offsets refer to original text.',
      unsupportedWordsRemoved: false
    },
    fields: topFields,
    medicines,
    reportedAllergies: reportedAllergies.map((allergy) => ({
      value: allergy.value,
      status: allergy.status,
      evidence: makeEvidence(transcript, allergy.start, allergy.end),
      profileUpdated: false,
      requiresClinicianConfirmation: true
    })),
    patientIdentity,
    issues: [...uniqueIssues.values()],
    reviewStatus: 'needs_review',
    requiresClinicianReview: true
  };
}

export function toLegacyExtractionItems(clinicalExtraction) {
  const legacyFrequencyLabels = {
    'Once daily': 'Once daily (1-0-0)',
    'Twice daily': 'Twice daily (1-0-1)',
    'Three times daily': 'Three times daily (1-1-1)'
  };
  const legacyInstructionLabels = {
    'Before food / empty stomach': 'Before food / Empty stomach'
  };
  return clinicalExtraction.medicines
    .filter((item) => ['current_prescription', 'unspecified'].includes(item.intent))
    .map((item) => {
      const selected = item.resolution.match;
      const values = Object.fromEntries(MEDICINE_FIELDS.map((field) => [
        field,
        item.fields[field].status === 'explicit' || item.fields[field].status === 'corrected'
          ? field === 'frequency'
            ? legacyFrequencyLabels[item.fields[field].value] || item.fields[field].value
            : field === 'instructions'
              ? legacyInstructionLabels[item.fields[field].value] || item.fields[field].value
              : item.fields[field].value
          : ''
      ]));
      const missingFields = ['strength', 'dosage', 'frequency', 'duration']
        .filter((field) => !values[field]);
      return {
        medicine_id: item.resolution.status === 'matched' &&
          !item.resolution.confirmationRequired &&
          !['fuzzy', 'phonetic'].includes(selected?.matchingMethod)
          ? selected?.legacyMedicineId || null
          : null,
        medicine_name: item.originalName,
        original_medicine_name: item.originalName,
        canonical_medicine_name: selected?.canonicalName || '',
        source_identifier: selected?.sourceIdentifier || null,
        strength: values.strength,
        dosage: values.dosage,
        frequency: values.frequency,
        duration: values.duration,
        instructions: values.instructions,
        intent: item.intent,
        resolution: item.resolution,
        evidence: item.evidence,
        fields: item.fields,
        review_status: 'proposed',
        needsReview: missingFields.length > 0,
        missingFields
      };
    });
}

export { normalizeClinicalText };
