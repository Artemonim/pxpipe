import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ciFixtures } from '../v4/w1-ci-fixtures.mjs';
import { estimateDirectCostUsd } from './budget-v5.mjs';
import { MODELS } from './client-v5.mjs';
import { createJournal } from './journal-v5.mjs';
import { buildCodeStage } from './w2b-code.mjs';
import { aggregateCases, retrievalCases } from './w2b-code-corpus.mjs';
import { collectW2b } from './w2b-report.mjs';
import { runW2b, studyProtocolFingerprint } from './w2b-runner.mjs';
import { buildTextStage } from './w2b-text.mjs';
import { memoryCases } from './w2b-text-fixtures.mjs';

const OPENROUTER_KEY = 'sk-or-v1-w2bSyntheticOfflineKey000000';
const GOOGLE_KEY = 'AIzaW2bSyntheticOfflineKey1234567890';
const PATCH_ANSWER = JSON.stringify({ evidence: 'synthetic evidence', patch: { file: 'solution.py', expression: 'x + 1' } });
const ownedTemporaryDirectories = new Set();

function scratchDirectory() {
  const relayRoot = process.env.AGENTRELAY_TEMP;
  const directory = mkdtempSync(join(relayRoot ?? tmpdir(), 'pxpipe-w2b-report-'));
  if (!relayRoot) ownedTemporaryDirectories.add(directory);
  return directory;
}

function syntheticEnv(directory) {
  const path = join(directory, 'research.env');
  writeFileSync(path, `OPENROUTER_KEY=${OPENROUTER_KEY}\nGEMINI_API_KEY=${GOOGLE_KEY}\n`, 'utf8');
  return path;
}

function liveOptions(directory, fetchImpl, overrides = {}) {
  return { mode: 'live', directory, envPath: syntheticEnv(directory), fetchImpl, maxRetries: 0, ...overrides };
}

function jsonResponse(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function completionPayload(body, content, { message = null, finish = 'stop', cost = 0.001, prompt = 1_000, cached = 0,
  completion = 12, reasoning = null } = {}) {
  return {
    id: 'synthetic-w2b-report-generation',
    model: body.model,
    provider: 'Synthetic Offline Provider',
    service_tier: 'flex',
    choices: [{ message: message ?? { role: 'assistant', content }, finish_reason: finish }],
    usage: { prompt_tokens: prompt, completion_tokens: completion,
      ...(reasoning == null ? {} : { completion_tokens_details: { reasoning_tokens: reasoning } }),
      prompt_tokens_details: { cached_tokens: cached }, cost },
  };
}

function directPayload(content, imageTokens, { candidates = 12, thoughts = 3 } = {}) {
  return {
    responseId: 'synthetic-w2b-direct-medium',
    candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: content }] } }],
    usageMetadata: {
      promptTokenCount: 1_000 + imageTokens,
      candidatesTokenCount: candidates,
      thoughtsTokenCount: thoughts,
      cachedContentTokenCount: 0,
      promptTokensDetails: [{ modality: 'TEXT', tokenCount: 1_000 }, { modality: 'IMAGE', tokenCount: imageTokens }],
    },
  };
}

function passingPatchGrade(value) {
  const valid = value !== null && typeof value === 'object' && (value.patch === null || typeof value.patch?.expression === 'string');
  const passed = valid && value.patch !== null;
  return { valid, exact: passed, patch_pass: passed, patch_state: passed ? 'passed' : 'abstained', evidence_correct: passed };
}

function offlineSandbox() {
  return { calibrateSandbox: vi.fn(() => ({ checks: 36, isolation_verified: true })), gradePatch: vi.fn(passingPatchGrade) };
}

function scopedCodeStage(stage, select) {
  const base = buildCodeStage(stage, { sandbox: offlineSandbox() });
  return { ...base, cells: select(base.cells), seriesPlanningUsd: 0 };
}

function onePair(stage, arm) {
  return scopedCodeStage(stage, (cells) => {
    const pair = cells[0].pair_id;
    return cells.filter((cell) => cell.pair_id === pair && cell.arm === arm);
  });
}

function journalPath(directory, config) {
  return join(directory, `${config.journalStem}-${config.stage}.jsonl`);
}

async function writeEmptyManifest(directory, config) {
  const plan = await runW2b(config, { mode: 'plan' });
  createJournal(join(directory, plan.journal)).append({
    event: 'manifest', wave: plan.wave, stage: plan.stage,
    sha256: plan.manifest_sha256, protocol_sha256: plan.protocol_sha256,
  });
  return plan;
}

