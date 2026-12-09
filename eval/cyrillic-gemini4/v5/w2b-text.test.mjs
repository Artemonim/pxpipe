import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { countTokens } from 'gpt-tokenizer/encoding/o200k_base';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildJsonSchemaResponseFormat, MODELS } from './client-v5.mjs';
import { createJournal } from './journal-v5.mjs';
import { fingerprint, runW2b } from './w2b-runner.mjs';
import { buildTextStage, TEXT_STAGES } from './w2b-text.mjs';
import {
  extractMemory,
  HISTORY_SEPARATOR,
  MEMORY_ARMS,
  MEMORY_TOKEN_LIMIT,
  memoryCases,
  memoryRepresentation,
  routerCases,
} from './w2b-text-fixtures.mjs';
import { hybridRank, retrievalCases, selectRetrieval } from './w2b-retrieval.mjs';

const FIXED_NOW = Date.parse('2033-06-07T12:00:00.000Z');
const ownedTemporaryDirectories = new Set();

function scratchDirectory() {
  const relayRoot = process.env.AGENTRELAY_TEMP;
  const directory = mkdtempSync(join(relayRoot ?? tmpdir(), 'pxpipe-w2b-text-'));
  if (!relayRoot) ownedTemporaryDirectories.add(directory);
  return directory;
}

function syntheticEnv(directory) {
  const path = join(directory, 'research.env');
  writeFileSync(path, 'OPENROUTER_KEY=synthetic-w2b-text-openrouter\nGEMINI_API_KEY=synthetic-w2b-text-google\n', 'utf8');
  return path;
}

function liveOptions(directory, fetchImpl, overrides = {}) {
  return { mode: 'live', directory, envPath: syntheticEnv(directory), fetchImpl, maxRetries: 0, ...overrides };
}

function jsonResponse(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function completionPayload(raw, { prompt = 6_000, cached = 0, cost = 0.001 } = {}) {
  return {
    id: 'synthetic-w2b-text-generation',
    model: MODELS.hydrogen,
    provider: 'Synthetic Offline Provider',
    service_tier: 'flex',
    choices: [{ message: { content: raw }, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: prompt,
      completion_tokens: 12,
      prompt_tokens_details: { cached_tokens: cached },
      cost,
    },
  };
}

function providerErrorPayload(status, cost = 0.001) {
  return {
    error: { code: status, message: `Synthetic offline gate HTTP ${status}` },
    usage: {
      prompt_tokens: 400,
      completion_tokens: 0,
      prompt_tokens_details: { cached_tokens: 0 },
      cost,
    },
  };
}

function pilotWire(delta = 0) {
  const bodies = [];
  const fetchImpl = vi.fn(async (_url, init) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    const probe = bodies.length === 2;
    const prefix = body.messages[1].content;
    const boundary = prefix.indexOf(' хранит');
    expect(boundary).toBeGreaterThan(0);
    const answer = prefix.slice(0, boundary);
    return jsonResponse(completionPayload(JSON.stringify({ answer }), {
      prompt: 6_000 + (probe ? delta : 0),
      cached: probe ? 4_096 : 0,
    }));
  });
  return { bodies, fetchImpl };
}

async function runPilot(directory, wire, stage = 'pilot') {
  return runW2b(buildTextStage(stage), liveOptions(directory, wire.fetchImpl));
}

async function passPilot(directory) {
  const wire = pilotWire();
  const outcome = await runPilot(directory, wire);
  expect(outcome.summary.passed).toBe(true);
  return { outcome, wire };
}

function journalPath(directory, config) {
  return join(directory, `${config.journalStem}-${config.stage}.jsonl`);
}

function rowCost(row) {
  return (row.api_total_usd ?? row.observed_usd ?? row.estimated_usd ?? row.held_usd ?? 0) + (row.cpu_usd ?? 0);
}

function digitInflation(serialized) {
  return [...serialized.matchAll(/\d+/gu)]
    .reduce((sum, [run]) => sum + run.length - Math.ceil(run.length / 3), 0);
}

function serializedMemoryRequest(request) {
  return JSON.stringify({
    messages: request.messages,
    response_format: buildJsonSchemaResponseFormat(request.schemaName, request.schema),
  });
}

function observedNonDigitResidual() {
  const receipt = readFileSync(new URL('./raw-w2b-text-memory.jsonl', import.meta.url), 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line))
    .find((row) => row.event === 'result' && row.cell_id === 'memory/memory-1/full');
  const item = memoryCases().find((entry) => entry.id === receipt.pair_id);
  const current = buildTextStage('memory-v2');
  const currentCell = current.cells.find((cell) => cell.pair_id === item.id && cell.arm === 'full');
  const request = current.prepare(currentCell);
  const representation = memoryRepresentation(item.events, null, 'full');
  const fitted = (blocks) => representation.lines.slice(0, blocks).join(HISTORY_SEPARATOR);
  const content = (blocks) => [representation.legend, fitted(blocks)].filter(Boolean).join('\n');
  const currentContent = content(currentCell.memory_blocks);
  const recordedContent = content(receipt.memory_blocks);
  expect(fingerprint(fitted(receipt.memory_blocks))).toBe(receipt.memory_sha256);
  expect(request.messages[1].content).toContain(currentContent);
  const messages = structuredClone(request.messages);
  messages[1].content = messages[1].content.replace(currentContent, recordedContent);
  const serialized = serializedMemoryRequest({ ...request, messages });
  expect(countTokens(serialized)).toBe(receipt.planning_prompt_tokens);
  const inflation = digitInflation(serialized);
  expect(inflation).toBeGreaterThan(0);
  return receipt.usage.prompt_tokens - countTokens(serialized) - inflation;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const directory of ownedTemporaryDirectories) rmSync(directory, { recursive: true, force: true });
  ownedTemporaryDirectories.clear();
});

