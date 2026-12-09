import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DailyBudgetGuard } from './budget-v5.mjs';
import { estimateOpenRouterCostUsd, MODELS } from './client-v5.mjs';
import { createJournal, loadBudgetFromJournals } from './journal-v5.mjs';
import { planningPrice, runW2b, strictObject } from './w2b-runner.mjs';

const PROMPT_TOKENS = 1_000;
const FIXED_NOW = Date.parse('2033-05-06T12:00:00.000Z');
const OPENROUTER_KEY = 'sk-or-v1-w2bSyntheticOfflineKey000000';
const GOOGLE_KEY = 'AIzaW2bSyntheticOfflineKey1234567890';
const RESPONSE_SCHEMA = strictObject({ answer: { type: 'string' } });
const ownedTemporaryDirectories = new Set();

function scratchDirectory() {
  const relayRoot = process.env.AGENTRELAY_TEMP;
  const directory = mkdtempSync(join(relayRoot ?? tmpdir(), 'pxpipe-w2b-runner-'));
  if (!relayRoot) ownedTemporaryDirectories.add(directory);
  return directory;
}

function syntheticEnv(directory) {
  const path = join(directory, 'research.env');
  writeFileSync(path, `OPENROUTER_KEY=${OPENROUTER_KEY}\nGEMINI_API_KEY=${GOOGLE_KEY}\n`, 'utf8');
  return path;
}

function jsonResponse(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function successPayload(cost, content = '{"answer":"ok"}', promptTokens = PROMPT_TOKENS) {
  return {
    id: 'synthetic-w2b-f4-generation',
    model: MODELS.hydrogen,
    provider: 'Synthetic Offline Provider',
    service_tier: 'flex',
    choices: [{ message: { content }, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: 12,
      prompt_tokens_details: { cached_tokens: 0 },
      cost,
    },
  };
}

function forbiddenPayload(cost) {
  return {
    error: {
      code: 403,
      message: 'Synthetic offline forbidden response',
      metadata: { billed: true, provider_name: 'Synthetic Offline Provider' },
    },
    usage: {
      prompt_tokens: PROMPT_TOKENS,
      completion_tokens: 0,
      prompt_tokens_details: { cached_tokens: 0 },
      cost,
    },
  };
}

function gradeAnswer(value) {
  return {
    valid: typeof value?.answer === 'string',
    exact: value?.answer === 'ok',
  };
}

function prepareRequest() {
  return {
    route: 'openrouter',
    model: MODELS.hydrogen,
    effort: 'low',
    schema: RESPONSE_SCHEMA,
    schemaName: 'w2b_f4_response',
    messages: [{ role: 'user', content: 'Return only {"answer":"ok"} for this synthetic contract check.' }],
    promptTokens: PROMPT_TOKENS,
    grade: gradeAnswer,
    metrics: { contract: 'F4' },
  };
}

function planCell(cellId, cluster, leg) {
  return {
    cell_id: cellId,
    arm: 'runner-contract',
    cluster,
    pair_id: `${cluster}-pair`,
    leg,
    planning_usd: planningPrice(PROMPT_TOKENS),
    planning_prompt_tokens: PROMPT_TOKENS,
  };
}

function stageConfig(stage, cells, overrides = {}) {
  return {
    wave: 'V5-W2B',
    version: 'F4-RED-1',
    journalStem: 'raw-w2b-f4-contract',
    stage,
    cells,
    identity: { fixture: 'synthetic-offline-f4' },
    prepare: prepareRequest,
    ...overrides,
  };
}

function journalPath(directory, config) {
  return join(directory, `${config.journalStem}-${config.stage}.jsonl`);
}

function journalFor(directory, config) {
  return createJournal(journalPath(directory, config));
}

function liveOptions(directory, fetchImpl, overrides = {}) {
  return { mode: 'live', directory, envPath: syntheticEnv(directory), fetchImpl, maxRetries: 0, ...overrides };
}

function replayedBudget(directory, now = Date.now()) {
  const guard = new DailyBudgetGuard({ now: () => now });
  const paths = readdirSync(directory).filter((name) => /^raw-.*\.jsonl$/u.test(name) && !name.includes('discarded'))
    .sort().map((name) => join(directory, name));
  loadBudgetFromJournals(guard, paths);
  return guard.summary(now);
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const directory of ownedTemporaryDirectories) rmSync(directory, { recursive: true, force: true });
  ownedTemporaryDirectories.clear();
});

