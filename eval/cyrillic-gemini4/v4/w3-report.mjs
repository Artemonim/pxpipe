import { readFileSync } from 'node:fs';
import { classifyCacheResult } from '../score.mjs';
import { percentile } from '../v3/p0-audit.mjs';
import { pairedScoreBounds } from './w1-pairs.mjs';
import { ATTEMPTS, CAP_PROTOCOL, FRESH, LOW_10K, LOW_GROUPS, LOW_PROTOCOL, lowCanaryState,
  nextLowCanary, RECOVERY_GROUPS, TURNS } from './w3-plan.mjs';
import { recoveryStop } from './w3-journal.mjs';

const sum = (items, f) => items.reduce((total, item) => total + f(item), 0);
const rate = (n, d) => d > 0 ? n / d : null;
const complete = (r) => r?.result?.status === 'completed';
const exact = (r) => complete(r) && r.result.score?.exact === true;
const priced = (r) => r?.result?.observed_usd != null && !['ambiguous', 'policy_stop'].includes(r.result.status);
const comparable = (r) => priced(r) && r.result.route.verification === 'verified';
const cost = (items) => items.length && items.every(comparable) ? sum(items, (r) => r.result.observed_usd) : null;
const eligible = (r) => comparable(r) && r.result.usage.prompt_tokens >= 4096 && r.result.usage.cached_tokens !== null;
const same = (a, b, key) => a?.reserve.context[key] && b?.reserve.context[key]
  ? a.reserve.context[key] === b.reserve.context[key] : null;
const tokenSum = (items, field) => items.length && items.every((r) => r.result?.usage[field] != null)
  ? sum(items, (r) => r.result.usage[field]) : null;

function outputUsage(items) {
  const distribution = (key) => {
    const xs = items.map((r) => r.result?.usage[key]).filter(Number.isFinite);
    return { n: xs.length, max: xs.length ? Math.max(...xs) : null, p95: percentile(xs, 0.95) };
  };
  return { length: items.filter(({ result }) => result?.diagnostics?.length ?? result?.outcome === 'truncated').length,
    completion_tokens: distribution('completion_tokens'), reasoning_tokens: distribution('reasoning_tokens') };
}

function stats(items) {
  const completed = items.filter(complete);
  const solved = items.filter(exact).length;
  const usd = cost(items);
  return { attempts: items.length, completed_verified: completed.length, solved, ...outputUsage(items),
    exact_itt: rate(solved, items.length), accuracy_completed: rate(solved, completed.length), observed_usd: usd,
    usd_per_solved: usd === null ? null : rate(usd, solved), completed_usd: cost(completed),
    prompt: tokenSum(items, 'prompt_tokens'), images: tokenSum(items, 'image_tokens'), cached: tokenSum(items, 'cached_tokens'),
    write: tokenSum(items, 'write_tokens'), reasoning: tokenSum(items, 'reasoning_tokens') };
}

function discordance(pairs) {
  const tally = [0, 0, 0, 0];
  for (const [before, after] of pairs) tally[Number(!after) * 2 + Number(!before)]++;
  const [both, gained, lost, neither] = tally;
  return { both, gained, lost, neither, descriptive_bounds: pairedScoreBounds(...tally) };
}

function reading(r) {
  const { reserve: c, result: v } = r;
  const u = v?.usage;
  const classification = !comparable(r) ? 'unknown' : classifyCacheResult(u);
  return { id: c.id, status: v?.status ?? 'pending', reason: v?.reason, verification: v?.route.verification,
    route: v?.route, cacheEligible: eligible(r), cache: classification, prompt: u?.prompt_tokens, cached: u?.cached_tokens, write: u?.write_tokens,
    uncached_tail: classification === 'unknown' ? null : u.prompt_tokens - u.cached_tokens, images: u?.image_tokens,
    output: u?.completion_tokens, reasoning: u?.reasoning_tokens, elapsed_ms: v?.api_ms, exact: exact(r),
    observed_usd: priced(r) ? v.observed_usd : null, wire_bytes: c.wire_bytes, image_count: c.image_count,
    image_bytes: c.context.image_bytes ?? null,
    ...(c.size ? { target_codepoints: c.size, target_shared_codepoints: c.shared } : {}) };
}

