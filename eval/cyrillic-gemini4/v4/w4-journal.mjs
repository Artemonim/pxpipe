import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { hash, hasUnpricedComponents, routeAssessment } from './w1-traffic.mjs';
import { H, STUDIO } from './w2-plan.mjs';
import { requireW3History } from './w3-journal.mjs';
import { buildPlan, grade, PRICES, REPEAT, WAVE } from './w4-plan.mjs';

const floors = [
  [150540, '95b1c2759fb54e954e2f81e125dc161d772607e9cb658b9ceb075e18f23c3473'],
  [58229, 'd023cd8770862adab13822c3ff8475e829888ede7352a4d555bde2aa65b389c7'],
  [262887, 'b2995d740d14135e58cef0cb45fc146a496a96aff46b9d3f25031882be8f5740'],
];
export function requireHistory(folder) {
  requireW3History(folder);
  for (const [i, [size, digest]] of floors.entries()) {
    const bytes = readFileSync(join(folder, 'raw-w3-' + (i + 1) + '.jsonl'));
    if (bytes.length < size || hash(bytes.subarray(0, size)) !== digest) throw new Error('Incomplete or changed W3 ledger.');
  }
}

const integer = (n) => Number.isSafeInteger(n) && n >= 0;
const count = (n) => integer(n) ? n : null;
const amount = (n) => Number.isFinite(n) && n >= 0 ? n : null;
const allowed = (value, list) => value == null ? null : list.includes(value) ? value : 'other';
const gen = (id) => typeof id === 'string' && /^gen-[0-9]{6,16}-[A-Za-z0-9]{3,80}$/.test(id) ? id : null;
const tiers = ['default', 'flex', 'standard', 'priority', 'auto'];
const models = [H, 'google/gemini-4-hydrogen-20261112'];
const providers = ['Google AI Studio', STUDIO, 'Google AI Studio Flex', PRICES.flex.tag];
const finishes = ['stop', 'length', 'tool_calls', 'content_filter', 'error'];
const decimal = (v) => typeof v === 'string' && /^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(v) ? Number(v) * 1e9 : NaN;

/** Check one exact route, including separately priced tokens, before accepting any traffic. */
export function checkCatalog(doc, tier) {
  const rate = PRICES[tier];
  const list = doc?.data?.endpoints;
  if (!rate || doc?.data?.id !== H || !Array.isArray(list)) throw new Error('Invalid W4 catalog.');
  const matches = list.filter((e) => e?.tag === rate.tag);
  const e = matches[0];
  const applies = tier === 'flex' ? ['flex'] : [null, 'standard', 'default'];
  const variants = tier === 'default' && list.some((x) => typeof x?.tag === 'string' && x.tag.startsWith(STUDIO + '/')
    && !['priority', 'flex'].includes(x.service_tier));
  if (variants || matches.length !== 1 || e.status !== 0 || e.model_id !== H || e.provider_name !== 'Google AI Studio'
      || !applies.includes(e.service_tier) || !Array.isArray(e.supported_parameters)
      || !['max_tokens', 'reasoning', 'response_format', 'structured_outputs'].every((k) => e.supported_parameters.includes(k))) {
    throw new Error('Unapproved W4 endpoint.');
  }
  const p = e.pricing;
  const exact = { prompt: rate.input, completion: rate.output, input_cache_read: rate.read,
    internal_reasoning: rate.output, image: rate.input, audio: rate.input, input_audio_cache: rate.read };
  if (!p || !Object.entries(exact).every(([k, v]) => Math.abs(decimal(p[k]) - v) < 1e-7)
      || !(decimal(p.input_cache_write) <= rate.writeUpper)
      || !Object.entries(p).every(([k, v]) => Object.hasOwn(exact, k) || k === 'input_cache_write'
        || (k === 'web_search' && Number.isFinite(decimal(v))) || v === 0 || decimal(v) === 0)) {
    throw new Error('Unapproved W4 price.');
  }
  return { model: H, provider: e.provider_name, tag: e.tag, tier: e.service_tier, request_fee: 0,
    input_nusd: rate.input, output_nusd: rate.output, read_nusd: rate.read, write_nusd: decimal(p.input_cache_write) };
}

