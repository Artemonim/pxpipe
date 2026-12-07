import { percentile } from '../v3/p0-audit.mjs';
import { pairedScoreBounds } from './w1-pairs.mjs';
import { ARMS } from './w4-retrieval.mjs';
import { blocked, breakdown } from './w4-journal.mjs';
import { CAP, REPEAT, WAVE } from './w4-plan.mjs';

const SEED = 46073;
const DRAWS = 4096;
const BASELINES = ['Text-C2', 'BM25-top3'];
const LIMITS = { ni: -0.03, saving: 0.30, max_false_refusal_growth: 0.03, max_absent_risk: 0.05 };
// * Three directional failure checks per baseline plus one absolute risk check.
const FAIL_ALPHA = 0.05 / (3 * BASELINES.length + 1);
const sum = (rows, f) => rows.reduce((s, row) => s + f(row), 0);
const ratio = (n, d) => d > 0 ? n / d : null;
const groups = (rows, field, f) => Object.fromEntries([...Map.groupBy(rows, field)].map(([k, v]) => [k, f(v)]));
const complete = (r) => r.result?.status === 'completed';
const metered = (r) => ['completed', 'failed'].includes(r.result?.status);
const absent = (r) => r.targets.includes(null);
const falseRefusal = (r) => complete(r) && r.targets.some((v, i) => v !== null && r.result.slots[i] === 'refused');
const invents = (r) => complete(r) && r.targets.some((v, i) => v === null && r.result.slots[i] !== 'refused');
const right = (target, slot) => slot === (target === null ? 'refused' : 'matched');
const exact = (r) => complete(r) && r.targets.every((v, i) => right(v, r.result.slots[i]));
const price = (rows) => rows.length && rows.every(metered) ? sum(rows, (r) => r.result.observed_usd) : null;
const p95 = (rows) => percentile(rows.filter(metered).map((r) => r.result.api_ms), 0.95);

/** Invert the exact binomial lower tail. W4 has at most sixteen independent chats. */
function binomialUpper(events, n, alpha) {
  if (!n) return null;
  if (events === n) return 1;
  if (!events) return 1 - alpha ** (1 / n);
  let lo = 0, hi = 1;
  for (let i = 0; i < 60; i++) {
    const p = (lo + hi) / 2;
    let tail = 0, choose = 1;
    for (let k = 0; k <= events; k++) {
      tail += choose * p ** k * (1 - p) ** (n - k);
      choose *= (n - k) / (k + 1);
    }
    if (tail > alpha) lo = p;
    else hi = p;
  }
  return hi;
}

export const upper95 = (events, n) => binomialUpper(events, n, 0.05);

function retrieval(rows) {
  const evidence = rows.filter((r) => r.targets.some((t) => t !== null));
  const tally = (field) => {
    const matched = (r) => r.targets.filter((t) => t !== null && r.selection[field].includes(t)).length;
    const needed = (r) => r.targets.filter((t) => t !== null).length;
    const hits = sum(evidence, matched), targets = sum(evidence, needed);
    const all = evidence.filter((r) => matched(r) === needed(r)).length;
    return { all, queries: evidence.length, all_rate: ratio(all, evidence.length), hits, targets, micro: ratio(hits, targets) };
  };
  const before = rows.some((r) => r.selection.top3) ? tally('top3') : null;
  const after = tally('shown');
  return {
    pre_recall_at_3: before, final_coverage: after,
    change_in_covered_queries_by_branch: before && groups(evidence, (r) => r.selection.branch, (xs) => {
      const covers = (r, field) => r.targets.every((t) => t === null || r.selection[field].includes(t));
      return { queries: xs.length, added: xs.filter((r) => !covers(r, 'top3') && covers(r, 'shown')).length,
        removed: xs.filter((r) => covers(r, 'top3') && !covers(r, 'shown')).length };
    }),
    branches: groups(rows, (r) => r.selection.branch, (xs) => xs.length),
    shown_o200k: sum(rows, (r) => r.shown_o200k), source_o200k: sum(rows, (r) => r.source_o200k),
  };
}

