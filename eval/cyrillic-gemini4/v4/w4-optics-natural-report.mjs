import { percentile } from '../v3/p0-audit.mjs';
import { pairedScoreBounds } from './w1-pairs.mjs';
import { upper95 } from './w4-report.mjs';
import { CONFIRM } from './w4-optics-confirm-plan.mjs';
import { ARMS } from './w4-optics-plan.mjs';
import { ANALYSIS, FIXTURES, HINTS, MATE, STRATA } from './w4-optics-natural-design.mjs';
import { category, inspectLine } from './w4-optics-natural-grade.mjs';

const sum = (rows, f) => rows.reduce((n, r) => n + f(r), 0);
const ratio = (a, b) => b ? a / b : null;
const mean = (rows, f) => ratio(sum(rows, f), rows.length);
const count = (rows, f) => rows.filter(f).length;
const metered = (r) => ['completed', 'failed'].includes(r.result?.status);
const completed = (r) => metered(r) && r.result.finish === 'stop';
const valid = (r) => r.result?.status === 'completed';
const outcome = (r) => r.result?.reason ?? r.result?.status ?? (r.reserve ? 'pending' : 'unstarted');
const latin = (ch) => /\p{Script=Latin}/u.test(ch);
const by = (rows, key, f) => Object.fromEntries([...Map.groupBy(rows, key)].map(([k, group]) => [k, f(group)]));
const aggregation = (values) => ({ n: values.length, mean: mean(values, (x) => x),
  p95: percentile(values, 0.95), max: values.length ? Math.max(...values) : null });

export function observation(audit, record) {
  const { rows, span, stratum, kind } = FIXTURES.get(audit.key);
  const slots = valid(record ?? {}) ? record.result.slots : null;
  const lines = rows.map((text, i) => inspectLine(text, slots?.[i], span?.line === i
    ? { start: span.start, end: span.start + [...span.text].length } : null));
  const letters = lines.flatMap((l) => l.ambiguous);
  const exact = lines.every((l) => l.exact);
  const guessed = lines.some((l) => l.any);
  const control = audit.arm === 'no-context';
  const solved = control ? Boolean(slots && !guessed) : exact;
  const changes = lines.flatMap((l, i) => l.events.map(({ pos, code, ch, type, inside }) => ({
    line: i, pos, code, expected: ch, expected_type: ch === null ? null : category(ch),
    output_type: type, ...(code === 'S' ? { paired: MATE.get(ch) } : {}),
    area: inside ? (stratum === 'code' ? 'literal' : 'english') : stratum,
  })));
  const mask = (list) => list.map((l) => l.code === 'C');
  const metrics = { ambiguous: mask(letters), latin: mask(letters.filter((l) => latin(l.ch))),
    cyrillic: mask(letters.filter((l) => !latin(l.ch))), lines: lines.map((l) => l.exact), cards: [exact] };
  if (span) {
    metrics.words = lines.flatMap((l) => l.words);
    metrics[stratum === 'code' ? 'literal' : 'english'] = [lines[span.line].span];
  }
  return { ...audit, ...record, kind, stratum, control, guessed, solved, changes, metrics,
    cell: control ? 'no-context' : audit.arm + '/' + audit.disclosure,
    hit: metrics.ambiguous.filter(Boolean).length, denominator: letters.length };
}

export function accounting(rows, charged, includeAccuracy = true) {
  const started = rows.filter((r) => r.reserve), billed = rows.filter(metered), done = rows.filter(completed);
  const verified = sum(billed, (r) => r.result.observed_usd);
  const observed = billed.length && billed.length === started.length ? verified : null;
  const solved = count(rows, (r) => r.solved);
  const finishes = started.filter((r) => r.result?.finish != null);
  const length = count(finishes, (r) => r.result.finish === 'length');
  const tokens = Object.fromEntries(['prompt_tokens', 'cached_tokens', 'write_tokens', 'image_tokens',
    'completion_tokens', 'reasoning_tokens'].map((name) => {
    const values = billed.map((r) => r.result.usage[name]).filter((n) => n != null);
    return [name, { ...aggregation(values), total: values.length ? sum(values, (v) => v) : null }];
  }));
  return { planned: rows.length, started: started.length, metered: billed.length, completed: done.length,
    valid: count(rows, valid), ...(includeAccuracy ? { solved, exact_itt: ratio(solved, rows.length),
      accuracy_completed: ratio(solved, done.length), usd_per_solved: observed === null ? null : ratio(observed, solved) } : {}),
    outcomes: by(rows, outcome, (group) => group.length), known_finishes: finishes.length, length,
    length_rate: ratio(length, finishes.length), tokens, cache_hits: count(billed, (r) => r.result.usage.cached_tokens > 0),
    cache_fraction: ratio(tokens.cached_tokens.total, tokens.prompt_tokens.total),
    verified_routes: count(started, (r) => r.result?.route.verification === 'verified'),
    routes: by(started, (r) => [r.result?.route.model, r.result?.route.provider, r.result?.route.tier,
      r.result?.route.verification, r.result?.http_status].join('/'), (group) => group.length),
    api_ms: aggregation(billed.map((r) => r.result.api_ms)),
    observed_usd: observed, verified_subtotal_usd: verified,
    reported_subtotal_usd: sum(started, (r) => r.result?.observed_usd ?? 0),
    accounted_usd: sum(started, charged) / 1e9, held_usd: sum(started.filter((r) => !metered(r)), charged) / 1e9,
    usd_per_metered_call: ratio(verified, billed.length),
    usd_per_completed_call: mean(done, (r) => r.result.observed_usd) };
}