function photoChain(group, arm) {
  const get = (id) => group.find((r) => r.reserve.arm === id);
  const start = get(arm === 'recall' ? 'caption' : arm);
  if (!start) return null;
  const trigger = arm === 'low' && start.result?.score?.uncertain === true;
  const final = trigger ? get('reload') : get(arm);
  const chain = start === final || !final ? [start] : [start, final];
  const verified = chain.every(comparable) && complete(final);
  return { start, trigger, final, chain, verified, solved: verified && exact(final) };
}

function photos(rows, router) {
  const chats = Map.groupBy(rows.filter((r) => r.reserve.group.startsWith('chat')), (r) => r.reserve.group);
  const policies = {};
  for (const arm of ['prior', 'high', 'age', 'low', 'relevant', 'phash', 'recall', 'sheet']) {
    const expenses = [], paired = [], targets = [], sessions = [];
    for (const [name, group] of chats) {
      const policy = photoChain(group, arm);
      if (!policy) continue;
      const { start, trigger, final, chain, verified, solved } = policy;
      expenses.push(...chain);
      const base = group.find((r) => r.reserve.arm === 'high');
      if (base) paired.push([exact(base), solved]);
      for (const [i, asset] of start.reserve.context.targets.entries()) {
        targets.push({ asset, hit: verified && final.result.score.matches[i] === true });
      }
      sessions.push({ name, solved, verified, trigger, reload: Boolean(trigger && final),
        ...(trigger ? { same_except_detail: same(start, final, 'without_detail_sha256') } : {}), stages: chain.map(reading) });
    }
    const screens = targets.filter((v) => ![6, 7, 8].includes(v.asset));
    const receipts = targets.filter((v) => [0, 1].includes(v.asset));
    const accuracy = rate(screens.filter((v) => v.hit).length, screens.length);
    const threshold = arm === 'low' ? 0.95 : 0.9;
    const controls = sessions.map(({ name }) => chats.get(name).find((r) => r.reserve.arm === 'high'));
    const matched = controls.length > 0 && controls.every(comparable) && expenses.every(comparable);
    const baseImages = matched ? tokenSum(controls, 'image_tokens') : null;
    const images = matched ? tokenSum(expenses, 'image_tokens') : null;
    const saving = baseImages > 0 && images !== null ? 1 - images / baseImages : null;
    const solved = sessions.filter((s) => s.solved).length;
    const billed = cost(expenses);
    policies[arm] = { chats: sessions.length, completed: sessions.filter((s) => s.verified).length, solved,
      calls: expenses.length, ...outputUsage(expenses), image_count: sum(expenses, (r) => r.reserve.image_count),
      image_bytes: expenses.length && expenses.every((r) => Number.isInteger(r.reserve.context.image_bytes))
        ? sum(expenses, (r) => r.reserve.context.image_bytes) : null,
      wire_bytes: sum(expenses, (r) => r.reserve.wire_bytes),
      receipt_hits: receipts.filter((v) => v.hit).length, receipt_targets: receipts.length,
      screen_gate: { targets: screens.length, exact_itt: accuracy, threshold,
        accuracy_point_met: screens.length === 7 ? accuracy >= threshold : null,
        measured_image_token_saving: saving, saving_point_met: sessions.length === 7 && saving !== null ? saving >= 0.5 : null,
        prefix_preserved: null, decision: 'INCONCLUSIVE' },
      exact_itt: rate(solved, sessions.length), accuracy_completed: rate(solved, sessions.filter((s) => s.verified).length),
      targets: targets.length, hits: targets.filter((v) => v.hit).length, screen_targets: screens.length,
      screen_hits: screens.filter((v) => v.hit).length, observed_usd: billed, usd_per_solved: billed == null ? null : rate(billed, solved),
      prompt: tokenSum(expenses, 'prompt_tokens'), reported_image_tokens: tokenSum(expenses, 'image_tokens'),
      merges: sum(expenses, (r) => r.reserve.context.duplicates), false_merges: sum(expenses, (r) => r.reserve.context.false_merges),
      vs_high_by_chat: discordance(paired), sessions };
  }
  const linearity = rows.filter((r) => r.reserve.group === 'linearity');
  const one = linearity.find((r) => r.reserve.count === 1), many = linearity.find((r) => r.reserve.count === 26);
  const perImage = [one, many].every(comparable) ? (many.result.usage.prompt_tokens - one.result.usage.prompt_tokens) / 25 : null;
  const ageControls = [...chats].map(([name, group]) => {
    const [warm, repeat, age] = ['high', 'high-repeat', 'age'].map((arm) => group.find((r) => r.reserve.arm === arm));
    const positive = [warm, repeat].every(eligible) && warm.reserve.wire_sha256 === repeat.reserve.wire_sha256
      && repeat.result.usage.cached_tokens > 0;
    const matched = same(warm, age, 'without_detail_sha256');
    const measured = positive && matched && eligible(age);
    return { name, warm: warm && reading(warm), repeat: repeat && reading(repeat), age: age && reading(age),
      same_except_detail: matched, positive_repeat: positive, cacheEligible: Boolean(measured),
      lost_hit_after_mutation: measured ? age.result.usage.cached_tokens === 0 : null,
      cached_token_change: measured ? age.result.usage.cached_tokens - repeat.result.usage.cached_tokens : null };
  });
  const changes = ageControls.map((r) => r.cached_token_change).filter(Number.isFinite);
  if (changes.length) policies.age.screen_gate.prefix_preserved = changes.every((delta) => delta >= 0);
  return { policies, age_controls: ageControls, marginal_prompt_tokens_per_high: perImage,
    reference_residuals: [1078, 1080, 1120].map((reference) => ({ reference, residual: perImage === null ? null : perImage - reference })),
    stage_b: rows.filter((r) => !r.reserve.group.startsWith('chat')).map((r) => ({
      ...reading(r), transfer: r.result?.score?.transfer, matches: r.result?.score?.matches })),
    transport_repeats: router.wire_media_all_stages.all_repeated_within_prompt, transport_parts: router.wire_media_all_stages.all_image_parts,
    production_phash_rate: router.wire_media_all_stages.perceptual_duplicate_rate, slideshow: 'closed_w2.2' };
}

