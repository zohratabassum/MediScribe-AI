import { scanQuantifiedEntities } from './clinicalText.js';

const STRENGTH_UNITS = new Map([
  ['mg', { format: (value) => `${value} mg` }],
  ['milligram', { format: (value) => `${value} mg` }],
  ['milligrams', { format: (value) => `${value} mg` }],
  ['मिलीग्राम', { format: (value) => `${value} mg` }],
  ['ಮಿಲಿಗ್ರಾಮ್', { format: (value) => `${value} mg` }],
  ['mcg', { format: (value) => `${value} mcg` }],
  ['µg', { format: (value) => `${value} mcg` }],
  ['microgram', { format: (value) => `${value} mcg` }],
  ['micrograms', { format: (value) => `${value} mcg` }],
  ['g', { format: (value) => `${value} g` }],
  ['gram', { format: (value) => `${value} g` }],
  ['grams', { format: (value) => `${value} g` }],
  ['ग्राम', { format: (value) => `${value} g` }],
  ['ಗ್ರಾಂ', { format: (value) => `${value} g` }],
  ['iu', { format: (value) => `${value} IU` }],
  ['unit', { format: (value) => `${value} ${Number(value) === 1 ? 'unit' : 'units'}` }],
  ['units', { format: (value) => `${value} ${Number(value) === 1 ? 'unit' : 'units'}` }],
  ['%', { format: (value) => `${value}%` }]
]);

for (const unit of ['एमजी', 'मिग्रा', 'मिलिग्राम', 'ಎಂಜಿ', 'ಎಮ್ಜಿ', 'ಮಿಲ್ಲಿಗ್ರಾಂ', 'ಮಿಲಿಗ್ರಾಂ']) {
  STRENGTH_UNITS.set(unit, STRENGTH_UNITS.get('mg'));
}
const DOSAGE_UNITS = new Map();
function addDosageUnit(names, singular, plural) {
  for (const name of names) {
    DOSAGE_UNITS.set(name, {
      format: (value) => `${value} ${Number(value) === 1 ? singular : plural}`
    });
  }
}
addDosageUnit(['tablet', 'tablets', 'tab', 'tabs', 'गोली', 'गोलियां', 'गोलियाँ', 'goli', 'goliyan', 'ಮಾತ್ರೆ', 'ಮಾತ್ರೆಗಳು', 'matre'], 'tablet', 'tablets');
addDosageUnit(['capsule', 'capsules', 'cap', 'caps', 'कैप्सूल', 'ಕ್ಯಾಪ್ಸುಲ್', 'capsul'], 'capsule', 'capsules');
addDosageUnit(['टैबलेट', 'टेबलेट', 'ಟ್ಯಾಬ್ಲೆಟ್', 'maatre'], 'tablet', 'tablets');
addDosageUnit(['puff', 'puffs'], 'puff', 'puffs');
addDosageUnit(['drop', 'drops', 'बूंद', 'बूंदें', 'ಹನಿ', 'ಹನಿಗಳು'], 'drop', 'drops');
addDosageUnit(['ml', 'milliliter', 'milliliters', 'मिलीलीटर', 'ಮಿಲಿಲೀಟರ್'], 'ml', 'ml');
addDosageUnit(['tsp', 'teaspoon', 'teaspoons'], 'teaspoon', 'teaspoons');

const DURATION_UNITS = new Map();
function addDurationUnit(names, singular, plural) {
  for (const name of names) {
    DURATION_UNITS.set(name, {
      format: (value) => `${value} ${Number(value) === 1 ? singular : plural}`
    });
  }
}
addDurationUnit(['day', 'days', 'दिन', 'दिनों', 'din', 'dina', 'ದಿನ', 'ದಿನಗಳು'], 'day', 'days');
addDurationUnit(['week', 'weeks', 'सप्ताह', 'हफ्ते', 'hafta', 'hafton', 'ವಾರ', 'ವಾರಗಳು', 'vaara', 'vara'], 'week', 'weeks');
addDurationUnit(['month', 'months', 'महीना', 'महीने', 'ತಿಂಗಳು', 'ತಿಂಗಳುಗಳು'], 'month', 'months');

