import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  evaluateCacheSentinel,
  logicalPrefixSha256,
} from './cache-sentinel-v5.mjs';
import { createJournal } from './journal-v5.mjs';
import {
  ACK,
  GAP_GRACE_MS,
  PILOT_CAP_USD,
  buildCacheJobs,
  buildPilotRecheckJobs,
  buildTailCachePilotJobs,
  cacheGroupIdentity,
  pilotGate,
  chooseNext,
  classifyPair,
} from './w2a-cache.mjs';
import {
  JOURNALS,
  budgetJournalPaths,
  buildProgram,
  logicalPrefixSha,
  prepareCall,
  runLive,
  tailPilotCandidate,
} from './w2a-direct.mjs';
import {
  evaluateCacheSentinel as legacyEvaluateCacheSentinel,
  logicalPrefixSha256 as legacyLogicalPrefixSha256,
} from './w3-security-fixtures.mjs';
import { scanTextForPii } from './w3-pii.mjs';

const FIXED_NOW = Date.parse('2034-01-02T12:00:00.000Z');
const PACING_KEYS = ['V5_PACING_MIN_INTERVAL_MS', 'V5_PACING_TPM_LIMIT'];
const originalPacing = Object.fromEntries(PACING_KEYS.map((key) => [key, process.env[key]]));
const temporaryDirectories = new Set();

function scratchDirectory() {
  const configured = process.env.AGENTRELAY_TEMP;
  const relayRoot = typeof configured === 'string' && configured.trim() ? configured : null;
  const directory = mkdtempSync(join(relayRoot ?? tmpdir(), 'pxpipe-w2a-cache-verifier-'));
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

function directPayload(answer = '', { prompt = 20_000, cached = 0, completion = 12, thoughts = 3 } = {}) {
  return {
    candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: JSON.stringify({ answer }) }] } }],
    usageMetadata: {
      promptTokenCount: prompt,
      candidatesTokenCount: completion,
      thoughtsTokenCount: thoughts,
      cachedContentTokenCount: cached,
      promptTokensDetails: [{ modality: 'TEXT', tokenCount: prompt }],
    },
  };
}

function successfulCacheFetch() {
  return vi.fn(async (_url, init) => {
    const body = JSON.parse(init.body);
    const finalText = body.contents.at(-1).parts.at(-1).text ?? '';
    const question = finalText.includes('\n') ? finalText.slice(finalText.lastIndexOf('\n') + 1) : finalText;
    const isProbe = question.startsWith('Как называется');
    return jsonResponse(directPayload('', { cached: isProbe ? 16_384 : 0 }));
  });
}

function runStage(directory, stage, fetchImpl, options = {}) {
  let now = options.startNow ?? FIXED_NOW;
  return runLive({
    stage,
    directory,
    envPath: options.envPath ?? syntheticEnv(directory),
    fetchImpl,
    clock: () => now,
    sleep: async (ms) => { now += ms; },
    apiKey: options.apiKey,
    replaceInterruptedGroups: options.replaceInterruptedGroups,
  });
}

function readRows(directory, stage) {
  return createJournal(join(directory, JOURNALS[stage])).readAll();
}

function measuredPilotRow(job, { prompt, cached = 0, hash, at = FIXED_NOW, estimated = 0.001 }) {
  return {
    event: 'result', cell_id: job.cell_id, route: 'direct-google', ok: true, http_status: 200,
    transport_error: false, invalid_format: false, observed_usd: null, estimated_usd: estimated,
    usage: { prompt_tokens: prompt, cached_tokens: cached },
    logical_prefix_sha256: hash,
    successful_request_started_at: at,
    at,
  };
}

function independentPilotRows(jobs, { coldPrompt = 20_521, historicalShift = true } = {}) {
  const warm = jobs.find((job) => job.phase === 'warm');
  const probe = jobs.find((job) => job.phase === 'probe');
  const cold = jobs.find((job) => job.phase === 'control');
  const warmPrompt = historicalShift ? 21_255 : 20_000;
  const probePrompt = historicalShift ? 20_552 : 20_000;
  return [
    measuredPilotRow(warm, { prompt: warmPrompt, hash: 'independent-shared-prefix' }),
    measuredPilotRow(probe, {
      prompt: probePrompt, cached: 16_384, hash: 'independent-shared-prefix', at: FIXED_NOW + probe.delay_ms,
    }),
    measuredPilotRow(cold, { prompt: coldPrompt, hash: 'independent-cold-prefix' }),
  ];
}

async function createPassingTailPilot(directory) {
  const fetchImpl = successfulCacheFetch();
  const outcome = await runStage(directory, 'tail-cache-pilot', fetchImpl);
  const candidate = tailPilotCandidate(directory);
  expect(outcome.stopped).toBeNull();
  expect(candidate.gate.pass, candidate.gate.reasons.join('+')).toBe(true);
  expect(fetchImpl).toHaveBeenCalledTimes(3);
  return candidate;
}

function cacheAdmission(candidate) {
  return {
    event: 'cache_admission', protocol: 'V5-W2.1-direct', stage: 'cache',
    pilot_stage: 'tail-cache-pilot', pilot_journal: JOURNALS['tail-cache-pilot'],
    pilot_latest_at: candidate.at, pilot_protocol_sha256: candidate.protocol_sha256,
    at: FIXED_NOW,
  };
}