describe('V5-W2B F4 interrupted execution', () => {
  // * Defect: a terminal result before the HTTP stop check burns a priced cell instead of resuming it.
  it('preserves a priced HTTP 403 attempt and resumes the pending cell exactly once', async () => {
    const directory = scratchDirectory();
    const cells = [planCell('http-1', 'http', 'first'), planCell('http-2', 'http', 'second')];
    const config = stageConfig('http-resume', cells);
    const journal = journalFor(directory, config);
    const firstCost = 0.001;
    const forbiddenCost = 0.002;
    const retryCost = 0.003;
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      if (calls === 2) return jsonResponse(forbiddenPayload(forbiddenCost), 403);
      return jsonResponse(successPayload(calls === 1 ? firstCost : retryCost));
    });
    const options = {
      mode: 'live',
      directory,
      envPath: syntheticEnv(directory),
      fetchImpl,
      maxRetries: 0,
    };

    await expect(runW2b(config, options)).rejects.toThrow();

    const stoppedRows = journal.readAll();
    const stoppedResponse = stoppedRows.find((row) => row.event === 'attempt_response' && row.cell_id === 'http-2');
    expect(stoppedResponse?.billing).toMatchObject({ observed_usd: forbiddenCost });
    expect(stoppedRows.find((row) => row.event === 'stopped' && row.cell_id === 'http-2'))
      .toMatchObject({ reason: 'http_403' });
    expect.soft(stoppedRows.filter((row) => row.event === 'attempt_charge' && row.cell_id === 'http-2'))
      .toHaveLength(1);
    expect.soft(stoppedRows.filter((row) => row.event === 'result' && row.cell_id === 'http-2')).toHaveLength(0);

    const resumed = await runW2b(config, { ...options, resume: true });
    expect(resumed.completed_cells).toBe(2);
    expect(fetchImpl).toHaveBeenCalledTimes(3);

    const completedRows = journal.readAll();
    const repeated = await runW2b(config, { ...options, resume: true });
    expect(repeated.completed_cells).toBe(2);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(journal.readAll()).toEqual(completedRows);

    const charges = completedRows.filter((row) => row.event === 'attempt_charge' && row.cell_id === 'http-2');
    expect(charges).toHaveLength(1);
    expect(charges[0]).toMatchObject({ attempt_id: 'http-2:1', observed_usd: forbiddenCost });
    const results = completedRows.filter((row) => row.event === 'result');
    expect(results).toHaveLength(2);
    expect(results.filter((row) => row.cell_id === 'http-1')).toHaveLength(1);
    const retryResult = results.find((row) => row.cell_id === 'http-2');
    expect(retryResult).toMatchObject({
      attempt_id: 'http-2:2',
      attempts: 2,
      ok: true,
      http_status: 200,
      exact_itt: true,
    });
    expect(retryResult.api_total_usd).toBeCloseTo(forbiddenCost + retryCost, 12);
    expect(retryResult.attempts_spend_usd).toBeCloseTo(forbiddenCost + retryCost, 12);
    expect([...journal.completedIds()].sort()).toEqual(['http-1', 'http-2']);
  });

  // * Defect: a terminal result after a transport error makes the documented not_sent recovery invalid.
  it('retries a transport failure once after independently proven not_sent recovery', async () => {
    const directory = scratchDirectory();
    const cells = [planCell('transport-1', 'transport', 'only')];
    const config = stageConfig('transport-recovery', cells);
    const journal = journalFor(directory, config);
    const successCost = 0.004;
    let wireCalls = 0;
    let providerReceipts = 0;
    const fetchImpl = vi.fn(async () => {
      wireCalls += 1;
      if (wireCalls === 1) {
        const error = new Error('Synthetic ECONNRESET before provider receipt');
        error.code = 'ECONNRESET';
        throw error;
      }
      providerReceipts += 1;
      return jsonResponse(successPayload(successCost));
    });
    const options = {
      mode: 'live',
      directory,
      envPath: syntheticEnv(directory),
      fetchImpl,
      maxRetries: 0,
    };

    await expect(runW2b(config, options)).rejects.toThrow();

    const stoppedRows = journal.readAll();
    const started = stoppedRows.filter((row) => row.event === 'attempt_started');
    expect(started).toHaveLength(1);
    expect(stoppedRows.filter((row) => row.event === 'attempt_error')).toHaveLength(1);
    expect(stoppedRows.find((row) => row.event === 'stopped')).toMatchObject({
      reason: 'unknown_request_outcome',
      attempt_id: started[0].attempt_id,
    });
    expect.soft(stoppedRows.filter((row) => row.event === 'result')).toHaveLength(0);

    await expect(runW2b(config, { ...options, resume: true })).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(journal.readAll()).toEqual(stoppedRows);

    expect(providerReceipts).toBe(0);
    journal.append({
      event: 'recovery',
      attempt_id: started[0].attempt_id,
      evidence: `Independent offline provider receipt ledger: zero requests received for ${started[0].attempt_id}`,
      resolution: 'not_sent',
    });

    const resumed = await runW2b(config, { ...options, resume: true });
    expect(resumed.completed_cells).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(providerReceipts).toBe(1);

    const completedRows = journal.readAll();
    const repeated = await runW2b(config, { ...options, resume: true });
    expect(repeated.completed_cells).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(journal.readAll()).toEqual(completedRows);

    expect(completedRows.filter((row) => row.event === 'attempt_started')).toHaveLength(2);
    expect(completedRows.filter((row) => row.event === 'recovery')).toHaveLength(1);
    expect(completedRows.filter((row) => row.event === 'attempt_charge' && row.attempt_id === started[0].attempt_id))
      .toHaveLength(0);
    const results = completedRows.filter((row) => row.event === 'result');
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      cell_id: 'transport-1',
      attempt_id: 'transport-1:2',
      attempts: 2,
      ok: true,
      http_status: 200,
      exact_itt: true,
      api_total_usd: successCost,
    });
    expect([...journal.completedIds()]).toEqual(['transport-1']);
  });
});


