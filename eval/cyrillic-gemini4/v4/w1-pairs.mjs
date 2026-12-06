import { exactMcNemar, percentile } from '../v3/p0-audit.mjs';

const Z95 = 1.6448536269514722;
const sum = (values) => values.reduce((acc, value) => acc + value, 0);
const rate = (n, total) => total > 0 ? n / total : null;
const NS = 1e9;
const DRAW_COUNT = 4096;
const observed = (row) => row.result?.status === 'completed';
const correct = (row) => Number(observed(row) && row.result.score.exact);

function wilson(p, n, z) {
  const z2 = z ** 2;
  const center = (p + z2 / (2 * n)) / (1 + z2 / n);
  const radius = z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n) / (1 + z2 / n);
  return [Math.max(0, center - radius), Math.min(1, center + radius)];
}

/** Newcombe (1998), section 5, method 10: Wilson marginals and the continuity-corrected positive association. */
function newcombe(both, gained, lost, neither, z) {
  const n = both + gained + lost + neither;
  if (!n) return null;
  const a = (both + gained) / n;
  const b = (both + lost) / n;
  const scale = Math.sqrt((both + gained) * (lost + neither) * (both + lost) * (gained + neither));
  const cross = both * neither - gained * lost;
  const phi = scale ? (cross > 0 ? Math.max(cross - n / 2, 0) : cross) / scale : 0;
  const [al, au] = wilson(a, n, z);
  const [bl, bu] = wilson(b, n, z);
  const radius = (x, y) => Math.sqrt(Math.max(0, x * x + y * y - 2 * phi * x * y));
  return { difference: a - b, lower: Math.max(-1, a - b - radius(a - al, bu - b)),
    upper: Math.min(1, a - b + radius(au - a, b - bl)) };
}

export function pairedScoreBounds(both, gained, lost, neither) {
  const bounds = newcombe(both, gained, lost, neither, Z95);
  return bounds ? { difference: bounds.difference, lower_onesided_95: bounds.lower, upper_onesided_95: bounds.upper } : null;
}

function armTable(rows) {
  const started = rows.filter((r) => r.reserve);
  const completed = started.filter(observed);
  const solved = sum(started.map(correct));
  const answered = started.filter((r) => r.answerable);
  const solvedPresent = sum(answered.map(correct));
  const billed = started.filter((r) => r.result?.observed_usd != null);
  const spend = sum(billed.map((r) => r.result.observed_usd));
  const classified = completed.filter((r) => r.result.score.valid);
  const absent = classified.filter((r) => !r.answerable);
  const present = classified.filter((r) => r.answerable);
  const confab = absent.filter((r) => r.result.score.confabulation).length;
  const latency = started.flatMap((r) => r.result ? [r.result.at - r.result.sent_at] : []);
  return { planned: rows.length, dispatched: started.length, unrun: rows.length - started.length, completed: completed.length, solved,
    exact_itt_dispatched: rate(solved, started.length), exact_itt_planned_lower_bound: rate(solved, rows.length),
    exact_itt_planned: started.length === rows.length ? rate(solved, rows.length) : null, accuracy_completed: rate(solved, completed.length),
    solved_answerable: solvedPresent, answerable_itt_dispatched: rate(solvedPresent, answered.length),
    solved_unanswerable: solved - solvedPresent, unanswerable_itt_dispatched: rate(solved - solvedPresent, started.length - answered.length),
    known_cost_usd: spend, prices_missing: started.length - billed.length,
    usd_per_solved: billed.length === started.length ? rate(spend, solved) : null,
    reserved_exposure_usd: sum(started.map((r) => r.reserve.reserve_nusd)) / NS,
    verified_cold: started.filter((r) => r.result?.usage.cached_tokens === 0 && r.result.route.verification === 'verified').length,
    cache_hits: started.filter((r) => r.result?.usage.cached_tokens > 0).length,
    unknown_cache: started.filter((r) => r.result?.usage.cached_tokens == null).length,
    invalid_answers: completed.length - classified.length,
    valid_unanswerable: absent.length, confabulations: confab,
    confabulation_rate_valid: rate(confab, absent.length),
    zero_event_cp_upper_95: absent.length && !confab ? 1 - 0.05 ** (1 / absent.length) : null,
    valid_answerable: present.length, false_refusals: present.filter((r) => r.result.score.false_refusal).length,
    latency_ms_n: latency.length, latency_ms_p50: percentile(latency, 0.5), latency_ms_p95: percentile(latency, 0.95),
    preprocess_ms_p50: percentile(started.map((r) => r.reserve.preprocess_ms).filter(Number.isFinite), 0.5),
    preprocess_ms_p95: percentile(started.map((r) => r.reserve.preprocess_ms).filter(Number.isFinite), 0.95),
    preprocess_cpu_ms_p95: percentile(started.map((r) => r.reserve.preprocess_cpu_ms).filter(Number.isFinite), 0.95),
    index_build_cpu_ms_p95: percentile(started.map((r) => r.reserve.index_build_cpu_ms).filter(Number.isFinite), 0.95),
    state_counts: Object.fromEntries([...new Set(started.map((r) => r.result?.reason ?? r.result?.status ?? 'unresolved_reservation'))]
      .map((status) => [status, started.filter((r) => (r.result?.reason ?? r.result?.status ?? 'unresolved_reservation') === status).length])),
  };
}

