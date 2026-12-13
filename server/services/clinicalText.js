const ENGLISH_NUMBERS = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
  seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50,
  sixty: 60, seventy: 70, eighty: 80, ninety: 90, hundred: 100, thousand: 1000, and: null,
  ek: 1, do: 2, teen: 3, char: 4, chaar: 4, paanch: 5, panch: 5, chhah: 6, chhe: 6,
  saat: 7, aath: 8, nau: 9, dus: 10, gyarah: 11, barah: 12, terah: 13, chaudah: 14,
  pandrah: 15, solah: 16, satrah: 17, atharah: 18, unnis: 19, bees: 20, tees: 30,
  chalis: 40, pachas: 50, saath: 60, sattar: 70, assi: 80, nabbe: 90, sau: 100,
  hazaar: 1000, ondu: 1, eradu: 2, mooru: 3, naalku: 4, aidu: 5, aaru: 6, elu: 7,
  entu: 8, ombattu: 9, hattu: 10, nooru: 100, saavira: 1000
};

const HINDI_NUMBERS = {
  'शून्य': 0, 'एक': 1, 'दो': 2, 'तीन': 3, 'चार': 4, 'पांच': 5, 'पाँच': 5, 'छह': 6,
  'छः': 6, 'सात': 7, 'आठ': 8, 'नौ': 9, 'दस': 10, 'ग्यारह': 11, 'बारह': 12, 'तेरह': 13,
  'चौदह': 14, 'पंद्रह': 15, 'पन्द्रह': 15, 'सोलह': 16, 'सत्रह': 17, 'अठारह': 18, 'उन्नीस': 19,
  'बीस': 20, 'तीस': 30, 'चालीस': 40, 'पचास': 50, 'साठ': 60, 'सत्तर': 70, 'अस्सी': 80,
  'नब्बे': 90, 'सौ': 100, 'हजार': 1000, 'हज़ार': 1000, 'और': null
};

const KANNADA_NUMBERS = {
  'ಸೊನ್ನೆ': 0, 'ಒಂದು': 1, 'ಒಂ': 1, 'ಎರಡು': 2, 'ಮೂರು': 3, 'ನಾಲ್ಕು': 4, 'ಐದು': 5, 'ಆರು': 6,
  'ಏಳು': 7, 'ಎಂಟು': 8, 'ಒಂಬತ್ತು': 9, 'ಹತ್ತು': 10, 'ಹನ್ನೊಂದು': 11, 'ಹನ್ನೆರಡು': 12,
  'ಹದಿಮೂರು': 13, 'ಹದಿನಾಲ್ಕು': 14, 'ಹದಿನೈದು': 15, 'ಹದಿನಾರು': 16, 'ಹದಿನೇಳು': 17,
  'ಹದಿನೆಂಟು': 18, 'ಹತ್ತೊಂಬತ್ತು': 19, 'ಇಪ್ಪತ್ತು': 20, 'ಮೂವತ್ತು': 30, 'ನಲವತ್ತು': 40,
  'ಐವತ್ತು': 50, 'ಅರವತ್ತು': 60, 'ಎಪ್ಪತ್ತು': 70, 'ಎಂಭತ್ತು': 80, 'ತೊಂಬತ್ತು': 90,
  'ನೂರು': 100, 'ಸಾವಿರ': 1000, 'ಮತ್ತು': null
};

const NUMBER_WORDS = new Map([
  ...Object.entries(ENGLISH_NUMBERS),
  ...Object.entries(HINDI_NUMBERS),
  ...Object.entries(KANNADA_NUMBERS)
]);

const DIGIT_MAP = new Map([
  ...[...'०१२३४५६७८९'].map((digit, index) => [digit, String(index)]),
  ...[...'೦೧೨೩೪೫೬೭೮೯'].map((digit, index) => [digit, String(index)])
]);

const WORD_PATTERN = /[\p{L}\p{M}]+|[\p{N}]+(?:[.,][\p{N}]+)?/gu;

export function normalizeClinicalText(text) {
  if (typeof text !== 'string') return '';
  return text
    .normalize('NFKC')
    .replace(/[०-९೦-೯]/gu, (digit) => DIGIT_MAP.get(digit) || digit)
    .toLowerCase();
}