describe('V5-W2B budget replay and attempt accounting', () => {
  // * Defect: ignoring a live UTC journal, honoring discarded spend, or imposing a micro-cap changes paid execution.
  it('replays current UTC raw journals, excludes discarded spend, and allows work above the pilot threshold', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(FIXED_NOW);
    const directory = scratchDirectory();
    createJournal(join(directory, 'raw-prior.jsonl')).append({ event: 'attempt_charge', at: FIXED_NOW, observed_usd: 20 });
    createJournal(join(directory, 'raw-previous-day.jsonl')).append({
      event: 'result', at: FIXED_NOW - 86_400_000, observed_usd: 30,
    });
    createJournal(join(directory, 'raw-discarded.jsonl')).append({ event: 'result', at: FIXED_NOW, observed_usd: 100 });
    createJournal(join(directory, 'raw-w2b-f4-contract-pilot.jsonl')).append({
      event: 'result', at: FIXED_NOW, ok: true, http_status: 200, observed_usd: 0,
    });
    const cells = [planCell('budget-1', 'budget', 'first'), planCell('budget-2', 'budget', 'second')];
    const config = stageConfig('budget-replay', cells, {
      pilotStages: ['pilot'],
      pilotPass: (rows) => rows.some((row) => row.event === 'result' && row.ok === true),
    });
    const costs = [0.6, 0.7];
    const fetchImpl = vi.fn(async () => jsonResponse(successPayload(costs[fetchImpl.mock.calls.length - 1])));

    const outcome = await runW2b(config, liveOptions(directory, fetchImpl));

    expect(outcome.completed_cells).toBe(2);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const budget = replayedBudget(directory, FIXED_NOW);
    expect(budget.total_spent_usd).toBeCloseTo(21.3, 9);
    expect(budget.confirmed_openrouter_usd).toBeCloseTo(21.3, 9);
    expect(budget.tripped).toBe(false);
  });

  // * Defect: an exhausted daily valve must refuse the wire request rather than discover overspend afterwards.
  it('stops before HTTP when replayed spend plus the next estimate crosses forty dollars', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(FIXED_NOW);
    const directory = scratchDirectory();
    createJournal(join(directory, 'raw-exhausted.jsonl')).append({ event: 'attempt_charge', at: FIXED_NOW, observed_usd: 39.999 });
    const config = stageConfig('budget-exhausted', [planCell('exhausted-1', 'budget', 'only')]);
    const journal = journalFor(directory, config);
    const fetchImpl = vi.fn(async () => { throw new Error('exhausted budget must not reach HTTP'); });

    await expect(runW2b(config, liveOptions(directory, fetchImpl))).rejects.toThrow('daily_soft_stop_reached');

    expect(fetchImpl).not.toHaveBeenCalled();
    const rows = journal.readAll();
    expect(rows.filter((row) => row.event === 'attempt_started')).toHaveLength(0);
    expect(rows.filter((row) => row.event === 'result')).toHaveLength(0);
    expect(rows.find((row) => row.event === 'stopped')).toMatchObject({ reason: 'daily_soft_stop_reached' });
    expect(existsSync(join(directory, '.w2b-live.lock'))).toBe(false);
    expect(existsSync(`${journalPath(directory, config)}.lock`)).toBe(false);
  });

  // * Defect: summing both per-attempt charges and the aggregate result bills an ambiguous retry twice during replay.
  it.each([
    { name: 'ambiguous 502 hold then observed 200', status: 502, firstObserved: null },
    { name: 'explicitly unbilled 429 then observed 200', status: 429, firstObserved: 0 },
  ])('accounts every wire attempt exactly once: $name', async ({ status, firstObserved }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date', 'performance'] });
    vi.setSystemTime(FIXED_NOW);
    const directory = scratchDirectory();
    const config = stageConfig(`attempt-fees-${status}`, [planCell(`fee-${status}`, 'fees', 'only')]);
    const journal = journalFor(directory, config);
    const finalCost = 0.004;
    const fetchImpl = vi.fn(async () => {
      if (fetchImpl.mock.calls.length === 1) {
        const payload = {
          error: { code: status, message: `Synthetic offline HTTP ${status}`, metadata: { billed: status !== 429 } },
        };
        return jsonResponse(payload, status, status === 429 ? { 'x-openrouter-billed': 'false' } : undefined);
      }
      return jsonResponse(successPayload(finalCost));
    });

    const pending = runW2b(config, liveOptions(directory, fetchImpl, { maxRetries: 1 }));
    await vi.runAllTimersAsync();
    const outcome = await pending;

    expect(outcome.completed_cells).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const rows = journal.readAll();
    expect(rows.filter((row) => row.event === 'attempt_response')).toHaveLength(2);
    const charges = rows.filter((row) => row.event === 'attempt_charge');
    expect(charges).toHaveLength(1);
    const firstSpend = charges[0].observed_usd ?? charges[0].estimated_usd ?? charges[0].held_usd ?? 0;
    if (status === 502) expect(firstSpend).toBeGreaterThan(0);
    else expect(firstSpend).toBe(0);
    if (firstObserved !== null) expect(charges[0].estimated_usd).toBe(firstObserved);
    const result = rows.find((row) => row.event === 'result');
    expect(result).toMatchObject({ attempts: 2, ok: true, exact_itt: true, attempts_count_billed: 1 });
    expect(result.api_total_usd).toBeCloseTo(firstSpend + finalCost, 12);
    expect(result.attempts_spend_usd).toBeCloseTo(firstSpend + finalCost, 12);
    expect(replayedBudget(directory, FIXED_NOW).total_spent_usd).toBeCloseTo(firstSpend + finalCost, 9);
  });
});

