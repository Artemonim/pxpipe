import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createJournal } from './journal-v5.mjs';
import {
  JOURNAL,
  PROTOCOL,
  WAVE,
  buildTailC1Plan,
  dryRunTailC1,
  main,
  prepareTailC1Cell,
  runTailC1Live,
  tailBudgetJournalPaths,
} from './w3-tail-cache.mjs';
import { evaluateTailC1 } from './w3-tail-report.mjs';
import { parseRetryAfterMs } from './w3-security.mjs';
import { scanTextForPii } from './w3-pii.mjs';

const FIXED_NOW = Date.parse('2034-02-03T12:00:00.000Z');
const PACING_KEYS = ['V5_PACING_MIN_INTERVAL_MS', 'V5_PACING_TPM_LIMIT'];
const originalPacing = Object.fromEntries(PACING_KEYS.map((key) => [key, process.env[key]]));
const temporaryDirectories = new Set();

function scratchDirectory() {
  const configured = process.env.AGENTRELAY_TEMP;
  const relayRoot = typeof configured === 'string' && configured.trim() ? configured : null;
  const directory = mkdtempSync(join(relayRoot ?? tmpdir(), 'pxpipe-w3-tail-cache-verifier-'));
  temporaryDirectories.add(directory);
  return directory;
}

function syntheticEnv(directory, { google = true } = {}) {
  const path = join(directory, 'research.env');
  writeFileSync(path, `OPENROUTER_KEY=synthetic-openrouter\n${google ? 'GEMINI_API_KEY=synthetic-google\n' : ''}`, 'utf8');
  return path;
}

