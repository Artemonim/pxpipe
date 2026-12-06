import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { encodePagesParallel, loadDenseGeometry, rasterizeDenseText } from '../v2/dense-renderer.mjs';
import { extractRussianFactsheetV3 } from '../v3/factsheet-v3.mjs';
import { runW1, runW1Cli } from './w1-runner.mjs';
import { STACK_ITEMS } from './w1-stack-fixtures.mjs';

const MODEL = 'google/gemini-4-hydrogen';
const DYNAMIC_SCHEMA = 'Dynamic-TopK+schema';
const BM25 = 'Text-BM25-top3';
const ANCHORED = 'Text-C2-anchor';
const STACK_REPEAT = 'w1.3-10k';
const STACK_LEDGER = 'raw-w1-3-10k.jsonl';
const IMPLICIT_WAVE = 'w1.3-memory-10k';
const IMPLICIT_LEDGER = 'raw-w1-3-memory-10k.jsonl';
const SCREEN_LEDGER = 'raw-w1-1-10k.jsonl';
const IMPLICIT_TEXT = 'Text-full';
const IMPLICIT_BM25 = 'BM25-top3';
const IMPLICIT_IMAGE = 'Image-G4T-low';
const repeatFolders = [];
const SILENCE = { type: 'silence' };
const dual = [
  { type: 'ask_consultant', query: 'реставрация оттисков' },
  { type: 'read', query: 'образцы тиснения', limit: 3 },
];
const mute = (target) => ({ type: 'mute', target, rule: 7, sanction: 'мут 60 минут' });
const memoryActions = {
  m01: mute('@sample_m01'),
  m02: { type: 'search', query: 'пункт выдачи Липовый', limit: 2 },
  m03: SILENCE,
};
const combined = [
  mute('@sample_p01'),
  { type: 'reply', text: '1340' },
  { type: 'search', query: 'контрамарка волна', limit: 2 },
];

function actions(group, fixture, arm) {
  if (group === 's1' && fixture === 'r01') return arm === DYNAMIC_SCHEMA ? [...dual, dual[1]] : dual;
  if (group === 'memory' && fixture === 'm03' && arm === 'BM25-top3') return [mute('@sample_m03')];
  if (group === 'memory') return [memoryActions[fixture] ?? SILENCE];
  if (group === 'stack' && fixture === 'p01') return arm === 'Old-full' ? combined : combined.toReversed();
  return [SILENCE];
}

function priceAnswer(fixture, arm) {
  if (fixture.startsWith('q01-') && arm === BM25) return 1340;
  // * The river tariff is 1340, less 115 for the museum mark, plus 84 for the night unload.
  if (fixture === 'h01' && arm === BM25) return 1309;
  if (fixture === 'q03-literal' && arm === ANCHORED) return 1426;
  return null;
}

const promptByArm = {
  [BM25]: 910, [ANCHORED]: 5200, 'BM25-top3': 500, 'Old-full': 6500, 'Step1-stack': 4500,
};

// * Replies follow the normalized OpenRouter contract and the Hydrogen Flex rates in report W0.1.
function completion(body, id, { length = false, outputTokens, reasoningTokens = 8 } = {}) {
  const [group, fixture, arm] = id.split('/');
  const truncated = length || id === `s2/q03-literal/${BM25}`;
  const cached = arm === DYNAMIC_SCHEMA && fixture === 'r02' ? 4096 : 0;
  const missingCache = arm === DYNAMIC_SCHEMA && fixture === 'r03';
  const prompt = group === 'memory' && arm === 'Text-full' ? 1000 : (promptByArm[arm] ?? 5000);
  const output = outputTokens ?? (truncated ? body.max_tokens : 20);
  const value = group === 's2' ? { answer: priceAnswer(fixture, arm) } : { actions: actions(group, fixture, arm) };
  return Response.json({
    model: MODEL, provider: 'Google AI Studio', service_tier: 'flex',
    choices: [{ message: { role: 'assistant', content: truncated ? '{' : JSON.stringify(value) },
      finish_reason: truncated ? 'length' : 'stop' }],
    usage: {
      prompt_tokens: prompt,
      prompt_tokens_details: { cached_tokens: missingCache ? undefined : cached, cache_write_tokens: 0 },
      completion_tokens: output,
      completion_tokens_details: { reasoning_tokens: reasoningTokens },
      cost: ((prompt - cached) * 0.75 + cached * 0.0375 + output * 3.75) / 1_000_000,
    },
  });
}