function errorCategory(result) {
  const { error_code: code, error_type: type, limit_source: source } = result?.diagnostics ?? {};
  const status = result?.http_status >= 400 ? result.http_status : code;
  if (type === 'rate_limit_exceeded') return 'rate_limit';
  if (status === 403) {
    if (['openrouter_guardrail_budget', 'openrouter_workspace_budget', 'openrouter_key_limit'].includes(source)) return 'budget';
    return ['permission_denied', 'content_policy_violation'].includes(type) ? type : 'forbidden_unknown';
  }
  if (status === 402) return source === 'openrouter_in_flight_budget' ? 'in_flight_budget' : 'credit';
  if (status === 429) return 'rate_limit';
  if (status === 401 || type === 'authentication') return 'authentication';
  return type ?? null;
}

function cache(rows, router, records, charged) {
  const replay = router.planner_one_step_replay;
  const groups = Map.groupBy(rows, (r) => r.reserve.group);
  const elapsed = (a, b) => a?.result && b?.result ? (b.result.sent_at - a.result.at) / 1000 : null;
  const find = (name, arm) => groups.get(name)?.find((r) => r.reserve.arm === arm);
  const control = find('keep-untouched', 'probe');
  const results = {};
  for (const [name, group] of groups) {
    const data = group.map((r) => ({ ...reading(r), effort: r.reserve.effort, completion_bound: r.reserve.completion_bound,
      http_status: r.result?.http_status, sent_utc: r.result && new Date(r.result.sent_at).toISOString(),
      received_utc: r.result && r.result.http_status !== null ? new Date(r.result.at).toISOString() : null,
      diagnostics: r.result?.diagnostics ?? null, error_category: errorCategory(r.result),
      known_usd: priced(r) ? r.result.observed_usd : null,
      held_usd: priced(r) ? 0 : charged(r) / 1e9 }));
    const warm = find(name, 'warm') ?? find(name, 'cold');
    const probe = find(name, 'probe') ?? find(name, 'hot');
    const entry = { protocol: group[0].reserve.protocol ?? 'legacy', ...stats(group), data,
      pair_completed: [warm, probe].every(complete), cacheEligible: [warm, probe].every(eligible),
      same_prefix: same(warm, probe, 'prefix_sha256'), same_session: same(warm, probe, 'session_sha256') };
    if (name.startsWith('keep-')) {
      const ping = find(name, 'ping');
      const diff = entry.cacheEligible && [find('keep-untouched', 'warm'), control, ping].every(eligible)
        && name !== 'keep-untouched' ? control.result.observed_usd - probe.result.observed_usd : null;
      entry.keep = { first_gap_s: elapsed(warm, ping), last_gap_s: elapsed(ping, probe), aborted: ping?.result?.aborted,
        ping_in_warm_session: same(warm, ping, 'session_sha256'), ping_has_warm_prefix: same(warm, ping, 'prefix_sha256'),
        probe_in_warm_session: same(warm, probe, 'session_sha256'), ping_cached: ping?.result?.usage.cached_tokens,
        saving_vs_control_probe_usd: diff, break_even_probes: diff > 0 ? Math.ceil(ping.result.observed_usd / diff) : null };
    }
    if (name === 'stampede' || name === 'singleflight') {
      const stamps = group.map((r) => r.result?.sent_at).filter(Number.isFinite);
      entry.logical_chats = sum(group, (r) => r.reserve.context.synthetic_chats);
      entry.dispatch_spread_ms = stamps.length ? Math.max(...stamps) - Math.min(...stamps) : null;
    }
    results[name] = entry;
  }
  const extended = rows.some((r) => r.reserve.protocol === LOW_10K);
  const protocols = ['legacy', LOW_PROTOCOL, ...(extended ? [LOW_10K] : [])].map((protocol) => {
    const selected = rows.filter(({ reserve }) => (reserve.protocol ?? 'legacy') === protocol);
    return { protocol, groups: [...new Set(selected.map((r) => r.reserve.group))], ...stats(selected),
      accounted_usd: sum(selected, charged) / 1e9 };
  });
  const measured = (names) => names.every((name) => results[name]?.cacheEligible) ? 'measured' : 'not_measured';
  const { group: canary, receipts, blocker, verified } = lowCanaryState(records);
  const replacement = blocker && blocker.reserve.protocol !== LOW_10K ? nextLowCanary(records, canary) ?? null : null;
  return { groups: results, protocols, low_recovery: { canary, verified_pair: verified,
    cap_10k: { stop: recoveryStop(records), untouched: RECOVERY_GROUPS.filter((name) => !groups.has(name)) },
    state: extended && recoveryStop(records) ? 'blocked' : verified ? 'verified' : blocker ? 'blocked' : 'ready',
    blocker: blocker ? { id: blocker.reserve.id, status: blocker.result?.status ?? 'pending',
      reason: blocker.result?.reason ?? 'unsettled_reservation', http_status: blocker.result?.http_status ?? null,
      policy_review_required: blocker.result?.status === 'policy_stop' && !blocker.reconciliation,
      replacement } : null,
    recovery_receipts: receipts,
    untouched_groups: LOW_GROUPS.filter((name) => !groups.has(name)) },
    keep_warm: measured(['keep-untouched', 'keep-refresh', 'keep-abort', 'keep-cross-chat']),
    effort_matrix: measured(['effort-none', 'effort-low', 'effort-medium', 'effort-high']),
    no_treatment: ['effort-none', 'canonical', 'keep-untouched'].map((name) => ({
    name, cacheEligible: results[name]?.cacheEligible ?? false, warm: find(name, 'warm') && reading(find(name, 'warm')),
    probe: find(name, 'probe') && reading(find(name, 'probe')) })),
    ttl_extension: 'closed_w1.0', batch: 'dedicated_google_key_unavailable',
    stale_model_only: { n: router.router_n, observed_fresh: router.counts.fresh_full, switches: replay.changed_with_matching_baseline,
      replay_fresh_at_300s: replay.fresh_at_300s, replay_fresh_at_1800s: replay.fresh_at_1800s,
      projected_fresh: router.counts.fresh_full - replay.changed_with_matching_baseline,
      replay_input_saving_usd: replay.baseline_matched_predicted_input_saving_usd,
      static_input_saving_usd: router.static_projection.cost.one_step_signed_predicted_saving_usd } };
}

