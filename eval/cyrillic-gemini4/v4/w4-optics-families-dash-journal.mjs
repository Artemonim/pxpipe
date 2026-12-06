import { parseRows } from './w4-optics-natural-grade.mjs';
import { parseTranscriptions } from './w4-optics-natural-journal.mjs';
import { LIMIT, PROBES, WAVE, schedule, studyId } from './w4-optics-families-dash-design.mjs';
import { MANIFEST, NONCES, PLAN_ID, SIGNATURES } from './w4-optics-families-dash-manifest.mjs';

export const STUDY = Object.freeze({ wave: WAVE, limit: LIMIT, id: PLAN_ID });
const cells = schedule(NONCES);
const replacements = Object.entries(PROBES).filter(([, ch]) => ch !== '—');
const labels = new Set(['retained', 'missing', 'unclassified', ...replacements.map(([code]) => code)]);

export function checkStudy() {
  if (studyId(MANIFEST, NONCES, SIGNATURES) !== PLAN_ID || cells.length !== SIGNATURES.length) {
    throw new Error('Dash study drift.');
  }
}

// * Only an exact suffix identifies the target position. No alignment guess or normalization is allowed.
export function gradeDash(content, gold) {
  const rows = parseRows(content, gold);
  if (!rows) return null;
  const suffix = gold[1].slice(1);
  const dash = rows[1] === gold[1] ? 'retained' : rows[1] === suffix ? 'missing'
    : replacements.find(([, ch]) => rows[1] === ch + suffix)?.[0] ?? 'unclassified';
  return { first_exact: rows[0] === gold[0], dash };
}

export function validDash(slots) {
  return typeof slots?.first_exact === 'boolean' && labels.has(slots.dash) && Object.keys(slots).length === 2;
}

export function parseDashJournal(contents, charged) {
  checkStudy();
  return parseTranscriptions(contents, charged, STUDY, cells, SIGNATURES, validDash);
}
