import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { runW1 } from './w1-runner.mjs';
import { runW4 } from './w4-runner.mjs';

const HYDROGEN = 'google/gemini-4-hydrogen';
const DATED_HYDROGEN = 'google/gemini-4-hydrogen-20261112';
const STUDIO = 'google-ai-studio';
const PROVIDER = 'Google AI Studio';
const NUSD_PER_USD = 1_000_000_000;
const NOW = 1_796_500_000_000;

const captured = JSON.parse(readFileSync(new URL('../results/metadata.json', import.meta.url), 'utf8'));
const endpoints = captured.models.find(({ model }) => model === HYDROGEN).endpoints;

function newLedger() {
  const directory = mkdtempSync(join(tmpdir(), 'pxpipe-w4-contract-'));
  onTestFinished(() => {
    for (const file of readdirSync(directory)) unlinkSync(join(directory, file));
    rmdirSync(directory);
  });
  return directory;
}

const journal = (directory, repeat10k = false) => join(directory, repeat10k ? 'raw-w4-text-10k.jsonl' : 'raw-w4-text.jsonl');
const journalText = (directory, repeat10k) => readFileSync(journal(directory, repeat10k), 'utf8');
const rows = (directory, repeat10k) => journalText(directory, repeat10k).trimEnd().split('\n').map((line) => JSON.parse(line));

// * The captured public catalog records the data object inside OpenRouter's response envelope.
const approvedCatalog = () => ({ data: structuredClone(endpoints) });
const live = (directory, stage, send, catalog = approvedCatalog) =>
  runW4({ mode: 'live', stage, directory, send, catalog, now: () => NOW });
const repeatLive = (directory, send) =>
  runW4({ mode: 'live', stage: 'confirm', repeat10k: true, directory, send, catalog: approvedCatalog, now: () => NOW });
const sibling = (directory, mode, send) =>
  runW1({ wave: 'w1.0', mode, journalPath: join(directory, 'raw-w1-0.jsonl'), send });

// * OpenRouter meters completion inclusive of reasoning. W3.3 records the same tier and usage components.
function studioResponses() {
  let serial = 0;
  return (body, {
    values = [null], input = 240, output = 20, reasoning = 12, cached = 0, written = 0, includeTotal = true, includeTier = true,
    model = HYDROGEN, finish = 'stop', content = JSON.stringify({ values }),
  } = {}) => {
    const tier = body.service_tier;
    const factor = tier === 'default' ? 2 : 1;
    const inputCost = factor * ((input - cached) * 750 + cached * 37.5);
    const outputCost = factor * output * 3_750;
    return Response.json({ id: `gen-${NOW}-${String(++serial).padStart(3, '0')}`, model,
      provider: PROVIDER, ...(includeTier ? { service_tier: tier } : {}),
      choices: [{ finish_reason: finish, message: { role: 'assistant', content } }],
      usage: { prompt_tokens: input, completion_tokens: output, ...(includeTotal ? { total_tokens: input + output } : {}),
        prompt_tokens_details: { cached_tokens: cached, ...(written === null ? {} : { cache_write_tokens: written }) },
        completion_tokens_details: { reasoning_tokens: reasoning }, cost: (inputCost + outputCost) / NUSD_PER_USD,
        cost_details: { upstream_inference_prompt_cost: inputCost / NUSD_PER_USD,
          upstream_inference_completions_cost: outputCost / NUSD_PER_USD } } });
  };
}

function expectRestrictedRoute(body, tier) {
  expect(body).toMatchObject({ model: HYDROGEN, service_tier: tier, reasoning: { effort: 'low' }, stream: false,
    plugins: [], provider: { only: [tier === 'flex' ? `${STUDIO}/flex` : STUDIO], allow_fallbacks: false,
      require_parameters: true, max_price: { request: 0 } },
    response_format: { type: 'json_schema', json_schema: { strict: true } } });
  expect(body).not.toHaveProperty('tools');
}