function turns(rows) {
  const sessions = [];
  for (const [name, group] of Map.groupBy(rows, (r) => r.reserve.group + '@' + r.reserve.attempt)) {
    const fresh = group[0].reserve.group === 'fresh';
    const arms = fresh ? FRESH : TURNS;
    const byArm = {};
    for (const arm of arms) {
      const selected = group.filter((r) => r.reserve.arm === arm);
      const third = selected.find((r) => r.reserve.turn === 3);
      const initial = selected.slice(0, 3);
      const stable = initial.length === 3 && initial.every((r) => same(r, selected[0], 'prefix_sha256'));
      byArm[arm] = { first: stats(selected.slice(0, 1)), subsequent: stats(selected.slice(1)), all: stats(selected),
        source_unavailable: stats(selected.filter((r) => !r.reserve.context.source_available)),
        archive_requests: selected.filter((r) => r.reserve.context.archive_sent).length,
        eligible_requests: selected.filter(eligible).length,
        retained: selected.filter((r) => r.result?.score?.retained).length, t3: third ? { ...reading(third),
          same_prefix: stable, comparable_prefix: stable && initial.every(eligible) && third.reserve.context.assistant_turns === 2,
          preceding_cached: selected[1].result?.usage.cached_tokens, prior_assistants: third.reserve.context.assistant_turns } : null };
    }
    const pairs = [], curve = [];
    const totals = [0, 0], hits = [0, 0];
    let perSolvedCrossing = null;
    let cumulative = 0, crossing = null, completeCrossing = null, historyIntact = true;
    for (let turn = 1; turn <= 12; turn++) {
      const [a, b] = arms.map((arm) => group.find((r) => r.reserve.arm === arm && r.reserve.turn === turn));
      if (!same(a, b, 'archive_sha256') || !same(a, b, 'task_sha256')) break;
      pairs.push([exact(a), exact(b)]);
      historyIntact &&= [a, b].every((r) => complete(r) && r.result.score.retained);
      if (cumulative === null || ![a, b].every(comparable)) cumulative = null;
      else {
        const next = cumulative + b.result.observed_usd - a.result.observed_usd;
        if (turn > 1 && cumulative < 0 && next >= 0) {
          crossing ??= turn;
          if (historyIntact) completeCrossing ??= turn;
        }
        cumulative = next;
      }
      // * A raw bill crossing is descriptive. Compare cumulative cost per solution only at equal positive ITT counts.
      for (const [i, row] of [a, b].entries()) {
        if (comparable(row)) totals[i] += Math.round(row.result.observed_usd * 1e9);
        if (exact(row)) hits[i]++;
      }
      const matchedSolved = hits[0] > 0 && hits[0] === hits[1];
      const perSolved = totals.map((total, i) => cumulative === null ? null : rate(total / 1e9, hits[i]));
      const difference = cumulative !== null && matchedSolved ? (totals[1] - totals[0]) / 1e9 / hits[0] : null;
      const previous = curve.at(-1)?.matched_usd_per_solved_difference;
      if (previous < 0 && difference !== null && difference >= 0) perSolvedCrossing ??= turn;
      curve.push({ turn, second_minus_first_cumulative_usd: cumulative, history_intact: historyIntact,
        cumulative_solved: [...hits], cumulative_usd_per_solved: perSolved,
        matched_usd_per_solved_difference: difference,
        cacheEligible: [a, b].every(eligible), first_exact: exact(a), second_exact: exact(b) });
    }
    const full = pairs.length === 12 && historyIntact;
    const comparableCurve = !fresh && full && curve.every((v) => v.cacheEligible);
    const matchedFinal = comparableCurve && hits[0] > 0 && hits[0] === hits[1];
    const kStar = matchedFinal ? perSolvedCrossing : null;
    sessions.push({ name, model: group[0].reserve.model, arms: byArm, paired_itt: discordance(pairs),
      admission: group[0].reserve.admission, archive_sha256: group[0].reserve.context.archive_sha256,
      full_trajectory: full, all_slots_settled: pairs.length === 12 && group.every((r) => r.result),
      k_star_observed: group[0].reserve.protocol === CAP_PROTOCOL ? kStar : comparableCurve ? completeCrossing : null,
      k_star_per_solved: kStar, k_star_comparable: matchedFinal,
      k_star_status: fresh ? 'not_applicable' : !matchedFinal ? 'INCONCLUSIVE' : kStar ? 'observed' : 'not_observed',
      itt_cost_crossing: fresh ? null : crossing, curve });
  }
  // * Only the underlying source and task are matched across these separately seeded sessions.
  const selected = (group, arm) => {
    const run = sessions.find((s) => s.name.startsWith(group + '@') && s.all_slots_settled);
    return rows.filter((r) => r.reserve.group + '@' + r.reserve.attempt === run?.name && r.reserve.arm === arm);
  };
  const delta = selected('fresh', 'delta-fresh');
  const text = selected('hydrogen1', 'text-c2');
  const matched = delta.length === 12 && text.length === 12 && delta.every((r, i) =>
    same(r, text[i], 'archive_sha256') && same(r, text[i], 'task_sha256') && r.reserve.model === text[i].reserve.model);
  const baseline = stats(text), treatment = stats(delta);
  const saving = matched && baseline.observed_usd > 0 && treatment.observed_usd !== null
    ? 1 - treatment.observed_usd / baseline.observed_usd : null;
  const unavailable = delta.filter((r) => !r.reserve.context.source_available);
  const valid = saving !== null && [...delta, ...text].every((r) => complete(r) && r.result.score.retained);
  return { sessions, delta_vs_full_text_itt_saving: saving, delta_reference: {
    comparison: 'observational_independent_sessions', matched_archive_and_tasks: matched,
    text: baseline, delta: treatment, source_unavailable: stats(unavailable),
    usd_per_solved_saving: matched && baseline.usd_per_solved > 0 && treatment.usd_per_solved !== null
      ? 1 - treatment.usd_per_solved / baseline.usd_per_solved : null,
    losses_without_source: matched ? unavailable.filter((r) => !exact(r) && exact(text[r.reserve.turn - 1])).length : null,
    exact_itt_difference: matched ? treatment.exact_itt - baseline.exact_itt : null,
    point_thresholds_met: valid ? treatment.exact_itt >= 0.97 && saving >= 0.60 : null } };
}

