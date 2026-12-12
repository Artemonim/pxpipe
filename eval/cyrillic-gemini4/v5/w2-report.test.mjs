import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildProgram } from './w2a-direct.mjs';
import { buildCacheJobs } from './w2a-cache.mjs';
import { mediumCases, pageCount } from './w2a-direct-fixtures.mjs';
import {
  cell as projectCell,
  collectW2,
  gateA,
  gateB,
  metrics as measureCells,
  paired as compareCells,
  renderW2Report,
} from './w2-report.mjs';

const DIRECT = 'direct_medium_pure';
const DIRECT_FS = 'direct_medium_fs';
const BM25 = 'text_bm25_top3';
const TEXT_COLD = 'text_cold';
const GATE_ARMS = [DIRECT, DIRECT_FS];
const FIXED_AT = Date.parse('2033-05-06T12:00:00.000Z');
const Z_ONE_SIDED_95 = 1.6448536269514722;
const temporaryDirectories = new Set();
let canonicalProgram;
const canonicalPages = new Map();

function scratchDirectory() {
  const configuredRelay = process.env.AGENTRELAY_TEMP;
  const relayRoot = typeof configuredRelay === 'string' && configuredRelay.trim() ? configuredRelay : null;
  const directory = mkdtempSync(join(relayRoot ?? tmpdir(), 'pxpipe-w2-gate-a-test-'));
  if (!relayRoot) temporaryDirectories.add(directory);
  return directory;
}

beforeAll(async () => {
  canonicalProgram = await buildProgram();
  expect([...canonicalProgram.medium, ...canonicalProgram.no_context]).toHaveLength(148);
  for (const source of mediumCases()) canonicalPages.set(source.fixture_id, await pageCount(source.source, source.geometry));
  expect(new Set(canonicalProgram.medium.filter((job) => job.arm === DIRECT).map((job) => job.cluster)).size).toBe(16);
}, 120_000);

afterEach(() => {
  for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true });
  temporaryDirectories.clear();
});

function independentNewcombeWilson(both, gained, lost, neither) {
  // * Independent calculation from Newcombe method 10 with Wilson score marginals and the given one-sided z.
  const n = both + gained + lost + neither;
  const z2 = Z_ONE_SIDED_95 ** 2;
  const wilson = (successes) => {
    const p = successes / n;
    const denominator = 1 + z2 / n;
    const centre = (p + z2 / (2 * n)) / denominator;
    const halfWidth = Z_ONE_SIDED_95 * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n) / denominator;
    return [Math.max(0, centre - halfWidth), Math.min(1, centre + halfWidth)];
  };
  const candidateRate = (both + gained) / n;
  const baselineRate = (both + lost) / n;
  const [candidateLow, candidateHigh] = wilson(both + gained);
  const [baselineLow, baselineHigh] = wilson(both + lost);
  const scale = Math.sqrt((both + gained) * (lost + neither) * (both + lost) * (gained + neither));
  const cross = both * neither - gained * lost;
  const association = scale === 0 ? 0 : (cross > 0 ? Math.max(0, cross - n / 2) : cross) / scale;
  const distance = (x, y) => Math.sqrt(Math.max(0, x * x + y * y - 2 * association * x * y));
  return {
    difference: candidateRate - baselineRate,
    lower: Math.max(-1, candidateRate - baselineRate - distance(candidateRate - candidateLow, baselineHigh - baselineRate)),
    upper: Math.min(1, candidateRate - baselineRate + distance(candidateHigh - candidateRate, baselineRate - baselineLow)),
  };
}

function clusterSelection(selection) {
  if (selection instanceof Set) return selection;
  const count = typeof selection === 'object' ? selection.count : selection;
  const relationFirst = typeof selection === 'object' && selection.relationFirst === true;
  const directJobs = canonicalProgram.medium.filter((job) => job.arm === DIRECT);
  const prose = [...new Set(directJobs.filter((job) => job.family === 'prose').map((job) => job.cluster))];
  const relation = [...new Set(directJobs.filter((job) => job.family === 'relation').map((job) => job.cluster))];
  expect(prose).toHaveLength(12);
  expect(relation).toHaveLength(4);
  const ordered = relationFirst ? [...relation, ...prose] : [...prose, ...relation];
  return new Set(ordered.slice(0, count ?? 16));
}

function gateRows(scenario = {}) {
  return [...canonicalProgram.medium, ...canonicalProgram.no_context].flatMap((job, index) => {
    if (scenario.omit?.has(job.cell_id)) return [];
    if (scenario.unsupported?.has(job.cell_id)) {
      return [{
        event: 'unsupported', cell_id: job.cell_id, logical_id: job.cell_id, arm: job.arm,
        reason: 'bm25_no_positive_score', at: FIXED_AT + index,
      }];
    }
    const selected = clusterSelection(scenario.solved?.[job.arm] ?? 16);
    const exact = job.arm === 'no_context' ? scenario.noContextSolved ?? true : selected.has(job.cluster);
    const answer = exact ? job.expected_answer ?? '' : 'synthetic-wrong-answer';
    const n = job.carrier === 'vp8l' ? canonicalPages.get(job.group_id) : null;
    const imageTokens = job.resolution === 'MEDIA_RESOLUTION_MEDIUM' ? 528 * n
      : job.resolution === 'MEDIA_RESOLUTION_LOW' ? 266 * n
        : job.resolution === 'MEDIA_RESOLUTION_HIGH' ? 1_081 * n : null;
    return [{
      event: 'result',
      cell_id: job.cell_id,
      logical_id: job.cell_id,
      arm: job.arm,
      route: 'direct-google',
      ok: true,
      http_status: 200,
      invalid_format: false,
      scored: true,
      exact,
      raw_answer: JSON.stringify({ answer }),
      observed_usd: null,
      estimated_usd: scenario.costs?.[job.arm] ?? 0.001,
      billing_unknown: false,
      attempts: 1,
      api_ms: 100,
      usage: { prompt_tokens: 1_000 + (imageTokens ?? 0), completion_tokens: 8, text_tokens: 1_000, image_tokens: imageTokens },
      image_tokens: imageTokens,
      page_count: n,
      at: FIXED_AT + index,
    }];
  });
}