// * Swap both labels together for all members of a relation family. Enumerate signs exactly, omitting zero contributions.
function clusterTail(groups) {
  const gains = groups.map((g) => sum(g.map((r) => r.delta))).filter(Boolean);
  let distribution = [0];
  for (const d of gains) distribution = distribution.flatMap((x) => [x + d, x - d]);
  return distribution.filter((x) => x >= sum(gains)).length / distribution.length;
}

function seededUniform() {
  let state = 0x13ef219d;
  return () => {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
}

// * Preserve the prose/relation mix, draw entire clusters, and recompute ratios from summed successes and costs.
function bootstrap(groups) {
  if (!groups.length) return null;
  const rng = seededUniform();
  const strata = [...Map.groupBy(groups, (g) => g[0].a.family).values()];
  const gains = [], costs = [], latencies = [];
  for (let iter = 0; iter < DRAW_COUNT; iter++) {
    const rows = strata.flatMap((s) => s.flatMap(() => s[Math.floor(rng() * s.length)]));
    gains.push(sum(rows.map((r) => r.delta)) / rows.length);
    const aSolved = sum(rows.map((r) => correct(r.a))), bSolved = sum(rows.map((r) => correct(r.b)));
    if (aSolved && bSolved && rows.every(({ a, b }) => a.result?.observed_usd != null && b.result?.observed_usd != null)) {
      costs.push(sum(rows.map((r) => r.a.result.observed_usd)) / aSolved - sum(rows.map((r) => r.b.result.observed_usd)) / bSolved);
    }
    if (rows.every(({ a, b }) => a.result && b.result)) {
      const latency = (r) => r.result.at - r.result.sent_at;
      latencies.push(percentile(rows.map((r) => latency(r.a)), 0.95) - percentile(rows.map((r) => latency(r.b)), 0.95));
    }
  }
  const limits = (xs) => xs.length === DRAW_COUNT ? [percentile(xs, 0.05), percentile(xs, 0.95)] : null;
  return { draws: DRAW_COUNT, exact_one_sided_95: limits(gains), cost_per_solved_difference_one_sided_95: limits(costs),
    accuracy_lower_onesided_97_5: percentile(gains, 0.025),
    cost_difference_upper_onesided_97_5: costs.length === DRAW_COUNT ? percentile(costs, 0.975) : null,
    p95_ms_difference_one_sided_95: limits(latencies) };
}

function contrast(map, first, second, family) {
  const aRows = family ? map.get(first).filter((r) => r.family === family) : map.get(first);
  const bRows = new Map(map.get(second).map((r) => [r.fixture, r]));
  const pairs = aRows.filter((a) => a.reserve && bRows.get(a.fixture).reserve).map((a) => {
    const b = bRows.get(a.fixture);
    return { a, b, delta: correct(a) - correct(b) };
  });
  const gained = pairs.filter((r) => r.delta === 1).map((r) => r.a.fixture);
  const lost = pairs.filter((r) => r.delta === -1).map((r) => r.a.fixture);
  const both = pairs.filter(({ a, b }) => correct(a) && correct(b)).length;
  const groups = [...Map.groupBy(pairs, (r) => r.a.cluster).values()];
  // * The wrong archive also serves as a genuine archive. Keep each reciprocal prose pair and each relation triple together.
  const shared = second === 'wrong_fs' ? [...Map.groupBy(pairs, ({ a, b }) => a.family === 'relation' ? a.cluster
    : [a.fixture, b.reserve.source_fixture_shown].sort().join('/')).values()] : [];
  const consistent = (r) => ['completed', 'failed'].includes(r.result?.status) && r.result.route.verification === 'verified' && r.result.usage.cached_tokens === 0;
  const independent = second === 'wrong_fs' ? shared : groups;
  return { first, second, family: family ?? 'pooled', paired_dispatched: pairs.length, paired_planned: aRows.length, clusters: groups.length,
    independent_clusters_planned: new Set(aRows.map((r) => second === 'wrong_fs' ? r.shared_archive_cluster : r.cluster)).size,
    independent_clusters: independent.length,
    complete_verified_cold: pairs.length === aRows.length && pairs.every(({ a, b }) => consistent(a) && consistent(b)),
    gained, lost, both_correct: both, neither_correct: pairs.length - both - gained.length - lost.length,
    descriptive_document_bounds: pairedScoreBounds(both, gained.length, lost.length, pairs.length - both - gained.length - lost.length),
    descriptive_document_mcnemar_two_sided_p: pairs.length ? exactMcNemar(gained.length, lost.length).p_value : null,
    exact_cluster_signflip_superiority_p: groups.length ? clusterTail(groups) : null, cluster_bootstrap: bootstrap(groups),
    ...(second === 'wrong_fs' ? { shared_archive_clusters: shared.length,
      shared_archive_signflip_superiority_p: shared.length ? clusterTail(shared) : null,
      shared_archive_bootstrap: bootstrap(shared) } : {}) };
}

function adjustFdr(tests, pField, qField) {
  const sorted = tests.filter((t) => t[pField] !== null).sort((a, b) => a[pField] - b[pField]);
  let next = 1;
  for (let i = sorted.length - 1; i >= 0; i--) {
    next = Math.min(next, tests.length * sorted[i][pField] / (i + 1));
    sorted[i][qField] = next;
  }
}

export function memoryStatistics(records, cells, arms) {
  const rows = cells.map((cell) => ({ ...cell, ...records.get(cell.id) }));
  const map = Map.groupBy(rows, (r) => r.arm);
  const tables = Object.fromEntries(arms.map((arm) => [arm, armTable(map.get(arm))]));
  const visualTests = ['wrong_fs', 'blank_fs', 'fs'].map((arm) => contrast(map, 'g4t_fs', arm));
  for (const t of visualTests) {
    t.independent_cluster_superiority_p = t.second === 'wrong_fs' ? t.shared_archive_signflip_superiority_p : t.exact_cluster_signflip_superiority_p;
  }
  adjustFdr(visualTests, 'exact_cluster_signflip_superiority_p', 'cluster_superiority_bh_q');
  adjustFdr(visualTests, 'independent_cluster_superiority_p', 'independent_cluster_bh_q');
  const byFamily = Object.fromEntries(['prose', 'relation'].map((family) => [family, contrast(map, 'g4t_fs', 'wrong_fs', family)]));
  const economy = ['bm25', 'compact'].map((arm) => contrast(map, arm, 'g4t_fs'));
  const full = contrast(map, 'g4t_fs', 'text');
  const pixel = visualTests[0];
  const causalKill = pixel.complete_verified_cold
    ? pixel.descriptive_document_bounds.difference < 0.15 || pixel.independent_cluster_bh_q >= 0.05 : null;
  const relationDirection = byFamily.relation.complete_verified_cold ? byFamily.relation.descriptive_document_bounds.difference : null;
  const bindingsSupported = causalKill === false && relationDirection !== null && relationDirection > 0;
  const prior = map.get('no_context').filter((r) => r.answerable);
  const priorKnown = prior.filter((r) => observed(r) && r.result.score.valid && r.result.usage.cached_tokens === 0);
  const priorHits = prior.filter((r) => r.result?.score?.exact);
  const priorFlag = priorHits.length ? 'POSSIBLE_LANGUAGE_PRIOR' : (priorKnown.length === prior.length ? 'NO_OBSERVED_HIT' : 'INCOMPLETE_CONTROL');
  const dominance = economy.map((c) => {
    const t = tables[c.first], r = tables.g4t_fs;
    const bounds = c.cluster_bootstrap;
    const measurable = c.complete_verified_cold && t.usd_per_solved !== null && r.usd_per_solved !== null;
    const point = measurable ? c.descriptive_document_bounds.difference >= -0.03 && t.usd_per_solved < r.usd_per_solved : null;
    const ni = measurable ? c.descriptive_document_bounds.lower_onesided_95 >= -0.03 && bounds.exact_one_sided_95[0] >= -0.03 : null;
    const cheaper = measurable && bounds.cost_per_solved_difference_one_sided_95 !== null
      ? bounds.cost_per_solved_difference_one_sided_95[1] < 0 : null;
    // * Two text alternatives can independently close the branch. Use Bonferroni simultaneous one-sided bounds for selection.
    const adjusted = measurable ? newcombe(c.both_correct, c.gained.length, c.lost.length, c.neither_correct, 1.959963984540054) : null;
    const simultaneous = measurable && bounds.cost_difference_upper_onesided_97_5 !== null
      ? adjusted.lower >= -0.03 && bounds.accuracy_lower_onesided_97_5 >= -0.03 && bounds.cost_difference_upper_onesided_97_5 < 0 : null;
    return { text_arm: c.first, point_dominance: point, noninferior_with_bounds: ni, saving_with_bounds: cheaper,
      simultaneous_accuracy_lower: adjusted?.lower ?? null, simultaneous_dominance: simultaneous,
      established: measurable && cheaper !== null ? ni && cheaper : null };
  });
  const economicKill = dominance.some((d) => d.established === true);
  const unresolvedDominance = dominance.some((d) => d.established === null || (d.point_dominance && !d.established));
  const strongest = economy.filter((c) => c.complete_verified_cold && tables[c.first].usd_per_solved != null)
    .sort((a, b) => tables[a.first].usd_per_solved - tables[b.first].usd_per_solved)[0]?.first ?? null;
  return { planned: cells.length, reserved: records.size, arms: tables, paired: [...visualTests, ...economy, full], pixel_contrasts_by_family: byFamily,
    strata: Object.fromEntries(['family', 'stress'].map((field) => [field, [...Map.groupBy(rows, (r) => `${r.arm}/${r[field]}`)].map(([key, rs]) => ({ key, ...armTable(rs) }))])),
    decision_w1_1: { pixel_screen_kill: causalKill, economically_dominant_text: dominance, lowest_observed_text_usd_per_solved: strongest,
      relation_binding_screen: bindingsSupported ? 'POSITIVE_DIRECTION_WITH_POOLED_ADVANTAGE' : 'INCONCLUSIVE',
      causal_evidence_qualification: priorFlag,
      answerable_no_context: { planned: prior.length, dispatched: prior.filter((r) => r.reserve).length, valid_verified_cold: priorKnown.length,
        verified_itt_exact: sum(prior.map(correct)), returned_exact_fixtures: priorHits.map((r) => r.fixture), interpretation: priorFlag },
      screen: causalKill || economicKill ? 'NO-GO' : (bindingsSupported && !unresolvedDominance ? 'SURVIVES_SCREEN' : 'INCONCLUSIVE'),
      section6_confirmation: 'INCONCLUSIVE', limitations: ['W1.1 is a cold screen without the production holdout, security or warm latency confirmation.',
        'Reported Newcombe and McNemar describe paired documents. The pooled Wrong-Doc decision groups reciprocal archives and complete triples. Four relation clusters constrain precision; their direction qualifies the pooled result.',
        'The answerable no-context control qualifies causal interpretation. All assigned items remain in ITT, including any that yield the exact answer without context.',
        'FS-minus-answer is a monetary ablation on the relation stratum. The prose answers are absent from the original factsheets, so its prose intervention is a no-op.',
        'Wording varies across items. Within-fixture paraphrases and model responses to scrambled glyphs are unmeasured. Text baseline difficulty is measured by this pilot only.'] },
    offline_glyph_calibration: rows.filter((r) => r.reserve?.offline_glyph_calibration).map((r) => ({
      fixture: r.fixture, stress: r.stress, ...r.reserve.offline_glyph_calibration })),
    cells: rows.filter((r) => r.reserve).map((r) => ({ id: r.id, cluster: r.cluster, answerable: r.answerable,
      target_page: r.reserve.target_page, status: r.result?.status ?? 'unresolved_reservation', reason: r.result?.reason ?? null,
      score: r.result?.score ?? null, route: r.result?.route ?? null, usage: r.result?.usage ?? null,
      cost_usd: r.result?.observed_usd ?? null, elapsed_ms: r.result ? r.result.at - r.result.sent_at : null,
      bm25_evidence_retrieved: r.arm === 'bm25' ? r.reserve.bm25_chunk_indices.includes(r.reserve.target_chunk_index) : null })) };
}