function outcomes(rows) {
  const solved = rows.filter(exact).length;
  const finished = rows.filter((r) => metered(r) && r.result.finish === 'stop').length;
  const usd = price(rows);
  const withEvidence = rows.filter((r) => r.targets.some((t) => t !== null));
  return { attempts: rows.length, completed: finished, solved, exact_itt_attempted: ratio(solved, rows.length),
    accuracy_completed: ratio(solved, finished), observed_usd: usd, usd_per_solved: usd === null ? null : ratio(usd, solved),
    technical_failures: rows.filter((r) => r.result && !metered(r)).length,
    pending_reservations: rows.filter((r) => !r.result).length,
    truncations: rows.filter((r) => r.result?.reason === 'truncated').length,
    invalid_format: rows.filter((r) => r.result?.reason === 'invalid_answer').length,
    matched_supported_slots: sum(rows.filter(complete), (r) => r.result.slots.filter((v) => v === 'matched').length),
    supported_slots: sum(rows, (r) => r.targets.filter((v) => v !== null).length),
    false_refusals: rows.filter(falseRefusal).length, with_evidence: withEvidence.length,
    false_refusal_rate: ratio(rows.filter(falseRefusal).length, withEvidence.length),
    unclassified_with_evidence: withEvidence.filter((r) => !complete(r)).length,
    absent_inventions: rows.filter(invents).length, with_absence: rows.filter(absent).length,
    unclassified_absence: rows.filter((r) => absent(r) && !complete(r)).length };
}

function absenceRisk(rows) {
  const chats = [...Map.groupBy(rows.filter(absent), (r) => r.chat).values()].filter((xs) => xs.length === 2);
  const known = chats.filter((xs) => xs.every(complete) || xs.some(invents));
  const events = known.filter((xs) => xs.some(invents)).length;
  const unknown = chats.length - known.length;
  return { chats_with_both_attempts: chats.length, events, unknown, classified_upper_95: upper95(events, known.length),
    worst_case_upper_95: upper95(events + unknown, chats.length),
    best_case_lower_for_failure: chats.length ? 1 - binomialUpper(chats.length - events, chats.length, FAIL_ALPHA) : null };
}

function distribution(measured, field) {
  const values = measured.map((r) => r.result.usage[field]);
  return { n: values.length, p95: percentile(values, 0.95), max: values.length ? Math.max(...values) : null };
}

function billing(items, charged) {
  const measured = items.filter(metered);
  const parts = measured.map((r) => breakdown(r.result.usage, r.tier));
  const account = sum(items, (r) => charged(r)) / 1e9;
  const prices = items.filter((r) => r.result?.observed_usd != null);
  const observed = sum(prices, (r) => r.result.observed_usd);
  const tokenKeys = ['prompt_tokens', 'cached_tokens', 'write_tokens', 'completion_tokens', 'reasoning_tokens'];
  const omitted = measured.filter((r) => r.result.usage.write_tokens === null).length;
  const hits = measured.filter((r) => r.result.usage.cached_tokens > 0).length;
  return { metered: measured.length, accounted_usd: account, known_prices: prices.length, known_subtotal_usd: observed,
    verified_subtotal_usd: sum(measured, (r) => r.result.observed_usd),
    held_unconfirmed_usd: sum(items.filter((r) => !metered(r)), charged) / 1e9,
    length: items.filter((r) => r.result?.finish === 'length').length,
    completion_tokens: distribution(measured, 'completion_tokens'), reasoning_tokens: distribution(measured, 'reasoning_tokens'),
    cache_hits: hits, verified_cold: measured.length - hits, unknown_cache: items.length - measured.length,
    omitted_write_counters: omitted,
    retained_plus_rounding_usd: account - observed,
    metered_tokens: Object.fromEntries(tokenKeys.map((k) => [k,
      k === 'write_tokens' && omitted ? null : sum(measured, (r) => r.result.usage[k])])),
    metered_components: parts.length ? Object.fromEntries(Object.keys(parts[0]).map((k) => [k, sum(parts, (x) => x[k])])) : null,
    local_api_usd: 0, local_index_ms: sum(items, (r) => r.reserve.timing.index_ms),
    local_select_ms: sum(items, (r) => r.reserve.timing.select_ms), api_p95_ms: p95(items) };
}

function pairedBounds(pairs) {
  const bins = [0, 0, 0, 0];
  for (const [a, b] of pairs) bins[Number(!a) * 2 + Number(!b)]++;
  const [both, gained, lost, neither] = bins;
  return { both, gained, lost, neither, ...pairedScoreBounds(...bins) };
}

