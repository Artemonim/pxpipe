/** Offline V5-W2B ledger, paired workflows and generated Markdown. */
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { exactMcNemar, pairedBootstrapMeanCi, percentile } from '../v3/p0-audit.mjs';
import { pairedScoreBounds } from '../v4/w1-pairs.mjs';
import { createJournal } from './journal-v5.mjs';
import { MODELS } from './client-v5.mjs';
import { CPU_USD_PER_HOUR, fingerprint, knownSum, planW2b, projectW2bCells, readExecution, runW2b } from './w2b-runner.mjs';
import { assessTextPilot, buildTextStage, MEMORY_CALIBRATION, recordedTextCells, TEXT_STAGES } from './w2b-text.mjs';
import { assessCodePilot, buildCodeStage, CODE_STAGES, codeControls, recordedCodePilotCells } from './w2b-code.mjs';
import { matchesManifest, RECORDED_JOURNALS, RECORDED_TREE } from './w2b-manifests.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPORT = resolve(HERE, '../../../CYRILLIC_GEMINI4_RESEARCH_REPORT.md');
const OPEN = '<!-- V5-W2B-RESULTS -->', CLOSE = '<!-- /V5-W2B-RESULTS -->';
const tokenKeys = ['prompt_tokens', 'completion_tokens', 'reasoning_tokens', 'image_tokens', 'cached_tokens'];
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const ratio = (a, b) => Number.isFinite(a) && b > 0 ? a / b : null;
const mean = (xs) => ratio(sum(xs), xs.length);
const groups = (xs, key) => Map.groupBy(xs, key);
const count = (xs, fn) => xs.filter(fn).length;
const boot = (xs) => xs.length ? pairedBootstrapMeanCi(xs, { resamples: 4096, seed: 522 }) : null;
const tally = (xs) => Object.fromEntries([...groups(xs, (x) => x)].map(([k, list]) => [k, list.length]));
const events = new Set(['manifest', 'attempt_started', 'attempt_response', 'attempt_error', 'attempt_charge',
  'result', 'stopped', 'skipped', 'recovery', 'abandoned']);

function meter(xs) {
  const values = xs.filter(Number.isFinite);
  return { n: values.length, total: xs.length, sum: values.length ? sum(values) : null };
}

function timing(xs) {
  const values = xs.filter(Number.isFinite).sort((a, b) => a - b);
  return { ...meter(xs), p95: values[Math.ceil(values.length * .95) - 1] ?? null };
}

function validate(rows, plan) {
  const fail = (reason) => { throw new Error(plan.journal + ': ' + reason); };
  const header = rows[0];
  if (header?.event !== 'manifest' || header.wave !== plan.wave || header.stage !== plan.stage
    || header.sha256 !== plan.manifest_sha256 || header.protocol_sha256 !== plan.protocol_sha256
    || count(rows, (r) => r.event === 'manifest') !== 1) fail('manifest/protocol mismatch');
  const cells = new Map(plan.cells.map((c) => [c.cell_id, c]));
  const state = readExecution(rows);
  const receipts = new Set();
  for (const r of rows.slice(1)) {
    const start = state.attempts.get(r.attempt_id);
    const c = cells.get(r.cell_id ?? start?.cell_id);
    if (!events.has(r.event) || !c || (r.attempt_id != null && start?.cell_id !== c.cell_id)
      || ['arm', 'pair_id', 'cluster', 'leg'].some((k) => r[k] !== undefined && r[k] !== c[k])
      || (r.stage !== undefined && r.stage !== plan.stage) || (r.wave !== undefined && r.wave !== plan.wave)
      || (r.route !== undefined && r.route !== (c.route ?? 'openrouter'))
      || (r.model !== undefined && r.model !== (c.model ?? MODELS.hydrogen))
      || (r.ok === true && r.service_tier !== (c.route === 'direct-google' ? 'default' : 'flex'))) fail('unmatched row for ' + (r.cell_id ?? r.attempt_id));
    if (['result', 'attempt_response', 'attempt_charge', 'attempt_error'].includes(r.event) && !start) fail('missing attempt start');
    if (r.event === 'attempt_response') {
      if (receipts.has(r.attempt_id)) fail('duplicate receipt for ' + r.attempt_id);
      receipts.add(r.attempt_id);
    }
  }
  return state;
}

function billableOutputTokens({ route, usage }) {
  const completion = usage?.completion_tokens;
  if (!Number.isFinite(completion)) return null;
  if (route !== 'direct-google') return completion;
  return knownSum([completion, usage.reasoning_tokens ?? 0]);
}

function ledger(cells) {
  const attempts = cells.flatMap((c) => c.attempts);
  const usage = Object.fromEntries(tokenKeys.map((k) => [k, meter(attempts.map((a) => a.usage?.[k]))]));
  usage.billable_output_tokens = meter(attempts.map(billableOutputTokens));
  const prep = cells.flatMap((c) => c.prep);
  const attempted = count(cells, (c) => c.attempts.length);
  const results = cells.map((c) => c.end).filter((r) => r?.event === 'result');
  const parsed = results.filter((r) => !r.tool_turn && !r.transport_error);
  return { planned: cells.length, conditional: count(cells, (c) => c.job.conditional_on), attempted, physical: attempts.length,
    retries: attempts.length - attempted, no_attempt: cells.length - attempted, not_sent: sum(cells.map((c) => c.not_sent)),
    unrun: count(cells, (c) => !c.measured), completed: results.length, skipped: count(cells, (c) => c.end?.event === 'skipped'),
    abandoned: count(cells, (c) => c.end?.event === 'abandoned'), open: count(cells, (c) => c.measured && !c.terminal),
    stop_reasons: tally(cells.flatMap((c) => c.stopReasons)),
    transport_failed_attempts: count(attempts, (a) => a.status >= 300) + sum(cells.map((c) => c.transportErrors)),
    unsupported_receipts: count(attempts, (a) => a.unsupported), no_receipt: count(attempts, (a) => a.status == null),
    parser_failed_cells: count(results, (r) => r.invalid_format), failed_results: count(results, (r) => !r.ok),
    json_responses: parsed.length, strict_json: count(parsed, (r) => r.strict_bare_json), fenced_json: count(parsed, (r) => r.fenced_json_valid),
    schema_valid: count(parsed, (r) => r.schema_valid), exact_itt_count: count(results, (r) => r.exact_itt === true),
    failed_tool_turns: count(results, (r) => r.tool_turn && !r.exact_itt),
    http_status: tally(attempts.map((a) => a.status ?? 'no_receipt')),
    explicitly_unbilled: count(attempts, (a) => a.unbilled), unknown: count(attempts, (a) => a.unknown),
    unresolved: count(attempts, (a) => a.unresolved), observed_usd: meter(attempts.map((a) => a.observed)),
    estimated_usd: meter(attempts.map((a) => a.estimated)), held_usd: meter(attempts.map((a) => a.held)),
    cpu_estimated_usd: meter(prep.map((r) => r.cpu_usd)), cpu_ms: meter(prep.map((r) => r.preprocess_cpu_ms)),
    cpu_billable_ms: meter(prep.map((r) => r.cpu_billable_ms)), preprocess_wall_ms: meter(prep.map((r) => r.preprocess_wall_ms)),
    api_ms: timing(attempts.map((a) => a.api_ms)), cell_wall_ms: timing(cells.filter((c) => c.measured).map((c) => c.wall)),
    usage };
}

