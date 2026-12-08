import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WAVE as CACHE_WAVE,
  buildMessages,
  buildPlan,
  pilotOutcome,
  runLive,
  summarizeV2,
} from './w1-cache.mjs';
import { createJournal, withJournalLock } from './journal-v5.mjs';
import { renderW1Report } from './w1-report.mjs';

const PROTOCOL = 'V5-W1.1-C';
const MODEL = 'google/gemini-4-hydrogen';
const JOURNAL_NAME = 'raw-w1-3-v2.jsonl';
const BASE_TIME = Date.parse('2026-12-08T00:00:00Z');
const LIVE_TIME = Date.parse('2026-12-08T12:00:00Z');
const SYNTHETIC_USER_ID = 'synthetic-user-id-not-for-wire-archive';
const PACING_KEYS = ['V5_PACING_MIN_INTERVAL_MS', 'V5_PACING_TPM_LIMIT'];
const originalPacing = Object.fromEntries(PACING_KEYS.map((key) => [key, process.env[key]]));
const temporaryDirectories = new Set();

function scratchDirectory() {
  const root = process.env.AGENTRELAY_TEMP ?? tmpdir();
  const directory = mkdtempSync(join(root, 'pxpipe-w1-refinement-'));
  temporaryDirectories.add(directory);
  return directory;
}

function syntheticEnv(directory) {
  const envPath = join(directory, 'research.env');
  writeFileSync(envPath, 'OPENROUTER_KEY=synthetic-openrouter-key\nGEMINI_API_KEY=synthetic-google-key\n', 'utf8');
  return envPath;
}

function writeRows(directory, rows) {
  const journal = createJournal(join(directory, JOURNAL_NAME));
  for (const row of rows) journal.append(row);
  return journal;
}

function plannedGroups(stage) {
  const groups = new Map();
  for (const cell of buildPlan(stage)) {
    if (cell.phase === 'warm') groups.set(cell.group_id, { warm: cell, probes: [] });
    else groups.get(cell.group_id).probes.push(cell);
  }
  return [...groups.values()];
}

function measurementRows(group, options = {}) {
  const prompt = options.prompt ?? 6_000;
  const warmCell = group.warm;
  const warmId = warmCell.cell_id;
  const prefixId = `synthetic-${warmCell.group_id}`;
  const prefixHash = `prefix-${warmCell.group_id}`;
  const imageHash = warmCell.carrier === 'vp8l' ? `image-${warmCell.group_id}` : null;
  const warmResponseAt = options.at ?? BASE_TIME;
  const common = {
    event: 'result',
    wave: CACHE_WAVE,
    protocol: PROTOCOL,
    stage: warmCell.stage,
    series: warmCell.series,
    group_id: warmCell.group_id,
    generation: 0,
    carrier: warmCell.carrier,
    route: warmCell.route,
    model: MODEL,
    service_tier: warmCell.tier,
    requested_tier: warmCell.tier,
    effort: warmCell.effort,
    rep: warmCell.rep ?? null,
    prefix_id: prefixId,
    image_sha256: imageHash,
    schema_sha256: 'schema-canon',
    observed_usd: 0.001,
    estimated_usd: null,
    held_usd: null,
    attempts: 1,
    retry_history: [],
    attempts_spend_usd: 0.001,
    attempts_count_billed: 1,
    transport_error: false,
  };
  const warm = {
    ...common,
    cell_id: warmId,
    logical_id: warmId,
    arm: 'warm',
    phase: 'warm',
    ok: true,
    http_status: 200,
    invalid_format: false,
    usage: { prompt_tokens: prompt, cached_tokens: 0, completion_tokens: warmCell.series === 'wording' ? 10 : 12 },
    dispatch_at: warmResponseAt - 1_000,
    response_at: warmResponseAt,
    at: warmResponseAt,
    delay_min: warmCell.delay_min ?? null,
    prefix_sha256: prefixHash,
    request_sha256: `request-${warmId}`,
    warm_id: null,
    expected_prefix_tokens: null,
    http_attempts: [],
  };
  const rows = [warm];
  group.probes.forEach((cell, index) => {
    const delta = typeof options.delta === 'function' ? options.delta(cell) : (options.delta ?? 0);
    const probePrompt = prompt + delta;
    const cached = typeof options.cached === 'function'
      ? options.cached(cell, probePrompt)
      : (options.cached ?? Math.min(3_000, probePrompt));
    const ping = cell.arm === 'ping';
    const dispatchAt = warmResponseAt + ((cell.delay_min ?? 0) * 60_000) + ((index + 1) * 1_000);
    const responseAt = dispatchAt + 1_000;
    const requestHash = cell.arm === 'identical' ? warm.request_sha256 : `request-${cell.cell_id}`;
    const schemaHash = cell.arm === 'schema' ? 'schema-alt' : warm.schema_sha256;
    rows.push({
      ...common,
      cell_id: cell.cell_id,
      logical_id: cell.cell_id,
      arm: cell.arm,
      phase: 'probe',
      ok: !ping,
      http_status: 200,
      invalid_format: ping,
      ping_truncated: ping,
      usage: {
        prompt_tokens: probePrompt,
        cached_tokens: cached,
        completion_tokens: cell.series === 'wording' ? 15 : (ping ? 1 : 12),
      },
      dispatch_at: dispatchAt,
      response_at: responseAt,
      at: responseAt,
      delay_min: cell.delay_min ?? null,
      prefix_sha256: cell.series === 'partial' ? `${prefixHash}-diverged` : prefixHash,
      request_sha256: requestHash,
      schema_sha256: schemaHash,
      warm_id: warmId,
      expected_prefix_tokens: probePrompt,
      shared_chars: cell.series === 'partial' ? 198_000 : null,
      http_attempts: [{
        request_sha256: requestHash,
        schema_sha256: schemaHash,
        dispatch_at: dispatchAt,
        response_at: responseAt,
        http_status: 200,
        response: '{}',
        error: null,
      }],
    });
  });
  return rows;
}