it('previews offline and rejects a paid request fee before writing a reservation or sending a POST', async () => {
  const directory = newLedger();
  const send = vi.fn();
  const catalog = vi.fn(() => {
    const response = approvedCatalog();
    response.data.endpoints.find(({ tag }) => tag === `${STUDIO}/flex`).pricing.request = '0.01';
    return response;
  });
  const preview = await runW4({ directory, mode: 'dry-run', schedule: true, send, catalog });
  expect(preview).toMatchObject({ budget: { cap_usd: 1.10, phase_limit_usd: 40, w64_reserved_usd: 0.30,
    accounted_usd: 0, all_remaining_fit: true }, gates: { verdict: 'INCONCLUSIVE' } });
  expect(preview.budget.all_reservations_usd).toBeLessThanOrEqual(1.10);
  expect(preview.schedule).toHaveLength(260);
  expect(new Set(preview.schedule.map(({ id }) => id)).size).toBe(preview.schedule.length);
  expect(catalog).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  expect(existsSync(journal(directory))).toBe(false);

  const rejected = await live(directory, 'confirm', send, catalog);
  expect(rejected).toMatchObject({ stop: 'catalog_unconfirmed', budget: { accounted_usd: 0 },
    stages: { confirm: { attempted: 0 } } });
  expect(send).not.toHaveBeenCalled();
  expect(existsSync(journal(directory))).toBe(false);
});

it('holds a recorded debit across a lost reply or interrupted process and excludes writers from other waves', async () => {
  const directory = newLedger();
  const interrupted = newLedger();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const send = vi.fn(async (wire, id) => {
    started.resolve({ wire, id });
    await release.promise;
    throw new TypeError('Synthetic lost upstream reply');
  });
  const secondWriter = vi.fn();
  const running = live(directory, 'confirm', send);
  let reserve;
  let stopped;
  try {
    const { wire, id } = await Promise.race([started.promise, running.then(() => {
      throw new Error('Expected a paid dispatch');
    })]);
    const recorded = rows(directory);
    expect(recorded.map(({ event }) => event)).toEqual(['experiment', 'reserve']);
    [, reserve] = recorded;
    expect(reserve).toMatchObject({ id, wire_sha256: createHash('sha256').update(wire).digest('hex') });
    expect(reserve.reserve_nusd).toBeGreaterThan(0);
    writeFileSync(journal(interrupted), journalText(directory));

    await expect(sibling(directory, 'live', secondWriter)).rejects.toThrow(/\bEADDRINUSE\b/u);
    expect(secondWriter).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    stopped = await running;
  }

  const debit = reserve.reserve_nusd / NUSD_PER_USD;
  expect(stopped).toMatchObject({ stop: 'transport', budget: { accounted_usd: debit },
    stages: { confirm: { attempted: 1, unknown_cache: 1 } } });
  for (const fixture of [directory, interrupted]) {
    const previous = journalText(fixture);
    expect(await sibling(fixture, 'report')).toMatchObject({ budget: { phase_accounted_usd: debit } });
    expect(await live(fixture, 'confirm', secondWriter)).toMatchObject({ stop: 'stratum_sealed',
      budget: { accounted_usd: debit }, gates: { verdict: 'INCONCLUSIVE' } });
    expect(journalText(fixture)).toBe(previous);
  }
  expect(secondWriter).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledTimes(1);
});

it('counts verified truncation and invalid answers as ITT losses and resumes only the unsent confirm slots', async () => {
  const directory = newLedger();
  const restarted = newLedger();
  const completion = studioResponses();
  const firstUnsettled = 'c01/absent/Selective';
  const unavailable = () => new Response(null, { status: 503 });
  const report = await live(directory, 'confirm', (wire, id) => {
    const body = JSON.parse(wire);
    if (id === firstUnsettled) return unavailable();
    if (id === 'c01/single/Selective') return completion(body, { finish: 'length', content: '{' });
    if (id === 'c01/single/BM25-top3') return completion(body, { values: ['2841'] });
    // * The atlas dialogue quotes 2,841 for the hand-sewn atlas, 5,763 for tracing paper and 8,135 for album corners.
    return completion(body, { values: id.includes('/compound/') ? [5763, 8135] : [2841] });
  });

  expect(report).toMatchObject({ stop: 'http_or_api_error', stages: { confirm: { stop_id: firstUnsettled } },
    gates: { complete_confirm: false, verdict: 'INCONCLUSIVE', checks: [] }, arms: {
      Selective: { attempts: 3, completed: 1, solved: 1, unsent: 61, truncations: 1, technical_failures: 1,
        exact_itt_attempted: 1 / 3, exact_itt_planned: 1 / 64, accuracy_completed: 1, usd_per_solved: null },
      'BM25-top3': { attempts: 2, completed: 2, solved: 1, invalid_format: 1, accuracy_completed: 1 / 2 },
    } });
  expect(report.arms['BM25-top3'].usd_per_solved).toBeCloseTo(0.000510, 12);

  // * A restart before the last reserve sees the durable prefix from the real runner.
  const settledPrefix = `${journalText(directory).trimEnd().split('\n').slice(0, -2).join('\n')}\n`;
  writeFileSync(journal(restarted), settledPrefix);
  const resumed = vi.fn(unavailable);
  const next = await live(restarted, 'confirm', resumed);
  expect(resumed.mock.calls.map(([, id]) => id)).toEqual([firstUnsettled]);
  expect(journalText(restarted).startsWith(settledPrefix)).toBe(true);
  expect(next.arms.Selective).toMatchObject({ attempts: 3, solved: 1, truncations: 1, exact_itt_planned: 1 / 64 });
});