function workflows(stage, cells) {
  const byId = new Map(cells.map((c) => [c.job.cell_id, c]));
  const prerequisites = new Set(cells.map((c) => c.job.conditional_on));
  return cells.filter((c) => !prerequisites.has(c.job.cell_id)).map((final) => {
    const job = final.job, first = byId.get(job.conditional_on);
    const legs = first ? [first, final] : [final];
    const cascade = stage === 'router' && job.arm === 'cascade_full';
    const gateSilence = cascade && first.end?.ok && first.end.schema_valid && first.end.grade?.needs_action === false;
    const skippedSilence = gateSilence && final.end?.event === 'skipped' && final.end.reason === 'gate_valid_silence';
    const patch = ['stage-a', 'oracle', 'index', 'structure'].includes(stage);
    const exact = final.end?.ok === true && final.end.exact_itt === true && (!patch || final.end.grade?.patch_pass === true)
      && (!first || cascade || first.end?.exact_itt === true);
    const attempts = legs.flatMap((c) => c.attempts);
    const api = knownSum(legs.map((c) => c.api)), cpu = knownSum(legs.map((c) => c.cpu));
    const measured = legs.some((c) => c.measured);
    return { stage, arm: cascade ? 'cascade' : job.arm, id: job.pair_id, cluster: job.cluster, stratum: job.stratum,
      final, first, legs, measured, terminal: legs.every((c) => c.terminal), solved: Boolean(exact || (skippedSilence && job.stratum === 'silence')),
      api, usd: measured && !attempts.some((a) => a.unresolved) ? knownSum([api, cpu]) : null,
      reasoning: attempts.length ? knownSum(attempts.map((a) => a.usage?.reasoning_tokens)) : null,
      billableOutput: knownSum(attempts.map(billableOutputTokens)),
      wall: knownSum(legs.map((c) => c.wall)), gateSilence };
  });
}

function risk(xs, event) {
  const clustered = [...groups(xs, (x) => x.cluster).values()];
  const hits = count(clustered, (group) => group.some(event));
  return { events: count(xs, event), n: xs.length, clusters: clustered.length, affected_clusters: hits,
    zero_upper95: clustered.length && !hits ? 1 - .05 ** (1 / clustered.length) : null };
}

