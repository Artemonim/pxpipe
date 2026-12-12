import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DailyBudgetGuard } from './budget-v5.mjs';
import { createJournal, loadBudgetFromJournals } from './journal-v5.mjs';
import { collectW2, renderW2Report } from './w2-report.mjs';
import {
  GAP_GRACE_MS,
  PILOT_CAP_USD,
  buildOpenRouterJobs,
  classifyPair,
  directCacheReading,
  pilotGate,
} from './w2a-cache.mjs';
import { PDF_CASES } from './w2a-direct-pdf.mjs';
import { mediumCases, pageCount } from './w2a-direct-fixtures.mjs';
import {
  JOURNALS,
  budgetJournalPaths,
  buildProgram,
  mediumImageTokenFailure,
  parseArgs,
  runLive,
} from './w2a-direct.mjs';

const FIXED_NOW = Date.parse('2031-03-04T12:00:00.000Z');
const MEDIUM_NOW = FIXED_NOW + 86_400_000 + 120_000;
let mediumTimeline = MEDIUM_NOW;
const PACING_KEYS = ['V5_PACING_MIN_INTERVAL_MS', 'V5_PACING_TPM_LIMIT'];
const originalPacing = Object.fromEntries(PACING_KEYS.map((key) => [key, process.env[key]]));
const ownedTemporaryDirectories = new Set();

function scratchDirectory() {
  const configuredRelay = process.env.AGENTRELAY_TEMP;
  const relayRoot = typeof configuredRelay === 'string' && configuredRelay.trim() ? configuredRelay : null;
  const directory = mkdtempSync(join(relayRoot ?? tmpdir(), 'pxpipe-w2a-direct-test-'));
  if (!relayRoot) ownedTemporaryDirectories.add(directory);
  return directory;
}

