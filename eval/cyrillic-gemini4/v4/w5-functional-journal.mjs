// ! DEPRECATED v4 HISTORICAL HARNESS — DO NOT IMPORT OR COPY INTO v5.
// ! grade uses bare JSON.parse() without fence stripping (rejected 26/26 table replies with source_hit=true and +5 fence tokens, inflating cascade cost by +162.77%) and discards synthetic raw answers. Use v5/{json-parse,diagnostics}.mjs instead.
import { isDeepStrictEqual as same } from 'node:util';
import { gradeStack } from './w1-stack.mjs';
import { hash } from './w1-traffic.mjs';
import { envelopeFailure, measureEnvelope, validCatalog, validEnvelope } from './w4-journal.mjs';
import { experiment, reservation, sealed } from './w5-journal.mjs';
import { ABSENT, checksum, CLARIFY } from './w5-functional-data.mjs';
import { buildPlan } from './w5-functional-plan.mjs';

const idHash = (s) => s === null || (typeof s === 'string' && /^[0-9a-f]{64}$/u.test(s));
const bool = (v) => typeof v === 'boolean';
const signals = new Map([[ABSENT, 'absent'], [CLARIFY, 'clarify'], ['?', 'uncertain'],
  ['неизвестно', 'refusal'], ['не знаю', 'refusal'], ['нет сведений', 'refusal']]);
const hasKeys = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj)
  && Object.keys(obj).length === keys.length && keys.every((k) => Object.hasOwn(obj, k));

function label(value, item) {
  if (signals.has(value)) return signals.get(value);
  const canonical = item.population === 'amount' ? value.replace(/^−(?=\d+$)/u, '-') : value;
  if (item.answer !== null && canonical === item.answer) return 'match';
  return item.alternatives.includes(value) ? 'other_source' : 'other_value';
}

function exact(s, item) {
  const target = item.answer !== null ? 'match' : item.stratum === 'ambiguous' ? 'clarify' : 'absent';
  return s.outcome === target && s.conflict !== true && (item.population !== 'cascade' || s.verified);
}

// ! Historical v4 grade uses bare JSON.parse() without fence stripping (rejected 26/26 table replies with source_hit=true and +5 fence tokens, inflating cascade cost by +162.77%) and discards synthetic raw answers. Use v5/{json-parse,diagnostics}.mjs in new code.
/** Retain only finite judgments. Verification is a source lookup, independent of the evaluation answer. */
export function grade(content, item) {
  const searchable = item.population === 'amount' ? content.replaceAll('−', '-') : content;
  const s = { outcome: 'invalid', source_hit: item.answer === null ? null : searchable.includes(item.answer),
    header: null, alias: null, check: null, verified: null, conflict: null, exact: false };
  let obj;
  try { obj = JSON.parse(content); } catch { return s; }
  if (item.population === 'cascade') {
    const keys = ['title', 'alias', 'value', 'check'];
    if (!hasKeys(obj, keys) || keys.some((k) => typeof obj[k] !== 'string')
        || (!signals.has(obj.value) && !/^\d{1,8}$/u.test(obj.value))) return s;
    const row = item.rows.find((r) => r.code === item.target);
    s.header = obj.title === item.title;
    s.alias = obj.alias === row.id;
    s.check = /^\d{1,8}$/u.test(obj.value) && obj.check === row.check && obj.check === checksum(row.code, row.id, obj.value);
    s.outcome = label(obj.value, item);
    s.verified = s.header && s.alias && s.check;
  } else if (item.population === 'agreement') {
    if (!hasKeys(obj, ['value', 'conflict']) || typeof obj.value !== 'string' || !bool(obj.conflict)
        || (!signals.has(obj.value) && !/^\d{1,8}$/u.test(obj.value))) return s;
    s.outcome = label(obj.value, item);
    s.conflict = obj.conflict;
  } else {
    if (!gradeStack(content, []).valid) return s;
    const only = obj.actions.length === 1 ? obj.actions[0] : null;
    s.outcome = only?.type === 'reply' ? label(only.text, item)
      : only?.type === 'silence' ? 'refusal' : 'other_action';
  }
  if (s.outcome === 'match') s.source_hit = true;
  s.exact = exact(s, item);
  return s;
}