function armMetrics(planned) {
  const xs = planned.filter((x) => x.measured);
  const done = xs.filter((x) => x.terminal);
  const solved = count(xs, (x) => x.solved);
  const costs = knownSum(xs.map((x) => x.usd));
  const graded = xs.filter((x) => x.final.end?.ok && x.final.end.grade?.valid);
  const grade = (x) => x.final.end.grade;
  const { stage, arm } = planned[0];
  const legs = xs.flatMap((x) => x.legs);
  const stats = ledger(planned.flatMap((x) => x.legs));
  const metric = { planned: planned.length, itt_n: xs.length, unrun: planned.length - xs.length,
    terminal: done.length, solved, exact_itt: ratio(solved, xs.length), usd_per_solved: ratio(costs, solved),
    api_usd_per_solved: stats.unresolved ? null : ratio(knownSum(xs.map((x) => x.api)), solved), wall_ms: timing(xs.map((x) => x.wall)),
    ledger: stats, failed_ids: xs.filter((x) => !x.solved).map((x) => x.id),
    open_ids: xs.filter((x) => !x.terminal).map((x) => x.id) };
  if (['stage-a', 'oracle', 'index', 'structure'].includes(stage)) {
    metric.patch = { passed: solved, itt_n: xs.length, states: tally(xs.map((x) => x.final.end?.grade?.patch_state ?? 'ungraded')),
      evidence_correct: count(graded, (x) => grade(x).evidence_correct), abstained: count(graded, (x) => grade(x).patch_state === 'abstained'),
      rejected_by_worker: count(graded, (x) => grade(x).patch_state === 'rejected') };
  }
  if (stage === 'oracle') {
    const firsts = xs.map((x) => x.first ?? x.final);
    const receipts = firsts.flatMap((c) => c.attempts);
    const matched = receipts.filter((a) => a.pages > 0 && Number.isFinite(a.usage?.image_tokens));
    metric.oracle = { routes: tally(receipts.map((a) => a.route)), resolutions: tally(receipts.map((a) => a.resolution ?? 'text')),
      pages_requested: meter(receipts.map((a) => a.pages)), metered_n: matched.length,
      image_tokens_per_page: ratio(sum(matched.map((a) => a.usage.image_tokens)), sum(matched.map((a) => a.pages))),
      digest_o200k: meter(firsts.filter((c) => c.job.leg === 'digest').map((c) => c.end?.grade?.digest_tokens)) };
  }
  if (stage === 'index') metric.lookup = { valid: count(xs, (x) => x.first.end?.exact_itt),
    cancelled: count(xs, (x) => x.final.end?.event === 'skipped'), calls: tally(xs.flatMap((x) =>
      x.first.end?.grade?.selections?.map((s) => s.name) ?? [])) };
  if (stage === 'nolima' || stage === 'aggregate') {
    const present = graded.filter((x) => grade(x).answerable === true);
    const blind = arm === 'no-context';
    const absent = blind ? xs.filter((x) => x.final.end?.ok && (grade(x)?.valid || grade(x)?.confabulation === true))
      : graded.filter((x) => grade(x).answerable === false);
    metric.answers = { planned_source_present: count(planned, (x) => x.final.job.source_answerable),
      planned_source_absent: count(planned, (x) => x.final.job.source_answerable === false),
      present_n: count(xs, (x) => x.final.job.answerable), absent_n: count(xs, (x) => x.final.job.answerable === false),
      present_exact: count(present, (x) => x.solved), absent_exact: count(absent, (x) => x.solved),
      false_refusals: risk(present, (x) => grade(x).abstained_any),
      confabulations: risk(absent, (x) => blind ? grade(x).confabulation : !grade(x).abstained_all),
      unknown: xs.length - present.length - absent.length };
    if (blind) {
      const eligible = graded.filter((x) => x.final.job.source_answerable);
      metric.blind_control = { assessed: absent.length, correct_abstentions: count(graded, (x) => grade(x).correct_abstention),
        prior_hits: count(eligible, (x) => grade(x).prior_hit), prior_graded: eligible.length,
        prior_itt: count(xs, (x) => x.final.job.source_answerable) };
      metric.failed_ids = xs.filter((x) => !x.final.end?.grade?.correct_abstention).map((x) => x.id);
    } else if (stage === 'aggregate') metric.quote = { n: graded.length,
      count_correct: count(graded, (x) => grade(x).count_correct), sum_correct: count(graded, (x) => grade(x).sum_correct),
      cer: ratio(sum(graded.map((x) => grade(x).quote_edits)), sum(graded.map((x) => grade(x).quote_chars))) };
  }
  if (['memory-v2', 'reasoning-v2'].includes(stage)) {
    const inputs = legs.flatMap((c) => c.attempts).map((a) => a.usage?.prompt_tokens);
    metric.budget_8k = { metered: meter(inputs), over: count(inputs, (v) => v > 8000),
      max: inputs.some(Number.isFinite) ? Math.max(...inputs.filter(Number.isFinite)) : null };
  }
  if (['memory-v2', 'reasoning-v2', 'delta', 'retrieval'].includes(stage)) metric.text_errors = {
    graded: graded.length, fabricated_fields: sum(graded.map((x) => grade(x).fabricated)),
    false_refusal_fields: sum(graded.map((x) => grade(x).false_refusals)) };
  if (stage === 'retrieval') metric.recall = Object.fromEntries([...groups(xs, (x) => x.stratum)].map(([s, list]) =>
    [s, meter(list.map((x) => x.final.end?.target_recall))]));
  if (stage === 'router' && arm === 'cascade') metric.neutral_false_silence = risk(
    xs.filter((x) => x.stratum !== 'silence' && x.first.end?.ok && x.first.end.schema_valid), (x) => x.gateSilence);
  return metric;
}

function references(x) {
  if (x.stage === 'router') return x.arm === 'single_long' ? [] : ['router/single_long'];
  if (x.stage === 'stage-a' && x.arm === 'text-full') return [];
  if (x.stage === 'stage-a' && x.arm === 'text-ci-fail-only') return ['stage-a/text-full'];
  if (x.final.job.compare_to || x.final.job.additional_compare_to) {
    return [x.final.job.compare_to, x.final.job.additional_compare_to].filter(Boolean).map((a) => x.stage + '/' + a);
  }
  return codeControls(x.stage, x.arm);
}

// * Resample whole matched clusters. Undefined USD/solved in any draw leaves the interval unreported.
function savingInterval(clustered) {
  if (clustered.length < 2 || clustered.some((g) => g.some(([a, b]) => a.usd == null || b.usd == null))) return null;
  const totals = clustered.map((g) => [sum(g.map(([a]) => a.usd)), count(g, ([a]) => a.solved),
    sum(g.map(([, b]) => b.usd)), count(g, ([, b]) => b.solved)]);
  const draws = [];
  let seed = 522;
  for (let i = 0; i < 4096; i++) {
    const sample = [0, 0, 0, 0];
    for (let j = 0; j < totals.length; j++) {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      const row = totals[Math.floor(seed / 0x100000000 * totals.length)];
      for (let k = 0; k < sample.length; k++) sample[k] += row[k];
    }
    const [cost, solved, baseCost, baseSolved] = sample;
    if (!solved || !baseSolved || !baseCost) return null;
    draws.push(1 - cost * baseSolved / (baseCost * solved));
  }
  return { lower95: percentile(draws, .025), upper95: percentile(draws, .975) };
}