export function validCatalog(e, tier) {
  const rate = PRICES[tier];
  return e && [tier, ...(tier === 'default' ? [null, 'standard'] : [])].includes(e.tier)
    && amount(e.write_nusd) !== null && e.write_nusd <= rate.writeUpper
    && same(e, { model: H, provider: 'Google AI Studio', tag: rate.tag, tier: e.tier, request_fee: 0,
      input_nusd: rate.input, output_nusd: rate.output, read_nusd: rate.read, write_nusd: e.write_nusd });
}

function usageOf(u, withImages) {
  const p = u?.prompt_tokens_details;
  const c = u?.completion_tokens_details;
  const conflicts = (a, b) => a != null && b != null && a !== b;
  const invalidWrite = [u, p].some((x) => x != null && Object.hasOwn(x, 'cache_write_tokens') && !integer(x.cache_write_tokens));
  return {
    ...(withImages ? { image_tokens: count(p?.image_tokens) } : {}),
    prompt_tokens: count(u?.prompt_tokens), completion_tokens: count(u?.completion_tokens),
    cached_tokens: count(u?.cached_tokens ?? p?.cached_tokens), write_tokens: count(u?.cache_write_tokens ?? p?.cache_write_tokens),
    reasoning_tokens: count(u?.reasoning_tokens ?? c?.reasoning_tokens), total_tokens: count(u?.total_tokens),
    billed_prompt_usd: amount(u?.cost_details?.upstream_inference_prompt_cost),
    billed_completion_usd: amount(u?.cost_details?.upstream_inference_completions_cost),
    inconsistent: hasUnpricedComponents(u) || invalidWrite || conflicts(u?.cached_tokens, p?.cached_tokens)
      || conflicts(u?.cache_write_tokens, p?.cache_write_tokens) || conflicts(u?.reasoning_tokens, c?.reasoning_tokens)
      || (u?.total_tokens != null && count(u.total_tokens) === null)
      || (withImages ? p?.image_tokens != null && (!integer(p.image_tokens) || !integer(u?.prompt_tokens) || p.image_tokens > u.prompt_tokens)
        : (p?.image_tokens ?? 0) !== 0),
  };
}

// * Completion already includes reasoning. Nonzero writes have no validated billing interpretation.
export function breakdown(usage, tier) {
  const r = PRICES[tier];
  const { prompt_tokens: p, completion_tokens: c, cached_tokens: h, reasoning_tokens: t } = usage;
  return { uncached_usd: (p - h) * r.input / 1e9, cache_read_usd: h * r.read / 1e9, cache_write_usd: 0,
    visible_output_usd: (c - t) * r.output / 1e9, reasoning_usd: t * r.output / 1e9 };
}
function matchesPrice(u, tier, observed) {
  const { prompt_tokens: p, completion_tokens: c, cached_tokens: h, reasoning_tokens: t } = u;
  if (![p, c, h, t].every(integer) || !p || h > p || t > c || u.inconsistent
      || (u.write_tokens === null ? u.total_tokens === null : u.write_tokens !== 0)
      || (u.total_tokens !== null && u.total_tokens !== p + c) || observed === null) return false;
  const b = breakdown(u, tier);
  const input = b.uncached_usd + b.cache_read_usd;
  const output = b.visible_output_usd + b.reasoning_usd;
  const close = (x, y) => Math.abs(x - y) <= 0.5e-9;
  return close(observed, input + output) && (u.billed_prompt_usd === null || close(u.billed_prompt_usd, input))
    && (u.billed_completion_usd === null || close(u.billed_completion_usd, output));
}

