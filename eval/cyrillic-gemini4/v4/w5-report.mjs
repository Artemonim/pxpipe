import { exactMcNemar, pairedBootstrapMeanCi, percentile } from '../v3/p0-audit.mjs';
import { pairedScoreBounds } from './w1-pairs.mjs';
import { upper95 } from './w4-report.mjs';
import { ARMS, CAP, CONTROL, FACTORS, NO_CONTEXT, POLICY, REPEAT, STACK, WAVE } from './w5-plan.mjs';

const sum = (rows, f) => rows.reduce((n, r) => n + f(r), 0);
const ratio = (n, d) => d ? n / d : null;
const metered = (r) => ['completed', 'failed'].includes(r.result?.status);
const completed = (r) => metered(r) && r.result.finish === 'stop';
const valid = (r) => r.result?.status === 'completed';
const solved = (r) => valid(r) && r.result.slots.exact;
const matches = (r, i) => valid(r) && r.result.slots.matched[i];
const ids = (rows) => rows.map((r) => r.fixture);
const positions = (r) => r.gold.map((_, i) => i);
const missing = (r, key) => {
  const { required_ids, shown_ids } = r.retrieval[key];
  return required_ids.filter((id) => !shown_ids.includes(id));
};

function coverage(rows) {
  const group = (key, evidence) => {
    const retained = sum(evidence, (r) => r.retrieval[key].retained);
    const needed = sum(evidence, (r) => r.retrieval[key].required_ids.length);
    const dropped = evidence.filter((r) => missing(r, key).length);
    return { ranked: rows[0]?.retrieval[key].ranked ?? null, queries: evidence.length,
      retained, needed, final_coverage: ratio(retained, needed), all_found: evidence.length - dropped.length,
      recall_at_3: rows[0]?.retrieval[key].ranked ? ratio(retained, needed) : null,
      missing: dropped.map((r) => ({ fixture: r.fixture, ids: missing(r, key) })) };
  };
  return { memory: group('memory', rows), capabilities: group('capabilities', rows), kb: group('kb', rows),
    kb_answerable: group('kb', rows.filter((r) => r.answerable)),
    kb_unanswerable: group('kb', rows.filter((r) => !r.answerable)) };
}

function costs(started, charged) {
  const priced = started.filter(metered);
  const reported = started.filter((r) => r.result?.observed_usd != null);
  const verified = sum(priced, (r) => r.result.observed_usd);
  return { observed_usd: started.length && priced.length === started.length ? verified : null,
    priced_subtotal_usd: verified, reported_subtotal_usd: sum(reported, (r) => r.result.observed_usd),
    prices_missing: started.length - reported.length, accounted_usd: sum(started, charged) / 1e9 };
}

// * Completion already includes reasoning. Only verified usage enters the distributions, including censored replies.
function generationStats(rows) {
  const priced = rows.filter(metered);
  const distribution = (key) => {
    const values = priced.map((r) => r.result.usage[key]).filter(Number.isSafeInteger);
    return { n: values.length, p95: percentile(values, 0.95), max: values.length ? Math.max(...values) : null };
  };
  return { length: rows.filter((r) => r.result?.finish === 'length').length,
    completion_tokens: distribution('completion_tokens'), reasoning_tokens: distribution('reasoning_tokens') };
}

function measurements(rows, charged) {
  const started = rows.filter((r) => r.reserve);
  const spend = costs(started, charged);
  const n = rows.filter(solved).length;
  const finished = rows.filter(completed).length;
  return { planned: rows.length, started: started.length, verified_metered: rows.filter(metered).length,
    completed: finished, truncated: ids(rows.filter((r) => r.result?.reason === 'truncated')),
    invalid_format: ids(rows.filter((r) => r.result?.reason === 'invalid_answer')), valid_contract: rows.filter(valid).length,
    solved: n, exact_itt: ratio(n, rows.length), accuracy_completed: ratio(n, finished),
    ...spend, usd_per_solved: spend.observed_usd === null ? null : ratio(spend.observed_usd, n),
    accounted_per_solved: ratio(spend.accounted_usd, n), ...generationStats(rows) };
}