function passRows() {
  return gateRows({
    solved: {
      [DIRECT]: 16,
      [DIRECT_FS]: 16,
      [TEXT_COLD]: { count: 12, relationFirst: true },
      [BM25]: 16,
    },
    costs: { [DIRECT]: 0.002, [DIRECT_FS]: 0.0007, [BM25]: 0.001 },
  });
}

function projectRows(rows) {
  const byId = new Map();
  for (const row of rows) {
    const id = row.logical_id ?? row.cell_id;
    if (!byId.has(id)) byId.set(id, []);
    byId.get(id).push(row);
  }
  return [...canonicalProgram.medium, ...canonicalProgram.no_context]
    .map((job) => projectCell(job, byId.get(job.cell_id) ?? []));
}

function writeRows(directory, rows) {
  const path = join(directory, 'raw-w2a-direct-medium.jsonl');
  writeFileSync(path, rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : ''), 'utf8');
  return path;
}

async function collectGate(rows, { markdown = true } = {}) {
  const directory = scratchDirectory();
  if (rows) writeRows(directory, rows);
  const collected = await collectW2(directory, 'medium');
  const rendered = markdown ? await renderW2Report(directory, 'medium') : null;
  if (rendered) {
    expect(rendered).toContain(`Gate A: ${collected.gate_a.status};`);
    expect(rendered).toContain(`VP8L_SURVIVES=${collected.gate_a.VP8L_SURVIVES}`);
    expect(rendered).toContain(`Stage D=${collected.gate_a.stage_d_allowed}`);
    expect(rendered).toContain(`W4 raster=${collected.gate_a.w4_raster_allowed}`);
    expect(rendered).toContain(DIRECT);
    expect(rendered).toContain(DIRECT_FS);
  }
  return { directory, collected, gate: collected.gate_a, markdown: rendered };
}

function candidate(gate, arm) {
  return gate.candidates.find((item) => item.arm === arm);
}

function expectClosedFlags(gate) {
  expect(gate).toMatchObject({ VP8L_SURVIVES: false, stage_d_allowed: false, w4_raster_allowed: false, selected_arm: null });
}

function focusedPairs(lower, upper, saving) {
  return GATE_ARMS.flatMap((arm) => [
    {
      stage: 'medium', arm, baseline: TEXT_COLD, planned_clusters: 16, complete: 16,
      bounds: { difference: 0, lower_onesided_95: lower, upper_onesided_95: upper },
    },
    {
      stage: 'medium', arm, baseline: BM25, planned_clusters: 16, complete: 16,
      cost_per_solved_fixture: 0.0007, baseline_cost_per_solved_fixture: 0.001, saving,
    },
  ]);
}

function mediumJob(id, arm, supported = true) {
  return {
    cell_id: `w2a.medium.${arm}.${id}`,
    group_id: id,
    cluster: id,
    suite: 'medium',
    family: 'prose',
    arm,
    fixture: { variant: 'prose' },
    questions: [{}],
    expected_answer: '1870',
    support: supported ? 'supported' : 'unsupported',
    dispatch: supported,
    phase: 'single',
    carrier: arm === DIRECT ? 'vp8l' : 'text',
  };
}

function successfulResult(job, estimatedCost) {
  return {
    event: 'result',
    cell_id: job.cell_id,
    logical_id: job.cell_id,
    ok: true,
    http_status: 200,
    scored: true,
    exact: true,
    invalid_format: false,
    raw_answer: '{"answer":"1870"}',
    fields: [{ field: 'answer', exact: true, present: true, blank: false }],
    observed_usd: null,
    estimated_usd: estimatedCost,
    attempts: 1,
    usage: { prompt_tokens: 5000, completion_tokens: 8 },
  };
}

function unsupportedResult(job) {
  return {
    event: 'unsupported',
    cell_id: job.cell_id,
    logical_id: job.cell_id,
    reason: 'bm25_no_positive_score',
  };
}

