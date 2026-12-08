import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DailyBudgetGuard } from './budget-v5.mjs';
import { createJournal, loadBudgetFromJournals } from './journal-v5.mjs';
import { collectW2 } from './w2-report.mjs';
import {
  GAP_GRACE_MS,
  PILOT_CAP_USD,
  buildOpenRouterJobs,
  classifyPair,
  directCacheReading,
  pilotGate,
} from './w2a-cache.mjs';
import { PDF_CASES } from './w2a-direct-pdf.mjs';
import {
  JOURNALS,
  budgetJournalPaths,
  parseArgs,
  runLive,
} from './w2a-direct.mjs';

const FIXED_NOW = Date.parse('2031-03-04T12:00:00.000Z');
const PACING_KEYS = ['V5_PACING_MIN_INTERVAL_MS', 'V5_PACING_TPM_LIMIT'];
const originalPacing = Object.fromEntries(PACING_KEYS.map((key) => [key, process.env[key]]));

function scratchDirectory() {
  return mkdtempSync(join(process.env.AGENTRELAY_TEMP ?? tmpdir(), 'pxpipe-w2a-direct-test-'));
}

function syntheticEnv(directory) {
  const path = join(directory, 'research.env');
  writeFileSync(path, 'OPENROUTER_KEY=synthetic-openrouter-key\nGEMINI_API_KEY=synthetic-google-key\n', 'utf8');
  return path;
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
}

function directPayload(answer, { cached = null, prompt = 20_000 } = {}) {
  return {
    candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: JSON.stringify({ answer }) }] } }],
    usageMetadata: {
      promptTokenCount: prompt,
      candidatesTokenCount: 12,
      thoughtsTokenCount: 3,
      cachedContentTokenCount: cached,
      promptTokensDetails: [{ modality: 'TEXT', tokenCount: prompt }],
    },
  };
}

function standardUsd(prompt, cached, completion, thoughts) {
  return ((prompt - cached) * 1.5 + cached * 0.075 + (completion + thoughts) * 7.5) / 1_000_000;
}

function pilotFetch({ retryFirst = false, invalidCold = false, onFirst } = {}) {
  let calls = 0;
  return vi.fn(async (_url, init) => {
    calls += 1;
    if (calls === 1) onFirst?.();
    if (retryFirst && calls === 1) {
      return jsonResponse({ error: { code: 502, message: 'Синтетический временный отказ без usage' } }, 502);
    }
    const body = JSON.parse(init.body);
    const prefix = body.contents[0].parts[0].text;
    const answer = prefix.slice(0, prefix.indexOf(' хранит'));
    const probe = body.contents[2].parts[0].text.startsWith('Как называется');
    return jsonResponse(directPayload(invalidCold && answer === 'Книга двенадцать' ? 1870 : answer, {
      cached: probe ? 16_384 : null,
    }));
  });
}

function runPilot(directory, fetchImpl) {
  let now = FIXED_NOW;
  return runLive({
    stage: 'pilot',
    directory,
    envPath: syntheticEnv(directory),
    fetchImpl,
    clock: () => now,
    sleep: async (ms) => { now += ms; },
  });
}

function cacheRow(job, { prompt = 20_000, cached = 0, at = FIXED_NOW, ok = true, status = 200 } = {}) {
  return {
    event: 'result',
    cell_id: job.cell_id,
    route: job.route,
    ok,
    http_status: status,
    transport_error: !ok,
    invalid_format: false,
    usage: { prompt_tokens: prompt, cached_tokens: cached },
    logical_prefix_sha256: `prefix-${job.group_id}`,
    successful_request_started_at: at,
  };
}

beforeEach(() => {
  process.env.V5_PACING_MIN_INTERVAL_MS = '0';
  process.env.V5_PACING_TPM_LIMIT = '1000000000';
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(FIXED_NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const key of PACING_KEYS) {
    if (originalPacing[key] === undefined) delete process.env[key];
    else process.env[key] = originalPacing[key];
  }
});

