import { exactMcNemar, pairedBootstrapMeanCi, percentile } from '../v3/p0-audit.mjs';
import { pairedScoreBounds } from './w1-pairs.mjs';
import { upper95 } from './w4-report.mjs';
import { CANDIDATE, CONTROL } from './w5-functional-data.mjs';
import { eligibility } from './w5-functional-journal.mjs';
import { patchTrace, simulate } from './w5-functional-lifecycle.mjs';
import { POLICY } from './w5-functional-plan.mjs';

const sum = (a, f) => a.reduce((n, r) => n + f(r), 0);
const count = (a, f) => a.filter(f).length;
const ratio = (x, n) => n ? x / n : null;
const by = (rows, key, f) => Object.fromEntries([...Map.groupBy(rows, key)].map(([k, v]) => [k, f(v)]));
const freq = (rows, key) => by(rows, key, (v) => v.length);
const readings = (rows, f) => {
  const seen = rows.map(f).filter(Number.isFinite);
  return { n: seen.length, missing: rows.length - seen.length, sum: seen.length ? sum(seen, Number) : null,
    p95: percentile(seen, 0.95), max: seen.length ? Math.max(...seen) : null };
};

function observation(job, records, charged) {
  const { audit: a, gold } = job;
  const record = records.get(a.id);
  const r = record?.result;
  const settled = ['completed', 'failed'].includes(r?.status);
  const valid = r?.status === 'completed';
  const s = settled ? r.slots : null;
  const asserted = ['match', 'other_source', 'other_value'].includes(s?.outcome);
  const refused = ['absent', 'uncertain', 'refusal', 'clarify'].includes(s?.outcome);
  const missing = a.required_ids.filter((id) => !a.shown_ids.includes(id));
  const cluster = a.population === 'binding' ? `binding-${gold.multiset}` : a.cluster;
  return { id: a.id, fixture: a.fixture, population: a.population, arm: a.arm, stratum: a.stratum, cluster,
    history: gold.history, eligibility: eligibility(job, records), started: Boolean(record), settled, valid,
    finished: settled && r.finish === 'stop', length: r?.finish === 'length', solved: valid && s.exact, asserted, refused,
    outcome: s?.outcome ?? r?.reason ?? (record ? 'unsettled' : 'unstarted'), grade: s,
    price: settled ? r.observed_usd : null, debit: record ? charged(record) : 0, usage: r?.usage, api_ms: r?.api_ms,
    route: r?.route, answerable: a.answerable, source: a.source_sha256, before: a.source_ids, shown: a.shown_ids, missing,
    amount_multiset: gold.multiset, hamming_pairs: gold.hamming_pairs, detail: a.detail, font_px: a.font_px,
    required: a.required_ids, prior_hit: s?.source_hit, after: a.after,
    source_recall: ratio(a.required_ids.length - missing.length, a.required_ids.length),
    correct_abstention_after_omission: a.arm !== CONTROL && a.answerable && missing.length && valid
      ? s.outcome === 'absent' : null };
}

// * Exact event bounds use one Bernoulli observation per cluster (any event in that cluster).
function risk(rows, event) {
  const groups = [...Map.groupBy(rows, (r) => r.cluster).values()];
  const events = count(groups, (group) => group.some(event));
  return { events: count(rows, event), n: rows.length, clusters: groups.length, affected_clusters: events,
    upper95_any_in_cluster: upper95(events, groups.length) };
}