const FREQUENCIES = [
  { pattern: /(?:ಬೆಳಿಗ್ಗೆ|ಬೆಳಗ್ಗೆ|beligg?e|belagg?e|सुबह|subah|morning)\s+(?:(?:ಮತ್ತು|ಮತ್ತೆ|mattu|matte|और|aur|and)\s+)?(?:ಸಂಜೆ|sanje|ಶಾಮ್|शाम|shaam|sham|evening)(?![\p{L}\p{M}])/giu, value: 'Twice daily' },
  { pattern: /(?<![\p{L}\p{M}])(?:(?:once\s+)?(?:in\s+)?(?:the\s+)?morning\s+(?:(?:and|then)\s+)?(?:at\s+)?(?:night|evening)|(?:once\s+)?(?:at\s+)?night\s+(?:(?:and|then)\s+)(?:in\s+)?(?:the\s+)?morning)(?![\p{L}\p{M}])/giu, value: 'Twice daily' },
  { pattern: /(?<![\p{L}\p{M}])(?:morning\s+and\s+in the\s+evening|to wise (?:daily|a day))(?![\p{L}\p{M}])/giu, value: 'Twice daily' },
  { pattern: /(?<![\p{L}\p{N}])(?:once(?:\s+(?:a|per))?\s+day|once daily|1\s*[-–]\s*0\s*[-–]\s*0|od|ek\s+ba+r|दिन में एक बार|din(?:e)?\s+me(?:in)?\s+ek\s+ba+r|ondhu\s+sala|ದಿನಕ್ಕೆ ಒಮ್ಮೆ|ದಿನದಲ್ಲಿ ಒಂದು ಬಾರಿ|dinakke\s+ondu\s+baari)(?![\p{L}\p{N}])/giu, value: 'Once daily' },
  { pattern: /(?<![\p{L}\p{N}])(?:twice(?:\s+(?:a|per))?\s+day|twice daily|two times (?:a )?day|2\s*[-–]\s*0\s*[-–]\s*0|1\s*[-–]\s*0\s*[-–]\s*1|bd|bid|subah\s+shaam|do\s+ba+r|दिन में दो बार|din(?:e)?\s+me(?:in)?\s+do\s+ba+r|belagge\s+(?:mattu\s+)?ra{1,2}tri|ಬೆಳಗ್ಗೆ ಮತ್ತು ರಾತ್ರಿ|ದಿನಕ್ಕೆ ಎರಡು ಬಾರಿ|dinakke\s+eradu\s+baari)(?![\p{L}\p{N}])/giu, value: 'Twice daily' },
  { pattern: /(?<![\p{L}\p{N}])(?:three times (?:a )?day|three times daily|1\s*[-–]\s*1\s*[-–]\s*1|tds|tid|subah\s+dopahar\s+shaam|teen\s+baar|दिन में तीन बार|din(?:e)?\s+me(?:in)?\s+teen\s+baar|ದಿನಕ್ಕೆ ಮೂರು ಬಾರಿ)(?![\p{L}\p{N}])/giu, value: 'Three times daily' },
  { pattern: /(?<![\p{L}\p{N}])(?:four times (?:a )?day|four times daily|qid|चार बार दिन में|ದಿನಕ್ಕೆ ನಾಲ್ಕು ಬಾರಿ)(?![\p{L}\p{N}])/giu, value: 'Four times daily' },
  { pattern: /(?<![\p{L}\p{N}])(?:daily|every day|रोज़|रोज|ಪ್ರತಿದಿನ)(?![\p{L}\p{N}])/giu, value: 'Daily (times per day unspecified)' },
  { pattern: /(?<![\p{L}\p{N}])(?:sos|as needed|when required|jab zaroorat ho|जरूरत पड़ने पर|आवश्यकतानुसार|ಅಗತ್ಯವಿದ್ದಾಗ|aavashyakategondu)(?![\p{L}\p{N}])/giu, value: 'As needed (SOS)' },
  { pattern: /(?<![\p{L}\p{N}])every\s+\d+\s+hours?(?![\p{L}\p{N}])/giu, value: (match) => match.replace(/\s+/gu, ' ').trim() }
];