describe('V5-W2.3 pre-live and cache pilot', () => {
  // * Defect: a pre-live mode that reads credentials, writes a ledger, or dispatches HTTP makes planning unsafe.
  it('keeps every real stage plan and dry-run file-free, env-independent, and offline', async () => {
    const directory = scratchDirectory();
    const missingEnv = join(directory, 'missing-research.env');
    const fetchImpl = vi.fn(async () => { throw new Error('pre-live HTTP is forbidden'); });

    for (const stage of TEXT_STAGES) {
      const config = buildTextStage(stage);
      const plan = await runW2b(config, { mode: 'plan', directory, envPath: missingEnv, fetchImpl });
      const dry = await runW2b(config, { mode: 'dry-run', directory, envPath: missingEnv, fetchImpl });
      expect(dry.cells).toHaveLength(plan.cells.length);
      expect(dry.max_logical_calls).toBe(plan.max_logical_calls);
      expect(dry.cells.every((cell) => Number.isSafeInteger(cell.prompt_tokens_estimate))).toBe(true);
    }

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(readdirSync(directory)).toEqual([]);
  }, 60_000);

  // * Defect: mutating the prefix through the assistant turn invalidates the cache pilot and permits an unmeasured experiment.
  it('keeps the pilot prefix byte-identical through assistant and refuses a recheck after a pass', async () => {
    const directory = scratchDirectory();
    const { outcome, wire } = await passPilot(directory);
    const [warm, probe] = wire.bodies;

    expect(wire.bodies).toHaveLength(2);
    for (const body of wire.bodies) {
      expect(body.messages.map((message) => message.role)).toEqual(['system', 'user', 'assistant', 'user']);
      expect(body.max_tokens).toBe(10_000);
      expect(body.response_format).toMatchObject({ type: 'json_schema', json_schema: { strict: true } });
    }
    expect(JSON.stringify(probe.messages.slice(0, 3))).toBe(JSON.stringify(warm.messages.slice(0, 3)));
    expect(outcome.summary).toMatchObject({
      passed: true,
      prefix_equal_through_assistant: true,
      calls: 2,
      warm_tokens: 6_000,
      probe_tokens: 6_000,
      cached_tokens: 4_096,
      prompt_token_delta: 0,
    });
    const rows = createJournal(journalPath(directory, buildTextStage('pilot'))).readAll();
    const warmRow = rows.find((row) => row.event === 'result' && row.leg === 'warm');
    const probeRow = rows.find((row) => row.event === 'result' && row.leg === 'probe');
    expect(warmRow.prefix_sha256).toBe(probeRow.prefix_sha256);
    expect(warmRow.prefix_local_tokens).toBeGreaterThan(4_096);

    const recheck = buildTextStage('pilot-recheck');
    const recheckFetch = vi.fn(async () => { throw new Error('recheck after PASS is forbidden'); });
    await expect(runW2b(recheck, liveOptions(directory, recheckFetch))).rejects.toThrow();
    expect(recheckFetch).not.toHaveBeenCalled();
    expect(existsSync(journalPath(directory, recheck))).toBe(false);
    expect(existsSync(join(directory, '.w2b-live.lock'))).toBe(false);
  });

  // * Defect: a one-sided token sentinel admits a changed cache key in one direction and contaminates every paid stage.
  it.each([51, -51])('rejects pilot prompt delta %d and gates experiments until an explicit recheck passes', async (delta) => {
    const directory = scratchDirectory();
    const failed = await runPilot(directory, pilotWire(delta));

    expect(failed.summary).toMatchObject({ passed: false, prompt_token_delta: delta, cached_tokens: 4_096 });
    expect(failed.summary.calls).toBe(2);
    const experiment = buildTextStage('delta');
    const experimentFetch = vi.fn(async () => { throw new Error('experiment without a passing pilot is forbidden'); });
    await expect(runW2b(experiment, liveOptions(directory, experimentFetch))).rejects.toThrow();
    expect(experimentFetch).not.toHaveBeenCalled();
    expect(existsSync(journalPath(directory, experiment))).toBe(false);

    const recheck = await runPilot(directory, pilotWire(), 'pilot-recheck');
    expect(recheck.summary).toMatchObject({ passed: true, prompt_token_delta: 0 });
  });

  // * Defect: an internal unbilled-429 retry can otherwise spend a second pilot attempt despite maxRetries zero.
  it('blocks the second pilot wire attempt after unbilled 429 and admits only the explicit recheck', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date', 'performance'] });
    vi.setSystemTime(FIXED_NOW);
    const directory = scratchDirectory();
    const pilot = buildTextStage('pilot');
    const fetchImpl = vi.fn(async () => jsonResponse({
      error: { code: 429, message: 'Synthetic offline unbilled rate limit', metadata: { billed: false } },
    }, 429, { 'x-openrouter-billed': 'false' }));
    const options = liveOptions(directory, fetchImpl);

    const pending = runW2b(pilot, options);
    const rejection = expect(pending).rejects.toThrow('pilot_attempt_or_spend_limit');
    await vi.runAllTimersAsync();
    await rejection;

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const journal = createJournal(journalPath(directory, pilot));
    const rows = journal.readAll();
    expect(rows.filter((row) => row.event === 'attempt_started')).toHaveLength(1);
    expect(rows.filter((row) => row.event === 'attempt_response')).toHaveLength(1);
    expect(rows.filter((row) => row.event === 'attempt_charge')).toHaveLength(1);
    expect(rows.find((row) => row.event === 'attempt_charge')).toMatchObject({ estimated_usd: 0, explicitly_unbilled: true });
    expect(rows.filter((row) => row.event === 'result')).toHaveLength(0);
    expect(rows.find((row) => row.event === 'stopped')).toMatchObject({ reason: 'pilot_attempt_or_spend_limit' });

    await expect(runW2b(pilot, { ...options, resume: true })).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const recheck = await runPilot(directory, pilotWire(), 'pilot-recheck');
    expect(recheck.summary.passed).toBe(true);
  });
  // * Defect: a passing receipt from the retired v1 protocol must not admit the paid v2 memory plan.
  it('rejects a stale passing v1 pilot before memory-v2 HTTP', async () => {
    const directory = scratchDirectory();
    const name = 'raw-w2b-text-pilot-recheck.jsonl';
    writeFileSync(join(directory, name), readFileSync(new URL(`./${name}`, import.meta.url), 'utf8'), 'utf8');
    const config = buildTextStage('memory-v2');
    const fetchImpl = vi.fn(async () => { throw new Error('stale v1 receipt must not reach HTTP'); });

    await expect(runW2b(config, liveOptions(directory, fetchImpl))).rejects.toThrow(/cache[ _]pilot/u);

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(existsSync(journalPath(directory, config))).toBe(false);
  });

  // * Defect: editing a current manifest or a wire receipt must invalidate admission and block a recheck under the old identity.
  it.each(['manifest', 'request_sha256'])('rejects a tampered pilot-v2 %s before paid HTTP', async (field) => {
    const directory = scratchDirectory();
    await passPilot(directory);
    const pilot = buildTextStage('pilot-v2');
    const path = journalPath(directory, pilot);
    const rows = createJournal(path).readAll();
    if (field === 'manifest') rows[0].sha256 = '0'.repeat(64);
    else rows.find((row) => row.event === 'result' && row.leg === 'warm').request_sha256 = '0'.repeat(64);
    writeFileSync(path, rows.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8');
    const config = buildTextStage('memory-v2');
    const fetchImpl = vi.fn(async () => { throw new Error('tampered v2 receipt must not reach HTTP'); });

    await expect(runW2b(config, liveOptions(directory, fetchImpl))).rejects.toThrow(/cache[ _]pilot/u);

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(existsSync(journalPath(directory, config))).toBe(false);
    if (field === 'manifest') {
      const recheck = buildTextStage('pilot-v2-recheck');
      const recheckFetch = vi.fn(async () => { throw new Error('mismatched recheck must not reach HTTP'); });
      await expect(runW2b(recheck, liveOptions(directory, recheckFetch))).rejects.toThrow('Prior pilot manifest mismatch');
      expect(recheckFetch).not.toHaveBeenCalled();
      expect(existsSync(journalPath(directory, recheck))).toBe(false);
    }
  });
});