// * The denominator is a dispatched task. Caption and reload charges belong to the originating photo policy.
function capUnits(wave, rows) {
  const units = [];
  for (const [name, group] of Map.groupBy(rows, (r) => r.reserve.group)) {
    for (const row of group) {
      const { arm, slot, model, context } = row.reserve;
      if (wave === 'w3.1' && name.startsWith('chat')) {
        if (['reload', 'recall'].includes(arm)) continue;
        const policy = arm === 'caption' ? 'recall' : arm;
        const { chain, verified, solved } = photoChain(group, policy);
        units.push({ key: 'chat/' + policy, slot, task: JSON.stringify(context.targets), chain, verified, solved });
      } else {
        const key = wave === 'w3.3' ? model + '/' + arm : name.replace(/^memory\d$/, 'memory') + '/' + arm;
        const task = wave === 'w3.3' ? context.archive_sha256 + '/' + context.task_sha256 : slot;
        units.push({ key, slot, task, chain: [row], verified: complete(row), solved: exact(row) });
      }
    }
  }
  return units;
}

function capStats(units, charged) {
  const calls = units.flatMap((unit) => unit.chain);
  const completed = units.filter((unit) => unit.verified).length;
  const solved = units.filter((unit) => unit.solved).length;
  const usd = cost(calls);
  return { tasks: units.length, completed, solved, calls: calls.length, ...outputUsage(calls),
    exact_itt: rate(solved, units.length), accuracy_completed: rate(solved, completed),
    observed_usd: usd, accounted_usd: sum(calls, charged) / 1e9,
    usd_per_solved: usd === null ? null : rate(usd, solved) };
}