function cleanupOwnedTemporaryDirectories() {
  for (const directory of ownedTemporaryDirectories) rmSync(directory, { recursive: true, force: true });
  ownedTemporaryDirectories.clear();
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

function mediumPayload(answer, { imageTokens = null, textTokens = 1_000, finishReason = 'STOP', blocked = false } = {}) {
  const promptTokensDetails = [{ modality: 'TEXT', tokenCount: textTokens }];
  if (imageTokens != null) promptTokensDetails.push({ modality: 'IMAGE', tokenCount: imageTokens });
  return {
    ...(blocked ? { promptFeedback: { blockReason: 'SAFETY' } } : {
      candidates: [{ finishReason, content: { role: 'model', parts: [{ text: JSON.stringify({ answer }) }] } }],
    }),
    usageMetadata: {
      promptTokenCount: textTokens + (imageTokens ?? 0),
      candidatesTokenCount: 12,
      thoughtsTokenCount: 3,
      cachedContentTokenCount: 0,
      promptTokensDetails,
    },
  };
}

function runMedium(directory, fetchImpl, { allowFormatResume, apiKey, startNow } = {}) {
  let now = startNow ?? mediumTimeline;
  mediumTimeline = Math.max(mediumTimeline, now);
  vi.setSystemTime(now);
  return runLive({
    stage: 'medium',
    directory,
    envPath: syntheticEnv(directory),
    fetchImpl,
    clock: () => now,
    sleep: async (ms) => {
      now += ms;
      mediumTimeline = Math.max(mediumTimeline, now);
      vi.setSystemTime(now);
    },
    allowFormatResume,
    apiKey,
  });
}

async function seedNonMediumTerminals(directory) {
  const program = await buildProgram();
  const path = join(directory, JOURNALS.medium);
  const journal = createJournal(path);
  for (const job of [...program.medium, ...program.no_context]) {
    if (job.resolution === 'MEDIA_RESOLUTION_MEDIUM') continue;
    journal.append({
      event: 'unsupported', cell_id: job.cell_id, logical_id: job.cell_id, arm: job.arm,
      carrier: job.carrier, resolution: job.resolution, reason: 'outside_focused_medium_probe', at: FIXED_NOW,
    });
  }
  return path;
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
  cleanupOwnedTemporaryDirectories();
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


describe('V5-W3-Tail Stage A real medium runner', () => {
  // * Defect: a medium run must not silently use planning tokens, drop pages, skip ITT cells, or duplicate a resumed call.
  it('runs all 148 real medium calls with 528/544 telemetry and produces a measured Gate A report', async () => {
    const directory = scratchDirectory();
    const program = await buildProgram();
    const jobs = [...program.medium, ...program.no_context];
    const jobById = new Map(jobs.map((job) => [job.cell_id, job]));
    expect(jobs).toHaveLength(148);
    expect(program.medium).toHaveLength(144);
    expect(program.no_context).toHaveLength(4);
    for (const arm of ['direct_medium_pure', 'direct_medium_fs', 'direct_low_fs', 'direct_high_fs', 'text_cold', 'text_bm25_top3']) {
      expect(program.medium.filter((job) => job.arm === arm)).toHaveLength(24);
    }

    const expectedPages = new Map();
    for (const source of mediumCases()) expectedPages.set(source.fixture_id, await pageCount(source.source, source.geometry));
    expect(mediumCases().filter((source) => source.geometry === 'G3T_HOLLOW0')).toHaveLength(12);
    expect(mediumCases().filter((source) => source.geometry === 'G3R')).toHaveLength(12);
    const requests = [];
    let mediumOrdinal = 0;
    const fetchImpl = vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body);
      const images = body.contents.flatMap((turn) => turn.parts)
        .filter((part) => part.inlineData?.mimeType === 'image/webp');
      expect(body.generationConfig).toMatchObject({
        maxOutputTokens: 10_000,
        thinkingConfig: { thinkingLevel: 'LOW' },
      });
      const n = images.length;
      const resolution = n ? images[0].mediaResolution?.level ?? null : null;
      expect(images.every((part) => part.mediaResolution?.level === resolution)).toBe(true);
      expect(images.every((part) => Buffer.from(part.inlineData.data, 'base64').toString('ascii', 12, 16) === 'VP8L')).toBe(true);
      let imageTokens = null;
      let k = null;
      if (resolution === 'MEDIA_RESOLUTION_MEDIUM') {
        k = [0, Math.min(1, n), n][mediumOrdinal % 3];
        mediumOrdinal += 1;
        imageTokens = 528 * n + 16 * k;
      } else if (resolution === 'MEDIA_RESOLUTION_LOW') imageTokens = 266 * n;
      else if (resolution === 'MEDIA_RESOLUTION_HIGH') imageTokens = 1_081 * n;
      else expect(n).toBe(0);
      requests.push({ imageCount: n, resolution, imageTokens, k });
      return jsonResponse(mediumPayload('', { imageTokens }));
    });

    const outcome = await runMedium(directory, fetchImpl);
    const path = join(directory, JOURNALS.medium);
    const rows = createJournal(path).readAll();
    const results = rows.filter((row) => row.event === 'result');
    expect(outcome.stopped).toBeNull();
    expect(outcome.summary.results).toBe(148);
    expect(fetchImpl).toHaveBeenCalledTimes(148);
    expect(results).toHaveLength(148);
    expect(new Set(results.map((row) => row.cell_id)).size).toBe(148);
    expect(mediumOrdinal).toBe(48);
    expect(rows.filter((row) => row.event === 'stopped')).toHaveLength(0);
    expect(existsSync(`${path}.lock`)).toBe(false);
    expect(existsSync(join(directory, JOURNALS.pilot))).toBe(false);

    for (const [index, row] of results.entries()) {
      const request = requests[index];
      const job = jobById.get(row.cell_id);
      expect(job).toBeDefined();
      expect(request.resolution).toBe(job.resolution);
      if (job.carrier === 'vp8l') {
        const n = expectedPages.get(job.group_id);
        expect(Number.isInteger(row.page_count)).toBe(true);
        expect(row.page_count).toBe(n);
        expect(request.imageCount).toBe(n);
        expect(row.image_tokens).toBe(request.imageTokens);
        expect(row.usage.image_tokens).toBe(request.imageTokens);
        if (job.resolution === 'MEDIA_RESOLUTION_MEDIUM') {
          expect(request.imageTokens).toBe(528 * n + 16 * request.k);
          expect(request.k).toBeGreaterThanOrEqual(0);
          expect(request.k).toBeLessThanOrEqual(n);
        } else if (job.resolution === 'MEDIA_RESOLUTION_LOW') {
          expect(request.imageTokens).toBe(266 * n);
        } else expect(request.imageTokens).toBe(1_081 * n);
      } else {
        expect(request.imageCount).toBe(0);
        expect(row.image_tokens).toBeNull();
        expect(row.usage.image_tokens).toBeNull();
      }
    }

    const beforeResume = readFileSync(path);
    const resumed = await runMedium(directory, fetchImpl);
    expect(resumed.stopped).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(148);
    expect(readFileSync(path)).toEqual(beforeResume);
    expect(existsSync(`${path}.lock`)).toBe(false);

    const report = await collectW2(directory, 'medium');
    expect(report.gate_a).toMatchObject({
      data_status: 'MEASURED',
      itt: { planned: 148, eligible: 148, finished: 148, missing: 0, incomplete: 0, unknown: 0 },
      image_token_guard: { allowed: [528, 544], failures: [] },
    });
    const markdown = await renderW2Report(directory, 'medium');
    expect(markdown).toContain('Gate A: ');
    expect(markdown).toContain('VP8L_SURVIVES=');
    expect(markdown).toContain('Stage D=');
    expect(markdown).toContain('W4 raster=');
    expect(markdown).toContain('direct_medium_pure');
    expect(markdown).toContain('direct_medium_fs');
  }, 120_000);

  // * Defect: the first off-grid aggregate must stop before call three and remain poisonous even if its stopped row is lost.
  it('fail-fast stops on the second medium token anomaly and fail-closed resume survives stopped-row loss and later valid history', async () => {
    const directory = scratchDirectory();
    const path = await seedNonMediumTerminals(directory);
    const requests = [];
    const fetchImpl = vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body);
      const images = body.contents[0].parts.filter((part) => part.inlineData?.mimeType === 'image/webp');
      expect(images.length).toBeGreaterThan(0);
      const n = images.length;
      requests.push({ n });
      const imageTokens = 528 * n + (requests.length === 1 ? 0 : 8);
      return jsonResponse(mediumPayload('', { imageTokens }));
    });
    const outcome = await runMedium(directory, fetchImpl);
    const rows = createJournal(path).readAll();
    const results = rows.filter((row) => row.event === 'result');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(results).toHaveLength(2);
    expect(requests.map((request) => request.n)).toEqual(results.map((row) => row.page_count));
    expect(results[0].image_tokens).toBe(528 * requests[0].n);
    expect(results[1].image_tokens).toBe(528 * requests[1].n + 8);
    const expectedReason = `medium_image_tokens_expected_528_or_544_per_page_for_${requests[1].n}_pages_actual_${528 * requests[1].n + 8}`;
    expect(outcome.stopped).toBe(expectedReason);
    expect(rows.filter((row) => row.event === 'stopped')).toHaveLength(1);
    expect(rows.at(-1)).toMatchObject({ event: 'stopped', reason: expectedReason });
    expect(existsSync(`${path}.lock`)).toBe(false);

    for (const allowFormatResume of [undefined, true]) {
      const resumeFetch = vi.fn(async () => { throw new Error('unresolved image guard reached provider'); });
      await expect(runMedium(directory, resumeFetch, { allowFormatResume })).rejects.toThrow(expectedReason);
      expect(resumeFetch).not.toHaveBeenCalled();
      expect(existsSync(`${path}.lock`)).toBe(false);
    }

    const report = await collectW2(directory, 'medium');
    expect(report.gate_a).toMatchObject({
      status: 'PARTIAL',
      data_status: 'PARTIAL',
      VP8L_SURVIVES: false,
      stage_d_allowed: false,
      w4_raster_allowed: false,
      selected_arm: null,
    });
    expect(report.gate_a.image_token_guard.failures).toEqual([{
      cell_id: results[1].cell_id,
      reason: expectedReason,
    }]);

    const resultOnlyDirectory = scratchDirectory();
    const resultOnlyPath = join(resultOnlyDirectory, JOURNALS.medium);
    const journal = createJournal(resultOnlyPath);
    const validN = requests[1].n;
    const laterValid = {
      ...results[1],
      image_tokens: 544 * validN,
      usage: { ...results[1].usage, image_tokens: 544 * validN },
    };
    for (const row of [results[0], results[1], laterValid]) journal.append(row);
    const resultOnlyFetch = vi.fn(async () => { throw new Error('result-only invalid history reached provider'); });
    await expect(runMedium(resultOnlyDirectory, resultOnlyFetch, { allowFormatResume: true })).rejects.toThrow(expectedReason);
    expect(resultOnlyFetch).not.toHaveBeenCalled();
    expect(existsSync(`${resultOnlyPath}.lock`)).toBe(false);
    const resultOnlyReport = await collectW2(resultOnlyDirectory, 'medium');
    expect(resultOnlyReport.gate_a.image_token_guard.failures).toContainEqual({
      cell_id: results[1].cell_id,
      reason: expectedReason,
    });
  }, 120_000);

  // * Defect: HTTP 200 without IMAGE telemetry is not a zero-token observation and cannot be resumed as a valid cell.
  it('stops after the first medium response with missing IMAGE modality and blocks resume', async () => {
    const directory = scratchDirectory();
    const path = await seedNonMediumTerminals(directory);
    const fetchImpl = vi.fn(async () => jsonResponse(mediumPayload('', { imageTokens: null })));
    const outcome = await runMedium(directory, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(outcome.stopped).toMatch(/^medium_image_tokens_.*actual_null$/u);
    const rows = createJournal(path).readAll();
    expect(rows.filter((row) => row.event === 'result')).toHaveLength(1);
    expect(rows.at(-1)).toMatchObject({ event: 'stopped', reason: outcome.stopped });
    expect(existsSync(`${path}.lock`)).toBe(false);
    const resumeFetch = vi.fn(async () => { throw new Error('missing modality reached provider on resume'); });
    await expect(runMedium(directory, resumeFetch, { allowFormatResume: true })).rejects.toThrow(outcome.stopped);
    expect(resumeFetch).not.toHaveBeenCalled();
    expect(existsSync(`${path}.lock`)).toBe(false);
    const report = await collectW2(directory, 'medium');
    expect(report.gate_a.data_status).toBe('PARTIAL');
    expect(report.gate_a.image_token_guard.failures).toHaveLength(1);
    expect(report.gate_a.image_token_guard.failures[0].reason).toBe(outcome.stopped);
  }, 120_000);

  // * Defect: a fatal HTTP response must win over the image guard and secrets must not leak into the physical journal.
  it('stops medium on redacted HTTP 403 without usage and releases the lock', async () => {
    const directory = scratchDirectory();
    const path = await seedNonMediumTerminals(directory);
    const values = [
      'AIzaSyntheticMediumKey1234567890',
      'usr-medium-sensitive-001',
      'acct-medium-sensitive-002',
      'prj-medium-sensitive-003',
    ];
    const payload = {
      error: {
        code: 403,
        message: `user_id=${values[1]}; account_id=${values[2]}; project_id=${values[3]}; credential=${values[0]}`,
        details: JSON.stringify({ nested: { user_id: values[1], account_id: values[2], project_id: values[3] } }),
      },
    };
    const fetchImpl = vi.fn(async () => jsonResponse(payload, 403));
    const outcome = await runMedium(directory, fetchImpl, { apiKey: values[0] });
    const archived = readFileSync(path, 'utf8');
    expect(outcome.stopped).toBe('http_403');
    expect(outcome.stopped).not.toContain('medium_image_tokens');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(existsSync(`${path}.lock`)).toBe(false);
    for (const value of values) expect(archived).not.toContain(value);
    expect(archived).toContain('[REDACTED_SECRET]');
    const rows = createJournal(path).readAll();
    expect(rows.filter((row) => row.event === 'result')).toHaveLength(1);
    expect(rows.at(-1)).toMatchObject({ event: 'stopped', reason: 'http_403' });
  }, 120_000);

  // * Defect: pre-dispatch budget rejection must not spend, append a fake stop, or strand the writer lock.
  it('rejects medium before fetch at the same-UTC-day $40 soft stop and cleans the lock', async () => {
    const directory = scratchDirectory();
    createJournal(join(directory, JOURNALS.pilot)).append({
      event: 'result',
      cell_id: 'synthetic-prior-day-spend',
      at: FIXED_NOW,
      observed_usd: null,
      estimated_usd: 40,
    });
    const fetchImpl = vi.fn(async () => { throw new Error('daily soft stop reached provider'); });
    await expect(runMedium(directory, fetchImpl, { startNow: FIXED_NOW })).rejects.toThrow('daily_soft_stop_reached');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(existsSync(join(directory, `${JOURNALS.medium}.lock`))).toBe(false);
    expect(createJournal(join(directory, JOURNALS.medium)).readAll()).toEqual([]);
  }, 120_000);
});