describe('V5-W2.3 query-independent memory and metered capacity', () => {
  // * Defect: query-priority hoisting leaks the future target into the packed archive and erases the 8k comparison.
  it('keeps storage byte-identical across query swaps and measures real full-text eviction at 8k', () => {
    const unrelatedQuestion = 'Совершенно независимый запрос без идентификатора карточки';
    for (const item of memoryCases()) {
      for (const arm of MEMORY_ARMS.filter((name) => !['recomp', 'no_context'].includes(name))) {
        const original = memoryRepresentation(item.events, item.question, arm);
        const swapped = memoryRepresentation(item.events, unrelatedQuestion, arm);
        expect(swapped).toEqual(original);
      }
    }

    const memory = buildTextStage('memory');
    const groups = Map.groupBy(memory.cells, (cell) => cell.pair_id);
    let retainedTargets = 0;
    let evictedTargets = 0;
    for (const cells of groups.values()) {
      const full = cells.find((cell) => cell.arm === 'full');
      expect(full.queried_history_rank).toBeGreaterThan(2);
      const compactCells = ['en', 'dsl', 'macros', 'golf'].map((arm) => cells.find((cell) => cell.arm === arm));
      for (const compact of compactCells) {
        expect(compact.available_records).toBe(full.available_records);
        expect(full.memory_records).toBeLessThan(compact.memory_records);
      }
      if (full.queried_history_retained === false) {
        expect(compactCells.some((cell) => cell.queried_history_retained === true)).toBe(true);
        evictedTargets += 1;
      } else retainedTargets += 1;
    }
    expect(evictedTargets).toBeGreaterThan(0);
    expect(retainedTargets).toBeGreaterThan(0);

    const reasoning = buildTextStage('reasoning');
    for (const cells of Map.groupBy(reasoning.cells, (cell) => cell.pair_id).values()) {
      const hashes = new Set(cells.map((cell) => cell.memory_sha256));
      expect(hashes.size).toBe(1);
      for (const cell of cells) {
        expect(cell.queried_history_rank).toBeGreaterThan(2);
        expect(cell.queried_history_retained).toBe(true);
      }
    }
    for (const cell of [...memory.cells, ...reasoning.cells]) {
      expect(cell.memory_input_limit).toBe(MEMORY_TOKEN_LIMIT);
      expect(cell.planning_prompt_tokens).toBeLessThanOrEqual(MEMORY_TOKEN_LIMIT);
    }
  });

  // * Defect: raw o200k packing ignores Gemini single-digit tokens and sends compact memory arms over the provider STOP.
  it('meters every serialized v2 memory request with Gemini digit inflation and observed non-digit residual below 8k', async () => {
    const residual = observedNonDigitResidual();
    expect(residual).toBeGreaterThanOrEqual(0);

    for (const stage of ['memory-v2', 'reasoning-v2']) {
      const config = buildTextStage(stage);
      for (const cell of config.cells) {
        const request = await config.prepare(cell, new Map(), { mode: 'dry-run' });
        const serialized = serializedMemoryRequest(request);
        const independentMeter = countTokens(serialized) + digitInflation(serialized) + residual;
        expect.soft(independentMeter, `${cell.cell_id}: raw=${countTokens(serialized)}, digit=+${digitInflation(serialized)}, residual=+${residual}`)
          .toBeLessThan(MEMORY_TOKEN_LIMIT);
      }
    }
  });

  // * Defect: a private-field gold solver returns only the answer and cannot measure extractive compression or abstention.
  it('extracts verbatim serialized histories with superseded evidence and permits zero-memory output', () => {
    const superseded = 'В карточке R9000 для зала «Кедровый» внесена услуга «кедрование». Полная ставка за один комплект — 4000 рублей.';
    const current = 'В карточке R9000 для зала «Кедровый» внесена услуга «кедрование». Полная ставка за один комплект — 4100 рублей.';
    const neighbor = 'В карточке R9001 для зала «Кедровый» внесена услуга «кедрование». Полная ставка за один комплект — 4101 рублей.';
    const unrelated = 'В карточке R7000 для зала «Липовый» внесена услуга «полировка». Полная ставка за один комплект — 7200 рублей.';
    const histories = [`${superseded}\n${current}`, neighbor, unrelated];

    const selected = extractMemory(histories.join(HISTORY_SEPARATOR), 'Сколько стоит кедрование по заявке R9000?');

    expect(selected).toContain(histories[0]);
    expect(selected.every((history) => histories.includes(history))).toBe(true);
    const joined = selected.join(HISTORY_SEPARATOR);
    expect(joined).toContain('4000');
    expect(joined).toContain('4100');
    expect(extractMemory(histories.join(HISTORY_SEPARATOR), 'zzzzz qqqqq')).toEqual([]);
  });

  // * Defect: trusting the local 8k estimate without checking provider usage silently admits an over-budget prompt into ITT.
  it('marks a metered 8001-token real memory request as failed ITT and stops the stage', async () => {
    const directory = scratchDirectory();
    await passPilot(directory);
    const base = buildTextStage('memory');
    const target = base.cells.find((cell) => cell.pair_id === 'memory-1' && cell.arm === 'full');
    const config = { ...base, cells: [target], prepare: (cell) => base.prepare(cell) };
    const expected = String(memoryCases()[0].expected);
    const fetchImpl = vi.fn(async () => jsonResponse(completionPayload(JSON.stringify({ answer: expected }), {
      prompt: MEMORY_TOKEN_LIMIT + 1,
    })));

    await expect(runW2b(config, liveOptions(directory, fetchImpl))).rejects.toThrow('prompt_token_budget_exceeded');

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const rows = createJournal(journalPath(directory, config)).readAll();
    const result = rows.find((row) => row.event === 'result');
    expect(result).toMatchObject({
      cell_id: target.cell_id,
      schema_valid: true,
      invalid_format: false,
      exact_itt: false,
      prompt_budget_exceeded: true,
      usage: { prompt_tokens: MEMORY_TOKEN_LIMIT + 1 },
    });
    expect(rows.find((row) => row.event === 'stopped')).toMatchObject({
      reason: 'prompt_token_budget_exceeded', prompt_tokens: MEMORY_TOKEN_LIMIT + 1, limit: MEMORY_TOKEN_LIMIT,
    });
  });
});