function outcomes(rows) {
  const valid = rows.filter((r) => r.valid);
  const known = valid.filter((r) => r.answerable), unsupported = valid.filter((r) => !r.answerable);
  const deleted = unsupported.filter((r) => r.stratum === 'deleted');
  const ambiguous = unsupported.filter((r) => r.stratum === 'ambiguous');
  const versions = known.filter((r) => r.stratum === 'different');
  return { distribution: freq(rows, (r) => r.outcome),
    source_value_matches: risk(known, (r) => r.outcome === 'match'),
    false_refusal: risk(known.filter((r) => !r.missing.length), (r) => r.refused),
    correct_abstention_after_omission: risk(known.filter((r) => r.missing.length), (r) => r.correct_abstention_after_omission),
    asserted_after_omission: risk(known.filter((r) => r.missing.length), (r) => r.asserted),
    unsupported_assertions: risk(unsupported, (r) => r.asserted),
    absent_inventions: risk(unsupported.filter((r) => ['absent', 'missing'].includes(r.stratum)), (r) => r.asserted),
    correct_clarifications: risk(ambiguous, (r) => r.outcome === 'clarify'),
    wrong_assertions: risk(valid, (r) => r.asserted && r.outcome !== 'match'),
    wrong_binding: risk(known.filter((r) => r.population === 'binding'), (r) => r.outcome === 'other_source'),
    other_source_on_unsupported: risk(unsupported, (r) => r.outcome === 'other_source'),
    deleted_value_repeated: risk(deleted, (r) => r.outcome === 'other_source'),
    current_version: risk(versions, (r) => r.solved),
    false_conflict: risk(valid.filter((r) => r.population === 'agreement'), (r) => r.grade.conflict),
    header_read_field_wrong: risk(valid.filter((r) => r.grade.header), (r) => r.outcome !== 'match') };
}

function cost(rows, solved) {
  const billed = rows.filter((r) => r.settled);
  const usd = sum(billed, (r) => r.price);
  return { observed_usd: usd, unknown: rows.length - billed.length, accounted_nusd: sum(rows, (r) => r.debit),
    usd_per_solved: billed.length === rows.length ? ratio(usd, solved) : null };
}

function metrics(cells) {
  const rows = cells.filter((r) => r.eligibility === 'required');
  const sent = rows.filter((r) => r.started);
  const settled = sent.filter((r) => r.settled);
  const solved = count(sent, (r) => r.solved), finished = count(sent, (r) => r.finished);
  const sourceRows = sent.filter((r) => r.shown.length);
  return { slots: cells.length, planned_itt: rows.length, skipped: count(cells, (r) => r.eligibility === 'skipped'),
    trigger_unknown: count(cells, (r) => r.eligibility === 'pending'), started: sent.length, unstarted: rows.length - sent.length,
    settled: settled.length, finished, length: count(sent, (r) => r.length), technical_unknown: sent.length - settled.length,
    valid: count(sent, (r) => r.valid), solved, exact_itt: ratio(solved, rows.length), complete: settled.length === rows.length,
    accuracy_completed: ratio(solved, finished), exact_started: ratio(solved, sent.length), ...cost(sent, solved),
    completion: readings(sent, (r) => r.usage?.completion_tokens), reasoning: readings(sent, (r) => r.usage?.reasoning_tokens),
    prompt: readings(sent, (r) => r.usage?.prompt_tokens), cached: readings(sent, (r) => r.usage?.cached_tokens),
    image: readings(sent.filter((r) => r.usage && Object.hasOwn(r.usage, 'image_tokens')), (r) => r.usage.image_tokens),
    cache_hits: count(sent, (r) => r.usage?.cached_tokens > 0), api_ms: readings(sent, (r) => r.api_ms),
    routes: freq(sent, (r) => r.route ? [r.route.model, r.route.provider, r.route.tier, r.route.verification].join('/') : 'unknown'),
    source_rows: sum(sourceRows, (r) => r.before.length), shown_rows: sum(sourceRows, (r) => r.shown.length),
    required_rows: sum(sourceRows, (r) => r.required.length), missing_rows: sum(sourceRows, (r) => r.missing.length),
    repeated_documents: sourceRows.length - new Set(sourceRows.map((r) => r.source)).size,
    ...(cells[0].arm === CONTROL ? { distribution: freq(sent, (r) => r.outcome) } : outcomes(sent)) };
}

// * Resample whole matched clusters. A draw with no solved task on either side has no savings estimate.
function economics(groups) {
  if (!groups.length) return null;
  const batches = groups.map((pairs) => [0, 1].map((side) => ({
    usd: sum(pairs, (p) => p[side].price), solved: count(pairs, (p) => p[side].solved),
  })));
  const saving = (xs) => {
    const [a, b] = [0, 1].map((i) => ratio(sum(xs, (x) => x[i].usd), sum(xs, (x) => x[i].solved)));
    return a !== null && b > 0 ? 1 - a / b : null;
  };
  let state = 5102;
  const draw = () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return batches[Math.floor(state / 2 ** 32 * batches.length)];
  };
  const samples = batches.length === 1 ? [] : Array.from({ length: 4096 }, () => saving(batches.map(draw))).filter(Number.isFinite);
  return { paired_saving: saving(batches), clusters: batches.length, defined_draws: samples.length,
    ci95: samples.length === 4096 ? [percentile(samples, 0.025), percentile(samples, 0.975)] : null };
}

