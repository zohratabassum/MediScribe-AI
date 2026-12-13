const METHOD_ORDER = {
  exact: 0,
  case_insensitive: 1,
  unicode_normalized: 2,
  normalized: 3,
  prefix: 4,
  fuzzy: 5,
  phonetic: 6
};
const MAX_GRAM_POSTING_SIZE = 256;
const MAX_GRAMS_PER_QUERY = 8;
const MAX_FUZZY_ALIASES = 64;
const MAX_PHONETIC_ALIASES = 64;
const MAX_RETURNED_CANDIDATES = 10;
const MAX_PREFIX_ALIASES = 256;
const MAX_PREFIX_RECORDS = 256;
const MAX_QUERY_CACHE_SIZE = 512;
const MIN_FUZZY_LENGTH = 6;
const MAX_FUZZY_LENGTH = 80;
const MAX_PHONETIC_LENGTH = 80;
const MIN_FUZZY_SIMILARITY = 0.78;
const MAX_FUZZY_TRANSCRIPT_WORDS = 5;

const TOKEN_PATTERN = /[\p{L}\p{N}\p{M}]+/gu;
const SOUNDEX_GROUPS = {
  b: '1', f: '1', p: '1', v: '1',
  c: '2', g: '2', j: '2', k: '2', q: '2', s: '2', x: '2', z: '2',
  d: '3', t: '3',
  l: '4',
  m: '5', n: '5',
  r: '6'
};
const TRIE_TERMINAL = Symbol('terminal');

export function normalizeMedicineText(value) {
  if (typeof value !== 'string') return '';
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{P}\p{S}\p{Z}]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function tokenizeTranscript(transcript) {
  const tokens = [];
  for (const match of transcript.matchAll(TOKEN_PATTERN)) {
    const value = normalizeMedicineText(match[0]);
    if (value) {
      tokens.push({
        value,
        start: match.index,
        end: match.index + match[0].length
      });
    }
  }
  return tokens;
}

function soundexWord(value) {
  if (!/^[a-z]+$/u.test(value)) return '';
  let code = value[0].toUpperCase();
  let previous = SOUNDEX_GROUPS[value[0]] || '';
  for (const letter of value.slice(1)) {
    const digit = SOUNDEX_GROUPS[letter] || '';
    if (digit && digit !== previous) code += digit;
    previous = digit;
  }
  return code.padEnd(4, '0').slice(0, 4);
}

function phoneticKey(normalized) {
  const words = normalized.split(' ');
  const codes = words.map(soundexWord);
  if (codes.length === 0 || codes.some((code) => !code)) return '';
  return codes.join(' ');
}

function characterTrigrams(value) {
  const characters = [...value];
  if (characters.length < 3) return [];
  const grams = new Set();
  for (let index = 0; index <= characters.length - 3; index += 1) {
    grams.add(characters.slice(index, index + 3).join(''));
  }
  return [...grams];
}

function boundedDamerauLevenshtein(left, right, limit) {
  const leftChars = [...left];
  const rightChars = [...right];
  if (Math.abs(leftChars.length - rightChars.length) > limit) return limit + 1;

  let previousPrevious = null;
  let previous = Array.from({ length: rightChars.length + 1 }, (_, index) => index);
  for (let row = 1; row <= leftChars.length; row += 1) {
    const current = new Array(rightChars.length + 1).fill(limit + 1);
    current[0] = row;
    const start = Math.max(1, row - limit);
    const end = Math.min(rightChars.length, row + limit);
    let rowMinimum = current[0];

    for (let column = start; column <= end; column += 1) {
      const substitutionCost = leftChars[row - 1] === rightChars[column - 1] ? 0 : 1;
      current[column] = Math.min(
        previous[column] + 1,
        current[column - 1] + 1,
        previous[column - 1] + substitutionCost
      );
      if (
        previousPrevious &&
        row > 1 &&
        column > 1 &&
        leftChars[row - 1] === rightChars[column - 2] &&
        leftChars[row - 2] === rightChars[column - 1]
      ) {
        current[column] = Math.min(current[column], previousPrevious[column - 2] + 1);
      }
      rowMinimum = Math.min(rowMinimum, current[column]);
    }

    if (rowMinimum > limit) return limit + 1;
    previousPrevious = previous;
    previous = current;
  }

  return previous[rightChars.length];
}