describe('V5-W2B lock and recovery boundaries', () => {
  // * Defect: omitting either writer lock permits a second live process to interleave paid requests or journal rows.
  it('excludes concurrent writers on both lock scopes and releases only owned locks', async () => {
    const directory = scratchDirectory();
    const firstConfig = stageConfig('lock-active', [planCell('lock-1', 'locks', 'only')]);
    let entered;
    let release;
    const firstEntered = new Promise((resolve) => { entered = resolve; });
    const firstFetch = vi.fn(async () => {
      entered();
      return new Promise((resolve) => { release = () => resolve(jsonResponse(successPayload(0.001))); });
    });
    const first = runW2b(firstConfig, liveOptions(directory, firstFetch));
    await firstEntered;

    const secondConfig = stageConfig('lock-competitor', [planCell('lock-2', 'locks', 'only')]);
    const secondFetch = vi.fn(async () => { throw new Error('concurrent HTTP is forbidden'); });
    await expect(runW2b(secondConfig, liveOptions(directory, secondFetch))).rejects.toThrow();
    expect(secondFetch).not.toHaveBeenCalled();
    expect(existsSync(join(directory, '.w2b-live.lock'))).toBe(true);

    release();
    await expect(first).resolves.toMatchObject({ completed_cells: 1 });
    expect(existsSync(join(directory, '.w2b-live.lock'))).toBe(false);
    expect(existsSync(`${journalPath(directory, firstConfig)}.lock`)).toBe(false);

    const thirdConfig = stageConfig('lock-journal', [planCell('lock-3', 'locks', 'only')]);
    const thirdPath = journalPath(directory, thirdConfig);
    writeFileSync(`${thirdPath}.lock`, '{"owner":"synthetic-offline-lock"}', 'utf8');
    const thirdFetch = vi.fn(async () => { throw new Error('journal lock must block HTTP'); });
    await expect(runW2b(thirdConfig, liveOptions(directory, thirdFetch))).rejects.toThrow();
    expect(thirdFetch).not.toHaveBeenCalled();
    expect(existsSync(thirdPath)).toBe(false);
    expect(existsSync(`${thirdPath}.lock`)).toBe(true);
    expect(existsSync(join(directory, '.w2b-live.lock'))).toBe(false);
  });

  // * Defect: premature terminal results make abandon recovery impossible and let an unresolved stage leak into another journal.
  it('blocks cross-journal launch, books an abandoned unknown attempt, and continues remaining cells', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(FIXED_NOW);
    const directory = scratchDirectory();
    const cells = [planCell('abandon-1', 'abandon', 'first'), planCell('abandon-2', 'abandon', 'second')];
    const config = stageConfig('abandon-recovery', cells);
    const journal = journalFor(directory, config);
    const successCost = 0.005;
    const fetchImpl = vi.fn(async () => {
      if (fetchImpl.mock.calls.length === 1) {
        const error = new Error('Synthetic offline ECONNRESET with unknown provider receipt');
        error.code = 'ECONNRESET';
        throw error;
      }
      return jsonResponse(successPayload(successCost));
    });
    const options = liveOptions(directory, fetchImpl);

    await expect(runW2b(config, options)).rejects.toThrow('unknown_request_outcome');
    const stoppedRows = journal.readAll();
    const started = stoppedRows.find((row) => row.event === 'attempt_started');
    expect(stoppedRows.filter((row) => row.event === 'result')).toHaveLength(0);

    await expect(runW2b(config, { ...options, resume: true })).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const otherConfig = stageConfig('abandon-cross-stage', [planCell('other-1', 'other', 'only')]);
    const otherFetch = vi.fn(async () => { throw new Error('cross-stage HTTP is forbidden'); });
    await expect(runW2b(otherConfig, liveOptions(directory, otherFetch))).rejects.toThrow();
    expect(otherFetch).not.toHaveBeenCalled();
    expect(existsSync(journalPath(directory, otherConfig))).toBe(false);

    journal.append({
      event: 'recovery',
      attempt_id: started.attempt_id,
      evidence: 'Independent offline provider ledger could not establish whether this request was received',
      resolution: 'abandon',
    });
    const resumed = await runW2b(config, { ...options, resume: true });

    expect(resumed.completed_cells).toBe(2);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const rows = journal.readAll();
    const charge = rows.find((row) => row.event === 'attempt_charge' && row.attempt_id === started.attempt_id);
    expect(charge.held_usd).toBe(started.hold_usd);
    const abandoned = rows.find((row) => row.event === 'abandoned');
    expect(abandoned).toMatchObject({
      cell_id: 'abandon-1', attempt_id: started.attempt_id, ok: false, exact_itt: false, billing_unknown: true,
    });
    expect(abandoned.attempts_spend_usd).toBe(started.hold_usd);
    expect(rows.find((row) => row.event === 'result' && row.cell_id === 'abandon-2')).toMatchObject({
      ok: true, exact_itt: true, observed_usd: successCost,
    });
    expect(replayedBudget(directory, FIXED_NOW).total_spent_usd).toBeCloseTo(started.hold_usd + successCost, 9);
    expect(existsSync(join(directory, '.w2b-live.lock'))).toBe(false);
    expect(existsSync(`${journalPath(directory, config)}.lock`)).toBe(false);
  });
});