const INSTRUCTION_PATTERNS = [
  { pattern: /(?:ಊಟ(?:ದ)?\s*(?:ಆದ\s*ಮೇಲೆ|ಮೇಲೆ)|oota(?:da)?\s*(?:aada\s*)?mele|khaa?na\s+khaane\s+ke\s+baad)/giu, value: 'After food' },
  { pattern: /\b(?:after|before|with)\s+(?:dinner|lunch|breakfast)\b/giu, value: (text) => text[0].toUpperCase() + text.slice(1).toLowerCase() },
  { pattern: /\bkhaane ke baad\b|\bkhaa?ne ke bad\b/giu, value: 'After food' },
  { pattern: /(?<![\p{L}\p{N}])(?:after food|after meals|after a meal|khane ke baad|खाने के बाद|भोजन के बाद|ಊಟದ ನಂತರ|ootada nantara)(?![\p{L}\p{N}])/giu, value: 'After food' },
  { pattern: /(?<![\p{L}\p{N}])(?:before food|before meals|before a meal|empty stomach|khane se pehle|खाने से पहले|खाली पेट|ಊಟಕ್ಕಿಂತ ಮೊದಲು|oota\s*kkin?ta\s+modalu|ootakkinta\s+modalu)(?![\p{L}\p{N}])/giu, value: 'Before food / empty stomach' },
  { pattern: /(?<![\p{L}\p{N}])(?:with food|with meals|khane ke saath|खाने के साथ|ಊಟದ ಜೊತೆ)(?![\p{L}\p{N}])/giu, value: 'With food' },
  { pattern: /(?<![\p{L}\p{N}])(?:at bedtime|before sleeping|before sleep|रात को सोने से पहले|ಮಲಗುವ ಮೊದಲು)(?![\p{L}\p{N}])/giu, value: 'At bedtime' }
];