export function envelopeFailure(r, audit) {
  const { usage: u, observed_usd: cost, route } = r;
  let reason = null;
  if (Math.ceil(cost * 1e9) > audit.reserve_nusd || u.prompt_tokens > audit.prompt_bound
      || u.completion_tokens > audit.completion_bound || u.reasoning_tokens > audit.completion_bound) reason = 'reservation_bound_exceeded';
  else if (r.http_status === null) reason = 'transport';
  else if (r.http_status !== 200 || r.api_error) reason = 'http_or_api_error';
  else if (!r.generation_id || !r.response_shape || !['stop', 'length'].includes(r.finish)) reason = 'invalid_response';
  else if (route.verification !== 'verified' || route.evidence !== 'service_tier') reason = 'route_unconfirmed';
  else if (!matchesPrice(u, audit.tier, cost)) reason = 'billing_unconfirmed';
  if (reason) return { status: reason === 'reservation_bound_exceeded' ? 'policy_stop' : 'ambiguous', reason };
  if (r.finish === 'length') return { status: 'failed', reason: 'truncated' };
  if (!r.slots) return { status: 'failed', reason: 'invalid_answer' };
  return null;
}

function classify(r, audit) {
  const failure = envelopeFailure(r, audit);
  if (failure) return failure;
  if (audit.stage !== 'confirm' && !r.slots.every((slot) => slot === 'matched')) {
    return { status: 'failed', reason: 'incorrect_cache_control' };
  }
  return { status: 'completed', reason: null };
}

// * Pin the one catalog alias for verification but keep the actual returned identity in the journal.
function verifyRoute(route, audit, usage, cost) {
  return routeAssessment(models.includes(route.model) ? { ...route, model: H } : route, audit, usage, cost);
}

/** Read the body once. Only allowlisted categories, numbers and slot judgments cross the storage boundary. */
export async function measureEnvelope(send, job, score, accepts = () => true, withImages = false) {
  const start = performance.now();
  let response, p;
  try {
    response = await send(job.wire, job.audit.id);
    p = await response.json();
  } catch { /* * Missing or invalid bodies keep the full reservation. */ }
  const api_ms = performance.now() - start;
  const choice = p?.choices?.[0];
  const message = choice?.message;
  const usage = usageOf(p?.usage, withImages);
  const observed_usd = amount(p?.usage?.cost);
  const route = { model: allowed(p?.model, models), provider: allowed(p?.provider, providers), tier: allowed(p?.service_tier, tiers) };
  Object.assign(route, verifyRoute(route, job.audit, usage, observed_usd));
  const finish = allowed(choice?.finish_reason, finishes);
  const response_shape = Boolean(Array.isArray(p?.choices) && p.choices.length === 1 && message?.role === 'assistant'
    && !message.tool_calls?.length && !message.function_call && !choice.error && accepts(message, finish));
  return {
    api_ms, http_status: count(response?.status), generation_id: gen(p?.id), route, usage, observed_usd,
    api_error: p?.error != null, error_code: count(p?.error?.code), finish, response_shape,
    slots: finish === 'stop' && response_shape && typeof message.content === 'string' ? score(message.content, job.gold) : null,
  };
}

export async function measure(send, job) {
  const observation = await measureEnvelope(send, job, grade);
  return { ...observation, ...classify(observation, job.audit) };
}

export function validEnvelope(r, reserve, wave, validId, withImages = false) {
  const { usage: u, route, observed_usd: cost, http_status: http } = r;
  if (r.event !== 'result' || !integer(r.at) || !u || !route || r.wave !== wave || r.id !== reserve.id || r.wire_sha256 !== reserve.wire_sha256
      || !integer(r.sent_at) || r.sent_at < reserve.at || r.sent_at > r.at || amount(r.api_ms) === null
      || !(http === null || (integer(http) && http >= 100 && http <= 599))
      || amount(cost) !== cost || !validId(r.generation_id)
      || typeof r.api_error !== 'boolean' || count(r.error_code) !== r.error_code || (!r.api_error && r.error_code !== null)
      || typeof r.response_shape !== 'boolean' || allowed(r.finish, finishes) !== r.finish
      || allowed(route.model, models) !== route.model || allowed(route.provider, providers) !== route.provider
      || allowed(route.tier, tiers) !== route.tier || typeof u.inconsistent !== 'boolean'
      || !['prompt_tokens', 'completion_tokens', 'cached_tokens', 'write_tokens', 'reasoning_tokens', 'total_tokens']
        .every((k) => count(u[k]) === u[k])
      || !['billed_prompt_usd', 'billed_completion_usd'].every((k) => amount(u[k]) === u[k])) return false;
  const evidence = verifyRoute(route, reserve, u, cost);
  return Object.keys(r).length === 19 && Object.keys(route).length === 5 && Object.keys(u).length === (withImages ? 10 : 9)
    && (!withImages || (count(u.image_tokens) === u.image_tokens && (u.inconsistent || u.image_tokens <= u.prompt_tokens)))
    && route.verification === evidence.verification && route.evidence === evidence.evidence;
}

