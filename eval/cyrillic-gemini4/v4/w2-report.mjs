import { pairedScoreBounds } from './w1-pairs.mjs';
import { cells, compressionEvidence, corpus, H, STUDIO } from './w2-plan.mjs';

const sum = (a) => a.reduce((total, value) => total + value, 0);
const ratio = (a, b) => b > 0 ? a / b : null;
const eligible = (r) => r?.result?.status === 'completed' && r.result.route.verification === 'verified';
const hit = (r) => eligible(r) && r.result.score.exact === true;
const cost = (r) => r?.result?.observed_usd ?? null;

export function totals(rows) {
  const attempted = rows.filter((r) => r.reserve);
  const complete = attempted.filter((r) => r.result?.model_completed);
  const priced = attempted.filter((r) => cost(r) !== null);
  const solved = complete.filter((r) => r.result.score?.exact).length;
  const known = sum(priced.map(cost));
  const manual = rows.filter((r) => r.blocked).length;
  const blocked = rows.filter((r) => r.preflight).length;
  return { planned: rows.length, blocked: manual + blocked, manual_blocked: manual, preflight_blocked: blocked,
    eligible: rows.length - manual - blocked, reserved_attempts: attempted.length,
    sent: attempted.filter((r) => r.result).length, unresolved_reservations: attempted.filter((r) => !r.result).length,
    http_accepted: attempted.filter((r) => r.result?.transport_accepted).length,
    http_rejected: attempted.filter((r) => r.result?.http_status != null && !r.result.transport_accepted).length,
    completed: complete.length, verified_completed: complete.filter(eligible).length,
    incomplete: attempted.length - complete.length, solved, accuracy_completed: ratio(solved, complete.length),
    exact_ITT: ratio(solved, attempted.length), exact_ITT_planned_lower_bound: ratio(solved, rows.length),
    known_subtotal_usd: known, unknown_prices: attempted.length - priced.length,
    observed_usd: priced.length === attempted.length ? known : null,
    usd_per_solved: priced.length === attempted.length ? ratio(known, solved) : null };
}

function ocrBilling(row) {
  const u = row.result?.usage;
  if (!u || !row.result.transport_accepted) return null;
  if (row.fixture?.kind === 'video') {
    const n = row.fixture.gold.length;
    const tokens = u.video_tokens ?? u.image_tokens;
    return { video_tokens_per_source_card: tokens > 0 ? tokens / n : null,
      source: u.video_tokens > 0 ? 'video_tokens' : u.image_tokens > 0 ? 'image_tokens_proxy' : 'unknown',
      full_prompt_upper_bound: u.prompt_tokens > 0 ? u.prompt_tokens / n : null };
  }
  if (row.fixture?.kind !== 'image' || !(u.image_tokens > 0)) return null;
  return { observed_image_tokens: u.image_tokens,
    deltas: Object.fromEntries([560, 1078, 1080, 1120, 2240].map((n) => [n, u.image_tokens - n])) };
}

function videoScreen(rows) {
  const evidence = rows.map((r) => {
    const s = r.result?.score;
    const usage = r.result?.usage;
    const unit = r.billing?.source === 'video_tokens' ? r.billing.video_tokens_per_source_card : null;
    const allCanaries = Boolean(s?.valid && s.canaries === r.fixture.gold.length
      && s.observations?.length === r.fixture.gold.length && s.observations.every((o, i) => o.read && o.ordinal === i));
    const sufficient = eligible(r) && unit > 0 && unit <= 280 && usage.prompt_tokens >= usage.video_tokens
      && allCanaries && Number.isFinite(s.cer) && s.cer >= 0 && s.cer <= 0.05;
    return { id: r.id, all_canaries: allCanaries, cer: s?.cer ?? null, metered_vtok_per_card: unit, pass: sufficient };
  });
  return { evidence, w31_video_unlocked: evidence.length === 14 && evidence.every((r) => r.pass),
    rule: 'All 14 planned clips, ordered visual canaries, native video meter <=280/card, CER <=5%, verified route' };
}

function pdfComparison(row, baselines) {
  const measured = row.result?.usage.prompt_tokens ?? null;
  const perPage = measured > 0 && row.result.transport_accepted ? measured / row.fixture.pages : null;
  // * Only the original bulletin has an identical text control. Transliterations and scaling alter the source.
  const sameSource = ['embedded', 'scan', 'outlines', 'processing'].includes(row.arm);
  const control = sameSource && eligible(row) ? baselines.find((b) => b.model === row.model && b.api === row.api
    && b.provider_tag === row.provider_tag && eligible(b) && b.result.usage.prompt_tokens > 0) : null;
  const reference = control?.result.usage.prompt_tokens ?? null;
  const savings = perPage !== null && reference !== null ? 1 - measured / reference : null;
  const lowInput = eligible(row) && perPage !== null && (perPage <= 560 || savings !== null)
    ? perPage <= 560 || savings >= 0.4 : null;
  return { id: row.id, arm: row.arm, pages: row.fixture.pages, full_prompt_tokens: measured,
    requested_pdf_engine: 'native', effective_pdf_engine: 'unknown',
    full_prompt_upper_bound_per_page: perPage, measured_image_tokens: row.result?.usage.image_tokens ?? null,
    control_id: control?.id ?? null, control_prompt_tokens: reference, input_token_savings: savings,
    verified_low_input: lowInput };
}