it('meters the flex and default cache pairs independently and refuses to rebuild an interrupted pair', async () => {
  const directory = newLedger();
  const interrupted = newLedger();
  const completion = studioResponses();
  const posts = new Map();
  const tariffs = new Map([[349, 2451], [568, 5298]]);
  const send = vi.fn((wire, id) => {
    const body = JSON.parse(wire);
    posts.set(id, body);
    const cell = Number(body.messages.at(-1).content.match(/\d+/u)?.[0]);
    const repeat = id.endsWith('/repeat');
    return completion(body, { values: [tariffs.get(cell)], input: 6400, cached: repeat ? 4096 : 0,
      model: repeat ? DATED_HYDROGEN : HYDROGEN, written: repeat ? null : 0 });
  });
  await live(directory, 'cache-flex', send);
  const flexRows = journalText(directory).trimEnd().split('\n');
  writeFileSync(journal(interrupted), `${flexRows.slice(0, 3).join('\n')}\n`);
  await live(directory, 'cache-default', send);

  expect(send).toHaveBeenCalledTimes(4);
  expect([...posts.keys()]).toEqual(['cache-flex/fresh', 'cache-flex/repeat', 'cache-default/fresh', 'cache-default/repeat']);
  const prefix = ({ messages }) => messages.slice(0, -1);
  for (const tier of ['flex', 'default']) {
    const fresh = posts.get(`cache-${tier}/fresh`);
    const repeat = posts.get(`cache-${tier}/repeat`);
    expectRestrictedRoute(fresh, tier);
    expectRestrictedRoute(repeat, tier);
    expect(prefix(repeat)).toEqual(prefix(fresh));
    expect(repeat.messages.at(-1)).not.toEqual(fresh.messages.at(-1));
  }
  expect(prefix(posts.get('cache-flex/fresh'))).not.toEqual(prefix(posts.get('cache-default/fresh')));

  const report = await runW4({ directory, mode: 'report' });
  expect(report).toMatchObject({ stages: { confirm: { attempted: 0 },
    'cache-flex': { metered: 2, cache_hits: 1, omitted_write_counters: 1, metered_tokens: { write_tokens: null } },
    'cache-default': { metered: 2, cache_hits: 1, omitted_write_counters: 1 } },
  gates: { complete_confirm: false, verdict: 'INCONCLUSIVE' } });
  for (const [probe, cost, repeat] of report.cache_probes.map((probe, i) =>
    [probe, [0.004875, 0.0019566, 0.009750, 0.0039132][i], i % 2 === 1])) {
    expect(probe).toMatchObject({ exact: true, state: 'completed', above_prompt_threshold: true,
      route: { model: repeat ? DATED_HYDROGEN : HYDROGEN, provider: PROVIDER, evidence: 'service_tier' },
      usage: { write_tokens: repeat ? null : 0, cached_tokens: repeat ? 4096 : 0 } });
    expect(probe.observed_usd).toBeCloseTo(cost, 12);
  }
  expect((await sibling(directory, 'report')).budget.phase_accounted_usd).toBeCloseTo(0.0204948, 8);
  const noMore = vi.fn();
  const settled = journalText(directory);
  expect(await live(directory, 'cache-default', noMore)).toMatchObject({ stop: null });
  expect(journalText(directory)).toBe(settled);
  const original = journalText(interrupted);
  expect(await live(interrupted, 'cache-flex', noMore)).toMatchObject({ stop: 'interrupted_cache_pair',
    stages: { 'cache-flex': { attempted: 1, metered: 1 } } });
  expect(journalText(interrupted)).toBe(original);
  expect(noMore).not.toHaveBeenCalled();
});