describe('V5-W3-Tail medium image arithmetic', () => {
  const job = { carrier: 'vp8l', resolution: 'MEDIA_RESOLUTION_MEDIUM', route: 'direct-google' };
  const dispatch = (imageTokens, status = 200) => ({ http_status: status, usage: { image_tokens: imageTokens } });

  // * Defect: off-grid values, fractional pages, another resolution's tariff, and non-numeric telemetry must not pass as 528/544.
  it('accepts exactly 528*N+16*k for integer k in 0..N and rejects dense off-grid values', () => {
    const valid = new Map([
      [1, [528, 544]],
      [2, [1_056, 1_072, 1_088]],
      [3, [1_584, 1_600, 1_616, 1_632]],
    ]);
    const invalid = new Map([
      [1, [512, 527, 536, 545, 560, 266, 1_081, 0, -528]],
      [2, [528, 544, 1_040, 1_064, 1_096, 1_104]],
      [3, [1_568, 1_592, 1_648]],
    ]);
    for (const [n, values] of valid) for (const imageTokens of values) {
      expect(mediumImageTokenFailure(job, dispatch(imageTokens), n), `N=${n} image=${imageTokens}`).toBeNull();
    }
    for (const [n, values] of invalid) for (const imageTokens of values) {
      expect(mediumImageTokenFailure(job, dispatch(imageTokens), n), `N=${n} image=${imageTokens}`)
        .toContain(`medium_image_tokens_expected_528_or_544_per_page_for_${n}_pages_actual_`);
    }
    for (const imageTokens of [null, undefined, NaN, Infinity, '528', 528.5, true]) {
      expect(mediumImageTokenFailure(job, dispatch(imageTokens), 1)).toContain('medium_image_tokens_expected_528_or_544_per_page_for_1_pages_actual_');
    }
  });

  // * Defect: a token total cannot repair missing or non-integral physical page provenance.
  it('rejects every invalid page count before considering otherwise valid token totals', () => {
    for (const pages of [0, -1, 1.5, null, undefined, '2', NaN, Infinity]) {
      expect(mediumImageTokenFailure(job, dispatch(1_056), pages))
        .toBe(`medium_image_tokens_missing_or_invalid_page_count_${String(pages)}`);
    }
  });

  // * Defect: the medium Direct guard must not invent failures for text, other resolutions/routes, or non-2xx HTTP outcomes.
  it('excludes non-medium, non-Direct, and non-2xx evidence even with null image and page telemetry', () => {
    for (const resolution of ['MEDIA_RESOLUTION_LOW', 'MEDIA_RESOLUTION_HIGH', 'MEDIA_RESOLUTION_ULTRA_HIGH', null]) {
      expect(mediumImageTokenFailure({ ...job, resolution }, dispatch(null), null)).toBeNull();
    }
    expect(mediumImageTokenFailure({ ...job, carrier: 'text' }, dispatch(null), null)).toBeNull();
    expect(mediumImageTokenFailure({ ...job, route: 'openrouter' }, dispatch(null), null)).toBeNull();
    for (const httpStatus of [199, 300, 403, 429, 500, null]) {
      expect(mediumImageTokenFailure(job, dispatch(null, httpStatus), null)).toBeNull();
    }
  });
});

