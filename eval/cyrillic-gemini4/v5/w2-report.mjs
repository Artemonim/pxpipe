import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { exactMcNemar, pairedBootstrapMeanCi } from '../v3/p0-audit.mjs';
import { pairedScoreBounds } from '../v4/w1-pairs.mjs';
import { createJournal } from './journal-v5.mjs';
import { parseModelJson } from './json-parse.mjs';
import {
  JOURNALS as DIRECT,
  MEDIUM_IMAGE_TOKENS_ALLOWED,
  buildProgram as directProgram,
  mediumImageTokenFailure,
  summarizeRecords,
  tailPilotCandidate,
} from './w2a-direct.mjs';
import { choosePilotGate, directCacheReading, pilotGate, PLANNING_FLOOR, TOKEN_DELTA_MAX, TTL_DELAYS_MIN } from './w2a-cache.mjs';
import { JOURNALS as OPTICS, HERE, buildProgram as opticsProgram, isMiraReading, scoreOpticalValues } from './w2a-optics.mjs';

const marker = '<!-- V5-W2A-RESULTS -->', end = '<!-- /V5-W2A-RESULTS -->';
const costKeys = ['observed_usd', 'estimated_usd'];
const tokenKeys = ['prompt_tokens', 'completion_tokens', 'reasoning_tokens', 'text_tokens', 'image_tokens',
  'video_tokens', 'document_tokens', 'cached_tokens'];
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const mean = (xs) => xs.length ? sum(xs) / xs.length : null;
const ratio = (a, b) => b > 0 ? a / b : null;
const known = (xs) => xs.filter(Number.isFinite);
const groups = (xs, key) => Map.groupBy(xs, key);
const groupId = (c) => c.group_id;
const status = (s) => s.eligible === 0 ? (s.ineligible ? 'INELIGIBLE' : 'UNSUPPORTED') :
  !s.started && !s.finished ? 'UNRUN' : s.finished < s.eligible ? 'PARTIAL' :
  s.unsupported === s.eligible ? 'UNSUPPORTED' : 'MEASURED';
const GATE_A_ARMS = Object.freeze(['direct_medium_pure', 'direct_medium_fs']);
const GATE_A_TEXT_CONTROL = 'text_cold';
const GATE_A_COST_CONTROL = 'text_bm25_top3';
const GATE_A_PLANNED_CELLS = 148;
const GATE_A_PLANNED_PER_ARM = 24;
const GATE_A_NI_MARGIN = -0.03;
const GATE_A_MIN_SAVING = 0.30;

function coverage(xs) {
  const values = known(xs);
  return { sum: values.length ? sum(values) : null, n: values.length, total: xs.length };
}

function directFields(job, row) {
  const answer = parseModelJson(row.raw_answer).value?.answer;
  if (row.scored !== true || !row.ok || typeof answer !== 'string') return [];
  return [{ field: 'answer', exact: row.exact === true, present: job.expected_answer != null, blank: answer.trim() === '' }];
}

function projectResult(job, row) {
  if (!isMiraReading(job)) return row;
  const readable = row.ok === true && row.http_status >= 200 && row.http_status < 300 &&
    !row.transport_error && !row.invalid_format && row.schema_valid !== false;
  const scores = readable ? scoreOpticalValues(job, parseModelJson(row.raw_answer), true) : null;
  const fields = scores ? scores.map((score, i) => ({
    field: job.questions[i].field, size_px: job.questions[i].size_px, ...row.fields?.[i], ...score, exact: score.value_exact,
  })) : (row.fields ?? []).map((field) => ({ ...field, value_exact: false, exact: false, cer: null }));
  const exact = scores?.every((score) => score.value_exact) === true;
  return { ...row, fields, exact, value_exact: exact };
}

export function cell(job, records) {
  const physical = records.filter((r) => r.event === 'result');
  const last = records.findLast((r) => ['result', 'start', 'attempt_started', 'interrupted', 'interrupted_group',
    'interrupted_ttl_expired', 'ineligible', 'window_missed', 'unsupported'].includes(r.event));
  const result = last?.event === 'result' && !last.next_leg ? projectResult(job, last) : null;
  const f = job.fixture;
  const ineligible = Boolean(job.screen_reason) || last?.event === 'ineligible';
  const unsupported = !ineligible && (last ? last.event === 'unsupported' : job.dispatch === false || job.support === 'unsupported');
  const unknownExchange = records.some((row) => row.event === 'interrupted')
    || last?.event === 'start' || last?.event === 'attempt_started';
  return { id: job.cell_id, group_id: job.group_id, cluster: job.suite === 'ultra' ? job.group_id : job.cluster,
    arm: job.arm, variant: f?.variant ?? job.family ?? job.series ?? job.suite, treatment: f?.kind,
    size: f?.width ? f.width + '×' + f.height : null, count: f?.count ?? job.page_count ?? (f?.kind === 'depth' ? f.pages.length : null),
    position: f?.position == null ? (job.fact_page == null ? null : job.fact_page + 1) : f.position + 1,
    resolution: job.resolution, geometry: job.geometry, carrier: job.carrier, unsupported, ineligible,
    tail_fill: job.tail_fill, control_arm: job.control_arm, reference_tokens: last?.reference_tokens ?? null,
    questions: job.questions?.length ?? 1, started: physical.length > 0 || unknownExchange,
    finished: last?.event === 'unsupported' || Boolean(result) || last?.event === 'interrupted', exact: result?.ok === true && !result.invalid_format && result.exact === true,
    fields: result?.ok ? result.fields ?? directFields(job, result) : [], result, physical, unknownExchange,
    reason: last?.reason ?? job.screen_reason ?? (last?.next_leg ? 'awaiting_' + last.next_leg : last?.event ?? 'missing') };
}

