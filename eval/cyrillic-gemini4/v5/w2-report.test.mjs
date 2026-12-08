import { describe, expect, it } from 'vitest';
import {
  cell as projectCell,
  metrics as measureCells,
  paired as compareCells,
} from './w2-report.mjs';

const DIRECT = 'direct_medium_pure';
const BM25 = 'text_bm25_top3';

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