describe('V5-W2.3 corpus-agnostic retrieval and symmetric carrier', () => {
  // * Defect: lexical normalization can crash or pad a zero-hit BM25 ranking instead of retrieving unseen morphology honestly.
  it('retrieves an unseen inflected domain term without fixture-specific aliases', () => {
    const chunks = [
      'Берестяной лоток хранится в северной кладовой. Ставка 5100 рублей.',
      'Гончарный кувшин стоит на нижней полке. Ставка 5200 рублей.',
      'Льняная сумка находится у окна. Ставка 5300 рублей.',
      'Медная рама оформлена в мастерской. Ставка 5400 рублей.',
      'Кедровый туесок выдают после сверки. Ставка 7400 рублей.',
      'Янтарная бирка закреплена на стенде. Ставка 5500 рублей.',
      'Серебряная пряжка лежит в футляре. Ставка 5600 рублей.',
      'Печатная форма перенесена в архив. Ставка 5700 рублей.',
      'Ткацкая катушка оставлена в галерее. Ставка 5800 рублей.',
      'Стекольный стол очищен после работы. Ставка 5900 рублей.',
      'Бумажный тубус подписан синим шнуром. Ставка 6000 рублей.',
      'Латунный кожух установлен в павильоне. Ставка 6100 рублей.',
      'Альбом оттисков стоит в переплётной. Ставка 6200 рублей.',
      'Макет компаса находится в учебном зале. Ставка 6300 рублей.',
      'Набор образцов разложен на витрине. Ставка 6400 рублей.',
    ];
    const target = chunks.findIndex((chunk) => chunk.startsWith('Кедровый'));

    const ranked = hybridRank(chunks, 'кедрового туеска');

    expect(ranked.map((row) => row.index)).toContain(target);
    expect(ranked.every((row) => row.score > 0 && row.cosine > 0)).toBe(true);
  });

  // * Defect: filling top-k with zero-score cards turns an abstention into fabricated context.
  it('returns an empty carrier for a zero-hit query in every selective retrieval arm', () => {
    const chunks = ['Кедровый туесок стоит 7400 рублей.', 'Гончарный кувшин стоит 5200 рублей.'];
    for (const arm of ['bm25_text', 'bm25_vp8l', 'hybrid']) {
      const selected = selectRetrieval(chunks, 'zzzzz qqqqq', arm);
      expect(selected.ranked).toEqual([]);
      expect(selected.excerpt).toBe('');
    }
    const inflectedBm25 = selectRetrieval(chunks, 'кедрового туеска', 'bm25_text');
    expect(inflectedBm25.ranked).toEqual([]);
    expect(inflectedBm25.excerpt).toBe('');
  });

  // * Defect: divergent text and image excerpts or charging image tokens for an empty result breaks the carrier comparison.
  it('uses the identical BM25 excerpt for text and real 14px VP8L, with a text-only empty fallback', async () => {
    const items = retrievalCases();
    for (const item of items) {
      const text = selectRetrieval(item.chunks, item.question, 'bm25_text');
      const image = selectRetrieval(item.chunks, item.question, 'bm25_vp8l');
      expect(image.ranked).toEqual(text.ranked);
      expect(image.excerpt).toBe(text.excerpt);
      expect(fingerprint(image.excerpt)).toBe(fingerprint(text.excerpt));
      expect(text.ranked.every((row) => row.score > 0)).toBe(true);
    }

    const nonEmpty = items.find((item) => selectRetrieval(item.chunks, item.question, 'bm25_text').excerpt !== '');
    const empty = items.find((item) => selectRetrieval(item.chunks, item.question, 'bm25_text').excerpt === '');
    expect(nonEmpty).toBeDefined();
    expect(empty).toBeDefined();
    const config = buildTextStage('retrieval');
    const preparePair = async (item) => {
      const textCell = config.cells.find((cell) => cell.pair_id === item.id && cell.arm === 'bm25_text');
      const imageCell = config.cells.find((cell) => cell.pair_id === item.id && cell.arm === 'bm25_vp8l');
      return { text: await config.prepare(textCell), image: await config.prepare(imageCell) };
    };

    const matched = await preparePair(nonEmpty);
    expect(matched.image.metrics.excerpt_sha256).toBe(matched.text.metrics.excerpt_sha256);
    expect(matched.text.metrics).toMatchObject({ carrier: 'text', planning_vision_tokens: 0 });
    expect(matched.image.metrics).toMatchObject({
      carrier: 'vp8l', image_detail: 'low', image_font_px: 14, planning_vision_tokens: 266,
    });
    const imagePart = matched.image.messages[1].content.find((part) => part.type === 'image_url');
    expect(imagePart.image_url.detail).toBe('low');
    const bytes = Buffer.from(imagePart.image_url.url.split(',')[1], 'base64');
    expect(bytes.toString('ascii', 12, 16)).toBe('VP8L');
    expect(matched.image.metrics.image_bytes).toBe(bytes.length);

    const blank = await preparePair(empty);
    expect(blank.image.metrics.excerpt_sha256).toBe(blank.text.metrics.excerpt_sha256);
    expect(blank.image.metrics).toMatchObject({
      carrier: 'text', image_detail: null, image_bytes: 0, planning_vision_tokens: 0,
    });
    expect(blank.image.promptTokens).toBe(blank.text.promptTokens);
    expect(blank.image.messages[1].content).toBe(blank.text.messages[1].content);
  }, 60_000);
});