describe('V5-W2A report intent-to-treat boundaries', () => {
  // * Defect: an unsupported BM25 arm is a planned terminal failure, not a smaller denominator or a deleted pair.
  it('keeps two unsupported BM25 cells in all 24 ITT pairs and records Direct gains without invented provider cost', () => {
    const unsupportedIds = new Set(['p2', 'r1.2']);
    const directCells = [];
    const bm25Cells = [];
    for (const id of [...Array.from({ length: 12 }, (_, i) => `p${i + 1}`),
      ...Array.from({ length: 12 }, (_, i) => `r${Math.floor(i / 3) + 1}.${i % 3 + 1}`)]) {
      const direct = mediumJob(id, DIRECT);
      const bm25 = mediumJob(id, BM25, !unsupportedIds.has(id));
      directCells.push(projectCell(direct, [successfulResult(direct, 0.002)]));
      bm25Cells.push(projectCell(bm25, bm25.dispatch
        ? [successfulResult(bm25, 0.001)]
        : [unsupportedResult(bm25)]));
    }

    const directMetrics = measureCells(directCells);
    const bm25Metrics = measureCells(bm25Cells);
    expect(directMetrics).toMatchObject({ planned: 24, eligible: 24, finished: 24, solved: 24, exact_itt: 1 });
    expect.soft(bm25Metrics).toMatchObject({
      planned: 24,
      eligible: 24,
      unsupported: 2,
      started: 22,
      finished: 24,
      missing: 0,
      incomplete: 0,
      solved: 22,
      exact_itt: 22 / 24,
      planned_exact_lower: 22 / 24,
      physical: 22,
    });
    const terminals = bm25Cells.filter((cell) => cell.unsupported);
    expect(terminals.map((cell) => cell.id)).toEqual([
      'w2a.medium.text_bm25_top3.p2',
      'w2a.medium.text_bm25_top3.r1.2',
    ]);
    expect(terminals.every((cell) => cell.result == null && cell.physical.length === 0)).toBe(true);
    expect(bm25Metrics.observed_usd.n).toBe(0);
    expect(bm25Metrics.estimated_usd).toMatchObject({ n: 22, total: 22 });
    expect(bm25Metrics.estimated_usd.sum).toBeCloseTo(0.022, 12);

    const comparison = compareCells('medium', [...directCells, ...bm25Cells], DIRECT, BM25);
    expect(comparison).toMatchObject({
      planned_clusters: 24,
      complete: 24,
      both_gain_loss_neither: [22, 2, 0, 0],
    });
    expect(comparison.baseline_cost_per_solved_fixture).toBeCloseTo(0.001, 12);
  });

  it('distinguishes a physically screened dense hybrid from unsupported and leaves missing trials unmeasured', () => {
    const text = {
      ...mediumJob('dense-3', 'text'),
      cell_id: 'w2a.optics.dense.dense-3.text',
      suite: 'dense',
      fixture: { pages: ['плотный источник'] },
    };
    const hybrid = {
      ...mediumJob('dense-3', 'hybrid'),
      cell_id: 'w2a.optics.dense.dense-3.hybrid',
      suite: 'dense',
      tail_fill: 0.6,
      screen_reason: 'tail_at_or_above_60_percent',
      control_arm: 'low',
    };
    const cells = [
      projectCell(text, [successfulResult(text, 0.001)]),
      projectCell(hybrid, [{ event: 'ineligible', cell_id: hybrid.cell_id, reason: hybrid.screen_reason }]),
    ];

    expect(measureCells(cells)).toMatchObject({
      planned: 2,
      eligible: 1,
      unsupported: 0,
      ineligible: 1,
      finished: 1,
      exact_itt: 1,
    });
    expect(compareCells('dense', cells, 'hybrid', 'text')).toBeNull();

    const missing = measureCells([text, hybrid].map((job) => projectCell({ ...job, screen_reason: null }, [])));
    expect(missing.started).toBe(0);
    expect(missing.finished).toBe(0);
    expect(missing.exact_itt).toBeNull();
    expect(missing.planned_exact_lower).toBeNull();
  });

  it('reports logical-case p95 as api plus render without pacing queue wait', () => {
    const job = mediumJob('p1', DIRECT);
    const result = {
      ...successfulResult(job, 0.001),
      api_ms: 3000,
      queue_wait_ms: 57_000,
      render_ms: 50,
    };
    const projected = projectCell(job, [result]);
    const measured = measureCells([projected]);

    expect(projected.finished).toBe(true);
    expect(measured).toMatchObject({ latency_n: 1, p95_ms: 3050 });
  });

  it('keeps a planned zero-score BM25 job unrun when its stage has no records', () => {
    const job = mediumJob('p2', BM25, false);
    const projected = projectCell(job, []);
    const measured = measureCells([projected]);

    expect.soft(projected).toMatchObject({
      unsupported: true,
      started: false,
      finished: false,
      exact: false,
      reason: 'missing',
      result: null,
    });
    expect(projected.fields).toEqual([]);
    expect(measured).toMatchObject({
      planned: 1,
      eligible: 1,
      unsupported: 1,
      started: 0,
      finished: 0,
      missing: 1,
      incomplete: 0,
      solved: 0,
      solved_fields: 0,
      exact_itt: null,
      planned_exact_lower: null,
    });
  });
});


