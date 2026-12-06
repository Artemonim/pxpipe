import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { loadFixtureV2 } from '../v2/fixtures-v2.mjs';
import { runW1 } from './w1-runner.mjs';

const STAGE = 'w1.2';
const STAGE_REPEAT = 'w1.2-10k';
const DIAGNOSTIC = 'w1.2-diagnostic';
const DIAGNOSTIC_REPEAT = 'w1.2-diagnostic-10k';
const FULL = 'Text-full';
const CONTROL = 'Text-no-archive';
const EXCERPT = 'Text-CI-fail-only';
const COMPACT = 'Text-compact';
const HOLLOW = 'Image-Selective-G3T_HOLLOW0+FSv3';
const STOCK = 'Image-Selective-G3R+FSv3';
const MODEL = 'google/gemini-4-neon';
const folders = [];

function phase(folder, wave) {
  return { wave, journalPath: join(folder, `raw-${wave.replace('.', '-')}.jsonl`), now: () => 1_000_000 };
}

function newFolder() {
  const folder = mkdtempSync(join(tmpdir(), 'pxpipe-w1-ci-'));
  folders.push(folder);
  return folder;
}

afterAll(() => {
  for (const folder of folders) {
    for (const wave of [STAGE, STAGE_REPEAT, DIAGNOSTIC, DIAGNOSTIC_REPEAT]) rmSync(phase(folder, wave).journalPath, { force: true });
    rmdirSync(folder);
  }
});