async function rehomeRealRows(directory, config) {
  const path = journalPath(directory, config);
  const rows = createJournal(path).readAll();
  const plan = await runW2b(buildCodeStage(config.stage), { mode: 'plan' });
  const planned = new Map(plan.cells.map((cell) => [cell.cell_id, cell]));
  for (const row of rows) {
    if (row.cell_id) expect(planned.has(row.cell_id)).toBe(true);
  }
  const manifest = { event: 'manifest', wave: plan.wave, stage: plan.stage,
    sha256: plan.manifest_sha256, protocol_sha256: plan.protocol_sha256 };
  writeFileSync(path, [manifest, ...rows.slice(1)].map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8');
}

async function collectRealStages(directory, configs) {
  await writeEmptyManifest(directory, buildTextStage('router'));
  if (!configs.some((config) => config.stage === 'index')) await writeEmptyManifest(directory, buildCodeStage('index'));
  for (const config of configs) await rehomeRealRows(directory, config);
  return collectW2b(directory);
}

function completeScopedComparison(directory, config, arms) {
  const path = journalPath(directory, config);
  const journal = createJournal(path);
  const rows = journal.readAll();
  const terminal = new Set(rows.filter((row) => ['result', 'skipped', 'abandoned'].includes(row.event)).map((row) => row.cell_id));
  for (const cell of buildCodeStage(config.stage).cells) {
    if (!arms.includes(cell.arm) || terminal.has(cell.cell_id)) continue;
    journal.append({ event: 'skipped', cell_id: cell.cell_id, arm: cell.arm, cluster: cell.cluster,
      pair_id: cell.pair_id, leg: cell.leg, stage: cell.stage, reason: 'offline_scoped_pair_complete',
      preprocess_cpu_ms: 0, preprocess_wall_ms: 0, cpu_billable_ms: 0, cpu_usd: 0 });
  }
}

function toolLookupPayload(body) {
  const message = { role: 'assistant', content: null, tool_calls: [
    { id: 'lookup-1', type: 'function', function: { name: 'read_lines', arguments: '{"page":1,"from":1,"to":2}' } },
  ] };
  return jsonResponse(completionPayload(body, '', { message, finish: 'tool_calls' }));
}

function copyRecordedJournal(directory, name) {
  const archived = readFileSync(new URL(`./${name}`, import.meta.url), 'utf8');
  writeFileSync(join(directory, name), archived, 'utf8');
  return archived.trim().split('\n').map((line) => JSON.parse(line));
}

async function passTextPilot(directory) {
  let calls = 0;
  const fetchImpl = vi.fn(async (_url, init) => {
    calls += 1;
    const body = JSON.parse(init.body);
    const prefix = body.messages[1].content;
    const answer = prefix.slice(0, prefix.indexOf(' хранит'));
    return jsonResponse(completionPayload(body, JSON.stringify({ answer }), {
      prompt: 6_000, cached: calls === 2 ? 4_096 : 0,
    }));
  });
  const outcome = await runW2b(buildTextStage('pilot-v2'), liveOptions(directory, fetchImpl));
  expect(outcome.summary.passed).toBe(true);
}

async function collectBillableOutputScenario(directory) {
  const baseline = scopedCodeStage('stage-a', (cells) => {
    const pair = cells[0].pair_id;
    return cells.filter((cell) => cell.pair_id === pair && cell.arm === 'text-full');
  });
  const pair = baseline.cells[0].pair_id;
  const oracle = scopedCodeStage('oracle', (cells) => cells.filter((cell) => cell.pair_id === pair
    && ['neon-direct-medium', 'hydrogen-direct-medium'].includes(cell.arm)));
  const baselineFetch = vi.fn(async (_url, init) => jsonResponse(completionPayload(JSON.parse(init.body), PATCH_ANSWER, {
    completion: 120, reasoning: 100,
  })));
  await runW2b(baseline, liveOptions(directory, baselineFetch));
  completeScopedComparison(directory, baseline, ['text-full']);

  const item = ciFixtures().find((fixture) => fixture.id === pair);
  const digest = { digest: 'Grounded synthetic Hydrogen digest',
    citations: [{ line: 1, quote: item.archive.trimEnd().split('\n')[0] }] };
  const oracleFetch = vi.fn(async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.contents) {
      const digestLeg = body.generationConfig?.responseSchema?.properties?.digest != null;
      return jsonResponse(directPayload(digestLeg ? JSON.stringify(digest) : PATCH_ANSWER, 640,
        { candidates: 12, thoughts: digestLeg ? 3 : 300 }));
    }
    return jsonResponse(completionPayload(body, PATCH_ANSWER, { cost: 0.002, completion: 120, reasoning: 100 }));
  });
  await runW2b(oracle, liveOptions(directory, oracleFetch));
  completeScopedComparison(directory, oracle, ['neon-direct-medium', 'hydrogen-direct-medium']);
  expect(baselineFetch).toHaveBeenCalledTimes(1);
  expect(oracleFetch).toHaveBeenCalledTimes(3);
  return collectRealStages(directory, [baseline, oracle]);
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const directory of ownedTemporaryDirectories) rmSync(directory, { recursive: true, force: true });
  ownedTemporaryDirectories.clear();
});

