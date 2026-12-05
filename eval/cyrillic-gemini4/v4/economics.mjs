const freshWeight = 196 / 514;

export const sum = (xs) => xs.reduce((a, b) => a + b, 0);
export const mean = (xs) => xs.length ? sum(xs) / xs.length : null;
export const ratio = (a, b) => b > 0 ? a / b : null;
export const clean = (r) => r.status === 'success' && !r.technical_error && r.score_details?.error_type !== 'scoring_error';

export function group(rows, fields) {
  const buckets = new Map();
  for (const row of rows) {
    const key = JSON.stringify(fields(row));
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(row);
  }
  return [...buckets.values()];
}

export function jobs(records) {
  return group(records, (r) => [r.run, r.logical_job_id]).map((attempts) => {
    attempts.sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)) || a.attempt - b.attempt);
    const last = attempts.at(-1);
    const priced = attempts.every((r) => Number.isFinite(r.usage?.cost));
    const timed = attempts.every((r) => Number.isFinite(r.timings?.api_ms));
    return { ...last, attempts_n: attempts.length, attempt_cost: priced ? sum(attempts.map((r) => r.usage.cost)) : null,
      attempt_api_ms: timed ? sum(attempts.map((r) => r.timings.api_ms)) : null,
      solved: clean(last) && last.score_details?.exact === true };
  });
}

function strata(r) {
  return [r.run, r.suite, r.arm, r.geometry, r.layout, r.codec, r.model, r.reasoning_config ?? r.effort,
    r.requested_service_tier ?? r.service_tier, r.series];
}

function rates(r, metadata) {
  const tier = r.returned_service_tier ?? r.service_tier;
  if (r.provider !== 'Google AI Studio' || r.returned_model !== r.model || !['flex', 'default'].includes(tier)) return null;
  const tag = tier === 'flex' ? 'google-ai-studio/flex' : 'google-ai-studio';
  const endpoints = metadata.models.find((m) => m.model === r.model)?.endpoints?.endpoints ?? [];
  const p = endpoints.find((e) => e.provider_name === r.provider && e.tag === tag)?.pricing;
  if (!p) return null;
  const out = { tier, input: Number(p.prompt), read: Number(p.input_cache_read),
    output: Number(p.completion), metadata_write: Number(p.input_cache_write) };
  return Object.values(out).slice(1).every((v) => Number.isFinite(v) && v > 0) ? out : null;
}

export function billing(records, metadata) {
  return group(records, (r) => [r.model, r.provider, r.returned_service_tier ?? r.service_tier, r.billing_status]).map((rows) => {
    const first = rows[0];
    let known = 0, measured = 0, missingBilled = 0, invalidTokenPartition = 0, usageCostMismatch = 0;
    let actual = 0, checkedActual = 0, predicted = 0, altFee = 0, altWriteReplacement = 0, altRead = 0, after = 0;
    let maxAbs = null, toleranceFailures = 0, writeTokens = 0, readTokens = 0, inputTokens = 0, outputTokens = 0;
    let inputMargin = 0, outputMargin = 0, splitObserved = 0;
    for (const r of rows) {
      const u = r.usage ?? {};
      if (!Number.isFinite(u.cost)) { missingBilled++; continue; }
      known++; actual += u.cost;
      usageCostMismatch += Number(u.cost !== r.cost?.actual_usd);
      const rate = rates(r, metadata);
      const { prompt_tokens: p, cached_tokens: c, cache_write_tokens: w, completion_tokens: o } = u;
      if (!rate) continue;
      if (![p, c, w, o].every((v) => Number.isSafeInteger(v) && v >= 0) || c + w > p ||
          u.reasoning_included_in_completion !== true || (Number.isFinite(u.reasoning_tokens) && u.reasoning_tokens > o)) {
        invalidTokenPartition++;
        continue;
      }
      const input = (p - c) * rate.input + c * rate.read;
      const output = o * rate.output;
      const reconstructed = input + output;
      measured++; checkedActual += u.cost; predicted += reconstructed;
      readTokens += c; writeTokens += w; inputTokens += p; outputTokens += o;
      altFee += reconstructed + w * rate.metadata_write;
      altWriteReplacement += reconstructed + w * (rate.metadata_write - rate.input);
      altRead += reconstructed + c * (rate.metadata_write - rate.read);
      after += reconstructed + w * 0.25 * rate.input;
      const error = Math.abs(reconstructed - u.cost);
      maxAbs = Math.max(maxAbs ?? 0, error);
      toleranceFailures += Number(error > 0.000001);
      const split = u.cost_details;
      if (Number.isFinite(split?.upstream_inference_prompt_cost) && Number.isFinite(split?.upstream_inference_completions_cost)) {
        splitObserved++;
        inputMargin += input - split.upstream_inference_prompt_cost;
        outputMargin += output - split.upstream_inference_completions_cost;
      }
    }
    const used = rates(first, metadata);
    return { model: first.model, provider: first.provider, observed_tier: first.returned_service_tier ?? first.service_tier,
      billing_status: first.billing_status, attempts: rows.length, missing_usage_cost: missingBilled,
      observed_cost_n: known, usage_cost_usd: known ? actual : null, usage_actual_cost_disagreements: usageCostMismatch,
      invalid_token_partition: invalidTokenPartition, reconstructed_n: measured, checked_usage_cost_usd: measured ? checkedActual : null,
      reconstructed_usd: measured ? predicted : null, rates_per_million: used ? {input: used.input*1e6,
        read: used.read*1e6, output: used.output*1e6, metadata_write: used.metadata_write*1e6} : null,
      prompt_tokens: measured ? inputTokens : null, read_tokens: measured ? readTokens : null,
      write_tokens: measured ? writeTokens : null, output_tokens: measured ? outputTokens : null,
      signed_error_usd: measured ? predicted - checkedActual : null, max_abs_error_usd: maxAbs,
      rows_outside_one_microdollar: measured ? toleranceFailures : null, upstream_split_n: splitObserved,
      input_margin_usd: splitObserved ? inputMargin : null, output_margin_usd: splitObserved ? outputMargin : null,
      metadata_write_surcharge_usd: measured ? altFee : null, metadata_write_replacement_usd: measured ? altWriteReplacement : null,
      metadata_write_used_as_read_usd: measured ? altRead : null, modeled_cloud_future_usd: measured ? after : null };
  });
}