const TEXT_FIELDS = [
  {
    field: 'chief_complaint',
    patterns: [
      /((?:बुखार|बुख़ार|खांसी|सिर दर्द)(?: और (?:बुखार|खांसी|सिर दर्द))*)\s+है/gu,
      /((?:ಜ್ವರ|ಕೆಮ್ಮು|ತಲೆನೋವು)(?: ಮತ್ತು (?:ಜ್ವರ|ಕೆಮ್ಮು|ತಲೆನೋವು))*)\s*ಇದೆ/gu,
      /(?:chief complaint\s*(?:is|:)|patient\s+(?:reports?|presents?\s+with|has)|reports?|complain(?:t)?s?\s+of|i\s+have)\s+([^.;!?\n।॥]+)/giu,
      /(?:patient|मरीज|मरीज़|रोगी)\s*(?:को|ಗೆ)\s+([^,.;!?\n।॥]+?)\s+(?:है|हैं|ಇದೆ|ide|hai)(?![\p{L}\p{M}])/giu,
      /(?:मुझे|ನನಗೆ)\s+([^,.;!?\n।॥]+?)\s+(?:है|हैं|ಇದೆ)(?![\p{L}\p{M}])/gu,
      /((?:bukhar|bukhaar|jwar(?:a)?|fever|khansi|kemmu|cough|sore throat|throat pain|gale\s+me(?:in)?\s+dard|sir\s+dard|headache|body pain|deha novu|badana novu)(?:\s+(?:aur|and|mattu|matte)\s+(?:bukhar|bukhaar|jwar(?:a)?|fever|khansi|kemmu|cough|sore throat|throat pain|gale\s+me(?:in)?\s+dard|sir\s+dard|headache|body pain|deha novu|badana novu))*)\s+(?:hai|hain|ide|agide)/giu,
      /(?:mujhe|patient\s+ko|unhe|unko)\s+((?:bukhar|bukhaar|jwar(?:a)?|khansi|gale\s+me(?:in)?\s+dard|sir\s+dard|body pain)(?:\s+(?:aur|and)\s+(?:bukhar|bukhaar|jwar(?:a)?|khansi|gale\s+me(?:in)?\s+dard|sir\s+dard|body pain))*)\s+(?:hai|hain|ho\s+raha\s+hai)/giu,
      /मुख्य शिकायत\s*(?:है|:)?\s*([^.;!?\n।॥]+)/gu,
      /ಮುಖ್ಯ ದೂರು\s*(?:ಎಂದರೆ|:)?\s*([^.;!?\n।॥]+)/gu,
      /(?:^|[.;!\n।॥]\s*)((?:fever|headache|cough|cold|sore throat|throat pain|body pain|body ache|nausea|vomiting|diarrhea|acidity|chest pain|shortness of breath|wheezing|dizziness|fatigue|weakness)(?:\s*(?:,|and)\s*(?:fever|headache|cough|cold|sore throat|throat pain|body pain|body ache|nausea|vomiting|diarrhea|acidity|chest pain|shortness of breath|wheezing|dizziness|fatigue|weakness))*)(?=\s*(?:[,.;!\n]|$))/giu
    ]
  },
  {
    field: 'diagnosis',
    patterns: [
      /(?:diagnosis\s*(?:is|:)|diagnosed\s+with)\s+([^.;!?\n।॥]+)/giu,
      /(?:nidan|roganirnaya)\s*(?:(?:hai|andre)\s*)?[:：]?\s*([^.;!?\n।॥]+)/giu,
      /निदान\s*(?:है|:)?\s*([^.;!?\n।॥]+)/gu,
      /ರೋಗನಿರ್ಣಯ\s*(?:ಎಂದರೆ|:)?\s*([^.;!?\n।॥]+)/gu
    ]
  },
  {
    field: 'general_advice',
    patterns: [
      /(?:\badvise(?:d)?\s+(?:to\s+)?)([^.;!?\n।॥]+)/giu,
      /((?:पानी\s+(?:ज्यादा|ज़्यादा|अधिक)|(?:ज्यादा|ज़्यादा|अधिक)\s+पानी)\s+(?:पी[नज][ीाेि]*(?:ए|ये)?|पिएं|पिएँ|पीएं|पियो)(?:\s+है)?|(?:paani|pani)\s+(?:zyada|jyada|adhik)\s+pi\w+(?:\s+hai)?|ಹೆಚ್ಚು\s+ನೀರು\s+ಕುಡಿಯಿರಿ)/giu,
      /(?:general advice\s*(?:is|:)|advised\s+(?:to\s+)?|advice\s*:|salah(?:\s+(?:hai|di))?|salahe(?:\s+(?:andre|ide))?)\s*[:：]?\s*([^.;!?\n।॥]+)/giu,
      /((?:please\s+)?(?:drink|rest|stay hydrated|maintain hydration|avoid alcohol|avoid smoking)\b[^.;!?\n।॥]+)/giu,
      /((?:(?:pani|paani)\s+(?:piyein|piyen|pijiye|piyo|piye[ंँ]?)(?![\p{L}\p{N}])|(?:aaraam|aaram|aram)\s+(?:karein|karen|kijiye|karo)(?![\p{L}\p{N}]))(?:\s+(?:aur|and)\s+(?:(?:pani|paani)\s+(?:piyein|piyen|pijiye|piyo|piye[ंँ]?)(?![\p{L}\p{N}])|(?:aaraam|aaram|aram)\s+(?:karein|karen|kijiye|karo)(?![\p{L}\p{N}])))*)/giu,
      /((?:bisi\s+)?neeru\s+kudiyiri(?:\s+(?:mattu|matte|and)\s+vishranti\s+(?:thagolli|tagolli))?|vishranti\s+(?:thagolli|tagolli))/giu,
      /(पानी (?:पिए[ंँ]?|पीएं?|पीजिए)(?:\s+(?:और|तथा)\s+आराम (?:करें|करिए))?|आराम (?:करें|करिए)|ನೀರು ಕುಡಿಯಿರಿ(?:\s+ಮತ್ತು\s+ವಿಶ್ರಾಂತಿ ಪಡೆಯಿರಿ)?|ವಿಶ್ರಾಂತಿ ಪಡೆಯಿರಿ)/gu,
      /सलाह\s*(?:है|:)?\s*([^.;!?\n।॥]+)/gu,
      /ಸಲಹೆ\s*(?:ಎಂದರೆ|:)?\s*([^.;!?\n।॥]+)/gu
    ]
  },
  {
    field: 'clinical_notes',
    patterns: [
      /(?:observations?|on examination|exam(?:ination)? findings)\s*[:,]?\s+([^.;!?\n।॥]+)/giu,
      /(?:clinical notes?|case notes?|notes?|history)\s*(?:(?:is|are)\s*|[:：]\s*)([^.;!?\n।॥]+)/giu,
      /(?:टिप्पणी|ಟಿಪ್ಪಣಿ|tipanni|tippani)\s*(?:है|ಎಂದರೆ|:|：)\s*([^.;!?\n।॥]+)/giu
    ]
  }
];

