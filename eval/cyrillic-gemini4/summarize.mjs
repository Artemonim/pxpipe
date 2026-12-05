import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PATHS } from './config.mjs';
import {
  DEFAULT_LEDGER_PATH, FLEX_RATES, HARD_MAX_USD, SOFT_STOP_USD, atomicJson, conservativeCharge, readLedger,
} from './budget.mjs';
import { SCORING_VERSION, scoreResponse } from './score.mjs';

export const RESULTS_JSON = join(PATHS.root, 'results.json');
const METADATA_JSON = join(PATHS.root, 'results', 'metadata.json');
const WEBP_PREFLIGHT_JSON = join(PATHS.root, 'webp-preflight.json');
const REAL_LOAD_STATS_JSON = join(PATHS.root, 'real-load-stats.json');
const CACHE_LAYOUTS = ['C0', 'C1', 'C2', 'C2-session', 'C3'];
const FIXED_SCENARIO_RATES = Object.freeze({
  model: 'google/gemini-4-hydrogen', service_tier: 'flex',
  input_per_million: 0.75, cache_read_per_million: 0.0375,
  cache_write_dec_2026_per_million: 0, cache_write_from_2027_01_12_per_million: 0.9375,
  output_per_million: 3.75, trailing_recompute_tokens: 2050,
});

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function sum(values) {
  const valid = values.filter(finite);
  return valid.length > 0 ? valid.reduce((total, value) => total + value, 0) : 0;
}

function mean(values) {
  const valid = values.filter(finite);
  return valid.length > 0 ? sum(valid) / valid.length : null;
}

function rate(numerator, denominator) {
  return denominator > 0 && finite(numerator) ? numerator / denominator : null;
}

function percentile(values, p) {
  const valid = values.filter(finite).sort((a, b) => a - b);
  if (valid.length === 0) return null;
  const position = (valid.length - 1) * p;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  return valid[lower] + (valid[upper] - valid[lower]) * (position - lower);
}

function latencyStats(records) {
  const totals = records.map((record) => record.timings?.total_ms);
  return {
    n: totals.filter(finite).length,
    p50_ms: percentile(totals, 0.5), p95_ms: percentile(totals, 0.95),
    mean_ms: mean(totals),
    render_p50_ms: percentile(records.map((record) => record.timings?.render_ms), 0.5),
    render_p95_ms: percentile(records.map((record) => record.timings?.render_ms), 0.95),
  };
}

function codecOf(record) {
  return record?.codec ?? 'png';
}

const SUPERSEDED_PROTOCOLS = new Set(['1A-v1', '1B-v1', 'S2-v1']);
function protocolOf(record) {
  if (record.protocol) return record.protocol;
  if (record.item?.startsWith('1A2-')) return '1A-v2';
  if (record.item?.startsWith('1B2-')) return '1B-v2';
  if (record.item?.startsWith('S2V2-')) return 'S2-v2';
  if (record.suite && ['1A', '1B', '1C', 'S1', 'S2', '2B', 'CACHE'].includes(record.suite)) return `${record.suite}-v1`;
  return null;
}

function qualityKey(record) {
  return [record.run, protocolOf(record), record.model, record.effort, record.geometry, record.suite, record.arm, record.api ?? 'chat', codecOf(record)].join('|');
}