export function economics(logical, monthlyRequests) {
  return group(logical, strata).map((rows) => {
    const f = rows[0];
    const priced = rows.every((r) => Number.isFinite(r.attempt_cost));
    const cost = priced ? sum(rows.map((r) => r.attempt_cost)) : null;
    const solved = rows.filter((r) => r.solved).length;
    const completed = rows.filter(clean).length;
    const timed = rows.every((r) => Number.isFinite(r.attempt_api_ms));
    // * Only controlled repeated sequences identify turn position. Other suites lack transport-shape labels.
    function isFirst(r) {
      if (r.suite === 'CACHE-v2') return /-01$/u.test(r.item);
      if (r.suite.startsWith('P6C-MultiTurn-Replay-')) return r.meta?.turn === 1;
      return null;
    }
    const fresh = rows.filter((r) => isFirst(r) === true);
    const continuation = rows.filter((r) => isFirst(r) === false);
    let mix = null;
    if (fresh.length && continuation.length && priced) {
      const mixCost = freshWeight * mean(fresh.map((r) => r.attempt_cost)) +
        (1 - freshWeight) * mean(continuation.map((r) => r.attempt_cost));
      const success = freshWeight * mean(fresh.map((r) => Number(r.solved))) +
        (1 - freshWeight) * mean(continuation.map((r) => Number(r.solved)));
      mix = { fresh_n: fresh.length, continuation_n: continuation.length, fresh_weight: freshWeight,
        cost_per_request: mixCost, itt_solve_probability: success, cost_per_solved: ratio(mixCost, success),
        monthly_api_usd: mixCost * monthlyRequests };
    }
    return { run: f.run, suite: f.suite, arm: f.arm, geometry: f.geometry, layout: f.layout, codec: f.codec,
      model: f.model, reasoning: f.reasoning_config ?? f.effort, tier: f.requested_service_tier ?? f.service_tier,
      series: f.series, jobs: rows.length, attempts: sum(rows.map((r) => r.attempts_n)),
      completed, solved, exact_itt: ratio(solved, rows.length), exact_completed: ratio(solved, completed),
      known_cost_jobs: rows.filter((r) => Number.isFinite(r.attempt_cost)).length,
      cost_usd: cost, usd_per_attempted_job: priced ? cost / rows.length : null,
      usd_per_completed: priced ? ratio(cost, completed) : null, usd_per_solved: priced ? ratio(cost, solved) : null,
      normalized_monthly_at_measured_mix: priced ? monthlyRequests * cost / rows.length : null,
      normalized_monthly_request_wait_hours: timed ? monthlyRequests * mean(rows.map((r) => r.attempt_api_ms)) / 3_600_000 : null,
      modeled_router_mix: mix };
  });
}
