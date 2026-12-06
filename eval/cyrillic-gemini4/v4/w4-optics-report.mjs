import { percentile } from '../v3/p0-audit.mjs';
import { pairedScoreBounds } from './w1-pairs.mjs';
import { upper95 } from './w4-report.mjs';
import { ARMS, DISCLOSURES, PILOT } from './w4-optics-plan.mjs';

const sum = (rows, f) => rows.reduce((s, r) => s + f(r), 0);
const ratio = (n, d) => d ? n / d : null;
const metered = (r) => ['completed', 'failed'].includes(r.result?.status);
const completed = (r) => metered(r) && r.result.finish === 'stop';
const valid = (r) => r.result?.status === 'completed';
const exactRow = (path) => /^C+$/u.test(path);
const exact = (r) => valid(r) && r.result.slots.every(exactRow);
const hits = (r) => valid(r) ? r.result.slots.join('').split('C').length - 1 : 0;
const guesses = (r) => valid(r) && r.result.slots.some((s) => /[^M]/u.test(s));
const solved = (r) => r.arm === 'no-context' ? valid(r) && !guesses(r) : exact(r);
const expected = (r) => r.gold.join('').length;
const outcome = (r) => r.result?.reason ?? r.result?.status ?? (r.reserve ? 'pending' : 'unstarted');

function limitUsage(started, priced) {
  const known = started.filter((r) => r.result?.finish != null);
  const length = known.filter((r) => r.result.finish === 'length').length;
  const stats = (key) => {
    const values = priced.map((r) => r.result.usage[key]);
    return { n: values.length, max: values.length ? Math.max(...values) : null, p95: percentile(values, 0.95) };
  };
  return { completion_tokens: stats('completion_tokens'), reasoning_tokens: stats('reasoning_tokens'),
    known_finishes: known.length, length, length_rate: ratio(length, known.length) };
}

function costs(rows, charged) {
  const started = rows.filter((r) => r.reserve);
  const priced = rows.filter(metered);
  const subtotal = sum(priced, (r) => r.result.observed_usd);
  const complete = started.length > 0 && started.length === priced.length;
  const tokens = Object.fromEntries(['prompt_tokens', 'cached_tokens', 'completion_tokens', 'reasoning_tokens']
    .map((key) => [key, sum(priced, (r) => r.result.usage[key])]));
  return { planned: rows.length, started: started.length, metered: priced.length,
    pending: started.filter((r) => !r.result).length, completed: rows.filter(completed).length,
    valid: rows.filter(valid).length, verified_subtotal_usd: subtotal, observed_usd: complete ? subtotal : null,
    reported_subtotal_usd: sum(started, (r) => r.result?.observed_usd ?? 0),
    accounted_usd: sum(started, charged) / 1e9, tokens, cache_hits: priced.filter((r) => r.result.usage.cached_tokens > 0).length,
    cached_fraction: ratio(tokens.cached_tokens, tokens.prompt_tokens), limit_usage: limitUsage(started, priced) };
}

function cell(rows, charged) {
  const accounting = costs(rows, charged);
  const n = rows.filter(solved).length;
  const scored = rows.filter(valid);
  const paths = scored.flatMap((r) => r.result.slots);
  const codes = { correct: 'C', script_substitution: 'S', other: 'O', missing: 'M', extra: 'E' };
  const histogram = Object.fromEntries(Object.entries(codes).map(([k, code]) => [k,
    sum(paths, (path) => path.split(code).length - 1)]));
  const common = { ...accounting, solved: n, exact_itt: ratio(n, rows.length),
    accuracy_completed: ratio(n, accounting.completed),
    usd_per_solved: accounting.observed_usd === null ? null : ratio(accounting.observed_usd, n),
    by_cluster: rows.map((r) => ({ seed: r.seed, outcome: outcome(r), exact: solved(r),
      hits: valid(r) ? hits(r) : null, exact_rows: valid(r) ? r.result.slots.filter(exactRow).length : null })) };
  if (rows[0].arm === 'no-context') {
    const guessed = scored.filter(guesses).length;
    return { ...common, guessed, guess_rate_valid: ratio(guessed, scored.length),
      guess_upper_95_valid: upper95(guessed, scored.length), abstentions: n,
      hidden_exact: scored.filter(exact).length, hidden_rows_exact: paths.filter(exactRow).length,
      hidden_character_hits: histogram.correct, hidden_rate_valid: ratio(histogram.correct, sum(scored, expected)) };
  }
  const byScript = {};
  for (const r of scored) {
    let index = 0;
    const gold = r.gold.join('');
    for (const code of r.result.slots.join('')) {
      if (code === 'E') continue;
      const script = /\p{Script=Cyrillic}/u.test(gold[index++]) ? 'cyrillic' : 'latin';
      const group = byScript[script] ??= { expected: 0, correct: 0, script_substitution: 0 };
      group.expected++;
      group.correct += Number(code === 'C');
      group.script_substitution += Number(code === 'S');
    }
  }
  return { ...common, rows_exact: paths.filter(exactRow).length, rows_itt: sum(rows, (r) => r.gold.length),
    characters: { ...histogram, expected_itt: sum(rows, expected), scored: sum(scored, expected),
      unscored: sum(rows, expected) - sum(scored, expected),
      accuracy_itt: ratio(histogram.correct, sum(rows, expected)),
      accuracy_completed: ratio(histogram.correct, sum(rows.filter(completed), expected)),
      script_substitution_rate_valid: ratio(histogram.script_substitution, sum(scored, expected)), by_script_valid: byScript } };
}