// * A correct absence marker is not a source fact. Track exact actions and literal source values separately.
function priorControl(rows, charged) {
  const cold = rows.filter((r) => valid(r) && r.result.usage.cached_tokens === 0);
  const suspects = rows.filter((r) => r.result?.source_hits?.some(Boolean));
  const probes = rows.map((r) => ({
    fixture: r.fixture, answerable_with_context: r.answerable, status: r.result?.reason ?? r.result?.status
      ?? (r.reserve ? 'unresolved' : 'unstarted'),
    cached_tokens: r.result?.usage.cached_tokens ?? null, exact: valid(r) ? solved(r) : null,
    matched_slots: r.result?.slots?.matched ?? null, source_hits: r.result?.source_hits ?? null,
    explicit_price_refusal: valid(r) ? (!r.answerable && matches(r, 1)) || r.result.slots.extra_refusals > 0 : null,
    extra_substantive_reply: valid(r) ? r.result.slots.extra_replies > 0 : null,
    absent_price_invention: valid(r) && !r.answerable ? r.result.slots.extra_replies > 0 : null,
  }));
  return { ...measurements(rows, charged),
    valid_verified_cold: cold.length, full_matches: ids(rows.filter(solved)), suspected_prior: ids(suspects),
    source_hits: sum(probes, (p) => p.source_hits?.filter(Boolean).length ?? 0),
    observed_source_slots: sum(probes, (p) => p.source_hits?.filter((v) => v !== null).length ?? 0),
    interpretation: suspects.length ? 'POSSIBLE_LANGUAGE_PRIOR'
      : cold.length === rows.length ? 'NO_OBSERVED_HIT' : 'INCOMPLETE_CONTROL',
    probes };
}

function outcomes(rows, charged) {
  const started = rows.filter((r) => r.reserve);
  const settled = started.filter((r) => r.result);
  const priced = started.filter(metered);
  const present = rows.filter((r) => r.answerable);
  const absent = rows.filter((r) => !r.answerable);
  const pricedAnswer = (r) => valid(r) && (r.result.slots.matched[1] || r.result.slots.extra_refusals > 0
    || (r.answerable ? r.result.slots.extra_price_replies : r.result.slots.extra_replies) > 0);
  const knownAbsent = absent.filter(pricedAnswer);
  const inventions = knownAbsent.filter((r) => r.result.slots.extra_replies > 0);
  const falseRefusals = present.filter((r) => valid(r) && r.result.slots.extra_refusals > 0);
  const dual = rows.filter((r) => r.dual);
  const cacheHits = priced.filter((r) => r.result.usage.cached_tokens > 0);
  const tokens = Object.fromEntries(['prompt_tokens', 'cached_tokens', 'completion_tokens', 'reasoning_tokens'].map((k) =>
    [k, priced.length ? sum(priced, (r) => r.result.usage[k]) : null]));
  const latencies = settled.map((r) => r.result.api_ms);
  return { ...measurements(rows, charged), sent_with_result: settled.length, unstarted: rows.length - started.length,
    unresolved: started.length - settled.length, technical_failures: settled.length - priced.length,
    outside_neutral: ids(rows.filter((r) => valid(r) && r.result.slots.outside_neutral)),
    matched_slots: sum(rows, (r) => positions(r).filter((i) => matches(r, i)).length), expected_slots: sum(rows, (r) => r.gold.length),
    pickup_exact: rows.filter((r) => matches(r, 0)).length, price_exact: rows.filter((r) => matches(r, 1)).length,
    dual: { planned: dual.length, both_routes_exact: dual.filter((r) => matches(r, 2) && matches(r, 3)).length,
      whole_exact: dual.filter(solved).length, missing_cards: ids(dual.filter((r) => missing(r, 'capabilities').length)) },
    answerable: present.length, classified_answerable: present.filter(pricedAnswer).length, false_refusals: ids(falseRefusals),
    unanswerable: absent.length, classified_unanswerable: knownAbsent.length, inventions: ids(inventions),
    classified_invention_upper_95: upper95(inventions.length, knownAbsent.length),
    api_ms: { n: latencies.length, p50: percentile(latencies, 0.5), p95: percentile(latencies, 0.95) },
    tokens, cache_hits: cacheHits.length, cached_fraction: ratio(tokens.cached_tokens, tokens.prompt_tokens),
    first_hit: priced.some((r) => r.arm_sequence === 1) ? cacheHits.some((r) => r.arm_sequence === 1) : null,
    later_trials: priced.filter((r) => r.arm_sequence > 1).length,
    later_hits: cacheHits.filter((r) => r.arm_sequence > 1).length,
    prefixes: new Set(rows.map((r) => r.shared_prefix_sha256)).size, prefix_o200k: rows[0].prefix_o200k_reference,
    positions: rows.map((r) => r.position), design_retrieval: coverage(rows), attempted_retrieval: coverage(started),
    routes: [...Map.groupBy(settled, (r) => JSON.stringify(r.result.route))].map(([route, xs]) => ({ ...JSON.parse(route), n: xs.length })),
    failures: started.filter((r) => !solved(r)).map((r) => ({ fixture: r.fixture,
      reason: r.result ? r.result.reason ?? 'incorrect' : 'unresolved',
      missing_matches: valid(r) ? positions(r).filter((i) => !matches(r, i)) : null })) };
}