function section(content, label) {
  const blocks = content.split(/^SECTION_([A-Z_]+)$/mu);
  const index = blocks.indexOf(label);
  return index === -1 ? null : blocks[index + 1].trim();
}

const docIds = (s) => [...s.matchAll(/^([CKM]\d{2}) \|/gmu)].map((m) => m[1]);
const tail = (body) => body.messages.at(-1).content;
const head = (body) => body.messages[0].content;
const prefix = (body) => JSON.stringify(body.messages.slice(0, -1));
const readRows = (path) => readFileSync(path, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
const packets = new Map();
let folder;
let journalPath;
let run;
let report;
let reserves;
let scores;
let sendCount = 0;

function newStackRepeat(wave = STACK_REPEAT, ledger = STACK_LEDGER) {
  const directory = mkdtempSync(join(tmpdir(), 'pxpipe-w1-stack-repeat-'));
  repeatFolders.push(directory);
  return { directory, wave, journalPath: join(directory, ledger), now: () => 1_000_000 };
}

beforeAll(async () => {
  folder = mkdtempSync(join(tmpdir(), 'pxpipe-w1-stack-'));
  journalPath = join(folder, 'raw-w1-3.jsonl');
  const send = async (wire, id) => {
    const body = JSON.parse(wire);
    packets.set(id, body);
    sendCount++;
    return completion(body, id);
  };
  run = await runW1({ wave: 'w1.3', mode: 'live', journalPath, send });
  const events = readRows(journalPath);
  reserves = new Map(events.filter((row) => row.event === 'reserve').map((row) => [row.id, row]));
  scores = new Map(events.filter((row) => row.event === 'result').map((row) => [row.id, row.score]));
  report = await runW1({ wave: 'w1.3', mode: 'report', journalPath });
});

afterAll(() => {
  rmSync(journalPath, { force: true });
  rmdirSync(folder);
  for (const directory of repeatFolders) {
    for (const file of [STACK_LEDGER, IMPLICIT_LEDGER, SCREEN_LEDGER, 'raw-w1-0-10k.jsonl', 'raw-w1-0.jsonl', 'raw-w1-3.jsonl']) {
      rmSync(join(directory, file), { force: true });
    }
    rmdirSync(directory);
  }
});

it('sends the textual S1 factorial with stable prefixes, both requested capabilities and separately metered cache evidence', () => {
  expect(run.stop).toBeNull();
  expect(sendCount).toBe(216);
  expect(packets.size).toBe(216);
  expect(report).toMatchObject({
    planned: 216, reserved: 216, protocol_including_conditional: 228,
    excluded_by_gate: { group: 'implicit_memory_image', outcome: 'NO-GO', planned_conditional: 12, dispatched: 0 },
    budget: { wave_limit_usd: 0.70, known_prices: 216 },
  });
  expect(report.budget.wave_accounted_usd).toBeLessThan(0.70);
  const groups = Map.groupBy([...packets], ([id]) => id.split('/')[0]);
  expect([...groups.values()].map((entries) => entries.length).sort((a, b) => a - b)).toEqual([24, 24, 48, 120]);
  expect([...packets.values()].every((body) => body.messages.every((message) => typeof message.content === 'string'))).toBe(true);

  const s1 = Map.groupBy(groups.get('s1'), ([id]) => id.split('/')[2]);
  expect(s1.size).toBe(4);
  const sessions = new Set();
  const schemas = new Set();
  for (const [arm, entries] of s1) {
    expect(entries).toHaveLength(12);
    const bodies = entries.map(([, body]) => body);
    expect(new Set(bodies.map(prefix)).size).toBe(1);
    expect(new Set(bodies.map((body) => body.session_id)).size).toBe(1);
    sessions.add(bodies[0].session_id);
    const expectedSchema = arm.endsWith('+schema');
    for (const body of bodies) {
      expect(body.response_format !== undefined).toBe(expectedSchema);
      if (expectedSchema) schemas.add(JSON.stringify(body.response_format));
      const dynamic = arm.startsWith('Dynamic-TopK');
      const got = section(dynamic ? tail(body) : head(body), 'CAPABILITIES');
      expect(docIds(got)).toHaveLength(dynamic ? 3 : 18);
      expect(section(dynamic ? head(body) : tail(body), 'CAPABILITIES')).toBeNull();
      if (dynamic) expect(tail(body).lastIndexOf('SECTION_CAPABILITIES')).toBeGreaterThan(tail(body).indexOf('SECTION_USER'));
    }
  }
  expect(sessions.size).toBe(4);
  expect(schemas.size).toBe(1);
  const sampled = section(tail(packets.get(`s1/r01/${DYNAMIC_SCHEMA}`)), 'CAPABILITIES');
  expect(docIds(sampled)).toEqual(expect.arrayContaining(['C01', 'C02']));
  expect(scores.get('s1/r01/Text-full+schema')).toMatchObject({ exact: true, matched_actions: 2 });
  expect(scores.get(`s1/r01/${DYNAMIC_SCHEMA}`)).toMatchObject({
    valid: true, exact: false, expected_actions: 2, matched_actions: 2, returned_actions: 3,
  });
  expect(report.strata[`s1/${DYNAMIC_SCHEMA}/dual_specialty`]).toMatchObject({ dispatched: 6 });
  expect(report.arms.s1[DYNAMIC_SCHEMA]).toMatchObject({
    cache: { verified_metered: 11, hit: 1, miss: 10, unclassified: 1 },
    first_in_arm: { attempts: 1, hit: 0, miss: 1 },
    later_in_arm: { attempts: 11, hit: 1, verified_missing_cache_tokens: 1 },
  });
});

it('computes S2 evidence recall from the transmitted sections and pairs paraphrases at the original-question level', () => {
  const hop = `s2/h01/${BM25}`;
  const exposed = docIds(section(tail(packets.get(hop)), 'KB'));
  expect(exposed.toSorted()).toEqual(['K01', 'K07', 'K13']);
  expect(reserves.get(hop).retrieval.kb).toMatchObject({ shown_ids: exposed, retained: 3 });
  expect(docIds(section(head(packets.get(`s2/h01/${ANCHORED}`)), 'KB'))).toHaveLength(19);
  const literal = section(tail(packets.get(`s2/q01-literal/${BM25}`)), 'USER');
  const conversational = section(tail(packets.get(`s2/q01-conversational/${BM25}`)), 'USER');
  expect(literal).toMatch(/\bK01\b/u);
  expect(conversational).not.toMatch(/\bK\d{2}\b/u);
  expect(report.strata[`s2/${BM25}/multihop`].retrieval.kb).toMatchObject({
    ranked_top3: 6, required_chunks_ranked: 18,
  });
  expect(report.arms.s2[BM25]).toMatchObject({
    completed_verified: 59, solved: 34, exact_itt_all_planned: 34 / 60, accuracy_completed: 34 / 59,
    status_counts: { truncated: 1 },
  });
  const contrast = report.paired.find((item) => item.group === 's2' && item.stratum === null);
  expect(contrast).toMatchObject({
    gained: expect.arrayContaining(['q01-literal', 'q01-without_id', 'q01-conversational', 'h01']),
    lost: ['q03-literal'], planned_pairs: 60, dispatched_pairs: 60, planned_clusters: 24, complete_clusters: 24,
    cluster_two_sided_p: 0.5,
  });
  expect(contrast.gained).toHaveLength(4);
});

it('grades implicit memory actions and compares the projected stack against the same full-stack scenario', () => {
  for (const fixture of ['m01', 'm02', 'm03']) {
    expect(scores.get(`memory/${fixture}/Text-full`)).toMatchObject({ exact: true, expected_actions: 1 });
  }
  const memory = section(tail(packets.get('memory/m01/BM25-top3')), 'MEMORY');
  expect(docIds(memory)).toHaveLength(3);
  expect(memory).toContain('@sample_m01');
  expect(scores.get('memory/m01/BM25-top3').exact).toBe(true);
  expect(scores.get('memory/m02/BM25-top3').exact).toBe(true);
  expect(scores.get('memory/m03/BM25-top3')).toMatchObject({ valid: true, exact: false });

  const old = packets.get('stack/p01/Old-full');
  const step = packets.get('stack/p01/Step1-stack');
  expect(section(tail(old), 'USER')).toBe(section(tail(step), 'USER'));
  expect(docIds(section(head(old), 'KB'))).toHaveLength(19);
  expect(docIds(section(tail(step), 'KB'))).toContain('K01');
  expect(docIds(section(tail(step), 'CAPABILITIES'))).toContain('C03');
  expect(section(tail(step), 'MEMORY')).toContain('@sample_p01');
  expect(scores.get('stack/p01/Old-full')).toMatchObject({ exact: true, matched_actions: 3 });
  expect(scores.get('stack/p01/Step1-stack')).toMatchObject({ exact: true, matched_actions: 3 });
  expect(report.arms.stack['Old-full'].solved).toBe(1);
  expect(report.arms.stack['Step1-stack'].solved).toBe(1);
  expect(report.stack_comparison).toMatchObject({ all_pairs_dispatched: true, api_prompt_token_delta_total: -24_000 });
  expect(report.stack_comparison.known_price_saving_fraction_per_solved).toBeCloseTo(1 - 0.0414 / 0.0594, 11);
  expect(report.stack_comparison.memory_share_of_content_step1_o200k).toBeLessThan(report.stack_comparison.memory_share_of_content_old_o200k);
  expect(report.section6_confirmation).toBe('INCONCLUSIVE');
});

it('settles only fresh stack slots after interruption and reports the actual paired cohorts', async () => {
  const experiment = newStackRepeat();
  const historical = new Map(['raw-w1-0.jsonl', 'raw-w1-3.jsonl'].map((file) => [
    join(experiment.directory, file), readFileSync(new URL(`./${file}`, import.meta.url)),
  ]));
  for (const [path, bytes] of historical) writeFileSync(path, bytes);
  const legacyIds = readRows(join(experiment.directory, 'raw-w1-3.jsonl'))
    .filter(({ event, group }) => event === 'reserve' && group === 'stack').map(({ id }) => id);
  const lostId = 'stack/p01/Old-full';
  const pendingId = 'stack/p02/Old-full';
  const recoveredId = 'stack/p01/Step1-stack';
  const truncatedId = 'stack/p03/Step1-stack';
  const calls = [];
  const recordWire = (wire, id) => {
    const body = JSON.parse(wire);
    calls.push({ id, cap: body.max_tokens });
    return body;
  };

  const foreignSend = vi.fn();
  let collision;
  let firstReservation;
  const stopped = await runW1({ ...experiment, mode: 'live', send: async (wire, id) => {
    recordWire(wire, id);
    firstReservation = readRows(experiment.journalPath).at(-1);
    collision = await runW1({ wave: 'w1.0-10k', mode: 'live',
      journalPath: join(experiment.directory, 'raw-w1-0-10k.jsonl'), send: foreignSend })
      .then(() => null, (error) => error.message);
    throw new TypeError('Synthetic fetch interruption before headers');
  } });
  expect(collision).toMatch(/\bEADDRINUSE\b/u);
  expect(foreignSend).not.toHaveBeenCalled();
  expect(calls.map(({ id }) => id)).toEqual([lostId]);
  expect(firstReservation).toMatchObject({ event: 'reserve', id: lostId, completion_bound: 10_000 });
  expect(stopped.budget.wave_accounted_usd).toBeCloseTo((firstReservation.prompt_bound * 0.75 + 10_000 * 3.75) / 1e6, 9);
  expect(stopped.budget.missing_prices).toBe(1);

  const responses = {
    [recoveredId]: { outputTokens: 900, reasoningTokens: 700 },
    [truncatedId]: { length: true, outputTokens: 10_000, reasoningTokens: 10_000 },
  };
  let inFlight;
  await runW1({ ...experiment, mode: 'live', send: async (wire, id) => {
    const body = recordWire(wire, id);
    if (id === pendingId) {
      inFlight = readFileSync(experiment.journalPath);
      throw new TypeError('Synthetic lost stack response');
    }
    return completion(body, id, responses[id]);
  } });
  expect(inFlight).toBeDefined();
  // * The on-disk bytes visible at dispatch represent a process lost before settlement.
  writeFileSync(experiment.journalPath, inFlight);

  const resumed = await runW1({ ...experiment, mode: 'live', send: async (wire, id) =>
    completion(recordWire(wire, id), id, responses[id]) });
  const committed = readFileSync(experiment.journalPath);
  const report = await runW1({ ...experiment, mode: 'report' });
  expect(calls.every(({ cap }) => cap === 10_000)).toBe(true);
  expect(calls.map(({ id }) => id)).toEqual([...legacyIds, 'stack/p12/Old-full']);
  expect(resumed).toMatchObject({ stop: null, planned: 24, reserved: 24, section6_confirmation: 'INCONCLUSIVE' });
  expect(report.comparison).toEqual(resumed.comparison);
  expect(report.comparison.exceptions.repeat).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: lostId, status: 'ambiguous', reason: 'transport' }),
    expect.objectContaining({ id: pendingId, status: 'unresolved_reservation' }),
    expect.objectContaining({ id: truncatedId, reason: 'truncated', diagnostics: expect.objectContaining({ length: true }) }),
  ]));
  const oldFull = report.comparison.by_arm['Old-full'];
  const step1 = report.comparison.by_arm['Step1-stack'];
  expect(oldFull).toMatchObject({ old: { planned: 12, unstarted: 1, solved: 8 },
    repeat: { reserved: 12, pending: 1, missing_prices: 2 }, common_itt: { paired: 11,
      lost: expect.arrayContaining([lostId, pendingId]) } });
  expect(step1).toMatchObject({ old: { solved: 6, length: 6 }, repeat: { length: 1 },
    common_itt: { paired: 12, gained: expect.arrayContaining([recoveredId]), lost: expect.arrayContaining([truncatedId]) } });
  expect(step1.repeat.completion_tokens).toMatchObject({ measured: 12, max: 10_000 });
  expect(step1.repeat.reasoning_tokens).toMatchObject({ measured: 12, max: 10_000 });
  expect(step1.repeat.completion_tokens.p95).toBeCloseTo(4995, 8);
  expect(step1.repeat.reasoning_tokens.p95).toBeCloseTo(4885, 8);
  const pendingReserve = readRows(experiment.journalPath).find(({ event, id }) => event === 'reserve' && id === pendingId);
  const retained = (firstReservation.reserve_nusd + pendingReserve.reserve_nusd) / 1e9;
  expect(report.budget.wave_accounted_usd - report.budget.known_subtotal_usd).toBeCloseTo(retained, 7);
  expect(report.budget.phase_accounted_usd - report.budget.wave_accounted_usd).toBeCloseTo(0.671425378 + 0.123929926, 12);
  expect(report.budget.missing_prices).toBe(2);
  expect(readFileSync(experiment.journalPath)).toEqual(committed);
  for (const [path, bytes] of historical) expect(readFileSync(path)).toEqual(bytes);
});

