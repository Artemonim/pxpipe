import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { countTokens } from 'gpt-tokenizer/encoding/o200k_base';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MODELS } from './client-v5.mjs';
import { createJournal } from './journal-v5.mjs';
import { expectedLabel } from './w2a-cache.mjs';
import { buildCodeStage } from './w2b-code.mjs';
import { grepContext, retrievalCases } from './w2b-code-corpus.mjs';
import { runW2b } from './w2b-runner.mjs';

const OPENROUTER_KEY = 'sk-or-v1-w2bSyntheticOfflineKey000000';
const GOOGLE_KEY = 'AIzaW2bSyntheticOfflineKey1234567890';
const PATCH_ANSWER = JSON.stringify({ evidence: 'synthetic evidence', patch: { file: 'solution.py', expression: 'x + 1' } });
const ownedTemporaryDirectories = new Set();

function scratchDirectory() {
  const relayRoot = process.env.AGENTRELAY_TEMP;
  const directory = mkdtempSync(join(relayRoot ?? tmpdir(), 'pxpipe-w2b-code-'));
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

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
}

function completionPayload(body, content, { message = null, finish = 'stop', cost = 0.001, prompt = 1_000, cached = 0 } = {}) {
  return {
    id: 'synthetic-w2b-code-generation',
    model: body.model,
    provider: 'Synthetic Offline Provider',
    service_tier: 'flex',
    choices: [{ message: message ?? { role: 'assistant', content }, finish_reason: finish }],
    usage: { prompt_tokens: prompt, completion_tokens: 12, prompt_tokens_details: { cached_tokens: cached }, cost },
  };
}

function toolMessage(calls, extra = {}) {
  return { role: 'assistant', content: null, tool_calls: calls, ...extra };
}

function toolCall(id, name = 'read_lines', args = { page: 1, from: 1, to: 2 }) {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

function passingPatchGrade(value) {
  const valid = value !== null && typeof value === 'object' && (value.patch === null || typeof value.patch?.expression === 'string');
  const passed = valid && value.patch !== null;
  return { valid, exact: passed, patch_pass: passed, patch_state: passed ? 'passed' : 'abstained', evidence_correct: passed };
}

function offlineSandbox() {
  return { calibrateSandbox: vi.fn(() => ({ checks: 36, isolation_verified: true })), gradePatch: vi.fn(passingPatchGrade) };
}

function scopedCodeStage(stage, select, sandbox = offlineSandbox()) {
  const base = buildCodeStage(stage, { sandbox });
  return { config: { ...base, cells: select(base.cells), seriesPlanningUsd: 0 }, sandbox };
}

function onePair(stage, arm, sandbox = offlineSandbox()) {
  return scopedCodeStage(stage, (cells) => {
    const pair = cells[0].pair_id;
    return cells.filter((cell) => cell.pair_id === pair && cell.arm === arm);
  }, sandbox);
}

function journalPath(directory, config) {
  return join(directory, `${config.journalStem}-${config.stage}.jsonl`);
}

function groundedDigest(body, targetTokens) {
  const numbered = body.messages.at(-1).content.find((part) => part.type === 'text' && part.text.startsWith('1 | ')).text;
  const quote = numbered.split('\n')[0].slice(4);
  const value = { digest: '', citations: [{ line: 1, quote }] };
  while (countTokens(JSON.stringify(value)) < targetTokens) value.digest += 'grounded evidence ';
  return value;
}

function vp8lDimensions(bytes) {
  const bits = bytes.readUInt32LE(21);
  return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
}

function codePilotWire({ delta = 0, wrongLeg = null } = {}) {
  const bodies = [];
  const fetchImpl = vi.fn(async (_url, init) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    const leg = bodies.length === 1 ? 'warm' : 'probe';
    const answer = body.messages[1].content.split('\n')[0].slice('Заголовок: '.length);
    return jsonResponse(completionPayload(body, JSON.stringify({ answer: leg === wrongLeg ? 'неизвестно' : answer }), {
      prompt: 7_500 + (leg === 'probe' ? delta : 0), cached: leg === 'probe' ? 4_096 : 0,
    }));
  });
  return { bodies, fetchImpl };
}

async function runCodePilot(directory, stage = 'pilot-v2', wireOptions = {}) {
  const wire = codePilotWire(wireOptions);
  const outcome = await runW2b(buildCodeStage(stage), liveOptions(directory, wire.fetchImpl));
  return { outcome, wire };
}

function gatedCodePair(stage, arm) {
  const { config, sandbox } = onePair(stage, arm);
  return { config: { ...config, seriesPlanningUsd: buildCodeStage(stage).seriesPlanningUsd }, sandbox };
}