export function validResult(r, reserve, gold) {
  if (![WAVE, REPEAT.wave].includes(reserve.wave) || !validEnvelope(r, reserve, reserve.wave, (id) => gen(id) === id)) return false;
  const { slots } = r;
  if (slots !== null && (!Array.isArray(slots) || !r.response_shape || r.finish !== 'stop' || slots.length !== gold.length
      || !slots.every((s, i) => ['matched', 'refused', 'other'].includes(s) && !(gold[i] === null && s === 'matched')))) return false;
  const decision = classify(r, reserve);
  return r.status === decision.status && r.reason === decision.reason;
}

export function blocked(record) {
  return !record.result || !['completed', 'failed'].includes(record.result.status)
    || (record.reserve.stage !== 'confirm' && record.result.status !== 'completed');
}

export function experiment(plan, at) {
  return { event: 'experiment', wave: plan.wave, version: 4, plan_sha256: plan.id, nonce: plan.id.slice(0, 32), at };
}
export function reservation(job, catalog, at, wave = WAVE) {
  return { event: 'reserve', wave, ...job.audit, timing: job.timing, catalog, at };
}

/** A stage consumes a prefix of its own immutable schedule. A failed technical attempt permanently seals it. */
export function parseW4Journal(contents, charged, wave = WAVE) {
  const plan = buildPlan(wave);
  const records = new Map();
  const generations = new Set();
  const stages = new Map([...plan.byStage.keys()].map((s) => [s, []]));
  let accounted = 0;
  let lastAt = 0;
  const lines = contents.slice(0, -1).split('\n');
  for (const [i, line] of lines.entries()) {
    const invalid = () => { throw new Error('Invalid W4 journal at row ' + (i + 1) + '.'); };
    let r;
    try { r = JSON.parse(line); } catch { invalid(); }
    if (r?.wave !== wave || !integer(r.at) || r.at < lastAt) invalid();
    lastAt = r.at;
    if (i === 0) {
      if (!same(r, experiment(plan, r.at))) invalid();
    } else if (r.event === 'reserve') {
      const prior = stages.get(r.stage);
      const jobs = plan.byStage.get(r.stage);
      const job = jobs?.[prior.length];
      if (!job || prior.some(blocked) || records.has(r.id) || !validCatalog(r.catalog, job.audit.tier)
          || !same(r, { ...reservation(job, r.catalog, r.at, wave), timing: r.timing })
          || Object.keys(r.timing ?? {}).length !== 2 || amount(r.timing.index_ms) === null || amount(r.timing.select_ms) === null
          || ((r.stage !== 'confirm' || prior.some(({ reserve: p }) => p.chat === r.chat && p.arm === r.arm))
            && r.timing.index_ms !== 0)) invalid();
      if (r.stage !== 'confirm' && !prior.length && accounted + jobs.reduce((n, j) => n + j.audit.reserve_nusd, 0) > plan.limit) invalid();
      accounted += r.reserve_nusd;
      if (accounted > plan.limit) invalid();
      const record = { reserve: r };
      records.set(r.id, record);
      prior.push(record);
    } else {
      const record = records.get(r.id);
      const stage = stages.get(record?.reserve.stage);
      const job = plan.byStage.get(record?.reserve.stage)?.[stage.length - 1];
      if (!job || record !== stage.at(-1) || record.result || !validResult(r, record.reserve, job.gold)
          || generations.has(r.generation_id)) invalid();
      if (r.generation_id) generations.add(r.generation_id);
      record.result = r;
      accounted += charged(record) - record.reserve.reserve_nusd;
    }
  }
  return { records, preflights: new Map(), nonce: plan.id.slice(0, 32), accounted, sha256: hash(contents) };
}