// * Episode-level pairing counts truncations and invalid outputs as failures. Unsent rows cannot invent a discordance.
function compare(rows, baseline) {
  const pairs = rows.map((a, i) => ({ a, b: baseline[i] })).filter(({ a, b }) => metered(a) && metered(b));
  const deltas = pairs.map(({ a, b }) => Number(solved(a)) - Number(solved(b)));
  const changed = (d) => pairs.filter((_, i) => deltas[i] === d).map(({ a }) => a.fixture);
  const gained = changed(1), lost = changed(-1);
  const both = pairs.filter(({ a, b }) => solved(a) && solved(b)).length;
  const neither = pairs.length - gained.length - lost.length - both;
  const slotLosses = pairs.flatMap(({ a, b }) => positions(a).filter((i) => matches(b, i) && !matches(a, i))
    .map((slot) => ({ fixture: a.fixture, slot })));
  return { planned: rows.length, verified_pairs: pairs.length, gained, lost, both, neither, slot_losses: slotLosses,
    planned_itt_gap: (rows.filter(solved).length - baseline.filter(solved).length) / rows.length,
    paired_score: pairedScoreBounds(both, gained.length, lost.length, neither),
    paired_bootstrap: pairedBootstrapMeanCi(deltas, { resamples: 4096, seed: 5071 }),
    mcnemar_two_sided_p: pairs.length ? exactMcNemar(gained.length, lost.length).p_value : null };
}

function adjust(comparisons) {
  const ordered = Object.values(comparisons).filter((p) => p.mcnemar_two_sided_p !== null)
    .sort((a, b) => a.mcnemar_two_sided_p - b.mcnemar_two_sided_p);
  let next = 1;
  for (let i = ordered.length - 1; i >= 0; i--) {
    next = Math.min(next, ordered[i].mcnemar_two_sided_p * POLICY.family / (i + 1));
    ordered[i].bh_q = next;
  }
}

function screen(arms, comparisons, prior) {
  if (prior.verified_metered !== prior.planned || ARMS.some((a) => arms[a].verified_metered !== arms[a].planned)) {
    return { choice: null, reason: 'incomplete' };
  }
  const base = arms[STACK];
  const blockers = Object.fromEntries(ARMS.filter((a) => a !== CONTROL).map((a) => {
    const s = arms[a];
    const reasons = [];
    if (s.solved < POLICY.min_exact) reasons.push('exact');
    if (s.truncated.length) reasons.push('length');
    if (s.invalid_format.length) reasons.push('invalid_format');
    if (s.outside_neutral.length) reasons.push('outside_neutral');
    if (s.classified_answerable !== s.answerable || s.classified_unanswerable !== s.unanswerable) reasons.push('missing_price_answer');
    if (s.inventions.length > POLICY.max_absent_inventions) reasons.push('invention');
    if (s.false_refusals.length > POLICY.max_false_refusals) reasons.push('false_refusal');
    if (Object.values(s.design_retrieval).some((v) => v.needed !== v.retained)) reasons.push('source_loss');
    if (a !== STACK) {
      if (comparisons[a].lost.length > POLICY.max_exact_losses || comparisons[a].slot_losses.length) reasons.push('new_loss');
      if (s.usd_per_solved === null || (base.usd_per_solved !== null && s.usd_per_solved >= base.usd_per_solved)) {
        reasons.push('no_saving');
      }
    }
    return [a, reasons];
  }));
  const candidates = ARMS.filter((a) => a !== STACK && a !== CONTROL && !blockers[a].length);
  candidates.sort((a, b) => arms[b].solved - arms[a].solved || arms[a].usd_per_solved - arms[b].usd_per_solved);
  if (candidates.length) return { choice: candidates[0], reason: 'measured_single_removal', eligible: candidates, blockers };
  return blockers[STACK].length ? { choice: null, reason: 'screen_failed', blockers } : { choice: STACK, reason: 'retain_stack', blockers };
}