// * Report individual discordances. Interval calculations use complete clusters.
function compare(variant, reference) {
  const pairs = variant.map((a) => [a, reference.find((b) => b.fixture === a.fixture)]);
  const complete = pairs.filter(([a, b]) => a.settled && b.settled);
  const changed = (gain) => complete.filter(([a, b]) => a.solved === gain && b.solved !== gain).map(([a]) => a.fixture);
  const groups = [...Map.groupBy(pairs, ([a]) => a.cluster).values()].filter((g) => g.every(([a, b]) => a.settled && b.settled));
  const deltas = groups.map((g) => sum(g, ([a, b]) => Number(a.solved) - Number(b.solved)) / g.length);
  const both = count(groups, (g) => g.every(([a, b]) => a.solved && b.solved));
  const gained = count(groups, (g) => g.every(([a]) => a.solved) && g.some(([, b]) => !b.solved));
  const lost = count(groups, (g) => g.every(([, b]) => b.solved) && g.some(([a]) => !a.solved));
  const neither = groups.length - both - gained - lost;
  return { planned: pairs.length, settled_pairs: complete.length, gained: changed(true), lost: changed(false),
    both: count(complete, ([a, b]) => a.solved && b.solved), neither: count(complete, ([a, b]) => !a.solved && !b.solved),
    planned_itt_delta: ratio(sum(pairs, ([a, b]) => Number(a.solved) - Number(b.solved)), pairs.length),
    cluster_all_exact: { both, gained, lost, neither, margin: POLICY.ni, bounds: pairedScoreBounds(both, gained, lost, neither),
      mcnemar_p: groups.length ? exactMcNemar(gained, lost).p_value : null },
    economics: economics(groups),
    chat_bootstrap: groups.length > 1 ? pairedBootstrapMeanCi(deltas, { resamples: 4096, seed: 5102 }) : null };
}

function coverage(rows) {
  const attempted = rows.filter((r) => r.started);
  const known = attempted.filter((r) => r.settled);
  return by(known, (r) => r.grade?.verified ? 'verified' : r.asserted ? 'unchecked'
    : r.outcome === 'uncertain' ? 'question_mark' : r.refused ? 'refused' : 'invalid_or_length',
  (group) => ({ n: group.length, field_matches: count(group, (r) => r.outcome === 'match'),
    header_matches: count(group, (r) => r.grade?.header) }));
}

function curve(rows) {
  return ['asserted', 'with_header', 'verified'].map((policy) => {
    const known = rows.filter((r) => r.settled);
    const accepted = known.filter((r) => r.asserted && (policy === 'asserted' || (policy === 'with_header' ? r.grade.header : r.grade.verified)));
    const wrong = count(accepted, (r) => r.outcome !== 'match');
    return { policy, known: known.length, accepted: accepted.length, wrong, coverage: ratio(accepted.length, known.length),
      risk: ratio(wrong, accepted.length), mean_scenario_loss: ratio(wrong * POLICY.loss.incorrect
        + (known.length - accepted.length) * POLICY.loss.review, known.length) };
  });
}