describe('V5-W2B Direct medium and measured image telemetry', () => {
  // * Defect: assuming a fixed 528 tokens per page or flex pricing misstates both visual telemetry and Direct Standard spend.
  it('sends medium VP8L, prices Direct Standard, and averages only measured IMAGE tokens per requested page', async () => {
    const directory = scratchDirectory();
    const config = scopedCodeStage('oracle', (cells) => {
      const pairs = [...new Set(cells.map((cell) => cell.pair_id))].slice(0, 2);
      return cells.filter((cell) => pairs.includes(cell.pair_id) && cell.arm === 'neon-direct-medium');
    });
    const bodies = [];
    const receipts = [];
    const fetchImpl = vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body);
      bodies.push(body);
      const pages = body.contents[0].parts.filter((part) => part.inlineData).length;
      const perPage = bodies.length === 1 ? 412 : 640;
      const imageTokens = pages * perPage;
      receipts.push({ pages, imageTokens });
      return jsonResponse(directPayload(PATCH_ANSWER, imageTokens));
    });

    await runW2b(config, liveOptions(directory, fetchImpl));

    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      const images = body.contents[0].parts.filter((part) => part.inlineData);
      expect(images.length).toBeGreaterThan(0);
      for (const image of images) {
        expect(image.inlineData.mimeType).toBe('image/webp');
        expect(image.mediaResolution).toEqual({ level: 'MEDIA_RESOLUTION_MEDIUM' });
        const bytes = Buffer.from(image.inlineData.data, 'base64');
        expect(bytes.toString('ascii', 0, 4)).toBe('RIFF');
        expect(bytes.toString('ascii', 8, 16)).toBe('WEBPVP8L');
      }
      expect(body.generationConfig).toMatchObject({ responseMimeType: 'application/json' });
      expect(body.generationConfig.responseSchema).toBeTypeOf('object');
    }
    const rows = createJournal(journalPath(directory, config)).readAll();
    const results = rows.filter((row) => row.event === 'result');
    expect(results).toHaveLength(2);
    for (let index = 0; index < results.length; index += 1) {
      const expected = estimateDirectCostUsd({ model: MODELS.neon, tier: 'default',
        promptTokens: 1_000 + receipts[index].imageTokens, cachedTokens: 0, outputTokens: 15 });
      expect(results[index]).toMatchObject({ route: 'direct-google', service_tier: 'default', observed_usd: null });
      expect(results[index].estimated_usd).toBeCloseTo(expected, 12);
    }

    const data = await collectRealStages(directory, [config]);
    const oracle = data.arms['oracle/neon-direct-medium'].oracle;
    const expected = receipts.reduce((sum, receipt) => sum + receipt.imageTokens, 0)
      / receipts.reduce((sum, receipt) => sum + receipt.pages, 0);
    expect(oracle).toMatchObject({ routes: { 'direct-google': 2 }, resolutions: { MEDIA_RESOLUTION_MEDIUM: 2 }, metered_n: 2 });
    expect(oracle.image_tokens_per_page).toBeCloseTo(expected, 12);
  }, 60_000);

  // * Defect: the Hydrogen Direct digest leg can silently diverge from Neon in resolution, schema, pricing, or continuation.
  it('runs the Hydrogen Direct medium digest into Neon and records its measured IMAGE tokens', async () => {
    const directory = scratchDirectory();
    const config = onePair('oracle', 'hydrogen-direct-medium');
    const item = ciFixtures().find((fixture) => fixture.id === config.cells[0].pair_id);
    const quote = item.archive.trimEnd().split('\n')[0];
    const digest = { digest: 'Grounded synthetic Hydrogen digest', citations: [{ line: 1, quote }] };
    let directBody = null;
    let answerBody = null;
    let receipt = null;
    const fetchImpl = vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.contents) {
        directBody = body;
        const pages = body.contents[0].parts.filter((part) => part.inlineData).length;
        receipt = { pages, imageTokens: pages * 640 };
        return jsonResponse(directPayload(JSON.stringify(digest), receipt.imageTokens));
      }
      answerBody = body;
      return jsonResponse(completionPayload(body, PATCH_ANSWER, { cost: 0.002 }));
    });

    await runW2b(config, liveOptions(directory, fetchImpl));

    expect(directBody).not.toBeNull();
    const images = directBody.contents[0].parts.filter((part) => part.inlineData);
    expect(images.length).toBeGreaterThan(0);
    for (const image of images) {
      expect(image.mediaResolution).toEqual({ level: 'MEDIA_RESOLUTION_MEDIUM' });
      const bytes = Buffer.from(image.inlineData.data, 'base64');
      expect(bytes.toString('ascii', 8, 16)).toBe('WEBPVP8L');
    }
    expect(directBody.generationConfig).toMatchObject({ responseMimeType: 'application/json' });
    expect(directBody.generationConfig.responseSchema).toBeTypeOf('object');
    expect(JSON.stringify(answerBody.messages)).toContain(digest.digest);
    expect(JSON.stringify(answerBody.messages)).toContain(quote);
    const rows = createJournal(journalPath(directory, config)).readAll();
    const digestRow = rows.find((row) => row.event === 'result' && row.leg === 'digest');
    const expected = estimateDirectCostUsd({ model: MODELS.hydrogen, tier: 'default',
      promptTokens: 1_000 + receipt.imageTokens, cachedTokens: 0, outputTokens: 15 });
    expect(digestRow).toMatchObject({ route: 'direct-google', model: MODELS.hydrogen,
      service_tier: 'default', exact_itt: true, observed_usd: null });
    expect(digestRow.estimated_usd).toBeCloseTo(expected, 12);
    expect(rows.find((row) => row.event === 'result' && row.leg === 'answer')).toMatchObject({ exact_itt: true, observed_usd: 0.002 });
    expect(rows.filter((row) => row.event === 'skipped')).toHaveLength(0);

    const data = await collectRealStages(directory, [config]);
    expect(data.arms['oracle/hydrogen-direct-medium'].oracle).toMatchObject({
      routes: { 'direct-google': 1 }, resolutions: { MEDIA_RESOLUTION_MEDIUM: 1 }, metered_n: 1,
      image_tokens_per_page: 640,
    });
  }, 60_000);

  // * Defect: raw Direct candidates and OpenRouter completion are different units, so their sum is not billable output.
  it('adds canonical billable output meters while preserving raw route counters', async () => {
    const data = await collectBillableOutputScenario(scratchDirectory());
    const direct = data.arms['oracle/neon-direct-medium'].ledger.usage;
    const mixed = data.arms['oracle/hydrogen-direct-medium'].ledger.usage;
    const openRouter = data.arms['stage-a/text-full'].ledger.usage;
    expect(direct).toMatchObject({
      completion_tokens: { n: 1, total: 1, sum: 12 }, reasoning_tokens: { n: 1, total: 1, sum: 300 },
    });
    expect(mixed).toMatchObject({
      completion_tokens: { n: 2, total: 2, sum: 132 }, reasoning_tokens: { n: 2, total: 2, sum: 103 },
    });
    expect(openRouter).toMatchObject({
      completion_tokens: { n: 1, total: 1, sum: 120 }, reasoning_tokens: { n: 1, total: 1, sum: 100 },
    });
    expect.soft(direct.billable_output_tokens).toEqual({ n: 1, total: 1, sum: 312 });
    expect.soft(mixed.billable_output_tokens).toEqual({ n: 2, total: 2, sum: 135 });
    expect.soft(openRouter.billable_output_tokens).toEqual({ n: 1, total: 1, sum: 120 });
    expect.soft(mixed.billable_output_tokens?.sum).toBeGreaterThanOrEqual(103);
  }, 60_000);

  // * Defect: comparing raw route counters reverses output-cost conclusions instead of comparing candidates plus thoughts.
  it('uses comparable billable output for Direct versus OpenRouter and mixed two-leg paired deltas', async () => {
    const data = await collectBillableOutputScenario(scratchDirectory());
    const directVsOpenRouter = data.pairs.find((pair) => pair.candidate === 'oracle/neon-direct-medium'
      && pair.control === 'stage-a/text-full');
    const mixedVsDirect = data.pairs.find((pair) => pair.candidate === 'oracle/hydrogen-direct-medium'
      && pair.control === 'oracle/neon-direct-medium');
    expect(directVsOpenRouter).toBeDefined();
    expect(mixedVsDirect).toBeDefined();
    expect.soft(directVsOpenRouter.completion_delta.sum).toBe(192);
    expect.soft(mixedVsDirect.completion_delta.sum).toBe(-177);
  }, 60_000);
});