// * Resample whole matched chats for each outcome. One undefined draw suppresses its interval.
function clusterEstimates(chats) {
  if (!chats.length) return { exact_delta_cluster: null, false_refusal_delta_cluster: null, economics_cluster: null };
  const priced = chats.flat().every(([a, b]) => metered(a) && metered(b));
  let state = SEED;
  const draw = () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return Math.floor(state / 2 ** 32 * chats.length);
  };
  const batches = chats.map((pairs) => [0, 1].map((k) => ({
    usd: priced ? sum(pairs, (p) => p[k].result.observed_usd) : null, solved: pairs.filter((p) => exact(p[k])).length,
    refused: pairs.filter((p) => falseRefusal(p[k])).length,
  })));
  const compute = (xs) => {
    const [a, b] = [0, 1].map((k) => priced ? ratio(sum(xs, (x) => x[k].usd), sum(xs, (x) => x[k].solved)) : null);
    return { exact: sum(xs, (x) => x[0].solved - x[1].solved) / (4 * xs.length),
      refusal: sum(xs, (x) => x[0].refused - x[1].refused) / (3 * xs.length),
      candidate_usd_per_solved: a, baseline_usd_per_solved: b, saving: a !== null && b > 0 ? 1 - a / b : null };
  };
  const estimates = compute(batches);
  const samples = Array.from({ length: DRAWS }, () => compute(batches.map(() => batches[draw()])));
  const stats = (key) => {
    const draws = samples.map((x) => x[key]).filter(Number.isFinite);
    const ci = draws.length === DRAWS ? [percentile(draws, 0.025), percentile(draws, 0.975)] : null;
    const degenerate = ci && ci[1] - ci[0] <= 1e-12 * Math.max(1, Math.abs(ci[0]), Math.abs(ci[1]));
    const bound = ci && !degenerate ? percentile(draws, key === 'refusal' ? FAIL_ALPHA : 1 - FAIL_ALPHA) : null;
    if (key === 'exact' || key === 'refusal') return { n: chats.length, mean: estimates[key],
      ci95_low: ci?.[0] ?? null, ci95_high: ci?.[1] ?? null, degenerate, failure_bound: bound };
    return { value: estimates[key], ci95: ci, defined_draws: draws.length, degenerate,
      ...(key === 'saving' ? { failure_bound: bound } : {}) };
  };
  return { exact_delta_cluster: stats('exact'), false_refusal_delta_cluster: stats('refusal'),
    economics_cluster: priced ? { candidate_usd_per_solved: stats('candidate_usd_per_solved'),
      baseline_usd_per_solved: stats('baseline_usd_per_solved'), saving: stats('saving') } : null };
}

function branchResults(pairs) {
  const [candidate, baseline] = [0, 1].map((side) => outcomes(pairs.map((p) => p[side])));
  const a = candidate.usd_per_solved, b = baseline.usd_per_solved;
  return { matched_attempts: pairs.length, chats: new Set(pairs.map(([r]) => r.chat)).size,
    candidate, baseline, exact_delta: candidate.exact_itt_attempted - baseline.exact_itt_attempted,
    saving: a !== null && b > 0 ? 1 - a / b : null };
}

function contrast(candidate, baseline) {
  const pairs = candidate.flatMap((a) => {
    const b = baseline.find((r) => r.chat === a.chat && r.kind === a.kind);
    return b ? [[a, b]] : [];
  });
  const chats = [...Map.groupBy(pairs, ([a]) => a.chat).values()].filter((xs) => xs.length === 4);
  const latencies = [0, 1].map((k) => p95(pairs.filter(([a, b]) => metered(a) && metered(b)).map((p) => p[k])));
  return {
    matched_attempts: pairs.length, full_chats: chats.length,
    ...clusterEstimates(chats),
    descriptive_by_candidate_branch: groups(pairs, ([a]) => a.selection.branch, branchResults),
    all_four_exact_newcombe: pairedBounds(chats.map((xs) => [0, 1].map((k) => xs.every((p) => exact(p[k]))))),
    by_kind_newcombe: groups(pairs, ([a]) => a.kind, (xs) => pairedBounds(xs.map((p) => p.map(exact)))),
    descriptive_delta_api_p95_ms: latencies.includes(null) ? null : latencies[0] - latencies[1],
    discordant: pairs.filter(([a, b]) => exact(a) !== exact(b)).map(([a, b]) => ({
      chat: a.chat, kind: a.kind, candidate_won: exact(a), candidate_branch: a.selection.branch,
      candidate: a.result?.slots ?? a.result?.reason ?? 'pending', baseline: b.result?.slots ?? b.result?.reason ?? 'pending',
      required: a.targets, candidate_shown: a.selection.shown, baseline_shown: b.selection.shown,
    })),
  };
}