function stageAResponse() {
  return vi.fn(async (_url, init) => jsonResponse(completionPayload(JSON.parse(init.body), PATCH_ANSWER)));
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const directory of ownedTemporaryDirectories) rmSync(directory, { recursive: true, force: true });
  ownedTemporaryDirectories.clear();
});

describe('V5-W2.4 revised Neon cache canary and admission', () => {
  // * Defect: an ungrounded or prefix-mutating Neon canary admits paid coding stages without proving the revised wire contract.
  it('pins the explicit heading and byte-identical prefix, then admits Stage A and refuses a redundant recheck', async () => {
    const directory = scratchDirectory();
    const config = buildCodeStage('pilot-v2');
    const expected = expectedLabel(463);
    const preview = await config.prepare(config.cells[0], new Map(), { mode: 'dry-run' });
    expect(preview.grade({ answer: expected })).toMatchObject({ valid: true, exact: true });
    expect(preview.grade({ answer: '' })).toMatchObject({ valid: true, exact: false });
    expect(preview.grade({ answer: `${expected} x` })).toMatchObject({ valid: true, exact: false });

    const { outcome, wire } = await runCodePilot(directory);

    expect(outcome.summary).toMatchObject({ passed: true, exact_count: 2, prompt_token_delta: 0, cached_tokens: 4_096 });
    expect(wire.bodies).toHaveLength(2);
    const [warm, probe] = wire.bodies;
    expect(JSON.stringify(probe.messages.slice(0, 3))).toBe(JSON.stringify(warm.messages.slice(0, 3)));
    for (const body of wire.bodies) {
      expect(body.model).toBe(MODELS.neon);
      expect(body.reasoning).toMatchObject({ effort: 'high', exclude: false });
      expect(body.max_tokens).toBe(10_000);
      expect(body.response_format).toMatchObject({ type: 'json_schema', json_schema: { strict: true } });
      expect(body.messages[1].content.split('\n')[0]).toBe(`Заголовок: ${expected}`);
      expect(countTokens(body.messages[1].content)).toBeGreaterThan(4_096);
    }
    const recheck = buildCodeStage('pilot-v2-recheck');
    const recheckPreview = await recheck.prepare(recheck.cells[0], new Map(), { mode: 'dry-run' });
    expect(recheckPreview.messages[1].content.split('\n')[0]).toBe(`Заголовок: ${expectedLabel(487)}`);
    expect(recheckPreview.messages[1].content).not.toBe(warm.messages[1].content);

    const { config: stageA } = gatedCodePair('stage-a', 'text-full');
    const stageFetch = stageAResponse();
    await expect(runW2b(stageA, liveOptions(directory, stageFetch))).resolves.toMatchObject({ completed_cells: 1 });
    expect(stageFetch).toHaveBeenCalledTimes(1);
    const recheckFetch = vi.fn(async () => { throw new Error('recheck after PASS is forbidden'); });
    await expect(runW2b(recheck, liveOptions(directory, recheckFetch))).rejects.toThrow();
    expect(recheckFetch).not.toHaveBeenCalled();
    expect(existsSync(journalPath(directory, recheck))).toBe(false);
  });

  // * Defect: a one-sided token sentinel or a single exact answer can be mistaken for a successful Neon cache pilot.
  it.each([
    { name: 'one exact answer', wrongLeg: 'probe', delta: 0, exact: 1 },
    { name: 'prompt drift', wrongLeg: null, delta: 51, exact: 2 },
  ])('blocks Stage A for $name until pilot-v2-recheck passes', async ({ wrongLeg, delta, exact }) => {
    const directory = scratchDirectory();
    const failed = await runCodePilot(directory, 'pilot-v2', { wrongLeg, delta });
    expect(failed.outcome.summary).toMatchObject({ passed: false, exact_count: exact, prompt_token_delta: delta });
    const { config: stageA } = gatedCodePair('stage-a', 'text-full');
    const blockedFetch = vi.fn(async () => { throw new Error('Stage A without Neon PASS is forbidden'); });
    await expect(runW2b(stageA, liveOptions(directory, blockedFetch))).rejects.toThrow(/cache[ _]pilot/u);
    expect(blockedFetch).not.toHaveBeenCalled();

    const recheck = await runCodePilot(directory, 'pilot-v2-recheck');
    expect(recheck.outcome.summary.passed).toBe(true);
    const admittedFetch = stageAResponse();
    await expect(runW2b(stageA, liveOptions(directory, admittedFetch))).resolves.toMatchObject({ completed_cells: 1 });
    expect(admittedFetch).toHaveBeenCalledTimes(1);
  });

  // * Defect: a receipt whose recorded request differs from the current pilot manifest must not unlock paid work.
  it('rejects a tampered pilot-v2 request receipt before Stage A HTTP', async () => {
    const directory = scratchDirectory();
    await runCodePilot(directory);
    const pilot = buildCodeStage('pilot-v2');
    const path = journalPath(directory, pilot);
    const rows = createJournal(path).readAll();
    rows.find((row) => row.event === 'result' && row.leg === 'warm').request_sha256 = '0'.repeat(64);
    writeFileSync(path, rows.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8');
    const { config: stageA } = gatedCodePair('stage-a', 'text-full');
    const fetchImpl = vi.fn(async () => { throw new Error('tampered receipt must not reach HTTP'); });

    await expect(runW2b(stageA, liveOptions(directory, fetchImpl))).rejects.toThrow(/cache[ _]pilot/u);

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(existsSync(journalPath(directory, stageA))).toBe(false);
  });
});

describe('V5-W2B native archive tool workflows', () => {
  // * Defect: a lossy tool envelope, skipped replay validation, or malformed crop makes the second leg unverifiable.
  it('runs both real legs, preserves native metadata and crop provenance, and replays without HTTP', async () => {
    const directory = scratchDirectory();
    const { config, sandbox } = onePair('index', 'text-index');
    const calls = [
      toolCall('read-1', 'read_lines', { page: 1, from: 1, to: 2 }),
      toolCall('crop-1', 'crop_block', { page: 1, from: 3, to: 5 }),
    ];
    const native = toolMessage(calls, { reasoning_details: [{ type: 'synthetic', text: 'retain this metadata' }] });
    const bodies = [];
    const fetchImpl = vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body);
      bodies.push(body);
      return bodies.length === 1
        ? jsonResponse(completionPayload(body, '', { message: native, finish: 'tool_calls' }))
        : jsonResponse(completionPayload(body, PATCH_ANSWER));
    });

    const outcome = await runW2b(config, liveOptions(directory, fetchImpl));

    expect(outcome.completed_cells).toBe(2);
    expect(sandbox.calibrateSandbox).toHaveBeenCalledTimes(1);
    expect(bodies).toHaveLength(2);
    expect(bodies[0].tools).toHaveLength(2);
    expect(bodies[0].tool_choice).toBe('required');
    expect(bodies[0]).not.toHaveProperty('response_format');
    expect(bodies[1].tool_choice).toBe('none');
    expect(bodies[1].response_format).toMatchObject({ type: 'json_schema', json_schema: { strict: true } });

    const assistant = bodies[1].messages.find((message) => message.role === 'assistant');
    expect(assistant).toEqual(native);
    const tools = bodies[1].messages.filter((message) => message.role === 'tool');
    expect(tools).toHaveLength(2);
    expect(tools.every((message) => typeof message.content === 'string')).toBe(true);
    const crop = JSON.parse(tools.find((message) => message.tool_call_id === 'crop-1').content);
    const trailing = bodies[1].messages.at(-1);
    expect(trailing.role).toBe('user');
    const image = trailing.content.find((part) => part.type === 'image_url');
    expect(image.image_url.detail).toBe('low');
    const bytes = Buffer.from(image.image_url.url.split(',')[1], 'base64');
    expect(bytes.toString('ascii', 0, 4)).toBe('RIFF');
    expect(bytes.toString('ascii', 8, 16)).toBe('WEBPVP8L');
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(crop.sha256);
    expect(vp8lDimensions(bytes)).toMatchObject({ width: crop.width, height: crop.height });

    const journal = journalPath(directory, config);
    const rows = createJournal(journal).readAll();
    const lookup = rows.find((row) => row.event === 'result' && row.leg === 'lookup');
    expect(lookup).toMatchObject({ exact_itt: true, assistant_replayable: true });
    expect(lookup.assistant_sha256).toBe(createHash('sha256').update(lookup.assistant_json).digest('hex'));
    expect(outcome.summary.arms['index/text-index'].solved).toBe(1);
    const archived = readFileSync(journal, 'utf8');
    const replayFetch = vi.fn(async () => { throw new Error('replay must not dispatch HTTP'); });
    await expect(runW2b(config, liveOptions(directory, replayFetch, { resume: true }))).resolves.toMatchObject({ completed_cells: 2 });
    expect(replayFetch).not.toHaveBeenCalled();
    expect(readFileSync(journal, 'utf8')).toBe(archived);
  });

  // * Defect: retaining a redacted assistant envelope replays identifiers or treats a modified trajectory as native.
  it('blocks the answer leg and leaks neither credentials nor account identifiers after redaction', async () => {
    const directory = scratchDirectory();
    const { config } = onePair('index', 'text-index');
    const account = 'acct-w2b-offline-redaction';
    const native = toolMessage([toolCall('read-1')], {
      reasoning_details: [{ text: `OPENROUTER_KEY=${OPENROUTER_KEY}; account_id=${account}` }],
    });
    const fetchImpl = vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body);
      return jsonResponse(completionPayload(body, '', { message: native, finish: 'tool_calls' }));
    });

    await expect(runW2b(config, liveOptions(directory, fetchImpl))).resolves.toMatchObject({ completed_cells: 2 });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const rows = createJournal(journalPath(directory, config)).readAll();
    expect(rows.find((row) => row.event === 'result' && row.leg === 'lookup')).toMatchObject({
      exact_itt: false, assistant_replayable: false, assistant_sha256: null,
    });
    expect(rows.find((row) => row.event === 'skipped')).toMatchObject({ leg: 'answer', reason: 'unusable_tool_path' });
    const archived = readFileSync(journalPath(directory, config), 'utf8');
    expect(archived).not.toContain(OPENROUTER_KEY);
    expect(archived).not.toContain(account);
  });

  // * Defect: accepting an eight-line exclusion boundary as an inclusive range permits unbounded archive reads.
  it.each([
    { name: 'eight-line range', args: { page: 1, from: 1, to: 9 }, reason: 'tool_range' },
    { name: 'out-of-range page', args: { page: 999, from: 1, to: 2 }, reason: 'tool_range' },
  ])('rejects an $name before the answer leg', async ({ args, reason }) => {
    const directory = scratchDirectory();
    const { config } = onePair('index', 'text-index');
    const native = toolMessage([toolCall('invalid-range', 'read_lines', args)]);
    const fetchImpl = vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body);
      return jsonResponse(completionPayload(body, '', { message: native, finish: 'tool_calls' }));
    });

    await runW2b(config, liveOptions(directory, fetchImpl));

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const rows = createJournal(journalPath(directory, config)).readAll();
    expect(rows.find((row) => row.event === 'result')).toMatchObject({ exact_itt: false, grade: { reason } });
    expect(rows.find((row) => row.event === 'skipped')).toMatchObject({ reason: 'unusable_tool_path' });
  });

  // * Defect: losing an unknown-hold retry or accepting tool calls under tool_choice none fabricates a priced successful path.
  it('books the 502 retry once, rejects answer-leg tool calls, and leaves workflow cost unknown', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date', 'performance'] });
    const directory = scratchDirectory();
    const { config } = onePair('index', 'text-index');
    const native = toolMessage([toolCall('read-1')]);
    const invalidAnswer = toolMessage([toolCall('unexpected-answer-tool')]);
    invalidAnswer.content = PATCH_ANSWER;
    let calls = 0;
    const fetchImpl = vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body);
      calls += 1;
      if (calls === 1) return jsonResponse({ error: { code: 502, message: 'Synthetic unknown-hold retry' } }, 502);
      if (calls === 2) return jsonResponse(completionPayload(body, '', { message: native, finish: 'tool_calls', cost: 0.002 }));
      return jsonResponse(completionPayload(body, PATCH_ANSWER, { message: invalidAnswer, cost: 0.003 }));
    });

    const pending = runW2b(config, liveOptions(directory, fetchImpl, { maxRetries: 1 }));
    await vi.runAllTimersAsync();
    const outcome = await pending;

    expect(fetchImpl).toHaveBeenCalledTimes(3);
    const rows = createJournal(journalPath(directory, config)).readAll();
    expect(rows.filter((row) => row.event === 'attempt_started')).toHaveLength(3);
    expect(rows.filter((row) => row.event === 'attempt_response')).toHaveLength(3);
    expect(rows.filter((row) => row.event === 'attempt_charge')).toHaveLength(1);
    expect(rows.find((row) => row.event === 'attempt_charge').held_usd).toBeGreaterThan(0);
    expect(rows.find((row) => row.event === 'result' && row.leg === 'lookup')).toMatchObject({ attempts: 2, exact_itt: true });
    expect(rows.find((row) => row.event === 'result' && row.leg === 'answer')).toMatchObject({ ok: false, exact_itt: false });
    expect(outcome.summary.arms['index/text-index'].pairs[0]).toMatchObject({ attempts: 3, usd: null });
  });
});