describe('V5-W2B no-context prior and abstention controls', () => {
  // * Defect: counting blanket null as absent-case accuracy and a false refusal hides the purpose of the blind control.
  it('keeps full-source classification intact while blanket null has no false refusals, confabulations, or prior hits', async () => {
    const directory = scratchDirectory();
    const items = retrievalCases();
    const config = scopedCodeStage('nolima', (cells) => cells.filter((cell) => ['full', 'no-context'].includes(cell.arm)));
    let call = 0;
    const fetchImpl = vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body);
      const cell = config.cells[call++];
      const item = items.find((entry) => entry.id === cell.pair_id);
      const answer = cell.arm === 'full' ? item.expected : null;
      return jsonResponse(completionPayload(body, JSON.stringify({ answer })));
    });

    await runW2b(config, liveOptions(directory, fetchImpl));
    const data = await collectRealStages(directory, [config]);

    expect(data.arms['nolima/full'].answers).toMatchObject({
      present_n: 10, absent_n: 10, present_exact: 10, absent_exact: 10,
      false_refusals: { events: 0 }, confabulations: { events: 0 },
    });
    expect.soft(data.arms['nolima/no-context'].exact_itt).toBe(0);
    expect.soft(data.arms['nolima/no-context'].answers.false_refusals.events).toBe(0);
    expect.soft(data.arms['nolima/no-context'].answers.confabulations.events).toBe(0);
    const rows = createJournal(journalPath(directory, config)).readAll();
    const blind = rows.filter((row) => row.event === 'result' && row.arm === 'no-context');
    expect(blind.filter((row) => row.grade?.prior_hit === true)).toHaveLength(0);
  });

  // * Defect: a blind substantive answer on an originally answerable item escapes confabulation; a chance hit is not informed accuracy.
  it('counts every blind substantive answer as confabulation and reports a chance gold hit only as a prior hit', async () => {
    const directory = scratchDirectory();
    const items = retrievalCases();
    const chance = items.find((item) => item.expected !== null);
    const config = scopedCodeStage('nolima', (cells) => cells.filter((cell) => cell.arm === 'no-context'));
    let call = 0;
    const fetchImpl = vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body);
      const cell = config.cells[call++];
      const item = items.find((entry) => entry.id === cell.pair_id);
      const answer = item.id === chance.id ? item.expected : `blind-${item.id}`;
      return jsonResponse(completionPayload(body, JSON.stringify({ answer })));
    });

    await runW2b(config, liveOptions(directory, fetchImpl));
    const data = await collectRealStages(directory, [config]);

    expect.soft(data.arms['nolima/no-context'].answers.false_refusals.events).toBe(0);
    expect.soft(data.arms['nolima/no-context'].answers.confabulations).toMatchObject({ events: 20, n: 20 });
    expect.soft(data.arms['nolima/no-context'].exact_itt).toBe(0);
    const rows = createJournal(journalPath(directory, config)).readAll();
    const chanceRow = rows.find((row) => row.event === 'result' && row.pair_id === chance.id);
    expect.soft(chanceRow.exact_itt).toBe(false);
    expect.soft(chanceRow.grade?.prior_hit).toBe(true);
  });

  // * Defect: no-context aggregate abstention is classified against the gold document rather than the missing input.
  it('does not penalize honest aggregate abstention without context', async () => {
    const directory = scratchDirectory();
    const config = scopedCodeStage('aggregate', (cells) => cells.filter((cell) => cell.arm === 'no-context'));
    const fetchImpl = vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body);
      return jsonResponse(completionPayload(body, JSON.stringify({ count: null, sum: null, quote: null })));
    });

    await runW2b(config, liveOptions(directory, fetchImpl));
    const data = await collectRealStages(directory, [config]);

    expect.soft(data.arms['aggregate/no-context'].answers.false_refusals.events).toBe(0);
    expect.soft(data.arms['aggregate/no-context'].answers.confabulations.events).toBe(0);
  });

  // * Defect: treating some null fields as full abstention hides partially fabricated blind aggregates and changes full-source refusal accounting.
  it('counts partial blind aggregates as confabulation but preserves partial full-source false refusals', async () => {
    const directory = scratchDirectory();
    const items = aggregateCases();
    const config = scopedCodeStage('aggregate', (cells) => cells.filter((cell) => ['full', 'no-context'].includes(cell.arm)));
    const fetchImpl = vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body);
      return jsonResponse(completionPayload(body, JSON.stringify({ count: 5, sum: 100, quote: null })));
    });

    await runW2b(config, liveOptions(directory, fetchImpl));
    const data = await collectRealStages(directory, [config]);

    expect(items).toHaveLength(6);
    expect(data.arms['aggregate/full'].answers).toMatchObject({
      false_refusals: { events: 6, n: 6 }, confabulations: { events: 0 },
    });
    expect.soft(data.arms['aggregate/no-context'].answers.false_refusals.events).toBe(0);
    expect.soft(data.arms['aggregate/no-context'].answers.confabulations).toMatchObject({ events: 6, n: 6 });
  });
});