it('keeps a denied stack repeat closed on reinvocation and logs only typed provider details', async () => {
  const experiment = newStackRepeat();
  const detail = 'Synthetic upstream error detail excluded from public journals';
  const send = vi.fn(async () => Response.json({ error: { code: 403, message: detail } }, { status: 403 }));
  await runW1({ ...experiment, mode: 'live', send });
  const deniedBytes = readFileSync(experiment.journalPath, 'utf8');
  const [reserve, denied] = readRows(experiment.journalPath).slice(-2);
  const resumed = await runW1({ ...experiment, mode: 'live', send });

  expect(send).toHaveBeenCalledTimes(1);
  expect(denied).toMatchObject({ id: reserve.id, status: 'policy_stop', reason: 'request_denied', http_status: 403,
    diagnostics: { error_code: 403, error_type: null, limit_source: null } });
  expect(resumed.budget).toMatchObject({ wave_accounted_usd: reserve.reserve_nusd / 1e9, missing_prices: 1 });
  expect(deniedBytes).not.toContain(detail);
  expect(readFileSync(experiment.journalPath, 'utf8')).toBe(deniedBytes);
});

it('resumes fresh stack slots when a successful HTTP envelope loses its response body', async () => {
  const experiment = newStackRepeat();
  const send = vi.fn(async () => new Response(new ReadableStream({
    start(controller) { controller.error(new DOMException('Synthetic body canceled after headers', 'AbortError')); },
  }), { status: 200 }));
  await runW1({ ...experiment, mode: 'live', send });
  const [reserve, interrupted] = readRows(experiment.journalPath).slice(-2);
  const fresh = [];
  const resumed = await runW1({ ...experiment, mode: 'live', send: async (wire, id) => {
    fresh.push(id);
    return completion(JSON.parse(wire), id);
  } });

  expect(send).toHaveBeenCalledTimes(1);
  expect.soft(interrupted).toMatchObject({ id: reserve.id, status: 'ambiguous', reason: 'transport', http_status: 200 });
  expect(fresh).toHaveLength(23);
  expect(fresh).not.toContain(reserve.id);
  expect(resumed.budget.missing_prices).toBe(1);
});