function mediumScreen(rows) {
  const control = rows.find((r) => r.arm === 'text');
  const medium = rows.find((r) => r.arm === 'medium' && r.provider_tag === STUDIO);
  const pair = eligible(medium) && eligible(control) ? [hit(medium), hit(control)] : null;
  const counts = pair ? [pair[0] && pair[1], pair[0] && !pair[1], !pair[0] && pair[1], !pair[0] && !pair[1]].map(Number) : null;
  const bounds = counts ? pairedScoreBounds(...counts) : null;
  const cache = ['A', 'B'].map((prefix) => {
    const [first, repeat] = rows.filter((r) => r.prefix === prefix);
    return { prefix, first: first.id, repeat: repeat.id, first_cached: first.result?.usage.cached_tokens ?? null,
      repeat_cached: repeat.result?.usage.cached_tokens ?? null, first_usd: cost(first), repeat_usd: cost(repeat),
      first_above_minimum: first.result?.usage.prompt_tokens >= 4096, effective_cache_control: 'unknown' };
  });
  return { cache, studio_medium_vs_text: { independent_documents: counts ? 1 : 0, both_gained_lost_neither: counts, bounds },
    explicit_cache: 'documented_implicit_only_direct_unmeasured', decision: 'INCONCLUSIVE', economics_recalculation: false };
}

export function summarizeW2(wave, phase, baselines, plan = cells(wave)) {
  const assets = corpus().assets;
  const rows = plan.map((cell) => {
    const fixture = assets[cell.asset];
    const row = { ...cell, ...phase.records.get(cell.id) };
    const block = phase.preflights?.get(cell.id);
    if (block) row.preflight = block;
    const prerequisite = cell.dependsOn && phase.records.get(cell.dependsOn);
    row.state = row.result?.status ?? (row.reserve ? 'unresolved_reservation' : cell.blocked ? 'blocked' : block ? 'preflight_blocked'
      : prerequisite && !prerequisite.result?.model_completed ? 'dependency_incomplete' : 'pending');
    if (fixture) {
      const { data, ...metadata } = fixture;
      row.fixture = metadata;
    }
    if (['gzip', 'brotli'].includes(cell.arm)) row.roundtrip = compressionEvidence(cell.arm);
    row.billing = ocrBilling(row);
    return row;
  });
  let screen;
  if (wave === 'w2.1') {
    const matches = rows.filter((r) => r.fixture?.kind === 'pdf').map((r) => pdfComparison(r, baselines));
    screen = { comparisons: matches, accessible_code_observed: rows.filter((r) => r.arm === 'accessible')
      .map((r) => ({ id: r.id, code_read: r.result?.score?.code_read ?? null })),
      hidden_text_injection: 'blocked_unmeasured', advance: false, decision: 'INCONCLUSIVE' };
  } else if (wave === 'w2.2') screen = videoScreen(rows);
  else if (wave === 'w2.3') screen = mediumScreen(rows);
  else {
    const comparisons = rows.map((r) => {
      const control = baselines.find((b) => b.model === H && b.api === r.api);
      const comparable = hit(control) && hit(r) && cost(control) > 0 && cost(r) > 0
        && control.result.usage.cached_tokens === 0 && r.result.usage.cached_tokens === 0;
      // * Compare integer nano-USD before division so the inclusive 40% threshold is exact.
      const controlNusd = comparable ? Math.round(cost(control) * 1e9) : 0;
      const formatNusd = comparable ? Math.round(cost(r) * 1e9) : 0;
      const saving = ratio(controlNusd - formatNusd, controlNusd);
      return { id: r.id, control_id: control?.id ?? null, exact_and_cold: comparable, net_saving: saving,
        candidate_only: controlNusd > 0 && 5 * formatNusd <= 3 * controlNusd };
    });
    screen = { comparisons, decision: 'screen_only', candidate_ids: comparisons.filter((r) => r.candidate_only).map((r) => r.id) };
  }
  return { ...totals(rows), by_model: Object.fromEntries([...new Set(rows.map((r) => r.model))]
    .map((model) => [model, totals(rows.filter((r) => r.model === model))])), screen, rows };
}
