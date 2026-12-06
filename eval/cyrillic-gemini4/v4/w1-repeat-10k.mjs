import { isDeepStrictEqual } from 'node:util';
import { percentile } from '../v3/p0-audit.mjs';
import { cacheCells, summarizeCache, textCacheJob } from './w1-cache.mjs';
import { pairedScoreBounds } from './w1-pairs.mjs';
import { buildJob, STACK_ARMS, STACK_WAVE, stackCells } from './w1-stack.mjs';
import { stackStatistics } from './w1-stack-results.mjs';
import { prepareRequest } from './w1-traffic.mjs';

export const OUTPUT_BOUND = 10_000;
// * Independent per-series stops sum to $7. Each next uncached request competes with the settled balance.
export const REPEAT_LIMITS = new Map([
  ['w1.0-10k', 250e6], ['w1.1-10k', 3000e6], ['w1.2-10k', 2000e6],
  ['w1.2-diagnostic-10k', 1000e6], ['w1.3-10k', 750e6],
]);
export const originalWave = (wave) => REPEAT_LIMITS.has(wave) ? wave.slice(0, -4) : wave;
const originalPair = 'ttl-30-text-default';
const supplement = originalPair + '-10k';
const priorTtl = cacheCells().filter((c) => c.pair === originalPair);
const ttl = priorTtl.map((c) => ({ ...c, pair: supplement, id: supplement + '.' + c.role,
  dependsOn: c.dependsOn && supplement + '.warm' }));
const stack = stackCells().filter((c) => c.group === 'stack');
const ratio = (a, b) => b ? a / b : null;
const exact = (record) => record?.result?.status === 'completed' && record.result.score?.exact === true;

export function validSupplement(row, nonce) {
  const cell = ttl.find((c) => c.id === row.id);
  if (!cell) return false;
  const { spec, ...meta } = textCacheJob(cell, nonce);
  const { audit } = prepareRequest({ ...spec, maxTokens: OUTPUT_BOUND });
  return Object.entries({ ...meta, ...audit }).every(([k, v]) => isDeepStrictEqual(row[k], v));
}

function stackSummary(records) {
  const result = stackStatistics(records, stack, STACK_ARMS);
  const { planned, reserved, stack_comparison, section6_confirmation, ni_margin } = result;
  return { planned, reserved, arms: result.arms.stack, stack_comparison, section6_confirmation, ni_margin,
    paired: result.paired.filter((p) => p.group === 'stack') };
}

/** The original generators own the fixtures, grading closures, reasoning treatment and wire defaults. */
export function repeatPlan(original, plan) {
  if (original === 'w1.0') return { cells: () => ttl, build: (nonce) => ttl.map((c) => textCacheJob(c, nonce)),
    summarize: (records) => summarizeCache(records, ttl) };
  if (original === STACK_WAVE) return { cells: () => stack, build: (nonce) => stack.map((c) => buildJob(c, nonce)),
    summarize: stackSummary };
  return plan;
}

/** Preserve the chronological reservation order within each series, independently of its fresh prefix nonce. */
export function orderRepeat(jobs, prior) {
  const order = new Map([...prior.keys()].map((id, index) => [id, index]));
  const rank = (job) => order.get(job.id) ?? order.size;
  return jobs.sort((a, b) => rank(a) - rank(b));
}

function tokens(results, field) {
  const values = results.map((r) => r.usage[field]).filter(Number.isSafeInteger);
  return { measured: values.length, p95: percentile(values, 0.95), max: values.length ? Math.max(...values) : null };
}