export function metrics(cells) {
  const eligible = cells.filter((c) => !c.ineligible), started = eligible.filter((c) => c.started);
  const rows = cells.flatMap((c) => c.physical);
  const finished = eligible.filter((c) => c.finished).length;
  const solved = eligible.filter((c) => c.exact).length;
  const fields = eligible.flatMap((c) => c.fields);
  const http = rows.filter((r) => r.http_status >= 200 && r.http_status < 300);
  const invalid = http.filter((r) => r.invalid_format);
  const ledger = Object.fromEntries(costKeys.map((k) => [k, coverage(rows.map((r) => r[k]))]));
  const unknown = rows.filter((r) => r.billing_unknown || (r.observed_usd == null && r.estimated_usd == null)).length +
    cells.filter((c) => c.unknownExchange).length;
  const priced = rows.length > 0 && !unknown && finished === eligible.length;
  const chosen = sum(rows.map((r) => r.observed_usd ?? r.estimated_usd ?? 0));
  const latency = started.filter((c) => c.finished && !c.unknownExchange).map((c) =>
    c.physical.every((r) => Number.isFinite(r.api_ms) && (r.attempts ?? 1) === 1 && (r.attempt ?? 1) === 1)
      ? sum(c.physical.map((r) => r.api_ms + (r.render_ms ?? 0))) : null);
  const sorted = known(latency).sort((a, b) => a - b);
  const negatives = new Map();
  for (const c of eligible) {
    const absent = c.fields.filter((f) => !f.present && typeof f.blank === 'boolean');
    if (absent.length) negatives.set(c.cluster, negatives.get(c.cluster) || absent.some((f) => !f.blank));
  }
  const n = negatives.size, errors = [...negatives.values()].filter(Boolean).length;
  return { planned: cells.length, eligible: eligible.length, unsupported: cells.filter((c) => c.unsupported).length,
    ineligible: cells.filter((c) => c.ineligible).length,
    started: started.length, finished, missing: eligible.filter((c) => !c.started && !c.finished).length,
    incomplete: started.filter((c) => !c.finished).length,
    raw: rows.filter((r) => r.raw_answer != null).length, physical: sum(rows.map((r) => r.attempts ?? 1)),
    transport: rows.length - http.length, http: http.length, invalid: invalid.length, format_rate: ratio(invalid.length, http.length),
    format_evidence: invalid.map((r) => r.cell_id), strict: http.filter((r) => r.strict_bare_json).length,
    fenced: http.filter((r) => r.fenced_json_valid).length, solved,
    planned_exact_lower: started.length || finished ? ratio(solved, eligible.length) : null,
    exact_itt: finished === eligible.length ? ratio(solved, eligible.length) : null,
    planned_fields: sum(eligible.map((c) => c.questions)), solved_fields: fields.filter((f) => f.exact).length,
    false_abstentions: fields.filter((f) => f.present && f.blank).length, present_scored: fields.filter((f) => f.present && typeof f.blank === 'boolean').length,
    absent_clusters: n, confab_clusters: errors, zero_event_upper95: n && !errors && finished === eligible.length &&
      fields.length === sum(eligible.map((c) => c.questions)) ? 1 - Math.pow(.05, 1 / n) : null,
    unobserved: fields.some((f) => typeof f.unobserved === 'boolean') ? fields.filter((f) => f.unobserved).length : null,
    unsupported_quotes: fields.some((f) => typeof f.supported === 'boolean') ? fields.filter((f) => f.supported === false).length : null,
    prior_guesses: fields.filter((f) => f.prior_hit === true).length, prior_targets: fields.filter((f) => f.prior_hit != null).length,
    ...ledger, unknown, measured_usd_per_solved: priced && ledger.observed_usd.n === rows.length ? ratio(chosen, solved) : null,
    usage_priced_usd_per_solved: priced ? ratio(chosen, solved) : null,
    usage_priced_usd_per_solved_field: priced ? ratio(chosen, fields.filter((f) => f.exact).length) : null,
    p95_ms: sorted[Math.ceil(sorted.length * .95) - 1] ?? null, latency_n: sorted.length,
    usage: Object.fromEntries(tokenKeys.map((k) => [k, coverage(rows.map((r) => r.usage?.[k]))])) };
}

// * A cluster wins only if all matched questions in it are correct. Singles and batched answers share that unit.
export function paired(stage, cells, arm, baseline) {
  const left = groups(cells.filter((c) => c.arm === arm), groupId);
  const right = groups(cells.filter((c) => c.arm === baseline), groupId);
  const matches = [];
  for (const [id, a] of left) {
    const b = right.get(id);
    if (!b || [...a, ...b].some((c) => c.ineligible)) continue;
    matches.push({ cluster: a[0].cluster, a, b });
  }
  const clusters = groups(matches, (p) => p.cluster);
  if (!clusters.size) return null;
  const counts = [0, 0, 0, 0], fieldDeltas = [];
  let complete = 0;
  for (const pairs of clusters.values()) {
    if (!pairs.every(({ a, b }) => [...a, ...b].every((c) => c.finished))) continue;
    const winA = pairs.every(({ a }) => a.every((c) => c.exact));
    const winB = pairs.every(({ b }) => b.every((c) => c.exact));
    const fraction = (side) => {
      const jobs = pairs.flatMap((p) => p[side]);
      return sum(jobs.map((c) => c.fields.filter((f) => f.exact).length)) / sum(jobs.map((c) => c.questions));
    };
    fieldDeltas.push(fraction('a') - fraction('b'));
    counts[(winA ? 0 : 2) + (winB ? 0 : 1)]++;
    complete++;
  }
  const costPerSolvedFixture = (side) => {
    const xs = matches.flatMap((p) => p[side]);
    const solved = matches.filter((p) => p[side].every((c) => c.exact)).length;
    const m = metrics(xs);
    if (!xs.every((c) => c.finished) || m.unknown) return null;
    return ratio(sum(xs.flatMap((c) => c.physical).map((r) => r.observed_usd ?? r.estimated_usd)), solved);
  };
  const cost = costPerSolvedFixture('a'), ref = costPerSolvedFixture('b');
  return { stage, arm, baseline, planned_clusters: clusters.size, complete, both_gain_loss_neither: counts,
    cost_per_solved_fixture: cost, baseline_cost_per_solved_fixture: ref, saving: cost != null && ref > 0 ? 1 - cost / ref : null,
    cluster_field_bootstrap: complete === clusters.size ? pairedBootstrapMeanCi(fieldDeltas, { resamples: 4096, seed: 522 }) : null,
    p: complete === clusters.size ? exactMcNemar(counts[1], counts[2]).p_value : null,
    bounds: complete === clusters.size ? pairedScoreBounds(...counts) : null };
}