describe('V5-W3-Tail Gate A integration matrix', () => {
  // * Defect: an absent or one-cell-short journal must not acquire a measured denominator or unlock Stage D.
  it('keeps UNRUN empty and PARTIAL 147/148 datasets fail closed with the full 148-cell plan', async () => {
    const unrun = await collectGate(null);
    expect(unrun.gate).toMatchObject({
      status: 'UNRUN',
      data_status: 'UNRUN',
      itt: { planned: 148, eligible: 148, finished: 0, missing: 148, incomplete: 0, unknown: 0 },
    });
    expectClosedFlags(unrun.gate);

    const rows = passRows();
    const omitted = rows.findLast((row) => row.arm === 'no_context');
    const partial = await collectGate(rows.filter((row) => row !== omitted));
    expect(partial.gate).toMatchObject({
      status: 'PARTIAL',
      data_status: 'PARTIAL',
      itt: { planned: 148, eligible: 148, finished: 147, missing: 1, incomplete: 0, unknown: 0 },
    });
    expectClosedFlags(partial.gate);
  }, 120_000);

  // * Defect: only the candidate passing both NI and cost may survive; a dearer pure arm must not share FS's PASS.
  it('selects only direct_medium_fs at independently calculated NI and 30% cost boundaries', async () => {
    const { gate, collected, markdown } = await collectGate(passRows());
    expect(gate).toMatchObject({
      status: 'PASS',
      data_status: 'MEASURED',
      VP8L_SURVIVES: true,
      stage_d_allowed: true,
      w4_raster_allowed: true,
      selected_arm: DIRECT_FS,
      candidate_arms: GATE_ARMS,
      itt: { planned: 148, eligible: 148, finished: 148, missing: 0, incomplete: 0, unknown: 0 },
      image_token_guard: { allowed: [528, 544], failures: [] },
    });
    const pure = candidate(gate, DIRECT);
    const fs = candidate(gate, DIRECT_FS);
    expect(pure).toMatchObject({ status: 'FAIL_COST', accuracy: { status: 'PASS' }, cost: { status: 'FAIL', saving: -1 } });
    expect(fs).toMatchObject({
      status: 'PASS',
      accuracy: {
        status: 'PASS', planned_clusters: 16, complete_clusters: 16,
        candidate_exact_itt: 1, baseline_exact_itt: 20 / 24,
      },
      cost: { status: 'PASS', planned_clusters: 16, complete_clusters: 16 },
    });
    expect(fs.cost.candidate_cost_per_solved_fixture).toBeCloseTo(0.0007, 15);
    expect(fs.cost.baseline_cost_per_solved_fixture).toBeCloseTo(0.001, 15);
    expect(fs.cost.saving).toBeCloseTo(0.30, 12);
    const accuracyPair = collected.stages.medium.pairs.find((pair) => pair.arm === DIRECT_FS && pair.baseline === TEXT_COLD);
    expect(accuracyPair).toMatchObject({ planned_clusters: 16, complete: 16, both_gain_loss_neither: [12, 4, 0, 0] });
    const expected = independentNewcombeWilson(12, 4, 0, 0);
    expect(fs.accuracy.delta).toBeCloseTo(expected.difference, 12);
    expect(fs.accuracy.lower_onesided_95).toBeCloseTo(expected.lower, 12);
    expect(fs.accuracy.upper_onesided_95).toBeCloseTo(expected.upper, 12);
    expect(markdown).toContain('Gate A: PASS; VP8L_SURVIVES=true; Stage D=true; W4 raster=true;');
  }, 120_000);

  // * Defect: a 16/16 tie still has a negative one-sided NI bound and cannot be promoted by a large cost saving.
  it('keeps a 16/16 versus 16/16 tie INCONCLUSIVE despite 50% saving', async () => {
    const rows = gateRows({ costs: { [DIRECT]: 0.0005, [DIRECT_FS]: 0.0005, [BM25]: 0.001 } });
    const { gate } = await collectGate(rows);
    const expectedLower = -(Z_ONE_SIDED_95 ** 2) / (16 + Z_ONE_SIDED_95 ** 2);
    expect(gate.status).toBe('INCONCLUSIVE');
    expectClosedFlags(gate);
    for (const arm of GATE_ARMS) {
      const item = candidate(gate, arm);
      expect(item).toMatchObject({ status: 'INCONCLUSIVE', accuracy: { status: 'INCONCLUSIVE' }, cost: { status: 'PASS', saving: 0.5 } });
      expect(item.accuracy.lower_onesided_95).toBeCloseTo(expectedLower, 12);
      expect(item.accuracy.lower_onesided_95).toBeCloseTo(-0.1446, 4);
      expect(item.accuracy.upper_onesided_95).toBeCloseTo(-expectedLower, 12);
    }
  }, 120_000);

  // * Defect: zero or sub-threshold saving is grey evidence, not a PASS and not a negative-cost FAIL.
  it.each([{ candidateCost: 0.001, saving: 0 }, { candidateCost: 0.000701, saving: 0.299 }])(
    'keeps saving=$saving cost and overall INCONCLUSIVE', async ({ candidateCost, saving }) => {
      const rows = gateRows({
        solved: { [TEXT_COLD]: { count: 12, relationFirst: true } },
        costs: { [DIRECT]: candidateCost, [DIRECT_FS]: candidateCost, [BM25]: 0.001 },
      });
      const { gate } = await collectGate(rows);
      expect(gate.status).toBe('INCONCLUSIVE');
      expectClosedFlags(gate);
      for (const arm of GATE_ARMS) {
        const item = candidate(gate, arm);
        expect(item.accuracy.status).toBe('PASS');
        expect(item.cost.status).toBe('INCONCLUSIVE');
        expect(item.cost.saving).toBeCloseTo(saving, 12);
        expect(item.status).toBe('INCONCLUSIVE');
      }
    }, 120_000);

  // * Defect: overall aggregation must not combine pure's passing NI with FS's passing cost to invent a survivor.
  it('keeps pure FAIL_COST and FS FAIL_ACCURACY without cross-arm evidence borrowing', async () => {
    const rows = gateRows({
      solved: {
        [DIRECT]: 16,
        [DIRECT_FS]: 8,
        [TEXT_COLD]: { count: 12, relationFirst: true },
      },
      costs: { [DIRECT]: 0.002, [DIRECT_FS]: 0.0005 * 8 / 24, [BM25]: 0.001 },
    });
    const { gate } = await collectGate(rows);
    const pure = candidate(gate, DIRECT);
    const fs = candidate(gate, DIRECT_FS);
    expect(pure).toMatchObject({ status: 'FAIL_COST', accuracy: { status: 'PASS' }, cost: { status: 'FAIL', saving: -1 } });
    expect(fs).toMatchObject({ status: 'FAIL_ACCURACY', accuracy: { status: 'FAIL' }, cost: { status: 'PASS' } });
    expect(fs.cost.candidate_cost_per_solved_fixture).toBeCloseTo(0.0005, 15);
    expect(fs.cost.saving).toBeCloseTo(0.5, 12);
    const expected = independentNewcombeWilson(8, 0, 4, 4);
    expect(fs.accuracy.upper_onesided_95).toBeCloseTo(expected.upper, 12);
    expect(gate.status).toBe('FAIL_COST');
    expectClosedFlags(gate);
  }, 120_000);

  // * Defect: when both candidates are 8/16 against 16/16, a cost advantage cannot reverse the accuracy kill.
  it('returns FAIL_ACCURACY for both 8/16 candidates versus 16/16 independently of cost', async () => {
    const rows = gateRows({
      solved: { [DIRECT]: 8, [DIRECT_FS]: 8, [TEXT_COLD]: 16 },
      costs: { [DIRECT]: 0.002, [DIRECT_FS]: 0.0005 * 8 / 24, [BM25]: 0.001 },
    });
    const { gate } = await collectGate(rows);
    const expected = independentNewcombeWilson(8, 0, 8, 0);
    for (const arm of GATE_ARMS) {
      const item = candidate(gate, arm);
      expect(item.accuracy.status).toBe('FAIL');
      expect(item.accuracy.upper_onesided_95).toBeCloseTo(expected.upper, 12);
      expect(item.accuracy.upper_onesided_95).toBeCloseTo(-0.261, 3);
    }
    expect(candidate(gate, DIRECT).status).toBe('FAIL_COST');
    expect(candidate(gate, DIRECT_FS).status).toBe('FAIL_ACCURACY');
    expect(gate.status).toBe('FAIL_ACCURACY');
    expectClosedFlags(gate);
  }, 120_000);

  // * Defect: perfect cheap low/high/no-context arms are diagnostics, not unannounced Gate A candidates.
  it('does not admit perfect non-candidates with 90% saving into the candidate list or a PASS', async () => {
    const rows = gateRows({
      solved: { [DIRECT]: 8, [DIRECT_FS]: 8, [TEXT_COLD]: 16 },
      costs: {
        [DIRECT]: 0.0005, [DIRECT_FS]: 0.0005, direct_low_fs: 0.0001,
        direct_high_fs: 0.0001, no_context: 0.0001, [BM25]: 0.001,
      },
    });
    const { gate } = await collectGate(rows);
    expect(gate.candidate_arms).toEqual(GATE_ARMS);
    expect(gate.candidates.map((item) => item.arm)).toEqual(GATE_ARMS);
    expect(gate.candidates.every((item) => item.status !== 'PASS')).toBe(true);
    expect(gate.status).not.toBe('PASS');
    expectClosedFlags(gate);
  }, 120_000);

  // * Defect: exact threshold comparisons must be inclusive at PASS, grey across the NI threshold, and FAIL only above the upper bound.
  it('applies focused gateA exact lower/upper NI and saving boundaries', () => {
    const cells = projectRows(passRows());
    const passing = gateA(cells, focusedPairs(-0.03, 0.03, 0.30));
    expect(passing).toMatchObject({ status: 'PASS', selected_arm: DIRECT, VP8L_SURVIVES: true });
    for (const arm of GATE_ARMS) {
      expect(candidate(passing, arm)).toMatchObject({ status: 'PASS', accuracy: { status: 'PASS' }, cost: { status: 'PASS' } });
    }

    const grey = gateA(cells, focusedPairs(-0.030001, -0.03, 0.30));
    expect(grey.status).toBe('INCONCLUSIVE');
    expectClosedFlags(grey);
    for (const arm of GATE_ARMS) expect(candidate(grey, arm).accuracy.status).toBe('INCONCLUSIVE');

    const failing = gateA(cells, focusedPairs(-0.05, -0.030001, 0.30));
    expect(failing.status).toBe('FAIL_ACCURACY');
    expectClosedFlags(failing);
    for (const arm of GATE_ARMS) expect(candidate(failing, arm).accuracy.status).toBe('FAIL');
  });
});

