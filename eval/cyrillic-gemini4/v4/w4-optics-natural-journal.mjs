import { isDeepStrictEqual as same } from 'node:util';
import { hash } from './w1-traffic.mjs';
import { envelopeFailure, measureEnvelope, validCatalog, validEnvelope } from './w4-journal.mjs';
import { CONFIRM } from './w4-optics-confirm-plan.mjs';
import { experiment, sealed } from './w4-optics-journal.mjs';
import { digest, PAIRS } from './w4-optics-plan.mjs';
import { ANALYSIS, BASELINE, DENSE, EPISODES, FIXTURES, GEOMETRY, HISTORY, LIMIT, SEED, WAVE, schedule } from './w4-optics-natural-design.mjs';
import { gradeNatural, validSlots } from './w4-optics-natural-grade.mjs';
import { PLAN_ID, SIGNATURES } from './w4-optics-natural-manifest.mjs';

const cells = schedule();
export const STUDY = Object.freeze({ wave: WAVE, limit: LIMIT,
  id: digest({ version: 1, wave: WAVE, limit: LIMIT, baseline: BASELINE, historical_plan: CONFIRM.id, history: HISTORY,
    seed: SEED, fixtures: EPISODES, geometry: GEOMETRY, dense: DENSE, pairs: PAIRS, analysis: ANALYSIS, jobs: SIGNATURES }) });

export function checkStudy() {
  if (STUDY.id !== PLAN_ID || cells.length !== SIGNATURES.length) throw new Error('Natural optics study drift.');
}

function classify(r, audit, generations) {
  const failure = envelopeFailure(r, audit);
  if (failure?.reason === 'reservation_bound_exceeded') return failure;
  if (generations.has(r.generation_id)) return { status: 'ambiguous', reason: 'duplicate_generation' };
  return failure ?? { status: 'completed', reason: null };
}

export async function measureNatural(send, job, generations) {
  const accepts = (m, finish) => (m.tool_calls == null || (Array.isArray(m.tool_calls) && !m.tool_calls.length))
    && m.function_call == null && m.refusal == null && (typeof m.content === 'string' || (finish === 'length' && m.content == null));
  const r = await measureEnvelope(send, job, gradeNatural, accepts, job.audit.image_count > 0);
  r.generation_id = r.generation_id && hash(r.generation_id);
  r.error_code = null;
  return { ...r, ...classify(r, job.audit, generations) };
}

export function validNaturalResult(r, reserve, generations) {
  const fingerprint = (id) => id === null || (typeof id === 'string' && /^[a-f0-9]{64}$/u.test(id));
  if (!validEnvelope(r, reserve, WAVE, fingerprint, reserve.image_count > 0) || r.error_code !== null) return false;
  if (r.slots !== null && (!r.response_shape || r.finish !== 'stop' || !validSlots(r.slots, FIXTURES.get(reserve.key).rows))) {
    return false;
  }
  const decision = classify(r, reserve, generations);
  return r.status === decision.status && r.reason === decision.reason;
}

// * A single immutable prefix permits one outstanding reservation. Uncertain settlement permanently seals this series.
export function parseNaturalJournal(contents, charged) {
  checkStudy();
  const records = new Map(), generations = new Set();
  let lastAt = 0, accounted = 0, prior;
  if (!contents.endsWith('\n')) throw new Error('Incomplete natural optics journal.');
  for (const [i, line] of contents.slice(0, -1).split('\n').entries()) {
    const invalid = () => { throw new Error('Invalid natural optics journal at row ' + (i + 1) + '.'); };
    let row;
    try { row = JSON.parse(line); } catch { invalid(); }
    if (!row || !Number.isSafeInteger(row.at) || row.at < lastAt || JSON.stringify(row) !== line) invalid();
    lastAt = row.at;
    if (!i) {
      if (!same(row, experiment(row.at, STUDY))) invalid();
    } else if (row.event === 'reserve') {
      const { event, wave, catalog, at, ...audit } = row;
      if (wave !== WAVE || (prior && sealed(prior)) || !validCatalog(catalog, 'flex')
          || cells[records.size]?.id !== audit.id || digest(audit) !== SIGNATURES[records.size]
          || accounted + audit.reserve_nusd > LIMIT) invalid();
      prior = { reserve: row };
      records.set(audit.id, prior);
      accounted += audit.reserve_nusd;
    } else {
      if (!prior || prior.result || !validNaturalResult(row, prior.reserve, generations)) invalid();
      prior.result = row;
      if (row.generation_id) generations.add(row.generation_id);
      accounted += charged(prior) - prior.reserve.reserve_nusd;
    }
  }
  return { records, preflights: new Map(), nonce: STUDY.id.slice(0, 32), accounted, lastAt };
}