function armStats(records, ids, isCache, charge) {
  const started = ids.map((id) => records.get(id)).filter(Boolean);
  const results = started.map((r) => r.result).filter(Boolean);
  const count = (predicate) => results.filter(predicate).length;
  const solved = started.filter(exact).length;
  const priced = results.filter((r) => r.observed_usd !== null);
  const spent = priced.reduce((n, r) => n + r.observed_usd, 0);
  const accounted = started.reduce((n, record) => n + charge(record), 0) / 1e9;
  // * Older ledgers store normalized outcomes. An invalid envelope or tool call can hide its finish reason.
  const lengths = results.map((r) => {
    if (r.diagnostics?.length || r.outcome === 'truncated') return true;
    if (r.outcome === 'invalid') return null;
    return r.diagnostics?.length ?? (['acknowledged', 'other_answer'].includes(r.outcome) ? false : null);
  });
  return { planned: ids.length, reserved: started.length, unstarted: ids.length - started.length,
    pending: started.length - results.length, completed: count((r) => r.status === 'completed'),
    ambiguous: count((r) => r.status === 'ambiguous'), invalid_response: count((r) => r.reason === 'invalid_response'),
    invalid_contract: isCache ? null : count((r) => r.score?.valid === false),
    length: lengths.filter(Boolean).length, length_unknown: lengths.filter((v) => v === null).length,
    completion_tokens: tokens(results, 'completion_tokens'), reasoning_tokens: tokens(results, 'reasoning_tokens'),
    known_subtotal_usd: spent, missing_prices: started.length - priced.length, accounted_usd: accounted,
    ...(isCache ? {} : { solved, exact_itt_dispatched: ratio(solved, started.length),
      accuracy_completed: ratio(solved, count((r) => r.status === 'completed')),
      usd_per_solved: priced.length === started.length ? ratio(spent, solved) : null,
      accounted_usd_per_solved: ratio(accounted, solved) }) };
}

function compareArm(cells, prior, current, cache, charge) {
  const ids = cells.map((c) => c.id);
  const legacyIds = cache ? cells.map((c) => originalPair + '.' + c.role) : ids;
  const old = armStats(prior, legacyIds, cache, charge);
  const repeat = armStats(current, ids, cache, charge);
  if (cache) return { old, repeat };
  const common = ids.filter((id) => prior.has(id) && current.has(id));
  const gained = common.filter((id) => exact(current.get(id)) && !exact(prior.get(id)));
  const lost = common.filter((id) => !exact(current.get(id)) && exact(prior.get(id)));
  const both = common.filter((id) => exact(current.get(id)) && exact(prior.get(id))).length;
  const neither = common.length - gained.length - lost.length - both;
  return { old, repeat, common_itt: { paired: common.length, gained, lost, both_correct: both, neither_correct: neither,
    old: armStats(prior, common, false, charge), repeat: armStats(current, common, false, charge),
    descriptive_cell_bounds: pairedScoreBounds(both, gained.length, lost.length, neither) } };
}

function exceptions(records) {
  return [...records.values()].filter(({ result }) => result?.status !== 'completed'
    || result.score?.valid === false || result.score?.patch_state === 'sandbox_unavailable' || result.diagnostics?.length)
    .map(({ reserve, result }) => ({ id: reserve.id, status: result?.status ?? 'unresolved_reservation',
      reason: result?.reason ?? null, outcome: result?.outcome ?? null, valid: result?.score?.valid ?? null,
      patch_state: result?.score?.patch_state ?? null, http_status: result?.http_status ?? null,
      diagnostics: result?.diagnostics ?? null }));
}

export function repeatComparison(original, plan, prior, current, charge) {
  const cells = plan.cells();
  const cache = original === 'w1.0';
  const originalCells = cache ? priorTtl : cells;
  const selected = new Map(originalCells.filter((c) => prior.has(c.id)).map((c) => [c.id, prior.get(c.id)]));
  const arms = Map.groupBy(cells, (c) => c.arm ?? c.role);
  return { original_wave: original, max_tokens: OUTPUT_BOUND, supplementary_ttl_pair: cache,
    legacy: cache ? summarizeCache(selected, priorTtl) : plan.summarize(selected),
    exceptions: { old: exceptions(selected), repeat: exceptions(current) },
    by_arm: Object.fromEntries([...arms].map(([arm, group]) => [arm, compareArm(group, selected, current, cache, charge)])),
    limitations: [
      'The cohorts differ in time, cache prefixes and selection after earlier truncation. The contrast does not isolate the token cap.',
      'Only common reserved fixture/arm IDs enter paired ITT. Unsent cells remain outside it. Token percentiles use measured rows only.',
      ...(cache ? ['The supplementary pair has its own warm-up and 30-minute clock. It is not a historical TTL probe.'] : []),
      ...(original === STACK_WAVE ? ['Only the stack subgroup repeats. Other router groups no longer interleave its paired requests.'] : []),
      ...(original.startsWith('w1.2') ? ['Stage A and diagnostics run separately. Their original within-series order is retained.'] : []),
    ] };
}