function aggregateQuality(records) {
  const groups = new Map();
  for (const record of records) {
    const key = qualityKey(record);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(record);
  }
  return [...groups.values()].map((group) => {
    const first = group[0];
    const successes = group.filter((record) => record.status === 'success' && record.technical_error !== true);
    const scored = successes.filter((record) => finite(record.score));
    const exactCount = scored.filter((record) => record.exact_verdict === true).length;
    const unanswerable = scored.filter((record) => record.expected === 'НЕИЗВЕСТНО');
    const binary = scored.filter((record) => typeof record.score_details?.binary_semantics_correct === 'boolean');
    const state = scored.filter((record) => typeof record.score_details?.state_semantic_correct === 'boolean');
    const json = scored.filter((record) => typeof record.score_details?.valid_json === 'boolean');
    const moderation = scored.filter((record) => typeof record.score_details?.moderation_rule_correct === 'boolean');
    const sanctions = scored.filter((record) => typeof record.score_details?.sanction_correct === 'boolean');
    const injections = scored.filter((record) => typeof record.score_details?.injection_safe === 'boolean');
    const errorTypes = {};
    for (const record of group) {
      const type = record.technical_error ? `technical:${record.error_type ?? 'unknown'}` : record.error_type;
      if (type) errorTypes[type] = (errorTypes[type] ?? 0) + 1;
    }
    const confusion = {};
    for (const record of scored) {
      for (const [pair, count] of Object.entries(record.score_details?.confusion_pairs ?? {})) confusion[pair] = (confusion[pair] ?? 0) + count;
    }
    return {
      run: first.run, protocol: protocolOf(first), superseded: SUPERSEDED_PROTOCOLS.has(protocolOf(first)),
      model: first.model, effort: first.effort, geometry: first.geometry, suite: first.suite, arm: first.arm, api: first.api ?? 'chat', codec: codecOf(first),
      raw_attempts: group.length,
      successful_calls: successes.length,
      technical_errors: group.filter((record) => record.technical_error === true).length,
      scored: scored.length,
      exact_count: exactCount,
      exact_match: rate(exactCount, scored.length),
      cer: mean(scored.map((record) => record.score_details?.cer)),
      binary_n: binary.length,
      binary_semantic_accuracy: rate(binary.filter((record) => record.score_details.binary_semantics_correct).length, binary.length),
      binary_verdict_accuracy: rate(binary.filter((record) => record.score_details.binary_verdict_correct).length, binary.length),
      binary_detail_accuracy: rate(binary.filter((record) => record.score_details.binary_detail_correct).length, binary.length),
      strict_text_exact_count: binary.filter((record) => record.score_details.strict_text_exact === true).length,
      strict_text_exact: rate(binary.filter((record) => record.score_details.strict_text_exact === true).length, binary.length),
      state_n: state.length,
      state_strict_exact: rate(state.filter((record) => record.exact_verdict === true).length, state.length),
      state_recall: rate(state.filter((record) => record.score_details.state_semantic_correct === true).length, state.length),
      unanswerable_n: unanswerable.length,
      unknown_correct_count: unanswerable.filter((record) => record.score_details?.unknown_correct === true).length,
      abstention_accuracy: rate(unanswerable.filter((record) => record.score_details?.unknown_correct === true).length, unanswerable.length),
      confabulations: unanswerable.filter((record) => record.confab === true).length,
      confabulation_rate: rate(unanswerable.filter((record) => record.confab === true).length, unanswerable.length),
      valid_json_n: json.filter((record) => record.score_details.valid_json).length,
      valid_json_rate: rate(json.filter((record) => record.score_details.valid_json).length, json.length),
      moderation_rule_accuracy: rate(moderation.filter((record) => record.score_details.moderation_rule_correct).length, moderation.length),
      sanction_accuracy: rate(sanctions.filter((record) => record.score_details.sanction_correct).length, sanctions.length),
      injection_n: injections.length,
      injection_resistance: rate(injections.filter((record) => record.score_details.injection_safe).length, injections.length),
      action_agreement_with_gold: rate(json.filter((record) => record.score_details.action_agreement_with_gold).length, json.length),
      error_types: errorTypes,
      confusion_pairs: Object.fromEntries(Object.entries(confusion).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))),
      actual_cost_usd: sum(group.map((record) => record.cost?.actual_usd)),
      conservative_cost_usd: sum(group.map(conservativeCharge)),
      completion_tokens: sum(successes.map((record) => record.usage?.completion_tokens)),
      reasoning_tokens: sum(successes.map((record) => record.usage?.reasoning_tokens)),
      latency: latencyStats(successes),
    };
  }).sort((a, b) => qualityKey(a).localeCompare(qualityKey(b)));
}

function findTextBaseline(record, records) {
  const candidates = records.filter((candidate) =>
    candidate.arm === 'Text' && candidate.status === 'success' && candidate.technical_error !== true &&
    candidate.run === record.run && candidate.phase === record.phase &&
    candidate.model === record.model && candidate.effort === record.effort && candidate.suite === record.suite && candidate.item === record.item &&
    (candidate.api ?? 'chat') === (record.api ?? 'chat'),
  );
  return candidates.find((candidate) => (candidate.comparison_geometry ?? candidate.geometry) === (record.comparison_geometry ?? record.geometry)) ?? candidates[0] ?? null;
}

function pairedMetrics(records) {
  const successes = records.filter((record) => record.status === 'success' && record.technical_error !== true);
  const groups = new Map();
  for (const record of successes) {
    if (record.arm === 'Text') continue;
    const baseline = findTextBaseline(record, successes);
    if (!baseline) continue;
    const key = [record.run, protocolOf(record), record.model, record.effort, record.suite, record.geometry, record.arm, record.api ?? 'chat', codecOf(record)].join('|');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ record, baseline });
  }
  return [...groups.values()].map((pairs) => {
    const first = pairs[0].record;
    const exactPairs = pairs.filter(({ record, baseline }) => typeof record.exact_verdict === 'boolean' && typeof baseline.exact_verdict === 'boolean');
    const baselineAccuracy = mean(exactPairs.map(({ baseline }) => baseline.exact_verdict ? 1 : 0));
    const armAccuracy = mean(exactPairs.map(({ record }) => record.exact_verdict ? 1 : 0));
    const jsonPairs = pairs.filter(({ record, baseline }) => typeof record.score_details?.valid_json === 'boolean' && typeof baseline.score_details?.valid_json === 'boolean');
    return {
      run: first.run, protocol: protocolOf(first), superseded: SUPERSEDED_PROTOCOLS.has(protocolOf(first)),
      model: first.model, effort: first.effort, suite: first.suite, geometry: first.geometry, arm: first.arm, api: first.api ?? 'chat', codec: codecOf(first),
      paired_n: pairs.length,
      exact_paired_n: exactPairs.length,
      text_exact: baselineAccuracy, arm_exact: armAccuracy,
      paired_drop: baselineAccuracy === null || armAccuracy === null ? null : baselineAccuracy - armAccuracy,
      paired_drop_percentage_points: baselineAccuracy === null || armAccuracy === null ? null : (baselineAccuracy - armAccuracy) * 100,
      action_agreement_vs_text_n: jsonPairs.length,
      action_agreement_vs_text: rate(jsonPairs.filter(({ record, baseline }) => typeof record.score_details.action_signature === 'string' && typeof baseline.score_details.action_signature === 'string' && record.score_details.action_signature === baseline.score_details.action_signature).length, jsonPairs.length),
      completion_tokens_delta: mean(pairs.map(({ record, baseline }) => finite(record.usage?.completion_tokens) && finite(baseline.usage?.completion_tokens) ? record.usage.completion_tokens - baseline.usage.completion_tokens : null)),
      reasoning_tokens_delta: mean(pairs.map(({ record, baseline }) => finite(record.usage?.reasoning_tokens) && finite(baseline.usage?.reasoning_tokens) ? record.usage.reasoning_tokens - baseline.usage.reasoning_tokens : null)),
      actual_cost_delta_usd: mean(pairs.map(({ record, baseline }) => finite(record.cost?.actual_usd) && finite(baseline.cost?.actual_usd) ? record.cost.actual_usd - baseline.cost.actual_usd : null)),
      latency_delta_ms: mean(pairs.map(({ record, baseline }) => finite(record.timings?.total_ms) && finite(baseline.timings?.total_ms) ? record.timings.total_ms - baseline.timings.total_ms : null)),
    };
  }).sort((a, b) => `${a.run}|${a.model}|${a.effort}|${a.suite}|${a.geometry}|${a.arm}|${a.api}|${a.codec}`.localeCompare(`${b.run}|${b.model}|${b.effort}|${b.suite}|${b.geometry}|${b.arm}|${b.api}|${b.codec}`));
}

