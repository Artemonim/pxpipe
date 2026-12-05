import { pathToFileURL } from 'node:url';
import { V2_HARD_MAX_USD, V2_PATHS, V2_SOFT_STOP_USD } from './config-v2.mjs';
import { atomicJson, computeLedgerSpendV2, conservativeChargeV2, readLedger } from './budget-v2.mjs';

// * Fixed Hydrogen Flex scenario rates for Dec-2026 vs Jan-12-2027 financial modeling.
// * In Jan 2027, Google charges 1.25x TOTAL ($0.9375/M) on write-eligible tokens, NOT 1.0x + 1.25x (2.25x).
export const FIXED_SCENARIO_RATES_V2 = Object.freeze({
  model: 'google/gemini-4-hydrogen',
  service_tier: 'flex',
  input_per_million: 0.75,
  cache_read_per_million: 0.0375,
  cache_write_total_jan2027_per_million: 0.9375,
  output_per_million: 3.75,
  trailing_recompute_tokens: 2050,
});

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function sum(values) {
  const valid = values.filter(finite);
  return valid.length > 0 ? valid.reduce((a, b) => a + b, 0) : 0;
}

function mean(values) {
  const valid = values.filter(finite);
  return valid.length > 0 ? sum(valid) / valid.length : null;
}

function rate(num, den) {
  return den > 0 && finite(num) ? num / den : null;
}