// * A negative screen requires a directional bound wholly on the failing side of a required threshold.
function screen(planned, observed, arms, contrasts, coldArms) {
  const full = planned.length === observed.length && observed.every(metered);
  const checks = [];
  const assess = (metric, baseline, limit, benefit, failure, success, unknown = false) => {
    const usable = !unknown && Number.isFinite(failure) && Number.isFinite(success);
    const failed = usable && (benefit ? failure < limit : failure > limit);
    const passed = usable && (benefit ? success >= limit : success <= limit);
    checks.push({ metric, baseline, limit, failure_side: benefit ? 'upper' : 'lower',
      failure_bound: failure ?? null, success_bound: success ?? null,
      status: failed ? 'NO-GO' : passed ? 'PASS' : 'INCONCLUSIVE',
      reason: unknown ? 'unclassified_refusals' : !usable ? 'undefined_or_degenerate'
        : failed ? 'failure_bound_beyond_limit' : passed ? 'success_bound_met' : 'threshold_unresolved' });
  };
  if (full) {
    for (const b of BASELINES) {
      const { exact_delta_cluster: delta, false_refusal_delta_cluster: growth, economics_cluster } = contrasts[b];
      const saving = economics_cluster?.saving;
      assess('exact_delta', b, LIMITS.ni, true, delta?.failure_bound, delta?.ci95_low);
      assess('realized_saving', b, LIMITS.saving, true, saving?.failure_bound, saving?.ci95?.[0]);
      assess('false_refusal_growth', b, LIMITS.max_false_refusal_growth, false, growth?.failure_bound, growth?.ci95_high,
        arms.Selective.unclassified_with_evidence + arms[b].unclassified_with_evidence > 0);
    }
    const risk = arms.Selective.absence_risk;
    assess('absent_risk', null, LIMITS.max_absent_risk, false, risk.best_case_lower_for_failure, risk.worst_case_upper_95);
  }
  const rejected = checks.some((x) => x.status === 'NO-GO');
  const passed = full && checks.every((x) => x.status === 'PASS');
  return {
    verdict: rejected ? 'NO-GO' : passed ? 'SCREEN-PASS' : 'INCONCLUSIVE', complete_confirm: full,
    reason: !full ? 'incomplete_or_unverified_confirm' : rejected ? 'required_metric_failed'
      : passed ? 'screen_bounds_met' : 'insufficient_evidence',
    checks, co_required_baselines: BASELINES, ...LIMITS, failure_tail_alpha: FAIL_ALPHA,
    best_possible_chat_upper_95: upper95(0, new Set(planned.map((r) => r.chat)).size),
    w5_admission: passed ? 'candidate_for_bundle_evaluation' : 'not_admitted_by_w4_evidence',
    economics_basis: 'realized_usage_cost',
    all_comparison_attempts_cold: full ? coldArms.every((b) => arms[b].cache_hits === 0) : null,
    preproduction: { status: 'unmeasured', max_delta_warm_p95_ms: 1500, max_delta_ttft_p95_ms: 800,
      warm_p95: null, ttft: null, monthly_tco: null },
    bootstrap_seed: SEED, resamples: DRAWS,
  };
}

/** Recompute every empirical table using journaled attempts. Unsent selections are design data only. */
function series(schedule, records, charged, coldArms = ['Selective', ...BASELINES]) {
  const dispatched = [...records.values()].map((r) => ({ ...r.reserve, ...r }));
  const planned = schedule.filter((r) => r.stage === 'confirm');
  const observed = dispatched.filter((r) => r.stage === 'confirm');
  const arm = (name) => observed.filter((r) => r.arm === name);
  const arms = Object.fromEntries(ARMS.map((name) => {
    const rows = arm(name);
    const n = planned.filter((r) => r.arm === name).length;
    const result = outcomes(rows);
    return [name, { ...result, ...billing(rows, charged), planned: n, unsent: n - rows.length,
      exact_itt_planned: ratio(result.solved, n), retrieval: retrieval(rows), absence_risk: absenceRisk(rows),
      by_kind: groups(rows, (r) => r.kind, outcomes), by_branch: groups(rows, (r) => r.selection.branch, outcomes) }];
  }));
  const comparisons = Object.fromEntries(BASELINES.map((b) => [b, contrast(arm('Selective'), arm(b))]));
  return {
    design_retrieval: groups(planned, (r) => r.arm, retrieval),
    stages: groups(schedule, (r) => r.stage, (xs) => {
      const attempts = dispatched.filter((r) => r.stage === xs[0].stage);
      const halted = attempts.find(blocked);
      const interrupted = xs[0].stage !== 'confirm' && attempts.length === 1;
      return { planned: xs.length, attempted: attempts.length, unsent: xs.length - attempts.length,
        pending: attempts.filter((r) => !r.result).map((r) => r.id), stop_id: halted?.id ?? null,
        stop_reason: halted ? halted.result?.reason ?? 'unresolved' : interrupted ? 'interrupted_cache_pair' : null,
        ...billing(attempts, charged) };
    }),
    arms, selective_vs: comparisons,
    cache_probes: schedule.filter((r) => r.stage !== 'confirm').map((r) => {
      const record = records.get(r.id), result = record?.result;
      return { id: r.id, question_sha256: r.question_sha256, prefix_sha256: r.prefix_sha256, prefix_content_o200k: r.prefix_content_o200k,
        state: result?.status ?? (record ? 'pending' : 'unsent'), reason: result?.reason, http_status: result?.http_status,
        error_code: result?.error_code, generation_id: result?.generation_id, route: result?.route, usage: result?.usage,
        observed_usd: result?.observed_usd, exact: record ? exact({ ...r, ...record }) : null,
        above_prompt_threshold: metered(record ?? {}) ? result.usage.prompt_tokens >= 4096 : null };
    }),
    gates: screen(planned, observed, arms, comparisons, coldArms),
  };
}