export function tokenizeClinicalText(text) {
  return [...text.matchAll(WORD_PATTERN)].map((match) => ({
    value: match[0].normalize('NFKC').toLowerCase(),
    start: match.index,
    end: match.index + match[0].length
  }));
}

function trimmedRange(text, start, end) {
  while (start < end && /\s/u.test(text[start])) start += 1;
  while (end > start && /\s/u.test(text[end - 1])) end -= 1;
  return start < end ? { start, end, text: text.slice(start, end) } : null;
}

function splitRanges(text, start, end, separator) {
  const ranges = [];
  let cursor = start;
  const slice = text.slice(start, end);
  for (const match of slice.matchAll(separator)) {
    const range = trimmedRange(text, cursor, start + match.index);
    if (range) ranges.push(range);
    cursor = start + match.index + match[0].length;
  }
  const tail = trimmedRange(text, cursor, end);
  if (tail) ranges.push(tail);
  return ranges;
}

export function segmentClinicalText(transcript) {
  const sentences = splitRanges(transcript, 0, transcript.length, /(?<!\p{N})\.|\.(?!\p{N})|[!?।॥\n]+/gu);
  return sentences.map((sentence, index) => ({
    ...sentence,
    index,
    clauses: splitRanges(
      transcript,
      sentence.start,
      sentence.end,
      /(?<!\p{N}),|,(?!\p{N})|;+|(?<![\p{L}\p{N}])(?:and|then|also|और|तथा|ಮತ್ತು)(?![\p{L}\p{N}])/giu
    )
  }));
}

function numericValue(token) {
  const ascii = token.replace(/[०-९೦-೯]/gu, (digit) => DIGIT_MAP.get(digit) || digit);
  if (!/^\d+(?:[.,]\d+)?$/u.test(ascii)) return null;
  const parsed = Number(ascii.replace(',', '.'));
  return Number.isFinite(parsed) ? parsed : null;
}

function parseNumberWords(words) {
  let total = 0;
  let current = 0;
  let sawNumber = false;
  let previous;
  for (const word of words) {
    if (word === previous) continue;
    previous = word;
    const numeric = numericValue(word);
    if (numeric !== null) {
      if (sawNumber) return null;
      current = numeric;
      sawNumber = true;
      continue;
    }

    const value = NUMBER_WORDS.get(word.normalize('NFKC').toLowerCase());
    if (value === undefined) return null;
    if (value === null) continue;
    sawNumber = true;
    if (value === 100 || value === 1000) {
      current = Math.max(current, 1) * value;
      if (value === 1000) {
        total += current;
        current = 0;
      }
    } else {
      if (current % 10 !== 0 || (current % 100 && value >= 10)) return null;
      current += value;
    }
  }
  if (!sawNumber) return null;
  return total + current;
}

export function scanQuantifiedEntities(text, unitMap, field) {
  const tokens = tokenizeClinicalText(text);
  const entities = [];
  for (let startIndex = 0; startIndex < tokens.length; startIndex += 1) {
    const first = tokens[startIndex].value;
    if (numericValue(first) === null && !NUMBER_WORDS.has(first)) continue;
    if (text[tokens[startIndex].start - 1] === '/' || text[tokens[startIndex].end] === '/') continue;

    let number = null;
    let numberEnd = startIndex;
    const maxWords = Math.min(tokens.length, startIndex + 6);
    for (let endIndex = startIndex + 1; endIndex <= maxWords; endIndex += 1) {
      const phrase = tokens.slice(startIndex, endIndex).map((token) => token.value);
      const parsed = parseNumberWords(phrase);
      if (parsed === null) break;
      number = parsed;
      numberEnd = endIndex - 1;
    }
    if (number === null) continue;

    const unitIndex = numberEnd + 1;
    if (unitIndex >= tokens.length) continue;
    const unit = unitMap.get(tokens[unitIndex].value);
    if (!unit) continue;

    const start = tokens[startIndex].start;
    const end = tokens[unitIndex].end;
    const quantity = Number.isInteger(number) ? String(number) : String(number);
    entities.push({
      field,
      value: unit.format(quantity),
      start,
      end,
      evidence: text.slice(start, end),
      status: 'explicit'
    });
    startIndex = unitIndex;
  }
  return entities;
}

export function normalizeComparableText(text) {
  return normalizeClinicalText(text)
    .replace(/[\p{P}\p{S}\p{Z}]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}