describe('V5-W2A route-aware cache evidence', () => {
  // * Defect: Direct-specific omission semantics must not erase numeric OpenRouter cache counters.
  it('distinguishes OpenRouter numeric/null telemetry from Direct omission and enforces both token-drift signs', () => {
    const jobs = buildOpenRouterJobs();
    const probe = jobs.find((job) => job.phase === 'probe');
    const warm = jobs.find((job) => job.cell_id === probe.warm_cell_id);
    const warmRow = cacheRow(warm, { cached: 0 });
    const hitRow = cacheRow(probe, { cached: 16_384, at: FIXED_NOW + probe.delay_ms });

    expect.soft(directCacheReading(hitRow)).toEqual({ kind: 'hit', cached: 16_384 });
    expect.soft(directCacheReading({ ...hitRow, usage: { prompt_tokens: 20_000, cached_tokens: 0 } }))
      .toEqual({ kind: 'reported_zero', cached: 0 });
    expect.soft(directCacheReading({ ...hitRow, usage: { prompt_tokens: 20_000, cached_tokens: null } }))
      .toEqual({ kind: 'unmetered', cached: null });

    const directOmitted = {
      ...hitRow,
      route: 'direct-google',
      usage: { prompt_tokens: 20_000 },
    };
    expect(directCacheReading(directOmitted)).toEqual({ kind: 'no_reported_hit', cached: null });
    const directNull = { ...directOmitted, usage: { prompt_tokens: 20_000, cached_tokens: null } };
    const before = JSON.stringify(directNull);
    expect(directCacheReading(directNull)).toEqual({ kind: 'no_reported_hit', cached: null });
    expect(JSON.stringify(directNull)).toBe(before);
    expect(directCacheReading({ ...directNull, usage: { cached_tokens: 0 } })).toEqual({ kind: 'unmetered', cached: null });

    expect.soft(classifyPair(probe, warmRow, hitRow, { routeCanCache: true }))
      .toMatchObject({ comparable: true, cache_outcome: 'hit', delta_prompt_tokens: 0 });
    expect.soft(classifyPair(probe, warmRow, { ...hitRow, usage: { prompt_tokens: 20_000, cached_tokens: 0 } }, { routeCanCache: true }))
      .toMatchObject({ comparable: true, cache_outcome: 'ttl_miss' });
    const directProbe = { ...probe, route: 'direct-google' };
    const directWarm = cacheRow({ ...warm, route: 'direct-google' }, { cached: 0 });
    for (const delta of [50, -50, 51, -51]) {
      const pair = classifyPair(directProbe, directWarm, cacheRow(directProbe, {
        prompt: 20_000 + delta,
        cached: 16_384,
        at: FIXED_NOW + directProbe.delay_ms,
      }), { routeCanCache: true });
      expect(pair.delta_prompt_tokens).toBe(delta);
      expect(pair.comparable).toBe(Math.abs(delta) <= 50);
      expect(pair.reasons.includes('token_drift')).toBe(Math.abs(delta) > 50);
    }

    const late = classifyPair(directProbe, directWarm, {
      ...cacheRow(directProbe, { cached: 0 }),
      successful_request_started_at: FIXED_NOW + directProbe.delay_ms + GAP_GRACE_MS + 1,
      attempts: 2,
      retry_history: [502],
    }, { routeCanCache: true });
    expect(late).toMatchObject({ comparable: false, cache_outcome: 'late_attempt' });
    expect(late.reasons).toContain('late_attempt');
    const failed = classifyPair(directProbe, { ...directWarm, ok: false, http_status: 502, transport_error: true },
      cacheRow(directProbe, { cached: 16_384, at: FIXED_NOW + directProbe.delay_ms }), { routeCanCache: true });
    expect(failed.comparable).toBe(false);
    expect(failed.cache_outcome).not.toBe('ttl_miss');
    expect(parseArgs(['--live', '--stage', 'or-probe', '--directory', 'isolated']).stage).toBe('or-probe');
  });
});