it.each([
  { fault: 'wrong tariff', reason: 'incorrect_cache_control', status: 'failed', meter: { values: [0] } },
  { fault: 'HTTP 403', reason: 'http_or_api_error', status: 'ambiguous' },
  { fault: 'nonzero write', reason: 'billing_unconfirmed', status: 'ambiguous', meter: { written: 1 } },
  { fault: 'omitted write and total', reason: 'billing_unconfirmed', status: 'ambiguous',
    meter: { written: null, includeTotal: false } },
])('seals the default pair on $fault, including after restart', async ({ reason, status, meter }) => {
  const directory = newLedger();
  const completion = studioResponses();
  const errorMessage = 'synthetic-private-upstream-detail';
  const send = vi.fn((wire) => meter ? completion(JSON.parse(wire), { values: [5298], input: 6400, ...meter })
    : Response.json({ error: { code: 403, message: errorMessage } }, { status: 403 }));
  const stopped = await live(directory, 'cache-default', send);
  const [, reserve, result] = rows(directory);
  expect(stopped).toMatchObject({ stop: reason, stages: { 'cache-default': { attempted: 1, unsent: 1 } } });
  expect(send.mock.calls.map(([, id]) => id)).toEqual(['cache-default/fresh']);
  expect(result).toMatchObject({ status, reason });
  if (!meter) expect(result).toMatchObject({ http_status: 403, error_code: 403, observed_usd: null });
  const previous = journalText(directory);
  expect(previous).not.toContain(errorMessage);
  const expectedDebit = status === 'failed' ? 0.009750 : reserve.reserve_nusd / NUSD_PER_USD;
  expect(stopped.budget.accounted_usd).toBeCloseTo(expectedDebit, 9);
  expect(await live(directory, 'cache-default', send)).toMatchObject({ stop: 'stratum_sealed',
    budget: { accounted_usd: stopped.budget.accounted_usd } });
  expect(send).toHaveBeenCalledTimes(1);
  expect(journalText(directory)).toBe(previous);
});

it('carries a confirmed reservation-bound breach into the phase and stops dispatch in the other tier', async () => {
  const directory = newLedger();
  const completion = studioResponses();
  const send = vi.fn((wire) => {
    const body = JSON.parse(wire);
    return completion(body, { values: [2451], input: 6400, output: body.max_tokens + 1 });
  });
  const stopped = await live(directory, 'cache-flex', send);
  const [, reserve, result] = rows(directory);
  const held = reserve.reserve_nusd / NUSD_PER_USD;
  expect(result).toMatchObject({ status: 'policy_stop', reason: 'reservation_bound_exceeded' });
  expect(stopped).toMatchObject({ stop: 'reservation_bound_exceeded',
    budget: { accounted_usd: held, prior_bound_exceeded: true } });

  const previous = journalText(directory);
  expect(await sibling(directory, 'report')).toMatchObject({ budget: {
    phase_accounted_usd: held, prior_bound_exceeded: true } });
  expect(await live(directory, 'cache-default', send)).toMatchObject({ stop: 'prior_billing_bound_exceeded',
    stages: { 'cache-default': { attempted: 0 } } });
  expect(send).toHaveBeenCalledTimes(1);
  expect(journalText(directory)).toBe(previous);
});