function pilotRows(options = {}) {
  const rows = [];
  for (const group of plannedGroups('pilot')) {
    const id = group.warm.group_id;
    const conditional = group.warm.conditional === true;
    if (conditional && options.directText == null && id === 'pilot-ttl-direct-text') continue;
    if (conditional && options.directVp8l == null && id === 'pilot-ttl-direct-vp8l') continue;
    const cached = (cell, probePrompt) => {
      if (id === 'pilot-ttl-or-text') return options.orText ?? Math.min(3_000, probePrompt);
      if (id === 'pilot-ttl-or-vp8l') return options.orVp8l ?? Math.min(3_000, probePrompt);
      if (id === 'pilot-ttl-direct-text') return options.directText ?? Math.min(3_000, probePrompt);
      if (id === 'pilot-ttl-direct-vp8l') return options.directVp8l ?? Math.min(3_000, probePrompt);
      if (id === 'pilot-inv-text' && cell.arm === 'identical') return options.identical ?? Math.min(3_000, probePrompt);
      if (id === 'pilot-keep-a' && cell.arm === 'ping') return options.ping ?? Math.min(3_000, probePrompt);
      return Math.min(3_000, probePrompt);
    };
    const delta = (cell) => {
      const value = options.deltaByGroup?.[id];
      return typeof value === 'function' ? value(cell) : (value ?? 0);
    };
    rows.push(...measurementRows(group, { cached, delta }));
  }
  return rows;
}

function stageTwoRows(excludeGroupId = null) {
  const rows = [];
  for (const group of plannedGroups('stage-2')) {
    if (group.warm.group_id === excludeGroupId) continue;
    const cached = (_cell, probePrompt) => group.warm.group_id === 'keep-b' ? 0 : probePrompt;
    rows.push(...measurementRows(group, { cached }));
  }
  return rows;
}

function passingStageTwoJournal(directory) {
  const rows = [
    ...pilotRows(),
    { event: 'pilot_gate', protocol: PROTOCOL, wave: CACHE_WAVE, stage: 'pilot', verdict: 'PASS', at: BASE_TIME + 20_000 },
    ...stageTwoRows(),
  ];
  writeRows(directory, rows);
  return rows;
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
}

function openRouterPayload({ prompt = 6_000, cached = 0, completion = 12, cost = 0.003, tier = 'flex', finish = 'stop' } = {}) {
  return {
    id: 'synthetic-generation',
    model: MODEL,
    provider: 'Synthetic Google AI Studio',
    service_tier: tier,
    choices: [{ message: { content: finish === 'stop' ? '{"code":"4816"}' : '' }, finish_reason: finish }],
    usage: {
      prompt_tokens: prompt,
      completion_tokens: completion,
      prompt_tokens_details: { cached_tokens: cached, cache_write_tokens: 0 },
      completion_tokens_details: { reasoning_tokens: 0 },
      cost,
    },
  };
}

