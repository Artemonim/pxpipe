import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { runW1 } from './w1-runner.mjs';

const MINUTE = 60_000;
const HYDROGEN = 'google/gemini-4-hydrogen';
const TTL_REPEAT = 'w1.0-10k';
const WIRE_RATES = {
  flex: { provider: 'google-ai-studio/flex', prompt: 0.75, completion: 3.75, cached: 0.0375 },
  default: { provider: 'google-ai-studio', prompt: 1.50, completion: 7.50, cached: 0.075 },
};
const directories = [];

afterEach(() => {
  for (const { directory, journalPath } of directories.splice(0)) {
    rmSync(journalPath, { force: true });
    rmSync(join(directory, 'raw-w1-0.jsonl'), { force: true });
    rmdirSync(directory);
  }
});

function newExperiment(wave = 'w1.0') {
  const directory = mkdtempSync(join(tmpdir(), 'pxpipe-w1-contract-'));
  const journalPath = join(directory, `raw-${wave.replace('.', '-')}.jsonl`);
  directories.push({ directory, journalPath });
  let time = 1_000_000;
  return {
    wave,
    directory,
    journalPath,
    now: () => time,
    sleep: async (ms) => { time += ms; },
    elapse: (ms) => { time += ms; },
  };
}

function readRows(journalPath) {
  return readFileSync(journalPath, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
}

// * Uses the normalized response shape from research-contract.test.mjs and the rates in research report §W0.1.
function completion(tier, {
  echoedTier = tier, provider = 'Google AI Studio', billedTier = tier,
  promptTokens = 4500, cachedTokens = 0, completionTokens = 20, reasoningTokens = 12,
  finishReason = 'stop', message = { role: 'assistant', content: '{"ok":true}' }, observedUsd,
} = {}) {
  const rates = WIRE_RATES[billedTier];
  const cached = cachedTokens ?? 0;
  const cost = observedUsd ?? (
    (promptTokens - cached) * rates.prompt + cached * rates.cached + completionTokens * rates.completion
  ) / 1_000_000;
  return Response.json({
    model: HYDROGEN,
    provider,
    service_tier: echoedTier,
    choices: [{ message, finish_reason: finishReason }],
    usage: {
      prompt_tokens: promptTokens,
      prompt_tokens_details: { cached_tokens: cachedTokens ?? undefined, cache_write_tokens: 0 },
      completion_tokens: completionTokens,
      completion_tokens_details: { reasoning_tokens: reasoningTokens },
      cost,
    },
  });
}

it('estimates the entire W1.0 wave within its hard cap without sending or creating a journal', async () => {
  const experiment = newExperiment();
  const send = vi.fn();
  const preview = await runW1({ ...experiment, mode: 'dry-run', send });

  expect(preview.requests).toHaveLength(24);
  expect(preview.full_price_reservations_usd).toBeGreaterThan(0);
  expect(preview.full_price_reservations_usd).toBeLessThanOrEqual(0.25);
  expect(preview.budget).toMatchObject({ wave_accounted_usd: 0, reserved_w64_usd: 0.30 });
  expect(send).not.toHaveBeenCalled();
  expect(readdirSync(experiment.directory)).toEqual([]);
});

it('runs independent warm and probe pairs and reports measured TTL, routing and cache evidence from the journal', async () => {
  const experiment = newExperiment();
  const calls = new Map();
  const responses = {
    'ttl-30-text-flex.probe': { cachedTokens: 4096, provider: 'Google AI Studio Flex' },
    'ttl-30-text-default.probe': { cachedTokens: 4096, echoedTier: null },
    'ttl-10-text-default.probe': { echoedTier: null, billedTier: 'flex' },
    'ttl-10-vp8l-flex.probe': { cachedTokens: null },
    'ttl-10-vp8l-default.probe': { promptTokens: 4095 },
    'topk-stable.probe': {
      cachedTokens: 4096, completionTokens: 256, reasoningTokens: 220, finishReason: 'length',
      message: { role: 'assistant', content: '{"ok"' },
    },
    'topk-tools.probe': {
      cachedTokens: 4096, finishReason: 'tool_calls',
      message: { role: 'assistant', content: null, tool_calls: [
        { id: 'call_catalog', type: 'function', function: { name: 'read_catalog', arguments: '{}' } },
      ] },
    },
  };
  const send = vi.fn(async (wire, id) => {
    const body = JSON.parse(wire);
    const sentAt = experiment.now();
    experiment.elapse(37);
    calls.set(createHash('sha256').update(wire).digest('hex'), { body, sentAt, responseAt: experiment.now() });
    return completion(body.service_tier, responses[id]);
  });
  const result = await runW1({ ...experiment, mode: 'live', send });

  expect(result.stop).toBeNull();
  expect(send).toHaveBeenCalledTimes(24);
  expect(calls.size).toBe(24);
  const ttl = result.pairs.filter((pair) => pair.kind === 'ttl');
  const expectedTtl = [10, 30].flatMap((minutes) => ['text', 'vp8l'].flatMap((carrier) =>
    ['flex', 'default'].map((tier) => `${minutes}/${carrier}/${tier}`)));
  expect(ttl.map((pair) => `${pair.target_delay_ms / MINUTE}/${pair.carrier}/${pair.tier}`).sort())
    .toEqual(expectedTtl.sort());
  expect(result.pairs.filter((pair) => pair.kind === 'topk').map((pair) => pair.variant).sort())
    .toEqual(['capabilities', 'json_schema', 'stable', 'tools']);

  const stable = result.pairs.find((pair) => pair.variant === 'stable');
  const stableWarmTail = calls.get(stable.warm.wire_sha256).body.messages.at(-1);
  const stableProbeTail = calls.get(stable.probe.wire_sha256).body.messages.at(-1);
  const anchors = new Set();
  for (const pair of result.pairs) {
    const warm = calls.get(pair.warm.wire_sha256);
    const probe = calls.get(pair.probe.wire_sha256);
    const [warmSystem, ...warmAnchor] = warm.body.messages.slice(0, -1);
    const [probeSystem, ...probeAnchor] = probe.body.messages.slice(0, -1);
    const warmTail = warm.body.messages.at(-1);
    const probeTail = probe.body.messages.at(-1);
    anchors.add(JSON.stringify(warmAnchor));
    expect(warmAnchor.some((message) => message.role === 'user')).toBe(true);
    expect(probeAnchor).toEqual(warmAnchor);
    if (pair.variant === 'capabilities') {
      expect(warmSystem.role).toBe('system');
      expect(probeSystem.role).toBe('system');
      expect(probeSystem.content).not.toBe(warmSystem.content);
      expect(warmTail).toEqual(stableWarmTail);
      expect(probeTail).toEqual(stableProbeTail);
    } else {
      expect(probeSystem).toEqual(warmSystem);
    }
    expect(probeTail).not.toEqual(warmTail);

    for (const { body } of [warm, probe]) {
      const rates = WIRE_RATES[pair.tier];
      expect(body).toMatchObject({
        model: HYDROGEN, service_tier: pair.tier,
        provider: {
          only: [rates.provider], allow_fallbacks: false, require_parameters: true,
          max_price: { prompt: rates.prompt, completion: rates.completion },
        },
      });
      const userContent = body.messages.find((message) => message.role === 'user').content;
      if (pair.carrier === 'vp8l') {
        const images = userContent.filter((part) => part.type === 'image_url');
        expect(images.length).toBeGreaterThan(0);
        for (const image of images) {
          const [mime, base64] = image.image_url.url.split(',');
          expect(mime).toBe('data:image/webp;base64');
          expect(Buffer.from(base64, 'base64').toString('ascii', 12, 16)).toBe('VP8L');
        }
      } else {
        expect(typeof userContent).toBe('string');
      }
    }
    if (pair.variant === 'json_schema') {
      expect(warm.body.response_format.type).toBe('json_schema');
      expect(probe.body.response_format.type).toBe('json_schema');
      expect(probe.body.response_format).not.toEqual(warm.body.response_format);
    }
    if (pair.variant === 'tools') {
      expect(warm.body.tools).not.toEqual(probe.body.tools);
      expect(warm.body.tool_choice).toBe('none');
      expect(probe.body.tool_choice).toBe('none');
    }
    if (pair.kind === 'ttl') {
      expect(probe.sentAt - warm.responseAt).toBe(pair.target_delay_ms);
      expect(pair.actual_delay_ms).toBe(probe.sentAt - warm.responseAt);
    }
  }
  expect(anchors.size).toBe(12);

  const pairs = new Map(result.pairs.map((pair) => [pair.pair, pair]));
  expect(pairs.get('ttl-30-text-flex')).toMatchObject({ observed_n: 1, hits: 1 });
  expect(pairs.get('ttl-30-text-default')).toMatchObject({
    observed_n: 1, hits: 1, probe: { route: { tier: null, evidence: 'metered_default_rate' } },
  });
  expect(pairs.get('ttl-10-text-default')).toMatchObject({
    observed_n: 0, hit_rate: null, probe: { status: 'unverified' },
  });
  expect(pairs.get('ttl-10-vp8l-flex')).toMatchObject({ observed_n: 0, hit_rate: null, probe: { cache: 'unknown' } });
  expect(pairs.get('ttl-10-vp8l-default')).toMatchObject({ observed_n: 0, hit_rate: null });
  expect(pairs.get('ttl-30-vp8l-default')).toMatchObject({ observed_n: 1, hits: 0, hit_rate: 0 });
  expect(pairs.get('topk-stable')).toMatchObject({ observed_n: 1, hits: 1, probe: { outcome: 'truncated' } });
  expect(pairs.get('topk-tools')).toMatchObject({
    observed_n: 0, hit_rate: null, probe: { status: 'failed', outcome: 'tool_call' },
  });
  expect(result.decision_30m_70pct).toMatchObject({ verdict: 'INCONCLUSIVE', threshold: 0.70 });

  const beforeReport = readFileSync(experiment.journalPath);
  const report = await runW1({ ...experiment, mode: 'report', send });
  expect(report.pairs).toEqual(result.pairs);
  expect(report.budget).toEqual(result.budget);
  expect(send).toHaveBeenCalledTimes(24);
  expect(readFileSync(experiment.journalPath)).toEqual(beforeReport);
});

it('permits one writer and leaves a lost or interrupted request reserved without resending it', async () => {
  const experiment = newExperiment();
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const pendingRun = runW1({
    ...experiment,
    mode: 'live',
    send: async (_wire, id) => {
      started.resolve({ id, journalBytes: readFileSync(experiment.journalPath) });
      await finish.promise;
      throw new TypeError('Synthetic fetch interruption');
    },
  });
  let inFlight;
  let stopped;
  const denied = vi.fn(async () => Response.json({ error: { code: 403, message: 'Synthetic denial' } }, { status: 403 }));
  try {
    inFlight = await Promise.race([started.promise, pendingRun.then(() => {
      throw new Error('Expected a request to be in flight');
    })]);
    const reserve = readRows(experiment.journalPath).at(-1);
    expect(reserve).toMatchObject({ event: 'reserve', id: inFlight.id });
    await expect(runW1({ ...experiment, mode: 'live', send: denied })).rejects.toThrow(/\bEADDRINUSE\b/);
    expect(denied).not.toHaveBeenCalled();
  } finally {
    finish.resolve();
    stopped = await pendingRun;
  }
  const [reserve, result] = readRows(experiment.journalPath).slice(-2);
  const reservedUsd = reserve.reserve_nusd / 1_000_000_000;
  expect(result).toMatchObject({ event: 'result', id: inFlight.id, status: 'ambiguous', reason: 'transport' });
  expect(stopped.reserved).toBe(1);
  expect(stopped.budget).toMatchObject({ wave_accounted_usd: reservedUsd, observed_usd: null });

  // * The bytes visible at dispatch reproduce the journal after termination before the result is recorded.
  writeFileSync(experiment.journalPath, inFlight.journalBytes);
  const beforeResume = await runW1({ ...experiment, mode: 'report' });
  expect(beforeResume.pairs.find((pair) => pair.warm.reason === 'unresolved_reservation')).toMatchObject({
    warm: { status: 'ambiguous', reserved_usd: reservedUsd }, probe: { status: 'unstarted' },
  });
  const resumed = await runW1({ ...experiment, mode: 'live', send: denied });
  expect(denied).toHaveBeenCalledTimes(1);
  expect(denied.mock.calls[0][1]).not.toBe(inFlight.id);
  const reservations = readRows(experiment.journalPath).filter((row) => row.event === 'reserve');
  expect(reservations.map((row) => row.id)).toEqual([inFlight.id, denied.mock.calls[0][1]]);
  expect(readRows(experiment.journalPath).at(-1)).toMatchObject({
    event: 'result', status: 'policy_stop', reason: 'request_denied', http_status: 403,
  });
  expect(resumed.budget.wave_accounted_usd).toBeGreaterThan(reservedUsd);
});

it('records a charge beyond its reservation and blocks further dispatch after restart', async () => {
  const experiment = newExperiment();
  const providerBill = 0.03;
  const send = vi.fn(async (wire) => completion(JSON.parse(wire).service_tier, { observedUsd: providerBill }));
  const halted = await runW1({ ...experiment, mode: 'live', send });
  const rows = readRows(experiment.journalPath);

  expect(send).toHaveBeenCalledTimes(1);
  expect(rows.at(-1)).toMatchObject({
    event: 'result', status: 'policy_stop', reason: 'reservation_bound_exceeded', observed_usd: providerBill,
  });
  expect(halted.budget).toMatchObject({ wave_accounted_usd: providerBill, prior_bound_exceeded: true });
  const resume = await runW1({ ...experiment, mode: 'live', send });
  expect(resume.stop).toBe('prior_billing_bound_exceeded');
  expect(send).toHaveBeenCalledTimes(1);
  expect(readRows(experiment.journalPath)).toEqual(rows);
});

it('resumes a fresh default text TTL pair from the verified warm response time', async () => {
  const experiment = newExperiment(TTL_REPEAT);
  const historicalPath = join(experiment.directory, 'raw-w1-0.jsonl');
  const historicalBytes = readFileSync(new URL('./raw-w1-0.jsonl', import.meta.url));
  writeFileSync(historicalPath, historicalBytes);
  const historicalRows = readRows(historicalPath);
  const oldWarm = historicalRows.find((row) => row.event === 'reserve'
    && row.carrier === 'text' && row.tier === 'default' && row.minutes === 30 && row.role === 'warm');
  const calls = [];
  const send = async (wire, id) => {
    calls.push({ id, body: JSON.parse(wire), sentAt: experiment.now() });
    experiment.elapse(37);
    return completion('default', { cachedTokens: calls.length === 1 ? 0 : 4096 });
  };
  const interrupted = new Error('Synthetic interruption during the cache wait');
  await expect(runW1({ ...experiment, mode: 'live', send, sleep: async () => { throw interrupted; } }))
    .rejects.toBe(interrupted);
  expect(calls).toHaveLength(1);
  const warmResult = readRows(experiment.journalPath).at(-1);
  expect(warmResult).toMatchObject({ event: 'result', status: 'completed', route: { verification: 'verified' } });

  experiment.elapse(5 * MINUTE);
  await runW1({ ...experiment, mode: 'live', send });
  const report = await runW1({ ...experiment, mode: 'report' });
  expect(calls).toHaveLength(2);
  const [warm, probe] = calls;
  expect(new Set(calls.map(({ id }) => id)).size).toBe(2);
  const historicalIds = new Set(historicalRows.map(({ id }) => id));
  expect(calls.every(({ id }) => !historicalIds.has(id))).toBe(true);
  const [newWarm] = readRows(experiment.journalPath).filter(({ event }) => event === 'reserve');
  expect(newWarm.shared_anchor_sha256).not.toBe(oldWarm.shared_anchor_sha256);
  expect(warm.body.messages.slice(0, -1)).toEqual(probe.body.messages.slice(0, -1));
  expect(warm.body.messages.at(-1)).not.toEqual(probe.body.messages.at(-1));
  for (const { body } of calls) {
    expect(body).toMatchObject({ max_tokens: 10_000, service_tier: 'default', model: HYDROGEN });
    expect(body.messages.every(({ content }) => typeof content === 'string')).toBe(true);
  }
  expect(probe.sentAt - warmResult.at).toBe(1_800_000);
  expect(report).toMatchObject({ planned: 2, reserved: 2, pairs: [{ observed_n: 1, hits: 1, actual_delay_ms: 1_800_000 }],
    decision_30m_70pct: { verdict: 'INCONCLUSIVE' }, comparison: { legacy: { pairs: [{ observed_n: 0 }] } } });
  expect(readFileSync(historicalPath)).toEqual(historicalBytes);
});

it('never schedules a 30-minute probe from a warm response without verified route evidence', async () => {
  const experiment = newExperiment(TTL_REPEAT);
  const send = vi.fn(async () => completion('default', { echoedTier: null, billedTier: 'flex' }));
  await runW1({ ...experiment, mode: 'live', send });
  const afterWarm = readFileSync(experiment.journalPath);

  experiment.elapse(30 * MINUTE);
  const resumed = await runW1({ ...experiment, mode: 'live', send });
  expect(send).toHaveBeenCalledTimes(1);
  expect(resumed).toMatchObject({ planned: 2, reserved: 1, pairs: [{ observed_n: 0, hit_rate: null,
    warm: { status: 'unverified', reason: 'missing_route_evidence' }, probe: { status: 'unstarted' } }] });
  expect(readFileSync(experiment.journalPath)).toEqual(afterWarm);
});

it.each([
  ['w1.1-10k', 24, 12],
  ['w1.2-10k', 6, 6],
])('previews the full paired matrix for %s with the revised output ceiling', async (wave, fixtures, arms) => {
  const experiment = newExperiment(wave);
  const send = vi.fn();
  const { requests } = await runW1({ ...experiment, mode: 'dry-run', send });
  const byFixture = Map.groupBy(requests, ({ fixture }) => fixture);
  expect(byFixture.size).toBe(fixtures);
  expect(new Set(requests.map(({ id }) => id)).size).toBe(fixtures * arms);
  for (const cells of byFixture.values()) {
    expect(cells).toHaveLength(arms);
    expect(new Set(cells.map(({ arm }) => arm)).size).toBe(arms);
    expect(cells.map(({ audit }) => audit.completion_bound)).toEqual(Array(arms).fill(10_000));
    if (wave === 'w1.1-10k') expect(cells.filter(({ arm }) => arm === 'no_context')).toHaveLength(1);
  }
  expect(send).not.toHaveBeenCalled();
  expect(readdirSync(experiment.directory)).toEqual([]);
});