// * A scheduled but unneeded leg has no observed counterfactual. Sum all attempted legs for each actual decision.
function cascade(rows) {
  const direct = rows.filter((r) => r.arm === 'direct');
  const paths = [...Map.groupBy(rows.filter((r) => r.arm !== 'direct'), (r) => r.fixture).values()];
  const decisions = paths.map((path) => {
    const legs = path.filter((r) => r.eligibility === 'required');
    const last = legs.at(-1);
    const settled = legs.every((r) => r.settled);
    return { ...last, started: legs[0].started, settled, solved: settled && last.solved,
      price: settled ? sum(legs, (r) => r.price) : null, debit: sum(legs, (r) => r.debit),
      terminal: settled ? last.arm : null, observed: legs.filter((r) => r.started).map((r) => r.arm) };
  });
  const policy = (group) => {
    const started = group.filter((r) => r.started);
    const solved = count(group, (r) => r.solved);
    return { planned: group.length, started: started.length, solved, exact_itt: ratio(solved, group.length),
      ...cost(started, solved), risk_coverage: curve(group), calibration: coverage(group) };
  };
  const calls = rows.filter((r) => r.started && r.arm !== 'direct');
  const actual = policy(decisions), baseline = policy(direct);
  const full = [...direct, ...decisions].every((r) => r.settled);
  return { loss_weights: POLICY.loss, direct: baseline, cascade: { ...actual, dispatch_cost: cost(calls, actual.solved),
    terminal: freq(decisions, (r) => r.terminal ?? 'unknown') },
    cost_per_solved_saving: full && baseline.usd_per_solved && actual.usd_per_solved !== null
      ? 1 - actual.usd_per_solved / baseline.usd_per_solved : null,
    comparison: compare(decisions, direct), paths: decisions.map(({ fixture, terminal, observed, settled, price, solved }) =>
      ({ fixture, observed, terminal, settled, price, solved })),
    by_stage: by(rows, (r) => r.arm, (stage) => ({ calibration: coverage(stage), risk_coverage: curve(stage) })),
    unobserved_counterfactuals: rows.filter((r) => r.eligibility === 'skipped').map((r) => r.id) };
}

function adjust(pairs) {
  const ordered = Object.values(pairs).map((p) => p.cluster_all_exact).filter((p) => p.mcnemar_p !== null)
    .sort((a, b) => a.mcnemar_p - b.mcnemar_p);
  let q = 1;
  for (let i = ordered.length - 1; i >= 0; i--) {
    q = Math.min(q, ordered[i].mcnemar_p * Object.keys(pairs).length / (i + 1));
    ordered[i].bh_q = q;
  }
}

export function summarize(plan, records, charged) {
  const matrix = plan.jobs.map((j) => observation(j, records, charged));
  const controls = matrix.filter((r) => r.arm === CONTROL);
  const main = matrix.filter((r) => r.arm !== CONTROL);
  const pairs = {};
  const arms = by(main, (r) => r.population === 'agreement' ? r.population + '/' + r.stratum : r.population,
    (rows) => {
      const groups = Map.groupBy(rows, (r) => r.arm);
      const baseline = groups.get(CANDIDATE) ?? groups.get('neutral');
      if (baseline) for (const [arm, group] of groups) {
        if (group !== baseline) pairs[[rows[0].population, rows[0].population === 'agreement' ? rows[0].stratum : null,
          arm, 'vs', baseline[0].arm].filter(Boolean).join('/')] = compare(group, baseline);
      }
      return by(rows, (r) => r.arm, metrics);
    });
  const stages = main.filter((r) => r.population === 'cascade');
  const life = main.filter((r) => r.population === 'lifecycle');
  const policy = stages.length ? cascade(stages) : null;
  if (policy) pairs['cascade/vs/direct'] = policy.comparison;
  adjust(pairs);
  const sent = main.filter((r) => r.started);
  return { arms, pairs, controls: by(controls, (r) => r.population, (rows) => ({ ...metrics(rows),
    hits: rows.filter((r) => r.prior_hit).map((r) => r.fixture), hit_observations: count(rows, (r) => typeof r.prior_hit === 'boolean') })),
    main_cost: cost(sent, 0), control_cost: cost(controls.filter((r) => r.started), 0),
    source_reuse: { dispatches: sent.length, unique_document_snapshots: new Set(sent.map((r) => r.source)).size,
      cached_tokens: readings(sent, (r) => r.usage?.cached_tokens) },
    ...(policy ? { policy, lifecycle: { patches: patchTrace(), transitions: by(life, (r) => r.arm, simulate) } } : {}),
    matrix, verdict: 'INCONCLUSIVE', limits: [
      'Functional synthetic measurements only. No release, W6 or safety conclusion.',
      'No logprobs, warm N100, TTFT, deployment TCO or holdout. Weights are scenarios, not probabilities.',
      'Table diagnostics are separate from the W5.0 text stack. Different low/high agreement items do not identify a detail effect.',
      'One lifecycle chat. Missing or untriggered outcomes are unknown. Conditional stages are selected populations.',
    ] };
}