function directPayload({ prompt = 6_000, cached = 0, completion = 12, finish = 'STOP' } = {}) {
  return {
    candidates: [{ content: { parts: [{ text: '{"code":"4816"}' }] }, finishReason: finish }],
    usageMetadata: {
      promptTokenCount: prompt,
      candidatesTokenCount: completion,
      cachedContentTokenCount: cached,
    },
  };
}

function prepareFakeClock() {
  process.env.V5_PACING_MIN_INTERVAL_MS = '0';
  process.env.V5_PACING_TPM_LIMIT = '1000000000';
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ['setTimeout', 'Date', 'performance'] });
  vi.setSystemTime(LIVE_TIME);
}

function reportLine(report, filename) {
  return report.split('\n').find((line) => line.includes(`| ${filename} |`)) ?? '';
}

function emptyReportDirectory() {
  const directory = scratchDirectory();
  for (const name of [
    'raw-w1-1.jsonl',
    'raw-w1-2.jsonl',
    'raw-w1-3.jsonl',
    'raw-w1-4.jsonl',
    'raw-w1-5.jsonl',
    'raw-batch-probe.jsonl',
  ]) writeFileSync(join(directory, name), '', 'utf8');
  return directory;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const key of PACING_KEYS) {
    if (originalPacing[key] === undefined) delete process.env[key];
    else process.env[key] = originalPacing[key];
  }
  for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true });
  temporaryDirectories.clear();
});


describe('V5-W1.1-C pilot gate journal rules', () => {
  // * Defect: Stage 2 needs measured positive controls, not merely syntactically comparable rows.
  it('accepts genuine >=0.5 OpenRouter hits with positive identical and corrected ping controls', () => {
    const outcome = pilotOutcome(pilotRows());

    expect(outcome.verdict).toBe('PASS');
    expect(outcome.ttl.filter((row) => row.route === 'openrouter')).toHaveLength(2);
    expect(outcome.ttl.filter((row) => row.route === 'openrouter').every((row) => row.cached_ratio >= 0.5)).toBe(true);
    expect(outcome.identical).toMatchObject({ usable: true, positive: true, cached_tokens: 3_000 });
    expect(outcome.ping).toMatchObject({ usable: true, cached_tokens: 3_000, delta_prompt_tokens: 0 });
    expect(outcome.ping.request).toMatchObject({ http_status: 200, ping_truncated: true });
  });

  it('rejects PASS when the comparable identical control has zero cache', () => {
    const outcome = pilotOutcome(pilotRows({ identical: 0 }));

    expect(outcome.identical).toMatchObject({ usable: true, positive: false, cached_tokens: 0 });
    expect(outcome.verdict).not.toBe('PASS');
  });

  it('rejects PASS when the corrected ping has zero cache', () => {
    const outcome = pilotOutcome(pilotRows({ ping: 0 }));

    expect(outcome.ping).toMatchObject({ usable: true, cached_tokens: 0 });
    expect(outcome.verdict).not.toBe('PASS');
  });

  it('rejects a same-shape prompt-token delta above 50 even with a full cache hit', () => {
    const outcome = pilotOutcome(pilotRows({
      deltaByGroup: { 'pilot-ttl-or-text': 51 },
      orText: 6_051,
    }));
    const changed = outcome.ttl.find((row) => row.route === 'openrouter' && row.carrier === 'text');

    expect(changed).toMatchObject({ cached_ratio: 1, usable: false, delta_prompt_tokens: 51 });
    expect(changed.reasons).toContain('prompt_token_sentinel');
    expect(outcome.verdict).toBe('INCONCLUSIVE');
  });

  it.each([
    { name: 'absent', directText: null, expected: 'INCONCLUSIVE' },
    { name: 'unusable', directText: 0, directDelta: 51, expected: 'INCONCLUSIVE' },
    { name: 'usable positive', directText: 3_000, expected: 'OPENROUTER_LIMITATION' },
  ])('routes a valid OpenRouter zero to $name Direct evidence: $expected', ({ directText, directDelta, expected }) => {
    const outcome = pilotOutcome(pilotRows({
      orText: 0,
      directText,
      deltaByGroup: directDelta == null ? {} : { 'pilot-ttl-direct-text': directDelta },
    }));

    expect(outcome.direct_required).toContain('text');
    expect(outcome.verdict).toBe(expected);
  });

  it('keeps the intentional one-token ping schema identical and sends real assistant/model roles', async () => {
    const pingCell = buildPlan('pilot').find((cell) => cell.arm === 'ping');
    const built = await buildMessages(pingCell, 'synthetic-ping');

    expect(pingCell.max_tokens).toBe(1);
    expect(pingCell.schema).toBe('canon');
    expect(built.messages.map((message) => message.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(built.messages[2].content).toBe('Принято.');

    const directory = scratchDirectory();
    const rows = pilotRows().filter((row) => row.group_id !== 'pilot-keep-a');
    writeRows(directory, rows);
    const requests = [];
    const fetchImpl = vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body);
      requests.push(body);
      return jsonResponse(openRouterPayload({
        cached: requests.length === 1 ? 0 : 3_000,
        completion: requests.length === 1 ? 12 : 1,
        finish: requests.length === 1 ? 'stop' : 'length',
      }));
    });
    prepareFakeClock();
    const pending = runLive('pilot', { directory, envPath: syntheticEnv(directory), fetchImpl });
    await vi.runAllTimersAsync();
    const outcome = await pending;

    expect(outcome.verdict).toBe('PASS');
    expect(requests).toHaveLength(2);
    expect(requests[0].max_tokens).toBe(10_000);
    expect(requests[1].max_tokens).toBe(1);
    expect(requests[1].response_format).toEqual(requests[0].response_format);
    expect(requests.every((body) => body.messages.map((message) => message.role).join(',') === 'system,user,assistant,user')).toBe(true);
  });
});