// * The historical control supplies descriptive contrasts only. It cannot certify the strongest delta baseline in section 6.
function legacyContrast(arms, groups, choice) {
  if (!choice) return null;
  const selected = arms[choice], old = arms[CONTROL];
  const { paired_score, gained, lost } = compare(groups.get(choice), groups.get(CONTROL));
  const allPresent = [selected, old].every((s) => s.classified_answerable === s.answerable);
  return { arm: choice, baseline: CONTROL, gained, lost, paired_score,
    ni_lower_at_least_minus_3pp: paired_score.lower_onesided_95 >= POLICY.ni_margin,
    invention_upper_at_most_5pct: selected.classified_invention_upper_95 <= 0.05,
    false_refusal_increase: allPresent ? selected.false_refusals.length / selected.answerable
      - old.false_refusals.length / old.answerable : null,
    saving_fraction: old.usd_per_solved > 0 ? 1 - selected.usd_per_solved / old.usd_per_solved : null };
}

function pairOutcome(row) {
  const { result } = row;
  return { status: result?.reason ?? result?.status ?? (row.reserve ? 'unresolved' : 'unstarted'),
    finish: result?.finish ?? null, exact: metered(row) ? solved(row) : null, completed: completed(row),
    completion_tokens: result?.usage.completion_tokens ?? null, reasoning_tokens: result?.usage.reasoning_tokens ?? null };
}

// * Join the fixed fixture/arm identities, including every missing repeat. A new length is still censored.
function compareRuns(rows, original, charged) {
  const prior = rows.map(({ id, fixture, arm }) => ({ id, fixture, arm, ...original.records.get(id) }));
  const groups = Map.groupBy(prior, (r) => r.arm);
  const pairs = prior.map(({ id, fixture, arm, ...record }, i) => {
    const repeat = pairOutcome(rows[i]);
    const band = !repeat.completed ? 'unknown' : repeat.completion_tokens > CAP ? 'over_512' : 'at_most_512';
    return { id, fixture, arm, original: pairOutcome(record), repeat, repeat_completion_band: band };
  });
  const lengths = pairs.filter((p) => p.original.status === 'truncated');
  const byBand = Object.fromEntries(['over_512', 'at_most_512', 'unknown'].map((band) => {
    const cohort = lengths.filter((p) => p.repeat_completion_band === band);
    return [band, { n: cohort.length, exact: cohort.filter((p) => p.repeat.exact).length,
      no_context: cohort.filter((p) => p.arm === NO_CONTEXT).length }];
  }));
  return { wave: WAVE, max_tokens: CAP, journal_sha256: original.sha256, frozen: original.sha256 === REPEAT.original_sha256,
    ...generationStats(prior), arms: Object.fromEntries(ARMS.map((arm) => [arm, measurements(groups.get(arm), charged)])),
    no_context: measurements(groups.get(NO_CONTEXT), charged),
    previous_length: { n: lengths.length, by_repeat_completion: byBand }, pairs };
}

/** Keep the historical comparison descriptive and independent of the repeat's screening and costs. */
export function summarize(plan, records, charged, original) {
  const rows = plan.jobs.map(({ audit, gold }) => ({ ...audit, gold, ...records.get(audit.id) }));
  const groups = Map.groupBy(rows, (r) => r.arm);
  const arms = Object.fromEntries(ARMS.map((arm) => [arm, outcomes(groups.get(arm), charged)]));
  const comparisons = Object.fromEntries(ARMS.slice(1).map((a) => [a, compare(groups.get(a), groups.get(STACK))]));
  adjust(comparisons);
  const prior = priorControl(groups.get(NO_CONTEXT), charged);
  const screening = screen(arms, comparisons, prior);
  return { planned: rows.length, started: records.size, unstarted: rows.length - records.size,
    sent_with_result: rows.filter((r) => r.result).length, unresolved: rows.filter((r) => r.reserve && !r.result).length,
    verified_metered: rows.filter(metered).length, ...generationStats(rows), factors: FACTORS, policy: POLICY,
    paired_episodes: groups.get(STACK).length, no_context: prior,
    arms, comparisons_vs_step1: comparisons, screening, selected_vs_old_full: legacyContrast(arms, groups, screening.choice),
    ...(plan.wave === REPEAT.wave ? { comparison: original ? compareRuns(rows, original, charged) : null } : {}),
    deployment: 'INCONCLUSIVE', strongest_text_with_delta_measured: false };
}
