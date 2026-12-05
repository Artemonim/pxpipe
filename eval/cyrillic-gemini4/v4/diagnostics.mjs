import { PAGE_HEIGHT, PAGE_WIDTH } from '../config.mjs';
import { exactMcNemar } from '../v3/p0-audit.mjs';
import { clean, group, mean, ratio, sum } from './economics.mjs';

const count = (rows, fn) => rows.filter(fn).length;
const familyArms = ['S1-Pointer-UserText', 'S1-SysText-UserText', 'S1-SysText-UserPNG',
  'S1-Text-DynamicTopK', 'S1-Pointer-UserPNG', 'S1-Pointer-UserPNG+jsonSchema', 'S1-Hybrid-CapsPNG+jsonSchema'];

function fdr(logical) {
  // * One declared retrospective family: seven S1-low carriers versus full text on terminal exact ITT.
  const rows = logical.filter((r) => r.suite === 'S1-v3-low');
  const baseline = rows.filter((r) => r.arm === 'S1-SysFullText');
  const family = familyArms.map((arm) => {
    const byItem = new Map(rows.filter((r) => r.arm === arm).map((r) => [r.item, r]));
    if (!baseline.length || baseline.length !== byItem.size || baseline.some((r) => !byItem.has(r.item))) {
      return { arm, pairs: 0, p: null, bh_q: null };
    }
    const wins = count(baseline, (r) => !r.solved && byItem.get(r.item).solved);
    const losses = count(baseline, (r) => r.solved && !byItem.get(r.item).solved);
    return { arm, pairs: baseline.length, wins, losses, p: exactMcNemar(wins, losses).p_value, bh_q: null };
  });
  if (family.every((r) => r.p !== null)) {
    const sorted = [...family].sort((a, b) => a.p - b.p);
    let limit = 1;
    for (let i = sorted.length - 1; i >= 0; i--) {
      limit = Math.min(limit, sorted[i].p * sorted.length / (i + 1));
      sorted[i].bh_q = limit;
    }
  }
  return family;
}

function timelines(v2, v3) {
  const selected = [...v2.filter((r) => r.suite === 'S2-v3' && clean(r)),
    ...v3.filter((r) => r.suite.startsWith('P6C-MultiTurn-Replay-'))];
  return group(selected, (r) => [r.run, r.series, r.suite, r.arm]).map((rows) => {
    rows.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    const sequence = rows.map((r, i) => ({ position: r.meta?.turn ?? i + 1,
      elapsed_s: (Date.parse(r.timestamp) - Date.parse(rows[0].timestamp)) / 1000,
      cached_tokens: r.usage?.cached_tokens ?? null }));
    return { suite: rows[0].suite, run: rows[0].run, series: rows[0].series, arm: rows[0].arm,
      n: rows.length, hits: count(sequence, (r) => r.cached_tokens > 0), sequence };
  });
}

function correlation(pairs) {
  if (pairs.length < 2) return null;
  const x = mean(pairs.map((p) => p[0])), y = mean(pairs.map((p) => p[1]));
  const dx = pairs.map((p) => p[0] - x), dy = pairs.map((p) => p[1] - y);
  return ratio(sum(dx.map((v, i) => v * dy[i])), Math.sqrt(sum(dx.map((v) => v*v)) * sum(dy.map((v) => v*v))));
}

function pairedReasoning(v2) {
  const comparisons = [];
  for (const rows of group(v2.filter(clean), (r) => [r.run, r.series, r.protocol, r.suite, r.model, r.effort, r.item])) {
    const base = ['Text', 'Text-full', 'Text-U2-anchor', 'Text-cold'].map((a) => rows.find((r) => r.arm === a)).find(Boolean);
    if (!base) continue;
    for (const r of rows.filter((x) => x.image_count > 0)) {
      const sourceCounts = r.factsheet_provenance?.category_counts;
      const recordedFacts = sourceCounts && Object.values(sourceCounts).every(Number.isFinite) ? sum(Object.values(sourceCounts)) : null;
      const u = r.usage, b = base.usage;
      if (![u?.reasoning_tokens, b?.reasoning_tokens, u?.prompt_tokens, b?.prompt_tokens].every(Number.isFinite)) continue;
      const tokenSaving = b.prompt_tokens - u.prompt_tokens;
      const delta = u.reasoning_tokens - b.reasoning_tokens;
      comparisons.push({ suite: r.suite, arm: r.arm, geometry: r.geometry, model: r.model,
        baseline: base.arm, effort: r.effort, item: r.item, run: r.run,
        pages: r.image_count, extracted_values: recordedFacts, delta, tokenSaving,
        cold_reasoning_budget: tokenSaving / 5, warm_reasoning_budget: tokenSaving / 100 });
    }
  }
  const analysis = ['pages', 'extracted_values'].map((field) => {
    const subset = comparisons.filter((r) => Number.isFinite(r[field]));
    const centered = [];
    let varying = 0;
    for (const cell of group(subset, (r) => [r.run, r.suite, r.model, r.effort, r.arm, r.geometry, r.baseline])) {
      const avgPred = mean(cell.map((r) => r[field])), avgDelta = mean(cell.map((r) => r.delta));
      if (cell.some((r) => r[field] !== cell[0][field])) {
        varying++;
        centered.push(...cell.map((r) => [r[field] - avgPred, r.delta - avgDelta]));
      }
    }
    return { predictor: field, pairs: subset.length, distinct_questions: new Set(subset.map((r) => r.item)).size,
      pooled_r: correlation(subset.map((r) => [r[field], r.delta])),
      within_varying_cells: varying, within_pairs: centered.length, within_cell_r: correlation(centered) };
  });
  const gates = group(comparisons, (r) => [r.run, r.suite, r.arm, r.geometry, r.model, r.baseline]).map((rows) => {
    const f = rows[0];
    return { run: f.run, suite: f.suite, arm: f.arm, geometry: f.geometry, model: f.model, baseline: f.baseline,
      pairs: rows.length, pages_mean: mean(rows.map((r) => r.pages)), reasoning_delta_mean: mean(rows.map((r) => r.delta)),
      prompt_saving_mean: mean(rows.map((r) => r.tokenSaving)), cold_budget_mean: mean(rows.map((r) => r.cold_reasoning_budget)),
      warm_budget_mean: mean(rows.map((r) => r.warm_reasoning_budget)),
      cold_strictly_profitable_if_visible_fixed: count(rows, (r) => r.delta < r.cold_reasoning_budget),
      warm_strictly_profitable_if_visible_fixed: count(rows, (r) => r.delta < r.warm_reasoning_budget) };
  });
  return { analysis, gates };
}