describe('V5-W2B parser and archive hygiene', () => {
  // * Defect: bare-only parsing or accepting a schema mismatch corrupts ITT and can hide a sustained invalid-format rate.
  it('archives fenced JSON, rejects schema-invalid output, and stops further dispatch above five percent', async () => {
    const directory = scratchDirectory();
    const cells = [
      planCell('format-1', 'format', 'fenced'),
      planCell('format-2', 'format', 'schema'),
      planCell('format-3', 'format', 'unreached'),
    ];
    const config = stageConfig('parser-stop', cells);
    const journal = journalFor(directory, config);
    const fetchImpl = vi.fn(async () => {
      const call = fetchImpl.mock.calls.length;
      if (call === 1) return jsonResponse(successPayload(0.001, '```json\n{"answer":"ok"}\n```'));
      return jsonResponse(successPayload(0.001, '{"answer":42}'));
    });

    await expect(runW2b(config, liveOptions(directory, fetchImpl))).rejects.toThrow('invalid_format_rate');

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const rows = journal.readAll();
    const results = rows.filter((row) => row.event === 'result');
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({
      cell_id: 'format-1', schema_valid: true, strict_bare_json: false, fenced_json_valid: true,
      invalid_format: false, exact_itt: true,
    });
    expect(results[1]).toMatchObject({
      cell_id: 'format-2', schema_valid: false, invalid_format: true, exact_itt: false,
    });
    const stopped = rows.find((row) => row.event === 'stopped');
    expect(stopped).toMatchObject({ reason: 'invalid_format_rate', cell_id: 'format-2' });
    expect(stopped.format).toMatchObject({ invalid: 1, accepted: 2, rate: 0.5 });
    expect(rows.some((row) => row.cell_id === 'format-3')).toBe(false);
  });

  // * Defect: archiving provider diagnostics before redaction persists credentials and account identifiers in JSONL.
  it('redacts credentials and provider identifiers in successful, HTTP, raw-envelope, and transport archives', async () => {
    const userId = 'usr-w2b-offline-001';
    const accountId = 'acct-w2b-offline-002';
    const project = 'projects/12345';
    const bearer = 'syntheticBearerToken12345';
    const useful = 'Синтетическая русская диагностика остаётся доступной';
    const digest = '0123456789abcdef'.repeat(4);
    const secretText = `${useful}; OPENROUTER_KEY=${OPENROUTER_KEY}; GEMINI_API_KEY=${GOOGLE_KEY}; ` +
      `Authorization: Bearer ${bearer}; x-goog-api-key: ${GOOGLE_KEY}; user_id=${userId}; ` +
      `account_id=${accountId}; ${project}; evidence_sha256=${digest}`;
    const cases = [
      {
        stage: 'archive-200',
        respond: () => jsonResponse(successPayload(0.001, JSON.stringify({ answer: secretText }))),
        rejects: false,
      },
      {
        stage: 'archive-403',
        respond: () => jsonResponse({
          error: {
            code: 403,
            message: secretText,
            metadata: { billed: true, raw: { user_id: userId, account_id: accountId, detail: secretText } },
          },
          usage: { prompt_tokens: PROMPT_TOKENS, completion_tokens: 0, cost: 0 },
        }, 403),
        rejects: true,
      },
      {
        stage: 'archive-500',
        respond: () => new Response(secretText, { status: 500, headers: { 'content-type': 'text/plain' } }),
        rejects: false,
      },
      {
        stage: 'archive-transport',
        respond: () => { throw new Error(secretText); },
        rejects: true,
      },
    ];

    for (const item of cases) {
      const directory = scratchDirectory();
      const config = stageConfig(item.stage, [planCell(`${item.stage}-1`, 'archive', 'only')]);
      const run = runW2b(config, liveOptions(directory, item.respond));
      if (item.rejects) await expect(run).rejects.toThrow();
      else await expect(run).resolves.toMatchObject({ completed_cells: 1 });
      const archived = readFileSync(journalPath(directory, config), 'utf8');
      for (const marker of [OPENROUTER_KEY, GOOGLE_KEY, bearer, userId, accountId, project]) {
        expect.soft(archived, `${item.stage} leaked ${marker}`).not.toContain(marker);
      }
      expect(archived).toContain('[REDACTED_SECRET]');
      expect(archived).toContain(useful);
      expect(archived).toContain(digest);
    }
  });
});


