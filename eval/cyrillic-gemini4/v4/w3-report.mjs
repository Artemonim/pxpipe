import { readFileSync } from 'node:fs';
import { classifyCacheResult } from '../score.mjs';
import { pairedScoreBounds } from './w1-pairs.mjs';
import { ATTEMPTS, FRESH, LOW_GROUPS, LOW_PROTOCOL, lowCanaryState, nextLowCanary, TURNS } from './w3-plan.mjs';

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

function stats(items) {
  const completed = items.filter(complete);
  const solved = items.filter(exact).length;
  const usd = cost(items);
  return { attempts: items.length, completed_verified: completed.length, solved,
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
    ...(c.size ? { target_codepoints: c.size, target_shared_codepoints: c.shared } : {}) };
}

function photos(rows, router) {
  const chats = Map.groupBy(rows.filter((r) => r.reserve.group.startsWith('chat')), (r) => r.reserve.group);
  const policies = {};
  for (const arm of ['prior', 'high', 'age', 'low', 'relevant', 'phash', 'recall', 'sheet']) {
    const expenses = [], paired = [], targets = [], sessions = [];
    for (const [name, group] of chats) {
      const get = (id) => group.find((r) => r.reserve.arm === id);
      const start = get(arm === 'recall' ? 'caption' : arm);
      if (!start) continue;
      const trigger = arm === 'low' && start.result?.score?.uncertain === true;
      const final = trigger ? get('reload') : get(arm);
      const chain = start === final || !final ? [start] : [start, final];
      expenses.push(...chain);
      const verified = chain.every(comparable) && complete(final);
      const solved = verified && exact(final);
      const base = get('high');
      if (base) paired.push([exact(base), solved]);
      for (const [i, asset] of start.reserve.context.targets.entries()) {
        targets.push({ asset, hit: verified && final.result.score.matches[i] === true });
      }
      sessions.push({ name, solved, verified, trigger, reload: Boolean(trigger && final),
        ...(trigger ? { same_except_detail: same(start, final, 'without_detail_sha256') } : {}), stages: chain.map(reading) });
    }
    const screens = targets.filter((v) => ![6, 7, 8].includes(v.asset));
    const solved = sessions.filter((s) => s.solved).length;
    const billed = cost(expenses);
    policies[arm] = { chats: sessions.length, completed: sessions.filter((s) => s.verified).length, solved,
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
      lost_hit_after_mutation: measured ? age.result.usage.cached_tokens === 0 : null };
  });
  return { policies, age_controls: ageControls, marginal_prompt_tokens_per_high: perImage,
    reference_residuals: [1078, 1080, 1120].map((reference) => ({ reference, residual: perImage === null ? null : perImage - reference })),
    stage_b: rows.filter((r) => !r.reserve.group.startsWith('chat')).map((r) => ({
      ...reading(r), transfer: r.result?.score?.transfer, matches: r.result?.score?.matches })),
    transport_repeats: router.wire_media_all_stages.all_repeated_within_prompt, transport_parts: router.wire_media_all_stages.all_image_parts,
    production_phash_rate: router.wire_media_all_stages.perceptual_duplicate_rate, slideshow: 'closed_w2.2' };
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
      http_status: r.result?.http_status }));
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
  const protocols = ['legacy', LOW_PROTOCOL].map((protocol) => {
    const selected = rows.filter(({ reserve }) => (reserve.protocol ?? 'legacy') === protocol);
    return { protocol, groups: [...new Set(selected.map((r) => r.reserve.group))], ...stats(selected),
      accounted_usd: sum(selected, charged) / 1e9 };
  });
  const measured = (names) => names.every((name) => results[name]?.cacheEligible) ? 'measured' : 'not_measured';
  const { group: canary, receipts, blocker, verified } = lowCanaryState(records);
  const replacement = blocker ? nextLowCanary(records, canary) ?? null : null;
  return { groups: results, protocols, low_recovery: { canary, verified_pair: verified,
    state: verified ? 'verified' : blocker ? 'blocked' : 'ready',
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
      curve.push({ turn, second_minus_first_cumulative_usd: cumulative, history_intact: historyIntact,
        cacheEligible: [a, b].every(eligible), first_exact: exact(a), second_exact: exact(b) });
    }
    const full = pairs.length === 12 && historyIntact;
    sessions.push({ name, model: group[0].reserve.model, arms: byArm, paired_itt: discordance(pairs),
      admission: group[0].reserve.admission, archive_sha256: group[0].reserve.context.archive_sha256,
      full_trajectory: full, all_slots_settled: pairs.length === 12 && group.every((r) => r.result),
      k_star_observed: !fresh && full && curve.every((v) => v.cacheEligible) ? completeCrossing : null,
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
    losses_without_source: matched ? unavailable.filter((r) => !exact(r) && exact(text[r.reserve.turn - 1])).length : null,
    exact_itt_difference: matched ? treatment.exact_itt - baseline.exact_itt : null,
    point_thresholds_met: valid ? treatment.exact_itt >= 0.97 && saving >= 0.60 : null } };
}

export function summarize(wave, plan, records, charged) {
  const rows = [...records.values()];
  const done = new Set(rows.map((r) => r.reserve.slot));
  const { router } = JSON.parse(readFileSync(new URL('./w0-census.json', import.meta.url), 'utf8'));
  return { planned: ATTEMPTS.get(wave), attempts: rows.length, remaining_attempts: ATTEMPTS.get(wave) - rows.length,
    distinct_slots: done.size, not_dispatched: plan.filter((c) => !done.has(c.id)).map((c) => c.id),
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