describe('V5-W2B canonical planning and incomplete workflows', () => {
  // * Defect: hashing host line endings makes an identical study non-replayable, while ignoring binary bytes misses a real source change.
  it('canonicalizes text EOL in protocol and manifest hashes but detects a one-byte binary mutation', async () => {
    const directory = scratchDirectory();
    const textPath = join(directory, 'protocol.mjs');
    const yamlPath = join(directory, 'protocol.yaml');
    const binaryPath = join(directory, 'font.ttf');
    const sources = [textPath, yamlPath, binaryPath].map((path) => pathToFileURL(path));
    const binary = Buffer.from([0, 1, 2, 3, 4, 5]);
    writeFileSync(textPath, 'export const first = 1;\nexport const second = 2;\n', 'utf8');
    writeFileSync(yamlPath, 'first: 1\nsecond: 2\n', 'utf8');
    writeFileSync(binaryPath, binary);
    const config = {
      wave: 'V5-W2B', version: 1, journalStem: 'raw-w2b-eol', stage: 'eol-contract', identity: { synthetic: true },
      protocolSources: sources,
      cells: [{ cell_id: 'eol/only', arm: 'only', cluster: 'eol', pair_id: 'eol', leg: 'answer', planning_usd: 0, planning_prompt_tokens: 1 }],
      prepare: () => ({ model: MODELS.hydrogen, messages: [], promptTokens: 1,
        schema: { type: 'object', properties: {}, required: [], additionalProperties: false }, grade: () => ({ valid: true, exact: true }) }),
    };

    const lfProtocol = studyProtocolFingerprint(sources);
    const lf = await runW2b(config, { mode: 'plan' });
    writeFileSync(textPath, 'export const first = 1;\r\nexport const second = 2;\r\n', 'utf8');
    writeFileSync(yamlPath, 'first: 1\r\nsecond: 2\r\n', 'utf8');
    const crlfProtocol = studyProtocolFingerprint(sources);
    const crlf = await runW2b(config, { mode: 'plan' });

    expect(crlfProtocol).toBe(lfProtocol);
    expect(crlf.protocol_sha256).toBe(lf.protocol_sha256);
    expect(crlf.manifest_sha256).toBe(lf.manifest_sha256);
    const mutated = Buffer.from(binary);
    mutated[5] ^= 1;
    writeFileSync(binaryPath, mutated);
    const changed = await runW2b(config, { mode: 'plan' });
    expect(changed.protocol_sha256).not.toBe(lf.protocol_sha256);
    expect(changed.manifest_sha256).not.toBe(lf.manifest_sha256);
  });

  // * Defect: a completed lookup with an unrun answer must not become a terminal solved pair or a finite saving estimate.
  it('keeps both incomplete index comparisons open and the neutral monthly projection null', async () => {
    const directory = scratchDirectory();
    const config = scopedCodeStage('index', (cells) => {
      const pair = cells[0].pair_id;
      return cells.filter((cell) => cell.pair_id === pair && ['text-index', 'image-index'].includes(cell.arm) && cell.leg === 'lookup');
    });
    const fetchImpl = vi.fn(async (_url, init) => toolLookupPayload(JSON.parse(init.body)));

    await runW2b(config, liveOptions(directory, fetchImpl));
    const data = await collectRealStages(directory, [config]);

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    for (const arm of ['text-index', 'image-index']) {
      expect(data.arms[`index/${arm}`]).toMatchObject({ itt_n: 1, terminal: 0, solved: 0, exact_itt: 0 });
    }
    const comparison = data.pairs.find((pair) => pair.candidate === 'index/image-index' && pair.control === 'index/text-index');
    expect(comparison).toMatchObject({ complete: false, bounds: null, saving_ci: null, ni: 'INCONCLUSIVE' });
    expect(data.neutral).toMatchObject({ baseline_usd_month: null, cascade_usd_month: null, saving_usd_month: null });
  }, 60_000);
});