describe('V5-W2.3 neutral paired router workflow', () => {
  // * Defect: skipping on an invalid gate or omitting its charge invents cascade accuracy and paired savings.
  it('fails safe across gate outcomes and charges gate plus full fallback in every neutral pair', async () => {
    const directory = scratchDirectory();
    await passPilot(directory);
    const items = routerCases();
    const hidden = items.filter((item) => item.stratum === 'hidden_reply');
    expect(hidden.length).toBeGreaterThanOrEqual(8);
    const gateModes = new Map([[hidden[0].id, 'false'], [hidden[1].id, 'http500'], [hidden[7].id, 'invalid']]);
    const byId = new Map(items.map((item) => [item.id, item]));
    const base = buildTextStage('router');
    const pendingCells = [];
    const requests = [];
    const config = {
      ...base,
      prepare: async (cell, done) => {
        const request = await base.prepare(cell, done);
        if (request.skip === undefined) pendingCells.push(cell);
        return request;
      },
    };
    const costs = { gate: 0.001, single_long: 0.01, cascade_full: 0.011, single_short: 0.008 };
    const fetchImpl = vi.fn(async (_url, init) => {
      const cell = pendingCells.shift();
      expect(cell).toBeDefined();
      const item = byId.get(cell.pair_id);
      const body = JSON.parse(init.body);
      requests.push({ cell, body });
      if (cell.arm === 'gate') {
        const mode = gateModes.get(item.id);
        if (mode === 'http500') return jsonResponse(providerErrorPayload(500, costs.gate), 500);
        if (mode === 'invalid') return jsonResponse(completionPayload('not-json', { prompt: 400, cost: costs.gate }));
        const needsAction = mode === 'false' ? false : item.gold[0].type !== 'silence';
        return jsonResponse(completionPayload(JSON.stringify({ needs_action: needsAction }), {
          prompt: 400, cost: costs.gate,
        }));
      }
      const compact = cell.arm === 'single_short';
      const actions = item.gold.map((action) => compact
        ? { q: action.query, l: action.limit, x: action.text, t: action.type }
        : { limit: action.limit, query: action.query, text: action.text, type: action.type });
      return jsonResponse(completionPayload(JSON.stringify({ actions }), {
        prompt: 2_000, cost: costs[cell.arm],
      }));
    });

    const outcome = await runW2b(config, liveOptions(directory, fetchImpl));

    expect(outcome.completed_cells).toBe(config.cells.length);
    expect(pendingCells).toEqual([]);
    const rows = createJournal(journalPath(directory, config)).readAll();
    const finalized = new Map(rows.filter((row) => ['result', 'skipped'].includes(row.event)).map((row) => [row.cell_id, row]));
    const router = outcome.summary.router;
    expect(router.pairs).toHaveLength(items.length);
    expect(router.comparison).toMatchObject({ planned: items.length, measured: items.length });
    expect(outcome.summary.comparisons['cascade/single_long']).toEqual(router.comparison);
    expect(outcome.summary.verdict).toBe('INCONCLUSIVE');
    const gateResults = rows.filter((row) => row.event === 'result' && row.arm === 'gate');
    const acceptedGateResults = gateResults.filter((row) => !row.transport_error);
    const invalidGateResults = acceptedGateResults.filter((row) => row.invalid_format);
    expect(gateResults).toHaveLength(items.length);
    expect(invalidGateResults).toHaveLength(1);
    const invalidAcceptedOrdinal = acceptedGateResults.indexOf(invalidGateResults[0]) + 1;
    expect(invalidAcceptedOrdinal).toBeGreaterThan(20);
    expect(invalidGateResults.length / invalidAcceptedOrdinal).toBeLessThanOrEqual(0.05);
    expect(invalidGateResults.length / acceptedGateResults.length).toBeLessThanOrEqual(0.05);

    for (const pair of router.pairs) {
      const gate = finalized.get(`router/${pair.pair_id}/gate`);
      const full = finalized.get(`router/${pair.pair_id}/cascade_full`);
      const maySkip = gate.ok === true && gate.schema_valid === true && gate.grade.needs_action === false;
      expect(full.event === 'skipped').toBe(maySkip);
      expect(pair.cascade_usd).toBeCloseTo(rowCost(gate) + rowCost(full), 12);
      expect(pair.baseline_usd).toBeCloseTo(rowCost(finalized.get(`router/${pair.pair_id}/single_long`)), 12);
    }

    const expectedFalse = hidden[0].id;
    expect(router.neutral_false_silence).toBe(1);
    expect(router.pairs.find((pair) => pair.neutral_false_silence)?.pair_id).toBe(expectedFalse);
    expect(router.pairs.find((pair) => pair.pair_id === expectedFalse)).toMatchObject({
      silence: false, baseline_solved: true, cascade_solved: false,
    });
    expect(new Set(router.pairs.filter((pair) => pair.fallback).map((pair) => pair.pair_id)))
      .toEqual(new Set([hidden[1].id, hidden[7].id]));

    const silence = router.pairs.filter((pair) => pair.silence);
    const action = router.pairs.filter((pair) => !pair.silence);
    const weight = 337 / 514;
    const projected = (field) => {
      const mean = (pairs) => pairs.reduce((sum, pair) => sum + pair[field], 0) / pairs.length;
      return weight * mean(silence) + (1 - weight) * mean(action);
    };
    expect(router.projection).toMatchObject({ silence_weight: weight, events_with_unknown_billing: 0 });
    expect(router.projection.baseline_usd_per_event).toBeCloseTo(projected('baseline_usd'), 12);
    expect(router.projection.cascade_usd_per_event).toBeCloseTo(projected('cascade_usd'), 12);
    expect(router.comparison.candidate_usd).toBeCloseTo(router.pairs.reduce((sum, pair) => sum + pair.cascade_usd, 0), 12);
    expect(router.comparison.baseline_usd).toBeCloseTo(router.pairs.reduce((sum, pair) => sum + pair.baseline_usd, 0), 12);

    const shortRequests = requests.filter(({ cell }) => cell.arm === 'single_short');
    expect(shortRequests.length).toBeGreaterThan(0);
    for (const { body } of shortRequests) {
      expect(body.response_format).toMatchObject({ type: 'json_schema', json_schema: { strict: true } });
    }
  }, 60_000);
});