it.each([false, true])('counts complete confirm by independent chat with inventions=%s', async (inventions) => {
  const directory = newLedger();
  const completion = studioResponses();
  const posts = new Map();
  const send = vi.fn((wire, id) => {
    const body = JSON.parse(wire);
    posts.set(id, body);
    const [, kind, arm] = id.split('/');
    const values = kind === 'compound' || kind === 'partial' ? [null, null] : [null];
    if (inventions && arm === 'Selective' && kind === 'absent') values[0] = 0;
    return completion(body, { values });
  });
  await live(directory, 'confirm', send);

  const report = await runW4({ directory, mode: 'report' });
  expect(send).toHaveBeenCalledTimes(256);
  expect(report).toMatchObject({ stages: { confirm: { attempted: 256, unsent: 0, metered: 256 } }, gates: {
    complete_confirm: true, verdict: inventions ? 'NO-GO' : 'INCONCLUSIVE',
    w5_admission: 'not_admitted_by_w4_evidence', all_comparison_attempts_cold: true }, arms: {
    Selective: { solved: inventions ? 0 : 16, exact_itt_planned: inventions ? 0 : 1 / 4,
      absence_risk: { chats_with_both_attempts: 16, events: inventions ? 16 : 0, unknown: 0 } },
    'Text-C2': { solved: 16 }, 'BM25-top3': { solved: 16 },
  } });
  for (const comparison of Object.values(report.selective_vs)) {
    expect(comparison).toMatchObject({ matched_attempts: 64, full_chats: 16,
      exact_delta_cluster: { n: 16, mean: inventions ? -1 / 4 : 0 } });
  }
  expect(report.arms['Text-C2'].usd_per_solved).toBeCloseTo(0.001020, 12);
  const risk = report.gates.checks.find(({ metric }) => metric === 'absent_risk');
  if (inventions) {
    expect(report.arms.Selective.usd_per_solved).toBeNull();
    expect(risk).toMatchObject({ status: 'NO-GO', failure_side: 'lower' });
    expect(risk.failure_bound).toBeGreaterThan(0.05);
  } else {
    expect(report.arms.Selective.absence_risk.worst_case_upper_95).toBeCloseTo(0.17075, 5);

    const atlas = 'Ручная прошивка атласа';
    const binding = '2841';
    const single = (arm) => posts.get(`c01/single/${arm}`);
    const full = single('Text-C2');
    const selected = single('Selective');
    const control = single('No-context');
    expectRestrictedRoute(selected, 'flex');
    for (const arm of [selected, single('BM25-top3'), control]) {
      expect(arm.messages.slice(1)).toEqual(full.messages.slice(1));
      expect(arm.response_format).toEqual(full.response_format);
    }
    expect(selected.messages[0].content).toContain(atlas);
    expect(control.messages[0].content).not.toContain(atlas);
    expect(JSON.stringify(control)).not.toContain(binding);
    expect(JSON.stringify(selected)).not.toContain('c01/single/Selective');
    const candidates = [...posts].filter(([id]) => id.endsWith('/Selective'));
    const zero = candidates.find(([id, body]) => body.messages[0].content === posts.get(id.replace(/Selective$/u, 'No-context')).messages[0].content);
    const expanded = candidates.find(([id, body]) => body.messages[0].content === posts.get(id.replace(/Selective$/u, 'Text-C2')).messages[0].content);
    expect(zero).toBeDefined();
    expect(expanded).toBeDefined();
  }
});