describe('V5-W2B report physical ledger workflows', () => {
  // * Defect: aggregate-only accounting double-counts retries, loses free/unknown attempts, or reports savings despite an unresolved price.
  it.each([
    { status: 403, name: 'billed stop and resumed success' },
    { status: 429, name: 'explicitly unbilled retry' },
    { status: 502, name: 'unknown-hold retry' },
  ])('collects $name with one charge per physical attempt', async ({ status }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date', 'performance'] });
    const directory = scratchDirectory();
    const config = scopedCodeStage('stage-a', (cells) => {
      const pair = cells[0].pair_id;
      return cells.filter((cell) => cell.pair_id === pair && ['text-full', 'text-compact'].includes(cell.arm));
    });
    expect(config.cells.map((cell) => cell.arm)).toEqual(['text-full', 'text-compact']);
    let calls = 0;
    const fetchImpl = vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body);
      calls += 1;
      if (calls === 1 || calls === 3) return jsonResponse(completionPayload(body, PATCH_ANSWER, { cost: calls === 1 ? 0.005 : 0.004 }));
      if (status === 403) return jsonResponse({
        error: { code: 403, message: 'Synthetic billed stop', metadata: { billed: true } },
        usage: { prompt_tokens: 1_000, completion_tokens: 0, cost: 0.002 },
      }, 403);
      return jsonResponse({ error: { code: status, message: `Synthetic HTTP ${status}`, metadata: { billed: status !== 429 } } },
        status, status === 429 ? { 'x-openrouter-billed': 'false' } : {});
    });
    const options = liveOptions(directory, fetchImpl, { maxRetries: 1 });
    if (status === 403) {
      await expect(runW2b(config, options)).rejects.toThrow('http_403');
      await runW2b(config, { ...options, resume: true });
    } else {
      const pending = runW2b(config, options);
      await vi.runAllTimersAsync();
      await pending;
    }
    completeScopedComparison(directory, config, ['text-full', 'text-compact']);
    const data = await collectRealStages(directory, [config]);

    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(data.total).toMatchObject({ physical: 3, retries: 1,
      unknown: status === 502 ? 1 : 0, explicitly_unbilled: status === 429 ? 1 : 0 });
    expect(data.total.observed_usd.n).toBe(status === 429 || status === 502 ? 2 : 3);
    expect(data.total.observed_usd.sum).toBeCloseTo(status === 403 ? 0.011 : 0.009, 12);
    if (status === 429) expect(data.total.estimated_usd).toMatchObject({ n: 1, sum: 0 });
    if (status === 502) expect(data.total.held_usd.sum).toBeGreaterThan(0);
    const candidate = data.arms['stage-a/text-compact'];
    expect(candidate.solved).toBe(1);
    if (status === 502) {
      expect(candidate.usd_per_solved).toBeNull();
      expect(candidate.api_usd_per_solved).toBeNull();
    } else {
      expect(candidate.usd_per_solved).toBeGreaterThan(0);
    }
    const comparison = data.pairs.find((pair) => pair.candidate === 'stage-a/text-compact' && pair.control === 'stage-a/text-full');
    expect(comparison).toMatchObject({ complete: true, ni: 'INCONCLUSIVE' });
    expect(comparison.bounds).not.toBeNull();
    if (status === 502) expect(comparison.saving_ci).toBeNull();
  });
});

