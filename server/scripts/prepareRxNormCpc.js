import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const SOURCE_NAME = 'RxNorm Current Prescribable Content';
const DEFAULT_SOURCE_VERSION = '2026-12-07';
const DEFAULT_SOURCE_URL =
  'https://download.nlm.nih.gov/rxnorm/RxNorm_full_prescribe_12072026.zip';
const LANGUAGE_BY_LAT = { ENG: 'en' };
const INCLUDED_TERM_TYPES = new Set([
  'IN', 'MIN', 'PIN', 'BN', 'SCD', 'SBD', 'SCDG', 'SBDG', 'GPCK', 'BPCK'
]);
const INGREDIENT_TYPES = new Set(['IN', 'MIN', 'PIN']);
const BRAND_TYPES = new Set(['BN', 'SBD', 'SBDG', 'BPCK']);
const FORMULATION_TYPES = new Set(['SCD', 'SBD', 'SCDG', 'SBDG', 'GPCK', 'BPCK']);
const DOSE_FORM_TYPES = new Set(['DF', 'DFG']);
const CVF_FLAG = '4096';

function fields(line) {
  const values = line.split('|');
  values.pop();
  return values;
}

async function forEachRrfLine(filePath, callback) {
  const input = readline.createInterface({
    input: fs.createReadStream(filePath, { encoding: 'utf8' }),
    crlfDelay: Infinity
  });
  for await (const line of input) {
    if (line) await callback(fields(line));
  }
}

function includePrescribable(cvf) {
  return cvf.split(',').includes(CVF_FLAG);
}

function termKind(termType) {
  if (BRAND_TYPES.has(termType)) return 'brand';
  if (
    INGREDIENT_TYPES.has(termType) ||
    termType === 'SCD' ||
    termType === 'SCDG' ||
    termType === 'GPCK'
  ) {
    return 'generic';
  }
  return 'alias';
}