describe('V5-W3-Tail Gate A fail-closed integrity', () => {
  // * Defect: unknown billing or an interrupted exchange outside the selected arm still contaminates the shared Gate A ledger.
  it.each([
    { kind: 'billing', arm: 'no_context' },
    { kind: 'billing', arm: 'direct_low_fs' },
    { kind: 'exchange', arm: 'no_context' },
    { kind: 'exchange', arm: 'direct_low_fs' },
  ])('blocks PASS for unknown $kind on $arm', async ({ kind, arm }) => {
    const rows = passRows();
    const target = rows.find((row) => row.arm === arm && row.event === 'result');
    if (kind === 'billing') {
      target.observed_usd = null;
      target.estimated_usd = null;
      target.billing_unknown = true;
    } else {
      rows.push({
        event: 'interrupted', cell_id: target.cell_id, logical_id: target.cell_id, arm,
        reason: 'synthetic_unknown_exchange', at: FIXED_AT + 10_000,
      });
    }
    const { gate } = await collectGate(rows);
    expect(gate).toMatchObject({ status: 'INCONCLUSIVE', data_status: 'MEASURED' });
    expect(gate.itt.unknown).toBe(1);
    expectClosedFlags(gate);
  }, 120_000);

  // * Defect: invalid medium telemetry blocks even a non-selected candidate and even when every answer and cost otherwise passes.
  it.each([
    { arm: DIRECT, mutation: 'image' },
    { arm: DIRECT, mutation: 'pages' },
    { arm: DIRECT_FS, mutation: 'image' },
    { arm: DIRECT_FS, mutation: 'pages' },
  ])('blocks PASS for $mutation integrity failure on $arm', async ({ arm, mutation }) => {
    const rows = passRows();
    const target = rows.find((row) => row.arm === arm && row.event === 'result');
    if (mutation === 'image') {
      target.image_tokens = 600;
      target.usage.image_tokens = 600;
    } else target.page_count = null;
    const { gate } = await collectGate(rows);
    expect(gate.status).toBe('INCONCLUSIVE');
    expect(gate.image_token_guard.failures).toHaveLength(1);
    expect(gate.image_token_guard.failures[0].cell_id).toBe(target.cell_id);
    expect(gate.image_token_guard.failures[0].reason).toContain(mutation === 'image' ? 'actual_600' : 'invalid_page_count_null');
    expectClosedFlags(gate);
  }, 120_000);

  // * Defect: a later valid physical row must not erase an earlier invalid observation for the same logical cell.
  it('retains an earlier invalid medium result behind a later valid result', async () => {
    const targetId = passRows().find((row) => row.arm === DIRECT).cell_id;
    const rows = passRows().flatMap((row) => {
      if (row.cell_id !== targetId) return [row];
      return [{ ...row, image_tokens: 600, usage: { ...row.usage, image_tokens: 600 }, at: row.at - 1 }, row];
    });
    const { gate } = await collectGate(rows);
    expect(gate.status).toBe('INCONCLUSIVE');
    expect(gate.image_token_guard.failures).toEqual([
      { cell_id: targetId, reason: expect.stringContaining('actual_600') },
    ]);
    expectClosedFlags(gate);
  }, 120_000);

  // * Defect: silently dropping the four planned no-context cells changes the ITT contract even if all remaining rows are complete.
  it('rejects a 144-cell projection missing all no-context jobs as medium_plan_or_itt_invalid', () => {
    const cells = projectRows(passRows()).filter((cell) => cell.arm !== 'no_context');
    expect(cells).toHaveLength(144);
    const gate = gateA(cells);
    expect(gate).toMatchObject({
      status: 'INCONCLUSIVE',
      data_status: 'INCONCLUSIVE',
      itt: { planned: 144, eligible: 144, finished: 144, missing: 0, incomplete: 0, unknown: 0 },
    });
    expect(gate.reasons).toContain('medium_plan_or_itt_invalid');
    expectClosedFlags(gate);
  });

  // * Defect: a zero-solved cost baseline has no finite $/solved and cannot manufacture infinite saving or a PASS.
  it('keeps a zero-solved BM25 baseline cost and saving null and the gate INCONCLUSIVE', async () => {
    const rows = passRows().map((row) => row.arm === BM25 && row.event === 'result'
      ? { ...row, exact: false, raw_answer: '{"answer":"synthetic-wrong-answer"}' }
      : row);
    const { gate } = await collectGate(rows);
    expect(gate.status).toBe('INCONCLUSIVE');
    expectClosedFlags(gate);
    for (const arm of GATE_ARMS) {
      expect(candidate(gate, arm)).toMatchObject({
        status: 'INCONCLUSIVE',
        accuracy: { status: 'PASS' },
        cost: { status: 'INCONCLUSIVE', baseline_cost_per_solved_fixture: null, saving: null },
      });
    }
  }, 120_000);
});