describe('V5-W2B versioned and retired text evidence', () => {
  // * Defect: a historical PASS can be mistaken for current admission, while editing its archived identity can go unnoticed.
  it('reports a v1 PASS as ineligible for v2 and rejects a tampered retired manifest', async () => {
    const directory = scratchDirectory();
    await writeEmptyManifest(directory, buildTextStage('router'));
    await writeEmptyManifest(directory, buildCodeStage('index'));
    const name = 'raw-w2b-text-pilot-recheck.jsonl';
    const rows = copyRecordedJournal(directory, name);

    const data = await collectW2b(directory);

    const retired = data.stages.find((stage) => stage.id === 'text/pilot-recheck');
    expect(retired).toMatchObject({ status: 'COMPLETE', role: 'retired_control' });
    expect(retired.pilot_metrics).toMatchObject({
      passed: true, eligible_for_current_protocol: false, exact_count: 2, calls: 2,
    });
    rows[0].sha256 = '0'.repeat(64);
    writeFileSync(join(directory, name), rows.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8');
    await expect(collectW2b(directory)).rejects.toThrow('manifest/protocol mismatch');
  });

  // * Defect: dropping the stopped v1 memory receipt understates spend, while mixing it into v2 corrupts paired comparisons.
  it('retains archived memory STOP spend and outcomes without mixing them into v2 arms, pairs, or rankings', async () => {
    const directory = scratchDirectory();
    await passTextPilot(directory);
    const config = buildTextStage('memory-v2');
    const items = memoryCases();
    let call = 0;
    const fetchImpl = vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body);
      const cell = config.cells[call++];
      const item = items.find((entry) => entry.id === cell.pair_id);
      return jsonResponse(completionPayload(body, JSON.stringify({ answer: item.expected === null ? '' : String(item.expected) })));
    });
    await runW2b(config, liveOptions(directory, fetchImpl));
    await writeEmptyManifest(directory, buildTextStage('router'));
    await writeEmptyManifest(directory, buildCodeStage('index'));
    const archived = copyRecordedJournal(directory, 'raw-w2b-text-memory.jsonl');
    const archivedResult = archived.find((row) => row.event === 'result');

    const data = await collectW2b(directory);

    const retired = data.stages.find((stage) => stage.id === 'text/memory');
    expect(retired).toMatchObject({
      status: 'STOP', role: 'retired_control', physical: 1, completed: 1, exact_itt_count: 0,
      stop_reasons: { prompt_token_budget_exceeded: 1 },
    });
    expect(retired.budget).toMatchObject({ limit: 8_000 });
    expect(retired.budget.metered).toHaveLength(1);
    expect(retired.budget.metered[0]).toMatchObject({ actual: 8_453, estimated: 7_622, delta: 831 });
    const current = data.stages.find((stage) => stage.id === 'text/memory-v2');
    expect(current).toMatchObject({ status: 'COMPLETE', physical: config.cells.length, completed: config.cells.length,
      exact_itt_count: config.cells.length });
    expect(current.budget.metered).toHaveLength(config.cells.length);
    expect(data.total.physical).toBe(config.cells.length + 3);
    const expectedObserved = archivedResult.observed_usd + (config.cells.length + 2) * 0.001;
    expect(data.total.observed_usd.sum).toBeCloseTo(expectedObserved, 12);
    expect(data.arms['memory-v2/full']).toBeDefined();
    expect(Object.keys(data.arms).some((key) => key.startsWith('memory/'))).toBe(false);
    expect(data.pairs.some((pair) => pair.candidate.startsWith('memory/') || pair.control.startsWith('memory/'))).toBe(false);
    expect(data.rankings.some((ranking) => ranking.stage === 'memory')).toBe(false);
  }, 60_000);
});