async function prepare(inputDirectory, outputFile, sourceVersion, sourceUrl) {
  const rrfDirectory = path.join(inputDirectory, 'rrf');
  const concepts = new Map();
  const atomsByConcept = new Map();
  const preferredNames = new Map();
  const componentIngredients = new Map();

  await forEachRrfLine(path.join(rrfDirectory, 'RXNCONSO.RRF'), (row) => {
    const [rxcui, lat, , , , , isPreferred, , , , , sab, tty, , string, , suppress, cvf] = row;
    if (
      sab !== 'RXNORM' ||
      (suppress && suppress !== 'N') ||
      !includePrescribable(cvf)
    ) {
      return;
    }

    const language = LANGUAGE_BY_LAT[lat] || lat.toLowerCase();
    if (isPreferred === 'Y' && !preferredNames.has(rxcui)) {
      preferredNames.set(rxcui, string);
    }
    if (DOSE_FORM_TYPES.has(tty) && !preferredNames.has(rxcui)) {
      preferredNames.set(rxcui, string);
    }

    const atoms = atomsByConcept.get(rxcui) || [];
    atoms.push({ value: string, termType: tty, language, preferred: isPreferred === 'Y' });
    atomsByConcept.set(rxcui, atoms);

    if (!INCLUDED_TERM_TYPES.has(tty)) return;
    const concept = concepts.get(rxcui) || {
      sourceRecordId: rxcui,
      preferredName: '',
      termType: '',
      language,
      componentIds: new Set(),
      doseFormIds: new Set()
    };
    if (!concept.preferredName || isPreferred === 'Y') {
      concept.preferredName = string;
      concept.termType = tty;
      concept.language = language;
    }
    concepts.set(rxcui, concept);
  });

  for (const [rxcui, concept] of concepts) {
    const atoms = atomsByConcept.get(rxcui) || [];
    concept.terms = new Map(
      atoms.map((atom) => [
        `${atom.value}\0${atom.termType}\0${atom.language}`,
        {
          value: atom.value,
          kind: termKind(atom.termType),
          language: atom.language,
          sourceTermType: atom.termType
        }
      ])
    );
  }

  await forEachRrfLine(path.join(rrfDirectory, 'RXNREL.RRF'), (row) => {
    const sourceId = row[0];
    const targetId = row[4];
    const relationship = row[7];
    const sab = row[10];
    const suppress = row[12];
    const cvf = row[15];
    if (
      sab !== 'RXNORM' ||
      (suppress && suppress !== 'N') ||
      !includePrescribable(cvf)
    ) {
      return;
    }
    if (relationship === 'ingredient_of') {
      const ingredients = componentIngredients.get(sourceId) || new Set();
      ingredients.add(targetId);
      componentIngredients.set(sourceId, ingredients);
    }

    const sourceConcept = concepts.get(sourceId);
    if (sourceConcept && FORMULATION_TYPES.has(sourceConcept.termType)) {
      if (relationship === 'constitutes') {
        sourceConcept.componentIds.add(targetId);
      } else if (relationship === 'dose_form_of') {
        sourceConcept.doseFormIds.add(targetId);
      }
    }
    const targetConcept = concepts.get(targetId);
    if (targetConcept && FORMULATION_TYPES.has(targetConcept.termType) && relationship === 'has_dose_form') {
      targetConcept.doseFormIds.add(sourceId);
    }
  });

  const strengthsByConcept = new Map();
  await forEachRrfLine(path.join(rrfDirectory, 'RXNSAT.RRF'), (row) => {
    const [rxcui, , , , , , , , attribute, sab, value, suppress, cvf] = row;
    if (
      attribute !== 'RXN_STRENGTH' ||
      sab !== 'RXNORM' ||
      (suppress && suppress !== 'N') ||
      !includePrescribable(cvf)
    ) {
      return;
    }
    const strengths = strengthsByConcept.get(rxcui) || new Set();
    strengths.add(value);
    strengthsByConcept.set(rxcui, strengths);
  });

  fs.mkdirSync(path.dirname(outputFile), { recursive: true });
  const output = fs.createWriteStream(outputFile, { encoding: 'utf8' });
  let count = 0;
  for (const concept of concepts.values()) {
    if (!concept.preferredName) continue;

    const terms = [...concept.terms.values()].filter((term) => term.value !== concept.preferredName);
    terms.push({
      value: concept.preferredName,
      kind: termKind(concept.termType),
      language: concept.language,
      sourceTermType: concept.termType
    });
    const ingredientIds = new Set();
    const componentIds = concept.componentIds.size
      ? [...concept.componentIds]
      : [concept.sourceRecordId];
    for (const componentId of componentIds) {
      for (const ingredientId of componentIngredients.get(componentId) || []) {
        ingredientIds.add(ingredientId);
      }
    }
    const identifiers = [
      { system: 'RxNorm', value: concept.sourceRecordId, relationship: 'concept' },
      ...[...ingredientIds].map((value) => ({
        system: 'RxNorm',
        value,
        relationship: 'active_ingredient'
      }))
    ];
    const formulations = [];
    if (FORMULATION_TYPES.has(concept.termType)) {
      const doseForms = [...concept.doseFormIds];
      if (doseForms.length === 0) doseForms.push('');
      for (const componentId of componentIds) {
        const componentStrengths = [...(strengthsByConcept.get(componentId) || [])];
        const productStrengths = [...(strengthsByConcept.get(concept.sourceRecordId) || [])];
        const formulationStrengths = componentStrengths.length
          ? componentStrengths
          : componentIds.length === 1
            ? productStrengths
            : [];
        if (formulationStrengths.length === 0) formulationStrengths.push('');
        for (const doseFormId of doseForms) {
          for (const strength of formulationStrengths) {
            formulations.push({
              sourceRecordId:
                `${concept.sourceRecordId}:${componentId}:${doseFormId || 'form-unspecified'}:${strength || 'strength-unspecified'}`,
              name: concept.preferredName,
              dosageForm: preferredNames.get(doseFormId) || null,
              strength: strength || null
            });
          }
        }
      }
    }

    const record = {
      sourceName: SOURCE_NAME,
      sourceRecordId: concept.sourceRecordId,
      sourceVersion,
      name: concept.preferredName,
      termType: concept.termType,
      language: concept.language,
      region: 'US',
      sourceUrl,
      terms,
      identifiers,
      formulations
    };
    if (!output.write(`${JSON.stringify(record)}\n`)) {
      await new Promise((resolve) => output.once('drain', resolve));
    }
    count++;
  }

  await new Promise((resolve, reject) => {
    output.end(resolve);
    output.on('error', reject);
  });
  return count;
}

const [, , inputDirectory, outputFile, sourceVersion = DEFAULT_SOURCE_VERSION, sourceUrl = DEFAULT_SOURCE_URL] =
  process.argv;
if (!inputDirectory || !outputFile) {
  console.error(
    'Usage: node server/scripts/prepareRxNormCpc.js <extracted-release-dir> <output.jsonl> [source-version] [source-url]'
  );
  process.exitCode = 1;
} else {
  prepare(path.resolve(inputDirectory), path.resolve(outputFile), sourceVersion, sourceUrl)
    .then((count) => console.log(`Prepared ${count} RxNorm terminology records.`))
    .catch((error) => {
      console.error('[RxNorm catalog preparation failed]', error);
      process.exitCode = 1;
    });
}