function compare(key, ref, candidates, controls, textTrack) {
  const controlsById = new Map(controls.map((x) => [x.id, x]));
  const pairs = candidates.map((a) => [a, controlsById.get(a.id)]);
  const matched = pairs.filter(([a, b]) => a.measured && b?.measured && a.cluster === b.cluster);
  const complete = matched.length === pairs.length && matched.every(([a, b]) => a.terminal && b.terminal);
  const clustered = [...groups(matched, ([a]) => a.cluster).values()];
  const counts = [0, 0, 0, 0], deltas = [];
  for (const group of clustered) {
    const a = group.every(([x]) => x.solved), b = group.every(([, x]) => x.solved);
    counts[(a ? 0 : 2) + (b ? 0 : 1)]++;
    deltas.push(mean(group.map(([x, y]) => Number(x.solved) - Number(y.solved))));
  }
  const score = complete ? pairedScoreBounds(...counts) : null;
  const patchNI = ['stage-a/text-full', 'stage-a/text-ci-fail-only'].includes(ref);
  const threshold = textTrack ? -.03 : patchNI ? -.05 : null;
  const costPerSolved = (side) => ratio(knownSum(matched.map((p) => p[side].usd)), count(matched, (p) => p[side].solved));
  const candidate = costPerSolved(0), baseline = costPerSolved(1);
  const delta = (k) => meter(matched.map(([a, b]) => a.terminal && b.terminal && Number.isFinite(a[k]) && Number.isFinite(b[k]) ? a[k] - b[k] : null));
  const saving_ci = complete ? savingInterval(clustered) : null;
  const savingThreshold = textTrack ? .30 : ref === 'stage-a/text-ci-fail-only' || ref === 'stage-a/text-compact' ? .35 : null;
  const short = key === 'router/single_short' ? [0, 1].map((side) => {
    const finals = matched.map((pair) => pair[side].final.end);
    return { valid_schema: count(finals, (r) => r?.schema_valid), n: finals.length,
      answer_bytes: meter(finals.map((r) => typeof r?.raw_answer === 'string' ? Buffer.byteLength(r.raw_answer) : null)),
      output_tokens: meter(matched.flatMap((pair) => pair[side].final.attempts.map(billableOutputTokens))) };
  }) : null;
  const ranked = key === 'retrieval/hybrid' && ref === 'retrieval/bm25_text' ? matched.filter(([a, b]) =>
    Array.isArray(a.final.end?.selected) && Array.isArray(b.final.end?.selected)) : null;
  return { candidate: key, control: ref, planned_pairs: pairs.length, measured_pairs: matched.length,
    ...(short ? { short_schema: { candidate: short[0], control: short[1] } } : {}),
    ...(ranked ? { retrieval_rankings: { n: ranked.length, changed: count(ranked, ([a, b]) =>
      JSON.stringify(a.final.end.selected) !== JSON.stringify(b.final.end.selected)) } } : {}),
    paired_ids: matched.map(([a]) => a.id), clusters: clustered.length, complete,
    both_gain_loss_neither: counts, bounds: score, threshold,
    ni: score && threshold != null && score.lower_onesided_95 >= threshold ? 'PAIRWISE_NI'
      : score && threshold != null && score.upper_onesided_95 < threshold ? 'BELOW_MARGIN' : 'INCONCLUSIVE',
    p: complete ? exactMcNemar(counts[1], counts[2]).p_value : null, q_bh: null,
    cluster_exact_delta: complete ? boot(deltas) : null, saving_ci, saving_threshold: savingThreshold,
    saving_verdict: savingThreshold != null && saving_ci?.lower95 >= savingThreshold ? 'PAIRWISE_SAVING'
      : savingThreshold != null && saving_ci?.upper95 < savingThreshold ? 'BELOW_TARGET' : 'INCONCLUSIVE',
    usd_per_solved: candidate, control_usd_per_solved: baseline,
    saving: candidate != null && baseline > 0 ? 1 - candidate / baseline : null,
    reasoning_delta: delta('reasoning'), wall_delta_ms: delta('wall'),
    completion_delta: delta('billableOutput') };
}

function comparisons(byArm, textTrack) {
  const result = [], seen = new Set();
  for (const [key, list] of byArm) {
    for (const ref of references(list[0])) {
      const identity = [key, ref].sort().join('|');
      if (ref === key || seen.has(identity) || !byArm.has(ref)) continue;
      seen.add(identity);
      result.push(compare(key, ref, list, byArm.get(ref), textTrack));
    }
  }
  for (const family of groups(result, (p) => p.candidate.split('/')[0]).values()) {
    const tested = family.filter((p) => p.p != null).sort((a, b) => a.p - b.p);
    let q = 1;
    for (let i = tested.length - 1; i >= 0; i--) {
      q = Math.min(q, tested[i].p * family.length / (i + 1));
      tested[i].q_bh = q;
    }
  }
  return result;
}

function projection(byArm) {
  const baseline = byArm.get('router/single_long'), cascade = byArm.get('router/cascade');
  const baselineById = new Map(baseline.map((x) => [x.id, x]));
  const paired_n = count(cascade, (x) => x.terminal && baselineById.get(x.id)?.terminal && baselineById.get(x.id).cluster === x.cluster);
  const share = 337 / 514, volume = 10_000;
  const cost = (list) => {
    if (!list.length || list.some((x) => !x.terminal || !Number.isFinite(x.usd))) return null;
    const silence = list.filter((x) => x.stratum === 'silence'), action = list.filter((x) => x.stratum !== 'silence');
    if (!silence.length || !action.length) return null;
    return volume * (share * mean(silence.map((x) => x.usd)) + (1 - share) * mean(action.map((x) => x.usd)));
  };
  const paired = paired_n === baseline.length && paired_n === cascade.length;
  const a = paired ? cost(baseline) : null, b = paired ? cost(cascade) : null;
  return { assumed_requests_per_month: volume, historical_silence: 337, historical_total: 514,
    paired_n,
    baseline_usd_month: a, cascade_usd_month: b, saving_usd_month: a != null && b != null ? a - b : null };
}