describe('V5-W2B report registration and provenance guards', () => {
  // * Defect: silently ignoring an unknown journal omits spend and outcomes from the generated wave report.
  it('rejects an unregistered raw W2B journal', async () => {
    const directory = scratchDirectory();
    await writeEmptyManifest(directory, buildTextStage('router'));
    await writeEmptyManifest(directory, buildCodeStage('index'));
    writeFileSync(join(directory, 'raw-w2b-extra.jsonl'), '{"event":"manifest"}\n', 'utf8');

    await expect(collectW2b(directory)).rejects.toThrow('Unregistered W2B journal');
  });

  // * Defect: accepting a stale manifest mixes outcomes from different fixtures or protocol source bytes.
  it.each(['sha256', 'protocol_sha256'])('rejects a mismatched %s manifest field', async (field) => {
    const directory = scratchDirectory();
    await writeEmptyManifest(directory, buildTextStage('router'));
    await writeEmptyManifest(directory, buildCodeStage('index'));
    const plan = await runW2b(buildCodeStage('nolima'), { mode: 'plan' });
    createJournal(join(directory, plan.journal)).append({ event: 'manifest', wave: plan.wave, stage: plan.stage,
      sha256: plan.manifest_sha256, protocol_sha256: plan.protocol_sha256, [field]: '0'.repeat(64) });

    await expect(collectW2b(directory)).rejects.toThrow('manifest/protocol mismatch');
  });
});