function exactMethod(input, alias) {
  const normalizedInput = input.normalize('NFC');
  const normalizedAlias = alias.normalize('NFC');
  if (input === alias) return 'exact';
  if (normalizedInput === normalizedAlias) return 'unicode_normalized';
  if (normalizedInput.toLowerCase() === normalizedAlias.toLowerCase()) {
    return 'case_insensitive';
  }
  return 'normalized';
}

function compareRankedMatches(left, right) {
  const sameCanonicalName =
    normalizeMedicineText(left.candidate.canonicalName) ===
    normalizeMedicineText(right.candidate.canonicalName);
  if (sameCanonicalName) {
    const leftIsRxNorm = left.candidate.sourceIdentifier?.system === 'RxNorm';
    const rightIsRxNorm = right.candidate.sourceIdentifier?.system === 'RxNorm';
    if (leftIsRxNorm !== rightIsRxNorm) return leftIsRxNorm ? -1 : 1;
  }
  return METHOD_ORDER[left.method] - METHOD_ORDER[right.method] ||
    right.similarityScore - left.similarityScore ||
    left.candidate.canonicalName.localeCompare(right.candidate.canonicalName) ||
    left.candidate.sourceRecordId.localeCompare(right.candidate.sourceRecordId);
}

function hasMedicineContext(transcript, start, end) {
  const preceding = transcript.slice(Math.max(0, start - 100), start);
  const following = transcript.slice(end, Math.min(transcript.length, end + 20));
  const precededByQuantity = /(?:\b\d+(?:[.,]\d+)?|one|two|three|four|five|six|seven|eight|nine|ten|एक|दो|तीन|चार|पांच|पाँच|ಒಂದು|ಎರಡು|ಮೂರು|ನಾಲ್ಕು)\s*$/iu.test(preceding);
  if (precededByQuantity) return false;

  const explicitContext = /(?:\b(?:prescrib(?:e|ed|ing)|start(?:\s+taking|\s+using)?|begin(?:\s+taking|\s+using)?|administer|give|consider|continue|discontinue|stop\s+taking|previously\s+took|used\s+to\s+take|currently\s+takes?|patient\s+(?:reports?|says?)\s+(?:taking|using|on)|allerg(?:ic|y)\s+to)|medicine\s+(?:named|called)|drug\s+called|दवा\s+(?:लिखें|दें|शुरू)|पहले|ಹಿಂದೆ|ಔಷಧಿ\s+(?:ನೀಡಿ|ಬಳಸಿ))\s+(?:(?:the|a|an)\s+)?$/iu.test(preceding);
  if (explicitContext) return true;
  if (/\btake\s+$/iu.test(preceding) &&
      /^\s+(?:khaa?ne ke ba+d|subah|after (?:food|dinner)|before food|ootada nantara)(?:\s|$|[.,])/iu.test(transcript.slice(end))) return true;
  const sentenceStart = Math.max(
    preceding.lastIndexOf('.'),
    preceding.lastIndexOf('!'),
    preceding.lastIndexOf('?'),
    preceding.lastIndexOf('।'),
    preceding.lastIndexOf('॥'),
    preceding.lastIndexOf('\n')
  );
  const sentenceContext = preceding.slice(sentenceStart + 1);
  const coordinatedPrescription = /(?<![\p{L}\p{N}])(?:and|then|also|aur|और|ಮತ್ತು)(?![\p{L}\p{N}])\s*$/iu.test(preceding) &&
    /\bprescrib(?:e|ed|ing)\b/iu.test(sentenceContext);
  if (coordinatedPrescription) return true;
  if (/^\s*(?:से\s+एलर्जी|ಅಲರ್ಜಿ)/u.test(following)) return true;

  const dosageImmediatelyAfter = /^\s*(?:[,;:=-]\s*)?\d+(?:[.,]\d+)?\s*(?:mg|mcg|µg|g|iu|unit|units|tablet|tablets|tab|tabs|capsule|capsules|cap|caps|puff|puffs|drop|drops|ml|tsp|teaspoon|teaspoons)\b/iu.test(following);
  const formulationStrengthContinues = /\d+(?:[.,]\d+)?\s*$/u.test(transcript.slice(start, end)) &&
    /^\s*(?:mg|mcg|µg|g|iu)\b/iu.test(following);
  return dosageImmediatelyAfter || formulationStrengthContinues;
}