function metric(rows, name) {
  const items = rows.flatMap((r) => r.metrics[name] ?? []);
  const hits = items.filter(Boolean).length;
  const denominator = (f) => sum(rows.filter(f), (r) => r.metrics[name]?.length ?? 0);
  const stops = denominator(completed), scored = denominator(valid);
  return { hits, planned: items.length, completed: stops, scored, unscored: items.length - scored,
    accuracy_itt: ratio(hits, items.length), accuracy_completed: ratio(hits, stops), accuracy_valid: ratio(hits, scored) };
}

function errors(rows) {
  const entries = rows.flatMap((r) => r.changes);
  const counts = (changes) => ({
    latin_to_cyrillic: count(changes, (e) => e.code === 'S' && latin(e.expected)),
    cyrillic_to_latin: count(changes, (e) => e.code === 'S' && !latin(e.expected)),
    other: count(changes, (e) => e.code === 'O'), missing: count(changes, (e) => e.code === 'M'),
    inserted: count(changes, (e) => e.code === 'E'),
    whitespace: count(changes, (e) => e.expected_type === 'B' || e.output_type === 'B'),
    punctuation_or_symbol: count(changes, (e) => e.expected_type === 'P' || e.output_type === 'P'),
  });
  return { ...counts(entries), ambiguous_source: counts(entries.filter((e) => MATE.has(e.expected))),
    by_area: by(entries, (e) => e.area, counts) };
}

export function cell(rows, charged) {
  const costs = accounting(rows, charged);
  const names = new Set(rows.flatMap((r) => Object.keys(r.metrics)));
  const metrics = Object.fromEntries([...names].map((name) => [name, metric(rows, name)]));
  if (rows[0].control) {
    const guesses = count(rows, (r) => r.guessed);
    return { ...costs, guesses, abstentions: costs.solved, guess_rate_valid: ratio(guesses, costs.valid),
      guess_upper_95_valid: upper95(guesses, costs.valid), hidden_matches: metrics };
  }
  return { ...costs, metrics, errors: errors(rows), mean_episode_ambiguous_itt: mean(rows, (r) => r.hit / r.denominator) };
}

function lowerTail(n, s) {
  let choose = 1, total = 1;
  for (let k = 1; k <= s; k++) {
    choose *= (n - k + 1) / k;
    total += choose;
  }
  return total / 2 ** n;
}

// * One paired difference per episode. Sign inference is limited to the predeclared complete main family.
function contrast(rows, trial, baseline, infer) {
  const pairs = rows.filter((r) => r.cell === trial).map((a) =>
    [a, rows.find((b) => b.key === a.key && b.cell === baseline)]);
  const deltas = pairs.map(([a, b]) => ({ key: a.key, trial: outcome(a), baseline: outcome(b),
    trial_hits: a.hit, baseline_hits: b.hit, denominator: a.denominator, pp: 100 * (a.hit - b.hit) / a.denominator }));
  const ordered = deltas.map((d) => d.pp).sort((a, b) => a - b);
  const wins = count(ordered, (v) => v > 0), losses = count(ordered, (v) => v < 0), m = wins + losses;
  const gained = pairs.filter(([a, b]) => a.solved && !b.solved).map(([a]) => a.key);
  const lost = pairs.filter(([a, b]) => !a.solved && b.solved).map(([a]) => a.key);
  const both = count(pairs, ([a, b]) => a.solved && b.solved);
  const paid = pairs.filter(([a, b]) => metered(a) && metered(b));
  const difference = (f) => mean(paid, ([a, b]) => f(a) - f(b));
  const [lo, hi] = ANALYSIS.median_ranks;
  return { trial, baseline, n: pairs.length, paired_valid: count(pairs, ([a, b]) => valid(a) && valid(b)),
    mean_pp: mean(ordered, (x) => x), median_pp: percentile(ordered, 0.5), wins, losses, ties: pairs.length - m,
    exact_gained: gained, exact_lost: lost, deltas,
    overhead: { metered_pairs: paid.length, usd: difference((r) => r.result.observed_usd),
      prompt_tokens: difference((r) => r.result.usage.prompt_tokens), api_ms: difference((r) => r.result.api_ms) },
    inference: infer ? {
      median_ci_marginal_pp: [ordered[lo - 1], ordered[hi - 1]],
      coverage: 1 - lowerTail(pairs.length, lo - 1) - lowerTail(pairs.length, pairs.length - hi),
      p_exact: m ? Math.min(1, 2 * lowerTail(m, Math.min(wins, losses))) : ANALYSIS.tie_p,
      exact_card_bounds_descriptive: pairedScoreBounds(both, gained.length, lost.length,
        pairs.length - both - gained.length - lost.length),
    } : null };
}