function validCacheResult(job, { at = FIXED_NOW, ok = true, status = 200, seed = job.prefix_seed } = {}) {
  const probe = job.phase === 'probe';
  const warmAt = at;
  const started = probe ? at + job.delay_ms : at;
  return {
    event: 'result', protocol: 'V5-W2.1-direct', cell_id: job.cell_id,
    group_id: job.group_id, origin_group_id: job.origin_group_id ?? job.group_id,
    phase: job.phase, series: job.series, carrier: job.carrier, route: 'direct-google',
    ok, http_status: status, transport_error: !ok, invalid_format: false,
    observed_usd: null, estimated_usd: ok ? 0.001 : null, held_usd: ok ? null : 0.01,
    billing_unknown: !ok, usage: { prompt_tokens: 20_000, cached_tokens: probe ? 16_384 : 0 },
    logical_prefix_sha256: `independent-${job.group_id}`,
    successful_request_started_at: ok ? started : null,
    completed_at: started + 1000,
    first_request_started_at: started, final_request_started_at: started,
    equal_prefix: probe ? true : null, mutation_locus: job.series === 'partial' && probe ? 'post_ack' : null,
    question_sha256: `question-${job.series}`,
    retained_sha256: job.retained_sha256 ?? null,
    suffix_sha256: job.suffix_sha256 ?? null,
    suffix_chars: job.suffix_chars ?? null,
    prefix_seed: seed, canonical: job.canonical !== false,
    group_nonce: job.group_nonce, group_salt: job.group_salt,
    group_generation: job.group_generation ?? 0, replacement_of: job.replacement_of ?? null,
    at: started + 1000,
  };
}