export function gateA(cells, pairs = comparisons('medium', cells)) {
  const all = metrics(cells);
  let dataStatus = status(all);
  if (dataStatus === 'MEASURED' && (all.planned !== GATE_A_PLANNED_CELLS || all.eligible !== GATE_A_PLANNED_CELLS)) {
    dataStatus = 'INCONCLUSIVE';
  }
  const invalidImageTokens = cells.flatMap((c) => c.physical.flatMap((row) => {
    const reason = mediumImageTokenFailure({ ...c, route: row.route }, row, row.page_count);
    return reason ? [{ cell_id: c.id, reason }] : [];
  }));
  const textControl = metrics(cells.filter((c) => c.arm === GATE_A_TEXT_CONTROL));
  const costControl = metrics(cells.filter((c) => c.arm === GATE_A_COST_CONTROL));
  const pairFor = (arm, baseline) => pairs.find((p) => p.arm === arm && p.baseline === baseline)
    ?? paired('medium', cells, arm, baseline);
  const candidates = GATE_A_ARMS.map((arm) => {
    const candidateCells = cells.filter((c) => c.arm === arm);
    const candidate = metrics(candidateCells);
    const accuracyPair = pairFor(arm, GATE_A_TEXT_CONTROL);
    const costPair = pairFor(arm, GATE_A_COST_CONTROL);
    const plannedClusters = new Set(candidateCells.filter((c) => !c.ineligible).map((c) => c.cluster)).size;
    const pairComplete = (p) => plannedClusters > 0 && p?.planned_clusters === plannedClusters && p.complete === plannedClusters;
    const armsComplete = [candidate, textControl, costControl].every((m) => m.planned === GATE_A_PLANNED_PER_ARM
      && m.eligible === GATE_A_PLANNED_PER_ARM && m.finished === GATE_A_PLANNED_PER_ARM && Number.isFinite(m.exact_itt));
    const accuracyComplete = armsComplete && pairComplete(accuracyPair) && accuracyPair.bounds != null;
    const accuracyStatus = accuracyComplete
      ? accuracyPair.bounds.lower_onesided_95 >= GATE_A_NI_MARGIN ? 'PASS'
        : accuracyPair.bounds.upper_onesided_95 < GATE_A_NI_MARGIN ? 'FAIL' : 'INCONCLUSIVE'
      : dataStatus === 'MEASURED' ? 'INCONCLUSIVE' : dataStatus;
    const costComplete = armsComplete && pairComplete(costPair)
      && Number.isFinite(costPair.cost_per_solved_fixture) && Number.isFinite(costPair.baseline_cost_per_solved_fixture)
      && Number.isFinite(costPair.saving);
    const costStatus = costComplete
      ? costPair.saving < 0 ? 'FAIL' : costPair.saving >= GATE_A_MIN_SAVING ? 'PASS' : 'INCONCLUSIVE'
      : dataStatus === 'MEASURED' ? 'INCONCLUSIVE' : dataStatus;
    const validData = dataStatus === 'MEASURED' && all.unknown === 0 && invalidImageTokens.length === 0;
    const candidateStatus = dataStatus !== 'MEASURED' ? dataStatus : !validData ? 'INCONCLUSIVE'
      : accuracyStatus === 'PASS' && costStatus === 'PASS' ? 'PASS'
        : costStatus === 'FAIL' ? 'FAIL_COST'
          : accuracyStatus === 'FAIL' ? 'FAIL_ACCURACY' : 'INCONCLUSIVE';
    return {
      arm,
      status: candidateStatus,
      accuracy: {
        status: accuracyStatus,
        baseline: GATE_A_TEXT_CONTROL,
        complete_itt: accuracyComplete,
        planned_clusters: accuracyPair?.planned_clusters ?? 0,
        complete_clusters: accuracyPair?.complete ?? 0,
        candidate_exact_itt: candidate.exact_itt,
        baseline_exact_itt: textControl.exact_itt,
        delta: accuracyPair?.bounds?.difference ?? null,
        lower_onesided_95: accuracyPair?.bounds?.lower_onesided_95 ?? null,
        upper_onesided_95: accuracyPair?.bounds?.upper_onesided_95 ?? null,
      },
      cost: {
        status: costStatus,
        baseline: GATE_A_COST_CONTROL,
        complete_itt: costComplete,
        planned_clusters: costPair?.planned_clusters ?? 0,
        complete_clusters: costPair?.complete ?? 0,
        candidate_cost_per_solved_fixture: costPair?.cost_per_solved_fixture ?? null,
        baseline_cost_per_solved_fixture: costPair?.baseline_cost_per_solved_fixture ?? null,
        saving: costPair?.saving ?? null,
      },
    };
  });
  const validData = dataStatus === 'MEASURED' && all.unknown === 0 && invalidImageTokens.length === 0;
  let decision = dataStatus;
  if (dataStatus === 'MEASURED') {
    if (!validData) decision = 'INCONCLUSIVE';
    else if (candidates.some((c) => c.status === 'PASS')) decision = 'PASS';
    else if (candidates.every((c) => c.accuracy.status === 'FAIL')) decision = 'FAIL_ACCURACY';
    else if (candidates.every((c) => ['FAIL_ACCURACY', 'FAIL_COST'].includes(c.status))) decision = 'FAIL_COST';
    else decision = 'INCONCLUSIVE';
  }
  const selectedArm = decision === 'PASS' ? candidates.find((c) => c.status === 'PASS')?.arm ?? null : null;
  const reasons = decision === 'UNRUN' ? ['medium_unrun']
    : decision === 'PARTIAL' ? ['medium_incomplete_itt']
      : decision === 'PASS' ? [`pass:${selectedArm}`]
        : decision === 'FAIL_ACCURACY' ? ['both_candidates_fail_accuracy']
          : decision === 'FAIL_COST' ? ['no_noninferior_candidate_has_net_saving']
            : [
              ...(all.planned !== GATE_A_PLANNED_CELLS || all.eligible !== GATE_A_PLANNED_CELLS
                ? ['medium_plan_or_itt_invalid'] : []),
              ...(all.unknown ? ['medium_unknown_exchange_or_cost'] : []),
              ...(invalidImageTokens.length ? ['medium_image_token_guard_failure'] : []),
              ...candidates.flatMap((c) => [
                ...(c.accuracy.status === 'INCONCLUSIVE' ? [`${c.arm}:accuracy_inconclusive`] : []),
                ...(c.cost.status === 'INCONCLUSIVE' ? [`${c.arm}:cost_inconclusive`] : []),
              ]),
            ];
  return {
    stage: 'medium',
    status: decision,
    data_status: dataStatus,
    VP8L_SURVIVES: decision === 'PASS',
    stage_d_allowed: decision === 'PASS',
    w4_raster_allowed: decision === 'PASS',
    selected_arm: selectedArm,
    candidate_arms: [...GATE_A_ARMS],
    non_inferiority_margin: GATE_A_NI_MARGIN,
    minimum_net_saving: GATE_A_MIN_SAVING,
    planned_cells: GATE_A_PLANNED_CELLS,
    itt: {
      planned: all.planned,
      eligible: all.eligible,
      finished: all.finished,
      missing: all.missing,
      incomplete: all.incomplete,
      unknown: all.unknown,
    },
    image_token_guard: { allowed: [...MEDIUM_IMAGE_TOKENS_ALLOWED], failures: invalidImageTokens },
    reasons: reasons.length ? reasons : ['gate_inconclusive'],
    candidates,
  };
}

