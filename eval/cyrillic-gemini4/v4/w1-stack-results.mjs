import { pairedBootstrapMeanCi, percentile } from '../v3/p0-audit.mjs';
import { pairedScoreBounds } from './w1-pairs.mjs';

const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const ratio = (n, d) => d ? n / d : null;
const verified = (r) => r.result?.status === 'completed';
const correct = (r) => Number(verified(r) && r.result.score.exact);
const known = (x) => x !== null && x !== undefined;
const total = (xs) => xs.length ? sum(xs) : null;

function cache(rows) {
  const metered = rows.filter((r) => r.result?.route.verification === 'verified' && known(r.result.usage.cached_tokens)
    && known(r.result.usage.prompt_tokens) && r.result.usage.prompt_tokens > 0);
  const hit = metered.filter((r) => r.result.usage.cached_tokens > 0).length;
  const counts = metered.map((r) => r.result.usage.cached_tokens);
  const prompts = metered.map((r) => r.result.usage.prompt_tokens);
  return { attempts: rows.length, verified_metered: metered.length, hit, miss: metered.length - hit,
    verified_missing_cache_tokens: rows.filter((r) => r.result?.route.verification === 'verified' && !known(r.result.usage.cached_tokens)).length,
    unclassified: rows.length - metered.length, hit_fraction_metered: ratio(hit, metered.length),
    cached_tokens: total(counts), prompt_tokens_same_rows: total(prompts), cached_token_fraction: ratio(sum(counts), sum(prompts)) };
}

function retrievalSummary(rows) {
  const summary = {};
  for (const source of ['kb', 'memory', 'capabilities']) {
    const shown = rows.map((r) => r.reserve?.retrieval[source]).filter(Boolean);
    if (!shown.length) continue;
    const ranked = shown.filter((r) => r.ranked);
    const required = sum(ranked.map((r) => r.required_ids.length));
    const retained = sum(ranked.map((r) => r.retained));
    summary[source] = { dispatched: shown.length, ranked_top3: ranked.length, required_chunks_ranked: required,
      retained_required_chunks_ranked: retained, recall_at_3_micro: ratio(retained, required),
      recall_at_3_macro: ratio(sum(ranked.map((r) => r.retained / r.required_ids.length)), ranked.length),
      full_recall_fraction_ranked: ratio(ranked.filter((r) => r.retained === r.required_ids.length).length, ranked.length),
      source_o200k_total: sum(shown.map((r) => r.source_o200k)), shown_o200k_total: sum(shown.map((r) => r.shown_o200k)),
      fraction_of_source_tokens_shown: ratio(sum(shown.map((r) => r.shown_o200k)), sum(shown.map((r) => r.source_o200k))) };
  }
  return summary;
}