describe('V5-W1.1-C Stage 2 admission and filesystem lock', () => {
  it.each([
    { name: 'forged persisted PASS without recomputed evidence', rows: [{ event: 'pilot_gate', protocol: PROTOCOL, wave: CACHE_WAVE, stage: 'pilot', verdict: 'PASS' }] },
    { name: 'recomputed PASS without a persisted PASS', rows: pilotRows() },
  ])('refuses Stage 2 before provider I/O: $name', async ({ rows }) => {
    const directory = scratchDirectory();
    writeRows(directory, rows);
    const fetchImpl = vi.fn(async () => { throw new Error('provider must not be called'); });

    await expect(runLive('stage-2', { directory, envPath: syntheticEnv(directory), fetchImpl }))
      .rejects.toThrow('stage-2 requires a persisted passing pilot');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(createJournal(join(directory, JOURNAL_NAME)).readAll().filter((row) => row.event === 'result')).toHaveLength(rows.filter((row) => row.event === 'result').length);
    expect(existsSync(join(directory, `${JOURNAL_NAME}.lock`))).toBe(false);
  });

  it('admits a fully measured journal only after recomputed and persisted PASS agree', async () => {
    const directory = scratchDirectory();
    passingStageTwoJournal(directory);
    const fetchImpl = vi.fn(async () => { throw new Error('completed groups must not be dispatched again'); });

    const report = await runLive('stage-2', { directory, envPath: syntheticEnv(directory), fetchImpl });

    expect(report.stage_2_status).toBe('COMPLETE');
    expect(report.pilot.verdict).toBe('PASS');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(existsSync(join(directory, `${JOURNAL_NAME}.lock`))).toBe(false);
  });

  it('blocks a parallel paid runner while the real lock is held and releases it normally', async () => {
    const directory = scratchDirectory();
    const path = join(directory, JOURNAL_NAME);
    let release;
    let markHeld;
    const held = new Promise((resolve) => { markHeld = resolve; });
    const first = withJournalLock(path, async () => {
      markHeld();
      await new Promise((resolve) => { release = resolve; });
      return 'first';
    });
    await held;
    const fetchImpl = vi.fn(async () => { throw new Error('paid I/O must not run'); });

    await expect(runLive('stage-2', { directory, envPath: syntheticEnv(directory), fetchImpl }))
      .rejects.toThrow('Writer lock exists');
    expect(fetchImpl).not.toHaveBeenCalled();

    release();
    await expect(first).resolves.toBe('first');
    expect(existsSync(`${path}.lock`)).toBe(false);
    await expect(withJournalLock(path, async () => 'second')).resolves.toBe('second');
    expect(existsSync(`${path}.lock`)).toBe(false);
  });

  it('leaves a replacement lock intact on both inode-stable filesystems and Windows', async () => {
    const directory = scratchDirectory();
    const path = join(directory, JOURNAL_NAME);
    const replacement = '{"owner":"synthetic-replacement"}';
    const attempt = withJournalLock(path, async () => {
      writeFileSync(`${path}.lock`, replacement, 'utf8');
    });

    await expect(attempt).rejects.toThrow('Writer lock changed ownership');
    expect(readFileSync(`${path}.lock`, 'utf8')).toBe(replacement);
  });
});