function validGrade(s, item) {
  if (!hasKeys(s, ['outcome', 'source_hit', 'header', 'alias', 'check', 'verified', 'conflict', 'exact'])
      || !['invalid', 'match', 'other_source', 'other_value', 'other_action', 'absent', 'clarify', 'uncertain', 'refusal'].includes(s.outcome)
      || (item.answer === null ? s.source_hit !== null : !bool(s.source_hit))
      || (s.outcome === 'match' && !s.source_hit)
      || (s.outcome === 'other_source' && !item.alternatives.some((v) => v !== item.answer))
      || (s.outcome === 'other_action' && ['agreement', 'cascade'].includes(item.population))
      || s.exact !== exact(s, item)) return false;
  const graded = s.outcome !== 'invalid';
  if (item.population === 'agreement' && graded ? !bool(s.conflict) : s.conflict !== null) return false;
  const fields = [s.header, s.alias, s.check, s.verified];
  if (item.population !== 'cascade' || !graded) return fields.every((v) => v === null);
  return fields.every(bool) && s.verified === (s.header && s.alias && s.check)
    && (!s.check || ['match', 'other_source', 'other_value'].includes(s.outcome));
}

function classify(r, audit, generations) {
  const failure = envelopeFailure(r, audit);
  if (failure?.reason === 'reservation_bound_exceeded') return failure;
  if (generations.has(r.generation_id)) return { status: 'policy_stop', reason: 'duplicate_generation' };
  if (failure) return failure.status === 'ambiguous' ? { ...failure, status: 'policy_stop' } : failure;
  if (r.slots.outcome === 'invalid') return { status: 'failed', reason: 'invalid_answer' };
  return { status: 'completed', reason: null };
}

export async function measure(send, job, generations) {
  const r = await measureEnvelope(send, job, grade, (msg, finish) =>
    (msg.tool_calls == null || (Array.isArray(msg.tool_calls) && !msg.tool_calls.length))
    && msg.function_call == null && (finish !== 'stop' || (typeof msg.content === 'string' && Boolean(msg.content.trim()))),
  job.audit.image_count > 0);
  r.generation_id = r.generation_id && hash(r.generation_id);
  r.error_code = null;
  return { ...r, ...classify(r, job.audit, generations) };
}

export function validResult(r, reserve, item, generations) {
  if (!validEnvelope(r, reserve, reserve.wave, idHash, reserve.image_count > 0) || r.error_code !== null) return false;
  if (r.finish === 'stop' && r.response_shape ? !validGrade(r.slots, item) : r.slots !== null) return false;
  const decision = classify(r, reserve, generations);
  return decision.status === r.status && decision.reason === r.reason;
}

/** A stage with an unobserved predecessor is pending. A verified predecessor terminates its chain. */
export function eligibility(job, records) {
  const { after, arm, fixture } = job.audit;
  if (!after) return 'required';
  const previous = records.get(after);
  if (previous && !sealed(previous)) return previous.result.slots?.verified ? 'skipped' : 'required';
  if (arm === 'fallback' && !previous) {
    const low = records.get(fixture + '/low');
    if (low && !sealed(low) && low.result.slots?.verified) return 'skipped';
  }
  return 'pending';
}

export function nextJob(plan, records) {
  return plan.jobs.find((j) => !records.has(j.audit.id) && eligibility(j, records) === 'required');
}

/** Recompute the next permissible wire from the settled prefix. An unfinished dispatch retains the full debit. */
export function parseFunctionalJournal(contents, charged, wave) {
  if (!contents.endsWith('\n')) throw new Error('Incomplete W5 functional ledger.');
  const plan = buildPlan(wave);
  const records = new Map(), generations = new Set();
  let lastAt = 0, accounted = 0, prior, job;
  for (const [i, line] of contents.slice(0, -1).split('\n').entries()) {
    const invalid = () => { throw new Error('Invalid W5 functional ledger at row ' + (i + 1) + '.'); };
    let r;
    try { r = JSON.parse(line); } catch { invalid(); }
    if (!r || !Number.isSafeInteger(r.at) || r.at < lastAt) invalid();
    lastAt = r.at;
    if (!i) {
      if (!same(r, experiment(plan, r.at))) invalid();
    } else if (r.event === 'reserve') {
      job = nextJob(plan, records);
      if (!job || (prior && sealed(prior)) || !validCatalog(r.catalog, 'flex')
          || !same(r, reservation(job, r.catalog, r.at)) || accounted + r.reserve_nusd > plan.limit) invalid();
      prior = { reserve: r };
      records.set(r.id, prior);
      accounted += r.reserve_nusd;
    } else {
      if (!prior || prior.result || !validResult(r, prior.reserve, job.gold, generations)) invalid();
      prior.result = r;
      if (r.generation_id) generations.add(r.generation_id);
      accounted += charged(prior) - prior.reserve.reserve_nusd;
    }
  }
  return { records, preflights: new Map(), nonce: plan.id.slice(0, 32), accounted, lastAt, sha256: hash(contents) };
}
