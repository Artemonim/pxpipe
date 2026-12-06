import { ANALYSIS, CONFIRM } from './w4-optics-confirm-plan.mjs';
import { summarize } from './w4-optics-report.mjs';

// * Count sign assignments in one binomial tail. The largest sample has only 2^12 assignments.
function lowerTail(n, k) {
  let coefficient = 1, count = 1;
  for (let i = 1; i <= k; i++) {
    coefficient = coefficient * (n - i + 1) / i;
    count += coefficient;
  }
  return count / (2 ** n);
}

function pairedStatistics(contrast, eligible) {
  const ordered = contrast.deltas.map((row) => row.delta_character_itt).sort((a, b) => a - b);
  const n = ordered.length;
  const positive = ordered.filter((d) => d > 0).length;
  const negative = ordered.filter((d) => d < 0).length;
  const nonTies = positive + negative;
  const [low, high] = ANALYSIS.median_ci.ranks;
  return {
    ...contrast,
    median_delta_character_itt: (ordered[n / 2 - 1] + ordered[n / 2]) / 2,
    signs: { positive, negative, ties: n - nonTies },
    inference: eligible ? {
      median_ci_marginal: { lower: ordered[low - 1], upper: ordered[high - 1],
        coverage: 1 - lowerTail(n, low - 1) - lowerTail(n, n - high) },
      p_exact_two_sided: nonTies ? Math.min(1, 2 * lowerTail(nonTies, Math.min(positive, negative))) : ANALYSIS.all_ties_p,
    } : null,
  };
}

/** Apply Holm's step-down procedure to the entire fixed family, including ties and the primary. */
export function confirmationReport(plan, records, charged) {
  const summary = summarize(plan, records, charged, CONFIRM);
  const targets = Object.values(summary.cells);
  const planned = targets.reduce((n, cell) => n + cell.planned, 0);
  const valid = targets.reduce((n, cell) => n + cell.valid, 0);
  const unstarted = targets.reduce((n, cell) => n + cell.planned - cell.started, 0);
  const family = [ANALYSIS.primary, ...ANALYSIS.auxiliary];
  const eligible = valid === planned && family.every((name) => summary.contrasts[name].paired_valid === CONFIRM.seeds.length);
  const contrasts = Object.fromEntries(family.map((name) => [name, pairedStatistics(summary.contrasts[name], eligible)]));
  if (eligible) {
    const sorted = Object.values(contrasts).map((c) => c.inference).sort((a, b) => a.p_exact_two_sided - b.p_exact_two_sided);
    let adjusted = 0;
    for (const [i, test] of sorted.entries()) {
      adjusted = Math.max(adjusted, Math.min(1, (family.length - i) * test.p_exact_two_sided));
      test.p_holm = adjusted;
      test.reject_holm = adjusted <= ANALYSIS.alpha;
    }
  }
  return { ...summary, contrasts, analysis: { ...ANALYSIS, eligible,
    targets: { planned, valid, started_without_valid_answer: planned - valid - unstarted, unstarted } } };
}