export function compareCaps(wave, legacy = new Map(), current, charged) {
  const before = capUnits(wave, [...legacy.values()]);
  const after = capUnits(wave, [...current.values()]);
  const arms = [...new Set([...before, ...after].map((unit) => unit.key))];
  return arms.map((key) => {
    const a = before.filter((unit) => unit.key === key), b = after.filter((unit) => unit.key === key);
    const oldBySlot = Map.groupBy(a, (unit) => unit.slot);
    const pairs = [];
    for (const item of b) {
      const earlier = oldBySlot.get(item.slot);
      if (earlier?.length === 1 && earlier[0].task === item.task) pairs.push([earlier[0], item]);
    }
    return { arm: key, legacy: capStats(a, charged), cap_10k: capStats(b, charged),
      matched_tasks: pairs.length, legacy_only_or_unmatched: a.length - pairs.length,
      cap_10k_only_or_unmatched: b.length - pairs.length,
      matched_legacy: capStats(pairs.map(([old]) => old), charged),
      matched_cap_10k: capStats(pairs.map(([, next]) => next), charged),
      paired_itt: discordance(pairs.map(([old, next]) => [old.solved, next.solved])),
      fixed_slots: pairs.filter(([old, next]) => !old.solved && next.solved).map(([old]) => old.slot),
      broken_slots: pairs.filter(([old, next]) => old.solved && !next.solved).map(([old]) => old.slot) };
  });
}