describe('V5-W2A real Direct runner with a mocked provider', () => {
  it('keeps a measured pilot positive and distinguishes schema-invalid JSON in actual ITT', async () => {
    const validDirectory = scratchDirectory();
    const validFetch = pilotFetch();
    const validOutcome = await runPilot(validDirectory, validFetch);
    const validRows = createJournal(join(validDirectory, JOURNALS.pilot)).readAll();
    const validWarm = validRows.find((row) => row.cell_id === 'w2a.pilot.warm');

    expect(validOutcome.stopped).toBeNull();
    expect(validFetch).toHaveBeenCalledTimes(3);
    expect(validWarm).toMatchObject({ attempts: 1, retry_history: [], attempts_count_billed: 1, held_usd: null });
    expect(validWarm.estimated_usd).toBeCloseTo(standardUsd(20_000, 0, 12, 3), 12);
    expect(validWarm.attempts_spend_usd).toBeCloseTo(validWarm.estimated_usd, 12);
    expect(validRows.find((row) => row.cell_id === 'w2a.pilot.probe').usage.cached_tokens).toBe(16_384);
    expect(validWarm.prefix_sha256).not.toBe(validRows.find((row) => row.cell_id === 'w2a.pilot.cold').prefix_sha256);
    expect(pilotGate(validRows).pass).toBe(true);

    const guard = new DailyBudgetGuard({ now: () => FIXED_NOW });
    loadBudgetFromJournals(guard, budgetJournalPaths(validDirectory));
    const expectedTotal = validRows.filter((row) => row.event === 'result')
      .reduce((total, row) => total + standardUsd(20_000, row.usage.cached_tokens ?? 0, 12, 3), 0);
    expect(guard.summary(FIXED_NOW).total_spent_usd).toBeCloseTo(expectedTotal, 12);
    expect(guard.summary(FIXED_NOW).calls).toBe(3);

    const validReport = await collectW2(validDirectory, 'pilot');
    expect(validReport.stages.pilot.metrics).toMatchObject({ planned: 3, physical: 3, solved: 3, invalid: 0, exact_itt: 1 });

    const invalidDirectory = scratchDirectory();
    await runPilot(invalidDirectory, pilotFetch({ invalidCold: true }));
    const invalidRows = createJournal(join(invalidDirectory, JOURNALS.pilot)).readAll();
    const invalid = invalidRows.find((row) => row.cell_id === 'w2a.pilot.cold');
    expect(invalid).toMatchObject({
      http_status: 200,
      ok: true,
      raw_answer: '{"answer":1870}',
      schema_invalid: true,
      invalid_format: true,
      scored: false,
      exact: null,
    });
    const invalidReport = await collectW2(invalidDirectory, 'pilot');
    expect(invalidReport.stages.pilot.metrics).toMatchObject({ planned: 3, finished: 3, solved: 2, invalid: 1, exact_itt: 2 / 3 });
  });

  // * Defect: an exchange without usage still has a meaningful unknown hold in the journal, daily ledger, and pilot cap.
  it('keeps timeout billing unknown but nonzero and resumes without duplicating terminal journal entries', async () => {
    const directory = scratchDirectory();
    let calls = 0;
    const fetchImpl = vi.fn(async (_url, init) => {
      calls += 1;
      if (calls === 1) throw new DOMException('Синтетический таймаут', 'TimeoutError');
      const body = JSON.parse(init.body);
      const prefix = body.contents[0].parts[0].text;
      return jsonResponse(directPayload(prefix.slice(0, prefix.indexOf(' хранит'))));
    });
    const outcome = await runPilot(directory, fetchImpl);
    const path = join(directory, JOURNALS.pilot);
    const rows = createJournal(path).readAll();
    const warm = rows.find((row) => row.cell_id === 'w2a.pilot.warm');
    const cold = rows.find((row) => row.cell_id === 'w2a.pilot.cold');

    expect(outcome.stopped).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(rows.some((row) => row.cell_id === 'w2a.pilot.probe' && row.event === 'window_missed')).toBe(true);
    expect(warm).toMatchObject({ ok: false, http_status: null, observed_usd: null, estimated_usd: null });
    expect.soft(warm.billing_unknown).toBe(true);
    expect.soft(warm.held_usd).toBeGreaterThan(0.03);
    expect(pilotGate(rows).spent_usd).toBeCloseTo((warm.held_usd ?? 0) + cold.estimated_usd, 12);

    const guard = new DailyBudgetGuard({ now: () => FIXED_NOW });
    loadBudgetFromJournals(guard, budgetJournalPaths(directory));
    expect(guard.summary(FIXED_NOW).total_spent_usd).toBeCloseTo((warm.held_usd ?? 0) + cold.estimated_usd, 12);
    const capped = pilotGate(rows.map((row) => row === warm
      ? { ...row, held_usd: PILOT_CAP_USD, billing_unknown: true }
      : row));
    expect(capped.reasons).toContain('pilot_cap_exceeded');

    const before = readFileSync(path);
    await runPilot(directory, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(readFileSync(path)).toEqual(before);
    expect(existsSync(`${path}.lock`)).toBe(false);
  });

  // * Defect: escaped nested details and unquoted provider identifiers must be scrubbed before the real journal write.
  it('redacts a fatal 403, blocks a concurrent writer, stops dispatch, and releases the real lock', async () => {
    const directory = scratchDirectory();
    const path = join(directory, JOURNALS.pilot);
    const values = {
      user: 'usr-w2a-sensitive-001',
      account: 'acct-w2a-sensitive-002',
      project: 'prj-w2a-sensitive-003',
      number: '975318642011',
      resource: 'projects/w2a-private-975318642',
      key: 'AIzaSyntheticDummyKey1234567890',
    };
    const useful = 'Полезная русская диагностика остаётся доступной';
    const digest = '0123456789abcdef'.repeat(4);
    const nested = JSON.stringify({
      user_id: values.user,
      account_id: values.account,
      project_id: values.project,
      project_number: values.number,
      resource: values.resource,
      credential: values.key,
    });
    const payload = {
      error: {
        code: 403,
        message: `${useful}; user_id=${values.user}; account_id: ${values.account}; project_id=${values.project}; ` +
          `project_number: ${values.number}; ${values.resource}; ${values.key}; evidence_sha256=${digest}`,
        details: JSON.stringify({ details: nested }),
      },
    };
    let entered;
    let release;
    const firstEntered = new Promise((resolve) => { entered = resolve; });
    const firstFetch = vi.fn(async () => {
      entered();
      return new Promise((resolve) => { release = () => resolve(jsonResponse(payload, 403)); });
    });
    const first = runLive({
      stage: 'pilot', directory, envPath: syntheticEnv(directory), fetchImpl: firstFetch, clock: () => FIXED_NOW,
    });
    await firstEntered;

    const secondFetch = vi.fn(async () => { throw new Error('concurrent provider I/O is forbidden'); });
    await expect(runLive({
      stage: 'pilot', directory, envPath: syntheticEnv(directory), fetchImpl: secondFetch, clock: () => FIXED_NOW,
    })).rejects.toThrow('Writer lock exists');
    expect(secondFetch).not.toHaveBeenCalled();
    expect(existsSync(`${path}.lock`)).toBe(true);

    release();
    const outcome = await first;
    expect(outcome.stopped).toBe('http_403');
    expect(firstFetch).toHaveBeenCalledTimes(1);
    expect(existsSync(`${path}.lock`)).toBe(false);
    const rows = createJournal(path).readAll();
    expect(rows.filter((row) => row.event === 'result')).toHaveLength(1);
    expect(rows.some((row) => row.event === 'stopped' && row.reason === 'http_403')).toBe(true);

    const archived = readFileSync(path, 'utf8');
    for (const secret of Object.values(values)) expect.soft(archived).not.toContain(secret);
    expect(archived).toContain('[REDACTED_SECRET]');
    expect(archived).toContain(useful);
    expect(archived).toContain(digest);
    expect(rows[0].prefix_sha256).toMatch(/^[a-f0-9]{64}$/u);
  });

  it('books an unbilled 502 only once when the measured retry succeeds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date', 'performance'] });
    vi.setSystemTime(FIXED_NOW);
    const directory = scratchDirectory();
    let entered;
    const firstEntered = new Promise((resolve) => { entered = resolve; });
    const fetchImpl = pilotFetch({ retryFirst: true, onFirst: () => entered() });
    let now = FIXED_NOW;
    const pending = runLive({
      stage: 'pilot',
      directory,
      envPath: syntheticEnv(directory),
      fetchImpl,
      clock: () => now,
      sleep: async (ms) => { now += ms; },
    });
    await firstEntered;
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    const outcome = await pending;

    const rows = createJournal(join(directory, JOURNALS.pilot)).readAll();
    const warm = rows.find((row) => row.cell_id === 'w2a.pilot.warm');
    expect(outcome.stopped).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(warm).toMatchObject({ attempts: 2, retry_history: [502], attempts_count_billed: 1, held_usd: null });
    expect(warm.estimated_usd).toBeCloseTo(standardUsd(20_000, 0, 12, 3), 12);
    expect(warm.attempts_spend_usd).toBeCloseTo(warm.estimated_usd, 12);
    expect(pilotGate(rows).pass).toBe(true);
    const guard = new DailyBudgetGuard({ now: () => FIXED_NOW });
    loadBudgetFromJournals(guard, budgetJournalPaths(directory));
    const expected = rows.filter((row) => row.event === 'result')
      .reduce((total, row) => total + standardUsd(20_000, row.usage.cached_tokens ?? 0, 12, 3), 0);
    expect(guard.summary(FIXED_NOW).total_spent_usd).toBeCloseTo(expected, 12);
    expect(guard.summary(FIXED_NOW).calls).toBe(3);
  });

  it('dispatches two affordable inline PDFs without counting base64 as a minute-scale TPM wait', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date', 'performance'] });
    const pdfNow = FIXED_NOW + 86_400_000;
    vi.setSystemTime(pdfNow);
    process.env.V5_PACING_MIN_INTERVAL_MS = '0';
    process.env.V5_PACING_TPM_LIMIT = '120000';
    const directory = scratchDirectory();
    let entered;
    const firstEntered = new Promise((resolve) => { entered = resolve; });
    const fetchImpl = vi.fn(async (_url, init) => {
      const calls = fetchImpl.mock.calls.length;
      if (calls === 1) {
        entered();
        return jsonResponse(directPayload(PDF_CASES[0].answer, { prompt: 4000, cached: 0 }));
      }
      return jsonResponse({ error: { code: 403, message: 'Синтетическая остановка PDF-зонда' } }, 403);
    });
    const pending = runLive({
      stage: 'pdf',
      directory,
      envPath: syntheticEnv(directory),
      fetchImpl,
      clock: () => Date.now(),
      sleep: async (ms) => { await vi.advanceTimersByTimeAsync(ms); },
    });
    await firstEntered;
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(8_000);
    const callsBeforeMinute = fetchImpl.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    const outcome = await pending;

    const firstBody = JSON.parse(fetchImpl.mock.calls[0][1].body);
    const pdf = firstBody.contents[0].parts.find((part) => part.inlineData?.mimeType === 'application/pdf');
    expect(pdf).toBeDefined();
    expect(Buffer.from(pdf.inlineData.data, 'base64').length).toBeGreaterThan(400_000);
    expect(outcome.stopped).toBe('http_403');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect.soft(callsBeforeMinute).toBe(2);
    const rows = createJournal(join(directory, JOURNALS.pdf)).readAll();
    const results = rows.filter((row) => row.event === 'result');
    expect(results).toHaveLength(2);
    expect(results[1].queue_wait_ms).toBeLessThan(1000);
    expect(existsSync(join(directory, `${JOURNALS.pdf}.lock`))).toBe(false);
  });
});