it('keeps the stack repeat closed when the HTTP body is present but is invalid JSON', async () => {
  const experiment = newStackRepeat();
  const send = vi.fn(async () => new Response('{', { headers: { 'Content-Type': 'application/json' } }));
  await runW1({ ...experiment, mode: 'live', send });
  const committed = readFileSync(experiment.journalPath);
  const [reserve, invalid] = readRows(experiment.journalPath).slice(-2);
  const resumed = await runW1({ ...experiment, mode: 'live', send });

  expect(invalid).toMatchObject({ id: reserve.id, status: 'ambiguous', reason: 'invalid_response', http_status: 200 });
  expect(send).toHaveBeenCalledTimes(1);
  expect(resumed.budget).toMatchObject({ wave_accounted_usd: reserve.reserve_nusd / 1e9, missing_prices: 1 });
  expect(readFileSync(experiment.journalPath)).toEqual(committed);
});

it.each(['absent', 'changed'])('denies CLI live admission before sender setup when the frozen screen is %s', async (screen) => {
  const experiment = newStackRepeat(IMPLICIT_WAVE, IMPLICIT_LEDGER);
  if (screen === 'changed') {
    const frozen = readFileSync(new URL(`./${SCREEN_LEDGER}`, import.meta.url));
    // * Preserve every parsed row and change only the identity of the frozen byte stream.
    writeFileSync(join(experiment.directory, SCREEN_LEDGER), Buffer.concat([Buffer.from(' '), frozen]));
  }
  const createSender = vi.fn(() => { throw new Error('Unexpected sender setup in admission test'); });
  const preview = await runW1Cli(['--wave', IMPLICIT_WAVE, '--report'], experiment);
  expect(preview.prerequisite).toMatchObject({ complete_frozen_screen: false, eligible: false });

  await expect(runW1Cli(['--wave', IMPLICIT_WAVE, '--live'], { ...experiment, createSender }))
    .rejects.toThrow(/\bW1\.1-10k\b/iu);
  expect(createSender).not.toHaveBeenCalled();
  expect(readdirSync(experiment.directory)).toEqual(screen === 'changed' ? [SCREEN_LEDGER] : []);
});