describe('V5-W3-Tail Gate A denominator and IEEE754 probes', () => {
  // * Defect: a start-only terminal is incomplete/unknown, never a successful finished exchange.
  it('keeps a start terminal PARTIAL with one incomplete and one unknown exchange', async () => {
    const rows = passRows();
    const target = rows.find((row) => row.arm === 'direct_low_fs');
    rows.push({
      event: 'start', cell_id: target.cell_id, logical_id: target.cell_id, arm: target.arm,
      reason: 'synthetic_start_without_exchange', at: FIXED_AT + 10_000,
    });
    const { gate } = await collectGate(rows);
    expect(gate).toMatchObject({
      status: 'PARTIAL', data_status: 'PARTIAL',
      itt: { planned: 148, eligible: 148, finished: 147, missing: 0, incomplete: 1, unknown: 1 },
    });
    expectClosedFlags(gate);
  }, 120_000);

  // * Defect: unsupported BM25 rows are terminal ITT failures with zero physical spend, not missing pairs or fictitious charges.
  it('retains unsupported BM25 terminals in ITT while preserving the measured 30% FS saving', async () => {
    const unsupportedIds = new Set(canonicalProgram.medium.filter((job) => job.arm === BM25).slice(0, 2).map((job) => job.cell_id));
    const rows = passRows().map((row) => unsupportedIds.has(row.cell_id) ? {
      event: 'unsupported', cell_id: row.cell_id, logical_id: row.cell_id, arm: row.arm,
      reason: 'bm25_no_positive_score', at: row.at,
    } : row);
    const { gate, collected } = await collectGate(rows);
    const baseline = collected.stages.medium.cells.filter((cell) => cell.arm === BM25);
    expect(measureCells(baseline)).toMatchObject({ planned: 24, finished: 24, unsupported: 2, solved: 22, exact_itt: 22 / 24 });
    expect(candidate(gate, DIRECT_FS)).toMatchObject({ status: 'PASS', cost: { status: 'PASS' } });
    expect(candidate(gate, DIRECT_FS).cost.baseline_cost_per_solved_fixture).toBeCloseTo(0.001, 15);
    expect(candidate(gate, DIRECT_FS).cost.saving).toBeCloseTo(0.30, 12);
    expect(gate).toMatchObject({ status: 'PASS', selected_arm: DIRECT_FS, VP8L_SURVIVES: true });
  }, 120_000);

  // * Defect: zero solved on both sides is an undefined cost ratio, never 0/0 saving or a numeric PASSED ratio.
  it('keeps both zero-solved cost ratios null and forbids survival', async () => {
    const rows = passRows().map((row) => [DIRECT, DIRECT_FS, BM25].includes(row.arm) && row.event === 'result'
      ? { ...row, exact: false, raw_answer: '{"answer":"synthetic-wrong-answer"}' }
      : row);
    const { gate } = await collectGate(rows);
    for (const arm of GATE_ARMS) {
      const item = candidate(gate, arm);
      expect(item.cost).toMatchObject({
        status: 'INCONCLUSIVE', complete_itt: false,
        candidate_cost_per_solved_fixture: null, baseline_cost_per_solved_fixture: null, saving: null,
      });
    }
    expect(gate.status).toBe('FAIL_ACCURACY');
    expectClosedFlags(gate);
  }, 120_000);

  // * Defect: a numeric zero price is known evidence; a zero baseline price still makes saving undefined and fail closed.
  it.each([
    { zeroArm: DIRECT_FS, expectedStatus: 'PASS', expectedSaving: 1 },
    { zeroArm: BM25, expectedStatus: 'INCONCLUSIVE', expectedSaving: null },
  ])('handles estimated_usd=0 on $zeroArm without falsy-cost corruption', async ({ zeroArm, expectedStatus, expectedSaving }) => {
    const rows = passRows().map((row) => row.arm === zeroArm ? { ...row, estimated_usd: 0 } : row);
    const { gate } = await collectGate(rows);
    const fs = candidate(gate, DIRECT_FS);
    expect(gate.status).toBe(expectedStatus);
    if (expectedSaving == null) {
      expect(fs.cost).toMatchObject({ status: 'INCONCLUSIVE', baseline_cost_per_solved_fixture: 0, saving: null });
      expectClosedFlags(gate);
    } else {
      expect(fs.cost).toMatchObject({ status: 'PASS', candidate_cost_per_solved_fixture: 0, saving: expectedSaving });
      expect(gate).toMatchObject({ selected_arm: DIRECT_FS, VP8L_SURVIVES: true });
    }
  }, 120_000);

  // * Defect: the real physical-cost ratio must remain inclusive at 30% despite binary floating-point representation.
  it.each([
    { candidateCost: 0.0007, baselineCost: 0.001 },
    { candidateCost: 0.0021, baselineCost: 0.003 },
  ])('passes the exact IEEE754 30%% boundary for $candidateCost/$baselineCost', async ({ candidateCost, baselineCost }) => {
    const rows = gateRows({
      solved: { [TEXT_COLD]: { count: 12, relationFirst: true } },
      costs: { [DIRECT]: candidateCost, [DIRECT_FS]: candidateCost, [BM25]: baselineCost },
    });
    const { gate } = await collectGate(rows);
    expect(gate).toMatchObject({ status: 'PASS', selected_arm: DIRECT, VP8L_SURVIVES: true });
    for (const arm of GATE_ARMS) {
      const item = candidate(gate, arm);
      expect(item.cost.status).toBe('PASS');
      expect(item.cost.saving).toBeCloseTo(0.30, 12);
    }
  }, 120_000);
});