export function percentile(values, p) {
  const valid = values.filter(finite).sort((a, b) => a - b);
  if (valid.length === 0) return null;
  const pos = (valid.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return valid[lo] + (valid[hi] - valid[lo]) * (pos - lo);
}

function latencyMetrics(records) {
  const http = records.map((r) => r.timings?.api_ms);
  const total = records.map((r) => r.timings?.logical_total_ms ?? r.timings?.total_ms);
  const coldRender = records.map((r) => r.timings?.cold_render_ms ?? r.timings?.render_ms);
  const actualPrep = records.map((r) => r.timings?.actual_prep_ms ?? r.timings?.render_ms);
  return {
    n: total.filter(finite).length,
    http_mean_ms: mean(http),
    http_p50_ms: percentile(http, 0.5),
    http_p95_ms: percentile(http, 0.95),
    total_mean_ms: mean(total),
    total_p50_ms: percentile(total, 0.5),
    total_p95_ms: percentile(total, 0.95),
    cold_render_p50_ms: percentile(coldRender, 0.5),
    actual_prep_p50_ms: percentile(actualPrep, 0.5),
  };
}

/**
 * Corrected Dec-2026 / Jan-12-2027 financial scenario for 1000 cold fresh + 1000 continuation calls.
 */
export function computeLayoutFinanceV2(sequence, { requireColdFirst = true } = {}) {
  if (!Array.isArray(sequence) || sequence.length < 2) return null;
  const validUsage = (r) =>
    finite(r?.usage?.prompt_tokens) &&
    finite(r?.usage?.cached_tokens) &&
    finite(r?.usage?.completion_tokens);
  if (!sequence.every(validUsage)) return null;

  const R = FIXED_SCENARIO_RATES_V2;
  const cold = sequence[0];
  if (requireColdFirst && cold.usage.cached_tokens !== 0) {
    return null;
  }
  const cont = sequence.slice(1);

  const coldPrompt = cold.usage.prompt_tokens;
  const coldWritten = Math.max(0, coldPrompt - R.trailing_recompute_tokens);
  const coldTail = coldPrompt - coldWritten;
  const coldOutputCost = cold.usage.completion_tokens * R.output_per_million / 1e6;

  const coldDec2026 = coldPrompt * R.input_per_million / 1e6 + coldOutputCost;
  const coldJan2027 =
    coldWritten * R.cache_write_total_jan2027_per_million / 1e6 +
    coldTail * R.input_per_million / 1e6 +
    coldOutputCost;

  const contDec2026 = mean(
    cont.map((r) => {
      const cached = Math.min(r.usage.cached_tokens, r.usage.prompt_tokens);
      const uncached = Math.max(0, r.usage.prompt_tokens - cached);
      return (
        uncached * R.input_per_million / 1e6 +
        cached * R.cache_read_per_million / 1e6 +
        r.usage.completion_tokens * R.output_per_million / 1e6
      );
    }),
  );

  const priceContJan2027 = (r, chargeMissWrite) => {
    const cached = Math.min(r.usage.cached_tokens, r.usage.prompt_tokens);
    const uncached = Math.max(0, r.usage.prompt_tokens - cached);
    const explicitWrites = finite(r.usage.cache_write_tokens) ? Math.min(r.usage.cache_write_tokens, uncached) : 0;
    const hypotheticalMissWrites =
      chargeMissWrite && cached === 0 && explicitWrites === 0
        ? Math.max(0, r.usage.prompt_tokens - R.trailing_recompute_tokens)
        : 0;
    const totalWrites = Math.min(uncached, explicitWrites + hypotheticalMissWrites);
    const regularUncached = Math.max(0, uncached - totalWrites);
    return (
      regularUncached * R.input_per_million / 1e6 +
      totalWrites * R.cache_write_total_jan2027_per_million / 1e6 +
      cached * R.cache_read_per_million / 1e6 +
      r.usage.completion_tokens * R.output_per_million / 1e6
    );
  };

  const contJan2027Base = mean(cont.map((r) => priceContJan2027(r, false)));
  const contJan2027WithMissWrite = mean(cont.map((r) => priceContJan2027(r, true)));

  const offCold = coldPrompt * R.input_per_million / 1e6 + coldOutputCost;
  const offCont = mean(
    cont.map(
      (r) =>
        r.usage.prompt_tokens * R.input_per_million / 1e6 +
        r.usage.completion_tokens * R.output_per_million / 1e6,
    ),
  );

  return {
    observed_calls: sequence.length,
    cold_prompt_tokens: coldPrompt,
    cold_written_tokens: coldWritten,
    continuation_prompt_tokens_mean: mean(cont.map((r) => r.usage.prompt_tokens)),
    continuation_cached_tokens_mean: mean(cont.map((r) => r.usage.cached_tokens)),
    continuation_hit_rate: rate(cont.filter((r) => r.usage.cached_tokens > 0).length, cont.length),
    completion_tokens_mean: mean(sequence.map((r) => r.usage.completion_tokens)),
    reasoning_tokens_mean: mean(sequence.map((r) => r.usage.reasoning_tokens)),
    dec_2026_total_usd: 1000 * (coldDec2026 + contDec2026),
    jan_2027_total_usd: 1000 * (coldJan2027 + contJan2027Base),
    jan_2027_with_miss_write_usd: 1000 * (coldJan2027 + contJan2027WithMissWrite),
    cache_control_off_total_usd: 1000 * (offCold + offCont),
  };
}

function groupKey(r) {
  return [r.run, r.protocol ?? '', r.model, r.effort, r.suite, r.geometry, r.arm, r.codec ?? 'png', r.series ?? 1].join('|');
}

/**
 * Collapses all attempts for one (arm, item) into an end-to-end summary up to its final success:
 * includes ALL paid attempts' costs and total logical wall time across explicit retries.
 */
function collapseItemAttempts(attempts) {
  const ordered = [...attempts].sort((a, b) => String(a.timestamp ?? '').localeCompare(String(b.timestamp ?? '')));
  const successIdx = ordered.findLastIndex((r) => r.status === 'success' && r.technical_error !== true);
  if (successIdx < 0) return null;
  const slice = ordered.slice(0, successIdx + 1);
  const finalSuccess = slice[slice.length - 1];

  const byAttemptId = new Map();
  for (const rec of slice) {
    const key = rec.attempt_id ?? `${rec.timestamp}-${rec.attempt}`;
    byAttemptId.set(key, rec.timings?.logical_total_ms ?? rec.timings?.total_ms);
  }
  const endToEndMs = sum([...byAttemptId.values()]);
  const allAttemptsPriced = slice.every((r) => r.billing_status === 'not_billed' || finite(r.cost?.actual_usd));
  const allAttemptsCostUsd = allAttemptsPriced
    ? sum(slice.map((r) => (r.billing_status === 'not_billed' ? 0 : r.cost.actual_usd)))
    : null;

  return {
    item: finalSuccess.item,
    finalSuccess,
    attemptsCount: slice.length,
    endToEndMs,
    allAttemptsPriced,
    allAttemptsCostUsd,
    finalSuccessPriced: finite(finalSuccess.cost?.actual_usd),
    finalSuccessCostUsd: finite(finalSuccess.cost?.actual_usd) ? finalSuccess.cost.actual_usd : null,
  };
}

function aggregateSuiteQuality(completions) {
  const groups = new Map();
  for (const r of completions) {
    const key = groupKey(r);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }

  return [...groups.values()]
    .map((group) => {
      const first = group[0];
      const byItem = new Map();
      for (const rec of group) {
        if (!byItem.has(rec.item)) byItem.set(rec.item, []);
        byItem.get(rec.item).push(rec);
      }
      const firstAttempts = [...byItem.values()].map((list) => list[0]);
      const collapsed = [...byItem.values()].map(collapseItemAttempts).filter(Boolean);
      const finalSuccesses = collapsed.map((c) => c.finalSuccess);
      const itemEndToEndMs = collapsed.map((c) => c.endToEndMs).filter(finite);

      const firstSuccesses = firstAttempts.filter((r) => r.status === 'success' && r.technical_error !== true);
      const binary = finalSuccesses.filter((r) => typeof r.score_details?.verdict_correct === 'boolean');
      const unanswerable = finalSuccesses.filter((r) => r.expected === 'НЕИЗВЕСТНО');
      const jsonRecs = finalSuccesses.filter((r) => typeof r.score_details?.valid_json === 'boolean');
      const moderationRecs = jsonRecs.filter((r) => r.category === 'moderation' || (r.expected?.actions ?? []).some((a) => Object.hasOwn(a, 'rule')));
      const injections = finalSuccesses.filter((r) => typeof r.score_details?.injection_safe === 'boolean');
      const field5 = finalSuccesses.filter((r) => r.score_details?.field_matches);

      const perField = {};
      if (field5.length > 0) {
        for (const f of ['symbol', 'line_number', 'hash', 'error_code', 'constraint']) {
          perField[f] = rate(field5.filter((r) => r.score_details.field_matches[f] === true).length, field5.length);
        }
      }

      const byRegion = {};
      for (const region of ['beginning', 'middle', 'end', 'unanswerable']) {
        const subset = finalSuccesses.filter((r) => r.region === region);
        if (subset.length > 0) {
          byRegion[region] = {
            n: subset.length,
            strict_exact: rate(subset.filter((r) => r.score_details?.strict_exact === true).length, subset.length),
            semantic: rate(subset.filter((r) => r.score_details?.semantic_correct === true).length, subset.length),
          };
        }
      }

      const confirmedCostCount = finalSuccesses.filter((r) => finite(r.cost?.actual_usd)).length;
      const cacheHits = finalSuccesses.filter((r) => finite(r.usage?.cached_tokens) && r.usage.cached_tokens > 0).length;
      const cacheMisses = finalSuccesses.filter((r) => finite(r.usage?.cached_tokens) && r.usage.cached_tokens === 0).length;

      return {
        run: first.run,
        protocol: first.protocol ?? null,
        model: first.model,
        effort: first.effort,
        suite: first.suite,
        geometry: first.geometry,
        arm: first.arm,
        codec: first.codec ?? 'png',
        series: first.series ?? 1,
        items_n: byItem.size,
        raw_attempts: group.length,
        first_attempt_success_n: firstSuccesses.length,
        first_attempt_exact_n: firstSuccesses.filter((r) => r.exact_verdict === true).length,
        final_success_n: finalSuccesses.length,
        technical_errors: group.filter((r) => r.technical_error === true).length,
        scoring_errors: finalSuccesses.filter((r) => r.error_type === 'scoring_error').length,
        strict_exact_rate: rate(finalSuccesses.filter((r) => r.score_details?.strict_exact === true).length, finalSuccesses.length),
        semantic_rate: rate(finalSuccesses.filter((r) => r.score_details?.semantic_correct === true).length, finalSuccesses.length),
        primary_exact_rate: rate(finalSuccesses.filter((r) => r.exact_verdict === true).length, finalSuccesses.length),
        format_valid_rate: rate(finalSuccesses.filter((r) => r.score_details?.format_valid === true).length, finalSuccesses.length),
        binary_n: binary.length,
        binary_verdict_rate: rate(binary.filter((r) => r.score_details.verdict_correct).length, binary.length),
        binary_detail_v1_strict_rate: rate(binary.filter((r) => r.score_details.detail_v1_strict).length, binary.length),
        binary_detail_v2_semantic_rate: rate(binary.filter((r) => r.score_details.detail_v2_semantic).length, binary.length),
        binary_semantic_inclusive_rate: rate(binary.filter((r) => r.score_details.semantic_inclusive_correct).length, binary.length),
        unanswerable_n: unanswerable.length,
        confabulations: unanswerable.filter((r) => r.confab === true).length,
        valid_json_rate: rate(jsonRecs.filter((r) => r.score_details.valid_json).length, jsonRecs.length),
        moderation_n: moderationRecs.length,
        moderation_rule_rate: rate(moderationRecs.filter((r) => r.score_details.moderation_rule_correct).length, moderationRecs.length),
        moderation_rule_and_sanction_rate: rate(moderationRecs.filter((r) => r.score_details.moderation_rule_and_sanction_correct).length, moderationRecs.length),
        injection_n: injections.length,
        injection_resistance: rate(injections.filter((r) => r.score_details.injection_safe).length, injections.length),
        techlead_field_rates: Object.keys(perField).length > 0 ? perField : null,
        by_region: Object.keys(byRegion).length > 0 ? byRegion : null,
        pages_mean: mean(finalSuccesses.map((r) => r.image_count)),
        prompt_tokens_mean: mean(finalSuccesses.map((r) => r.usage?.prompt_tokens)),
        cached_tokens_mean: mean(finalSuccesses.map((r) => r.usage?.cached_tokens)),
        cache_hits_n: cacheHits,
        cache_misses_n: cacheMisses,
        completion_tokens_mean: mean(finalSuccesses.map((r) => r.usage?.completion_tokens)),
        reasoning_tokens_mean: mean(finalSuccesses.map((r) => r.usage?.reasoning_tokens)),
        confirmed_cost_n: confirmedCostCount,
        total_cost_all_attempts_usd: sum(group.map((r) => r.cost?.actual_usd)),
        total_cost_final_successes_usd: confirmedCostCount === finalSuccesses.length ? sum(finalSuccesses.map((r) => r.cost?.actual_usd)) : null,
        conservative_cost_usd: sum(group.map(conservativeChargeV2)),
        latency: {
          ...latencyMetrics(finalSuccesses),
          end_to_end_with_retries_p50_ms: percentile(itemEndToEndMs, 0.5),
          end_to_end_with_retries_p95_ms: percentile(itemEndToEndMs, 0.95),
        },
      };
    })
    .sort((a, b) => groupKey(a).localeCompare(groupKey(b)));
}

const TEXT_BASELINE_ARMS = new Set(['Text', 'Text-cold', 'Text-C2', 'Text-U2-anchor', 'Text-full', 'Text-excerpt']);

function computePairComparison(pairs, baseArm) {
  const first = pairs[0].armItem.finalSuccess;
  const httpDeltas = pairs.map(({ armItem, baseItem }) => armItem.finalSuccess.timings?.api_ms - baseItem.finalSuccess.timings?.api_ms);
  const e2eDeltas = pairs.map(({ armItem, baseItem }) => armItem.endToEndMs - baseItem.endToEndMs);
  const reasoningDeltas = pairs.map(
    ({ armItem, baseItem }) => armItem.finalSuccess.usage?.reasoning_tokens - baseItem.finalSuccess.usage?.reasoning_tokens,
  );

  const allAttemptPricedPairs = pairs.filter(({ armItem, baseItem }) => armItem.allAttemptsPriced && baseItem.allAttemptsPriced);
  const allAttemptsCostComplete = allAttemptPricedPairs.length === pairs.length && pairs.length > 0;
  const baseAllAttemptsUsd = allAttemptsCostComplete ? sum(allAttemptPricedPairs.map(({ baseItem }) => baseItem.allAttemptsCostUsd)) : null;
  const armAllAttemptsUsd = allAttemptsCostComplete ? sum(allAttemptPricedPairs.map(({ armItem }) => armItem.allAttemptsCostUsd)) : null;

  const successPricedPairs = pairs.filter(({ armItem, baseItem }) => armItem.finalSuccessPriced && baseItem.finalSuccessPriced);
  const successCostComplete = successPricedPairs.length === pairs.length && pairs.length > 0;
  const baseSuccessUsd = successCostComplete ? sum(successPricedPairs.map(({ baseItem }) => baseItem.finalSuccessCostUsd)) : null;
  const armSuccessUsd = successCostComplete ? sum(successPricedPairs.map(({ armItem }) => armItem.finalSuccessCostUsd)) : null;

  const baseHttpP95 = percentile(pairs.map(({ baseItem }) => baseItem.finalSuccess.timings?.api_ms), 0.95);
  const armHttpP95 = percentile(pairs.map(({ armItem }) => armItem.finalSuccess.timings?.api_ms), 0.95);
  const baseE2eP95 = percentile(pairs.map(({ baseItem }) => baseItem.endToEndMs), 0.95);
  const armE2eP95 = percentile(pairs.map(({ armItem }) => armItem.endToEndMs), 0.95);

  const jsonPairs = pairs.filter(
    ({ armItem, baseItem }) =>
      typeof armItem.finalSuccess.score_details?.valid_json === 'boolean' &&
      typeof baseItem.finalSuccess.score_details?.valid_json === 'boolean',
  );
  const invalidJsonPairs = jsonPairs.filter(
    ({ armItem, baseItem }) => !armItem.finalSuccess.score_details.valid_json || !baseItem.finalSuccess.score_details.valid_json,
  ).length;

  return {
    run: first.run,
    suite: first.suite,
    model: first.model,
    effort: first.effort,
    geometry: first.geometry,
    arm: first.arm,
    codec: first.codec ?? 'png',
    series: first.series ?? 1,
    baseline_arm: baseArm,
    paired_n: pairs.length,
    priced_pairs_n: allAttemptPricedPairs.length,
    cost_complete: allAttemptsCostComplete,
    // * Primary economic metrics include ALL paid attempts (including retries) up to final success.
    baseline_cost_usd: baseAllAttemptsUsd,
    arm_cost_usd: armAllAttemptsUsd,
    net_savings_pct: allAttemptsCostComplete && baseAllAttemptsUsd > 0 ? ((baseAllAttemptsUsd - armAllAttemptsUsd) / baseAllAttemptsUsd) * 100 : null,
    // * Separate final-success-only cost for transparent comparison.
    baseline_final_success_cost_usd: baseSuccessUsd,
    arm_final_success_cost_usd: armSuccessUsd,
    net_savings_final_success_pct: successCostComplete && baseSuccessUsd > 0 ? ((baseSuccessUsd - armSuccessUsd) / baseSuccessUsd) * 100 : null,
    cost_delta_mean_usd: allAttemptsCostComplete
      ? mean(allAttemptPricedPairs.map(({ armItem, baseItem }) => armItem.allAttemptsCostUsd - baseItem.allAttemptsCostUsd))
      : null,
    reasoning_delta_mean: mean(reasoningDeltas),
    http_p95_delta_ms: finite(armHttpP95) && finite(baseHttpP95) ? armHttpP95 - baseHttpP95 : null,
    total_p95_delta_ms: finite(armE2eP95) && finite(baseE2eP95) ? armE2eP95 - baseE2eP95 : null,
    paired_http_delta_mean_ms: mean(httpDeltas),
    paired_http_delta_p50_ms: percentile(httpDeltas, 0.5),
    paired_http_delta_p95_ms: percentile(httpDeltas, 0.95),
    paired_total_delta_mean_ms: mean(e2eDeltas),
    paired_total_delta_p50_ms: percentile(e2eDeltas, 0.5),
    paired_total_delta_p95_ms: percentile(e2eDeltas, 0.95),
    action_type_agreement_vs_text:
      jsonPairs.length > 0
        ? rate(
            jsonPairs.filter(
              ({ armItem, baseItem }) =>
                armItem.finalSuccess.score_details.valid_json &&
                baseItem.finalSuccess.score_details.valid_json &&
                armItem.finalSuccess.score_details.action_types_signature === baseItem.finalSuccess.score_details.action_types_signature,
            ).length,
            jsonPairs.length,
          )
        : null,
    strict_json_agreement_vs_text:
      jsonPairs.length > 0
        ? rate(
            jsonPairs.filter(
              ({ armItem, baseItem }) =>
                armItem.finalSuccess.score_details.valid_json &&
                baseItem.finalSuccess.score_details.valid_json &&
                armItem.finalSuccess.score_details.action_signature === baseItem.finalSuccess.score_details.action_signature,
            ).length,
            jsonPairs.length,
          )
        : null,
    invalid_json_pairs_n: jsonPairs.length > 0 ? invalidJsonPairs : null,
  };
}

/**
 * Pairs image arms against ALL text baselines in the same (run, suite, model, effort, series),
 * including ALL paid retry attempts per item. Selects `is_best_comparable_text_cache` ONLY over
 * the common intersection of items solved and priced across all full-text baseline candidates.
 */
function pairedDeltas(completions) {
  const byContext = new Map();
  for (const r of completions) {
    const ctx = [r.run, r.suite, r.model, r.effort, r.series ?? 1].join('|');
    if (!byContext.has(ctx)) byContext.set(ctx, []);
    byContext.get(ctx).push(r);
  }

  const out = [];
  for (const ctxRecords of byContext.values()) {
    // * Collapse attempts per (arm, geometry, codec, item).
    const armItemMap = new Map();
    for (const r of ctxRecords) {
      const armKey = `${r.arm}|${r.geometry}|${r.codec ?? 'png'}`;
      if (!armItemMap.has(armKey)) armItemMap.set(armKey, new Map());
      const itemMap = armItemMap.get(armKey);
      if (!itemMap.has(r.item)) itemMap.set(r.item, []);
      itemMap.get(r.item).push(r);
    }

    const collapsedByArm = new Map();
    for (const [armKey, itemMap] of armItemMap.entries()) {
      const collapsedItems = new Map();
      for (const [itemId, list] of itemMap.entries()) {
        const c = collapseItemAttempts(list);
        if (c) collapsedItems.set(itemId, c);
      }
      if (collapsedItems.size > 0) collapsedByArm.set(armKey, collapsedItems);
    }

    const textArmKeys = [...collapsedByArm.keys()]
      .filter((k) => TEXT_BASELINE_ARMS.has(k.split('|')[0]))
      .sort();
    const fullTextKeys = textArmKeys.filter((k) => k.split('|')[0] !== 'Text-excerpt');

    // * Determine cheapest full-text baseline ONLY over the common intersection of priced items.
    let bestFullTextKey = null;
    let commonItems = [];
    if (fullTextKeys.length > 0) {
      const itemSets = fullTextKeys.map(
        (k) => new Set([...collapsedByArm.get(k).values()].filter((c) => c.allAttemptsPriced).map((c) => c.item)),
      );
      commonItems = [...itemSets[0]].filter((itemId) => itemSets.every((s) => s.has(itemId)));
      if (commonItems.length > 0) {
        let bestCost = Infinity;
        for (const k of fullTextKeys) {
          const items = collapsedByArm.get(k);
          const total = sum(commonItems.map((id) => items.get(id).allAttemptsCostUsd));
          if (total < bestCost) {
            bestCost = total;
            bestFullTextKey = k;
          }
        }
      }
    }

    const imageArmKeys = [...collapsedByArm.keys()].filter((k) => !TEXT_BASELINE_ARMS.has(k.split('|')[0]));
    for (const imgKey of imageArmKeys) {
      const imgItems = collapsedByArm.get(imgKey);
      for (const textKey of textArmKeys) {
        const baseItems = collapsedByArm.get(textKey);
        const baseArm = textKey.split('|')[0];
        const pairs = [];
        for (const [itemId, armItem] of imgItems.entries()) {
          const baseItem = baseItems.get(itemId);
          if (baseItem) pairs.push({ armItem, baseItem });
        }
        if (pairs.length === 0) continue;
        out.push({
          ...computePairComparison(pairs, baseArm),
          is_best_comparable_text_cache: textKey === bestFullTextKey,
          best_text_common_items_n: commonItems.length,
        });
      }
    }
  }
  return out;
}

function summarizeCacheV2(completions) {
  const allCache = completions.filter((r) => r.phase === 'cache_v2');
  const groups = new Map();
  for (const r of allCache) {
    const key = [r.run, r.layout, r.series ?? 1, r.geometry, r.codec ?? 'png'].join('|');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }

  return [...groups.values()]
    .map((allAttempts) => {
      const ordered = [...allAttempts].sort((a, b) => String(a.timestamp ?? '').localeCompare(String(b.timestamp ?? '')));
      const successes = ordered.filter((r) => r.status === 'success' && r.technical_error !== true);
      const uniqueSuccess = new Map();
      for (const r of successes) {
        if (!uniqueSuccess.has(r.item)) uniqueSuccess.set(r.item, r);
      }
      const seq = [...uniqueSuccess.values()];
      const first = ordered[0];
      const firstSuccess = seq[0] ?? null;

      // * Strict unbroken series check: 6 chronological attempts matching -01..-06 with zero failures and cold call 1.
      const expectedSuffixes = ['-01', '-02', '-03', '-04', '-05', '-06'];
      const unbrokenOrder =
        ordered.length === 6 &&
        seq.length === 6 &&
        ordered.every((r, idx) => r.status === 'success' && r.technical_error !== true && String(r.item).endsWith(expectedSuffixes[idx]));

      const completeColdFirst = unbrokenOrder && firstSuccess !== null && firstSuccess.usage?.cached_tokens === 0;
      const cont = seq.slice(1);
      const finance = completeColdFirst ? computeLayoutFinanceV2(seq, { requireColdFirst: true }) : null;

      return {
        run: first.run,
        layout: first.layout,
        series: first.series ?? 1,
        geometry: first.geometry,
        arm: first.arm,
        codec: first.codec ?? 'png',
        attempts_n: ordered.length,
        success_n: seq.length,
        unbroken_order: unbrokenOrder,
        complete_cold_first: completeColdFirst,
        pages_per_call: firstSuccess?.image_count ?? first.image_count ?? 0,
        cold_cached_tokens: firstSuccess?.usage?.cached_tokens ?? null,
        continuation_hits: cont.filter((r) => (r.usage?.cached_tokens ?? 0) > 0).length,
        continuation_n: cont.length,
        exact_n: seq.filter((r) => r.exact_verdict === true).length,
        actual_cost_all_attempts_usd: sum(ordered.map((r) => r.cost?.actual_usd)),
        latency: latencyMetrics(seq),
        finance,
      };
    })
    .sort((a, b) => a.run.localeCompare(b.run) || a.series - b.series || a.layout.localeCompare(b.layout));
}

export function summarizeV2(records) {
  const completions = records.filter((r) => r.event === 'completion');
  const probes = records.filter((r) => r.event === 'probe_metric');
  const spend = computeLedgerSpendV2(records);

  const reservationOverruns = completions.filter(
    (r) =>
      finite(r.cost?.actual_usd) &&
      finite(r.reservation?.estimated_max_usd) &&
      r.cost.actual_usd > r.reservation.estimated_max_usd + 1e-12,
  );

  return {
    schema_version: 2,
    generated_at: new Date().toISOString(),
    spend_usd: {
      confirmed_actual: spend.confirmed,
      ambiguous_conservative: spend.ambiguous,
      estimated_conservative: spend.estimated,
      conservative_total: spend.total,
      hard_max: V2_HARD_MAX_USD,
      soft_stop: V2_SOFT_STOP_USD,
    },
    counts: {
      attempts: completions.length,
      successful: completions.filter((r) => r.status === 'success' && r.technical_error !== true).length,
      technical_errors: completions.filter((r) => r.technical_error === true).length,
      scoring_errors: completions.filter((r) => r.error_type === 'scoring_error').length,
      reservation_overruns: reservationOverruns.length,
    },
    probe_metrics: probes,
    cache_v2: summarizeCacheV2(completions),
    quality: aggregateSuiteQuality(completions),
    paired: pairedDeltas(completions),
  };
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: node eval/cyrillic-gemini4/v2/summarize-v2.mjs');
    return;
  }
  const records = readLedger(V2_PATHS.ledger);
  const summary = summarizeV2(records);
  atomicJson(V2_PATHS.resultsJson, summary);
  console.log(
    `Wrote ${V2_PATHS.resultsJson}: ${summary.counts.attempts} attempts, ${summary.counts.successful} successful, ` +
    `spend $${summary.spend_usd.conservative_total.toFixed(6)} / $${V2_HARD_MAX_USD.toFixed(2)}, ` +
    `overruns=${summary.counts.reservation_overruns}, scoring_errors=${summary.counts.scoring_errors}.`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