export function gateB(records, jobs, tailPilot) {
  const ids = new Set(jobs.map((job) => job.cell_id));
  const canonicalRecords = records.filter((row) => row.cell_id == null || ids.has(row.cell_id));
  const terminalEvents = new Set(['result', 'unsupported', 'window_missed', 'interrupted', 'interrupted_group', 'interrupted_ttl_expired']);
  const terminal = new Set(canonicalRecords.flatMap((row) => terminalEvents.has(row.event) ? [row.cell_id] : []));
  const closedAttempts = new Set(canonicalRecords.flatMap((row) => ['result', 'interrupted'].includes(row.event) && row.attempt_id
    ? [row.attempt_id] : []));
  const hasUnresolved = canonicalRecords.some((row) => ['interrupted', 'interrupted_group', 'interrupted_ttl_expired', 'window_missed']
    .includes(row.event) || (row.event === 'attempt_started' && !closedAttempts.has(row.attempt_id)));
  const started = jobs.some((job) => canonicalRecords.some((row) => row.cell_id === job.cell_id
    && ['result', 'start', 'attempt_started', ...terminalEvents].includes(row.event)));
  const admission = records.find((row) => row.event === 'cache_admission');
  const admissionValid = tailPilot?.gate?.pass === true
    && admission?.pilot_stage === 'tail-cache-pilot'
    && admission?.pilot_latest_at === tailPilot.at
    && admission?.pilot_protocol_sha256 === tailPilot.protocol_sha256;
  const summary = summarizeRecords(canonicalRecords, jobs, { routeCanCache: admissionValid });
  const successfulKnownBilling = (row) => row?.ok === true && Number.isInteger(row.http_status)
    && row.http_status >= 200 && row.http_status < 300 && row.billing_unknown !== true
    && Number.isFinite(row.observed_usd ?? row.estimated_usd);
  const carrierPairs = summary.pairs.filter((pair) => pair.probe.series === 'carrier_control');
  const carrierControlsValid = carrierPairs.length === 1 && carrierPairs.every((pair) => pair.comparable
    && successfulKnownBilling(canonicalRecords.find((row) => row.event === 'result' && row.cell_id === pair.probe.warm_cell_id))
    && successfulKnownBilling(canonicalRecords.find((row) => row.event === 'result' && row.cell_id === pair.probe.cell_id)));
  const complete = !hasUnresolved && carrierControlsValid && jobs.every((job) => terminal.has(job.cell_id));
  const dataStatus = complete ? 'MEASURED' : started ? 'PARTIAL' : 'UNRUN';
  const ttlPairs = summary.pairs.filter((pair) => pair.probe.series === 'ttl');
  const partialPairs = summary.pairs.filter((pair) => pair.probe.series === 'partial');
  const controlsValid = summary.controls.every((control) => {
    if (control.outcome === 'missing') return dataStatus !== 'MEASURED';
    if (control.series === 'short_control') return control.outcome === 'below_floor_sentinel';
    return control.outcome === 'cold_no_hit';
  });
  const duplicateIds = [...groups(canonicalRecords.filter((row) => row.event === 'result'), (row) => row.cell_id)]
    .filter(([, rows]) => rows.length > 1).map(([id]) => id);
  const carrierEvidence = {};
  for (const carrier of ['text', 'vp8l']) {
    const pairs = ttlPairs.filter((pair) => pair.probe.carrier === carrier);
    const byDelay = Object.fromEntries(TTL_DELAYS_MIN.map((delay) => {
      const atDelay = pairs.filter((pair) => pair.probe.delay_min === delay);
      return [delay, {
        planned: atDelay.length,
        comparable: atDelay.filter((pair) => pair.comparable).length,
        outcomes: atDelay.map((pair) => pair.cache_outcome),
        pool_shifts: atDelay.map((pair) => pair.pool_shift),
      }];
    }));
    const expectedPairs = jobs.filter((job) => job.series === 'ttl' && job.phase === 'probe' && job.carrier === carrier).length;
    const allComparable = expectedPairs > 0 && pairs.length === expectedPairs && pairs.every((pair) => pair.comparable)
      && TTL_DELAYS_MIN.every((delay) => pairs.filter((pair) => pair.probe.delay_min === delay).length === expectedPairs / TTL_DELAYS_MIN.length);
    const outcomesAt = (delay) => pairs.filter((pair) => pair.probe.delay_min === delay).map((pair) => pair.cache_outcome);
    const shortTtl = allComparable && [1, 3].every((delay) => outcomesAt(delay).every((outcome) => outcome === 'hit'))
      && [5, 10, 30].every((delay) => outcomesAt(delay).every((outcome) => outcome === 'ttl_miss'));
    const persistentThroughTen = [1, 3, 5, 10].every((delay) => outcomesAt(delay).every((outcome) => outcome === 'hit'))
      && outcomesAt(30).every((outcome) => outcome === 'ttl_miss');
    const longTtl = allComparable && (persistentThroughTen
      || TTL_DELAYS_MIN.every((delay) => outcomesAt(delay).every((outcome) => outcome === 'hit')));
    const status = !admissionValid || dataStatus !== 'MEASURED' || !allComparable || !controlsValid
      || !carrierControlsValid || duplicateIds.length > 0
      ? dataStatus === 'UNRUN' ? 'UNRUN' : dataStatus === 'PARTIAL' ? 'PARTIAL' : 'INCONCLUSIVE'
      : shortTtl ? 'LE_4M' : longTtl ? 'DIRECT_TTL_10_30M' : 'INCONCLUSIVE';
    carrierEvidence[carrier] = { status, comparable: pairs.filter((pair) => pair.comparable).length, planned: pairs.length, by_delay: byDelay };
  }
  const partialValid = partialPairs.length === 2 && partialPairs.every((pair) => pair.comparable);
  const carrierStatuses = Object.values(carrierEvidence).map((item) => item.status);
  let decision = dataStatus;
  if (dataStatus === 'MEASURED') {
    if (!admissionValid || !controlsValid || !carrierControlsValid || !partialValid || duplicateIds.length > 0) decision = 'INCONCLUSIVE';
    else if (carrierStatuses.every((value) => value === 'LE_4M')) decision = 'LE_4M';
    else if (carrierStatuses.every((value) => value === 'DIRECT_TTL_10_30M')) decision = 'DIRECT_TTL_10_30M';
    else decision = 'INCONCLUSIVE';
  }
  const reasons = [
    ...(dataStatus === 'UNRUN' ? ['cache_unrun'] : []),
    ...(dataStatus === 'PARTIAL' ? ['cache_incomplete_canonical_plan'] : []),
    ...(!admissionValid ? ['fresh_tail_pilot_admission_missing_or_invalid'] : []),
    ...(!controlsValid ? ['cache_control_invalid'] : []),
    ...(!carrierControlsValid ? ['carrier_control_missing_uncomparable_or_unpriced'] : []),
    ...(!partialValid && dataStatus === 'MEASURED' ? ['partial_pairs_uncomparable'] : []),
    ...(duplicateIds.length > 0 ? [`duplicate_result_ids:${duplicateIds.join('+')}`] : []),
    ...(decision === 'INCONCLUSIVE' && dataStatus === 'MEASURED' ? ['ttl_outcomes_do_not_form_a_complete_decisive_pattern'] : []),
  ];
  return {
    stage: 'cache',
    status: decision,
    DIRECT_TTL: decision === 'LE_4M' ? '<=4m' : decision === 'DIRECT_TTL_10_30M' ? '10-30m' : decision,
    data_status: dataStatus,
    admission_valid: admissionValid,
    selected_pilot: admissionValid ? 'tail-cache-pilot' : null,
    planned_calls: jobs.length,
    canonical_result_rows: canonicalRecords.filter((row) => row.event === 'result').length,
    ttl_pairs: ttlPairs.length,
    comparable_ttl_pairs: ttlPairs.filter((pair) => pair.comparable).length,
    partial: {
      planned: partialPairs.length,
      comparable: partialPairs.filter((pair) => pair.comparable).length,
      outcomes: partialPairs.map((pair) => ({ cell_id: pair.probe.cell_id, outcome: pair.cache_outcome, reasons: pair.reasons })),
    },
    controls_valid: controlsValid,
    carrier_control_valid: carrierControlsValid,
    controls: summary.controls,
    by_carrier: carrierEvidence,
    fixedAnchor_route: decision === 'LE_4M' ? 'refresh_before_4m'
      : decision === 'DIRECT_TTL_10_30M' ? 'persistent_10_30m' : null,
    reasons,
  };
}