function armStats(rows) {
  const started = rows.filter((r) => r.reserve);
  const completed = started.filter(verified);
  const solved = sum(completed.map(correct));
  const knownPrices = started.map((r) => r.result?.observed_usd).filter(known);
  const spent = sum(knownPrices);
  const pending = started.filter((r) => !r.result);
  const accounted = sum(started.map((r) => {
    const observed = Math.ceil((r.result?.observed_usd ?? 0) * 1e9);
    return !r.result || !known(r.result.observed_usd) || ['ambiguous', 'policy_stop'].includes(r.result.status)
      ? Math.max(observed, r.reserve.reserve_nusd) : observed;
  })) / 1e9;
  const tokens = Object.fromEntries(['prompt_tokens', 'completion_tokens', 'reasoning_tokens'].map((key) => {
    const xs = started.map((r) => r.result?.usage[key]).filter(known);
    return [key, { measured: xs.length, sum: total(xs), mean: ratio(sum(xs), xs.length) }];
  }));
  const latency = started.map((r) => r.result?.api_ms).filter(Number.isFinite);
  const memory = started.filter((r) => r.reserve.retrieval.memory);
  return { planned: rows.length, dispatched: started.length, unrun: rows.length - started.length,
    pending: pending.length, status_counts: Object.fromEntries([...Map.groupBy(started, (r) =>
      r.result?.reason ?? r.result?.status ?? 'unresolved_reservation')].map(([k, rs]) => [k, rs.length])),
    observed_routes: [...Map.groupBy(started.filter((r) => r.result), (r) => JSON.stringify(r.result.route))]
      .map(([route, rs]) => ({ ...JSON.parse(route), n: rs.length })),
    completed_verified: completed.length, solved, exact_itt: ratio(solved, started.length),
    exact_itt_all_planned: started.length === rows.length ? ratio(solved, rows.length) : null,
    accuracy_completed: ratio(solved, completed.length), valid_contract_completed: completed.filter((r) => r.result.score.valid).length,
    all_required_actions_present: completed.filter((r) => r.result.score.expected_actions !== null
      && r.result.score.matched_actions === r.result.score.expected_actions).length,
    valid_unanswerable: completed.filter((r) => !r.answerable && r.result.score.valid).length,
    confabulations: completed.filter((r) => r.result.score.confabulation).length,
    valid_answerable: completed.filter((r) => r.answerable && r.result.score.valid).length,
    false_refusals: completed.filter((r) => r.result.score.false_refusal).length,
    price_known_n: knownPrices.length, prices_missing: started.length - knownPrices.length, known_subtotal_usd: spent,
    observed_usd: knownPrices.length === started.length ? spent : null, accounted_usd: accounted,
    usd_per_solved: knownPrices.length === started.length ? ratio(spent, solved) : null,
    accounted_usd_per_solved: ratio(accounted, solved), tokens, api_latency_measured: latency.length,
    api_latency_p50_ms: percentile(latency, 0.5), api_latency_p95_ms: percentile(latency, 0.95),
    cache: cache(started), first_in_arm: cache(started.filter((r) => r.arm_sequence === 1)),
    later_in_arm: cache(started.filter((r) => r.arm_sequence > 1)), retrieval: retrievalSummary(started),
    memory_fraction_of_message_content_o200k: ratio(sum(memory.map((r) => r.reserve.retrieval.memory.shown_o200k)),
      sum(memory.map((r) => r.reserve.prompt_content_o200k_reference))) };
}

// * Exact paired randomization flips signs once per original question. Integer weights permit a short discrete convolution.
function clusterP(weights) {
  if (!weights.length) return null;
  let distribution = new Map([[0, 1]]);
  for (const value of weights) {
    const next = new Map();
    for (const [key, count] of distribution) {
      for (const sign of [-1, 1]) next.set(key + sign * value, (next.get(key + sign * value) ?? 0) + count);
    }
    distribution = next;
  }
  const observed = Math.abs(sum(weights));
  return sum([...distribution].filter(([v]) => Math.abs(v) >= observed).map(([, n]) => n)) / (2 ** weights.length);
}

function compare(rows, group, first, baseline, stratum = null) {
  const included = rows.filter((r) => r.group === group && (!stratum || r.stratum === stratum));
  const a = included.filter((r) => r.arm === first);
  const b = new Map(included.filter((r) => r.arm === baseline).map((r) => [r.fixture, r]));
  const paired = a.filter((r) => r.reserve && b.get(r.fixture).reserve).map((r) => ({
    fixture: r.fixture, cluster: r.cluster, delta: correct(r) - correct(b.get(r.fixture)), both: correct(r) && correct(b.get(r.fixture)),
  }));
  const gained = paired.filter((r) => r.delta > 0).map((r) => r.fixture);
  const lost = paired.filter((r) => r.delta < 0).map((r) => r.fixture);
  const both = paired.filter((r) => r.both).length;
  const planned = Map.groupBy(a, (r) => r.cluster);
  // * Partial clusters stay visible in cell-level ITT. Resampling gives each complete original question equal weight.
  const clusters = [...Map.groupBy(paired, (r) => r.cluster)].filter(([key, rs]) => planned.get(key).length === rs.length).map(([, rs]) => rs);
  const means = clusters.map((rs) => sum(rs.map((r) => r.delta)) / rs.length);
  // * The only cluster sizes are one and three. Integer thirds preserve each question's equal weight.
  const weights = means.map((mean) => Math.round(3 * mean));
  return { group, first, baseline, stratum, planned_pairs: a.length, dispatched_pairs: paired.length,
    gained, lost, both_correct: both, neither_correct: paired.length - gained.length - lost.length - both,
    newcombe_cell_descriptive: pairedScoreBounds(both, gained.length, lost.length, paired.length - gained.length - lost.length - both),
    planned_clusters: planned.size, complete_clusters: means.length,
    cluster_bootstrap_equal_question_ci95: means.length ? pairedBootstrapMeanCi(means, { resamples: 4096, seed: 41731 }) : null,
    cluster_two_sided_p: means.length === planned.size ? clusterP(weights) : null, exploratory_bh_q: null };
}

