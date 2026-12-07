import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { hash } from './w1-traffic.mjs';
import { envelopeFailure, measureEnvelope, requireHistory, validCatalog, validEnvelope } from './w4-journal.mjs';
import { buildPlan, gradePaper, NO_CONTEXT, reconstructStack, REPEAT, sourceHits, WAVE } from './w5-plan.mjs';

const floors = [
  ['raw-w3-2.jsonl', 60400, '96aa7b92ac07fe645cd1d6eebc0a2aeb81fdc67a2ffa2bdb2829333d7998e0a6'],
  ['raw-w4-text.jsonl', 524687, 'e8ba312f2079471cbbe235361f123dc79268aede4f7e871bf44bc639aae5371f'],
];
const integer = (n) => Number.isSafeInteger(n) && n >= 0;
const fingerprint = (id) => id === null || (typeof id === 'string' && /^[a-f0-9]{64}$/.test(id));

/** W3.2 has a later recovery than the W4 floor. Include it before pricing the next wave. */
export function historicalBaseline(directory) {
  requireHistory(directory);
  for (const [name, size, sha256] of floors) {
    const bytes = readFileSync(join(directory, name));
    if (bytes.length < size || hash(bytes.subarray(0, size)) !== sha256) throw new Error('Incomplete W5 history.');
  }
  const rows = readFileSync(join(directory, 'raw-w1-3.jsonl'), 'utf8').trimEnd().split('\n').map((s) => JSON.parse(s));
  const proofs = reconstructStack(rows);
  return Object.fromEntries(Object.entries(proofs).map(([arm, proof]) => {
    const results = rows.filter((r) => r.event === 'result' && r.id.startsWith('stack/') && r.id.endsWith('/' + arm));
    const mean = (f) => results.reduce((n, r) => n + f(r), 0) / results.length;
    return [arm, { ...proof, priced: results.length, mean_usd: mean((r) => r.observed_usd),
      mean_prompt: mean((r) => r.usage.prompt_tokens), mean_cached: mean((r) => r.usage.cached_tokens),
      mean_completion: mean((r) => r.usage.completion_tokens) }];
  }));
}

export function experiment(plan, at) {
  return { event: 'experiment', wave: plan.wave, version: 5, plan_sha256: plan.id, nonce: plan.id.slice(0, 32), at };
}
export function reservation(job, catalog, at) {
  return { event: 'reserve', wave: job.wave, ...job.audit, catalog, at };
}

function classify(r, audit, duplicate) {
  const failure = envelopeFailure(r, audit);
  if (failure?.reason === 'reservation_bound_exceeded') return failure;
  if (duplicate) return { status: 'policy_stop', reason: 'duplicate_generation' };
  if (['route_unconfirmed', 'billing_unconfirmed'].includes(failure?.reason)) {
    return { status: 'policy_stop', reason: failure.reason };
  }
  return failure ?? { status: 'completed', reason: null };
}

/** Discard reply text, generation identifiers and provider error data before persistence. */
export async function measure(send, job, generations) {
  const probe = job.audit.arm === NO_CONTEXT;
  let hits = null;
  const r = await measureEnvelope(send, job, gradePaper, (message, finish) => {
    const accepted = (message.tool_calls == null || (Array.isArray(message.tool_calls) && !message.tool_calls.length))
      && message.function_call == null && (finish !== 'stop' || (typeof message.content === 'string' && message.content.trim().length > 0));
    if (probe && accepted && typeof message.content === 'string') hits = sourceHits(message.content, job.gold);
    return accepted;
  });
  r.generation_id = r.generation_id && hash(r.generation_id);
  r.error_code = null;
  return { ...r, ...classify(r, job.audit, generations.has(r.generation_id)), ...(probe ? { source_hits: hits } : {}) };
}

export function validResult(r, reserve, gold, generations) {
  const { source_hits: hitsBySlot, ...envelope } = r;
  if (![WAVE, REPEAT.wave].includes(reserve.wave) || !validEnvelope(envelope, reserve, reserve.wave, fingerprint)
      || r.error_code !== null) return false;
  const { slots: s } = r;
  if (s !== null) {
    if (!s || !r.response_shape || r.finish !== 'stop' || Object.keys(s).length !== 7
        || !Array.isArray(s.matched) || s.matched.length !== gold.length || !s.matched.every((v) => typeof v === 'boolean')
        || ![s.returned, s.extra_replies, s.extra_price_replies, s.extra_refusals, s.outside_neutral].every(integer)
        || s.extra_price_replies > s.extra_replies || !s.returned || s.returned > 5) return false;
    const hits = s.matched.filter(Boolean).length;
    if (hits + s.extra_replies + s.extra_refusals + s.outside_neutral > s.returned
        || s.exact !== (hits === gold.length && hits === s.returned)) return false;
  }
  if (reserve.arm === NO_CONTEXT) {
    if (hitsBySlot === null) {
      if (r.response_shape && r.finish === 'stop') return false;
    } else if (!r.response_shape || !Array.isArray(hitsBySlot) || hitsBySlot.length !== gold.length
        || !hitsBySlot.every((v, i) => i === 1 && !reserve.answerable ? v === null
          : typeof v === 'boolean' && (v || !s?.matched[i]))) return false;
  } else if (Object.hasOwn(r, 'source_hits')) return false;
  const decision = classify(r, reserve, generations.has(r.generation_id));
  return r.status === decision.status && r.reason === decision.reason;
}

export function sealed(record) {
  return !record.result || !['completed', 'failed'].includes(record.result.status);
}

/** Only a settled, metered prefix may advance. A missing settlement retains its entire reservation. */
export function parseW5Journal(contents, charged, wave = WAVE) {
  const plan = buildPlan(wave);
  const records = new Map();
  const generations = new Set();
  let lastAt = 0, accounted = 0, prior;
  for (const [i, line] of contents.slice(0, -1).split('\n').entries()) {
    const invalid = () => { throw new Error('Invalid W5 ledger at row ' + (i + 1) + '.'); };
    let r;
    try { r = JSON.parse(line); } catch { invalid(); }
    if (!r || !integer(r.at) || r.at < lastAt) invalid();
    lastAt = r.at;
    if (i === 0) {
      if (!same(r, experiment(plan, r.at))) invalid();
    } else if (r.event === 'reserve') {
      const job = plan.jobs[records.size];
      if (!job || (prior && sealed(prior)) || !validCatalog(r.catalog, 'flex')
          || !same(r, reservation(job, r.catalog, r.at)) || accounted + r.reserve_nusd > plan.limit) invalid();
      prior = { reserve: r };
      records.set(r.id, prior);
      accounted += r.reserve_nusd;
    } else {
      if (!prior || prior.result || !validResult(r, prior.reserve, plan.jobs[records.size - 1].gold, generations)) invalid();
      if (r.generation_id) generations.add(r.generation_id);
      prior.result = r;
      accounted += charged(prior) - prior.reserve.reserve_nusd;
    }
  }
  return { records, preflights: new Map(), nonce: plan.id.slice(0, 32), accounted, lastAt, sha256: hash(contents) };
}
