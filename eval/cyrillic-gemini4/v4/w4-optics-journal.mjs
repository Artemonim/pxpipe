import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { hash } from './w1-traffic.mjs';
import { envelopeFailure, measureEnvelope, validCatalog, validEnvelope } from './w4-journal.mjs';
import { historicalBaseline } from './w5-journal.mjs';
import { frozenAudit, grade, PILOT, schedule } from './w4-optics-plan.mjs';
import { CONFIRM, PILOT_ACCOUNTED, PILOT_SHA256 } from './w4-optics-confirm-plan.mjs';

const integer = (n) => Number.isSafeInteger(n) && n >= 0;
const fingerprint = (id) => id === null || (typeof id === 'string' && /^[a-f0-9]{64}$/.test(id));

export function requireOpticsHistory(folder, study = PILOT, charged) {
  historicalBaseline(folder);
  const prior = readFileSync(join(folder, 'raw-w5-0.jsonl'));
  if (hash(prior.subarray(0, 123467)) !== 'ae554fd4487cd058a2a1d77b5d2885116176034a4369b5ce63112e5870404310') {
    throw new Error('Incomplete or changed W5.0 history.');
  }
  if (study === CONFIRM) {
    const bytes = readFileSync(join(folder, 'raw-w4-optics.jsonl'));
    if (hash(bytes) !== PILOT_SHA256) throw new Error('Incomplete or changed optics pilot.');
    const pilot = parseOpticsJournal(bytes.toString('utf8'), charged);
    if (pilot.accounted !== PILOT_ACCOUNTED || pilot.records.size !== PILOT.signatures.length
        || [...pilot.records.values()].some((r) => r.result?.status !== 'completed')) {
      throw new Error('Unsettled optics pilot.');
    }
  }
}

export const experiment = (at, study = PILOT) => ({
  event: 'experiment', wave: study.wave, version: 1, plan_sha256: study.id, nonce: study.id.slice(0, 32), at,
});
export const reservation = (audit, catalog, at, study = PILOT) => ({ event: 'reserve', wave: study.wave, ...audit, catalog, at });
export const sealed = (record) => !record.result || !['completed', 'failed'].includes(record.result.status);

function classify(r, audit, generations) {
  const failure = envelopeFailure(r, audit);
  if (failure?.reason === 'reservation_bound_exceeded') return failure;
  if (generations.has(r.generation_id)) return { status: 'ambiguous', reason: 'duplicate_generation' };
  return failure ?? { status: 'completed', reason: null };
}

/** Raw model content, provider errors and generation IDs never enter the on-disk journal. */
export async function measure(send, job, generations) {
  const accepts = (message) => (message.tool_calls == null || (Array.isArray(message.tool_calls) && !message.tool_calls.length))
    && message.function_call == null && message.refusal == null && typeof message.content === 'string';
  const r = await measureEnvelope(send, job, grade, accepts, job.audit.image_count > 0);
  r.generation_id = r.generation_id && hash(r.generation_id);
  r.error_code = null;
  return { ...r, ...classify(r, job.audit, generations) };
}

export function validResult(r, reserve, generations, study = PILOT) {
  if (!validEnvelope(r, reserve, study.wave, fingerprint, reserve.image_count > 0) || r.error_code !== null) return false;
  const gold = study.fixtures[reserve.cluster];
  if (r.slots !== null && (!r.response_shape || r.finish !== 'stop'
      || !Array.isArray(r.slots) || r.slots.length !== gold.length
      || !r.slots.every((s, i) => typeof s === 'string' && /^[CSOME]+$/u.test(s)
        && s.replaceAll('E', '').length === gold[i].length && s.replaceAll('M', '').length <= 2048))) return false;
  const decision = classify(r, reserve, generations);
  return r.status === decision.status && r.reason === decision.reason;
}

/** Each tier advances its own prefix once. Only an overrun blocks the entire phase. */
export function parseOpticsJournal(contents, charged, study = PILOT) {
  const records = new Map(), generations = new Set();
  const cursors = new Map(study.tiers.map((tier) => [tier, { cells: schedule(tier, study), index: 0 }]));
  const stopped = new Set();
  let lastAt = 0, accounted = 0, prior, exceeded = false;
  for (const [i, line] of contents.slice(0, -1).split('\n').entries()) {
    const invalid = () => { throw new Error('Invalid optics journal at row ' + (i + 1) + '.'); };
    let row;
    try { row = JSON.parse(line); } catch { invalid(); }
    if (!row || !integer(row.at) || row.at < lastAt || exceeded) invalid();
    lastAt = row.at;
    if (!i) {
      if (!same(row, experiment(row.at, study))) invalid();
    } else if (row.event === 'reserve') {
      const { event, wave, catalog, at, ...audit } = row;
      const { tier } = audit;
      const cursor = cursors.get(tier);
      if (wave !== study.wave || !cursor || stopped.has(tier) || !validCatalog(catalog, tier)
          || cursor.cells[cursor.index]?.id !== audit.id || !frozenAudit(audit, tier, cursor.index, study)
          || accounted + audit.reserve_nusd > study.limit) invalid();
      cursor.index++;
      stopped.add(tier);
      prior = { reserve: row };
      records.set(audit.id, prior);
      accounted += audit.reserve_nusd;
    } else {
      if (!prior || prior.result || !validResult(row, prior.reserve, generations, study)) invalid();
      prior.result = row;
      if (row.generation_id) generations.add(row.generation_id);
      if (!sealed(prior)) stopped.delete(prior.reserve.tier);
      exceeded = row.reason === 'reservation_bound_exceeded';
      accounted += charged(prior) - prior.reserve.reserve_nusd;
    }
  }
  return { records, preflights: new Map(), nonce: study.id.slice(0, 32), accounted, lastAt };
}