function serializeCandidate(match) {
  return {
    terminologyId: match.candidate.catalogEntryId,
    sourceRecordId: match.candidate.sourceRecordId,
    canonicalName: match.candidate.canonicalName,
    matchedTerminology: {
      term: match.value,
      kind: match.kind,
      language: match.language,
      sourceTermType: match.sourceTermType
    },
    sourceIdentifier: match.candidate.sourceIdentifier,
    legacyMedicineId: match.candidate.legacyMedicineId,
    matchingMethod: match.method,
    similarityScore: Number(match.similarityScore.toFixed(4)),
    source: {
      name: match.candidate.sourceName,
      version: match.candidate.sourceVersion,
      url: match.candidate.sourceUrl,
      verificationDate: match.candidate.verificationDate
    },
    regionalApplicability: match.candidate.region
  };
}

function serializedCandidateKey(candidate) {
  return candidate.legacyMedicineId
    ? `legacy:${candidate.legacyMedicineId}`
    : `catalog:${candidate.terminologyId}`;
}

function lowerBound(values, query) {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (values[middle] < query) low = middle + 1;
    else high = middle;
  }
  return low;
}

function parseBrandNames(raw, medicineId) {
  const brands = JSON.parse(raw || '[]');
  if (!Array.isArray(brands) || brands.some((brand) => typeof brand !== 'string')) {
    throw new TypeError(`Invalid brand_names_json for legacy medicine ${medicineId}`);
  }
  return brands;
}

function legacyAliases(medicine) {
  const aliases = [{ value: medicine.generic_name, kind: 'generic', language: null }];
  const parentheticalNames = [...medicine.generic_name.matchAll(/\(([^)]+)\)/gu)]
    .map((match) => match[1].trim())
    .filter(Boolean);
  const baseName = medicine.generic_name.replace(/\s*\([^)]*\)/gu, ' ').replace(/\s+/gu, ' ').trim();
  if (baseName && baseName !== medicine.generic_name) {
    aliases.push({ value: baseName, kind: 'generic', language: null });
  }
  for (const parentheticalName of parentheticalNames) {
    aliases.push({ value: parentheticalName, kind: 'generic', language: null });
  }
  for (const brand of parseBrandNames(medicine.brand_names_json, medicine.id)) {
    aliases.push({ value: brand, kind: 'brand', language: null });
  }
  return aliases;
}

function makeLegacyCandidate(medicine) {
  return {
    key: `legacy:${medicine.id}`,
    catalogEntryId: null,
    sourceRecordId: medicine.id,
    canonicalName: medicine.generic_name,
    sourceName: medicine.source_name,
    sourceUrl: medicine.source_url,
    sourceVersion: null,
    verificationDate: medicine.verification_date || null,
    language: null,
    region: null,
    sourceIdentifier: { system: 'MediScribeMedicine', value: medicine.id },
    legacyMedicineId: medicine.id
  };
}

function sourceTermKind(termType) {
  if (['BN', 'SBD', 'SBDG', 'BPCK'].includes(termType)) return 'brand';
  if (['IN', 'MIN', 'PIN', 'SCD', 'SCDG', 'GPCK'].includes(termType)) return 'generic';
  return 'preferred';
}