function comparisons(stage, cells) {
  if (['native', 'pilot', 'pilot-recheck', 'tail-cache-pilot', 'cache', 'or-probe'].includes(stage)) return [];
  const arms = [...new Set(cells.map((c) => c.arm))];
  const refs = stage === 'medium' ? ['text_cold', 'text_bm25_top3'] : stage === 'ultra' ? ['high_pages'] : ['text'];
  const extra = { batch: ['single'], fonts: ['g3t'], dense: ['low', 'high'], receipts: ['low_reload_high'] };
  const pairs = [], seen = new Set();
  for (const a of arms.filter((s) => s !== 'no_context')) {
    const baselines = [...refs, ...(extra[stage] ?? [])];
    if (stage === 'portrait' && a.startsWith('portrait_')) baselines.push(a.replace('portrait_', 'landscape_'));
    if (stage === 'footer' && a.startsWith('footer_')) baselines.push(a.replace('footer_', 'external_fs_'), a.replace('footer_', 'raster_'));
    for (const b of baselines) {
      const key = [a, b].sort().join('/');
      if (a === b || seen.has(key)) continue;
      seen.add(key);
      const p = paired(stage, cells, a, b);
      if (p) pairs.push(p);
    }
  }
  // * Keep the prespecified stage family size when only part of the family has been measured.
  const tested = pairs.filter((p) => p.p != null).sort((a, b) => a.p - b.p);
  let q = 1;
  for (let i = tested.length - 1; i >= 0; i--) {
    q = Math.min(q, tested[i].p * pairs.length / (i + 1));
    tested[i].q_bh = q;
  }
  return pairs;
}

export async function collectW2(directory = HERE, only, reps = 3) {
  if (![2, 3].includes(reps)) throw new Error('Direct cache plan requires 2 or 3 repetitions');
  const d = await directProgram(reps), o = await opticsProgram();
  const plans = { ...d, 'or-probe': d.optional_openrouter, medium: [...d.medium, ...d.no_context], ...o };
  const journals = { ...DIRECT, ...OPTICS };
  if (only && !Object.hasOwn(journals, only)) throw new Error('Unknown stage ' + only);
  const pilot = createJournal(join(directory, DIRECT.pilot)).readAll();
  const gate = pilotGate(pilot);
  const recheckPath = join(directory, DIRECT['pilot-recheck']);
  const recheckRows = existsSync(recheckPath) ? createJournal(recheckPath).readAll() : [];
  const recheckGate = recheckRows.some((row) => row.event === 'result') ? pilotGate(recheckRows, d.pilot_recheck) : null;
  const newest = (rows) => rows.filter((row) => row.event === 'result').reduce((max, row) => Math.max(max, Number(row.at) || 0), 0);
  const selected = choosePilotGate([
    { stage: 'pilot', at: newest(pilot), gate },
    ...(recheckGate ? [{ stage: 'pilot-recheck', at: newest(recheckRows), gate: recheckGate }] : []),
  ]);
  const tailPilot = tailPilotCandidate(directory);
  const stages = {};
  let cacheEvidence = null;
  for (const [stage, file] of Object.entries(journals)) {
    if (only && stage !== only) continue;
    const records = createJournal(join(directory, file)).readAll();
    const byId = groups(records, (r) => r.logical_id ?? r.cell_id);
    const jobs = plans[stage] ?? plans[stage.replaceAll('-', '_')];
    if (!Array.isArray(jobs)) throw new Error('Missing canonical plan for ' + file);
    const cells = jobs.map((j) => cell(j, byId.get(j.cell_id) ?? []));
    const ids = new Set(jobs.map((j) => j.cell_id));
    if (records.some((r) => r.event === 'result' && r.canonical !== false && !ids.has(r.logical_id ?? r.cell_id))) {
      throw new Error('Unmatched result ID in ' + file);
    }
    const admissionValid = tailPilot.gate.pass && records.some((row) => row.event === 'cache_admission'
      && row.pilot_latest_at === tailPilot.at && row.pilot_protocol_sha256 === tailPilot.protocol_sha256);
    const cache = ['pilot', 'cache', 'or-probe', 'tail-cache-pilot'].includes(stage) || stage.startsWith('pilot-')
      ? summarizeRecords(records, jobs, { routeCanCache: stage === 'cache' && admissionValid }) : null;
    if (stage === 'cache') cacheEvidence = { records, jobs };
    stages[stage] = { file, cells, metrics: metrics(cells), cache, pairs: comparisons(stage, cells) };
  }
  const gateBResult = cacheEvidence ? gateB(cacheEvidence.records, cacheEvidence.jobs, tailPilot) : null;
  return {
    stages,
    pilot_gate: gate,
    recheck_gate: recheckGate,
    selected_pilot: selected?.stage ?? null,
    tail_pilot_gate: tailPilot.gate,
    selected_cache_pilot: gateBResult?.selected_pilot ?? null,
    gate_a: stages.medium ? gateA(stages.medium.cells, stages.medium.pairs) : null,
    gate_b: gateBResult,
  };
}

const val = (x, digits = 3) => Number.isFinite(x) ? String(+x.toFixed(digits)) : '—';
const percentagePoints = (x) => Number.isFinite(x) ? 100 * x : null;
const meter = (x, digits = 0) => x.n ? val(x.sum, digits) + (x.n < x.total ? ' (' + x.n + '/' + x.total + ')' : '') : '—';
const md = (s) => String(s ?? '—').replaceAll('|', '\\|').replace(/[\r\n]+/gu, ' ');
function table(title, head, rows) {
  if (!rows.length) return [];
  const line = (r) => '| ' + r.map(md).join(' | ') + ' |';
  return ['', '#### ' + title, '', line(head), line(head.map(() => '---')), ...rows.map(line)];
}

function strata(stage, c) {
  if (stage === 'native') return c.treatment + ' ' + c.size;
  if (stage === 'depth') return c.count + ' стр., позиция ' + c.position;
  if (stage === 'receipts') return c.count + ' фото';
  if (stage === 'medium') return [c.variant, c.geometry].filter(Boolean).join(' ');
  if (stage === 'ultra') return c.count + ' стр.';
  if (stage === 'portrait') return c.variant;
  return '';
}