const CORRECTION_PATTERN = /(?<![\p{L}\p{N}])(?:correction|actually|i mean|make (?:it|that)|sorry|change (?:it|that) to|replace (?:it|that) with|instead|सुधार|मेरा मतलब|mera matlab|badal kar|ತಿದ್ದುಪಡಿ|ಅಂದರೆ|badalige)(?![\p{L}\p{N}])/iu;
const REFERENCE_PATTERN = /(?<![\p{L}\p{N}])(?:it|that medicine|same medicine|the same drug|उस दवा|वही दवा|ಅದೇ ಔಷಧಿ|ಆ ಔಷಧಿ)(?![\p{L}\p{N}])/iu;

function collectRegexEntities(text, field, entries) {
  const entities = [];
  for (const entry of entries) {
    const pattern = new RegExp(entry.pattern.source, entry.pattern.flags);
    for (const match of text.matchAll(pattern)) {
      const start = match.index;
      const end = start + match[0].length;
      const value = typeof entry.value === 'function' ? entry.value(match[0]) : entry.value;
      entities.push({
        field,
        value,
        start,
        end,
        evidence: text.slice(start, end),
        status: 'explicit'
      });
    }
  }
  return entities;
}

function collectTextFieldEntities(transcript) {
  const entities = [];
  for (const definition of TEXT_FIELDS) {
    for (const regex of definition.patterns) {
      for (const match of transcript.matchAll(new RegExp(regex.source, regex.flags))) {
        const value = match[1]?.trim();
        if (!value) continue;
        const localOffset = match[0].lastIndexOf(match[1]);
        const start = match.index + localOffset;
        const end = start + match[1].length;
        entities.push({
          field: definition.field,
          value,
          start,
          end,
          evidence: transcript.slice(start, end),
          status: 'explicit'
        });
      }
    }
  }
  return entities;
}

const FOLLOW_UP_LEAD = String.raw`(?<![\p{L}\p{N}])(?:follow[\s-]?up|review|come\s+back|return|visit\s+again|next\s+visit|revisit)(?![\p{L}\p{N}])`;
const MONTH_NAMES = new Map([
  ['jan', 1], ['january', 1], ['feb', 2], ['february', 2], ['mar', 3], ['march', 3],
  ['apr', 4], ['april', 4], ['may', 5], ['jun', 6], ['june', 6], ['jul', 7],
  ['july', 7], ['aug', 8], ['august', 8], ['sep', 9], ['sept', 9], ['september', 9],
  ['oct', 10], ['october', 10], ['nov', 11], ['november', 11], ['dec', 12], ['december', 12]
]);
const NUMBER_WORDS = new Map([
  ['a', 1], ['an', 1], ['one', 1], ['two', 2], ['three', 3], ['four', 4], ['five', 5], ['six', 6],
  ['seven', 7], ['eight', 8], ['nine', 9], ['ten', 10], ['eleven', 11], ['twelve', 12]
]);

function formatCalendarDate(year, month, day) {
  if (!Number.isInteger(year) || year < 1000 || year > 9999 ||
      !Number.isInteger(month) || month < 1 || month > 12 ||
      !Number.isInteger(day) || day < 1 || day > 31) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return null;
  }
  return date.toISOString().slice(0, 10);
}