function adjustPairs(pairs) {
  let next = 1;
  const tested = pairs.filter((r) => r.cluster_two_sided_p !== null).sort((a, b) => a.cluster_two_sided_p - b.cluster_two_sided_p);
  for (let i = tested.length - 1; i >= 0; i--) {
    next = Math.min(next, tested[i].cluster_two_sided_p * pairs.length / (i + 1));
    tested[i].exploratory_bh_q = next;
  }
}

/** Each implicit-memory fixture has one formulation and one trial per arm. */
export function stackMemoryStatistics(records, cells, controls, visual) {
  const rows = cells.map((cell) => ({ ...cell, ...records.get(cell.id) }));
  const arms = Object.fromEntries([...controls, visual].map((arm) => {
    const selected = rows.filter((r) => r.arm === arm);
    const results = selected.map((r) => r.result).filter(Boolean);
    const stats = armStats(selected);
    if (arm === visual) stats.memory_fraction_of_message_content_o200k = null;
    for (const key of ['completion_tokens', 'reasoning_tokens', 'image_tokens']) {
      const values = results.map((r) => r.usage[key]).filter(Number.isSafeInteger);
      stats.tokens[key] = { ...stats.tokens[key], measured: values.length, sum: total(values),
        p95: percentile(values, 0.95), max: values.length ? Math.max(...values) : null };
    }
    const valid = selected.filter((r) => verified(r) && r.result.score.valid);
    const matched = sum(valid.map((r) => r.result.score.matched_actions));
    const returned = sum(valid.map((r) => r.result.score.returned_actions));
    return [arm, { ...stats, length: results.filter((r) => r.diagnostics.length).length,
      invalid_response: results.filter((r) => r.reason === 'invalid_response').length,
      invalid_contract: results.filter((r) => r.score?.valid === false).length,
      valid_completed_actions: { matched, returned, precision: ratio(matched, returned) } }];
  }));
  const margin = -0.03;
  const paired = controls.map((baseline) => {
    const contrast = compare(rows, 'memory', visual, baseline);
    const bounds = contrast.newcombe_cell_descriptive;
    const complete = rows.filter((r) => r.arm === visual || r.arm === baseline).every((r) =>
      r.result?.route.verification === 'verified' && (verified(r) || r.result.reason === 'truncated'));
    const ni = !complete ? 'INCONCLUSIVE' : bounds.lower_onesided_95 >= margin ? 'NONINFERIOR'
      : bounds.upper_onesided_95 < margin ? 'INFERIOR' : 'INCONCLUSIVE';
    return { ...contrast, ni, complete_verified: complete };
  });
  adjustPairs(paired);
  return { planned: cells.length, reserved: records.size, arms, paired, ni_margin: margin,
    section6_confirmation: 'INCONCLUSIVE',
    limitations: [
      'The two contrasts use only new matched reservations. Each fixture is one cluster. Pending and failed attempts remain incorrect in ITT.',
      'NI uses one-sided 95% paired Newcombe bounds for image minus each text control. BH adjusts the two exploratory superiority tests.',
      'The visual retrieval counts refer to source text rendered, not API image tokens. All action predictions are inert.',
      'Twelve synthetic fixtures provide no production holdout, security gate, TCO or warm streaming latency confirmation. Observed costs are descriptive.',
    ] };
}