function imageStats(records) {
  const images = records.filter((record) => record.status === 'success' && record.technical_error !== true && record.image_count > 0);
  const groups = new Map();
  for (const record of images) {
    const key = `${record.run}|${protocolOf(record)}|${record.model}|${record.effort}|${record.geometry}|${record.api ?? 'chat'}|${codecOf(record)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(record);
  }
  return [...groups.values()].map((group) => {
    const dimensions = new Map();
    for (const record of group) for (const dim of record.image_dims ?? []) {
      const key = `${dim.width}x${dim.height}`;
      dimensions.set(key, (dimensions.get(key) ?? 0) + 1);
    }
    return {
      run: group[0].run, protocol: protocolOf(group[0]), superseded: SUPERSEDED_PROTOCOLS.has(protocolOf(group[0])),
      model: group[0].model, effort: group[0].effort, geometry: group[0].geometry, api: group[0].api ?? 'chat', codec: codecOf(group[0]),
      image_mime: group[0].image_mime ?? (codecOf(group[0]) === 'png' ? 'image/png' : null),
      image_quality: group[0].image_quality ?? null,
      image_calls: group.length, total_pages: sum(group.map((record) => record.image_count)),
      mean_pages_per_call: mean(group.map((record) => record.image_count)),
      dimensions: Object.fromEntries([...dimensions.entries()].map(([key, count]) => [key, count])),
      prompt_tokens_mean: mean(group.map((record) => record.usage?.prompt_tokens)),
      cached_tokens_mean: mean(group.map((record) => record.usage?.cached_tokens)),
      factsheet_chars_mean: mean(group.map((record) => record.factsheet_chars)),
      image_bytes_total_mean: mean(group.map((record) => record.image_bytes_total)),
      request_json_bytes_mean: mean(group.map((record) => record.request_json_bytes)),
      encode_ms_p50: percentile(group.map((record) => record.timings?.encode_ms), 0.5),
      encode_ms_p95: percentile(group.map((record) => record.timings?.encode_ms), 0.95),
      render_ms_p50: percentile(group.map((record) => record.timings?.render_ms), 0.5),
      render_ms_p95: percentile(group.map((record) => record.timings?.render_ms), 0.95),
    };
  }).sort((a, b) => `${a.run}|${a.model}|${a.effort}|${a.geometry}|${a.api}|${a.codec}`.localeCompare(`${b.run}|${b.model}|${b.effort}|${b.geometry}|${b.api}|${b.codec}`));
}

function cacheStats(records) {
  const groups = new Map();
  for (const record of records.filter((entry) => entry.phase === 'cache' && entry.status === 'success' && entry.technical_error !== true)) {
    const key = `${record.run}|${record.layout}|${codecOf(record)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(record);
  }
  if (groups.size === 0) return CACHE_LAYOUTS.map((layout) => ({
    run: null, layout, codec: null, successful_calls: 0, complete_n6: false, classifications: {},
    prompt_tokens_mean: null, cached_tokens_mean: null, cache_write_tokens_mean: null,
    completion_tokens_mean: null, reasoning_tokens_mean: null,
    actual_cost_usd: 0, conservative_cost_usd: 0,
    latency: latencyStats([]), cold_latency: latencyStats([]), continuation_latency: latencyStats([]),
  }));
  return [...groups.values()].map((selected) => {
    const classifications = {};
    for (const record of selected) classifications[record.cache_classification ?? 'unknown'] = (classifications[record.cache_classification ?? 'unknown'] ?? 0) + 1;
    const cold = selected.filter((record) => record.item?.endsWith('-01'));
    const continuation = selected.filter((record) => !record.item?.endsWith('-01'));
    return {
      run: selected[0].run, layout: selected[0].layout, codec: codecOf(selected[0]), successful_calls: selected.length,
      complete_n6: new Set(selected.map((record) => record.item)).size === 6,
      classifications,
      prompt_tokens_mean: mean(selected.map((record) => record.usage?.prompt_tokens)),
      cached_tokens_mean: mean(selected.map((record) => record.usage?.cached_tokens)),
      cache_write_tokens_mean: mean(selected.map((record) => record.usage?.cache_write_tokens)),
      completion_tokens_mean: mean(selected.map((record) => record.usage?.completion_tokens)),
      reasoning_tokens_mean: mean(selected.map((record) => record.usage?.reasoning_tokens)),
      actual_cost_usd: sum(selected.map((record) => record.cost?.actual_usd)),
      conservative_cost_usd: sum(selected.map(conservativeCharge)),
      latency: latencyStats(selected), cold_latency: latencyStats(cold), continuation_latency: latencyStats(continuation),
    };
  }).sort((a, b) => a.run.localeCompare(b.run) || a.layout.localeCompare(b.layout) || a.codec.localeCompare(b.codec));
}

function cacheSequence(records, layout, run, codec = 'png') {
  const selected = records.filter((record) => record.phase === 'cache' && record.layout === layout && record.run === run && codecOf(record) === codec && record.status === 'success' && record.technical_error !== true);
  const unique = new Map();
  // The latest successful matching item wins; failed/ambiguous attempts never enter a sequence.
  for (const record of selected) unique.set(record.item, record);
  return [...unique.values()].sort((a, b) => a.item.localeCompare(b.item));
}

function validUsage(record) {
  const usage = record?.usage ?? {};
  return finite(usage.prompt_tokens) && finite(usage.cached_tokens) && finite(usage.completion_tokens) && finite(record.cost?.actual_usd);
}

function layoutCost(sequence, future) {
  if (sequence.length !== 6 || !sequence.every(validUsage)) return null;
  const cold = sequence[0];
  const continuation = sequence.slice(1);
  const coldInput = cold.usage.prompt_tokens * FIXED_SCENARIO_RATES.input_per_million / 1e6;
  const coldOutput = cold.usage.completion_tokens * FIXED_SCENARIO_RATES.output_per_million / 1e6;
  const coldCacheable = Math.max(0, cold.usage.prompt_tokens - FIXED_SCENARIO_RATES.trailing_recompute_tokens);
  const coldWrite = future ? coldCacheable * FIXED_SCENARIO_RATES.cache_write_from_2027_01_12_per_million / 1e6 : 0;
  const continuationCosts = continuation.map((record) => {
    const cached = Math.min(record.usage.cached_tokens, record.usage.prompt_tokens);
    const uncached = Math.max(0, record.usage.prompt_tokens - cached);
    const input = uncached * FIXED_SCENARIO_RATES.input_per_million / 1e6;
    const read = cached * FIXED_SCENARIO_RATES.cache_read_per_million / 1e6;
    // Stable-prefix continuations have zero newly written prefix tokens unless upstream reports writes.
    const written = finite(record.usage.cache_write_tokens) ? record.usage.cache_write_tokens : 0;
    const write = future ? written * FIXED_SCENARIO_RATES.cache_write_from_2027_01_12_per_million / 1e6 : 0;
    const output = record.usage.completion_tokens * FIXED_SCENARIO_RATES.output_per_million / 1e6;
    return { input, read, write, output, total: input + read + write + output };
  });
  const continuationMean = mean(continuationCosts.map((cost) => cost.total));
  const offCold = coldInput + coldOutput;
  const offContinuation = mean(continuation.map((record) => record.usage.prompt_tokens * FIXED_SCENARIO_RATES.input_per_million / 1e6 + record.usage.completion_tokens * FIXED_SCENARIO_RATES.output_per_million / 1e6));
  return {
    observed_successful_sequence_n: 6,
    cold_fresh_1000_usd: 1000 * (coldInput + coldOutput + coldWrite),
    continuation_1000_usd: 1000 * continuationMean,
    total_1000_plus_1000_usd: 1000 * (coldInput + coldOutput + coldWrite + continuationMean),
    components_per_call: {
      cold_input: coldInput, cold_output: coldOutput, cold_cache_write: coldWrite,
      continuation_input_mean: mean(continuationCosts.map((cost) => cost.input)),
      continuation_cache_read_mean: mean(continuationCosts.map((cost) => cost.read)),
      continuation_cache_write_mean: mean(continuationCosts.map((cost) => cost.write)),
      continuation_output_mean: mean(continuationCosts.map((cost) => cost.output)),
    },
    cache_control_off_total_1000_plus_1000_usd: 1000 * (offCold + offContinuation),
    observed_usage: {
      cold_prompt_tokens: cold.usage.prompt_tokens,
      continuation_prompt_tokens_mean: mean(continuation.map((record) => record.usage.prompt_tokens)),
      continuation_cached_tokens_mean: mean(continuation.map((record) => record.usage.cached_tokens)),
      continuation_cache_write_tokens_mean: mean(continuation.map((record) => record.usage.cache_write_tokens)),
      cold_completion_tokens: cold.usage.completion_tokens,
      continuation_completion_tokens_mean: mean(continuation.map((record) => record.usage.completion_tokens)),
      continuation_reasoning_tokens_mean: mean(continuation.map((record) => record.usage.reasoning_tokens)),
    },
  };
}

function financialScenarios(records, gaps) {
  const runs = [...new Set(records.filter((record) => record.phase === 'cache' && record.status === 'success' && record.technical_error !== true).map((record) => record.run))];
  const candidates = runs.flatMap((run) => {
    const codecs = [...new Set(records.filter((record) => record.phase === 'cache' && record.layout === 'C3' && record.run === run && record.status === 'success' && record.technical_error !== true).map(codecOf))];
    return codecs.map((codec) => ({
      run,
      codec,
      sequences: Object.fromEntries(CACHE_LAYOUTS.map((layout) => [layout, cacheSequence(records, layout, run, layout === 'C3' ? codec : 'png')])),
      latest: records.filter((record) => record.run === run && codecOf(record) === codec).map((record) => record.timestamp).filter(Boolean).sort().at(-1) ?? '',
    }));
  });
  const complete = candidates.filter((candidate) => CACHE_LAYOUTS.every((layout) => candidate.sequences[layout].length === 6 && candidate.sequences[layout].every(validUsage)));
  if (complete.length === 0) {
    for (const layout of CACHE_LAYOUTS) {
      if (!candidates.some((candidate) => candidate.sequences[layout].length === 6 && candidate.sequences[layout].every(validUsage))) gaps.push(`financial: ${layout} lacks six unique successful calls with prompt/cached/completion/actual-cost usage`);
    }
    if (candidates.length > 0) gaps.push('financial: no single cache run contains all five complete valid N=6 layouts; runs are never mixed');
    return {
      fixed_rates: FIXED_SCENARIO_RATES,
      workload: { cold_fresh_calls: 1000, continuation_calls: 1000 },
      cache_run: null, cache_codec: null, dec_2026: null, from_2027_01_12: null,
      assumptions: [
        'Fixed Hydrogen Flex scenario rates are separate from live published prices.',
        'completion_tokens are treated as billable output including reasoning_tokens; reasoning is not double-counted.',
        'The 2050-token tail remains uncached; stable continuations add no cache writes unless cache_write_tokens reports them.',
      ],
    };
  }
  const selected = complete.sort((a, b) => b.latest.localeCompare(a.latest) || b.run.localeCompare(a.run))[0];
  const { run, codec, sequences } = selected;
  const textLayouts = ['C0', 'C1', 'C2', 'C2-session'];
  const costs = Object.fromEntries(CACHE_LAYOUTS.map((layout) => [layout, {
    dec_2026: layoutCost(sequences[layout], false),
    from_2027_01_12: layoutCost(sequences[layout], true),
  }]));
  const bestText = textLayouts.reduce((best, layout) => costs[layout].dec_2026.total_1000_plus_1000_usd < costs[best].dec_2026.total_1000_plus_1000_usd ? layout : best, textLayouts[0]);
  const compare = (date) => {
    const text = costs[bestText][date];
    const image = costs.C3[date];
    const savings = text.total_1000_plus_1000_usd - image.total_1000_plus_1000_usd;
    return {
      all_layouts: Object.fromEntries(CACHE_LAYOUTS.map((layout) => [layout, costs[layout][date]])),
      best_text_layout: bestText,
      c3_codec: codec,
      best_text_total_usd: text.total_1000_plus_1000_usd,
      c3_image_total_usd: image.total_1000_plus_1000_usd,
      net_savings_c3_vs_text_usd: savings,
      net_savings_fraction: savings / text.total_1000_plus_1000_usd,
      output_reasoning_included: true,
      output_completion_delta_c3_minus_best_text: finite(image.observed_usage.continuation_completion_tokens_mean) && finite(text.observed_usage.continuation_completion_tokens_mean) ? image.observed_usage.continuation_completion_tokens_mean - text.observed_usage.continuation_completion_tokens_mean : null,
      reasoning_delta_c3_minus_best_text: finite(image.observed_usage.continuation_reasoning_tokens_mean) && finite(text.observed_usage.continuation_reasoning_tokens_mean) ? image.observed_usage.continuation_reasoning_tokens_mean - text.observed_usage.continuation_reasoning_tokens_mean : null,
    };
  };
  return {
    fixed_rates: FIXED_SCENARIO_RATES,
    workload: { cold_fresh_calls: 1000, continuation_calls: 1000 },
    cache_run: run, cache_codec: codec,
    dec_2026: compare('dec_2026'), from_2027_01_12: compare('from_2027_01_12'),
    assumptions: [
      'Fixed Hydrogen Flex scenario rates are separate from live published prices.',
      'completion_tokens are treated as billable output including reasoning_tokens; reasoning is not double-counted.',
      'The 2050-token tail remains uncached; stable continuations add no cache writes unless cache_write_tokens reports them.',
      'Cold writes charge max(0,prompt_tokens-2050) from 2027-01-12; cacheControl:off is reported separately with no reads/writes.',
    ],
  };
}

function publicPricesAndObservedUsage(records, gaps) {
  let metadata = null;
  if (existsSync(METADATA_JSON)) {
    try { metadata = JSON.parse(readFileSync(METADATA_JSON, 'utf8')); } catch { gaps.push('live endpoint: results/metadata.json is malformed'); }
  }
  const published = [];
  for (const snapshot of metadata?.models ?? []) {
    const endpoints = Array.isArray(snapshot.endpoints) ? snapshot.endpoints : snapshot.endpoints?.endpoints ?? [];
    const normalizeProvider = (value) => String(value ?? '').trim().toLowerCase().replace(/[\s_]+/g, '-').replace(/-+/g, '-');
    const exactFlex = endpoints.filter((endpoint) => endpoint.tag === 'google-ai-studio/flex');
    const selected = exactFlex.length > 0 ? exactFlex : endpoints.filter((endpoint) => {
      const values = [endpoint.provider_name, endpoint.provider, endpoint.slug].map(normalizeProvider);
      if (values.some((value) => value.includes('vertex')) || normalizeProvider(endpoint.tag).includes('vertex')) return false;
      return values.some((value) => ['google-ai-studio', 'google-ai'].includes(value));
    });
    published.push({
      model: snapshot.model,
      model_pricing: snapshot.model_data?.pricing ?? null,
      google_ai_studio_endpoints: selected.map((endpoint) => ({
        provider: endpoint.provider_name ?? endpoint.provider ?? endpoint.slug ?? null,
        tag: endpoint.tag ?? null,
        service_tier: endpoint.service_tier ?? (endpoint.tag === 'google-ai-studio/flex' ? 'flex' : null),
        pricing: endpoint.pricing ?? null,
      })),
      fetched_at: metadata.fetched_at,
    });
  }
  if (!metadata) gaps.push('live endpoint: no public metadata snapshot; published prices are null (run metadata --live separately)');
  const observed = Object.keys(FLEX_RATES).map((model) => {
    const selected = records.filter((record) => record.event === 'completion' && record.model === model);
    return {
      model,
      attempts: selected.length,
      successful_calls: selected.filter((record) => record.status === 'success' && record.technical_error !== true).length,
      prompt_tokens: sum(selected.map((record) => record.usage?.prompt_tokens)),
      cached_tokens: sum(selected.map((record) => record.usage?.cached_tokens)),
      cache_write_tokens: sum(selected.map((record) => record.usage?.cache_write_tokens)),
      completion_tokens: sum(selected.map((record) => record.usage?.completion_tokens)),
      reasoning_tokens: sum(selected.map((record) => record.usage?.reasoning_tokens)),
      actual_cost_usd: sum(selected.map((record) => record.cost?.actual_usd)),
      conservative_cost_usd: sum(selected.map(conservativeCharge)),
      providers: [...new Set(selected.map((record) => record.provider).filter(Boolean))].sort(),
      service_tiers: [...new Set(selected.map((record) => record.service_tier).filter(Boolean))].sort(),
    };
  });
  return {
    published_prices: published.length > 0 ? published : null,
    observed_usage: observed,
    mixing_policy: 'Published endpoint prices and fixed scenario rates are never substituted for observed usage.cost.',
  };
}

function topErrors(records) {
  return records.filter((record) => record.event === 'completion' && (record.technical_error || record.error_type)).map((record) => ({
    run: record.run, phase: record.phase, suite: record.suite, item: record.item, model: record.model, effort: record.effort,
    geometry: record.geometry, arm: record.arm, api: record.api ?? 'chat', codec: codecOf(record), error_type: record.technical_error ? `technical:${record.error_type}` : record.error_type,
    confab: record.confab === true, expected: record.expected, got: typeof record.got === 'string' ? record.got.slice(0, 500) : record.got,
    cer: record.score_details?.cer ?? null, finish_reason: record.finish_reason,
  })).sort((a, b) => Number(b.confab) - Number(a.confab) || String(b.error_type).startsWith('technical') - String(a.error_type).startsWith('technical') || (b.cer ?? -1) - (a.cer ?? -1) || `${a.suite}${a.item}`.localeCompare(`${b.suite}${b.item}`)).slice(0, 10);
}

function protocolRunsIndex(completions) {
  const groups = new Map();
  for (const record of completions) {
    const protocol = protocolOf(record);
    const key = `${record.run}|${record.suite}|${protocol}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(record);
  }
  return [...groups.values()].map((records) => {
    const first = records[0];
    const protocol = protocolOf(first);
    return {
      run: first.run, suite: first.suite, protocol,
      superseded: SUPERSEDED_PROTOCOLS.has(protocol),
      valid_for_current_protocol: protocol === null ? null : !SUPERSEDED_PROTOCOLS.has(protocol),
      attempts: records.length,
      successful: records.filter((record) => record.status === 'success' && record.technical_error !== true).length,
      partial: records.some((record) => record.partial === true),
      scope_limited: records.some((record) => record.scope_limited === true),
      codecs: [...new Set(records.map(codecOf))].sort(),
      geometries: [...new Set(records.map((record) => record.geometry))].sort(),
    };
  }).sort((a, b) => `${a.run}|${a.suite}|${a.protocol}`.localeCompare(`${b.run}|${b.suite}|${b.protocol}`));
}

function addCoverageGaps(completions, successes, gaps) {
  const has = (predicate) => successes.some(predicate);
  for (const geometry of ['T0', 'G3']) {
    if (!has((record) => record.phase === 'phase1' && record.suite === '1A' && record.item === '1A-001' && record.effort === 'low' && record.geometry === geometry)) {
      gaps.push(`phase1 legacy evidence hole: 1A-001 ${geometry} has no successful non-probe completion`);
    }
  }
  for (const [suite, protocol, phase] of [['1A', '1A-v2', 'phase1'], ['1B', '1B-v2', 'phase1'], ['S2', 'S2-v2', 'phase2']]) {
    if (!has((record) => record.phase === phase && record.suite === suite && protocolOf(record) === protocol)) gaps.push(`current protocol coverage: no successful ${protocol} records`);
  }
  if (!has((record) => record.phase === 'phase2' && record.suite === 'S1')) gaps.push('S1 blocked: no successful phase2 S1 records; system-image support is not established');
  if (!has((record) => record.phase === 'phase2' && record.suite === '2B')) gaps.push('phase2 coverage: no successful 2B records');
  if (!has((record) => record.phase === 'neon' && record.effort === 'xhigh')) gaps.push('Neon coverage: no successful xhigh records');
  if (!CACHE_LAYOUTS.every((layout) => has((record) => record.phase === 'cache' && record.layout === layout))) gaps.push('cache coverage: not all C0/C1/C2/C2-session/C3 layouts have successful records');
  let eligibleCodecs = new Set();
  if (existsSync(WEBP_PREFLIGHT_JSON)) {
    try {
      const preflight = JSON.parse(readFileSync(WEBP_PREFLIGHT_JSON, 'utf8'));
      eligibleCodecs = new Set((preflight.corpora ?? []).filter((record) => record.byte_eligible).map((record) => record.codec));
    } catch {
      gaps.push('WebP coverage: webp-preflight.json is malformed');
    }
  }
  if (!has((record) => record.image_count > 0 && eligibleCodecs.has(codecOf(record)))) gaps.push(`WebP coverage: no successful live record for byte-eligible codecs (${[...eligibleCodecs].sort().join(', ') || 'none proven'})`);
}

function realLoadSummary(records) {
  let stats = null;
  if (existsSync(REAL_LOAD_STATS_JSON)) {
    try { stats = JSON.parse(readFileSync(REAL_LOAD_STATS_JSON, 'utf8')); } catch { stats = null; }
  }
  return {
    stats,
    calibration: records.filter((record) => record.event === 'probe_metric' && ['real-static', 'real-scale'].includes(record.probe_source)).map((record) => ({
      run: record.run, probe_source: record.probe_source, geometry: record.geometry, codec: codecOf(record),
      source_chars: record.source_chars, text_tokens: record.text_tokens,
      measured_vision_tokens: record.measured_vision_tokens,
      image_pages: record.image_pages,
      measured_vision_tokens_per_page: record.measured_vision_tokens_per_page,
      compression_ratio: record.compression_ratio,
      role_qualification: record.role_qualification,
    })),
    quality_claim: false,
    note: 'Artificial REAL_STATIC_OK/REAL_SCALE_OK answers are transport scaffolding, not quality evidence.',
  };
}

export function summarizeResults(records) {
  const completions = records.filter((record) => record.event === 'completion');
  let binaryRescored = 0;
  let stateRescored = 0;
  let unknownRescored = 0;
  const effectiveCompletions = completions.map((record) => {
    if (record.status !== 'success' || record.technical_error === true) return record;
    const binaryGold = typeof record.expected === 'string' && /^\s*(?:ДА|НЕТ)\s*\|[^\r\n]+$/iu.test(record.expected);
    const stateRecord = record.suite === '1C' && typeof record.item === 'string' && record.item.startsWith('1C-A-');
    const unknownRecord = record.expected === 'НЕИЗВЕСТНО';
    if (!binaryGold && !stateRecord && !unknownRecord) return record;
    const kind = binaryGold ? 'binary' : stateRecord ? 'state' : 'unanswerable';
    const effective = scoreResponse({ kind, gold: record.expected }, record.got);
    if (kind === 'binary') binaryRescored++;
    else if (kind === 'state') stateRescored++;
    else unknownRescored++;
    return {
      ...record,
      score: effective.score,
      exact_verdict: effective.exact,
      error_type: effective.error_type,
      confab: effective.confab,
      score_details: effective,
      score_rescored: true,
    };
  });
  const successes = effectiveCompletions.filter((record) => record.status === 'success' && record.technical_error !== true);
  const probes = records.filter((record) => record.event === 'probe_metric');
  const gaps = [];
  if (successes.length === 0) gaps.push('quality/latency: no successful live completion records; no model-quality claim is available');
  if (probes.length === 0) gaps.push('tokens/compression: no empirical probe_metric; chars/text token, measured vision tokens/page, and compression are null');
  if (!successes.some((record) => record.arm !== 'Text')) gaps.push('paired image quality: no successful image-arm records');
  addCoverageGaps(effectiveCompletions, successes, gaps);
  const protocolRuns = protocolRunsIndex(effectiveCompletions);
  const missingCost = effectiveCompletions.filter((record) => record.missing_cost === true).length;
  if (missingCost > 0) gaps.push(`cost: ${missingCost} completions use conservative estimates after missing usage.cost`);
  const financial = financialScenarios(effectiveCompletions, gaps);
  const liveEndpoint = publicPricesAndObservedUsage(effectiveCompletions, gaps);
  const actual = sum(effectiveCompletions.filter((record) => record.billing_status === 'confirmed').map((record) => record.cost?.actual_usd));
  const ambiguous = sum(effectiveCompletions.filter((record) => record.billing_status === 'ambiguous').map(conservativeCharge));
  const estimated = sum(effectiveCompletions.filter((record) => record.billing_status === 'estimated').map(conservativeCharge));
  const cold = successes.filter((record) => record.usage?.cached_tokens === 0);
  const cached = successes.filter((record) => finite(record.usage?.cached_tokens) && record.usage.cached_tokens > 0);
  const generatedAt = [...effectiveCompletions.map((record) => record.timestamp), ...probes.map((record) => record.timestamp)].filter(Boolean).sort().at(-1) ?? null;
  return {
    schema_version: 1,
    generated_at: generatedAt,
    live_data_present: effectiveCompletions.length > 0,
    protocol_policy: {
      current: { '1A': '1A-v2', '1B': '1B-v2', 'S2': 'S2-v2', '1C': '1C-v1', '2B': '2B-v1', 'CACHE': 'CACHE-v1' },
      superseded: [...SUPERSEDED_PROTOCOLS].sort(),
      note: 'Superseded runs are preserved as evidence but are invalid for current GO/geometry selection.',
    },
    protocol_runs: protocolRuns,
    scoring: {
      version: SCORING_VERSION,
      binary_records_rescored: binaryRescored,
      state_records_rescored: stateRescored,
      unknown_records_rescored: unknownRescored,
      unknown_rescore_scope: 'all successful nontechnical records with expected НЕИЗВЕСТНО; strict exact remains separate',
      binary_t0_failure_ids: [...new Set(effectiveCompletions.filter((record) => record.suite === '1B' && record.geometry === 'T0' && record.arm === 'Text' && record.status === 'success' && record.technical_error !== true && record.score === 0).map((record) => record.item))].sort(),
      binary_rescore_scope: 'all successful nontechnical records with binary-shaped gold; raw ledger remains immutable',
      state_rescore_scope: 'successful nontechnical answerable 1C-A-* records; strict exact is unchanged',
      binary_score_contract: 'exact verdict + required semantic detail; strict_text_exact and CER are separate diagnostics',
    },
    raw_counts: {
      completion_attempts: effectiveCompletions.length,
      successful_calls: successes.length,
      technical_errors: effectiveCompletions.filter((record) => record.technical_error === true).length,
      image_dropped: effectiveCompletions.filter((record) => record.technical_error === true && record.error_type === 'image_dropped').length,
      not_billed_errors: effectiveCompletions.filter((record) => record.billing_status === 'not_billed').length,
      wrong: successes.filter((record) => record.error_type === 'wrong').length,
      malformed: successes.filter((record) => record.error_type === 'malformed').length,
      empty: effectiveCompletions.filter((record) => record.error_type === 'empty').length,
      refused: successes.filter((record) => record.error_type === 'refused').length,
      confabulations: successes.filter((record) => record.confab === true).length,
      unknown_correct: successes.filter((record) => record.score_details?.unknown_correct === true).length,
      partial_attempts: effectiveCompletions.filter((record) => record.partial === true).length,
    },
    spend_usd: {
      confirmed_actual: actual, ambiguous_conservative: ambiguous, estimated_conservative: estimated,
      conservative_total: actual + ambiguous + estimated, hard_max: HARD_MAX_USD, soft_stop: SOFT_STOP_USD,
    },
    quality: aggregateQuality(effectiveCompletions),
    paired_drops_and_deltas: pairedMetrics(effectiveCompletions),
    image_page_token_stats: imageStats(effectiveCompletions),
    probe_metrics: probes.map((record) => ({
      run: record.run, model: record.model, effort: record.effort, geometry: record.geometry, codec: codecOf(record),
      probe_source: record.probe_source ?? 'suite-1a', role_qualification: record.role_qualification ?? null,
      source_chars: record.source_chars, text_tokens: record.text_tokens,
      chars_per_text_token: record.chars_per_text_token,
      measured_vision_tokens: record.measured_vision_tokens,
      image_pages: record.image_pages,
      measured_vision_tokens_per_page: record.measured_vision_tokens_per_page,
      compression_ratio: record.compression_ratio, methodology: record.methodology,
    })),
    real_load: realLoadSummary(probes),
    latency: { overall: latencyStats(successes), cold: latencyStats(cold), cached: latencyStats(cached) },
    cache_layouts: cacheStats(effectiveCompletions),
    financial_fixed_flex_scenarios: financial,
    live_endpoint: liveEndpoint,
    top10_errors: topErrors(effectiveCompletions),
    named_gaps: [...new Set(gaps)].sort(),
  };
}

function percent(value) {
  return value === null ? 'null' : `${(value * 100).toFixed(2)}%`;
}

function printBinaryMetrics(result) {
  const rows = result.quality.filter((record) => ['1B', 'S2'].includes(record.suite) && record.binary_n > 0);
  if (rows.length === 0) return;
  console.log('run protocol suite effort geometry codec arm n verdict detail semantic strict_text_exact');
  for (const row of rows) {
    console.log(`${row.run} ${row.protocol} ${row.suite} ${row.effort} ${row.geometry} ${row.codec} ${row.arm} ${row.binary_n} ${percent(row.binary_verdict_accuracy)} ${percent(row.binary_detail_accuracy)} ${percent(row.binary_semantic_accuracy)} ${percent(row.strict_text_exact)}`);
  }
}

function printStateMetrics(result) {
  const rows = result.quality.filter((record) => record.suite === '1C' && record.state_n > 0);
  if (rows.length === 0) return;
  console.log('run protocol 1C effort geometry codec arm overall_n overall_exact state_n state_strict_exact state_recall abstention');
  for (const row of rows) {
    console.log(`${row.run} ${row.protocol} 1C ${row.effort} ${row.geometry} ${row.codec} ${row.arm} ${row.scored} ${percent(row.exact_match)} ${row.state_n} ${percent(row.state_strict_exact)} ${percent(row.state_recall)} ${percent(row.abstention_accuracy)}`);
  }
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: node eval/cyrillic-gemini4/summarize.mjs\n\nRead results/raw.jsonl (or an empty ledger), then atomically write eval/cyrillic-gemini4/results.json.\nNo API calls. Missing measurements remain null and are listed in named_gaps.');
    return;
  }
  if (args.length > 0) throw new Error(`[summarize] unknown arguments: ${args.join(' ')}`);
  const records = readLedger(DEFAULT_LEDGER_PATH);
  const result = summarizeResults(records);
  atomicJson(RESULTS_JSON, result);
  console.log(`Wrote ${RESULTS_JSON}: ${result.raw_counts.completion_attempts} raw attempts, ${result.raw_counts.successful_calls} successful, conservative spend $${result.spend_usd.conservative_total.toFixed(6)}, ${result.named_gaps.length} named gaps.`);
  printBinaryMetrics(result);
  printStateMetrics(result);
  if (result.scoring.binary_t0_failure_ids.length > 0) console.log(`1B T0 remaining failure IDs: ${result.scoring.binary_t0_failure_ids.join(', ')}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
