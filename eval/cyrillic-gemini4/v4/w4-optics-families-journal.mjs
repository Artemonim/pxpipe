import { LIMIT, WAVE, schedule, studyId } from './w4-optics-families-design.mjs';
import { MANIFEST, PLAN_ID, SIGNATURES } from './w4-optics-families-manifest.mjs';
import { parseTranscriptions } from './w4-optics-natural-journal.mjs';

export const STUDY = Object.freeze({ wave: WAVE, limit: LIMIT, id: PLAN_ID });
const cells = schedule();

export function checkStudy() {
  if (studyId(MANIFEST, SIGNATURES) !== PLAN_ID || cells.length !== SIGNATURES.length) {
    throw new Error('Families study drift.');
  }
}

export function parseFamiliesJournal(contents, charged) {
  checkStudy();
  return parseTranscriptions(contents, charged, STUDY, cells, SIGNATURES);
}