describe('V5-W2B grounded oracle continuation', () => {
  // * Defect: a hard-coded digest ceiling rejects useful long evidence or admits an ungrounded summary into Neon.
  it('continues both short and long grounded digests into their real Neon answer legs', async () => {
    const directory = scratchDirectory();
    const { config } = scopedCodeStage('oracle', (cells) => {
      const pairs = [...new Set(cells.map((cell) => cell.pair_id))].slice(0, 2);
      return cells.filter((cell) => pairs.includes(cell.pair_id) && cell.arm === 'hydrogen-text');
    });
    const digests = [];
    const neonBodies = [];
    const fetchImpl = vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.model === MODELS.hydrogen) {
        const digest = groundedDigest(body, digests.length === 0 ? 60 : 850);
        digests.push(digest);
        return jsonResponse(completionPayload(body, JSON.stringify(digest)));
      }
      neonBodies.push(body);
      return jsonResponse(completionPayload(body, PATCH_ANSWER));
    });

    const outcome = await runW2b(config, liveOptions(directory, fetchImpl));

    expect(outcome.completed_cells).toBe(4);
    expect(digests).toHaveLength(2);
    expect(neonBodies).toHaveLength(2);
    for (let index = 0; index < 2; index += 1) {
      expect(JSON.stringify(neonBodies[index].messages)).toContain(digests[index].digest);
      expect(JSON.stringify(neonBodies[index].messages)).toContain(digests[index].citations[0].quote);
    }
    const rows = createJournal(journalPath(directory, config)).readAll();
    const measured = rows.filter((row) => row.event === 'result' && row.leg === 'digest');
    expect(measured[0].grade.digest_tokens).toBeLessThan(300);
    expect(measured[1].grade.digest_tokens).toBeGreaterThan(600);
    expect(rows.filter((row) => row.event === 'result' && row.leg === 'answer' && row.exact_itt)).toHaveLength(2);
    expect(rows.filter((row) => row.event === 'skipped')).toHaveLength(0);
  });

  // * Defect: skipping digest grounding can pass an invented citation while hiding the paid Hydrogen leg from ITT.
  it('rejects an out-of-range citation, skips Neon, and retains the paid digest in ITT', async () => {
    const directory = scratchDirectory();
    const { config } = onePair('oracle', 'hydrogen-text');
    const fetchImpl = vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body);
      const digest = groundedDigest(body, 60);
      digest.citations[0].line = 999_999;
      return jsonResponse(completionPayload(body, JSON.stringify(digest), { cost: 0.0015 }));
    });

    const outcome = await runW2b(config, liveOptions(directory, fetchImpl));

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const rows = createJournal(journalPath(directory, config)).readAll();
    expect(rows.find((row) => row.event === 'result')).toMatchObject({
      leg: 'digest', exact_itt: false, observed_usd: 0.0015, grade: { citations_grounded: false },
    });
    expect(rows.find((row) => row.event === 'skipped')).toMatchObject({ leg: 'answer', reason: 'unusable_digest' });
    expect(outcome.summary.arms['oracle/hydrogen-text'].pairs[0]).toMatchObject({ measured: true, completed: true, solved: false });
    expect(outcome.summary.arms['oracle/hydrogen-text'].pairs[0].usd).toBeGreaterThanOrEqual(0.0015);
  });
});