export async function collectW2b(directory = HERE) {
  const stages = [], pairs = [], arms = {}, allCells = [], files = new Set(), rankings = [];
  let neutral, first_index_pair;
  for (const [track, names, build, historicalCells, assessPilot] of [
    ['text', TEXT_STAGES, buildTextStage, recordedTextCells, assessTextPilot],
    ['code', CODE_STAGES, buildCodeStage, recordedCodePilotCells, assessCodePilot],
  ]) {
    const tracks = [];
    const journalStem = 'raw-w2b-' + track;
    const retiredNames = Object.entries(RECORDED_JOURNALS).filter(([journal, entry]) =>
      journal.startsWith(journalStem + '-') && !names.includes(entry.stage) && existsSync(join(directory, journal)))
      .map(([, entry]) => entry.stage);
    for (const name of [...names, ...retiredNames]) {
      const journal = journalStem + '-' + name + '.jsonl';
      const path = join(directory, journal), exists = existsSync(path);
      files.add(journal);
      const rows = createJournal(path).readAll();
      const identity = RECORDED_JOURNALS[journal];
      const retired = retiredNames.includes(name);
      const recorded = matchesManifest(rows[0], identity);
      if (retired && !recorded) throw new Error(journal + ': manifest/protocol mismatch');
      const pilot = name.startsWith('pilot');
      const base = retired ? planW2b({ wave: identity.wave, stage: name, journalStem, cells: historicalCells(name) })
        : await runW2b(build(name), { mode: 'plan' });
      if (recorded && fingerprint(base.cells) !== identity.cells_sha256) throw new Error(journal + ': recorded plan cells mismatch');
      const plan = recorded ? { ...base, protocol_sha256: identity.protocol_sha256, manifest_sha256: identity.manifest_sha256 } : base;
      const state = exists ? validate(rows, plan) : readExecution([]);
      const cells = projectW2bCells(plan.cells, rows, state);
      allCells.push(...cells);
      const stats = ledger(cells);
      const status = !exists ? 'UNRUN' : rows.at(-1)?.event === 'stopped' ? 'STOP'
        : cells.every((c) => c.terminal) ? 'COMPLETE' : 'PARTIAL';
      const metrics = exists && pilot ? assessPilot(rows, name) : null;
      let budget = null;
      if (cells[0].job.memory_input_limit != null) {
        const job = cells[0].job;
        const metered = cells.flatMap((c) => c.attempts.filter((a) => Number.isSafeInteger(a.usage?.prompt_tokens))
          .map((a) => ({ cell_id: c.job.cell_id, attempt_id: a.id, estimated: c.job.planning_prompt_tokens,
            actual: a.usage.prompt_tokens, delta: a.usage.prompt_tokens - c.job.planning_prompt_tokens })));
        budget = { limit: job.memory_input_limit, local_target: job.memory_estimator_target_tokens,
          headroom: job.memory_estimator_headroom_tokens, max_planned_estimate: Math.max(...cells.map((c) => c.job.planning_prompt_tokens)),
          calibration: job.memory_headroom_calibration ?? null, metered };
      }
      stages.push({ id: track + '/' + name, status, journal: plan.journal,
        recorded_epoch: recorded ? RECORDED_TREE : 'current', role: retired ? 'retired_control' : recorded ? 'retained_experiment' : 'current',
        link: exists ? relative(dirname(REPORT), path).split(sep).join('/') : null,
        pilot, pilot_metrics: metrics ? { ...metrics, passed: recorded ? metrics.evidence_passed : metrics.passed,
          eligible_for_current_protocol: !recorded && metrics.passed } : null, budget,
        planning_usd: plan.planning_usd, manifest_sha256: plan.manifest_sha256, protocol_sha256: plan.protocol_sha256, ...stats });
      if (!pilot && !retired) tracks.push(...workflows(name, cells));
    }
    const byArm = groups(tracks, (x) => x.stage + '/' + x.arm);
    for (const [key, xs] of byArm) arms[key] = armMetrics(xs);
    if (track === 'code') {
      const text = byArm.get('index/text-index')[0];
      const image = byArm.get('index/image-index').find((x) => x.id === text.id);
      const wire = (x) => !x.measured ? 'UNRUN' : x.legs.some((c) => c.attempts.some((a) => a.unsupported)) ? 'UNSUPPORTED'
        : x.first.end?.exact_itt && x.first.end.assistant_replayable && x.final.end?.ok && x.final.end?.schema_valid ? 'CONFIRMED'
        : x.terminal || x.legs.some((c) => c.stopReasons.length) ? 'FAILED' : 'PARTIAL';
      first_index_pair = { pair_id: text.id, text: wire(text), image: wire(image) };
    }
    // * Ranking requires identical planned pair IDs, complete ITT and fully priced workflows.
    const priced = [...byArm].filter(([, xs]) => !['no-context', 'no_context'].includes(xs[0].arm)
      && xs.every((x) => x.terminal && x.usd != null));
    for (const group of groups(priced, ([, xs]) => xs[0].stage + '/' + xs.map((x) => x.id).sort().join('|')).values()) {
      if (group.length < 2) continue;
      const order = (sortBy, cost = false) => group.map(([key]) => key).filter((key) => !cost || arms[key].solved)
        .sort((a, b) => sortBy(arms[a], arms[b]) || a.localeCompare(b, 'en'));
      rankings.push({ stage: group[0][1][0].stage, n: group[0][1].length, exact: order((a, b) => b.exact_itt - a.exact_itt),
        api_usd_per_solved: order((a, b) => a.api_usd_per_solved - b.api_usd_per_solved, true),
        usd_per_solved: order((a, b) => a.usd_per_solved - b.usd_per_solved, true) });
    }
    pairs.push(...comparisons(byArm, track === 'text'));
    if (track === 'text') neutral = projection(byArm);
  }
  for (const name of readdirSync(directory)) {
    if (/^raw-w2b-.*\.jsonl$/u.test(name) && !files.has(name)) throw new Error('Unregistered W2B journal: ' + name);
  }
  for (const [key, a] of Object.entries(arms)) {
    if (!a.patch || ['stage-a/text-full', 'stage-a/text-ci-fail-only', 'stage-a/text-no-archive'].includes(key)) continue;
    const controls = pairs.filter((p) => p.candidate === key && p.threshold === -.05);
    a.patch.ni_both_controls = controls.some((p) => p.ni === 'BELOW_MARGIN') ? 'BELOW_MARGIN'
      : controls.length === 2 && controls.every((p) => p.ni === 'PAIRWISE_NI') ? 'BOTH_NI' : 'INCONCLUSIVE';
  }
  const active = stages.filter((s) => s.role !== 'retired_control');
  const experiments = active.filter((s) => !s.pilot);
  const active_plan = { experiment_calls: sum(experiments.map((s) => s.planned)), conditional_calls: sum(experiments.map((s) => s.conditional)),
    cells_with_pilots: sum(active.map((s) => s.planned)), planning_experiment_usd: sum(experiments.map((s) => s.planning_usd)) };
  return { verdict: 'INCONCLUSIVE', cpu_usd_per_hour: CPU_USD_PER_HOUR, stages, active_plan, total: ledger(allCells), arms, pairs, rankings, neutral, first_index_pair };
}

const fmt = (x, digits = 4) => Number.isFinite(x) ? String(+x.toFixed(digits)) : '—';
const show = (m, digits = 4) => m?.n ? fmt(m.sum, digits) + ' (' + m.n + '/' + m.total + ')' : '—';
const avg = (m) => m?.n ? fmt(m.sum / m.n) + ' (n=' + m.n + ')' : '—';
const freq = (x) => Object.entries(x).map(([k, n]) => k + ' ×' + n).join(', ') || '—';
const riskText = (r) => r.events + '/' + r.n + (r.zero_upper95 == null ? '' : ' (U95 ' + fmt(r.zero_upper95) + ', k=' + r.clusters + ')');
function table(title, columns, rows) {
  if (!rows.length) return [];
  const line = (values) => '| ' + values.map((x) => String(x ?? '—').replaceAll('|', '\\|').replace(/[\r\n]+/gu, ' ')).join(' | ') + ' |';
  return ['', '### ' + title, '', line(columns), line(columns.map(() => '---')), ...rows.map(line)];
}