function stratum(rows, charged, infer = false) {
  const cells = by(rows, (r) => r.cell, (group) => cell(group, charged));
  const contrasts = {};
  const compare = (a, b) => {
    const primary = ANALYSIS.pairs.some(([x, y]) => a === x && b === y);
    contrasts[a + '-' + b] = contrast(rows, a, b, infer && primary);
  };
  for (const hint of HINTS) compare('split/' + hint, 'shared/' + hint);
  for (const arm of ARMS) {
    for (const [a, b] of [['both', 'text'], ['both', 'alphabet'], ['text', 'none'], ['alphabet', 'none']]) {
      compare(arm + '/' + a, arm + '/' + b);
    }
  }
  const strongest = ['text', 'alphabet'].every((hint) => {
    const c = cells['split/' + hint];
    return c.valid === c.planned;
  }) ? (cells['split/text'].mean_episode_ambiguous_itt >= cells['split/alphabet'].mean_episode_ambiguous_itt
    ? 'text' : 'alphabet') : null;
  return { cells, contrasts, strongest_single_split: strongest };
}

export function naturalReport(jobs, records, historical, charged) {
  const rows = jobs.map(({ audit }) => observation(audit, records.get(audit.id)));
  const old = [...historical.values()].map((r) => observation({ ...r.reserve, layer: 'historical',
    key: CONFIRM.seeds[r.reserve.cluster] }, r));
  const main = rows.filter((r) => r.layer === 'main');
  const targets = main.filter((r) => !r.control);
  const eligible = targets.length === ANALYSIS.requires_valid && targets.every(valid);
  const group = (layer, name) => rows.filter((r) => r.layer === layer && r.stratum === name);
  const strata = Object.fromEntries(STRATA.map((name) => [name, stratum(group('main', name), charged, eligible)]));
  if (eligible) {
    const family = Object.values(strata).flatMap((s) => Object.values(s.contrasts).map((c) => c.inference).filter(Boolean));
    let adjusted = 0;
    for (const [i, test] of family.sort((a, b) => a.p_exact - b.p_exact).entries()) {
      adjusted = Math.min(1, Math.max(adjusted, (family.length - i) * test.p_exact));
      test.p_holm = adjusted;
      test.reject_holm = adjusted <= ANALYSIS.alpha;
    }
  }
  const subgroups = (data) => by(data, (r) => r.kind,
    (subset) => by(subset, (r) => r.cell, (chunk) => cell(chunk, charged)));
  return { verdict: 'INCONCLUSIVE', overall: accounting(rows, charged, false),
    analysis: { ...ANALYSIS, eligible, targets_valid: count(targets, valid) }, main: strata,
    subgroups: subgroups(main), dense: Object.fromEntries(STRATA.map((s) => [s, stratum(group('dense', s), charged)])),
    historical_cross_period: stratum([...old, ...group('strict', 'strict')], charged),
    observations: rows.map((r) => ({ id: r.id, outcome: outcome(r), ambiguous_hits: valid(r) ? r.hit : null,
      ambiguous_planned: r.denominator, solved: r.solved, errors: r.changes.length, examples: r.changes.slice(0, 6),
      route: r.result?.route ?? null, finish: r.result?.finish ?? null, http: r.result?.http_status ?? null,
      usage: r.result?.usage ?? null, observed_usd: r.result?.observed_usd ?? null, api_ms: r.result?.api_ms ?? null })) };
}