describe('V5-W2B NoLiMa structural independence', () => {
  // * Defect: target-only aliases or literal target-site matches leak the answer location in a no-literal-match corpus.
  it('uses aliases beyond targets and absent cases, and literal grep never retrieves a present target line', () => {
    const items = retrievalCases();
    expect(items).toHaveLength(20);
    const canonical = new Set(items.map((item) => item.site));
    const occurrences = [];
    for (const item of items) {
      const lines = item.pages.flatMap((page) => page.split('\n'));
      const target = item.expected === null ? null : lines.find((line) => line.includes(`Метка ${item.expected}.`));
      expect(target).toBeDefined();
      if (target !== null) expect.soft(grepContext(item).split('\n'), `${item.id} literal target retrieval`).not.toContain(target);
      for (const line of lines) {
        const location = line.split(': ')[1].split(' приняли ')[0];
        if (!canonical.has(location)) occurrences.push({ item, line, location, target: line === target });
      }
    }
    expect(occurrences.length).toBeGreaterThan(0);
    for (const [alias, uses] of Map.groupBy(occurrences, (entry) => entry.location)) {
      expect.soft(uses.some((entry) => !entry.target), `${alias} occurs outside targets`).toBe(true);
      expect.soft(uses.some((entry) => entry.item.expected === null), `${alias} occurs in absent cases`).toBe(true);
    }
  });
});