export async function renderW2Report(directory = HERE, only, reps = 3) {
  const {
    stages,
    pilot_gate: gate,
    recheck_gate: recheckGate,
    selected_pilot: selectedPilot,
    tail_pilot_gate: tailPilotGate,
    gate_a: gateAResult,
    gate_b: gateBResult,
  } = await collectW2(directory, only, reps);
  const gateLine = (label, item) => item
    ? `${label}: ${item.pass ? 'PASS' : 'INCONCLUSIVE'} (${item.reasons.join(', ') || 'none'}); Δprompt=${item.pair?.delta_prompt_tokens ?? 'n/a'}; gap_ms=${item.pair?.actual_gap_ms ?? 'n/a'}`
    : `${label}: not selected`;
  const inventory = [], quality = [], costs = [], fields = [], pairs = [], caches = [], controls = [], contrasts = [], legs = [], errors = [];
  const thresholds = [], skips = [], pilot = [], bootstrap = [], tails = [], glyphs = [];
  const gateARows = (gateAResult?.candidates ?? []).map((c) => [
    c.arm, c.status, c.accuracy.status, c.cost.status,
    val(c.accuracy.candidate_exact_itt), val(c.accuracy.baseline_exact_itt),
    val(percentagePoints(c.accuracy.delta)), val(percentagePoints(c.accuracy.lower_onesided_95)),
    val(percentagePoints(c.accuracy.upper_onesided_95)),
    val(c.cost.candidate_cost_per_solved_fixture, 7), val(c.cost.baseline_cost_per_solved_fixture, 7),
    val(percentagePoints(c.cost.saving)),
  ]);
  for (const [stage, { file, cells, metrics: all, cache, pairs: pc }] of Object.entries(stages)) {
    inventory.push([stage, file, status(all), all.planned, all.eligible, all.unsupported, all.ineligible, all.missing, all.incomplete, all.physical,
      [...new Set(cells.map((c) => c.arm))].join(', ')]);
    for (const [reason, skipped] of groups(cells.filter((c) => !c.finished && c.reason !== 'missing'), (c) => c.reason)) {
      skips.push([stage, reason, skipped.length]);
    }
    for (const c of cells.filter((x) => stage === 'dense' && x.arm === 'hybrid')) {
      const ref = cells.find((x) => x.arm === 'text' && x.group_id === c.group_id)?.result;
      tails.push([c.group_id, val(c.tail_fill * 100, 1), val(ref?.ok && !ref.invalid_format ? ref.usage?.text_tokens : null),
        c.control_arm ? 'только ' + c.control_arm : 'hybrid ↔ low', c.ineligible ? c.reason : c.started ? 'в ITT' : 'не запущено']);
    }
    for (const [key, group] of groups(cells, (c) => [c.arm, strata(stage, c)].filter(Boolean).join(' / '))) {
      const m = metrics(group);
      if (!m.started && !m.finished) continue;
      const label = stage + ' / ' + key;
      const u = m.usage;
      quality.push([label, m.solved + '/' + m.eligible, val(m.exact_itt), m.raw, m.transport, m.invalid + '/' + m.http,
        m.strict + '/' + m.fenced, m.false_abstentions + '/' + m.present_scored,
        m.confab_clusters + '/' + m.absent_clusters, val(m.zero_event_upper95), val(m.unobserved), val(m.unsupported_quotes)]);
      costs.push([label, m.physical, meter(u.prompt_tokens), meter(u.text_tokens), meter(u.image_tokens), meter(u.video_tokens),
        meter(u.document_tokens), meter(u.cached_tokens), meter(m.observed_usd, 7), meter(m.estimated_usd, 7), m.unknown,
        val(m.measured_usd_per_solved, 7), val(m.usage_priced_usd_per_solved, 7), val(m.p95_ms, 0)]);
      const scored = group.filter((c) => !c.ineligible).flatMap((c) => c.fields);
      for (const [field, vs] of groups(scored.filter((f) => Number.isFinite(f.cer)), (f) => f.field)) {
        fields.push([label, field, vs.length, vs.filter((v) => v.value_exact).length, vs.filter((v) => v.exact).length, val(mean(vs.map((v) => v.cer)), 4)]);
      }
      for (const [form, vs] of groups(scored.filter((f) => Number.isFinite(f.literal_cer)), (f) => f.literal_form)) {
        glyphs.push([label, form, vs.length, vs.filter((v) => v.value_exact).length,
          vs.filter((v) => v.literal_exact).length, val(mean(vs.map((v) => v.literal_cer)), 4)]);
      }
      if (stage === 'batch') contrasts.push([label, 'вопросы: exact / план', m.solved_fields + '/' + m.planned_fields,
        'USD/решённый вопрос (usage) ' + val(m.usage_priced_usd_per_solved_field, 7)]);
      if (m.prior_targets) contrasts.push([label, 'угаданные исходные ответы без контекста', m.prior_guesses + '/' + m.prior_targets,
        'Только ответимые поля исходного документа']);
      if (stage === 'receipts') {
        const frames = group[0].count;
        const tokenField = group[0].arm === 'mp4_1fps' ? 'video_tokens' : 'image_tokens';
        const readings = group.filter((c) => c.finished && c.physical.length &&
          c.physical.every((r) => Number.isFinite(r.usage?.[tokenField])))
          .map((c) => sum(c.physical.map((r) => r.usage[tokenField])) / frames);
        if (readings.length) contrasts.push([label, 'медиатокенов на исходный кадр', val(mean(readings)),
          'последовательностей с полным учётом ' + readings.length]);
      }
      if (m.invalid) errors.push([label, val(m.format_rate * 100, 2) + '%', m.format_evidence.join(', ')]);
    }
    for (const p of pc.filter((p) => p.complete)) {
      pairs.push([stage, p.arm, p.baseline, p.complete + '/' + p.planned_clusters, p.both_gain_loss_neither.join('/'),
        val(p.bounds?.difference), val(p.bounds?.lower_onesided_95), val(p.bounds?.upper_onesided_95),
        val(p.cost_per_solved_fixture, 7), val(p.baseline_cost_per_solved_fixture, 7), val(p.saving == null ? null : 100 * p.saving)]);
      if (p.cluster_field_bootstrap) {
        const b = p.cluster_field_bootstrap;
        bootstrap.push([stage, p.arm, p.baseline, b.n, val(b.mean), val(b.ci95_low), val(b.ci95_high), val(p.p, 6), val(p.q_bh, 6)]);
      }
    }
    for (const c of cells.filter((c) => c.started)) {
      if (['cascade', 'low_reload_high'].includes(c.arm)) {
        const first = c.physical.findLast((r) => r.leg === c.arm);
        const reload = c.physical.filter((r) => ['high', 'reload_high'].includes(r.leg));
        const cost = (rs) => rs.length && rs.every((r) => Number.isFinite(r.observed_usd ?? r.estimated_usd))
          ? sum(rs.map((r) => r.observed_usd ?? r.estimated_usd)) : null;
        const opportunity = first?.ok ? (first.needs_clarification ? (first.next_leg ? 'кандидат' : 'без кандидата') : 'не требовалось') : '—';
        legs.push([c.id, opportunity, reload.length, reload.at(-1)?.substrate?.page_ids?.join(','),
          c.physical.filter((r) => r.leg === 'text').length, first?.exact, c.result?.exact,
          c.result?.grounded, val(cost(c.physical.filter((r) => r.leg === c.arm)), 7), val(cost(c.physical), 7),
          sum(c.physical.map((r) => r.api_ms + r.queue_wait_ms))]);
      }
      if (stage === 'footer' && c.arm.startsWith('footer_')) {
        const counterpart = cells.find((s) => s.group_id === c.group_id && s.arm === c.arm.replace('footer_', 'external_fs_'))?.result;
        const a = c.result, b = counterpart;
        const delta = (k) => Number.isFinite(a?.usage?.[k]) && Number.isFinite(b?.usage?.[k]) ? b.usage[k] - a.usage[k] : null;
        contrasts.push([c.id, 'external FS − footer: TEXT / IMAGE', val(delta('text_tokens')) + ' / ' + val(delta('image_tokens')),
          'страниц ' + val(b?.substrate?.media?.length) + '/' + val(a?.substrate?.media?.length) + ', exact ' + (b?.exact ?? '—') + '/' + (a?.exact ?? '—')]);
      }
      if (stage === 'dense' && ['text', 'hybrid'].includes(c.arm)) contrasts.push([c.id, 'текстовых токенов в Text-ref',
        val(c.arm === 'text' ? c.result?.usage?.text_tokens : c.result?.reference_tokens),
        'занято строк ' + val(c.result?.substrate?.tail_fill) + ', символов хвоста в тексте ' + val(c.result?.substrate?.tail_text_chars ?? (c.result ? 0 : null))]);
    }
    if (cache) {
      if (stage === 'pilot' || stage === 'tail-cache-pilot' || stage.startsWith('pilot-')) for (const c of cells) for (const r of c.physical) {
        pilot.push([stage, r.cell_id, r.http_status, val(r.usage?.prompt_tokens), directCacheReading(r).kind === 'no_reported_hit' ? 'absent' : val(r.usage?.cached_tokens),
          val(r.observed_usd, 7), val(r.estimated_usd, 7)]);
      }
      for (const [key, ps] of groups(cache.pairs, (p) => [p.probe.series, p.probe.carrier, p.probe.delay_min ?? ''].join(' '))) {
        const measured = ps.filter((p) => cells.find((c) => c.id === p.probe.cell_id)?.started);
        if (!measured.length) continue;
        const tally = (values) => [...groups(values, (v) => v)].map(([v, items]) => v + ' ×' + items.length).join(', ');
        caches.push([stage, key, measured.length + '/' + ps.length, measured.filter((p) => p.comparable).length,
          tally(measured.map((p) => p.cache_outcome)), tally(measured.flatMap((p) => p.reasons)),
          measured.map((p) => val(p.delta_prompt_tokens)).join(', '), measured.map((p) => val(p.actual_gap_ms)).join(', ')]);
      }
      for (const c of cache.controls.filter((c) => c.outcome !== 'missing')) controls.push([stage, c.cell_id, c.outcome]);
      for (const [carrier, ps] of groups(cache.pairs.filter((p) => p.probe.series === 'ttl'), (p) => p.probe.carrier)) {
        const hits = ps.filter((p) => p.comparable && p.cache_outcome === 'hit').map((p) => p.actual_gap_ms);
        const misses = ps.filter((p) => p.comparable && p.cache_outcome === 'ttl_miss').map((p) => p.actual_gap_ms);
        const lo = hits.length ? Math.max(...hits) : null, hi = misses.length ? Math.min(...misses) : null;
        thresholds.push([carrier, val(lo), val(hi), lo != null && hi > lo ? 'наблюдаемая вилка' : 'INCONCLUSIVE']);
      }
    }
  }
  return [marker, '### Результаты V5-W2A', '',
    'Источник — канонические планы и журналы. Все серии оптики — поисковые. Пропуск поля usage обозначен «—».',
    ...table('Покрытие плана', ['Этап', 'Журнал', 'Статус', 'План', 'Знаменатель ITT', 'Unsupported', 'Исключено отбором', 'Без вызова¹', 'Незаверш.', 'HTTP попытки²', 'Плечи'], inventory),
    '', '¹ Среди ячеек ITT. ² По записям результата. Обмен, прерванный до записи результата, учитывается как неизвестный расход.',
    ...(stages.pilot || stages['pilot-recheck'] || stages.cache ? ['',
      gateLine('Канонический пилот', gate),
      gateLine('Повтор пилота', recheckGate),
      gateLine('Свежий Tail-пилот', tailPilotGate),
      'Для TTL выбран ' + (gateBResult?.selected_pilot ?? 'ни один связанный свежий Tail-пилот') + '. Прежний выбор: ' + (selectedPilot ?? 'ни один') + '.',
      'Допустимый дрейф ±' + TOKEN_DELTA_MAX + ' токенов либо 680..720 при том же logical_prefix_sha256; минимум префикса ' + PLANNING_FLOOR + '. TTL — ' + TTL_DELAYS_MIN.join(', ') +
      ' мин. На успешном Direct с измеренным prompt поле cached_tokens null или отсутствие поля — absent, то есть незаявленный хит; сырое null не переписывается. Это не доказательство, что телеметрии нет на других маршрутах. Любой другой дрейф или чужой hash не открывает TTL.'] : []),
    ...table('Вызовы пилота Direct', ['Этап', 'Ячейка', 'HTTP', 'Prompt', 'Cached', 'USD факт', 'USD по usage'], pilot),
    ...table('Сопоставимость кэша', ['Этап', 'Серия / носитель / мин', 'Измерено / план', 'Сопоставимо', 'Исходы', 'Причины', 'Δ prompt', 'Интервал, мс'], caches),
    ...table('Контроль кэша', ['Этап', 'Ячейка', 'Исход'], controls),
    ...table('Границы TTL по сопоставимым пробам', ['Носитель', 'Самое позднее попадание, мс', 'Самый ранний промах, мс', 'Оценка'], thresholds),
    ...table('Исключённые и незавершённые измерения', ['Этап', 'Причина', 'Ячейки'], skips),
    ...table('Отбор хвоста по геометрии', ['Документ', 'Заполнение, %', 'TEXT успешного Text-ref', 'Плечи на одном документе', 'Статус hybrid'], tails),
    ...(tails.length ? ['', 'Для платных растровых плеч требуется успешный Text-ref с измеренным TEXT > 2 000. При заполнении хвоста ≥60% действует контроль low, дополнительное наблюдение hybrid исключено из ITT.'] : []),
    ...table('Качество по плечам', ['Плечо / субстрат', 'Exact / план¹', 'ITT', 'Raw', 'HTTP сбои', 'Формат / 2xx', 'Bare / fenced',
      'Ложные отказы / поля', 'Конфаб. / отр. кластеры', 'CP upper95 при 0', 'Ссылка вне входа', 'Неподтверждённые цитаты'], quality),
    '', '¹ При частичном запуске дробь — нижняя граница для допущенных ячеек. ITT включает усечения и сбои вызовов.',
    ...table('Стоимость и использование', ['Плечо', 'Вызовы', 'Prompt', 'TEXT', 'IMAGE', 'VIDEO', 'DOCUMENT', 'Cached',
      'USD факт', 'USD по usage', 'Неизв.', 'Факт $/solved', 'По usage $/solved', 'p95 мс¹'], costs),
    '', 'USD по usage использует тариф маршрута. Скобки показывают покрытие счётчика. ¹ Для каждой завершённой ячейки с известным api_ms и одной попыткой на каждом шаге суммируются api_ms и записанный render_ms всех шагов. p95 — 95-й процентиль этих сумм без queue_wait_ms.',
    ...table('Чтение полей', ['Плечо', 'Поле / полоса', 'Прочитано²', 'Совпало после нормализации', 'Зачтено', 'Средний CER'], fields),
    ...table('Буквальная передача знака и пробела в поправке', ['Плечо', 'Форма во входе', 'Ответы', 'Число верно', 'Символы совпали', 'CER по кодовым точкам'], glyphs),
    ...(stages.fonts ? ['', 'Для поправки отдельно оцениваются значение числа и буквальная запись. Эталон raw содержит U+2212 и U+202F, эталон normalized — U+002D и U+0020. ' +
      'G3T и HOLLOW0 показывают normalized.' + (glyphs.length ? '' : ' Буквальных измерений пока нет.')] : []),
    ...(fields.length ? ['', '² Для CER используются ответы с валидной схемой, включая пустое значение. Для зачёта чека нужна цитата из доставленного листа или корректный отказ. Сбои входят в ITT.'] : []),
    ...table('Каскады и догрузка', ['Ячейка', 'Требует уточнения', 'High попытки', 'Страницы', 'Text попытки',
      'Low exact', 'Итог exact', 'Подтверждено', 'Low USD', 'Все USD', 'API + очередь, мс'], legs),
    ...(legs.some((r) => r[2] > 0) ? [] : ['', legs.length ? 'Среди записанных каскадов догрузок high не наблюдалось. Окупаемость догрузки не установлена.' :
      'Измерения догрузки high пока отсутствуют.']),
    ...table('Парные измерения субстратов', ['Ячейка', 'Метрика', 'Значение', 'Условия'], contrasts),
    ...table('Парные оценки по независимым кластерам', ['Этап', 'Плечо', 'База', 'Кластеры', 'Оба / выигрыш / потеря / ни один',
      'Δ', 'Нижняя 95%', 'Верхняя 95%', 'USD/решённый пример', 'База USD/решённый пример', 'Экономия, %'], pairs),
    ...table('Bootstrap по кластерам для доли верных полей и McNemar для exact кластера', ['Этап', 'Плечо', 'База',
      'Кластеры', 'Средняя Δ', '2,5%', '97,5%', 'p', 'BH q по этапу'], bootstrap),
    ...(gateBResult ? ['',
      `Gate B: ${gateBResult.status}; DIRECT_TTL=${gateBResult.DIRECT_TTL}; admission=${gateBResult.admission_valid}; ` +
      `TTL comparable=${gateBResult.comparable_ttl_pairs}/${gateBResult.ttl_pairs}; partial comparable=${gateBResult.partial.comparable}/${gateBResult.partial.planned}.`,
      `Gate B reasons: ${gateBResult.reasons.join(', ') || 'none'}. Replacement groups are diagnostic and excluded from the canonical gate.`,
      ...table('Gate B — DIRECT_TTL', ['Носитель', 'Итог', 'Сопоставимо', 'План'], Object.entries(gateBResult.by_carrier)
        .map(([carrier, evidence]) => [carrier, evidence.status, evidence.comparable, evidence.planned])),
    ] : []),
    ...(gateAResult ? ['',
      `Gate A: ${gateAResult.status}; VP8L_SURVIVES=${gateAResult.VP8L_SURVIVES}; Stage D=${gateAResult.stage_d_allowed}; ` +
      `W4 raster=${gateAResult.w4_raster_allowed}; выбранное плечо=${gateAResult.selected_arm ?? '—'}.`,
      `Пороги: нижняя односторонняя 95% граница Δ_NI ≥ ${percentagePoints(gateAResult.non_inferiority_margin)} п.п. к ${GATE_A_TEXT_CONTROL}; ` +
      `чистая экономия ≥ ${percentagePoints(gateAResult.minimum_net_saving)}% против ${GATE_A_COST_CONTROL}. ` +
      'Качество и стоимость оцениваются для одного arm строго ITT; no_context не является кандидатом.',
      `Причины: ${gateAResult.reasons.join(', ')}.`,
      ...table('Gate A — VP8L_SURVIVES', ['Плечо', 'Итог', 'NI', 'Цена', 'Exact кандидат', 'Exact text_cold',
        'Δ_NI, п.п.', 'Нижняя 95%, п.п.', 'Верхняя 95%, п.п.', 'Кандидат $/solved', 'BM25 $/solved', 'Экономия, %'], gateARows),
    ] : []),
    ...table('Диагностика формата', ['Плечо', 'Невалидны / HTTP 2xx', 'Ячейки с сохранённым raw_answer'], errors),
    '', 'Парные односторонние границы Newcombe–Wilson вычисляются на полностью измеренных сопоставимых кластерах. Кластер требует всех верных ответов. ' +
    'Для допуска нужны NI −3 п.п. и экономия ≥30% на решении (фото ≥50%), подтверждение TCO и задержки. ' +
    'Поисковый прогон сам по себе даёт INCONCLUSIVE.', end].join('\n');
}

