import { cells, compressionEvidence } from './w2-plan.mjs';
import { summarizeW2, totals } from './w2-report.mjs';
import { BATCH, REPEATS, RESOLUTION } from './w2-repeat-plan.mjs';
import { pairedScoreBounds } from './w1-pairs.mjs';

const usd = (n) => n / 1e9;
const verified = (r) => r?.result?.status === 'completed' && r.result.route.verification === 'verified';
const exact = (r) => verified(r) ? r.result.score?.exact ?? null : null;
const length = (r) => [r?.finish, r?.native_finish, r?.incomplete_reason].some((s) => ['length', 'MAX_TOKENS', 'max_output_tokens'].includes(s));

function distribution(values) {
  const sorted = values.filter(Number.isSafeInteger).sort((a, b) => a - b);
  return { n: sorted.length, p95: sorted[Math.ceil(sorted.length * 0.95) - 1] ?? null, max: sorted.at(-1) ?? null };
}

function metrics(rows) {
  const data = totals(rows);
  const results = rows.filter((r) => r.result).map((r) => r.result);
  const solved = rows.filter((r) => exact(r) === true).length;
  const verifiedCount = rows.filter((r) => exact(r) !== null).length;
  const observed = results.filter((r) => r.response_cost_usd != null);
  return { ...data, valid: results.filter((r) => r.score?.valid).length,
    verified_solved: solved, verified_accuracy: verifiedCount ? solved / verifiedCount : null,
    ungraded_completed: results.filter((r) => r.model_completed && !r.score).length,
    length: results.filter(length).length, completion: distribution(results.map((r) => r.completion_tokens ?? r.usage.completion_tokens)),
    reasoning: distribution(results.map((r) => r.usage.reasoning_tokens)),
    usage_cost_count: observed.length, usage_cost_subtotal_usd: observed.reduce((s, r) => s + r.response_cost_usd, 0) };
}

function armKey(c) {
  return [c.model, c.api, c.provider_tag, c.arm, c.asset].join('/');
}

function stats(rows) {
  return { ...metrics(rows), by_arm: Object.fromEntries([...Map.groupBy(rows, armKey)].map(([key, arm]) => [key, metrics(arm)])) };
}

function controls(siblings, suffix) {
  return ['w2.1', 'w2.3'].flatMap((w) => cells(w).filter((c) => c.arm === 'text')
    .map((c) => ({ ...c, ...siblings.get(w + suffix)?.records.get(c.id) })));
}

function repeatSummary(wave, phase, plan) {
  const original = wave.slice(0, 4);
  const historical = phase.related.get(original) ?? { records: new Map() };
  const old = summarizeW2(original, historical, controls(phase.related, ''), cells(original).filter((c) => plan.some((p) => p.id === c.id)));
  const siblings = new Map(phase.related).set(wave, phase);
  const current = summarizeW2(original, phase, controls(siblings, '-10k'), plan);
  const transitions = current.rows.map((row, i) => {
    const before = old.rows[i];
    const verdict = (r) => {
      if (original === 'w2.1') return r.screen.comparisons.find((c) => c.id === row.id)?.verified_low_input ?? null;
      if (original !== 'w2.4') return r.screen.decision;
      const comparison = r.screen.comparisons[i];
      return comparison.exact_and_cold || exact(r.rows[i]) === false ? comparison.candidate_only : null;
    };
    return { id: row.id, original_length: length(before.result), repeat_length: length(row.result),
      original_exact: before.result?.score?.exact ?? null, repeat_exact: row.result?.score?.exact ?? null,
      original_verified_exact: exact(before), repeat_verified_exact: exact(row),
      original_screen: verdict(old), repeat_screen: verdict(current),
      changed: !(row.result && before.result) || verdict(old) === null || verdict(current) === null ? null : verdict(old) !== verdict(current) };
  });
  return { ...stats(current.rows), screen: current.screen, rows: current.rows,
    original: { ...stats(old.rows), screen: old.screen }, transitions };
}

function directScreen(wave, rows) {
  if (wave === BATCH) return { decision: 'transport_probe_only',
    end_to_end_ms: rows[0].result?.batch?.done ? rows[0].result.at - rows[0].reserve.at : null };
  const control = rows[0];
  if (wave === RESOLUTION) {
    const medium = rows.find((r) => r.arm === 'medium');
    const pair = [exact(medium), exact(control)];
    const counts = pair.includes(null) ? null : [pair[0] && pair[1], pair[0] && !pair[1], !pair[0] && pair[1], !pair[0] && !pair[1]].map(Number);
    return { images: rows.slice(1).map((row) => {
      const image = row.result?.usage.image_tokens;
      const metered = row.result?.transport_accepted && row.result.route.verification === 'verified'
        && image > 0 && image <= row.result.usage.prompt_tokens;
      return { id: row.id, requested_resolution: row.resolution ?? 'default', effective_resolution: null,
        model_completed: row.result?.model_completed ?? null, verified_exact: exact(row), observed_image_tokens: metered ? image : null,
        deltas: metered ? Object.fromEntries([560, 1078, 1080, 1120, 2240].map((n) => [n, image - n])) : null };
    }), medium_vs_text: { independent_documents: counts ? 1 : 0, both_gained_lost_neither: counts,
      bounds: counts ? pairedScoreBounds(...counts) : null },
    explicit_cache: 'documented_implicit_only_no_create', decision: 'INCONCLUSIVE', economics_recalculation: false };
  }
  return { comparisons: rows.slice(1).map((row) => {
    const pair = [row, control];
    const comparable = pair.every((r) => exact(r) === true && r.result.estimated_nusd > 0);
    return { id: row.id, control_id: control.id, local: compressionEvidence(row.arm),
      estimated_saving: comparable ? 1 - row.result.estimated_nusd / control.result.estimated_nusd : null,
      observed_net_saving: null, candidate_only: false };
  }), decision: 'INCONCLUSIVE' };
}

export function summarizeStudy(wave, phase, plan, charged) {
  const records = [...phase.records.values()];
  const estimated = records.filter((r) => r.result?.estimated_nusd != null);
  const accounting = { held_usd: usd(records.filter((r) => !r.result || r.result.observed_usd === null
    || ['ambiguous', 'policy_stop'].includes(r.result.status)).reduce((s, r) => s + charged(r), 0)),
    estimated_count: estimated.length, estimated_subtotal_usd: usd(estimated.reduce((s, r) => s + r.result.estimated_nusd, 0)) };
  if (REPEATS.has(wave)) return { ...repeatSummary(wave, phase, plan), accounting };
  const rows = plan.map((cell) => {
    const record = phase.records.get(cell.id);
    const result = record?.result;
    return { ...cell, ...record, state: result?.status ?? (record ? 'unresolved_reservation' : 'pending'),
      estimated_usd: result?.estimated_nusd == null ? null : usd(result.estimated_nusd) };
  });
  return { ...stats(rows), accounting, screen: directScreen(wave, rows), rows };
}