function rows(path) {
  return readFileSync(path, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
}

const abstention = JSON.stringify({ evidence: null, patch: null });

// * The Fetch reply follows the normalized research response and the Neon Flex rates in report W0.1.
function completion({
  prompt = 700, output = 20, reasoning = 8, content = abstention, finish = 'stop', tier = 'flex',
  cost = (prompt * 1.5 + output * 7.5) / 1_000_000,
} = {}) {
  return Response.json({
    model: MODEL, provider: 'Google AI Studio', service_tier: tier,
    choices: [{ message: { role: 'assistant', content }, finish_reason: finish }],
    usage: {
      prompt_tokens: prompt,
      prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      completion_tokens: output,
      completion_tokens_details: { reasoning_tokens: reasoning },
      cost,
    },
  });
}

function carrier(body) {
  const parts = body.messages.filter((message) => message.role === 'user').flatMap((message) => message.content);
  return {
    text: parts.filter((part) => part.type === 'text').map((part) => part.text),
    images: parts.filter((part) => part.type === 'image_url').map(({ image_url: { url } }) => {
      const [mime, encoded] = url.split(',');
      const bytes = Buffer.from(encoded, 'base64');
      return { mime, signature: bytes.toString('hex', 0, 8), sha256: createHash('sha256').update(bytes).digest('hex') };
    }),
  };
}

// * The failing vectors determine the offset and wheel constants. The published drum revision adds eight.
const goldPatches = {
  offset: { evidence: 89, expression: '4 * x + 13' },
  wheel: { evidence: 3, expression: '(x + 11) % 17' },
  drum: { evidence: 'Клён', expression: '(x + 8) % 31' },
};

const solvedCases = {
  [FULL]: ['offset', 'drum'],
  [EXCERPT]: ['offset', 'wheel', 'drum'],
  [COMPACT]: ['offset'],
  [HOLLOW]: ['offset', 'drum'],
  [STOCK]: ['offset', 'drum'],
};
const profiles = {
  [FULL]: { prompt: 7500, output: 200, reasoning: 100, delay: 3000 },
  [CONTROL]: { prompt: 275, output: 64, reasoning: 20, delay: 500 },
  [EXCERPT]: { prompt: 400, output: 1480, reasoning: 650, delay: 1000 },
  [COMPACT]: { prompt: 800, output: 400, reasoning: 250, delay: 2000 },
  [HOLLOW]: { prompt: 1000, output: 440, reasoning: 400, delay: 6000 },
  [STOCK]: { prompt: 1000, output: 440, reasoning: 401, delay: 6000 },
};

const patch = ({ evidence, expression }) => JSON.stringify({ evidence, patch: { file: 'solution.py', expression } });

it('uses the hidden sandbox oracle and applies the Stage A gate against the prescribed comparators', async () => {
  const journal = phase(newFolder(), STAGE);
  const dispatched = new Map();
  const send = async (wire, id) => {
    const body = JSON.parse(wire);
    const [fixture, arm] = id.split('/');
    dispatched.set(id, carrier(body));
    const { delay, ...meter } = profiles[arm];
    vi.advanceTimersByTime(delay);
    if (arm === CONTROL && fixture === 'offset') return completion({ ...meter, content: '{' });
    if (arm === CONTROL && fixture === 'wheel') return completion({ ...meter, content: patch({ evidence: null, expression: '17' }) });
    if (arm === CONTROL && fixture === 'drum') {
      return completion({ ...meter, content: patch({ evidence: 'Ясень', expression: '(x + 19) % 31' }) });
    }
    if (arm === CONTROL && fixture === 'tiles') {
      return completion({ ...meter, content: '{', finish: 'length', output: body.max_tokens });
    }
    const content = solvedCases[arm]?.includes(fixture) ? patch(goldPatches[fixture]) : abstention;
    return completion({ ...meter, content });
  };
  vi.useFakeTimers({ toFake: ['performance'] });
  try {
    const result = await runW1({ ...journal, mode: 'live', send });
    expect(result.stop).toBeNull();
    expect(result.attempted).toBe(36);
  } finally {
    vi.useRealTimers();
  }

  const blocks = Map.groupBy(dispatched.entries(), ([id]) => id.split('/')[0]);
  expect(blocks.size).toBe(6);
  for (const entries of blocks.values()) {
    expect(entries).toHaveLength(6);
    const arm = Object.fromEntries(entries.map(([id, packet]) => [id.split('/')[1], packet]));
    const [archive, question] = arm[FULL].text;
    const [excerpt] = arm[EXCERPT].text;
    expect(Buffer.byteLength(archive)).toBe(45_000);
    expect(archive).toContain(excerpt);
    expect(excerpt).toMatch(/^(?:\[CI\] FAIL|\[ARCH\])/mu);
    expect(arm[COMPACT].text[0]).toContain(excerpt);
    expect(arm[CONTROL]).toEqual({ text: [question], images: [] });
    expect(arm[HOLLOW].text).toEqual(arm[STOCK].text);
    for (const [name, packet] of Object.entries(arm)) {
      expect(packet.text.at(-1)).toBe(question);
      if (name === HOLLOW || name === STOCK) {
        expect(packet.images.length).toBeGreaterThan(0);
        for (const image of packet.images) {
          expect(image).toMatchObject({ mime: 'data:image/png;base64', signature: '89504e470d0a1a0a' });
        }
      }
      if ([CONTROL, HOLLOW, STOCK].includes(name)) {
        for (const evidenceLine of excerpt.split('\n')) expect(packet.text.join('\n')).not.toContain(evidenceLine);
      }
    }
  }

  const report = await runW1({ ...journal, mode: 'report' });
  expect(report.arms[CONTROL]).toMatchObject({
    dispatched: 6, solved: 0, exact_itt: 0, known_prices: 6, statuses: { truncated: 1 },
    patch_states: { invalid: 1, rejected: 1, wrong: 1, abstained: 2, passed: 0 },
  });
  expect(report.arms[FULL].solved).toBe(2);
  expect(report.arms[EXCERPT].solved).toBe(3);
  expect(report.arms[COMPACT].known_subtotal_usd).toBeLessThan(report.arms[EXCERPT].known_subtotal_usd);
  expect(report.arms[COMPACT].usd_per_solved).toBeGreaterThan(report.arms[EXCERPT].usd_per_solved);
  const hollow = report.comparisons.find((comparison) => comparison.arm === HOLLOW);
  expect(hollow).toMatchObject({
    patch_reasoning_latency_comparator: FULL, cost_comparator: EXCERPT,
    reasoning_delta: 300, p95_delta_ms: 3000, versus_cost_comparator: { reasoning_delta: -250, p95_delta_ms: 5000 },
    criteria: { negative_control_zero: true, patch_vs_full: true, reasoning_limit: true, latency_limit: true, cost_saving: true },
    stage_a: 'eligible_for_stage_b_only', section_6: 'INCONCLUSIVE',
  });
  expect(hollow.usd_per_solved_savings).toBeCloseTo(1 - 0.0144 / 0.0234, 11);
  expect(report.comparisons.find((comparison) => comparison.arm === STOCK)).toMatchObject({
    reasoning_delta: 301, criteria: { reasoning_limit: false }, stage_a: 'NO-GO',
  });
  expect(report).toMatchObject({ negative_control_observed: true, stage_b_eligible: true, real_session_denominator: null });
});

it('changes only the diagnostic reasoning treatment and reports the exact fields visible in its text sidecar', async () => {
  const journal = phase(newFolder(), DIAGNOSTIC);
  const gold = new Map(loadFixtureV2('suite-2b-v2.json').items.map((item) => [item.id, item.gold]));
  const payloads = new Map();
  const send = async (wire, id) => {
    payloads.set(id, JSON.parse(wire));
    return completion({ prompt: 6200, output: 760, content: gold.get(id.split('/')[0]) });
  };
  const result = await runW1({ ...journal, mode: 'live', send });
  expect(result).toMatchObject({ planned: 12, attempted: 12, stop: null });
  const groups = Map.groupBy(payloads.entries(), ([id]) => id.split('/')[0]);
  expect(groups.size).toBe(6);
  for (const [fixture, entries] of groups) {
    const bodies = entries.map(([, body]) => body);
    const limited = bodies.find((body) => body.reasoning.max_tokens === 1024);
    const medium = bodies.find((body) => body.reasoning.effort === 'medium');
    expect(bodies).toHaveLength(2);
    expect(limited?.reasoning).toEqual({ exclude: true, max_tokens: 1024 });
    expect(medium?.reasoning).toEqual({ exclude: true, effort: 'medium' });
    expect(limited.messages.slice(1)).toEqual(medium.messages.slice(1));
    const { text, images } = carrier(limited);
    expect(text[0]).toMatch(/^PAGE_INDEX\b/u);
    expect(images.length).toBeGreaterThan(0);
    const [, , hash, errorCode] = gold.get(fixture).split('|');
    const nativeText = text.join('\n');
    expect(nativeText).toContain(hash);
    expect(nativeText).toContain(errorCode);
    expect(nativeText).not.toContain(gold.get(fixture));
  }
  const visibleFields = { symbol: 0, line_number: 0, hash: 6, error_code: 6, constraint: 0 };
  for (const arm of Object.values(result.arms)) {
    expect(arm).toMatchObject({ solved: 6, gold_spelling_visible: { in_text: visibleFields, in_factsheet: visibleFields } });
  }
});

it('enforces the diagnostic and shared caps across both ledgers and keeps an incomplete control inconclusive', async () => {
  const folder = newFolder();
  const runNearCeiling = (journal) => runW1({
    ...journal,
    mode: 'live',
    send: async (_wire, id) => {
      // * Model a bill just below the in-flight reservation using the documented maximum-price meter.
      const reserve = rows(journal.journalPath).at(-1);
      return completion({
        prompt: reserve.prompt_bound - 4,
        output: reserve.completion_bound - 4,
        tier: id.endsWith(`/${CONTROL}`) ? null : 'flex',
      });
    },
  });
  const diagnostic = phase(folder, DIAGNOSTIC);
  const prior = await runNearCeiling(diagnostic);
  expect(prior.stop).toBe('insufficient_unreserved_budget');
  expect(prior.attempted).toBeGreaterThan(0);
  expect(prior.attempted).toBeLessThan(12);
  expect(prior.budget.wave_accounted_usd).toBeLessThanOrEqual(0.22);

  const stage = phase(folder, STAGE);
  const limited = await runNearCeiling(stage);
  expect(limited).toMatchObject({
    stop: 'insufficient_unreserved_budget', negative_control_observed: false,
    stage_b_eligible: false, branch_verdict: 'INCONCLUSIVE',
  });
  expect(limited.attempted).toBeGreaterThan(0);
  expect(limited.attempted).toBeLessThan(36);
  expect(limited.budget.combined_w12_accounted_usd).toBeCloseTo(
    prior.budget.wave_accounted_usd + limited.budget.wave_accounted_usd, 11,
  );
  expect(limited.budget.combined_w12_accounted_usd).toBeLessThanOrEqual(1.15);
  for (const comparison of limited.comparisons) expect(comparison.criteria.negative_control_zero).toBeNull();

  const fromDiagnostic = await runW1({ ...diagnostic, mode: 'report' });
  expect(fromDiagnostic.budget.combined_w12_accounted_usd).toBe(limited.budget.combined_w12_accounted_usd);
  const snapshot = readFileSync(stage.journalPath, 'utf8');
  const send = vi.fn(async () => completion());
  const resumed = await runW1({ ...stage, mode: 'live', send });
  expect(resumed.stop).toBe('insufficient_unreserved_budget');
  expect(send).not.toHaveBeenCalled();
  expect(readFileSync(stage.journalPath, 'utf8')).toBe(snapshot);
});

it('resumes unattempted diagnostics under the joint cap after the first paid Stage A request', async () => {
  const folder = newFolder();
  const diagnostic = phase(folder, DIAGNOSTIC);
  const diagnosticCalls = [];
  const sendDiagnostic = async (_wire, id) => {
    diagnosticCalls.push(id);
    return completion({ prompt: 8000, output: 1400, content: 'UNKNOWN' });
  };
  const standalone = await runW1({ ...diagnostic, mode: 'live', send: sendDiagnostic });
  expect(standalone).toMatchObject({
    stop: 'insufficient_unreserved_budget', attempted: 9,
    budget: { wave_limit_usd: 0.22, stage_a_started: false, known_prices: 9 },
  });
  const beforeStage = readFileSync(diagnostic.journalPath, 'utf8');
  expect(standalone.budget.observed_usd).toBeCloseTo(9 * 0.0225, 11);

  const stage = phase(folder, STAGE);
  const sendStage = vi.fn()
    // * Identity fails at least one hidden vector for each synthetic exercise.
    .mockResolvedValueOnce(completion({ content: patch({ evidence: null, expression: 'x' }) }))
    .mockRejectedValueOnce(new TypeError('Synthetic lost response'));
  const started = await runW1({ ...stage, mode: 'live', send: sendStage });
  expect(sendStage).toHaveBeenCalledTimes(2);
  const stageResults = rows(stage.journalPath).filter((row) => row.event === 'result');
  expect(stageResults).toMatchObject([
    { status: 'completed', observed_usd: 0.0012, score: { patch_state: 'wrong' } },
    { status: 'ambiguous', reason: 'transport' },
  ]);
  expect(started.budget).toMatchObject({ stage_a_started: true, known_prices: 1, missing_prices: 1 });
  expect(readFileSync(diagnostic.journalPath, 'utf8')).toBe(beforeStage);

  const resumed = await runW1({ ...diagnostic, mode: 'live', send: sendDiagnostic });
  expect(resumed).toMatchObject({
    stop: null, attempted: 12, budget: { wave_limit_usd: 1.15, stage_a_started: true, known_prices: 12 },
  });
  expect(diagnosticCalls).toHaveLength(12);
  expect(new Set(diagnosticCalls).size).toBe(12);
  expect(resumed.budget.observed_usd).toBeCloseTo(12 * 0.0225, 11);
  expect(resumed.budget.wave_accounted_usd).toBeGreaterThan(0.22);
  expect(readFileSync(diagnostic.journalPath, 'utf8').startsWith(beforeStage)).toBe(true);
  const stageMeter = await runW1({ ...stage, mode: 'report' });
  expect(stageMeter.budget.combined_w12_accounted_usd).toBeCloseTo(
    resumed.budget.wave_accounted_usd + started.budget.wave_accounted_usd, 11,
  );
  expect(stageMeter.budget.combined_w12_accounted_usd).toBeLessThanOrEqual(1.15);
});

it('dispatches the 12 diagnostic repeats at 10,000 while retaining both reasoning treatments', async () => {
  const journal = phase(newFolder(), DIAGNOSTIC_REPEAT);
  const packets = [];
  const send = async (wire, id) => {
    const { max_tokens, reasoning } = JSON.parse(wire);
    packets.push({ id, max_tokens, reasoning });
    return completion();
  };
  const result = await runW1({ ...journal, mode: 'live', send });
  expect(result).toMatchObject({ planned: 12, attempted: 12, stop: null });
  expect(new Set(packets.map(({ id }) => id)).size).toBe(12);
  expect(packets.every(({ max_tokens }) => max_tokens === 10_000)).toBe(true);
  const byFixture = Map.groupBy(packets, ({ id }) => id.split('/')[0]);
  expect(byFixture.size).toBe(6);
  for (const pair of byFixture.values()) {
    expect(pair.map(({ reasoning }) => reasoning)).toEqual(expect.arrayContaining([
      { exclude: true, max_tokens: 1024 },
      { exclude: true, effort: 'medium' },
    ]));
    expect(pair).toHaveLength(2);
  }
  const report = await runW1({ ...journal, mode: 'report' });
  expect(report.comparison.by_arm).toEqual(result.comparison.by_arm);
  expect(report.budget.missing_prices).toBe(0);
});

// * Excerpt solves two at $0.108 total. Selective solves three at $0.1296, exactly 20% cheaper per solution.
// * OpenRouter reports half-nanodollar prices in the W1.3 repeat ledger. Reducing one Excerpt charge by that amount crosses the gate.
it.each([
  { scenario: 'exactly 20%', firstExcerptPrice: 0.018, excerptUsdPerSolved: 0.054, eligible: true },
  { scenario: 'just below 20%', firstExcerptPrice: 0.0179999995, excerptUsdPerSolved: 0.05399999975, eligible: false },
])('applies the Stage A cost gate at $scenario on the 10,000-token repeat', async ({
  firstExcerptPrice, excerptUsdPerSolved, eligible,
}) => {
  const journal = phase(newFolder(), STAGE_REPEAT);
  const meters = {
    [FULL]: { prompt: 9750, output: 1800, reasoning: 1600 },
    [EXCERPT]: { prompt: 350, output: 2330, reasoning: 2200 },
    [COMPACT]: { prompt: 450, output: 1260, reasoning: 1100 },
    [HOLLOW]: { prompt: 3580, output: 2164, reasoning: 1700 },
  };
  const passedFixtures = {
    [FULL]: ['offset', 'drum'],
    [EXCERPT]: ['offset', 'drum'],
    [COMPACT]: ['offset'],
    [HOLLOW]: ['offset', 'wheel', 'drum'],
  };
  const send = async (_wire, id) => {
    const [fixture, arm] = id.split('/');
    const content = passedFixtures[arm]?.includes(fixture) ? patch(goldPatches[fixture]) : abstention;
    const cost = arm === EXCERPT && fixture === 'offset' ? firstExcerptPrice : undefined;
    return completion({ ...meters[arm], content, cost });
  };
  vi.useFakeTimers({ toFake: ['performance'] });
  try {
    const result = await runW1({ ...journal, mode: 'live', send });
    expect(result).toMatchObject({ attempted: 36, stop: null });
  } finally {
    vi.useRealTimers();
  }

  const report = await runW1({ ...journal, mode: 'report' });
  expect(report.arms[EXCERPT]).toMatchObject({ solved: 2, known_prices: 6 });
  expect(report.arms[HOLLOW]).toMatchObject({ solved: 3, known_prices: 6 });
  expect(report.arms[EXCERPT].usd_per_solved).toBeCloseTo(excerptUsdPerSolved, 12);
  expect(report.arms[HOLLOW].usd_per_solved).toBeCloseTo(0.0432, 12);
  const selective = report.comparisons.find(({ arm }) => arm === HOLLOW);
  expect(selective).toMatchObject({
    cost_comparator: EXCERPT,
    criteria: { negative_control_zero: true, patch_vs_full: true, reasoning_limit: true, latency_limit: true, cost_saving: eligible },
    stage_a: eligible ? 'eligible_for_stage_b_only' : 'NO-GO',
    section_6: 'INCONCLUSIVE',
  });
  expect(report.stage_b_eligible).toBe(eligible);
});