function parseExplicitDate(value) {
  const raw = value.trim().replace(/[,.]+$/u, '');
  let match = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/u);
  if (match) return formatCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]));

  const monthPattern = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
  match = raw.match(new RegExp(`^(${monthPattern})\\s+(\\d{1,2})(?:st|nd|rd|th)?[,]?\\s+(\\d{4})$`, 'iu'));
  if (match) {
    return formatCalendarDate(Number(match[3]), MONTH_NAMES.get(match[1].toLowerCase()), Number(match[2]));
  }
  match = raw.match(new RegExp(`^(\\d{1,2})(?:st|nd|rd|th)?\\s+(${monthPattern})[,]?\\s+(\\d{4})$`, 'iu'));
  if (match) {
    return formatCalendarDate(Number(match[3]), MONTH_NAMES.get(match[2].toLowerCase()), Number(match[1]));
  }

  match = raw.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/u);
  if (match) {
    const first = Number(match[1]);
    const second = Number(match[2]);
    const year = Number(match[3]);
    if (first > 12 && second <= 12) return formatCalendarDate(year, second, first);
    if (second > 12 && first <= 12) return formatCalendarDate(year, first, second);
  }
  return null;
}

function consultationDateOnly(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }
  if (typeof value !== 'string') return null;
  const match = value.match(/^(\d{4}-\d{2}-\d{2})(?:$|[T\s])/u);
  return match ? parseExplicitDate(match[1]) : null;
}