const TAIL_PILOT_PROTOCOL = 'independent-tail-pilot-protocol';

function tailCacheRows(jobs, { hitDelays = [1, 3, 5, 10, 30], carrier = null } = {}) {
  const groupStarts = new Map();
  return jobs.map((job, index) => {
    if (!groupStarts.has(job.group_id)) groupStarts.set(job.group_id, FIXED_AT + index * 100_000);
    const warmAt = groupStarts.get(job.group_id);
    const started = job.phase === 'probe' ? warmAt + job.delay_ms : warmAt;
    const ttlProbe = job.series === 'ttl' && job.phase === 'probe';
    const carrierProbe = job.series === 'carrier_control' && job.phase === 'probe';
    const hit = (ttlProbe && hitDelays.includes(job.delay_min) && (!carrier || job.carrier === carrier)) || carrierProbe;
    const short = job.series === 'short_control';
    return {
      event: 'result', protocol: 'V5-W2.1-direct', cell_id: job.cell_id,
      logical_id: job.cell_id, group_id: job.group_id, phase: job.phase, series: job.series,
      carrier: job.carrier, route: 'direct-google', ok: true, http_status: 200,
      transport_error: false, invalid_format: false, observed_usd: null, estimated_usd: 0.001,
      billing_unknown: false, attempts: 1,
      usage: { prompt_tokens: short ? 3_900 : 20_000, cached_tokens: hit ? 16_384 : 0 },
      logical_prefix_sha256: `independent-prefix-${job.group_id}`,
      successful_request_started_at: started,
      completed_at: started + 1000,
      equal_prefix: job.phase === 'probe' ? true : null,
      mutation_locus: job.series === 'partial' && job.phase === 'probe' ? 'post_ack' : null,
      question_sha256: job.series === 'partial' ? `shared-question-${job.carrier}` : `question-${job.cell_id}`,
      retained_sha256: job.retained_sha256 ?? null,
      suffix_sha256: job.suffix_sha256 ?? null,
      suffix_chars: job.suffix_chars ?? null,
      canonical: true,
      at: started + 1000,
    };
  });
}

function tailGateFixture(options = {}) {
  const jobs = buildCacheJobs(3);
  expect(jobs).toHaveLength(72);
  const rows = tailCacheRows(jobs, options);
  const tailPilot = { stage: 'tail-cache-pilot', at: FIXED_AT + 10, gate: { pass: true }, protocol_sha256: TAIL_PILOT_PROTOCOL };
  rows.unshift({
    event: 'cache_admission', pilot_stage: 'tail-cache-pilot', pilot_latest_at: tailPilot.at,
    pilot_protocol_sha256: TAIL_PILOT_PROTOCOL, at: FIXED_AT,
  });
  return { jobs, rows, tailPilot };
}

function findTailRow(fixture, predicate) {
  const row = fixture.rows.find((row) => row.event === 'result' && predicate(row));
  expect(row).toBeDefined();
  return row;
}