describe('V5-W3-Tail suspicious runner probes', () => {
  // * Defect: cleanup must never turn an empty relay variable into a CWD-relative mkdir/rm, and relay-owned dirs must survive test cleanup.
  it('cleans only owned system-temp dirs for unset/empty AGENTRELAY_TEMP and preserves relay contents', () => {
    const originalRelay = process.env.AGENTRELAY_TEMP;
    const outer = mkdtempSync(join(tmpdir(), 'pxpipe-w2a-relay-probe-'));
    try {
      delete process.env.AGENTRELAY_TEMP;
      const unsetDirectory = scratchDirectory();
      process.env.AGENTRELAY_TEMP = '';
      const emptyDirectory = scratchDirectory();
      for (const directory of [unsetDirectory, emptyDirectory]) {
        expect(dirname(directory)).toBe(tmpdir());
        expect(directory.startsWith(process.cwd())).toBe(false);
        expect(ownedTemporaryDirectories.has(directory)).toBe(true);
      }

      const relay = join(outer, 'relay');
      mkdirSync(relay);
      process.env.AGENTRELAY_TEMP = relay;
      const relayDirectory = scratchDirectory();
      expect(dirname(relayDirectory)).toBe(relay);
      expect(ownedTemporaryDirectories.has(relayDirectory)).toBe(false);
      cleanupOwnedTemporaryDirectories();
      expect(existsSync(unsetDirectory)).toBe(false);
      expect(existsSync(emptyDirectory)).toBe(false);
      expect(existsSync(relayDirectory)).toBe(true);
    } finally {
      if (originalRelay === undefined) delete process.env.AGENTRELAY_TEMP;
      else process.env.AGENTRELAY_TEMP = originalRelay;
      rmSync(outer, { recursive: true, force: true });
    }
  });

  // * Defect: a provider non-ok outcome with valid IMAGE telemetry is an ITT failure, while missing telemetry must still fail closed.
  it.each([
    { kind: 'MAX_TOKENS', missingImage: false, expectedCalls: 2, expectedStop: 'http_403' },
    { kind: 'MAX_TOKENS', missingImage: true, expectedCalls: 1, expectedStop: 'medium_image_tokens_' },
    { kind: 'block', missingImage: false, expectedCalls: 2, expectedStop: 'http_403' },
    { kind: 'block', missingImage: true, expectedCalls: 1, expectedStop: 'medium_image_tokens_' },
  ])('distinguishes $kind valid versus missing IMAGE telemetry', async ({ kind, missingImage, expectedCalls, expectedStop }) => {
    const directory = scratchDirectory();
    const path = await seedNonMediumTerminals(directory);
    const fetchImpl = vi.fn(async (_url, init) => {
      if (fetchImpl.mock.calls.length > 1) return jsonResponse({ error: { code: 403, message: 'synthetic probe terminator' } }, 403);
      const body = JSON.parse(init.body);
      const n = body.contents[0].parts.filter((part) => part.inlineData?.mimeType === 'image/webp').length;
      expect(n).toBeGreaterThan(0);
      return jsonResponse(mediumPayload('', {
        imageTokens: missingImage ? null : 528 * n,
        finishReason: kind === 'MAX_TOKENS' ? 'MAX_TOKENS' : 'STOP',
        blocked: kind === 'block',
      }));
    });
    const outcome = await runMedium(directory, fetchImpl);
    const rows = createJournal(path).readAll();
    expect(fetchImpl).toHaveBeenCalledTimes(expectedCalls);
    expect(rows.find((row) => row.event === 'result')?.ok).toBe(false);
    if (expectedStop === 'http_403') expect(outcome.stopped).toBe('http_403');
    else expect(outcome.stopped).toContain(expectedStop);
    expect(existsSync(`${path}.lock`)).toBe(false);
    const report = await collectW2(directory, 'medium');
    if (missingImage) expect(report.gate_a.image_token_guard.failures).toHaveLength(1);
    else expect(report.gate_a.image_token_guard.failures).toEqual([]);
  }, 120_000);
});
