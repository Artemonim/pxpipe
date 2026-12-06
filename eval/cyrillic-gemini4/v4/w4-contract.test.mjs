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

const journal = (directory) => join(directory, 'raw-w4-text.jsonl');
const journalText = (directory) => readFileSync(journal(directory), 'utf8');
const rows = (directory) => journalText(directory).trimEnd().split('\n').map((line) => JSON.parse(line));

// * The captured public catalog records the data object inside OpenRouter's response envelope.
const approvedCatalog = () => ({ data: structuredClone(endpoints) });
const live = (directory, stage, send, catalog = approvedCatalog) =>
  runW4({ mode: 'live', stage, directory, send, catalog, now: () => NOW });
const sibling = (directory, mode, send) =>
  runW1({ wave: 'w1.0', mode, journalPath: join(directory, 'raw-w1-0.jsonl'), send });

// * OpenRouter meters completion inclusive of reasoning. W3.3 records the same tier and usage components.
function studioResponses() {
  let serial = 0;
  return (body, {
    values = [null], input = 240, output = 20, cached = 0, written = 0, includeTotal = true,
    model = HYDROGEN, finish = 'stop', content = JSON.stringify({ values }),
  } = {}) => {
    const tier = body.service_tier;
    const factor = tier === 'default' ? 2 : 1;
    const inputCost = factor * ((input - cached) * 750 + cached * 37.5);
    const outputCost = factor * output * 3_750;
    return Response.json({ id: `gen-${NOW}-${String(++serial).padStart(3, '0')}`, model,
      provider: PROVIDER, service_tier: tier, choices: [{ finish_reason: finish, message: { role: 'assistant', content } }],
      usage: { prompt_tokens: input, completion_tokens: output, ...(includeTotal ? { total_tokens: input + output } : {}),
        prompt_tokens_details: { cached_tokens: cached, ...(written === null ? {} : { cache_write_tokens: written }) },
        completion_tokens_details: { reasoning_tokens: 12 }, cost: (inputCost + outputCost) / NUSD_PER_USD,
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