describe('V5-W1.1-C timed retry and resume through the real runner', () => {
  // * Defect: Direct usageMetadata on a paid 429 is usage-bearing even when the final 200 is late and must trigger a fresh generation.
  it('marks Direct 429 usage, rejects the late one-minute 200, and resumes fresh without duplicating usable zero controls', async () => {
    const directory = scratchDirectory();
    writeRows(directory, pilotRows({ orText: 0 }));
    const requests = [];
    let directCalls = 0;
    const fetchImpl = vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body);
      requests.push(body);
      directCalls += 1;
      if (directCalls === 1) return jsonResponse(directPayload());
      if (directCalls === 2) {
        return jsonResponse({
          error: { code: 429, message: 'synthetic usage-bearing rate limit' },
          usageMetadata: { promptTokenCount: 6_000, candidatesTokenCount: 1, cachedContentTokenCount: 0 },
        }, 429);
      }
      return jsonResponse(directPayload({ cached: 3_000 }));
    });
    prepareFakeClock();

    const firstRun = runLive('pilot', { directory, envPath: syntheticEnv(directory), fetchImpl });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(60_000);
    // * Advance through the maximum 45s + 10s jitter; the 1-minute allowance is only 12s.
    await vi.advanceTimersByTimeAsync(55_000);
    await firstRun;

    const journal = createJournal(join(directory, JOURNAL_NAME));
    const afterFirst = journal.readAll();
    const late = afterFirst.find((row) => row.cell_id === 'pilot-ttl-direct-text-probe');
    expect(late).toBeDefined();
    expect(late.pair.usable).toBe(false);
    expect(late.pair.reasons).toContain('outside_dispatch_window');
    expect.soft(late.http_attempts[0].reported_usage).toBe(true);
    expect.soft(late.pair.reasons).toContain('prior_attempt_may_have_warmed_prefix');
    expect(late.attempts).toBe(2);
    expect(late.attempts_count_billed).toBe(2);
    // * Standard Direct arithmetic: 429 = 6000 input + 1 output; 200 = 3000 uncached + 3000 cached + 12 output.
    expect(late.attempts_spend_usd).toBeCloseTo(0.0090075 + 0.004815, 9);
    expect(late.http_attempts[1].dispatch_at).toBeGreaterThan(late.http_attempts[0].dispatch_at);
    expect(late.http_attempts.every((attempt) => Number.isFinite(attempt.dispatch_at) && Number.isFinite(attempt.response_at))).toBe(true);

    const secondRun = runLive('pilot', { directory, envPath: syntheticEnv(directory), fetchImpl });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(60_000);
    const resumed = await secondRun;

    expect(resumed.verdict).toBe('OPENROUTER_LIMITATION');
    const afterSecond = journal.readAll();
    const regeneratedWarm = afterSecond.find((row) => row.cell_id === 'pilot-ttl-direct-text-warm#1');
    const regeneratedProbe = afterSecond.find((row) => row.cell_id === 'pilot-ttl-direct-text-probe#1');
    expect(regeneratedWarm).toBeDefined();
    expect(regeneratedProbe).toMatchObject({ generation: 1 });
    expect(regeneratedProbe.pair).toMatchObject({ usable: true, cached_ratio: 0.5 });
    expect(regeneratedWarm.prefix_id).not.toBe('synthetic-pilot-ttl-direct-text');
    expect(afterSecond.filter((row) => row.cell_id === 'pilot-ttl-or-text-probe')).toHaveLength(1);
    const zeroControl = pilotOutcome(afterSecond).ttl.find((row) => row.cell_id === 'pilot-ttl-or-text-probe');
    expect(zeroControl).toMatchObject({ usable: true, cached_tokens: 0 });
    expect(afterSecond.filter((row) => row.event === 'result' && row.stage === 'pilot' && row.group_id !== 'pilot-ttl-direct-text')).toHaveLength(12);
    expect(requests.length).toBe(5);
    expect(requests.every((body) => body.contents.map((turn) => turn.role).join(',') === 'user,model,user')).toBe(true);
  });

  it.each([
    { name: 'clean 429 without usage stays comparable', usageOn429: false, expectedComplete: true },
    { name: 'usage-bearing 429 cannot complete the pair', usageOn429: true, expectedComplete: false },
  ])('handles $name inside the ten-minute window without duplicating other groups', async ({ usageOn429, expectedComplete }) => {
    const target = 'ttl-flex-text-d10-r0';
    const directory = scratchDirectory();
    writeRows(directory, [
      ...pilotRows(),
      { event: 'pilot_gate', protocol: PROTOCOL, wave: CACHE_WAVE, stage: 'pilot', verdict: 'PASS' },
      ...stageTwoRows(target),
    ]);
    let targetCalls = 0;
    const fetchImpl = vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body);
      expect(body.messages.map((message) => message.role)).toEqual(['system', 'user', 'assistant', 'user']);
      targetCalls += 1;
      if (targetCalls === 1) return jsonResponse(openRouterPayload());
      if (targetCalls === 2) {
        return jsonResponse({
          error: {
            code: 429,
            message: 'synthetic rate limit',
            metadata: {
              billed: true,
              provider_name: 'Synthetic Provider',
              raw: { native_reason: 'synthetic_quota' },
            },
          },
          ...(usageOn429 ? {
            user_id: SYNTHETIC_USER_ID,
            usage: openRouterPayload({ cost: 0.002 }).usage,
          } : {}),
        }, 429);
      }
      return jsonResponse(openRouterPayload({ cached: 3_000 }));
    });
    prepareFakeClock();

    const pending = runLive('stage-2', { directory, envPath: syntheticEnv(directory), fetchImpl });
    // * Run only timers scheduled by the runner. Ten minutes allows 90s for the real 45s + jitter retry.
    await vi.runAllTimersAsync();
    const report = await pending;

    const rows = createJournal(join(directory, JOURNAL_NAME)).readAll();
    const probe = rows.find((row) => row.cell_id === `${target}-probe`);
    const finalAttempt = probe.http_attempts.at(-1);
    expect(probe.attempts).toBe(2);
    expect(finalAttempt.dispatch_at - rows.find((row) => row.cell_id === `${target}-warm`).response_at).toBeGreaterThanOrEqual(600_000);
    expect(finalAttempt.dispatch_at - rows.find((row) => row.cell_id === `${target}-warm`).response_at).toBeLessThanOrEqual(655_000);
    expect(probe.pair.actual_elapsed_s).toBeLessThanOrEqual(690);
    expect(probe.pair.usable).toBe(expectedComplete);
    expect(probe.pair.reasons.includes('prior_attempt_may_have_warmed_prefix')).toBe(!expectedComplete);
    expect(report.missing_probes.includes(`${target}-probe`)).toBe(!expectedComplete);
    expect(probe.attempts_count_billed).toBe(usageOn429 ? 2 : 1);
    expect(probe.attempts_spend_usd).toBeCloseTo(usageOn429 ? 0.005 : 0.003, 9);
    expect(rows.filter((row) => row.cell_id === 'keep-b-probe')).toHaveLength(1);
    expect(rows.filter((row) => row.cell_id === 'inv-text-identical')).toHaveLength(1);
    expect(targetCalls).toBe(3);
    if (usageOn429) {
      const rateLimitAttempt = probe.http_attempts[0];
      // ! STOP: a provider account identifier is not synthetic corpus and must not enter the wire archive.
      expect.soft(rateLimitAttempt.response.includes(SYNTHETIC_USER_ID)).toBe(false);
      const archived429 = JSON.parse(rateLimitAttempt.response);
      expect(rateLimitAttempt.http_status).toBe(429);
      expect(probe.retry_history).toEqual([429]);
      expect(archived429.error).toMatchObject({
        code: 429,
        message: 'synthetic rate limit',
        metadata: {
          billed: true,
          provider_name: 'Synthetic Provider',
          raw: { native_reason: 'synthetic_quota' },
        },
      });
    }
  });

  it('does not complete a same-shape 200 whose prompt delta exceeds 50', () => {
    const rows = stageTwoRows('ttl-flex-text-d01-r0');
    const group = plannedGroups('stage-2').find((item) => item.warm.group_id === 'ttl-flex-text-d01-r0');
    rows.push(...measurementRows(group, { cached: 6_051, delta: 51 }));
    const report = summarizeV2(rows);

    const changed = report.ttl.find((row) => row.tier === 'flex' && row.carrier === 'text' && row.delay_min === 1);
    expect(changed).toMatchObject({ planned: 3, meters: 2 });
    expect(report.missing_probes).toContain('ttl-flex-text-d01-r0-probe');
    expect(report.stage_2_status).toBe('INCOMPLETE');
  });
});