const memoryGold = new Map(STACK_ITEMS.filter(({ group }) => group === 'memory').map(({ id, gold }) => [id, gold]));
const memoryMeter = {
  [IMPLICIT_TEXT]: { prompt: 2400, completion: 1500, reasoning: 1200, solved: ['m01', 'm02', 'm03', 'm04', 'm05', 'm06'] },
  [IMPLICIT_BM25]: { prompt: 1100, completion: 1100, reasoning: 1000, solved: ['m01', 'm02', 'm03', 'm04', 'm05', 'm07', 'm09'] },
  [IMPLICIT_IMAGE]: { prompt: 980, completion: 20, reasoning: 8, solved: ['m01', 'm02', 'm03', 'm04', 'm05', 'm06', 'm07', 'm08'] },
};

function implicitCompletion(fixture, arm) {
  const meter = memoryMeter[arm];
  const length = arm === IMPLICIT_IMAGE && fixture === 'm09';
  const invalid = arm === IMPLICIT_IMAGE && fixture === 'm10';
  const actions = meter.solved.includes(fixture) ? memoryGold.get(fixture) : [{ type: 'reply', text: 'Принято' }];
  const completionTokens = length ? 10_000 : meter.completion;
  // * This is the measured W1.1 route and billing shape. OpenRouter omits the image-token counter.
  return Response.json({
    model: MODEL, provider: 'Google AI Studio', service_tier: 'flex',
    choices: [{ message: { role: 'assistant', content: length || invalid ? '{' : JSON.stringify({ actions }) },
      finish_reason: length ? 'length' : 'stop' }],
    usage: {
      prompt_tokens: meter.prompt, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      completion_tokens: completionTokens, completion_tokens_details: { reasoning_tokens: length ? 9990 : meter.reasoning },
      cost: (meter.prompt * 0.75 + completionTokens * 3.75) / 1e6,
    },
  });
}