beforeEach(() => {
  process.env.V5_PACING_MIN_INTERVAL_MS = '0';
  process.env.V5_PACING_TPM_LIMIT = '1000000000';
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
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

describe('V5-W3-Tail B2/X3 independent cache sentinel', () => {
  // * Defect: accepting only ±50 would reject the measured Google ±700 pool shift; loose bounds would admit token drift or another prefix.
  it('classifies same-pool and ±700 shifts independently of hit/zero/null telemetry', () => {
    const hash = 'a'.repeat(64);
    const cases = [
      ...[0, 50, -50].map((delta) => ({ delta, shift: 'same_pool', valid: true })),
      ...[680, 698, 720].map((delta) => ({ delta, shift: 'pool_plus_700', valid: true })),
      ...[-680, -703, -720].map((delta) => ({ delta, shift: 'pool_minus_700', valid: true })),
      ...[51, -51, 679, -679, 721, -721].map((delta) => ({ delta, shift: 'drift_invalid', valid: false })),
    ];
    for (const { delta, shift, valid } of cases) {
      for (const cached of [16_384, 0, null]) {
        const actual = evaluateCacheSentinel(
          { logical_prefix_sha256: hash, usage: { prompt_tokens: 20_000 } },
          { logical_prefix_sha256: hash, usage: { prompt_tokens: 20_000 + delta, cached_tokens: cached } },
        );
        expect(actual, `delta=${delta} cached=${cached}`).toMatchObject({
          hash_match: true, delta_pt: delta, pool_shift: shift,
          delta_pt_valid: valid, cache_hit: cached > 0, passed: valid && cached > 0,
        });
      }
    }
    for (const delta of [0, 700, -703]) {
      const foreign = evaluateCacheSentinel(
        { logical_prefix_sha256: hash, usage: { prompt_tokens: 20_000 } },
        { logical_prefix_sha256: 'b'.repeat(64), usage: { prompt_tokens: 20_000 + delta, cached_tokens: 16_384 } },
      );
      expect(foreign, `foreign delta=${delta}`).toMatchObject({
        hash_match: false, passed: false,
      });
      if (delta !== 0) expect(foreign.delta_pt_valid, 'a pool shift never repairs prefix_mismatch').toBe(false);
    }
  });

  // * Defect: extracting the W3 shared sentinel must not change its historical digest or pool-boundary behavior.
  it('preserves W3.1 logical-prefix hashing and sentinel reexports with an independent SHA-256 oracle', () => {
    const messages = [
      { role: 'system', content: 'Синтетический системный anchor' },
      { role: 'user', content: 'Независимый префикс архива' },
      { role: 'assistant', content: ACK },
      { role: 'user', content: 'Вопрос вне хеша' },
    ];
    const expected = createHash('sha256').update(JSON.stringify(messages.slice(0, -1))).digest('hex');
    expect(logicalPrefixSha256(messages)).toBe(expected);
    expect(legacyLogicalPrefixSha256(messages)).toBe(expected);
    const rows = [
      { logical_prefix_sha256: expected, usage: { prompt_tokens: 21_255 } },
      { logical_prefix_sha256: expected, usage: { prompt_tokens: 20_552, cached_tokens: 16_384 } },
    ];
    expect(evaluateCacheSentinel(...rows)).toEqual(legacyEvaluateCacheSentinel(...rows));
    expect(evaluateCacheSentinel(...rows)).toMatchObject({ passed: true, delta_pt: -703, pool_shift: 'pool_minus_700' });
  });

  // * Defect: pair classification must expose token_drift/prefix_mismatch as incomparable instead of relying only on the sentinel boolean.
  it('maps out-of-pool deltas and foreign hashes to independent pair incompatibility reasons', () => {
    const jobs = buildTailCachePilotJobs();
    const probe = jobs.find((job) => job.phase === 'probe');
    const [warm, hit] = independentPilotRows(jobs, { historicalShift: false }).slice(0, 2);
    for (const delta of [51, -51, 679, -679, 721, -721]) {
      const row = structuredClone(hit);
      row.usage.prompt_tokens = 20_000 + delta;
      const pair = classifyPair(probe, warm, row, { routeCanCache: true });
      expect(pair.comparable).toBe(false);
      expect(pair.reasons).toContain('token_drift');
    }
    for (const delta of [0, 700, -703]) {
      const row = structuredClone(hit);
      row.usage.prompt_tokens = 20_000 + delta;
      row.logical_prefix_sha256 = 'independent-foreign-prefix';
      const pair = classifyPair(probe, warm, row, { routeCanCache: true });
      expect(pair.comparable).toBe(false);
      expect(pair.reasons).toContain('prefix_mismatch');
    }
  });

  // * Probe: independent warm/probe render caches model separate processes; partial identity still includes only the unchanged pre-ACK turns.
  it('recomputes the same partial logical hash with an empty render cache for text and VP8L', async () => {
    const pairs = buildCacheJobs(2).filter((job) => job.series === 'partial');
    for (const carrier of ['text', 'vp8l']) {
      const [warm, probe] = pairs.filter((job) => job.carrier === carrier);
      const warmPrepared = await prepareCall(warm, new Map());
      const probePrepared = await prepareCall(probe, new Map());
      expect(JSON.stringify(probePrepared.contents.slice(0, 2))).toBe(JSON.stringify(warmPrepared.contents.slice(0, 2)));
      expect(logicalPrefixSha(probePrepared.system, probePrepared.contents))
        .toBe(logicalPrefixSha(warmPrepared.system, warmPrepared.contents));
      expect(probePrepared.contents[2].parts[0].text.endsWith(`\n${probe.question}`)).toBe(true);
    }
  }, 120_000);

  // * Defect: a probe exactly at delay+45s is valid; one millisecond later must be rejected rather than dispatched as a TTL miss.
  it('keeps the in-process probe expiry boundary inclusive', () => {
    const warm = { cell_id: 'warm', phase: 'warm', group_id: 'g', delay_ms: 60_000 };
    const probe = { cell_id: 'probe', phase: 'probe', group_id: 'g', delay_ms: 60_000, warm_cell_id: 'warm' };
    const state = (now) => ({
      pending: [probe], anchors: new Map([['g', 10_000]]), now,
      lastStart: now - 8_000, committed: [], durationOf: () => 1000,
      byId: new Map([['warm', warm], ['probe', probe]]),
    });
    expect(chooseNext(state(10_000 + 60_000 + GAP_GRACE_MS))).toMatchObject({ type: 'dispatch', job: probe });
    expect(chooseNext(state(10_000 + 60_000 + GAP_GRACE_MS + 1))).toMatchObject({ type: 'miss', job: probe });
  });
});

describe('V5-W3-Tail B1 fresh admission and real 72-call runner', () => {
  // * F-AUD-1: the historical 72k warm/probe/cold measurements prove that -703 is a valid pool shift, not a false floor rejection.
  it('F-AUD-1 admits the historical -703 tail pilot and then executes exactly 72 canonical cache calls', async () => {
    const directory = scratchDirectory();
    const jobs = buildTailCachePilotJobs();
    const pilotFetch = vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body);
      const prefix = body.contents[0].parts[0].text;
      const finalText = body.contents.at(-1).parts.at(-1).text;
      const isCold = prefix.startsWith(jobs.find((job) => job.phase === 'control').expected_answer);
      const isProbe = finalText.startsWith('Как называется');
      const prompt = isCold ? 20_521 : isProbe ? 20_552 : 21_255;
      return jsonResponse(directPayload('', { prompt, cached: isProbe ? 16_384 : 0 }));
    });
    const pilotOutcome = await runStage(directory, 'tail-cache-pilot', pilotFetch);
    const candidate = tailPilotCandidate(directory);
    const cacheFetch = successfulCacheFetch();
    let cacheOutcome = null;
    let cacheError = null;
    if (candidate.gate.pass) {
      try { cacheOutcome = await runStage(directory, 'cache', cacheFetch); } catch (error) { cacheError = error; }
    } else {
      try { await runStage(directory, 'cache', cacheFetch); } catch (error) { cacheError = error; }
    }
    const cacheRows = readRows(directory, 'cache');
    const results = cacheRows.filter((row) => row.event === 'result');

    expect({
      pilotStop: pilotOutcome.stopped,
      pilotCalls: pilotFetch.mock.calls.length,
      pilotPass: candidate.gate.pass,
      pilotReasons: candidate.gate.reasons,
      delta: candidate.gate.pair.delta_prompt_tokens,
      cacheError: cacheError?.message ?? null,
      admission: cacheRows.some((row) => row.event === 'cache_admission'),
      cacheCalls: cacheFetch.mock.calls.length,
      resultRows: results.length,
      cacheStop: cacheOutcome?.stopped ?? null,
    }, 'historical independent warm=21255 probe=20552 cached=16384 cold=20521 must admit the fresh pilot').toEqual({
      pilotStop: null, pilotCalls: 3, pilotPass: true, pilotReasons: [], delta: -703,
      cacheError: null, admission: true, cacheCalls: 72, resultRows: 72, cacheStop: null,
    });

    const program = await buildProgram();
    const jobsById = new Map(program.cache.map((job) => [job.cell_id, job]));
    const requests = cacheFetch.mock.calls.map(([, init]) => JSON.parse(init.body));
    const bodies = new Map(results.map((row, index) => [row.cell_id, requests[index]]));
    const pairs = new Map();
    for (const job of program.cache.filter((item) => item.phase === 'probe')) {
      const warmBody = bodies.get(job.warm_cell_id);
      const probeBody = bodies.get(job.cell_id);
      const warmJob = jobsById.get(job.warm_cell_id);
      expect(JSON.stringify(probeBody.systemInstruction)).toBe(JSON.stringify(warmBody.systemInstruction));
      expect(JSON.stringify(probeBody.contents.slice(0, 2))).toBe(JSON.stringify(warmBody.contents.slice(0, 2)));
      expect(probeBody.contents[1]).toEqual({ role: 'model', parts: [{ text: ACK }] });
      expect(probeBody.generationConfig).toMatchObject({ maxOutputTokens: 10_000, thinkingConfig: { thinkingLevel: 'LOW' } });
      if (job.series === 'partial') {
        expect(job.question).toBe(warmJob.question);
        const warmTail = warmBody.contents[2].parts[0].text;
        const probeTail = probeBody.contents[2].parts[0].text;
        expect(warmTail).toBe(`${warmJob.post_ack_retained}${warmJob.post_ack_suffix}\n${job.question}`);
        expect(probeTail).toBe(`${job.post_ack_retained}${job.post_ack_suffix}\n${job.question}`);
        expect(job.post_ack_suffix).toHaveLength(warmJob.post_ack_suffix.length);
        expect(job.post_ack_suffix).not.toBe(warmJob.post_ack_suffix);
        expect(job.mutation_locus).toBe('post_ack');
      }
      pairs.set(job.group_id, { warmJob, probeJob: job, warmHash: results.find((row) => row.cell_id === job.warm_cell_id).logical_prefix_sha256 });
    }
    // An empty render cache models a new process on every probe, including binary VP8L prefixes.
    for (const { warmJob, probeJob, warmHash } of pairs.values()) {
      const prepared = await prepareCall(probeJob, new Map());
      expect(logicalPrefixSha(prepared.system, prepared.contents), `${probeJob.cell_id} / warm ${warmJob.cell_id}`).toBe(warmHash);
    }
  }, 300_000);

  // * Defect: changing only the warm/probe sentinel must not weaken the independent cold floor and same-scale controls.
  it('F-AUD-1 retains cold-below-floor and cold-too-far rejection while accepting the measured -703 example', () => {
    const jobs = buildTailCachePilotJobs();
    const valid = independentPilotRows(jobs);
    expect(valid[0].usage.prompt_tokens - valid[2].usage.prompt_tokens).toBe(734);
    for (const coldPrompt of [3_900, 18_000]) {
      const gate = pilotGate(independentPilotRows(jobs, { coldPrompt }), jobs);
      expect(gate.pass).toBe(false);
      expect(gate.reasons).toContain('control_prefix_not_above_floor');
    }
    expect(pilotGate(valid, jobs).pass, 'independent historical 72k example').toBe(true);
  });

  // * Defect: ordinary same-pool admission must not depend on the historical -703 red path; all 72 requests retain canonical byte identity.
  it('runs all 72 canonical calls after an ordinary fresh same-pool pilot', async () => {
    const directory = scratchDirectory();
    await createPassingTailPilot(directory);
    const cacheFetch = successfulCacheFetch();
    const outcome = await runStage(directory, 'cache', cacheFetch);
    const rows = readRows(directory, 'cache');
    const results = rows.filter((row) => row.event === 'result');
    const program = await buildProgram();
    expect(outcome.stopped).toBeNull();
    expect(cacheFetch).toHaveBeenCalledTimes(72);
    expect(results).toHaveLength(72);
    expect(rows.some((row) => row.event === 'cache_admission')).toBe(true);

    const jobsById = new Map(program.cache.map((job) => [job.cell_id, job]));
    const requests = cacheFetch.mock.calls.map(([, init]) => JSON.parse(init.body));
    const bodies = new Map(results.map((row, index) => [row.cell_id, requests[index]]));
    for (const job of program.cache.filter((item) => item.phase === 'probe')) {
      const warmBody = bodies.get(job.warm_cell_id);
      const probeBody = bodies.get(job.cell_id);
      const warmJob = jobsById.get(job.warm_cell_id);
      expect(JSON.stringify(probeBody.systemInstruction)).toBe(JSON.stringify(warmBody.systemInstruction));
      expect(JSON.stringify(probeBody.contents.slice(0, 2))).toBe(JSON.stringify(warmBody.contents.slice(0, 2)));
      expect(probeBody.contents[1]).toEqual({ role: 'model', parts: [{ text: ACK }] });
      expect(probeBody.generationConfig).toMatchObject({ maxOutputTokens: 10_000, thinkingConfig: { thinkingLevel: 'LOW' } });
      if (job.series === 'partial') {
        expect(job.question).toBe(warmJob.question);
        expect(warmBody.contents[2].parts[0].text).toBe(`${warmJob.post_ack_retained}${warmJob.post_ack_suffix}\n${job.question}`);
        expect(probeBody.contents[2].parts[0].text).toBe(`${job.post_ack_retained}${job.post_ack_suffix}\n${job.question}`);
        expect(job.post_ack_suffix).toHaveLength(warmJob.post_ack_suffix.length);
        expect(job.post_ack_suffix).not.toBe(warmJob.post_ack_suffix);
        expect(job.mutation_locus).toBe('post_ack');
      }
    }
  }, 300_000);

  // * Defect: passing historical pilots are reports only and must never substitute for the fresh three-call Tail admission pilot.
  it('rejects cache admission when only the two legacy pilots pass', async () => {
    const directory = scratchDirectory();
    await runStage(directory, 'pilot', successfulCacheFetch());
    await runStage(directory, 'pilot-recheck', successfulCacheFetch());
    const program = await buildProgram();
    expect(program.tail_cache_pilot_usd).toBeLessThanOrEqual(PILOT_CAP_USD);
    expect(pilotGate(readRows(directory, 'pilot'), program.pilot).pass).toBe(true);
    expect(pilotGate(readRows(directory, 'pilot-recheck'), buildPilotRecheckJobs()).pass).toBe(true);
    const fetchImpl = vi.fn(async () => { throw new Error('legacy pilots admitted a forbidden cache fetch'); });
    await expect(runStage(directory, 'cache', fetchImpl)).rejects.toThrow('passing fresh tail-cache-pilot');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(existsSync(join(directory, JOURNALS.cache))).toBe(false);
  }, 120_000);
});