function unsentReason(wave, cell, groups) {
  const group = groups.get(cell.group);
  if (!group) return 'unstarted_group';
  if (wave === 'w3.3') return 'interrupted_pair_history_unavailable';
  const result = (arm) => group.find((r) => r.reserve.arm === arm)?.result;
  if (cell.arm === 'reload' && result('low') && !result('low').score?.uncertain) return 'no_low_trigger';
  if (cell.arm === 'recall' && result('caption')) {
    return result('caption').score?.valid ? 'caption_history_unavailable' : 'no_valid_caption';
  }
  if (['age', 'high-repeat'].includes(cell.arm) && result('high')?.status !== 'completed') return 'no_high_control';
  return 'not_dispatched';
}

export function summarize(wave, plan, records, charged) {
  const rows = [...records.values()];
  const done = new Set(rows.map((r) => r.reserve.slot));
  const remaining = plan.filter((c) => !done.has(c.id));
  const groups = Map.groupBy(rows, (r) => r.reserve.group);
  const { router } = JSON.parse(readFileSync(new URL('./w0-census.json', import.meta.url), 'utf8'));
  return { planned: ATTEMPTS.get(wave), attempts: rows.length, remaining_attempts: ATTEMPTS.get(wave) - rows.length,
    ...outputUsage(rows), held_usd: sum(rows.filter((r) => !priced(r)), charged) / 1e9,
    output_by_arm: [...Map.groupBy(rows, ({ reserve: r }) => [r.protocol ?? 'legacy', r.model,
      r.group.replace(/^(chat|memory)\d$/, '$1'), r.arm].join('/'))].map(([arm, calls]) => ({
      arm, calls: calls.length, cap: calls[0].reserve.completion_bound, ...outputUsage(calls) })),
    distinct_slots: done.size, not_dispatched: remaining.map((c) => c.id),
    ...(plan[0].protocol === CAP_PROTOCOL ? { unsent_by_reason: Object.fromEntries(
      [...Map.groupBy(remaining, (cell) => unsentReason(wave, cell, groups))]
        .map(([reason, slots]) => [reason, slots.map((cell) => cell.id)])) } : {}),
    pending: rows.filter((r) => !r.result).length, known_usd: sum(rows.filter(priced), (r) => r.result.observed_usd),
    held_above_known_usd: sum(rows, (r) => charged(r) / 1e9 - (priced(r) ? r.result.observed_usd : 0)),
    policy_stops: rows.filter(({ result }) => result?.status === 'policy_stop').map(({ reserve, result, reconciliation }) => ({
      id: reserve.id, reason: result.reason, classification: reconciliation ? 'reconciled' : 'unreconciled',
      ...(reconciliation ? { reconciled_at: reconciliation.at, result_sha256: reconciliation.result_sha256,
        evidence_sha256: reconciliation.evidence_sha256 } : {}),
    })),
    verified: rows.filter((r) => r.result?.route.verification === 'verified').length,
    status: 'INCONCLUSIVE', ...({ 'w3.1': photos, 'w3.2': cache, 'w3.3': turns }[wave])(rows, router, records, charged) };
}