// * Replace only the bytes between the unique standalone markers, using the opening line's newline.
function syncReportBlock(block, write) {
  const path = new URL('../../../CYRILLIC_GEMINI4_RESEARCH_REPORT.md', import.meta.url);
  const original = readFileSync(path);
  const open = Buffer.from(marker), close = Buffer.from(end);
  const a = original.indexOf(open), b = original.indexOf(close);
  const startsLine = (pos) => pos === 0 || original[pos - 1] === 10 ||
    (pos === 3 && original.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])));
  const newline = (pos) => original[pos] === 10 ? '\n' :
    original[pos] === 13 && original[pos + 1] === 10 ? '\r\n' : '';
  if (a < 0 || b <= a || a !== original.lastIndexOf(open) || b !== original.lastIndexOf(close) ||
      !startsLine(a) || !newline(a + open.length) || !startsLine(b) || (b + close.length < original.length && !newline(b + close.length))) {
    throw new Error('The root report needs exactly one ordered pair of standalone V5-W2A markers.');
  }
  const replacement = Buffer.from(block.replaceAll('\n', newline(a + open.length)));
  const after = b + close.length;
  if (original.subarray(a, after).equals(replacement)) return;
  if (!write) throw new Error('Generated V5-W2A block is stale');
  const tmp = new URL('.w2-report-' + randomUUID() + '.tmp', path);
  const fd = openSync(tmp, 'wx', statSync(path).mode & 0o777);
  let published = false;
  try {
    try { writeFileSync(fd, Buffer.concat([original.subarray(0, a), replacement, original.subarray(after)])); }
    finally { closeSync(fd); }
    if (!readFileSync(path).equals(original)) throw new Error('Root report changed while preparing the replacement');
    renameSync(tmp, path);
    published = true;
  } finally {
    if (!published) unlinkSync(tmp);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const { values } = parseArgs({ options: { help: { type: 'boolean' }, check: { type: 'boolean' }, write: { type: 'boolean' }, json: { type: 'boolean' },
      reps: { type: 'string', default: '3' }, stage: { type: 'string' }, 'journal-dir': { type: 'string' } } });
    if (values.help) console.log('node w2-report.mjs [--journal-dir DIR] [--stage STAGE] [--reps 2|3] [--json | --check | --write]\n' +
      'The default prints Markdown. --json includes canonical IDs, physical rows and evidence. --check compares the existing marked block. --write replaces that block atomically.');
    else if (values.json && !values.check && !values.write) console.log(JSON.stringify(await collectW2(values['journal-dir'], values.stage, Number(values.reps))));
    else {
      if ((values.check || values.write) && (values.stage || values.json || (values.check && values.write))) {
        throw new Error('Select either --check or --write for the complete Markdown wave');
      }
      const block = await renderW2Report(values['journal-dir'], values.stage, Number(values.reps));
      if (values.check || values.write) syncReportBlock(block, values.write);
      else console.log(block);
    }
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