function addRelativeDays(consultationDate, days) {
  const baseDate = consultationDateOnly(consultationDate);
  if (!baseDate || !Number.isInteger(days) || days < 1 || days > 365) return null;
  const date = new Date(`${baseDate}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function relativeIntervalDays(amount, unit) {
  const normalizedAmount = amount.toLowerCase();
  if (['few', 'a few', 'several', 'some'].includes(normalizedAmount)) return null;
  const count = /^\d{1,3}$/u.test(normalizedAmount)
    ? Number(normalizedAmount)
    : NUMBER_WORDS.get(normalizedAmount);
  if (!count) return null;
  return count * (/^week/u.test(unit.toLowerCase()) ? 7 : 1);
}

function collectFollowUpEntities(transcript, consultationDate) {
  const entities = [];
  const patterns = [
    /(?<![\p{L}\p{N}])(?:follow[\s-]?up|review|come\s+back|return|visit\s+again|next\s+visit|revisit)\s+(?:on|date(?:\s+is)?)\s+([0-9]{4}-[0-9]{2}-[0-9]{2}|[^.;!?\n।॥]+)/giu,
    /(?:agali\s+mulaqat|agli\s+mulaqat|phir\s+(?:se\s+)?aana)\s*(?:(?:ki\s+(?:tareekh|tarikh)|date|on|ko)\s*)?[:：]?\s*([0-9]{4}-[0-9]{2}-[0-9]{2})/giu,
    /(?:mundina\s+bheti|matte\s+bheti|matte\s+banni)\s*(?:(?:dinaanka|dinanka|date|on|ge)\s*)?[:：]?\s*([0-9]{4}-[0-9]{2}-[0-9]{2})/giu,
    /(?:अनुवर्ती|अगली मुलाकात|फॉलो[\s-]?अप|दोबारा\s+(?:आएं|मिलें))\s*(?:की तारीख|तारीख|दिनांक|को|पर|date)?\s*[:：]?\s*([0-9]{4}-[0-9]{2}-[0-9]{2})/gu,
    /(?:ಮುಂದಿನ ಭೇಟಿ|ಪುನಃ ಭೇಟಿ|ಮತ್ತೆ\s+ಬನ್ನಿ)\s*(?:ದಿನಾಂಕ|ದಿನ|ರಂದು|date)?\s*[:：]?\s*([0-9]{4}-[0-9]{2}-[0-9]{2})/gu
  ];
  for (const pattern of patterns) {
    for (const match of transcript.matchAll(pattern)) {
      const raw = match[1].trim();
      const dateStart = match.index + match[0].lastIndexOf(match[1]);
      const value = parseExplicitDate(raw);
      entities.push({
        field: 'follow_up_date',
        value: value || '',
        start: dateStart,
        end: dateStart + match[1].length,
        evidence: transcript.slice(dateStart, dateStart + match[1].length),
        status: value ? 'explicit' : 'ambiguous'
      });
    }
  }

  const relativePatterns = [
    new RegExp(`${FOLLOW_UP_LEAD}\\s+(?:in|after)\\s+(\\d{1,3}|a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\\s+(days?|weeks?)`, 'giu'),
    new RegExp(`${FOLLOW_UP_LEAD}\\s+tomorrow`, 'giu'),
    new RegExp(`${FOLLOW_UP_LEAD}\\s+next\\s+(week)`, 'giu'),
    new RegExp(`${FOLLOW_UP_LEAD}\\s+(?:in|after)\\s+(a few|few|several|some)\\s+(days?|weeks?)`, 'giu')
  ];
  for (const pattern of relativePatterns) {
    for (const match of transcript.matchAll(pattern)) {
      const interval = /\btomorrow\b/iu.test(match[0])
        ? 1
        : /\bnext\s+week\b/iu.test(match[0])
          ? 7
          : relativeIntervalDays(match[1], match[2]);
      const value = interval ? addRelativeDays(consultationDate, interval) : null;
      entities.push({
        field: 'follow_up_date',
        value: value || '',
        start: match.index,
        end: match.index + match[0].length,
        evidence: match[0],
        status: value ? 'explicit' : 'ambiguous'
      });
    }
  }
  return entities;
}

function collectReportedAllergies(transcript) {
  const entries = [
    { pattern: /(?<![\p{L}\p{N}])(?:known\s+)?allerg(?:ies|y)\s*(?:are|is|to|[:.,।])\s*([^,.;!?\n।॥]+)/giu, polarity: 'reported' },
    { pattern: /([^,.;!?\n।॥]+?)\s+(?:se\s+allergy|से\s+allergy|ge\s+allergy|ಗೆ\s+ಅಲರ್ಜಿ)/giu, polarity: 'reported' },
    { pattern: /(?<![\p{L}\p{N}])(?:allergic\s+to|allergy\s+to)\s+([^,.;!?\n।॥]+)/giu, polarity: 'reported' },
    { pattern: /(?<![\p{L}\p{N}])(?:not\s+allergic\s+to|no\s+allergy\s+to)\s+([^,.;!?\n।॥]+)/giu, polarity: 'denied' },
    { pattern: /([^,.;!?\n।॥]+?)\s+से\s+एलर्जी/gu, polarity: 'reported' },
    { pattern: /([^,.;!?\n।॥]+?)\s+ಅಲರ್ಜಿ/gu, polarity: 'reported' }
  ];
  const entities = [];
  for (const entry of entries) {
    for (const match of transcript.matchAll(new RegExp(entry.pattern.source, entry.pattern.flags))) {
      const value = match[1]?.trim().split(/\s+(?=(?:and\s+)?(?:prescribe|start|give|take|stop)\s+)/iu)[0];
      if (!value) continue;
      const valueStart = match.index + match[0].lastIndexOf(match[1]) + match[1].indexOf(value);
      if (entities.some(entity => entity.start === valueStart) ||
          (entry.polarity === 'reported' && /(?:\bno(?: known)?|\bnot)\s*$/i.test(transcript.slice(0, match.index))) ||
          /^(?:none|unknown|no known|not known|denied|prescribe|start|take|give)\b/i.test(value)) continue;
      entities.push({
        value,
        polarity: entry.polarity,
        start: valueStart,
        end: valueStart + value.length,
        evidence: match[0],
        status: entry.polarity === 'denied' ? 'explicitly_denied' : 'reported'
      });
    }
  }
  return entities;
}

export function extractClinicalEntities(transcript, consultationDate = null) {
  const frequencyEntities = collectRegexEntities(transcript, 'frequency', FREQUENCIES);
  const specificFrequencyEntities = frequencyEntities.filter((entity) =>
    entity.value !== 'Daily (times per day unspecified)'
  );
  const filteredFrequencies = frequencyEntities.filter((entity) =>
    entity.value !== 'Daily (times per day unspecified)' ||
    !specificFrequencyEntities.some((specific) =>
      specific.start <= entity.start && specific.end >= entity.end
    )
  );
  const entities = [
    ...scanQuantifiedEntities(transcript, STRENGTH_UNITS, 'strength'),
    ...scanQuantifiedEntities(transcript, DOSAGE_UNITS, 'dosage'),
    ...scanQuantifiedEntities(transcript, DURATION_UNITS, 'duration'),
    ...filteredFrequencies,
    ...collectRegexEntities(transcript, 'instructions', INSTRUCTION_PATTERNS),
    ...collectTextFieldEntities(transcript),
    ...collectFollowUpEntities(transcript, consultationDate)
  ].sort((left, right) => left.start - right.start || left.end - right.end);

  return {
    entities,
    reportedAllergies: collectReportedAllergies(transcript)
  };
}

// Exclusions take precedence over action verbs and prescription-like quantities.
const INTENT_RULES = [
  ['allergy', /\b(?:allergies|allergic|allergy|intolerant|reaction to)\b|एलर्जी|ಅಲರ್ಜಿ/iu],
  ['discontinued', /\b(?:discontinue[ds]?|stopped|stopping|stop (?:today|now|taking|using)|do not continue|withhold|hold|ceased|no longer (?:taking|on)|band kar|rok do)\b|बंद कर|दवा रोक|ನಿಲ್ಲಿಸು|ನಿಲ್ಲಿಸಿ/iu],
  ['negated', /^(?:no|not)\s|\b(?:avoid|never|do not|don't|not (?:taking|on|prescribed?|to be taken|recommended|indicated)|declined|without taking|no (?:more )?doses?|mat (?:lo|lena|dena)|nahi[n]? (?:le|lena|dena))\b|नहीं (?:दे|ली|दी|ले)|मत (?:दे|लो|लीजिए|ले)|न लें|न देना|ಬೇಡ|ತೆಗೆದುಕೊಳ್ಳಬೇಡಿ/iu],
  ['historical', /\b(?:history of|historical|former medication|previous prescription|past use|was (?:on|taking|given|prescribed)|had taken|were taking|last prescription|previously|prior medication|past medication|last (?:year|month|week)|used to|had been|took|yesterday|pehle|pahle|leta tha|leti thi|hinde)\b|पहले|लेते थे|लेती थी|लिया था|ಹಿಂದೆ|ತೆಗೆದುಕೊಂಡಿದ್ದ/iu],
  ['hypothetical', /\b(?:consider(?:ing)?|could (?:try|use|prescribe)|might|should we|possibly|hypothetical|maybe|discussed|thinking of|asking about|asked about|wants to know)\b|शायद|विचार कर|ಪರಿಗಣಿಸ/iu],
  ['patient_reported', /\b(?:currently (?:takes?|on)|is on|am on|has been on|takes|home (?:meds|medications?)|regular medication|medication list|medication history|current (?:medications?|meds)|already (?:taking|on)|has been taking|regularly uses|taking regularly|patient (?:uses|is taking|(?:reports?|says?) (?:taking|using|on))|i (?:take|use|am taking)|le rah[aei]|leta hu|leti hu)\b|ले रह[ाीे]|लेता हूं|लेती हूं|ತೆಗೆದುಕೊಳ್ಳುತ್ತಿ/iu],
  ['current_prescription', /\b(?:prescrib(?:e|ed|ing)|start|begin|administer|give|take|continue|prescription for|tagoli|tegedukolli|lijiye|leejiye|lena hai|tagolli|thagolli)\b|ತಗೊಳ್ಳಿ|ತೆಗೆದುಕೊಳ್ಳಿ|लीजिए|लीजिये|लें|लेना है|दे रहे हैं|शुरू करें|ತಗೋಳಿ|ನೀಡಿ/iu]
];

export function classifyMedicineIntent(context) {
  const text = context.trim().replace(/\s+/gu,' ');
  return INTENT_RULES.find(([,pattern]) => pattern.test(text))?.[0] ?? 'unspecified';
}

export function hasExplicitCorrection(text) {
  return CORRECTION_PATTERN.test(text);
}

export function hasExplicitMedicineReference(text) {
  return REFERENCE_PATTERN.test(text);
}

export function detectNegatedEntity(text, start, end) {
  const localStart = Math.max(0, start - 60);
  const localEnd = Math.min(text.length, end + 40);
  const context = text.slice(localStart, localEnd);
  return /(?:not\s+(?:taking|using|prescribing|give|take)|don't\s+(?:take|use|give)|do\s+not\s+(?:take|use|give)|no\s+(?:longer\s+)?(?:taking|use)|नहीं\s+लेना|मत\s+लीजिए|ತೆಗೆದುಕೊಳ್ಳಬೇಡಿ)/iu.test(context);
}