export function createMedicineMatcher(db) {
  const matcher = {
    db,
    lexicon: new Map(),
    trie: new Map(),
    sortedAliases: [],
    trigramIndex: new Map(),
    phoneticIndex: new Map(),
    queryCache: new Map(),
    stats: {},
    refresh() {
      this.lexicon = new Map();
      this.trie = new Map();
      this.sortedAliases = [];
      this.trigramIndex = new Map();
      this.phoneticIndex = new Map();
      this.queryCache.clear();
      this._loadCatalog();
      this._buildIndexes();
      return this;
    },
    _addAlias(candidate, alias) {
      const value = typeof alias.value === 'string' ? alias.value.trim() : '';
      const normalized = normalizeMedicineText(value);
      if (!normalized) return;

      const records = this.lexicon.get(normalized) || [];
      const exists = records.some(
        (record) =>
          record.candidate.key === candidate.key &&
          record.kind === alias.kind &&
          record.value === value
      );
      if (!exists) {
        records.push({
          candidate,
          value,
          kind: alias.kind,
          language: alias.language || candidate.language,
          sourceTermType: alias.sourceTermType || null
        });
        this.lexicon.set(normalized, records);
      }
    },
    _loadCatalog() {
      const legacyRows = db.prepare(`
        SELECT id, generic_name, brand_names_json, source_name, source_url, verification_date
        FROM medicines
      `).all();
      for (const medicine of legacyRows) {
        const candidate = makeLegacyCandidate(medicine);
        for (const alias of legacyAliases(medicine)) {
          this._addAlias(candidate, alias);
        }
      }

      const entries = db.prepare(`
        SELECT id, source_name, source_record_id, source_version, preferred_name,
               term_type, language, region, source_url
        FROM medicine_catalog_entries
      `).all();
      const candidates = new Map();
      for (const entry of entries) {
        const candidate = {
          key: `catalog:${entry.id}`,
          catalogEntryId: entry.id,
          sourceRecordId: entry.source_record_id,
          canonicalName: entry.preferred_name,
          sourceName: entry.source_name,
          sourceUrl: entry.source_url,
          sourceVersion: entry.source_version,
          verificationDate: null,
          language: entry.language,
          region: entry.region,
          sourceIdentifier: {
            system: entry.source_name.includes('RxNorm') ? 'RxNorm' : entry.source_name,
            value: entry.source_record_id
          },
          legacyMedicineId: null
        };
        candidates.set(entry.id, candidate);
        this._addAlias(candidate, {
          value: entry.preferred_name,
          kind: sourceTermKind(entry.term_type),
          language: entry.language,
          sourceTermType: entry.term_type
        });
      }

      const sourceIdentifiers = db.prepare(`
        SELECT entry_id, identifier_system, identifier_value
        FROM medicine_catalog_identifiers
        WHERE relationship = 'concept'
      `).all();
      for (const identifier of sourceIdentifiers) {
        const candidate = candidates.get(identifier.entry_id);
        if (candidate) {
          candidate.sourceIdentifier = {
            system: identifier.identifier_system,
            value: identifier.identifier_value
          };
        }
      }

      const terms = db.prepare(`
        SELECT entry_id, term, term_kind, language, source_term_type
        FROM medicine_catalog_terms
      `).all();
      for (const term of terms) {
        const candidate = candidates.get(term.entry_id);
        if (!candidate) continue;
        this._addAlias(candidate, {
          value: term.term,
          kind: term.term_kind,
          language: term.language,
          sourceTermType: term.source_term_type
        });
      }
    },
    _buildIndexes() {
      const aliases = [...this.lexicon.keys()].sort();
      this.sortedAliases = aliases;
      let trieNodes = 1;

      for (const alias of aliases) {
        const words = alias.split(' ');
        let node = this.trie;
        for (let index = 0; index < words.length; index += 1) {
          const word = words[index];
          let child = node.get(word);
          if (index === words.length - 1) {
            if (child === undefined) {
              node.set(word, alias);
              trieNodes += 1;
            } else if (child instanceof Map) {
              child.set(TRIE_TERMINAL, alias);
            }
            continue;
          }

          if (typeof child === 'string') {
            child = new Map([[TRIE_TERMINAL, child]]);
            node.set(word, child);
          } else if (!child) {
            child = new Map();
            node.set(word, child);
            trieNodes += 1;
          }
          node = child;
        }

        for (const gram of characterTrigrams(alias)) {
          const posting = this.trigramIndex.get(gram) || [];
          posting.push(alias);
          this.trigramIndex.set(gram, posting);
        }

        const code = phoneticKey(alias);
        if (code) {
          const posting = this.phoneticIndex.get(code) || [];
          posting.push(alias);
          this.phoneticIndex.set(code, posting);
        }
      }

      this.stats = {
        legacyAndCatalogTerms: this.lexicon.size,
        candidates: 0,
        trieNodes,
        trigramKeys: this.trigramIndex.size,
        phoneticKeys: this.phoneticIndex.size,
        cacheHits: 0,
        queries: 0,
        lastFuzzyAliasesScored: 0,
        lastPhoneticAliasesScored: 0
      };
      const candidateKeys = new Set();
      for (const records of this.lexicon.values()) {
        for (const record of records) candidateKeys.add(record.candidate.key);
      }
      this.stats.candidates = candidateKeys.size;
    },
    _fuzzyAliases(normalized) {
      if (normalized.length < MIN_FUZZY_LENGTH || normalized.length > MAX_FUZZY_LENGTH) {
        return { aliases: [], truncated: false };
      }
      const postings = characterTrigrams(normalized)
        .map((gram) => this.trigramIndex.get(gram))
        .filter((posting) => posting && posting.length <= MAX_GRAM_POSTING_SIZE)
        .sort((left, right) => left.length - right.length)
        .slice(0, MAX_GRAMS_PER_QUERY);
      const overlapCounts = new Map();
      for (const posting of postings) {
        for (const alias of posting) {
          overlapCounts.set(alias, (overlapCounts.get(alias) || 0) + 1);
        }
      }

      const ranked = [...overlapCounts.entries()].sort((left, right) =>
        right[1] - left[1] ||
        Math.abs(left[0].length - normalized.length) - Math.abs(right[0].length - normalized.length) ||
        left[0].localeCompare(right[0])
      );
      return {
        aliases: ranked.slice(0, MAX_FUZZY_ALIASES).map(([alias]) => alias),
        truncated: ranked.length > MAX_FUZZY_ALIASES
      };
    },
    _phoneticAliases(normalized) {
      if (normalized.length > MAX_PHONETIC_LENGTH) {
        return { aliases: [], truncated: false };
      }
      const code = phoneticKey(normalized);
      if (!code) return { aliases: [], truncated: false };
      const posting = this.phoneticIndex.get(code) || [];
      return {
        aliases: posting.slice(0, MAX_PHONETIC_ALIASES),
        truncated: posting.length > MAX_PHONETIC_ALIASES
      };
    },
    _candidateMatches(input) {
      const normalized = normalizeMedicineText(input);
      const exactRecords = this.lexicon.get(normalized);
      if (exactRecords?.length) {
        return {
          matches: exactRecords.map((record) => ({
            ...record,
            method: exactMethod(input, record.value),
            similarityScore: 1
          })),
          truncated: false
        };
      }

      const matches = [];
      const fuzzy = this._fuzzyAliases(normalized);
      let fuzzyAliasesScored = 0;
      for (const alias of fuzzy.aliases) {
        const maxDistance = normalized.length >= 12 ? 2 : 1;
        const distance = boundedDamerauLevenshtein(normalized, alias, maxDistance);
        fuzzyAliasesScored += 1;
        const similarityScore = 1 - distance / Math.max(normalized.length, alias.length);
        if (distance <= maxDistance && similarityScore >= MIN_FUZZY_SIMILARITY) {
          for (const record of this.lexicon.get(alias) || []) {
            matches.push({ ...record, method: 'fuzzy', similarityScore });
          }
        }
      }

      const phonetic = this._phoneticAliases(normalized);
      let phoneticAliasesScored = 0;
      for (const alias of phonetic.aliases) {
        if (alias === normalized) continue;
        const maxLength = Math.max(normalized.length, alias.length);
        const maxDistance = Math.max(1, Math.floor(maxLength * 0.45));
        const distance = boundedDamerauLevenshtein(normalized, alias, maxDistance);
        phoneticAliasesScored += 1;
        const similarityScore = Math.max(0, 1 - distance / maxLength);
        if (similarityScore < 0.55) continue;
        for (const record of this.lexicon.get(alias) || []) {
          matches.push({ ...record, method: 'phonetic', similarityScore });
        }
      }

      this.stats.lastFuzzyAliasesScored = fuzzyAliasesScored;
      this.stats.lastPhoneticAliasesScored = phoneticAliasesScored;
      return {
        matches,
        truncated: fuzzy.truncated || phonetic.truncated
      };
    },
    matchName(input) {
      if (typeof input !== 'string') {
        throw new TypeError('Medicine name input must be a string');
      }
      this.stats.queries += 1;
      const cacheKey = input;
      let candidateResult = this.queryCache.get(cacheKey);
      if (candidateResult) {
        this.stats.cacheHits += 1;
      } else {
        candidateResult = this._candidateMatches(input);
        this.queryCache.set(cacheKey, candidateResult);
        if (this.queryCache.size > MAX_QUERY_CACHE_SIZE) {
          this.queryCache.delete(this.queryCache.keys().next().value);
        }
      }

      const ranked = new Map();
      for (const match of candidateResult.matches) {
        const existing = ranked.get(match.candidate.key);
        if (!existing || compareRankedMatches(match, existing) < 0) {
          ranked.set(match.candidate.key, match);
        }
      }
      const equivalent = new Map();
      for (const match of ranked.values()) {
        const key = normalizeMedicineText(match.candidate.canonicalName);
        const current = equivalent.get(key);
        if (!current || compareRankedMatches(match, current) < 0) equivalent.set(key, match);
      }
      const matches = [...equivalent.values()].sort(compareRankedMatches);
      const returnedMatches = matches.slice(0, MAX_RETURNED_CANDIDATES);
      const truncated = candidateResult.truncated || matches.length > MAX_RETURNED_CANDIDATES;
      const ambiguous = matches.length > 1 || truncated;
      const candidates = returnedMatches.map(serializeCandidate);
      const primary = candidates[0] || null;
      const requiresConfirmation =
        !primary ||
        ambiguous ||
        primary.matchingMethod === 'fuzzy' ||
        primary.matchingMethod === 'phonetic';

      return {
        originalInput: input,
        status: !primary ? 'unknown' : ambiguous ? 'ambiguous' : 'matched',
        match: primary,
        candidates,
        alternatives: candidates.slice(1),
        candidateCount: matches.length,
        candidatesTruncated: truncated,
        ambiguityStatus: !primary ? 'unknown' : ambiguous ? 'ambiguous' : 'unambiguous',
        confirmationRequired: requiresConfirmation,
        autoSubstitutionAllowed: false,
        similarityScoreSemantics: 'String similarity only; not a clinical probability.'
      };
    },
    search(input, limit = 8) {
      if (typeof input !== 'string') {
        throw new TypeError('Medicine search query must be a string');
      }
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_RETURNED_CANDIDATES) {
        throw new RangeError(`Medicine search limit must be between 1 and ${MAX_RETURNED_CANDIDATES}`);
      }

      const normalized = normalizeMedicineText(input);
      if (!normalized) {
        return {
          originalInput: input,
          status: 'unknown',
          match: null,
          candidates: [],
          alternatives: [],
          candidateCount: 0,
          candidatesTruncated: false,
          ambiguityStatus: 'unknown',
          confirmationRequired: true,
          autoSubstitutionAllowed: false,
          similarityScoreSemantics: 'String similarity only; not a clinical probability.'
        };
      }

      const ranked = new Map();
      let candidatesTruncated = false;
      const addCandidate = (candidate) => {
        const key = serializedCandidateKey(candidate);
        const current = ranked.get(key);
        if (!current || METHOD_ORDER[candidate.matchingMethod] < METHOD_ORDER[current.matchingMethod]) {
          ranked.set(key, candidate);
        }
      };

      const direct = this.matchName(input);
      for (const candidate of direct.candidates) addCandidate(candidate);
      candidatesTruncated = direct.candidatesTruncated;

      const start = lowerBound(this.sortedAliases, normalized);
      let visitedAliases = 0;
      let visitedRecords = 0;
      for (let index = start; index < this.sortedAliases.length; index += 1) {
        const alias = this.sortedAliases[index];
        if (!alias.startsWith(normalized)) break;
        if (alias !== normalized) {
          visitedAliases += 1;
          for (const record of this.lexicon.get(alias) || []) {
            if (visitedRecords >= MAX_PREFIX_RECORDS) {
              candidatesTruncated = true;
              break;
            }
            visitedRecords += 1;
            addCandidate(serializeCandidate({
              ...record,
              method: 'prefix',
              similarityScore: normalized.length / alias.length
            }));
          }
          if (visitedRecords >= MAX_PREFIX_RECORDS || visitedAliases >= MAX_PREFIX_ALIASES) {
            candidatesTruncated = true;
            break;
          }
        }
      }

      const matches = [...ranked.values()].sort((left, right) =>
        METHOD_ORDER[left.matchingMethod] - METHOD_ORDER[right.matchingMethod] ||
        right.similarityScore - left.similarityScore ||
        left.canonicalName.localeCompare(right.canonicalName) ||
        left.sourceRecordId.localeCompare(right.sourceRecordId)
      );
      const candidates = matches.slice(0, limit);
      candidatesTruncated ||= matches.length > limit;
      const ambiguous = matches.length > 1 || candidatesTruncated;
      for (const candidate of candidates) {
        candidate.confirmationRequired =
          ambiguous ||
          candidate.matchingMethod === 'prefix' ||
          candidate.matchingMethod === 'fuzzy' ||
          candidate.matchingMethod === 'phonetic';
      }
      const primary = candidates[0] || null;

      return {
        originalInput: input,
        status: !primary ? 'unknown' : ambiguous ? 'ambiguous' : 'matched',
        match: primary,
        candidates,
        alternatives: candidates.slice(1),
        candidateCount: matches.length,
        candidatesTruncated,
        ambiguityStatus: !primary ? 'unknown' : ambiguous ? 'ambiguous' : 'unambiguous',
        confirmationRequired: !primary || ambiguous || primary.confirmationRequired,
        autoSubstitutionAllowed: false,
        similarityScoreSemantics: 'String similarity only; not a clinical probability.'
      };
    },
    findMentions(transcript, supportsMention = null) {
      if (typeof transcript !== 'string') {
        throw new TypeError('Transcript must be a string');
      }

      const tokens = tokenizeTranscript(transcript);
      const exactSpans = [];
      const coveredTokens = new Set();

      for (let startIndex = 0; startIndex < tokens.length; startIndex += 1) {
        if (coveredTokens.has(startIndex)) continue;
        let node = this.trie;
        let longestEnd = -1;
        for (let tokenIndex = startIndex; tokenIndex < tokens.length; tokenIndex += 1) {
          const child = node.get(tokens[tokenIndex].value);
          if (typeof child === 'string') {
            longestEnd = tokenIndex;
            break;
          }
          if (!(child instanceof Map)) break;
          node = child;
          if (node.has(TRIE_TERMINAL)) longestEnd = tokenIndex;
        }
        if (longestEnd >= startIndex) {
          const start = tokens[startIndex].start;
          const end = tokens[longestEnd].end;
          exactSpans.push({ start, end });
          for (let tokenIndex = startIndex; tokenIndex <= longestEnd; tokenIndex += 1) {
            coveredTokens.add(tokenIndex);
          }
        }
      }

      const fuzzySpans = [];
      for (let startIndex = 0; startIndex < tokens.length; startIndex += 1) {
        if (coveredTokens.has(startIndex)) continue;
        const maxWords = Math.min(
          MAX_FUZZY_TRANSCRIPT_WORDS,
          tokens.length - startIndex
        );
        for (let wordCount = 1; wordCount <= maxWords; wordCount += 1) {
          const endIndex = startIndex + wordCount - 1;
          let overlapsKnownMention = false;
          for (let index = startIndex; index <= endIndex; index += 1) {
            if (coveredTokens.has(index)) {
              overlapsKnownMention = true;
              break;
            }
          }
          if (overlapsKnownMention) break;

          const start = tokens[startIndex].start;
          const end = tokens[endIndex].end;
          if (!hasMedicineContext(transcript, start, end)) continue;
          const resolution = this.matchName(transcript.slice(start, end));
          if (
            resolution.match &&
            (resolution.match.matchingMethod === 'fuzzy' ||
              resolution.match.matchingMethod === 'phonetic')
          ) {
            fuzzySpans.push({ start, end, resolution });
          }
        }
      }

      const selectedFuzzySpans = [];
      fuzzySpans.sort((left, right) =>
        left.start - right.start ||
        right.resolution.match.similarityScore - left.resolution.match.similarityScore ||
        right.end - left.end
      );
      for (const span of fuzzySpans) {
        if (selectedFuzzySpans.some((selected) => span.start < selected.end && span.end > selected.start)) {
          continue;
        }
        selectedFuzzySpans.push(span);
      }

      const spans = [
        ...exactSpans.map((span) => ({ ...span, exact: true })),
        ...selectedFuzzySpans.map((span) => ({ ...span, exact: false }))
      ].sort((left, right) => left.start - right.start || right.end - left.end);
      const nonOverlapping = [];
      for (const span of spans) {
        const last = nonOverlapping[nonOverlapping.length - 1];
        if (last && span.start < last.end) {
          if (!last.exact && span.exact) nonOverlapping[nonOverlapping.length - 1] = span;
          continue;
        }
        nonOverlapping.push(span);
      }

      const mentions = nonOverlapping.map((span) => {
        const originalInput = transcript.slice(span.start, span.end);
        return {
          originalInput,
          start: span.start,
          end: span.end,
          resolution: span.resolution || this.matchName(originalInput)
        };
      });
      const contextualMentions = [];
      for (const mention of mentions) {
        const previous = contextualMentions[contextualMentions.length - 1];
        const matchingMethod = mention.resolution.match?.matchingMethod;
        const strongCatalogMatch = !['fuzzy', 'phonetic'].includes(matchingMethod);
        const connectedListItem = previous &&
          strongCatalogMatch &&
          !/[.!?।॥\n]/u.test(transcript.slice(previous.end, mention.start)) &&
          /^(?:\s*(?:,|and|&)\s*)$/iu.test(transcript.slice(previous.end, mention.start));
        if (hasMedicineContext(transcript, mention.start, mention.end) ||
            (strongCatalogMatch && (connectedListItem || supportsMention?.(mention)))) {
          contextualMentions.push(mention);
        }
      }

      return { originalTranscript: transcript, mentions: contextualMentions };
    },
    getStats() {
      return { ...this.stats, cachedQueries: this.queryCache.size };
    }
  };

  return matcher.refresh();
}
