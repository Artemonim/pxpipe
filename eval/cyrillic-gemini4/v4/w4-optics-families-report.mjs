import { percentile } from '../v3/p0-audit.mjs';
import { ANALYSIS, KEYS, STRONG } from './w4-optics-families-design.mjs';
import { accounting, cell, observation } from './w4-optics-natural-report.mjs';

const by = (rows, key, summarize) => Object.fromEntries([...Map.groupBy(rows, key)].map(([name, group]) =>
  [name, summarize(group)]));
const sum = (rows, f) => rows.reduce((n, r) => n + f(r), 0);
const hits = (items) => items.filter(Boolean).length;
const strength = (r) => STRONG.includes(r.key) ? 'strong' : 'weak';
const axes = ['latin', 'cyrillic', 'disclosure'];
const outcome = (r) => r.result?.reason ?? r.result?.status ?? (r.reserve ? 'pending' : 'unstarted');

function signTest(wins, losses) {
  const n = wins + losses;
  if (!n) return ANALYSIS.tie_p;
  let choose = 1, tail = 1;
  for (let i = 1; i <= Math.min(wins, losses); i++) {
    choose *= (n - i + 1) / i;
    tail += choose;
  }
  return Math.min(1, 2 * tail / 2 ** n);
}

// * Match all nuisance axes before reducing each card to a single equally weighted difference.
function compare(rows, [factor, trial, baseline], metric, eligible) {
  const match = (r) => axes.filter((axis) => axis !== factor).map((axis) => r[axis]).join('/');
  const deltas = KEYS.map((key) => {
    const card = rows.filter((r) => r.key === key);
    const ref = new Map(card.filter((r) => r[factor] === baseline).map((r) => [match(r), r]));
    const treatments = card.filter((r) => r[factor] === trial);
    const a = [], b = [];
    for (const row of treatments) {
      const other = ref.get(match(row));
      if (!other || row.metrics[metric].length !== other.metrics[metric].length) throw new Error('Unmatched comparison.');
      ref.delete(match(row));
      a.push(...row.metrics[metric]);
      b.push(...other.metrics[metric]);
    }
    if (treatments.length !== 16 || ref.size || !a.length) throw new Error('Incomplete card comparison.');
    return { key, trial_hits: hits(a), baseline_hits: hits(b), denominator: a.length,
      gained: a.filter((x, i) => x && !b[i]).length, lost: b.filter((x, i) => x && !a[i]).length,
      pp: 100 * (hits(a) - hits(b)) / a.length };
  });
  const pp = deltas.map((d) => d.pp).sort((x, y) => x - y);
  const wins = pp.filter((x) => x > 0).length, losses = pp.filter((x) => x < 0).length;
  return { factor, trial, baseline, metric, n: pp.length, mean_pp: sum(pp, (x) => x) / pp.length,
    median_pp: percentile(pp, 0.5), wins, losses, ties: pp.length - wins - losses,
    gained: sum(deltas, (d) => d.gained), lost: sum(deltas, (d) => d.lost), deltas,
    inference: eligible ? { p_exact: signTest(wins, losses), median_ci_marginal_pp: [pp[0], pp.at(-1)],
      nominal_coverage: 1 - 2 / 2 ** pp.length } : null };
}

function comparisons(main) {
  const valid = main.filter((r) => r.result?.status === 'completed').length;
  const eligible = valid === ANALYSIS.requires_valid;
  const contrasts = ANALYSIS.metrics.flatMap((metric) =>
    ANALYSIS.comparisons.map((spec) => compare(main, spec, metric, eligible)));
  if (eligible) {
    const ordered = contrasts.map((c) => c.inference).sort((a, b) => a.p_exact - b.p_exact);
    let prior = 0;
    for (const [i, test] of ordered.entries()) {
      prior = Math.min(1, Math.max(prior, (ordered.length - i) * test.p_exact));
      test.p_holm = prior;
      test.reject_holm = prior <= ANALYSIS.alpha;
    }
  }
  return { ...ANALYSIS, valid, eligible, contrasts };
}

export function familiesReport(jobs, records, charged) {
  const rows = jobs.map(({ audit }) => observation(audit, records.get(audit.id)));
  const main = rows.filter((r) => r.layer === 'main'), strict = rows.filter((r) => r.layer === 'strict');
  const stats = (group) => cell(group, charged);
  const marginal = (data) => Object.fromEntries(axes.map((key) => [key, by(data, (r) => r[key], stats)]));
  const groupStats = (group) => ({ ...stats(group), factors: marginal(group), pairs: by(group, (r) => r.arm, stats) });
  const started = [...records.values()];
  const first = started[0]?.reserve.at ?? null;
  const last = started.at(-1)?.result?.at ?? started.at(-1)?.reserve.at ?? null;
  return {
    verdict: 'INCONCLUSIVE',
    overall: { ...accounting(rows, charged, false), first_reservation_at: first, last_event_at: last,
      elapsed_including_pauses_ms: first === null ? null : last - first },
    main: { ...groupStats(main), analysis: comparisons(main),
      strength: by(main, strength, groupStats), cards: by(main, (r) => r.key, stats),
      cells: by(main, (r) => r.cell, (group) => ({ ...stats(group), ...by(group, strength, stats) })) },
    strict: groupStats(strict),
    observations: rows.map((r) => ({ id: r.id, outcome: outcome(r), exact: r.solved,
      ambiguous_hits: r.hit, ambiguous_planned: r.denominator, latin_hits: hits(r.metrics.latin),
      cyrillic_hits: hits(r.metrics.cyrillic), edits: r.changes.length, examples: r.changes.slice(0, 6),
      finish: r.result?.finish ?? null, usage: r.result?.usage ?? null, observed_usd: r.result?.observed_usd ?? null,
      api_ms: r.result?.api_ms ?? null, route: r.result?.route ?? null, http: r.result?.http_status ?? null })),
  };
}