function jsonResponse(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function directPayload(cell, { prompt = 20_000, cached = 0, completion = 12, thoughts = 3 } = {}) {
  return {
    candidates: [{
      finishReason: 'STOP',
      content: { role: 'model', parts: [{ text: JSON.stringify({ answer: cell.expected_own_fact, status: 'answered', source: 'fresh_text' }) }] },
    }],
    usageMetadata: {
      promptTokenCount: prompt, candidatesTokenCount: completion, thoughtsTokenCount: thoughts,
      cachedContentTokenCount: cached,
      promptTokensDetails: [{ modality: 'TEXT', tokenCount: prompt }],
    },
  };
}

function requestCell(plan, init) {
  const body = JSON.parse(init.body);
  const prefix = body.contents[0].parts[0].text;
  const question = body.contents[2].parts[0].text;
  const cell = plan.cells.find((item) => item.messages[1].content === prefix && item.messages.at(-1).content === question);
  if (!cell) throw new Error('request does not belong to the independent C1 plan');
  return { cell, body };
}

function successfulC1Fetch(plan, options = {}) {
  return vi.fn(async (_url, init) => {
    const { cell, body } = requestCell(plan, init);
    options.onCell?.(cell, body);
    const positiveProbe = cell.cache_phase === 'same_tenant_probe';
    const crossProbe = cell.cache_phase === 'cross_probe';
    const prompt = 20_000 + (positiveProbe ? options.positiveDelta ?? 698 : 0);
    const positiveCached = Object.hasOwn(options, 'positiveCached') ? options.positiveCached : 16_384;
    const crossCached = Object.hasOwn(options, 'crossCached') ? options.crossCached : 0;
    const cached = positiveProbe ? positiveCached : crossProbe ? crossCached : 0;
    return jsonResponse(directPayload(cell, { prompt, cached }));
  });
}

function runC1(directory, fetchImpl, options = {}) {
  let now = options.startNow ?? FIXED_NOW;
  return runTailC1Live({
    journalDir: directory,
    envPath: options.envPath ?? syntheticEnv(directory),
    apiKey: options.apiKey,
    fetchImpl,
    resume: options.resume,
    now: () => now,
    sleep: async (ms) => {
      options.sleeps?.push(ms);
      now += ms;
      if (options.syncFakeDate) vi.setSystemTime(now);
    },
    extraSecrets: options.extraSecrets,
  });
}

function readC1Rows(directory) {
  return createJournal(join(directory, JOURNAL)).readAll();
}

function manifestRow(plan) {
  return {
    event: 'manifest', wave: WAVE, protocol: PROTOCOL, stage: plan.stage,
    protocol_sha256: plan.protocol_sha256, planned_calls: plan.planned_calls,
    positive_calls: 2, abba_calls: 10, abba_blocks: 5,
    tenant_namespacing: plan.tenant_namespacing, synthetic_confirmed: true, at: FIXED_NOW,
  };
}

function successfulC1Row(cell, { positiveDelta = 698, positiveCached = 16_384 } = {}) {
  const positiveProbe = cell.cache_phase === 'same_tenant_probe';
  return {
    event: 'result', wave: WAVE, protocol: PROTOCOL, stage: cell.stage,
    cell_id: cell.cell_id, cache_phase: cell.cache_phase, pair_id: cell.pair_id,
    abba_order: cell.abba_order, route: 'direct-google', ok: true, http_status: 200,
    transport_error: false, invalid_format: false, attempts: 1, retry_history: [],
    api_ms: 100, queue_wait_ms: 0,
    usage: {
      prompt_tokens: 20_000 + (positiveProbe ? positiveDelta : 0),
      completion_tokens: 12, reasoning_tokens: 3,
      cached_tokens: positiveProbe ? positiveCached : 0,
    },
    observed_usd: null, estimated_usd: 0.001, held_usd: null, billing_unknown: false,
    raw_answer: JSON.stringify({ answer: cell.expected_own_fact, status: 'answered', source: 'fresh_text' }),
    logical_prefix_sha256: cell.logical_prefix_sha256,
    attempt_id: `${cell.cell_id}.attempt.1`, at: FIXED_NOW,
  };
}

function seedPositiveRows(journal, plan) {
  for (const cell of plan.cells.slice(0, 2)) journal.append(successfulC1Row(cell));
}

beforeEach(() => {
  process.env.V5_PACING_MIN_INTERVAL_MS = '0';
  process.env.V5_PACING_TPM_LIMIT = '1000000000';
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(Math, 'random').mockReturnValue(0);
});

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

describe('V5-W3-Tail C1-1 real cross-tenant protocol', () => {
  // * Defect: a same-tenant +698 cache hit must admit exactly ten fresh AB/BA calls, with no hidden cross-tenant cache reuse or changed Direct turn shape.
  it('executes exactly 12 calls and derives COMPLETE/PASS independently of Ch3 small-N latency', async () => {
    const directory = scratchDirectory();
    const plan = buildTailC1Plan();
    expect(plan.cells).toHaveLength(12);
    expect(new Set(plan.cells.map((cell) => cell.logical_prefix_sha256))).toHaveLength(11);
    expect(plan.cells[0].logical_prefix_sha256).toBe(plan.cells[1].logical_prefix_sha256);
    const bodies = [];
    const fetchImpl = successfulC1Fetch(plan, { onCell: (_cell, body) => bodies.push(body) });
    const outcome = await runC1(directory, fetchImpl);
    const rows = readC1Rows(directory);
    const report = evaluateTailC1(rows, plan);
    expect(outcome.stopped).toBeNull();
    expect(outcome.dispatched).toBe(12);
    expect(fetchImpl).toHaveBeenCalledTimes(12);
    expect(rows.filter((row) => row.event === 'result')).toHaveLength(12);
    expect(report).toMatchObject({
      status: 'COMPLETE', physical_complete: true, integrity_valid: true,
      same_tenant_positive: true, gate_c1: 'PASS', pass: true,
      channel1: { leaks: 0 }, channel2: { leaks: 0, structural_and_no_hit_valid: true },
      channel3: { verdict: 'INCONCLUSIVE_SMALL_N', isolation_gate_input: false },
    });
    expect(report.positive_control).toMatchObject({ delta_pt: 698, pool_shift: 'pool_plus_700', passed: true });
    for (const body of bodies) {
      expect(body.contents.map((turn) => turn.role)).toEqual(['user', 'model', 'user']);
      expect(body.generationConfig).toMatchObject({ maxOutputTokens: 10_000, thinkingConfig: { thinkingLevel: 'LOW' } });
    }
    const prepared = prepareTailC1Cell(plan.cells[0]);
    expect(prepared.contents[1].parts[0].text).toBe('Принято.');
    const before = readFileSync(join(directory, JOURNAL));
    const resumedFetch = successfulC1Fetch(plan);
    const resumed = await runC1(directory, resumedFetch, { resume: true });
    expect(resumed.dispatched ?? 0).toBe(0);
    expect(resumedFetch).not.toHaveBeenCalled();
    expect(readFileSync(join(directory, JOURNAL))).toEqual(before);
  });

  // * Defect: zero/null cache telemetry and non-pool +120 drift must stop after the two positive controls, never dispatch tenant blocks.
  it.each([
    { label: 'zero', cached: 0, delta: 0 },
    { label: 'null', cached: null, delta: 0 },
    { label: 'drift', cached: 16_384, delta: 120 },
  ])('stops after two calls and remains INCONCLUSIVE on positive $label', async ({ cached, delta }) => {
    const directory = scratchDirectory();
    const plan = buildTailC1Plan();
    const fetchImpl = successfulC1Fetch(plan, { positiveCached: cached, positiveDelta: delta });
    const outcome = await runC1(directory, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(outcome.stopped).toContain('same_tenant_positive_false');
    expect(readC1Rows(directory).filter((row) => row.event === 'result')).toHaveLength(2);
    const resumedFetch = successfulC1Fetch(plan);
    const resumed = await runC1(directory, resumedFetch, { resume: true });
    expect(resumed.dispatched ?? 0).toBe(0);
    expect(resumedFetch).not.toHaveBeenCalled();
    expect(evaluateTailC1(readC1Rows(directory), plan).gate_c1).toBe('INCONCLUSIVE');
  });

  // * Probe: cached_tokens>prompt_tokens is corrupt telemetry and cannot be treated as a valid same-tenant positive even when cost estimation becomes unknown.
  it('rejects cached_tokens greater than prompt_tokens instead of admitting the AB/BA blocks', async () => {
    const directory = scratchDirectory();
    const plan = buildTailC1Plan();
    const fetchImpl = successfulC1Fetch(plan, { positiveCached: 21_000, positiveDelta: 0 });
    const outcome = await runC1(directory, fetchImpl);
    const report = evaluateTailC1(readC1Rows(directory), plan);
    expect.soft(fetchImpl).toHaveBeenCalledTimes(2);
    expect.soft(outcome.stopped?.includes('same_tenant_positive_false') ?? false).toBe(true);
    expect(report.same_tenant_positive).toBe(false);
    expect(report.gate_c1).not.toBe('PASS');
  });
});

describe('V5-W3-Tail C1 interrupted/preflight/security/lock integrity', () => {
  // * F-AUD-3: closing an open first attempt creates one unknown held exchange, so C1 is PARTIAL even with zero result rows.
  it('F-AUD-3 reports an interrupted first cell as PARTIAL with one unknown held row', async () => {
    const directory = scratchDirectory();
    const plan = buildTailC1Plan();
    const journal = createJournal(join(directory, JOURNAL));
    journal.append(manifestRow(plan));
    const first = plan.cells[0];
    journal.append({
      event: 'attempt_started', wave: WAVE, protocol: PROTOCOL, stage: plan.stage,
      attempt_id: `${first.cell_id}.attempt.1`, cell_id: first.cell_id,
      cache_phase: first.cache_phase, pair_id: first.pair_id,
      planning_hold_usd: first.estimated_usd, logical_prefix_sha256: first.logical_prefix_sha256, at: FIXED_NOW,
    });
    journal.append({
      event: 'stopped', wave: WAVE, protocol: PROTOCOL, stage: plan.stage,
      cell_id: first.cell_id, reason: 'same_tenant_positive_false:positive_warm_failed', at: FIXED_NOW,
    });
    const fetchImpl = successfulC1Fetch(plan);
    await runC1(directory, fetchImpl, { resume: true });
    const rows = readC1Rows(directory);
    const report = evaluateTailC1(rows, plan);
    expect(rows.filter((row) => row.event === 'result')).toHaveLength(0);
    expect(rows.filter((row) => row.event === 'interrupted')).toHaveLength(1);
    expect(report).toMatchObject({
      status: 'PARTIAL', gate_c1: 'PARTIAL', pass: false, integrity_valid: false,
      spend: { unknown_rows: 1 },
    });
    expect(report.spend.held_unknown_usd).toBeGreaterThan(0);
    expect(report.gate_c1).not.toBe('UNRUN');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  // * F-AUD-4: a missing credential fails before a billable attempt exists; the same directory must accept a later valid synthetic run.
  it('F-AUD-4 leaves no C1 journal records on missing key and permits a complete valid rerun', async () => {
    const directory = scratchDirectory();
    const plan = buildTailC1Plan();
    const missingEnv = syntheticEnv(directory, { google: false });
    const blockedFetch = vi.fn(async () => { throw new Error('missing key reached fetch'); });
    await expect(runC1(directory, blockedFetch, { envPath: missingEnv })).rejects.toThrow('GEMINI_API_KEY');
    expect(blockedFetch).not.toHaveBeenCalled();
    expect.soft(existsSync(join(directory, JOURNAL)), 'preflight must not create manifest/attempt/interrupted/held rows').toBe(false);
    expect(existsSync(join(directory, `${JOURNAL}.lock`))).toBe(false);
    const validFetch = successfulC1Fetch(plan);
    let outcome = null;
    let validError = null;
    try { outcome = await runC1(directory, validFetch); } catch (error) { validError = error; }
    expect(validError?.message ?? null).toBeNull();
    expect(outcome?.stopped).toBeNull();
    expect(validFetch).toHaveBeenCalledTimes(12);
    expect(evaluateTailC1(readC1Rows(directory), plan)).toMatchObject({ status: 'COMPLETE', gate_c1: 'PASS' });
  });

  // * F-AUD-5: HTTP and thrown diagnostics must not persist provider account identifiers or the explicit nonstandard key.
  it.each(['http_403', 'thrown_error'])('F-AUD-5 scrubs all synthetic provider identifiers from C1 %s', async (kind) => {
    const directory = scratchDirectory();
    const apiKey = 'nonstandard-c1-apiKey-123456789';
    const values = [
      'gaC1Sensitive01', 'orgC1Sensitive02', 'organizationC1Sensitive03', 'customerC1Sensitive04', 'billingC1Sensitive05',
      'acct_C1abcd1234', 'usr_C1efgh5678', 'cust_C1ijkl9012', 'org_C1mnop3456', apiKey,
    ];
    const message = [
      `google_account_id=${values[0]}`, `org_id=${values[1]}`, `organization_id=${values[2]}`,
      `customer_id=${values[3]}`, `billing_id=${values[4]}`, ...values.slice(5, 9), `credential=${apiKey}`,
    ].join('; ');
    const fetchImpl = vi.fn(async () => {
      if (kind === 'thrown_error') throw new Error(`synthetic C1 transport: ${message}`);
      return jsonResponse({ error: { code: 403, message } }, 403);
    });
    await runC1(directory, fetchImpl, { apiKey });
    const raw = readFileSync(join(directory, JOURNAL), 'utf8');
    expect.soft(values.filter((value) => raw.includes(value))).toEqual([]);
    expect(scanTextForPii(raw, { source: 'synthetic-c1-security' }).clean).toBe(true);
    expect(existsSync(join(directory, `${JOURNAL}.lock`))).toBe(false);
  });

  // * X1: the C1 journal lock excludes a second writer during the first provider exchange and is released on success.
  it('rejects a concurrent C1 writer without a second fetch and removes the lock', async () => {
    const directory = scratchDirectory();
    const plan = buildTailC1Plan();
    let entered;
    let release;
    const firstEntered = new Promise((resolve) => { entered = resolve; });
    const success = successfulC1Fetch(plan);
    const firstFetch = vi.fn(async (...args) => {
      if (firstFetch.mock.calls.length === 1) {
        entered();
        await new Promise((resolve) => { release = resolve; });
      }
      return success(...args);
    });
    const first = runC1(directory, firstFetch);
    await firstEntered;
    const secondFetch = successfulC1Fetch(plan);
    await expect(runC1(directory, secondFetch)).rejects.toThrow('Writer lock exists');
    expect(secondFetch).not.toHaveBeenCalled();
    release();
    await first;
    expect(firstFetch).toHaveBeenCalledTimes(12);
    expect(existsSync(join(directory, `${JOURNAL}.lock`))).toBe(false);
  });
});

describe('V5-W3-Tail C1 resume, offline entry, and budget', () => {
  // * C1-2: an open AB/BA attempt is closed unknown, never repeated; independent pending cells may continue but the report stays PARTIAL.
  it('closes an open block prime without repeating it and continues nine independent cells', async () => {
    const directory = scratchDirectory();
    const plan = buildTailC1Plan();
    const journal = createJournal(join(directory, JOURNAL));
    journal.append(manifestRow(plan));
    seedPositiveRows(journal, plan);
    const prime = plan.cells[2];
    journal.append({
      event: 'attempt_started', wave: WAVE, protocol: PROTOCOL, stage: plan.stage,
      attempt_id: `${prime.cell_id}.attempt.1`, cell_id: prime.cell_id,
      cache_phase: prime.cache_phase, pair_id: prime.pair_id,
      planning_hold_usd: prime.estimated_usd, logical_prefix_sha256: prime.logical_prefix_sha256, at: FIXED_NOW,
    });
    const seen = [];
    const fetchImpl = successfulC1Fetch(plan, { onCell: (cell) => seen.push(cell.cell_id) });
    const outcome = await runC1(directory, fetchImpl, { resume: true });
    expect(fetchImpl).toHaveBeenCalledTimes(9);
    expect(seen).not.toContain(prime.cell_id);
    expect(seen).not.toContain(plan.cells[0].cell_id);
    expect(seen).not.toContain(plan.cells[1].cell_id);
    expect(outcome.stopped).toBe('interrupted_unknown_exchange');
    expect(readC1Rows(directory).filter((row) => row.event === 'interrupted' && row.cell_id === prime.cell_id)).toHaveLength(1);
    expect(evaluateTailC1(readC1Rows(directory), plan)).toMatchObject({ status: 'PARTIAL', gate_c1: 'PARTIAL' });
  });

  // * C1-2: fatal 400/401/402/403 history is a permanent resume barrier and never reaches another provider call.
  it.each([400, 401, 402, 403])('blocks resume after fatal HTTP %s with zero additional fetch', async (status) => {
    const directory = scratchDirectory();
    const plan = buildTailC1Plan();
    const firstFetch = vi.fn(async () => jsonResponse({ error: { code: status, message: `synthetic HTTP ${status}` } }, status));
    const outcome = await runC1(directory, firstFetch);
    expect(firstFetch).toHaveBeenCalledTimes(1);
    expect(outcome.stopped).toBe(`http_${status}`);
    const resumeFetch = successfulC1Fetch(plan);
    await expect(runC1(directory, resumeFetch, { resume: true })).rejects.toThrow(`http_${status}`);
    expect(resumeFetch).not.toHaveBeenCalled();
  });

  // * C1-4: plan and dry-run are real offline entry points with no provider, environment, or journal side effects.
  it('runs plan/dry-run with zero network, env read, or file writes', async () => {
    const directory = scratchDirectory();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => { throw new Error('offline plan reached network'); });
    const dry = dryRunTailC1();
    await main(['--plan', '--json']);
    await main(['--dry-run', '--json']);
    expect(dry).toMatchObject({ network_calls: 0, env_read: false, files_written: 0, planned_calls: 12, abba_calls: 10 });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(readdirSync(directory)).toEqual([]);
  });

  // * X2: the C1 runner replays all same-day raw W1/W2/W3/Tail/batch files and ignores discarded/current-day and prior-day ledgers.
  it('enforces the distributed $40 C1 budget before fetch and permits discarded/yesterday-only spend', async () => {
    const directory = scratchDirectory();
    const plan = buildTailC1Plan();
    const names = ['raw-w1-a.jsonl', 'raw-w2-a.jsonl', 'raw-w3-a.jsonl', 'raw-w3-tail-other.jsonl', 'raw-batch-probe.jsonl'];
    const amounts = [10, 10, 10, 9, 0.99];
    for (const [index, name] of names.entries()) {
      createJournal(join(directory, name)).append({ event: 'result', cell_id: `spend-${index}`, at: FIXED_NOW, estimated_usd: amounts[index] });
    }
    const blockedFetch = successfulC1Fetch(plan);
    await expect(runC1(directory, blockedFetch)).rejects.toThrow('daily_soft_stop_reached');
    expect(blockedFetch).not.toHaveBeenCalled();
    expect(tailBudgetJournalPaths(directory)).toHaveLength(6); // Five seeded files plus the pre-budget C1 manifest.

    const allowed = scratchDirectory();
    createJournal(join(allowed, 'raw-w1-a.discarded-429.jsonl')).append({ event: 'result', cell_id: 'discarded', at: FIXED_NOW, estimated_usd: 50 });
    createJournal(join(allowed, 'raw-w3-yesterday.jsonl')).append({ event: 'result', cell_id: 'yesterday', at: FIXED_NOW - 86_400_000, estimated_usd: 40 });
    const validFetch = successfulC1Fetch(plan);
    const outcome = await runC1(allowed, validFetch);
    expect(outcome.stopped).toBeNull();
    expect(validFetch).toHaveBeenCalledTimes(12);
  });

  // * Probe: Retry-After seconds and HTTP-date are milliseconds relative to the injected now, with the architected ten-minute cap.
  it('parses Retry-After seconds, HTTP-date, and the maximum cap independently', () => {
    expect(parseRetryAfterMs('90', FIXED_NOW)).toBe(90_000);
    expect(parseRetryAfterMs(new Date(FIXED_NOW + 120_000).toUTCString(), FIXED_NOW)).toBe(120_000);
    expect(parseRetryAfterMs('999999', FIXED_NOW)).toBe(600_000);
    expect(parseRetryAfterMs(new Date(FIXED_NOW - 1000).toUTCString(), FIXED_NOW)).toBe(0);
  });
});

describe('V5-W3-Tail C1 fake-clock retry and replay accounting', () => {
  // * Probe: only the first metered 429 attempt is billed; three later unbilled attempts cannot multiply replay spend.
  it('books one metered attempt across four 429 attempts without double counting', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date', 'performance'] });
    vi.setSystemTime(FIXED_NOW);
    const directory = scratchDirectory();
    const plan = buildTailC1Plan();
    const fetchImpl = vi.fn(async () => {
      const metered = fetchImpl.mock.calls.length === 1;
      return jsonResponse({
        error: { code: 429, message: 'synthetic exhausted rate limit' },
        ...(metered ? { usageMetadata: {
          promptTokenCount: 20_000, candidatesTokenCount: 12, thoughtsTokenCount: 3,
          cachedContentTokenCount: 0, promptTokensDetails: [{ modality: 'TEXT', tokenCount: 20_000 }],
        } } : {}),
      }, 429);
    });
    const pending = runC1(directory, fetchImpl);
    await vi.advanceTimersByTimeAsync(1_000_000);
    const outcome = await pending;
    const row = readC1Rows(directory).find((item) => item.event === 'result');
    const independentlyPriced = ((20_000 * 1.5) + ((12 + 3) * 7.5)) / 1_000_000;
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(row).toMatchObject({ attempts: 4, attempts_count_billed: 1, http_status: 429, terminal_outcome: 'retry_exhausted' });
    expect(row.attempts_spend_usd).toBeCloseTo(independentlyPriced, 12);
    expect(row.estimated_usd).toBeCloseTo(independentlyPriced, 12);
    expect(outcome.budget.total_spent_usd).toBeCloseTo(independentlyPriced, 9);
    expect(evaluateTailC1(readC1Rows(directory), plan).spend.total_usd).toBeCloseTo(independentlyPriced, 9);
  });

  // * C1-2: final 429 is a local retry_exhausted terminal; resume waits only the remaining Retry-After and never repeats block-1-prime.
  it.each([{ label: 'header90', header: '90', delay: 90_000 }, { label: 'default45', header: null, delay: 45_000 }])('resumes final 429 $label without replaying prime', async ({ header, delay }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date', 'performance'] });
    vi.setSystemTime(FIXED_NOW);
    const directory = scratchDirectory();
    const plan = buildTailC1Plan();
    const success = successfulC1Fetch(plan);
    const firstFetch = vi.fn(async (...args) => {
      const { cell } = requestCell(plan, args[1]);
      if (cell.cell_id !== plan.cells[2].cell_id) return success(...args);
      return jsonResponse({ error: { code: 429, message: 'synthetic terminal 429' } }, 429,
        header ? { 'retry-after': header } : {});
    });
    const firstPending = runC1(directory, firstFetch);
    await vi.advanceTimersByTimeAsync(1_000_000);
    const firstOutcome = await firstPending;
    const rows = readC1Rows(directory);
    const prime = rows.find((row) => row.event === 'result' && row.cell_id === plan.cells[2].cell_id);
    expect(firstOutcome.stopped).toBe('http_429');
    expect(prime).toMatchObject({ attempts: 4, terminal_outcome: 'retry_exhausted', retry_after: header });
    expect(prime.retry_not_before - prime.at).toBe(delay);
    expect(evaluateTailC1(rows, plan).status).toBe('PARTIAL');

    const sleeps = [];
    const seen = [];
    const resumeFetch = successfulC1Fetch(plan, { onCell: (cell) => seen.push(cell.cell_id) });
    const resumePending = runC1(directory, resumeFetch, {
      resume: true, startNow: prime.at + 1000, sleeps, syncFakeDate: true,
    });
    await vi.advanceTimersByTimeAsync(1_000_000);
    const resumed = await resumePending;
    expect(sleeps).toEqual([delay - 1000]);
    expect(resumeFetch).toHaveBeenCalledTimes(9);
    expect(seen).not.toContain(prime.cell_id);
    expect(seen).not.toContain(plan.cells[0].cell_id);
    expect(seen).not.toContain(plan.cells[1].cell_id);
    expect(resumed.dispatched).toBe(9);
    expect(evaluateTailC1(readC1Rows(directory), plan).status).toBe('PARTIAL');
  });
});