function outcome(row) {
  if (!row) return 'unsent';
  if (!row.result) return 'pending';
  if (!metered(row)) return 'unconfirmed';
  if (!complete(row)) return row.result.reason;
  return exact(row) ? 'exact' : 'incorrect';
}

// * Pair reserved IDs only. Resample entire four-question chats and keep unsent slots visible in the length cohort.
function compareRuns(schedule, original, records) {
  const rows = schedule.map((audit) => {
    const prior = original.get(audit.id);
    const current = records.get(audit.id);
    return { ...audit, prior: prior && { ...prior.reserve, ...prior }, current: current && { ...current.reserve, ...current } };
  });
  const lengths = rows.filter((r) => r.prior?.result?.reason === 'truncated');
  const outcomesById = (xs) => groups(xs, (r) => outcome(r.current), (ys) => ys.map((r) => r.id));
  return {
    previous_length: { n: lengths.length, by_outcome: outcomesById(lengths),
      by_kind: groups(lengths, (r) => r.kind, outcomesById),
      by_branch: groups(lengths, (r) => r.selection.branch, outcomesById) },
    by_arm: groups(rows, (r) => r.arm, (xs) => {
      const pairs = xs.filter((r) => r.prior && r.current);
      const chats = [...Map.groupBy(pairs, (r) => r.chat).values()].filter((rs) => rs.length === 4);
      const truncated = xs.filter((r) => r.prior?.result?.reason === 'truncated');
      return { matched_attempts: pairs.length, full_chats: chats.length,
        gained: pairs.filter((r) => exact(r.current) && !exact(r.prior)).map((r) => r.id),
        lost: pairs.filter((r) => !exact(r.current) && exact(r.prior)).map((r) => r.id),
        previous_length: { n: truncated.length, by_outcome: outcomesById(truncated) },
        ...clusterEstimates(chats.map((rs) => rs.map((r) => [r.current, r.prior]))) };
    }),
  };
}

/** Keep independent screening decisions. Historical data never select or score a repeat request. */
export function summarize(plan, records, charged, original) {
  const schedule = plan.jobs.map((j) => j.audit);
  if (plan.wave !== REPEAT.wave) return series(schedule, records, charged);
  const current = series(schedule, records, charged, ARMS);
  const stage = current.stages.confirm;
  const history = original && series(schedule, original.records, charged);
  return { ...current,
    matrix_status: current.gates.complete_confirm ? 'confirmed' : stage.stop_id ? 'sealed'
      : stage.attempted ? 'partial' : 'unstarted',
    unsent_ids: schedule.filter((r) => !records.has(r.id)).map((r) => r.id),
    historical_confirm: history ? { wave: WAVE, max_tokens: CAP, journal_sha256: original.sha256,
      frozen: original.sha256 === REPEAT.original_sha256, arms: history.arms, gates: history.gates,
      selective_vs: history.selective_vs, totals: history.stages.confirm } : null,
    descriptive_repeat_vs_320: history ? compareRuns(schedule, original.records, records) : null,
    limitations: [
      'Only complete verified matrices support the W4 screen. W5 admission concerns exploratory LOO only, not section 6 or W6.',
      'The cap, prefixes, sampling and observation time differ. Paired changes do not isolate the effect of the cap.',
      'Token distributions include verified attempts only. Cold status requires zero reads across all four repeat arms.',
    ],
  };
}