describe('V5-W2B conservative fallback pricing', () => {
  // * Defect: an unlabeled successful OpenRouter route is Standard, but a flex estimate suppresses the safer fallback price.
  it('uses Standard for missing tier and usage.cost while preserving an observed receipt', async () => {
    const directory = scratchDirectory();
    const config = stageConfig('unlabeled-pricing', [
      planCell('unlabeled-1', 'pricing', 'estimated'),
      planCell('unlabeled-2', 'pricing', 'observed'),
    ]);
    const usage = { prompt_tokens: 2_000, completion_tokens: 40, cached_tokens: 0 };
    const expectedDefault = estimateOpenRouterCostUsd({ model: MODELS.hydrogen, serviceTier: 'default', usage });
    const flex = estimateOpenRouterCostUsd({ model: MODELS.hydrogen, serviceTier: 'flex', usage });
    const observedCost = 0.007;
    let wireCalls = 0;
    const fetchImpl = vi.fn(async (_url, init) => {
      if (init?.method !== 'POST') return jsonResponse({ error: { code: 404, message: 'Synthetic generation receipt unavailable' } }, 404);
      wireCalls += 1;
      if (wireCalls === 2) return jsonResponse(successPayload(observedCost));
      const payload = successPayload(undefined, '{"answer":"ok"}', usage.prompt_tokens);
      payload.service_tier = null;
      payload.usage.completion_tokens = usage.completion_tokens;
      payload.usage.prompt_tokens_details.cached_tokens = 0;
      return jsonResponse(payload);
    });

    const outcome = await runW2b(config, liveOptions(directory, fetchImpl));

    expect(outcome.completed_cells).toBe(2);
    expect(wireCalls).toBe(2);
    expect(expectedDefault).toBeCloseTo(flex * 2, 12);
    const results = createJournal(journalPath(directory, config)).readAll().filter((row) => row.event === 'result');
    expect.soft(results[0].estimated_usd).toBeCloseTo(expectedDefault, 12);
    expect.soft(results[0].estimated_usd).not.toBeCloseTo(flex, 12);
    expect(results[1]).toMatchObject({ observed_usd: observedCost, estimated_usd: null });
  });
});