function oracle(rows) {
  // * Compare full-coverage fixed carriers to a hindsight chooser on their common logical tasks.
  const out = [];
  for (const cell of group(rows, (r) => [r.run, r.series, r.suite, r.model, r.reasoning_config ?? r.effort, r.requested_service_tier])) {
    const arms = group(cell, (r) => [r.arm, r.geometry, r.codec]);
    if (arms.length < 2) continue;
    const maps = arms.map((a) => new Map(a.map((r) => [r.item, r])));
    if (arms.some((a, i) => a.length !== maps[i].size)) continue;
    const items = [...maps[0].keys()].filter((i) => maps.every((m) => m.has(i) && Number.isFinite(m.get(i).attempt_cost)));
    if (!items.length) continue;
    const fixed = maps.map((m) => {
      const a = items.map((i) => m.get(i)), solved = count(a, (r) => r.solved);
      return { arm: a[0].arm, geometry: a[0].geometry, solved, cost: sum(a.map((r) => r.attempt_cost)) };
    });
    const best = fixed.filter((a) => a.solved > 0).sort((a, b) => a.cost/a.solved - b.cost/b.solved)[0];
    const chosen = items.map((i) => {
      const options = maps.map((m) => m.get(i));
      return options.sort((a, b) => Number(b.solved)-Number(a.solved) || a.attempt_cost-b.attempt_cost)[0];
    });
    const solved = count(chosen, (r) => r.solved), cost = sum(chosen.map((r) => r.attempt_cost));
    out.push({ suite: cell[0].suite, run: cell[0].run, series: cell[0].series, model: cell[0].model,
      effort: cell[0].effort, carriers: arms.length, common_complete_priced_items: items.length,
      union_items: new Set(cell.map((r) => r.item)).size, fixed_best: best ?? null,
      oracle_solved: solved, oracle_cost: cost, oracle_usd_per_solved: ratio(cost, solved) });
  }
  return out;
}

export function diagnostics(v1rows, v2rows, v2jobs, v3jobs) {
  const s1 = v3jobs.filter((r) => r.suite === 'S1-v3-low');
  const failures = s1.filter((r) => !r.solved);
  const probes = [...v1rows, ...v2rows].filter((r) => r.event === 'probe_metric');
  const optics = probes.map((r) => ({ geometry: r.geometry, codec: r.codec, corpus: r.corpus ?? r.probe_source ?? null,
    source_chars: r.source_chars, text_tokens: r.text_tokens, measured_vtok: r.measured_vision_tokens, pages: r.image_pages,
    chars_per_vtok: ratio(r.source_chars, r.measured_vision_tokens), paid_canvas_px_per_char: ratio(PAGE_WIDTH * PAGE_HEIGHT * r.image_pages, r.source_chars),
    measured_vtok_per_page: ratio(r.measured_vision_tokens, r.image_pages) }));
  return { optics, s1_low: { arms: new Set(s1.map((r) => r.arm)).size, logical_jobs: s1.length,
    total_failures: failures.length, distinct_failed_items: new Set(failures.map((r) => r.item)).size,
    arms_failing_most_common_item: Math.max(0, ...group(failures, (r) => [r.item]).map((items) => items.length)),
    invalid_json_failures: count(failures, (r) => r.score_details?.valid_json === false),
    target_failures: count(failures, (r) => r.score_details?.target_correct === false),
    schema_valid_action_disagreement: count(failures, (r) => r.score_details?.valid_json && r.score_details?.action_agreement_with_gold === false) },
    fdr_s1_itt: fdr(v3jobs), cache_timeline: timelines(v2jobs,v3jobs),
    paired_reasoning_and_gates: pairedReasoning(v2jobs), hindsight_oracle: [...oracle(v2jobs), ...oracle(v3jobs)] };
}
