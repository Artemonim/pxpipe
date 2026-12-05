import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const censusPath = fileURLToPath(new URL('./census.py', import.meta.url));
const ledgerPath = fileURLToPath(new URL('./ledger-study.mjs', import.meta.url));
const rendererPath = fileURLToPath(new URL('./renderer-study.mjs', import.meta.url));

function run(executable, args) {
  const result = spawnSync(executable, args, { encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  if (result.error) throw result.error;
  return result;
}

function jsonOutput(result) {
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout);
}

function census(...args) {
  return run('python', ['-B', censusPath, ...args]);
}

function writeJsonl(file, rows) {
  writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
}

function withJsonl(rows, check) {
  const dir = mkdtempSync(join(tmpdir(), 'pxpipe-w0-'));
  const file = join(dir, 'snapshot.jsonl');
  try {
    writeJsonl(file, rows);
    check(file, dir);
  } finally {
    rmSync(file, { force: true });
    rmdirSync(dir);
  }
}

it('reconciles historical attempts and prices while measuring ITT over logical jobs', () => {
  const result = jsonOutput(run(process.execPath, [ledgerPath, '--section', 'billing', '--monthly-requests', '20']));
  expect(result.v2_v3_attempts).toBe(2168);
  const reconciled = [...result.billing.v2, ...result.billing.v3];
  expect(reconciled.reduce((total, group) => total + group.reconstructed_n, 0)).toBe(2163);
  expect(reconciled.reduce((total, group) => total + group.rows_outside_one_microdollar, 0)).toBe(0);

  const { normalized_arm_costs: arms } = result.billing;
  const standardPilot = arms.find((row) => row.suite === 'P6A-Flex-vs-Standard-Pilot' && row.tier === 'standard');
  // * Eight terminal solves include two jobs with an additional unpriced attempt.
  expect(standardPilot).toMatchObject({ jobs: 8, attempts: 10, solved: 8, known_cost_jobs: 6,
    exact_itt: 1, usd_per_solved: null, normalized_monthly_at_measured_mix: null });

  const codingArm = arms.find((row) => row.suite === '2B-v2-Neon-high' && row.arm === 'Image-LangAware+FSv3+PageIdx');
  // * Five solves, one completed wrong answer, and two billed terminal errors cost $0.2276865 together.
  expect(codingArm).toMatchObject({ jobs: 8, completed: 6, solved: 5, exact_itt: 5 / 8, exact_completed: 5 / 6 });
  expect(codingArm.usd_per_solved).toBeCloseTo(0.2276865 / 5, 10);
  expect(codingArm.normalized_monthly_at_measured_mix).toBeCloseTo(20 * 0.2276865 / 8, 10);
});

it('derives the W1.2 denominator from unique sessions and logical byte ranges in the authorized export', () => {
  function segment(kind, origin, start, end) {
    return { kind, origin_key: origin, start_utf8_byte: start, end_utf8_byte: end };
  }
  const rows = [
    { session_key: 'below', segments: [segment('ci', 'shared', 20_000, 44_999),
      segment('sealed_history', 'shared', 0, 30_000)] },
    { session_key: 'exact', segments: [segment('sealed_history', 'history', 1_000, 23_500),
      segment('ci', 'build', 1_000, 23_500)] },
    { session_key: 'empty', segments: [] },
  ];

  withJsonl(rows, (file, dir) => {
    const noSources = jsonOutput(census()).techlead;
    expect(noSources.explicit_database_present).toBeNull();
    expect(noSources.sealed_and_ci).toBeNull();

    const missingDatabase = jsonOutput(census('--techlead-root', dir)).techlead;
    expect(missingDatabase.explicit_database_present).toBe(0);
    expect(missingDatabase.sealed_and_ci).toBeNull();

    const authorized = jsonOutput(census('--techlead-root', dir, '--sealed-archive', file)).techlead;
    // * Overlapping ranges total 44,999, independent streams total 45,000, and the empty session counts.
    expect(authorized.sealed_and_ci).toMatchObject({ sessions: 3, counts: [2, 1, 0, 0], share_ge_45000: 1 / 3 });

    writeJsonl(file, [...rows, rows[1]]);
    const duplicatedSession = census('--sealed-archive', file);
    expect(duplicatedSession.status).toBe(1);
    expect(duplicatedSession.stdout).toBe('');
  });
});

it('rejects a session whose sealed segments are not an array', () => {
  withJsonl([{ session_key: 'unknown', segments: {} }], (file) => {
    const invalid = census('--sealed-archive', file);
    expect(invalid.status).not.toBe(0);
    expect(invalid.stdout).toBe('');
  });
});

it('rejects sealed segments without an identified source stream', () => {
  const segments = [
    { kind: 'sealed_history', origin_key: null, start_utf8_byte: 0, end_utf8_byte: 22_500 },
    { kind: 'ci', origin_key: null, start_utf8_byte: 0, end_utf8_byte: 22_500 },
  ];
  withJsonl([{ session_key: 'unknown-origin', segments }], (file) => {
    const invalid = census('--sealed-archive', file);
    expect(invalid.status).toBeGreaterThan(0);
    expect(invalid.stdout).toBe('');
  });
});

it('separates projected input savings from observed full costs in the stale window', () => {
  function fresh(gap, { fullCost, inputCost, projectedFresh, projectedContinue, guarded } = {}) {
    return {
      llm_model: 'google/gemini-4-hydrogen',
      call_stage: 'router_main',
      continuation: {
        request_shape: 'fresh_full',
        same_chat_gap_ms: gap,
        reset_reasons: guarded ? ['stale_chain_gap', 'hard_envelope_rejected'] : ['stale_chain_gap'],
        actual_cost_usd: fullCost,
        actual_input_cost_usd: inputCost,
      },
      planner_input: {
        continuation_enabled: true,
        continuation_candidate: true,
        last_chain: { chain_turn: 1 },
        recorded_predicted_fresh_input_usd: projectedFresh,
        recorded_predicted_continue_input_usd: projectedContinue,
      },
    };
  }

  const rows = [
    fresh(300_000, { fullCost: 0.5, projectedFresh: 0.5, projectedContinue: 0 }),
    fresh(1_800_000, { projectedFresh: 1 / 8, projectedContinue: 1 / 32 }),
    fresh(600_000, { fullCost: 1 / 4, inputCost: 1 / 8 }),
    fresh(600_001, { projectedFresh: 1 / 16, projectedContinue: 1 / 8 }),
    fresh(600_002, { fullCost: 0.5, projectedFresh: 0.5, projectedContinue: 0, guarded: true }),
  ];
  withJsonl(rows, (file) => {
    const { static_projection: projection } = jsonOutput(census('--router-log', file)).router;
    expect(projection.observed_fresh_share).toBe(1);
    expect(projection.min_fresh_share_if_every_eligible_switches).toBe(2 / 5);
    expect(projection.cost).toMatchObject({ paired_cost_predictions_n: 2, observed_full_cost_n: 1,
      observed_full_cost_usd: 1 / 4, predicted_fresh_input_usd: 3 / 16, predicted_continue_input_usd: 5 / 32,
      one_step_signed_predicted_saving_usd: 1 / 32 });
  });
});

it('compares every page of the shared multipage workload in Node and Pillow', () => {
  const { renderer } = jsonOutput(run(process.execPath, [rendererPath]));
  const comparisons = [renderer.canvas_comparison.multipage_layout, renderer.g3t_comparison.multipage_layout.comparison];
  for (const comparison of comparisons) {
    expect(comparison.node_pages).toBeGreaterThan(1);
    expect(comparison.pillow_pages).toBe(comparison.node_pages);
    expect(comparison.paired_pixels).toBe(comparison.node_pages * 1568 * 728);
    expect(comparison.union_ink_pixels).toBeGreaterThan(0);
    expect(comparison.different_pixels).toBeLessThanOrEqual(comparison.union_ink_pixels);
  }
  expect(renderer.benchmarks.some(({ workers, jobs }) => workers === 10 && jobs === 10)).toBe(true);
}, 20_000);