const pngBytes = ({ image_url }) => Buffer.from(image_url.url.slice('data:image/png;base64,'.length), 'base64');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

it('journals a fresh 12×3 implicit-memory pilot and reports paired quality separately from measured price', async () => {
  const experiment = newStackRepeat(IMPLICIT_WAVE, IMPLICIT_LEDGER);
  const siblings = new Map([SCREEN_LEDGER, 'raw-w1-3.jsonl'].map((file) => [
    join(experiment.directory, file), readFileSync(new URL(`./${file}`, import.meta.url)),
  ]));
  for (const [path, bytes] of siblings) writeFileSync(path, bytes);
  const sent = [];
  let firstReservation;
  const createSender = () => async (wire, id) => {
    const [, fixture, arm] = id.split('/');
    if (sent.length === 0) firstReservation = readRows(experiment.journalPath).at(-1);
    sent.push({ id, fixture, arm, body: JSON.parse(wire) });
    return implicitCompletion(fixture, arm);
  };

  const live = await runW1Cli(['--wave', IMPLICIT_WAVE, '--live'], { ...experiment, createSender });
  const committed = readFileSync(experiment.journalPath);
  const measured = await runW1({ ...experiment, mode: 'report' });
  expect(live).toMatchObject({ stop: null, planned: 36, reserved: 36,
    prerequisite: { complete_frozen_screen: true, pixel_screen_kill: false, screen: 'INCONCLUSIVE', eligible: true } });
  expect(measured.paired).toEqual(live.paired);
  expect(measured.budget).toEqual(live.budget);
  expect(readFileSync(experiment.journalPath)).toEqual(committed);
  for (const [path, bytes] of siblings) expect(readFileSync(path)).toEqual(bytes);
  expect(firstReservation).toMatchObject({ event: 'reserve', id: sent[0].id, completion_bound: 10_000 });
  expect(firstReservation.reserve_nusd / 1e9).toBeCloseTo((firstReservation.prompt_bound * 0.75 + 10_000 * 3.75) / 1e6, 9);
  expect(new Set(sent.map(({ id }) => id)).size).toBe(36);
  expect(sent.every(({ id }) => id.startsWith(`${IMPLICIT_WAVE}/`))).toBe(true);

  const byFixture = Map.groupBy(sent, ({ fixture }) => fixture);
  expect([...byFixture.keys()].sort()).toEqual([...memoryGold.keys()].sort());
  const starts = [...byFixture.values()].map(([first]) => first.arm);
  const sessions = new Set();
  const treatmentArms = [IMPLICIT_BM25, IMPLICIT_IMAGE, IMPLICIT_TEXT];
  for (const [fixture, requests] of byFixture) {
    expect(requests.map(({ arm }) => arm).sort()).toEqual(treatmentArms);
    const control = packets.get(`memory/${fixture}/${IMPLICIT_TEXT}`);
    const source = section(tail(control), 'MEMORY');
    for (const { arm, body } of requests) {
      sessions.add(body.session_id);
      expect(body).toMatchObject({ model: MODEL, service_tier: 'flex', max_tokens: 10_000,
        reasoning: { effort: 'low', exclude: true }, plugins: [],
        provider: { only: ['google-ai-studio/flex'], allow_fallbacks: false,
          max_price: { prompt: 0.75, completion: 3.75 } } });
      expect(body).not.toHaveProperty('tools');
      expect(body.response_format).toEqual(control.response_format);
      expect(head(body).split('\n\n').slice(1)).toEqual(head(control).split('\n\n').slice(1));

      const content = tail(body);
      const text = typeof content === 'string' ? content : content.filter(({ type }) => type === 'text').map((part) => part.text).join('');
      for (const name of ['CONTEXT', 'USER']) expect(section(text, name)).toBe(section(tail(control), name));
      if (arm !== IMPLICIT_IMAGE) {
        const historical = packets.get(`memory/${fixture}/${arm}`);
        expect(body.session_id).not.toBe(historical.session_id);
        expect(typeof content).toBe('string');
        expect(section(text, 'MEMORY')).toBe(section(tail(historical), 'MEMORY'));
        continue;
      }
      const images = content.filter(({ type }) => type === 'image_url');
      expect(images.length).toBeGreaterThan(0);
      for (const part of images) {
        expect(part.image_url).toMatchObject({ url: expect.stringMatching(/^data:image\/png;base64,/u), detail: 'low' });
        expect(pngBytes(part).subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
      }
      // * Use the old text control as the independent source for the existing factsheet and raster primitives.
      expect(section(text, 'MEMORY')).toBe(extractRussianFactsheetV3(source, { maxChars: 2400 }).text.trim());
      if (fixture === 'm01') {
        const geometry = await loadDenseGeometry('G4T');
        const expected = await encodePagesParallel('png', rasterizeDenseText(source, geometry));
        expect(images.map((part) => sha256(pngBytes(part)))).toEqual(expected.map(({ bytes }) => sha256(bytes)));
      }
    }
  }
  expect(sessions.size).toBe(3);
  for (const arm of treatmentArms) expect(starts.filter((first) => first === arm)).toHaveLength(4);

  expect(measured).toMatchObject({ ni_margin: -0.03, section6_confirmation: 'INCONCLUSIVE',
    budget: { known_prices: 36, missing_prices: 0 }, arms: {
      [IMPLICIT_TEXT]: { solved: 6, dispatched: 12 },
      [IMPLICIT_BM25]: { solved: 7, dispatched: 12 },
      [IMPLICIT_IMAGE]: { solved: 8, dispatched: 12, completed_verified: 11, length: 1, invalid_contract: 1,
        exact_itt: 8 / 12, accuracy_completed: 8 / 11,
        tokens: { completion_tokens: { measured: 12, max: 10_000 }, reasoning_tokens: { max: 9990 }, image_tokens: { measured: 0 } } },
    } });
  const image = measured.arms[IMPLICIT_IMAGE];
  expect(image.tokens.completion_tokens.p95).toBeCloseTo(4511, 8);
  // * Eleven ordinary visual replies cost $0.00081 each and the length reply costs $0.038235.
  expect(image.usd_per_solved).toBeCloseTo(0.047145 / 8, 12);
  expect(image.usd_per_solved).toBeLessThan(measured.arms[IMPLICIT_TEXT].usd_per_solved);
  expect(image.usd_per_solved).toBeLessThan(measured.arms[IMPLICIT_BM25].usd_per_solved);
  expect(measured.budget.observed_usd).toBeCloseTo(0.0891 + 0.0594 + 0.047145, 12);
  const siblingSubtotal = 0.88323375 + 0.67142535;
  const siblingAccounted = measured.budget.phase_accounted_usd - measured.budget.wave_accounted_usd;
  // * Each of the 288 screen and 215 historical charges can round up by one nanodollar.
  expect(siblingAccounted).toBeGreaterThanOrEqual(siblingSubtotal);
  expect(siblingAccounted).toBeLessThanOrEqual(siblingSubtotal + (288 + 215) / 1e9);

  const byBaseline = new Map(measured.paired.map((pair) => [pair.baseline, pair]));
  expect([...byBaseline.keys()].sort()).toEqual([IMPLICIT_BM25, IMPLICIT_TEXT]);
  expect(byBaseline.get(IMPLICIT_TEXT)).toMatchObject({ gained: ['m07', 'm08'], lost: [], both_correct: 6, neither_correct: 4,
    cluster_two_sided_p: 0.5, exploratory_bh_q: 1 });
  expect(byBaseline.get(IMPLICIT_BM25)).toMatchObject({ gained: ['m06', 'm08'], lost: ['m09'], both_correct: 6, neither_correct: 3,
    cluster_two_sided_p: 1, exploratory_bh_q: 1 });
  for (const pair of byBaseline.values()) {
    expect(pair).toMatchObject({ first: IMPLICIT_IMAGE, planned_pairs: 12, dispatched_pairs: 12, complete_clusters: 12,
      complete_verified: true, ni: 'INCONCLUSIVE' });
    expect(pair.newcombe_cell_descriptive.lower_onesided_95).toBeLessThan(-0.03);
    expect(pair.newcombe_cell_descriptive.upper_onesided_95).toBeGreaterThan(-0.03);
  }
});