describe('V5-W3-Tail Gate B independent 72-call matrix', () => {
  // * F-AUD-2: measured hits through ten minutes plus a clean thirty-minute miss establish the documented 10–30m TTL interval.
  it('F-AUD-2 accepts [1,3,5,10] hits plus a 30m TTL miss as DIRECT_TTL_10_30M', () => {
    const fixture = tailGateFixture({ hitDelays: [1, 3, 5, 10] });
    const gate = gateB(fixture.rows, fixture.jobs, fixture.tailPilot);
    expect(gate).toMatchObject({
      status: 'DIRECT_TTL_10_30M', DIRECT_TTL: '10-30m', fixedAnchor_route: 'persistent_10_30m',
      data_status: 'MEASURED', admission_valid: true, comparable_ttl_pairs: 30, ttl_pairs: 30,
    });
    expect(gate.by_carrier.text.by_delay[30].outcomes.every((outcome) => outcome === 'ttl_miss')).toBe(true);
    expect(gate.by_carrier.vp8l.by_delay[30].outcomes.every((outcome) => outcome === 'ttl_miss')).toBe(true);
  });

  // * Defect: thirty-minute persistence is also sufficient for the same 10–30m route and must not be confused with a <=4m pattern.
  it('accepts hits at every delay including 30m as persistent observed through 30m', () => {
    const fixture = tailGateFixture();
    const gate = gateB(fixture.rows, fixture.jobs, fixture.tailPilot);
    expect(gate).toMatchObject({ status: 'DIRECT_TTL_10_30M', DIRECT_TTL: '10-30m', fixedAnchor_route: 'persistent_10_30m' });
  });

  // * Defect: the <=4m route requires both short hits and all three later misses; a 5m hit makes the pattern grey rather than shortening TTL.
  it('distinguishes a complete <=4m pattern from an additional 5m hit', () => {
    const shortFixture = tailGateFixture({ hitDelays: [1, 3] });
    expect(gateB(shortFixture.rows, shortFixture.jobs, shortFixture.tailPilot)).toMatchObject({
      status: 'LE_4M', DIRECT_TTL: '<=4m', fixedAnchor_route: 'refresh_before_4m', data_status: 'MEASURED',
    });
    const greyFixture = tailGateFixture({ hitDelays: [1, 3, 5] });
    expect(gateB(greyFixture.rows, greyFixture.jobs, greyFixture.tailPilot)).toMatchObject({
      status: 'INCONCLUSIVE', DIRECT_TTL: 'INCONCLUSIVE', fixedAnchor_route: null, data_status: 'MEASURED',
    });
  });

  // * Defect: absent evidence is UNRUN and 71/72 is PARTIAL, never a measured complete matrix.
  it('keeps empty UNRUN and exactly 71/72 PARTIAL', () => {
    const empty = tailGateFixture();
    expect(gateB([], empty.jobs, empty.tailPilot)).toMatchObject({ status: 'UNRUN', data_status: 'UNRUN', DIRECT_TTL: 'UNRUN' });
    const partial = tailGateFixture();
    partial.rows.splice(partial.rows.findIndex((row) => row.event === 'result'), 1);
    const gate = gateB(partial.rows, partial.jobs, partial.tailPilot);
    expect(gate).toMatchObject({ status: 'PARTIAL', data_status: 'PARTIAL', DIRECT_TTL: 'PARTIAL', canonical_result_rows: 71 });
  });

  // * Defect: mixed carrier outcomes, positive cold/short controls, token drift, and duplicate physical cells cannot unlock a TTL route.
  it.each(['carrier_mismatch', 'unexpected_cold_hit', 'short_above_floor', 'incomparable_partial', 'duplicate_cell'])('fails closed for %s', (kind) => {
    const fixture = tailGateFixture();
    if (kind === 'carrier_mismatch') {
      for (const row of fixture.rows) {
        if (row.series === 'ttl' && row.phase === 'probe' && row.carrier === 'text' && row.successful_request_started_at != null) {
          const job = fixture.jobs.find((item) => item.cell_id === row.cell_id);
          if (job.delay_min >= 5) row.usage.cached_tokens = 0;
        }
      }
    } else if (kind === 'unexpected_cold_hit') {
      findTailRow(fixture, (row) => row.series === 'cold_control').usage.cached_tokens = 1;
    } else if (kind === 'short_above_floor') {
      findTailRow(fixture, (row) => row.series === 'short_control').usage.prompt_tokens = 5_000;
    } else if (kind === 'incomparable_partial') {
      findTailRow(fixture, (row) => row.series === 'partial' && row.phase === 'probe').usage.prompt_tokens = 20_100;
    } else {
      const first = findTailRow(fixture, () => true);
      fixture.rows.push(structuredClone(first));
    }
    const gate = gateB(fixture.rows, fixture.jobs, fixture.tailPilot);
    expect(gate.status, kind).toBe('INCONCLUSIVE');
    expect(gate.DIRECT_TTL).toBe('INCONCLUSIVE');
    expect(gate.fixedAnchor_route).toBeNull();
  });

  // * F-AUD-6: an interrupted/500 carrier control invalidates VP8L comparability even when every TTL row otherwise looks like a hit.
  it.each(['http_500', 'interrupted'])('F-AUD-6 closes a full-hit matrix when the VP8L carrier control is %s', (kind) => {
    const fixture = tailGateFixture();
    const target = findTailRow(fixture, (row) => row.series === 'carrier_control' && row.phase === 'probe');
    if (kind === 'http_500') Object.assign(target, {
      ok: false, http_status: 500, transport_error: true, estimated_usd: null,
      billing_unknown: true, successful_request_started_at: null,
      usage: { prompt_tokens: null, cached_tokens: null },
    });
    else fixture.rows.splice(fixture.rows.indexOf(target), 1, {
      event: 'interrupted', cell_id: target.cell_id, group_id: target.group_id,
      reason: 'interrupted_unknown_exchange', billing_unknown: true, held_usd: 0.01, at: target.at,
    });
    const gate = gateB(fixture.rows, fixture.jobs, fixture.tailPilot);
    expect(['PARTIAL', 'INCONCLUSIVE']).toContain(gate.status);
    expect(gate.status).not.toBe('DIRECT_TTL_10_30M');
    expect(gate.data_status).not.toBe('MEASURED');
  });

  // * F-AUD-6: canonical non-result terminals and open attempts are unresolved physical history, never a MEASURED dataset.
  it.each(['interrupted', 'interrupted_group', 'interrupted_ttl_expired', 'window_missed', 'attempt_started'])('never calls canonical %s MEASURED', (event) => {
    const fixture = tailGateFixture();
    const target = findTailRow(fixture, (row) => row.series === 'ttl' && row.phase === 'probe');
    fixture.rows.splice(fixture.rows.indexOf(target), 1, {
      event, cell_id: target.cell_id, group_id: target.group_id, attempt_id: `${target.cell_id}.open`,
      reason: 'synthetic_unresolved_terminal', billing_unknown: true, held_usd: 0.01, at: target.at,
    });
    const gate = gateB(fixture.rows, fixture.jobs, fixture.tailPilot);
    expect(gate.data_status).not.toBe('MEASURED');
    expect(['PARTIAL', 'INCONCLUSIVE']).toContain(gate.status);
  });

  // * B3: noncanonical replacement generations are diagnostics and must not change or complete the canonical Gate B matrix.
  it('excludes replacement generations from Gate B', () => {
    const fixture = tailGateFixture();
    const original = findTailRow(fixture, (row) => row.series === 'ttl' && row.phase === 'probe');
    fixture.rows.push({
      ...structuredClone(original), cell_id: `${original.cell_id}.diagnostic`, group_id: `${original.group_id}.x1`,
      canonical: false, group_generation: 1, usage: { prompt_tokens: 20_000, cached_tokens: 0 },
    });
    expect(gateB(fixture.rows, fixture.jobs, fixture.tailPilot)).toMatchObject({ status: 'DIRECT_TTL_10_30M', canonical_result_rows: 72 });
  });

  // * X3: a medium-only collection does not require a Tail pilot and must not manufacture Gate B evidence.
  it('collects medium Gate A without a tail pilot and leaves gate_b null', async () => {
    const { collected, gate } = await collectGate(passRows(), { markdown: false });
    expect(gate).toMatchObject({ status: 'PASS', selected_arm: DIRECT_FS, VP8L_SURVIVES: true });
    expect(collected.gate_b).toBeNull();
    expect(collected.tail_pilot_gate.pass).toBe(false);
  }, 120_000);
});