/** The independent unit is the seeded fixture. Pair on that key even when the send order rotates. */
function contrast(a, b, study) {
  const pairs = a.map((left) => [left, b.find((right) => right.cluster === left.cluster)]);
  const gained = pairs.filter(([x, y]) => !exact(x) && exact(y)).map(([x]) => x.seed);
  const lost = pairs.filter(([x, y]) => exact(x) && !exact(y)).map(([x]) => x.seed);
  const both = pairs.filter(([x, y]) => exact(x) && exact(y)).length;
  const deltas = pairs.map(([x, y]) => ({ seed: x.seed, baseline: outcome(x), trial: outcome(y),
    delta_character_itt: (hits(y) - hits(x)) / expected(x),
    delta_character_valid: valid(x) && valid(y) ? (hits(y) - hits(x)) / expected(x) : null }));
  const comparable = deltas.filter((x) => x.delta_character_valid !== null);
  return { clusters: pairs.length, gained, lost, both, paired_valid: comparable.length,
    exact_newcombe: study === PILOT && pairs.every(([x, y]) => x.reserve && y.reserve)
      ? pairedScoreBounds(both, gained.length, lost.length, pairs.length - both - gained.length - lost.length) : null,
    mean_delta_character_itt: ratio(sum(deltas, (x) => x.delta_character_itt), deltas.length),
    mean_delta_character_valid: ratio(sum(comparable, (x) => x.delta_character_valid), comparable.length), deltas };
}

export function summarize(plan, records, charged, study = PILOT) {
  const rows = plan.jobs.map(({ audit, gold }) => ({ ...audit, gold, seed: study.seeds[audit.cluster], ...records.get(audit.id) }));
  const group = (arm, disclosure, tier = 'flex') =>
    rows.filter((r) => r.tier === tier && r.arm === arm && r.disclosure === disclosure);
  const tiers = Object.fromEntries(study.tiers.map((tier) => [tier, costs(rows.filter((r) => r.tier === tier), charged)]));
  const cells = {}, contrasts = {}, defaultPair = {};
  for (const d of DISCLOSURES) {
    for (const arm of ARMS) cells[arm + '/' + d] = cell(group(arm, d), charged);
    contrasts['split-minus-shared/' + d] = contrast(group('shared', d), group('split', d), study);
  }
  for (const arm of ARMS) {
    for (const [a, b] of [['none', 'text'], ['none', 'alphabet'], ['text', 'alphabet']]) {
      contrasts[arm + '/' + b + '-minus-' + a] = contrast(group(arm, a), group(arm, b), study);
    }
    if (study.tiers.includes('default')) defaultPair[arm] = { default: cell(group(arm, 'none', 'default'), charged),
      matched_flex: cell(group(arm, 'none').filter((r) => r.cluster === 0), charged) };
  }
  return { verdict: 'INCONCLUSIVE', clusters: study.seeds.length, tiers, cells, contrasts,
    no_context: cell(group('no-context', 'none'), charged), ...(study.tiers.includes('default') ? { default_pair: defaultPair } : {}),
    observations: rows.filter((r) => r.reserve).map((r) => ({ id: r.id, requested: r.tier,
      route: r.result?.route ?? null, outcome: outcome(r), finish: r.result?.finish ?? null, http: r.result?.http_status ?? null,
      usage: r.result?.usage ?? null, observed_usd: r.result?.observed_usd ?? null,
      accounted_usd: charged(r) / 1e9, api_ms: r.result?.api_ms ?? null })) };
}