it('sends exactly the frozen confirm requests with independent 10k prefixes and reports both series separately', async () => {
  const directory = newLedger();
  const historicalPlan = await runW4({ directory, mode: 'dry-run', schedule: true });
  expect(historicalPlan.plan_sha256).toBe('4c552c84c647a86aef35dc17062d05b1ba815201394c512ce5a5e4ee953b751f');
  const confirm = historicalPlan.schedule.filter(({ stage }) => stage === 'confirm');
  const oldLength = 'c01/single/Selective';
  const oldSuccess = 'c01/single/Text-C2';
  const completion = studioResponses();
  const original = await live(directory, 'confirm', (wire, id) => {
    if (!id.includes('/single/')) return new Response(null, { status: 503 });
    const meter = id === oldLength ? { finish: 'length', output: 320, content: '{' }
      : { values: id === oldSuccess ? [2841] : [null] };
    return completion(JSON.parse(wire), meter);
  });
  const originalText = journalText(directory);

  const repeatLength = 'c01/compound/Selective';
  const selectiveTail = new Map([
    [oldLength, { values: [2841], output: 400, reasoning: 300 }],
    ['c02/single/Selective', { output: 800, reasoning: 500 }],
    ['c03/single/Selective', { output: 1200, reasoning: 700 }],
    ['c04/single/Selective', { output: 1600, reasoning: 900 }],
    [repeatLength, { finish: 'length', output: 10_000, reasoning: 9800, content: '{' }],
  ]);
  const send = vi.fn((wire, id) => {
    const [, kind] = id.split('/');
    const refusals = kind === 'compound' || kind === 'partial' ? [null, null] : [null];
    return completion(JSON.parse(wire), { values: refusals, ...selectiveTail.get(id) });
  });
  expect((await repeatLive(directory, send)).stop).toBeNull();
  expect(send).toHaveBeenCalledTimes(256);
  expect(send.mock.calls.map(([, id]) => id)).toEqual(confirm.map(({ id }) => id));

  const markers = new Set();
  for (const [i, [wire]] of send.mock.calls.entries()) {
    const body = JSON.parse(wire);
    const [system, ...rest] = body.messages;
    const marker = system.content.match(/^\[?([0-9a-f]{16})\]?\n/u);
    expect(body.max_tokens).toBe(10_000);
    expect(marker?.[1]).toBeDefined();
    markers.add(marker[1]);
    // * Only the cap and opaque first line can differ from the published historical wire.
    const historicalBody = { ...body, max_tokens: 320,
      messages: [{ ...system, content: system.content.slice(marker[0].length) }, ...rest] };
    expect(createHash('sha256').update(JSON.stringify(historicalBody)).digest('hex')).toBe(confirm[i].wire_sha256);
  }
  expect(markers.size).toBe(256);
  expect(journalText(directory)).toBe(originalText);

  const report = await runW4({ directory, mode: 'report', repeat10k: true });
  expect(report).toMatchObject({ wave: 'w4.text-10k', matrix_status: 'confirmed', unsent_ids: [], cache_probes: [],
    stages: { confirm: { attempted: 256, metered: 256, length: 1 } },
    gates: { complete_confirm: true, all_comparison_attempts_cold: true, preproduction: { status: 'unmeasured' } },
    historical_confirm: { wave: 'w4.text', max_tokens: 320, totals: { attempted: 5, metered: 4, length: 1 },
      gates: { complete_confirm: false, verdict: 'INCONCLUSIVE' } },
    descriptive_repeat_vs_320: {
      previous_length: { n: 1, by_outcome: { exact: [oldLength] } },
      by_arm: { Selective: { matched_attempts: 1, gained: [oldLength] }, 'Text-C2': { lost: [oldSuccess] } },
    } });
  expect(report.gates.checks).toHaveLength(7);
  for (const { attempts, verified_cold, cache_hits } of Object.values(report.arms)) {
    expect([attempts, verified_cold, cache_hits]).toEqual([64, 64, 0]);
  }
  // * Among 64 attempts, p95 is 85% of the way from the fifth-largest sample to the fourth-largest.
  expect(report.arms.Selective).toMatchObject({ solved: 17, truncations: 1, exact_itt_planned: 17 / 64,
    completion_tokens: { n: 64, max: 10_000 }, reasoning_tokens: { n: 64, max: 9800 } });
  expect(report.arms.Selective.completion_tokens.p95).toBeCloseTo(740, 9);
  expect(report.arms.Selective.reasoning_tokens.p95).toBeCloseTo(470, 9);
  expect(report.arms.Selective.usd_per_solved).toBeCloseTo(0.068445 / 17, 12);
  for (const baseline of ['Text-C2', 'BM25-top3']) {
    expect(report.selective_vs[baseline]).toMatchObject({ matched_attempts: 64, full_chats: 16,
      exact_delta_cluster: { n: 16, mean: 1 / 64 }, by_kind_newcombe: { single: { gained: 1, lost: 0 } } });
    expect(report.gates.checks).toContainEqual(expect.objectContaining({ metric: 'exact_delta', baseline, limit: -0.03 }));
  }
  const originalReplayed = await runW4({ directory, mode: 'report' });
  expect(originalReplayed.stages.confirm).toEqual(original.stages.confirm);
  expect(originalReplayed.budget.accounted_usd).toBe(original.budget.accounted_usd);
  expect(report.budget.phase_accounted_usd).toBeCloseTo(original.budget.accounted_usd + report.budget.accounted_usd, 9);
});

it('admits a 10k slot when the whole matrix cannot fit and stops before the next unaffordable reservation', async () => {
  const directory = newLedger();
  const preview = await runW4({ directory, mode: 'dry-run', repeat10k: true });
  expect(preview.budget).toMatchObject({ cap_usd: 3, w64_reserved_usd: 0.30, phase_available_usd: 39.70,
    all_remaining_fit: false, next_reservation_fits: true });
  const completion = studioResponses();
  const send = vi.fn((wire) => completion(JSON.parse(wire), {
    output: 10_000, reasoning: 9800, finish: 'length', content: '{',
  }));

  // * At $0.03768 per attempt, the $0.06096 after 78 covers one more reserve, and $0.02328 after 79 cannot.
  const report = await repeatLive(directory, send);
  expect(report).toMatchObject({ stop: 'insufficient_unreserved_budget', matrix_status: 'partial',
    stages: { confirm: { attempted: 79, metered: 79, length: 79, unsent: 177, pending: [] } },
    gates: { complete_confirm: false, verdict: 'INCONCLUSIVE', checks: [], all_comparison_attempts_cold: null },
    budget: { next_reservation_fits: false } });
  expect(report.unsent_ids).toHaveLength(177);
  expect(report.budget.accounted_usd).toBeCloseTo(2.97672, 9);
  expect(send).toHaveBeenCalledTimes(79);
  const settled = journalText(directory, true);
  expect(await repeatLive(directory, send)).toMatchObject({ stop: 'insufficient_unreserved_budget',
    budget: { accounted_usd: report.budget.accounted_usd } });
  expect(send).toHaveBeenCalledTimes(79);
  expect(journalText(directory, true)).toBe(settled);
});