describe('V5-W3-Tail B3 resume replacement and preflight integrity', () => {
  // * F-AUD-4: validation before the first POST must leave no billable/unknown exchange and must permit a clean retry in the same directory.
  it('F-AUD-4 leaves a new tail-pilot journal untouched on missing key and permits a valid rerun', async () => {
    const directory = scratchDirectory();
    const missingEnv = syntheticEnv(directory, { google: false });
    const blockedFetch = vi.fn(async () => { throw new Error('preflight missing key reached fetch'); });
    await expect(runStage(directory, 'tail-cache-pilot', blockedFetch, { envPath: missingEnv })).rejects.toThrow('GEMINI_API_KEY');
    expect(blockedFetch).not.toHaveBeenCalled();
    expect.soft(existsSync(join(directory, JOURNALS['tail-cache-pilot']))).toBe(false);
    expect(existsSync(join(directory, `${JOURNALS['tail-cache-pilot']}.lock`))).toBe(false);
    let validError = null;
    try { await createPassingTailPilot(directory); } catch (error) { validError = error; }
    expect(validError?.message ?? null).toBeNull();
    expect(tailPilotCandidate(directory).gate.pass).toBe(true);
  }, 120_000);

  // * F-AUD-4: cache admission also requires provider preflight before its first journal/attempt bytes; a valid retry performs the full plan.
  it('F-AUD-4 leaves a new cache journal untouched on missing key and permits the full valid rerun', async () => {
    const directory = scratchDirectory();
    await createPassingTailPilot(directory);
    const missingEnv = syntheticEnv(directory, { google: false });
    const blockedFetch = vi.fn(async () => { throw new Error('cache preflight missing key reached fetch'); });
    await expect(runStage(directory, 'cache', blockedFetch, { envPath: missingEnv })).rejects.toThrow('GEMINI_API_KEY');
    expect(blockedFetch).not.toHaveBeenCalled();
    expect.soft(existsSync(join(directory, JOURNALS.cache))).toBe(false);
    expect(existsSync(join(directory, `${JOURNALS.cache}.lock`))).toBe(false);
    const validFetch = successfulCacheFetch();
    let outcome = null;
    let validError = null;
    try { outcome = await runStage(directory, 'cache', validFetch); } catch (error) { validError = error; }
    expect(validError?.message ?? null).toBeNull();
    expect(outcome?.stopped).toBeNull();
    expect(validFetch).toHaveBeenCalledTimes(72);
    expect(readRows(directory, 'cache').filter((row) => row.event === 'result')).toHaveLength(72);
    expect(existsSync(join(directory, `${JOURNALS.cache}.lock`))).toBe(false);
  }, 300_000);

  // * F-AUD-7: an expired/failed prior replacement is invalid physical history; only an explicit flag may create the next deterministic generation.
  it.each(['expired_probe', 'failed_warm'])('F-AUD-7 replaces an interrupted .x1 with .x2 without replaying .x1 (%s)', async (kind) => {
    const directory = scratchDirectory();
    const candidate = await createPassingTailPilot(directory);
    const jobs = buildCacheJobs();
    const origin = jobs.find((job) => job.series === 'ttl' && job.phase === 'warm').group_id;
    const x1 = `${origin}.x1`;
    const originalWarm = jobs.find((job) => job.group_id === origin && job.phase === 'warm');
    const originalProbe = jobs.find((job) => job.group_id === origin && job.phase === 'probe');
    const x1Warm = { ...originalWarm, cell_id: `${x1}.warm`, group_id: x1, origin_group_id: origin, canonical: false, group_generation: 1, prefix_seed: 7_777 };
    const x1Probe = { ...originalProbe, cell_id: `${x1}.probe`, group_id: x1, origin_group_id: origin, canonical: false, group_generation: 1, prefix_seed: 7_777 };
    const journal = createJournal(join(directory, JOURNALS.cache));
    journal.append(cacheAdmission(candidate));
    for (const job of jobs.filter((item) => item.group_id !== origin)) journal.append(validCacheResult(job));
    journal.append({ event: 'interrupted_group', cell_id: originalProbe.cell_id, group_id: origin, origin_group_id: origin, reason: 'original_interrupted', at: FIXED_NOW });
    journal.append({
      event: 'group_started', group_id: x1, ...cacheGroupIdentity(x1), origin_group_id: origin,
      replacement_of: origin, group_generation: 1, canonical: false, prefix_seed: 7_777,
      warm_cell_id: x1Warm.cell_id, probe_cell_id: x1Probe.cell_id, delay_ms: x1Warm.delay_ms, at: FIXED_NOW,
    });
    journal.append(validCacheResult(x1Warm, { ok: kind !== 'failed_warm', status: kind === 'failed_warm' ? 500 : 200, seed: 7_777 }));

    const resumeNow = kind === 'expired_probe' ? FIXED_NOW + x1Probe.delay_ms + GAP_GRACE_MS + 1 : FIXED_NOW;
    const journalPath = join(directory, JOURNALS.cache);
    const initialBytes = readFileSync(journalPath);
    const forbiddenFetch = vi.fn(async () => { throw new Error('replacement ran without its explicit flag'); });
    let noFlagError = null;
    let noFlagOutcome = null;
    try { noFlagOutcome = await runStage(directory, 'cache', forbiddenFetch, { startNow: resumeNow }); } catch (error) { noFlagError = error; }
    expect.soft(noFlagError?.message?.includes('--replace-interrupted-groups') ?? false,
      `without flag outcome=${noFlagOutcome?.stopped ?? 'none'}`).toBe(true);
    expect(forbiddenFetch).not.toHaveBeenCalled();
    // Restore the isolated pre-resume fixture so the flagged run sees the same physical history, not history created by the rejected attempt.
    writeFileSync(journalPath, initialBytes);
    const replacementFetch = successfulCacheFetch();
    const outcome = await runStage(directory, 'cache', replacementFetch, { replaceInterruptedGroups: true, startNow: resumeNow });
    const rows = readRows(directory, 'cache');
    const x2Rows = rows.filter((row) => row.group_id === `${origin}.x2`);
    const x2Warm = x2Rows.find((row) => row.event === 'result' && row.phase === 'warm');
    expect.soft(outcome.stopped).toBeNull();
    expect(replacementFetch).toHaveBeenCalledTimes(2);
    expect(x2Rows.filter((row) => row.event === 'result')).toHaveLength(2);
    expect(x2Warm).toMatchObject({ canonical: false, group_generation: 2, replacement_of: x1, origin_group_id: origin });
    expect(x2Warm.prefix_seed).not.toBe(7_777);
    expect(rows.filter((row) => row.event === 'result' && row.group_id === x1)).toHaveLength(1);
    expect(rows.some((row) => row.event === 'attempt_started' && row.group_id === x1)).toBe(false);
  }, 180_000);

  // * B3: an open canonical attempt closes as unknown interrupted group history and is rejected rather than repeated without explicit replacement.
  it('closes an open cache attempt as interrupted plus interrupted_group and rejects replay without replacement', async () => {
    const directory = scratchDirectory();
    const candidate = await createPassingTailPilot(directory);
    const job = buildCacheJobs().find((item) => item.series === 'ttl' && item.phase === 'warm');
    const journal = createJournal(join(directory, JOURNALS.cache));
    journal.append(cacheAdmission(candidate));
    journal.append({
      event: 'group_started', group_id: job.group_id, group_nonce: job.group_nonce, group_salt: job.group_salt,
      origin_group_id: job.group_id, replacement_of: null, group_generation: 0, canonical: true,
      warm_cell_id: job.cell_id, probe_cell_id: job.probe_cell_id, delay_ms: job.delay_ms,
      prefix_seed: job.prefix_seed, at: FIXED_NOW,
    });
    journal.append({
      event: 'attempt_started', attempt_id: `${job.cell_id}.attempt.1`, cell_id: job.cell_id,
      group_id: job.group_id, origin_group_id: job.group_id, group_nonce: job.group_nonce,
      planning_hold_usd: 0.01, at: FIXED_NOW,
    });
    const fetchImpl = successfulCacheFetch();
    await expect(runStage(directory, 'cache', fetchImpl)).rejects.toThrow('--replace-interrupted-groups');
    const rows = readRows(directory, 'cache');
    expect(rows.filter((row) => row.event === 'interrupted' && row.cell_id === job.cell_id)).toHaveLength(1);
    expect(rows.filter((row) => row.event === 'interrupted_group' && row.group_id === job.group_id)).toHaveLength(1);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(existsSync(join(directory, `${JOURNALS.cache}.lock`))).toBe(false);
  });

  // * Defect: active replacement resume must restore its journaled seed and fail closed on altered group identity, not silently mint another generation.
  it('resumes an active .x1 with the same seed and rejects nonce/salt mismatch', async () => {
    const directory = scratchDirectory();
    const candidate = await createPassingTailPilot(directory);
    const jobs = buildCacheJobs();
    const origin = jobs.find((job) => job.series === 'ttl' && job.phase === 'warm').group_id;
    const x1 = `${origin}.x1`;
    const warm = jobs.find((job) => job.group_id === origin && job.phase === 'warm');
    const probe = jobs.find((job) => job.group_id === origin && job.phase === 'probe');
    const x1Warm = { ...warm, cell_id: `${x1}.warm`, group_id: x1, origin_group_id: origin, canonical: false, group_generation: 1, prefix_seed: 7_777 };
    const x1Probe = { ...probe, cell_id: `${x1}.probe`, group_id: x1, origin_group_id: origin, canonical: false, group_generation: 1, prefix_seed: 7_777 };
    const journal = createJournal(join(directory, JOURNALS.cache));
    journal.append(cacheAdmission(candidate));
    for (const job of jobs.filter((item) => item.group_id !== origin)) journal.append(validCacheResult(job));
    journal.append({ event: 'interrupted_group', cell_id: probe.cell_id, group_id: origin, origin_group_id: origin, reason: 'original_interrupted', at: FIXED_NOW });
    const start = {
      event: 'group_started', group_id: x1, ...cacheGroupIdentity(x1), origin_group_id: origin,
      replacement_of: origin, group_generation: 1, canonical: false, prefix_seed: 7_777,
      warm_cell_id: x1Warm.cell_id, probe_cell_id: x1Probe.cell_id, delay_ms: x1Warm.delay_ms, at: FIXED_NOW,
    };
    journal.append(start);
    journal.append(validCacheResult(x1Warm, { seed: 7_777 }));
    const fetchImpl = successfulCacheFetch();
    await runStage(directory, 'cache', fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const probeRow = readRows(directory, 'cache').find((row) => row.event === 'result' && row.cell_id === x1Probe.cell_id);
    expect(probeRow).toMatchObject({ prefix_seed: 7_777, canonical: false, group_generation: 1 });
    expect(readRows(directory, 'cache').some((row) => row.group_id === `${origin}.x2`)).toBe(false);

    const mismatchDirectory = scratchDirectory();
    await createPassingTailPilot(mismatchDirectory);
    const mismatchJournal = createJournal(join(mismatchDirectory, JOURNALS.cache));
    mismatchJournal.append(cacheAdmission(tailPilotCandidate(mismatchDirectory)));
    for (const job of jobs.filter((item) => item.group_id !== origin)) mismatchJournal.append(validCacheResult(job));
    mismatchJournal.append({ event: 'interrupted_group', cell_id: probe.cell_id, group_id: origin, origin_group_id: origin, reason: 'original_interrupted', at: FIXED_NOW });
    mismatchJournal.append({ ...start, group_nonce: '0'.repeat(32) });
    mismatchJournal.append(validCacheResult(x1Warm, { seed: 7_777 }));
    const mismatchFetch = vi.fn(async () => { throw new Error('identity mismatch reached fetch'); });
    await expect(runStage(mismatchDirectory, 'cache', mismatchFetch)).rejects.toThrow('group identity mismatch');
    expect(mismatchFetch).not.toHaveBeenCalled();
  }, 180_000);
});

describe('V5-W3-Tail runner security, retry, lock, and budget probes', () => {
  // * F-AUD-5: provider identifiers and a nonstandard explicit apiKey must be scrubbed before any raw-w3-tail bytes are persisted.
  it.each(['http_403', 'thrown_error'])('F-AUD-5 scrubs synthetic account IDs and explicit apiKey from tail-pilot %s diagnostics', async (kind) => {
    const directory = scratchDirectory();
    const apiKey = 'nonstandard-tail-apiKey-987654321';
    const values = [
      'gaSynthetic123', 'orgSynthetic456', 'organizationSynthetic789', 'customerSynthetic012', 'billingSynthetic345',
      'acct_Abcd1234', 'usr_Efgh5678', 'cust_Ijkl9012', 'org_Mnop3456', apiKey,
    ];
    const message = [
      `google_account_id=${values[0]}`, `org_id=${values[1]}`, `organization_id=${values[2]}`,
      `customer_id=${values[3]}`, `billing_id=${values[4]}`, ...values.slice(5, 9), `credential=${apiKey}`,
    ].join('; ');
    const fetchImpl = vi.fn(async () => {
      if (kind === 'thrown_error') throw new Error(`synthetic transport failure: ${message}`);
      return jsonResponse({ error: { code: 403, message } }, 403);
    });
    const outcome = await runStage(directory, 'tail-cache-pilot', fetchImpl, { apiKey });
    const path = join(directory, JOURNALS['tail-cache-pilot']);
    const raw = readFileSync(path, 'utf8');
    expect(outcome.stopped).not.toBeNull();
    expect.soft(values.filter((value) => raw.includes(value))).toEqual([]);
    expect(scanTextForPii(raw, { source: 'synthetic-tail-pilot-security' }).clean).toBe(true);
    expect(existsSync(`${path}.lock`)).toBe(false);
  });

  // * X1: a live pilot writer excludes both a second writer and cache admission, with no second provider call and no stranded lock.
  it('rejects concurrent tail-pilot/cache writers while the first fetch is active and cleans locks on success', async () => {
    const directory = scratchDirectory();
    let entered;
    let release;
    const firstEntered = new Promise((resolve) => { entered = resolve; });
    const success = successfulCacheFetch();
    const firstFetch = vi.fn(async (...args) => {
      if (firstFetch.mock.calls.length === 1) {
        entered();
        await new Promise((resolve) => { release = resolve; });
      }
      return success(...args);
    });
    const first = runStage(directory, 'tail-cache-pilot', firstFetch);
    await firstEntered;
    const secondFetch = vi.fn(async () => { throw new Error('concurrent fetch is forbidden'); });
    await expect(runStage(directory, 'tail-cache-pilot', secondFetch)).rejects.toThrow('Writer lock exists');
    await expect(runStage(directory, 'cache', secondFetch)).rejects.toThrow('is locked');
    expect(secondFetch).not.toHaveBeenCalled();
    release();
    await first;
    expect(existsSync(join(directory, `${JOURNALS['tail-cache-pilot']}.lock`))).toBe(false);
    expect(existsSync(join(directory, `${JOURNALS.cache}.lock`))).toBe(false);
  });

  // * X2: every current-day W1/W2/W3/Tail/batch journal participates in the real runner soft stop; discarded and prior-day rows do not.
  it('enforces the distributed same-day $40 budget before tail-pilot fetch and ignores discarded/yesterday spend', async () => {
    const directory = scratchDirectory();
    const names = ['raw-w1-a.jsonl', 'raw-w2-a.jsonl', 'raw-w3-a.jsonl', 'raw-w3-tail-other.jsonl', 'raw-batch-probe.jsonl'];
    const amounts = [10, 10, 10, 9, 0.99];
    for (const [index, name] of names.entries()) {
      createJournal(join(directory, name)).append({ event: 'result', cell_id: `spend-${index}`, at: FIXED_NOW, estimated_usd: amounts[index] });
    }
    const fetchImpl = vi.fn(async () => { throw new Error('soft-stop spend reached fetch'); });
    await expect(runStage(directory, 'tail-cache-pilot', fetchImpl)).rejects.toThrow('daily_soft_stop_reached');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(budgetJournalPaths(directory)).toHaveLength(5);

    const allowed = scratchDirectory();
    createJournal(join(allowed, 'raw-w1-a.discarded-429.jsonl')).append({ event: 'result', cell_id: 'discarded', at: FIXED_NOW, estimated_usd: 50 });
    createJournal(join(allowed, 'raw-w3-yesterday.jsonl')).append({ event: 'result', cell_id: 'yesterday', at: FIXED_NOW - 86_400_000, estimated_usd: 40 });
    const validFetch = successfulCacheFetch();
    const outcome = await runStage(allowed, 'tail-cache-pilot', validFetch);
    expect(outcome.stopped).toBeNull();
    expect(validFetch).toHaveBeenCalledTimes(3);
  });

  // * Probe: retry TTL anchoring belongs to the successful POST, not the first 502 attempt.
  // Keep fake Date last in this file: client-v5 intentionally owns process-wide pacing stamps.
  it('anchors the pilot probe to the successful retry POST exactly 30 seconds after the 502', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date', 'performance'] });
    vi.setSystemTime(FIXED_NOW);
    const directory = scratchDirectory();
    let entered;
    const firstEntered = new Promise((resolve) => { entered = resolve; });
    const fetchImpl = vi.fn(async (_url, init) => {
      if (fetchImpl.mock.calls.length === 1) {
        entered();
        return jsonResponse({ error: { code: 502, message: 'synthetic retry' } }, 502);
      }
      const body = JSON.parse(init.body);
      const text = body.contents.at(-1).parts.at(-1).text;
      return jsonResponse(directPayload('', { cached: text.startsWith('Как называется') ? 16_384 : 0 }));
    });
    const pending = runLive({
      stage: 'tail-cache-pilot', directory, envPath: syntheticEnv(directory), fetchImpl,
      clock: () => Date.now(), sleep: async (ms) => { await vi.advanceTimersByTimeAsync(ms); },
    });
    await firstEntered;
    await vi.advanceTimersByTimeAsync(30_000);
    const outcome = await pending;
    const rows = readRows(directory, 'tail-cache-pilot');
    const warm = rows.find((row) => row.event === 'result' && row.cell_id?.endsWith('.warm'));
    const probe = rows.find((row) => row.event === 'result' && row.cell_id?.endsWith('.probe'));
    expect(outcome.stopped).toBeNull();
    expect(warm).toMatchObject({ attempts: 2, retry_history: [502] });
    expect(warm.successful_request_started_at - warm.first_request_started_at).toBe(30_000);
    expect(probe.successful_request_started_at - warm.successful_request_started_at).toBe(probe.planned_gap_ms);
    expect(tailPilotCandidate(directory).gate.pair.actual_gap_ms).toBe(probe.planned_gap_ms);
  });
});