describe('V5-W1.1-E deterministic journal report', () => {
  it('renders identical output twice and treats absent v2 journals as unmeasured rather than zero or GO', () => {
    const directory = emptyReportDirectory();

    const first = renderW1Report(directory);
    const second = renderW1Report(directory);

    expect(second).toBe(first);
    for (const name of ['raw-w1-2-b1-v2.jsonl', JOURNAL_NAME]) {
      const row = reportLine(first, name);
      expect(row).toContain('journal absent');
      expect(row).toContain('NOT MEASURED');
      expect(row).not.toContain('pilot PASS');
      expect(row).not.toContain('median cached/prompt 0');
    }
  });

  it('does not price stop, poll, gate, or summary metadata as paid attempts', () => {
    const directory = emptyReportDirectory();
    const at = BASE_TIME;
    const rows = [20, 20, 1].map((observed_usd, index) => ({ event: 'result', at: at + index, observed_usd }));
    rows.push(
      { event: 'summary', at: at + 3, total_estimated_usd: 41 },
      { event: 'submit', at: at + 4, observed_usd: 100 },
      { event: 'poll', at: at + 5, estimated_usd: 100 },
      { event: 'pilot_gate', at: at + 6, held_usd: 100 },
    );
    writeFileSync(join(directory, 'raw-batch-probe.jsonl'), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
    const before = readFileSync(join(directory, 'raw-batch-probe.jsonl'), 'utf8');

    const report = renderW1Report(directory);

    // * The only paid work is 20 + 20 + 1 = 41 in three API result rows; metadata is neither unpriced work nor another bill.
    const batchRow = reportLine(report, 'raw-batch-probe.jsonl');
    const requiredTotal = report.split('\n').find((line) => line.startsWith('Required journals '));
    expect(batchRow).toContain('result rows 3');
    expect(batchRow).toContain('chosen $41');
    expect(batchRow).toContain('observed $41');
    expect(batchRow).not.toMatch(/unpriced records [1-9]\d*\b/u);
    expect(requiredTotal).toContain('chosen $41');
    expect(requiredTotal).not.toContain('$341');
    expect(readFileSync(join(directory, 'raw-batch-probe.jsonl'), 'utf8')).toBe(before);
  });

  it('shows chosen v2 TTL, keep-warm, invalidation, partial, and wording evidence from read-only journals', () => {
    const directory = emptyReportDirectory();
    passingStageTwoJournal(directory);
    const journalPath = join(directory, JOURNAL_NAME);
    const before = readFileSync(journalPath);
    const expected = summarizeV2(createJournal(journalPath).readAll());
    expect(expected.keep_warm.verdict).toBe('PING_PRESERVED');
    expect(expected.pilot.wording.every((row) => row.delta_completion_tokens === 5)).toBe(true);

    const report = renderW1Report(directory);
    const row = reportLine(report, JOURNAL_NAME);

    expect(row).toContain('refined TTL COMPLETE');
    expect.soft(row).toContain('keep_warm');
    expect.soft(row).toContain('PING_PRESERVED');
    expect.soft(row).toContain('inv-text-effort');
    expect.soft(row).toContain('inv-text-schema');
    expect.soft(row).toContain('partial-text-tail2050');
    expect.soft(row).toContain('wording');
    expect.soft(row).toMatch(/delta_completion_tokens\D+5(?:\D|$)/u);
    expect(readFileSync(journalPath)).toEqual(before);
  });
});