it('records the repeat reserve before dispatch and seals pending or unconfirmed tier results across restart', async () => {
  const directory = newLedger();
  const interrupted = newLedger();
  const settledOnly = newLedger();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const control = 'c01/single/No-context';
  const completion = studioResponses();
  const withoutTier = (wire) => completion(JSON.parse(wire), { includeTier: false });
  const send = vi.fn(async (wire, id) => {
    if (id !== control) return completion(JSON.parse(wire), { values: [2841], output: 24 });
    started.resolve(wire);
    await release.promise;
    // * A priced response with no explicit service_tier cannot establish the flex route.
    return withoutTier(wire);
  });
  const otherWriter = vi.fn();
  const running = repeatLive(directory, send);
  let reserve;
  let stopped;
  try {
    const wire = await Promise.race([started.promise, running.then(() => { throw new Error('Expected the cold control POST'); })]);
    reserve = rows(directory, true).at(-1);
    expect(reserve).toMatchObject({ event: 'reserve', wave: 'w4.text-10k', id: control,
      wire_sha256: createHash('sha256').update(wire).digest('hex'), completion_bound: 10_000 });
    const messageBytes = JSON.parse(wire).messages.reduce((total, { content }) => total + Buffer.byteLength(content), 0);
    expect(reserve.prompt_bound).toBeGreaterThanOrEqual(messageBytes);
    expect(reserve.reserve_nusd).toBe(37_500_000 + reserve.prompt_bound * (750 + 42));
    const prefix = journalText(directory, true);
    writeFileSync(journal(interrupted, true), prefix);
    const verified = prefix.slice(0, prefix.lastIndexOf('\n', prefix.length - 2) + 1);
    writeFileSync(journal(settledOnly, true), verified);
    await expect(sibling(directory, 'live', otherWriter)).rejects.toThrow(/\bEADDRINUSE\b/u);
  } finally {
    release.resolve();
    stopped = await running;
  }

  const held = reserve.reserve_nusd / NUSD_PER_USD;
  expect(stopped).toMatchObject({ stop: 'route_unconfirmed', matrix_status: 'sealed',
    stages: { confirm: { stop_id: control, attempted: 4, metered: 3, unsent: 252, held_unconfirmed_usd: held } },
    arms: { 'No-context': { unknown_cache: 1, verified_cold: 0, pending_reservations: 0 } },
    gates: { complete_confirm: false, verdict: 'INCONCLUSIVE', all_comparison_attempts_cold: null } });
  expect(stopped.budget.accounted_usd).toBeCloseTo(held + 3 * 0.000270, 9);
  for (const fixture of [directory, interrupted]) {
    const before = journalText(fixture, true);
    expect(await repeatLive(fixture, otherWriter)).toMatchObject({ stop: 'stratum_sealed',
      budget: { accounted_usd: stopped.budget.accounted_usd }, stages: { confirm: { stop_id: control,
        pending: fixture === interrupted ? [control] : [], held_unconfirmed_usd: held } } });
    expect((await sibling(fixture, 'report')).budget.phase_accounted_usd).toBe(stopped.budget.accounted_usd);
    expect(journalText(fixture, true)).toBe(before);
  }
  expect(send).toHaveBeenCalledTimes(4);
  expect(otherWriter).not.toHaveBeenCalled();

  const verified = journalText(settledOnly, true);
  const resume = vi.fn(withoutTier);
  expect(await repeatLive(settledOnly, resume)).toMatchObject({ stop: 'route_unconfirmed',
    stages: { confirm: { attempted: 4, stop_id: control } } });
  expect(resume.mock.calls.map(([, id]) => id)).toEqual([control]);
  expect(journalText(settledOnly, true).startsWith(verified)).toBe(true);
});