export function stackStatistics(records, cells, arms) {
  const rows = cells.map((cell) => ({ ...cell, ...records.get(cell.id) }));
  const armTables = Object.fromEntries(Object.entries(arms).map(([group, modes]) => [group,
    Object.fromEntries(modes.map((arm) => [arm, armStats(rows.filter((r) => r.group === group && r.arm === arm))]))]));
  const pairs = [];
  for (const stratum of [null, 'dual_specialty']) {
    for (const [a, b] of [[1, 0], [3, 2], [2, 0], [3, 1]]) pairs.push(compare(rows, 's1', arms.s1[a], arms.s1[b], stratum));
  }
  for (const stratum of [null, 'literal', 'without_id', 'conversational', 'multihop']) {
    pairs.push(compare(rows, 's2', ...arms.s2, stratum));
  }
  pairs.push(compare(rows, 'memory', arms.memory[1], arms.memory[0]), compare(rows, 'stack', arms.stack[1], arms.stack[0]));
  adjustPairs(pairs);
  const previous = armTables.stack['Old-full'];
  const step1 = armTables.stack['Step1-stack'];
  const completeStack = previous.dispatched === previous.planned && step1.dispatched === step1.planned;
  const difference = (a, b) => completeStack && known(a) && known(b) ? a - b : null;
  const saving = completeStack && previous.usd_per_solved > 0 && known(step1.usd_per_solved)
    ? 1 - step1.usd_per_solved / previous.usd_per_solved : null;
  return { planned: cells.length, protocol_including_conditional: 228,
    excluded_by_gate: { group: 'implicit_memory_image', prerequisite: 'W1.1 raster survives', outcome: 'NO-GO', planned_conditional: 12, dispatched: 0 },
    reserved: records.size, arms: armTables,
    strata: Object.fromEntries([...Map.groupBy(rows, (r) => `${r.group}/${r.arm}/${r.stratum}`)].map(([k, rs]) => [k, armStats(rs)])),
    stack_comparison: { all_pairs_dispatched: completeStack, known_price_saving_fraction_per_solved: saving,
      api_p95_delta_ms_descriptive: step1.api_latency_measured === step1.planned && previous.api_latency_measured === previous.planned
        ? difference(step1.api_latency_p95_ms, previous.api_latency_p95_ms) : null,
      api_prompt_token_delta_total: step1.tokens.prompt_tokens.measured === step1.planned && previous.tokens.prompt_tokens.measured === previous.planned
        ? difference(step1.tokens.prompt_tokens.sum, previous.tokens.prompt_tokens.sum) : null,
      memory_share_of_content_old_o200k: previous.memory_fraction_of_message_content_o200k,
      memory_share_of_content_step1_o200k: step1.memory_fraction_of_message_content_o200k },
    paired: pairs, section6_confirmation: 'INCONCLUSIVE', ni_margin: -0.03,
    interpretation: ['Synthetic fresh router layouts on one requested flex route. Exact ITT includes all reserved IDs. Only completed route-verified correct results solve an item.',
      'S2 recall counts one intact fact-bearing section per required source, including the scope of absent facts. The C2 arm receives the entire KB. Classification and retrieval are reported separately.',
      'S2 pooled cell-level bounds are descriptive. Cluster inference weights each complete original question equally across its formulations. BH covers the listed exploratory contrasts.',
      'Cache classification requires observed route and usage. First scheduled requests use the same budget as subsequent requests. Cache reuse, latency and model-token shares describe these scheduled requests only.',
      'Memory source/shown sizes use o200k reference tokens. API prompt counts cover all fields. A monetary attribution to the memory component is unavailable.',
      'The fixed pilot has no additional no-context arm, warm latency confirmation, production traffic, or production frequency denominator. NI, deployment savings and population cache distributions remain inconclusive.'] };
}
