/**
 * Conservative allergy-record conflict evaluation for prescribed or drafted items.
 *
 * Cross-references recorded patient allergies against entered medicine names and
 * the built-in reference medicines catalog. Never recommends alternative drugs
 * or treatment plans, and never implies catalog completeness guarantees safety.
 */

export const INCOMPLETE_CATALOG_SAFETY_NOTICE =
  'Allergy checks reference only recorded patient allergies, entered medicine names, and the limited built-in reference catalog. Absence of a warning does not guarantee medication safety; independent clinician verification is mandatory.';

const CONSERVATIVE_ALLERGY_FAMILIES = [
  {
    allergyTerms: ['penicillin', 'beta-lactam', 'amoxicillin', 'ampicillin'],
    drugTerms: [
      'penicillin',
      'amoxicillin',
      'amoxycillin',
      'augmentin',
      'ampicillin',
      'cloxacillin',
      'piperacillin',
      'beta-lactam'
    ]
  },
  {
    allergyTerms: ['sulfa', 'sulfonamide', 'cotrimoxazole', 'sulfamethoxazole'],
    drugTerms: [
      'sulfa',
      'sulfonamide',
      'sulfamethoxazole',
      'cotrimoxazole',
      'co-trimoxazole',
      'bactrim',
      'septran',
      'sulfasalazine'
    ]
  },
  {
    allergyTerms: ['nsaid', 'aspirin', 'ibuprofen'],
    drugTerms: [
      'nsaid',
      'ibuprofen',
      'brufen',
      'aspirin',
      'diclofenac',
      'naproxen',
      'aceclofenac',
      'ketorolac'
    ]
  },
  {
    allergyTerms: ['macrolide', 'azithromycin', 'erythromycin'],
    drugTerms: [
      'macrolide',
      'azithromycin',
      'azithral',
      'azee',
      'erythromycin',
      'clarithromycin'
    ]
  }
];

function parseJsonArray(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === 'string' && v.trim()) : [];
  } catch {
    return [];
  }
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
}

function matchesTerm(haystack, term) {
  const clean = term.trim().toLowerCase();
  if (clean.length < 3) return false;
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(clean)}(?![\\p{L}\\p{N}])`, 'iu');
  return pattern.test(haystack);
}

function findCatalogMedicine(item, catalogMeds) {
  if (item.medicine_id) {
    const byId = catalogMeds.find((m) => m.id === item.medicine_id);
    if (byId) return byId;
  }

  const entered = (item.medicine_name || '').trim();
  if (!entered) return null;

  for (const med of catalogMeds) {
    const brands = parseJsonArray(med.brand_names_json);
    const parenthetical = [...med.generic_name.matchAll(/\(([^)]+)\)/g)].map((m) => m[1]);
    const baseGeneric = med.generic_name.replace(/\s*\([^)]*\)/g, '').trim();
    const aliases = [med.generic_name, baseGeneric, ...parenthetical, ...brands].filter(Boolean);
    if (aliases.some((alias) => matchesTerm(entered, alias))) {
      return med;
    }
  }
  return null;
}

/**
 * Evaluates potential allergy conflicts for a list of prescription medicine items.
 *
 * @param {object} db  Database handle
 * @param {string|null|undefined} patientId  Target patient profile ID
 * @param {Array<object>} items  Medicine entries (extracted, drafted, or manually edited)
 * @returns {{ patientAllergies: string[], allergyWarnings: Array<object>, safetyNotice: string }}
 */
export function evaluateAllergyConflicts(db, patientId, items = []) {
  if (!patientId || !Array.isArray(items) || items.length === 0) {
    return {
      patientAllergies: [],
      allergyWarnings: [],
      safetyNotice: INCOMPLETE_CATALOG_SAFETY_NOTICE
    };
  }

  const patient = db.prepare('SELECT allergies_json FROM patient_profiles WHERE id = ?').get(patientId);
  const patientAllergies = parseJsonArray(patient?.allergies_json);
  if (patientAllergies.length === 0) {
    return {
      patientAllergies: [],
      allergyWarnings: [],
      safetyNotice: INCOMPLETE_CATALOG_SAFETY_NOTICE
    };
  }

  const catalogMeds = db.prepare(
    'SELECT id, generic_name, brand_names_json, active_ingredients FROM medicines'
  ).all();

  const seen = new Set();
  const allergyWarnings = [];

  for (const item of items) {
    const enteredName = (item?.medicine_name || '').trim();
    if (!enteredName) continue;

    const catalogMed = findCatalogMedicine(item, catalogMeds);
    const searchableParts = [enteredName];
    if (catalogMed) {
      searchableParts.push(
        catalogMed.generic_name,
        catalogMed.active_ingredients,
        ...parseJsonArray(catalogMed.brand_names_json)
      );
    }
    const searchableText = searchableParts.join(' | ');
    const displayName = catalogMed?.generic_name || enteredName;

    for (const allergy of patientAllergies) {
      const allergyLower = allergy.trim().toLowerCase();
      if (!allergyLower) continue;

      let matched = searchableText.toLowerCase().includes(allergyLower);
      if (!matched) {
        for (const family of CONSERVATIVE_ALLERGY_FAMILIES) {
          const allergyMatchesFamily = family.allergyTerms.some(
            (t) => allergyLower.includes(t) || matchesTerm(allergyLower, t)
          );
          if (allergyMatchesFamily && family.drugTerms.some((d) => matchesTerm(searchableText, d))) {
            matched = true;
            break;
          }
        }
      }

      if (matched) {
        const key = `${displayName.toLowerCase()}::${allergyLower}`;
        if (!seen.has(key)) {
          seen.add(key);
          allergyWarnings.push({
            medicine_name: displayName,
            allergy_term: allergy,
            warning: `Allergy Record Match: Patient is recorded as allergic to ${allergy}. Review ${displayName} carefully before prescribing.`
          });
        }
      }
    }
  }

  return {
    patientAllergies,
    allergyWarnings,
    safetyNotice: INCOMPLETE_CATALOG_SAFETY_NOTICE
  };
}