export function renderW2b(data) {
  const { total, stages, neutral } = data;
  const measured = Object.entries(data.arms).filter(([, a]) => a.itt_n);
  const results = stages.filter((s) => s.link);
  const pairs = data.pairs.filter((p) => data.arms[p.candidate].itt_n || data.arms[p.control].itt_n);
  const nolima = data.arms['nolima/full'].answers, aggregate = data.arms['aggregate/full'].answers;
  const roles = { current: 'текущая', retained_experiment: 'измерение v1 в основном анализе', retired_control: 'архивный контроль v1' };
  const lines = [OPEN, '## Цикл v5+ — волна V5-W2B', '',
    'Число исследовательских вызовов по действующему плану — ' + data.active_plan.experiment_calls + ', из них условных — ' + data.active_plan.conditional_calls +
      '. Вместе с действующими пилотами и резервными перепроверками — ' + data.active_plan.cells_with_pilots + '.',
    'Эпоха архивных данных v1 — дерево `' + RECORDED_TREE + '`. Расход всей волны включает архивные попытки.',
    '', results.length ? 'Журналы найдены для ' + results.length + ' стадий из ' + stages.length + '.'
      : 'Журналы W2B отсутствуют. Попыток и измеренных исходов нет. Вердикт **INCONCLUSIVE**.',
    ...table('Покрытие', ['Стадия', 'Статус', 'Роль', 'План (условных)', 'Попытано ячеек', 'Физические / повторы',
      'Результат / пропуск / abandon / открыто', 'Без попытки', 'План API, USD'], stages.map((s) => [
      s.link ? '[' + s.id + '](' + s.link + ')' : s.id, s.status, roles[s.role], s.planned + ' (' + s.conditional + ')', s.attempted,
      s.physical + ' / ' + s.retries, [s.completed, s.skipped, s.abandoned, s.open].join(' / '), s.no_attempt, fmt(s.planning_usd, 6)])),
    ...table('Расход и сбои по физическим попыткам', ['Стадия', 'API наблюд. USD', 'API оценка USD', 'Резерв USD',
      'Биллинг неизвестен / не закрыто', 'Явно бесплатно / not_sent', 'CPU USD', 'CPU / расчёт / подготовка, мс',
      'HTTP', 'Сбой транспорта / формата / tool', 'Явно unsupported', 'STOP'], [...results, { ...total, id: 'Вся волна' }].map((s) => [s.id, show(s.observed_usd, 8), show(s.estimated_usd, 8),
      show(s.held_usd, 8), s.unknown + ' / ' + s.unresolved, s.explicitly_unbilled + ' / ' + s.not_sent, show(s.cpu_estimated_usd, 8),
      [s.cpu_ms, s.cpu_billable_ms, s.preprocess_wall_ms].map((m) => show(m, 1)).join(' / '), freq(s.http_status),
      [s.transport_failed_attempts, s.parser_failed_cells, s.failed_tool_turns].join(' / '), s.unsupported_receipts, freq(s.stop_reasons)])),
    ...table('Пилоты кэша', ['Стадия', 'Вердикт своей эпохи', 'Допуск сейчас', 'Физика кэша', 'Точные ответы / план', 'Вызовы', 'Warm / probe / cache', 'Δ prompt'], results.filter((s) => s.pilot)
      .map(({ id, pilot_metrics: p }) => [id, p.passed ? 'PASS' : 'не пройден', p.eligible_for_current_protocol ? 'да' : 'нет',
        p.physics_passed ? 'PASS' : 'не пройдена', p.exact_count + '/2', p.calls,
        [p.warm_tokens, p.probe_tokens, p.cached_tokens].map((v) => fmt(v)).join(' / '), fmt(p.prompt_token_delta)])),
    ...table('Бюджет памяти', ['Стадия', 'Оценка до отправки, макс. / цель', 'Локальный запас', 'Лимит провайдера',
      'Измерено, макс. / n', 'Δ провайдер − оценка, мин. … макс.', 'Верно / результатов'], stages.filter((s) => s.budget)
      .map(({ id, budget: b, completed, exact_itt_count }) => [id, b.max_planned_estimate + ' / ' + b.local_target, b.headroom, b.limit,
        (b.metered.length ? Math.max(...b.metered.map((r) => r.actual)) : '—') + ' / ' + b.metered.length,
        b.metered.length ? Math.min(...b.metered.map((r) => r.delta)) + ' … ' + Math.max(...b.metered.map((r) => r.delta)) : '—',
        exact_itt_count + ' / ' + completed])),
    '', 'Для memory-v2 и reasoning-v2 запас основан на ячейке `' + MEMORY_CALIBRATION.cell_id + '` из `' + MEMORY_CALIBRATION.journal
      + '`. Локальная оценка ' + MEMORY_CALIBRATION.local_tokens + ', измерение провайдера ' + MEMORY_CALIBRATION.metered_tokens
      + '. Дополнительный резерв ' + MEMORY_CALIBRATION.residual_buffer_tokens + ' токенов принят как допущение. Парные оценки v2 используют только ячейки v2.',
    '', 'В JSON `completion_tokens` суммирует исходные счётчики провайдеров. У Direct Google это токены ответа, у OpenRouter они уже включают reasoning. Для сравнений `billable_output_tokens` включает reasoning на обоих маршрутах.',
    ...table('Исходы и экономика сценариев', ['Стадия/плечо', 'Верно / ITT / план', 'USD/solved API / с CPU',
      'Prompt / оплачиваемый выход / из него reasoning', 'Wall p95 мс (n)', 'API p95 мс (n)'], measured.map(([k, a]) => [k,
        [a.solved, a.itt_n, a.planned].join(' / '), [a.api_usd_per_solved, a.usd_per_solved].map((v) => fmt(v, 7)).join(' / '),
        ['prompt_tokens', 'billable_output_tokens', 'reasoning_tokens'].map((t) => show(a.ledger.usage[t])).join(' / '),
        fmt(a.wall_ms.p95, 1) + ' (' + a.wall_ms.n + ')', fmt(a.ledger.api_ms.p95, 1) + ' (' + a.ledger.api_ms.n + ')'])),
    ...table('Патчи, свидетельства и контроль без архива', ['Плечо', 'patch_pass / ITT', 'Верное свидетельство',
      'Воздержание', 'Отклонено проверкой выражения', 'Состояния', 'NI против обоих контролей'], measured.filter(([, a]) => a.patch).map(([k, a]) =>
      [k, a.patch.passed + '/' + a.itt_n, a.patch.evidence_correct, a.patch.abstained, a.patch.rejected_by_worker, freq(a.patch.states), a.patch.ni_both_controls])),
    ...table('Первое чтение архива', ['Плечо', 'Маршрут', 'Запрошено', 'Страниц', 'IMAGE/страницу (n попыток)',
      'Средний digest, o200k'], measured.filter(([, a]) => a.oracle).map(([k, { oracle: o }]) =>
      [k, freq(o.routes), freq(o.resolutions), show(o.pages_requested), fmt(o.image_tokens_per_page) + ' (' + o.metered_n + ')', avg(o.digest_o200k)])),
    ...table('Вызовы по указателю', ['Плечо', 'Валидные lookup / ITT', 'Ответ пропущен', 'Инструменты'],
      measured.filter(([, a]) => a.lookup).map(([k, a]) => [k, a.lookup.valid + '/' + a.itt_n, a.lookup.cancelled, freq(a.lookup.calls)])),
    ...table('Ответимость и цитирование', ['Плечо', 'Верно на ответимых / отсутствующих', 'Ложный отказ / n',
      'Конфабуляция / n', 'Без оценки', 'Верно COUNT / SUM', 'CER (n)'], measured.filter(([, a]) => a.answers && !a.blind_control)
      .map(([k, { answers: a, quote }]) => [k, a.present_exact + '/' + a.present_n + ' · ' + a.absent_exact + '/' + a.absent_n, riskText(a.false_refusals), riskText(a.confabulations),
        a.unknown, quote ? quote.count_correct + ' / ' + quote.sum_correct : '—', quote ? fmt(quote.cer) + ' (' + quote.n + ')' : '—'])),
    ...table('Контроль без источника', ['Плечо', 'Полное воздержание / оценено', 'Конфабуляция / оценено',
      'Случайные попадания / оценено на ответимых с источником', 'ITT на ответимых с источником', 'Без оценки'],
      measured.filter(([, a]) => a.blind_control).map(([k, { blind_control: b, answers }]) => [k,
        b.correct_abstentions + '/' + b.assessed, riskText(answers.confabulations),
        b.prior_hits + '/' + b.prior_graded, b.prior_itt, answers.unknown])),
    ...table('Память и поиск', ['Плечо', 'Макс. metered prompt / n / сверх 8k', 'Recall по корпусам (n)',
      'Выдуманных полей / ложных отказов / оценённых ответов'], measured.filter(([, a]) => a.text_errors).map(([k, a]) =>
      [k, a.budget_8k ? [fmt(a.budget_8k.max), a.budget_8k.metered.n, a.budget_8k.over].join(' / ') : '—',
        Object.entries(a.recall ?? {}).map(([s, m]) => s + ' ' + avg(m)).join(', ') || '—',
        [a.text_errors.fabricated_fields, a.text_errors.false_refusal_fields, a.text_errors.graded].join(' / ')])),
    ...table('Сопоставленные сценарии', ['Кандидат', 'Контроль', 'Пары / план', 'Кластеры ++ / +− / −+ / −−',
      'Δ и нижняя 95%', 'Порог / вывод', 'McNemar p / BH q', 'Bootstrap Δ exact 95%', 'Экономия USD/solved (95%)',
      'Средняя Δ reasoning / оплачиваемый выход / wall мс'], pairs.map((p) => [p.candidate, p.control, p.measured_pairs + '/' + p.planned_pairs,
        p.both_gain_loss_neither.join('/'), [p.bounds?.difference, p.bounds?.lower_onesided_95].map((v) => fmt(v)).join(' / '),
        fmt(p.threshold) + ' / ' + p.ni, fmt(p.p, 6) + ' / ' + fmt(p.q_bh, 6), p.cluster_exact_delta
          ? [p.cluster_exact_delta.ci95_low, p.cluster_exact_delta.ci95_high].map((v) => fmt(v)).join(' … ') : '—',
        fmt(p.saving) + ' (' + [p.saving_ci?.lower95, p.saving_ci?.upper95].map((v) => fmt(v)).join(' … ') + ') ' + p.saving_verdict,
        [p.reasoning_delta, p.completion_delta, p.wall_delta_ms].map(avg).join(' / ')])),
    ...table('Ранги на одинаковом наборе задач', ['Стадия (n)', 'По exact ITT', 'По API USD/solved', 'По API + CPU USD/solved'],
      data.rankings.map((r) => [r.stage + ' (' + r.n + ')', ...[r.exact, r.api_usd_per_solved, r.usd_per_solved]
        .map((order) => order.map((k) => k.split('/')[1]).join(', '))])),
    ...table('Длина ответа при строгой схеме', ['Плечо', 'Валидная схема / пары', 'Среднее байт UTF-8', 'Оплачиваемые выходные токены / попытку, среднее'],
      pairs.filter((p) => p.short_schema && p.measured_pairs).flatMap((p) => Object.entries(p.short_schema)
        .map(([side, m]) => [p[side], m.valid_schema + '/' + m.n, avg(m.answer_bytes), avg(m.output_tokens)]))),
    ...table('Смена ранжирования поиска', ['Кандидат', 'Контроль', 'Другой порядок или состав / пары'],
      pairs.filter((p) => p.retrieval_rankings?.n).map((p) => [p.candidate, p.control, p.retrieval_rankings.changed + '/' + p.retrieval_rankings.n])),
    '', '### Нейтральный роутер и границы вывода', '',
    'Нейтральный false_silence среди валидных решений gate на запросах действия — ' +
      (data.arms['router/cascade'].itt_n ? riskText(data.arms['router/cascade'].neutral_false_silence) : 'нет измерений') + '.',
    'Сценарная проекция на ' + neutral.assumed_requests_per_month.toLocaleString('ru-RU') +
      ' нейтральных запросов в месяц использует веса W0.4 (337/514 silence, 177/514 action) и затраты API + CPU по стратам. ' +
      'Базовый / каскад / экономия в USD за месяц — ' + [neutral.baseline_usd_month, neutral.cascade_usd_month, neutral.saving_usd_month]
        .map((v) => fmt(v, 3)).join(' / ') + ' (закрытых пар ' + neutral.paired_n + '). Область оценки — синтетические нейтральные запросы.',
    '', 'В ITT входят начатые сценарии, включая сбои, отменённый lookup и непригодный digest. Незавершённый сценарий учтён как нерешённый на дату журнала. Условный пропуск полного роутера оценивается по решению gate. Расход каждого звена и каждого повтора учитывается один раз. CPU подготовки оценён по $' +
      CPU_USD_PER_HOUR + '/ч. Счётчики токенов и времени показывают число известных наблюдений. Удержания и незакрытые попытки исключают итоговую цену сценария.',
    '', 'Сначала измеряется Stage A. Direct medium и OpenRouter flex low сравнивают целые маршруты. Среднее IMAGE на страницу использует квитанции с измеренными токенами и известным числом страниц. Для CSV/XLSX/TXT/HTML проверяется file в chat/completions. В v4 W2.4 использовался input_file в Responses. Поддержку конкретного MIME подтверждает его журнал.',
    'Первая парная проверка lookup → ответ (' + data.first_index_pair.pair_id + ') — текст ' + data.first_index_pair.text + ', растр ' + data.first_index_pair.image + '.',
    '', 'В NoLiMa и агрегатах без источника полное воздержание корректно. Содержательный ответ, включая частично заполненный агрегат, учитывается как конфабуляция. Для этих контролей воздержание и случайное совпадение с эталоном дают нулевой вклад в exact_ITT. Случайные попадания показаны отдельно среди задач с известным ответом в исходном документе. Контрольные плечи исключены из сравнений NI и экономических рейтингов.',
    '', 'В полных регистрах агрегатов число ответимых задач — ' + aggregate.planned_source_present + ', неответимых — ' +
      aggregate.planned_source_absent + '. Для отсутствующих фактов внутри этих регистров данных нет. В отдельной проверке NoLiMa с полным текстом запланировано ответимых задач — ' +
      nolima.planned_source_present + ', неответимых — ' + nolima.planned_source_absent + '.',
    '', 'Парные границы Newcombe–Wilson и точный McNemar используют независимые кластеры. Внутри кластера успех требует решения всех пар. BH учитывает запланированное семейство стадии. Bootstrap среднего разрыва использует 4096 повторов и seed 522. NI относится только к указанной паре на полном наборе. Для патчей нужны оба контроля Stage A.',
    '', 'Для порогов экономии 30% / 35% используется кластерный интервал отношения USD/solved. Пропуски цен или неопределённый знаменатель при ресемплировании оставляют вывод INCONCLUSIVE. Wall p95 описывает время харнеса, API p95 — физические попытки с квитанцией. Для решения по задержке требуются не менее 100 чередующихся тёплых наблюдений и streaming TTFT. Итог для внедрения — **INCONCLUSIVE**.',
    '', 'Команда node eval/cyrillic-gemini4/v5/w2b-report.mjs --check сверяет блок с журналами. Параметр --json выводит агрегаты.', CLOSE];
  return lines.join('\n');
}

function syncBlock(block, write) {
  const bytes = readFileSync(REPORT), original = bytes.toString('utf8');
  if (!Buffer.from(original).equals(bytes)) throw new Error('Root report must be UTF-8');
  const newline = original.includes('\r\n') ? '\r\n' : '\n';
  const replacement = block.replaceAll('\n', newline);
  const positions = (marker) => [...original.matchAll(new RegExp('^' + marker + '(?=\\r?$)', 'gm'))].map((m) => m.index);
  const [opens, closes] = [positions(OPEN), positions(CLOSE)];
  let next;
  if (!original.includes(OPEN) && !original.includes(CLOSE)) {
    const anchors = positions('<!-- /V5-W2A-RESULTS -->');
    const section = anchors.length === 1 && /^## /gm.exec(original.slice(anchors[0]));
    if (!section) throw new Error('Missing unique W2A insertion anchor');
    const at = anchors[0] + section.index;
    next = original.slice(0, at) + replacement + newline + newline + original.slice(at);
  } else {
    if (opens.length !== 1 || closes.length !== 1 || closes[0] < opens[0] ||
      original.split(OPEN).length !== 2 || original.split(CLOSE).length !== 2) throw new Error('Invalid W2B block markers');
    next = original.slice(0, opens[0]) + replacement + original.slice(closes[0] + CLOSE.length);
  }
  if (original === next) return;
  if (!write) throw new Error('Generated V5-W2B block is stale');
  const temp = join(dirname(REPORT), '.w2b-report-' + randomUUID() + '.tmp');
  const fd = openSync(temp, 'wx', statSync(REPORT).mode & 0o777);
  let published = false;
  try {
    try {
      writeFileSync(fd, next);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (!readFileSync(REPORT).equals(bytes)) throw new Error('Report changed during generation');
    renameSync(temp, REPORT);
    published = true;
  } finally {
    if (!published) unlinkSync(temp);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const { values } = parseArgs({ options: { json: { type: 'boolean' }, check: { type: 'boolean' }, write: { type: 'boolean' },
      help: { type: 'boolean' }, 'journal-dir': { type: 'string' } } });
    if (values.help) console.log('node w2b-report.mjs [--journal-dir DIR] [--json | --check | --write]\nDefault: print the complete generated Markdown block.');
    else {
      if ([values.json, values.check, values.write].filter(Boolean).length > 1) throw new Error('Select one output mode');
      const data = await collectW2b(values['journal-dir']);
      if (values.json) console.log(JSON.stringify(data));
      else if (values.check || values.write) syncBlock(renderW2b(data), values.write);
      else console.log(renderW2b(data));
    }
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
