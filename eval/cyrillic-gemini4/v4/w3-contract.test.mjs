import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { runW3 } from './w3-runner.mjs';

const NEON = 'google/gemini-4-neon';
const HYDROGEN = 'google/gemini-4-hydrogen';
const STUDIO = 'google-ai-studio';
const PROVIDER = 'Google AI Studio';
const UNIT = 1_000_000_000;
const DEFAULT_10K = { max_tokens: 10_000, service_tier: 'default', plugins: [],
  provider: { only: [STUDIO], allow_fallbacks: false } };
const OPTICS_EVIDENCE = 'c153a7fa21fcf10a777d27e2993b1b996f23b1499d7fed059db0d94c127d58f5';

function newLedger() {
  const directory = mkdtempSync(join(tmpdir(), 'pxpipe-w3-contract-'));
  onTestFinished(() => {
    for (const file of readdirSync(directory)) unlinkSync(join(directory, file));
    rmdirSync(directory);
  });
  return directory;
}

// * Catalog fields and tariffs follow the captured endpoints described in W2_METHODS.md and w2-contract.test.mjs.
function approvedCatalog(model) {
  const prompt = model === NEON ? '0.000003' : '0.0000015';
  const completion = model === NEON ? '0.000015' : '0.0000075';
  const cacheRead = model === NEON ? '0.00000015' : '0.000000075';
  return { data: { id: model, endpoints: [{ tag: STUDIO, provider_name: PROVIDER, model_id: model,
    service_tier: null, status: 0, supported_parameters: ['reasoning', 'max_tokens'], pricing: {
      prompt, completion, image: prompt, audio: prompt, internal_reasoning: completion, input_cache_read: cacheRead,
      input_cache_write: '0.0000000833333333333333', input_audio_cache: cacheRead, web_search: '0.014', discount: 0,
    } }] } };
}

function bill(model, input, output, cached) {
  const multiplier = model === NEON ? 2 : 1;
  return multiplier * (1_500 * (input - cached) + 75 * cached + 7_500 * output) / UNIT;
}

function completion(body, {
  content = '{"code":"0000"}', input = 240, output = 12, cached = 0, cost, provider = PROVIDER,
  tier = 'default', finish = 'stop', reasoning = 0, images,
} = {}) {
  const amount = cost === undefined ? bill(body.model, input, output, cached ?? 0) : cost;
  return Response.json({
    id: 'gen-1796500000-FAKE123', model: body.model, provider, ...(tier === null ? {} : { service_tier: tier }),
    choices: [{ finish_reason: finish, message: { role: 'assistant', content } }],
    usage: {
      prompt_tokens: input, completion_tokens: output, ...(amount === null ? {} : { cost: amount }),
      prompt_tokens_details: { ...(cached === null ? {} : { cached_tokens: cached }), cache_write_tokens: 0,
        ...(images === undefined ? {} : { image_tokens: images }) },
      completion_tokens_details: { reasoning_tokens: reasoning },
    },
  });
}

function journal(directory, wave) {
  return join(directory, `raw-${wave.replaceAll('.', '-')}.jsonl`);
}

function events(path) {
  return readFileSync(path, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
}

function live(directory, wave, group, send, external = {}) {
  return runW3({ directory, wave, group, mode: 'live', catalog: approvedCatalog, send,
    now: () => 1_796_500_000_000, ...external });
}

it('rejects nonzero request fees before reserving or calling Studio', async () => {
  const directory = newLedger();
  const send = vi.fn();
  const result = await live(directory, 'w3.2', 'effort-none', send, {
    catalog(model) {
      const catalog = approvedCatalog(model);
      catalog.data.endpoints[0].pricing.request = '0.01';
      return catalog;
    },
  });

  expect(result).toMatchObject({ stop: 'unverified_catalog_or_price', attempts: 0, budget: { accounted_usd: 0 } });
  expect(send).not.toHaveBeenCalled();
  expect(existsSync(journal(directory, 'w3.2'))).toBe(false);
});

it('reserves all 12 stampede POSTs before dispatch and charges a single-flight request once', async () => {
  const directory = newLedger();
  const wave = 'w3.2';
  const path = journal(directory, wave);
  const group = 'stampede,singleflight,partial-70900';
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const sent = new Map();
  const send = vi.fn(async (wire, id) => {
    sent.set(id, wire);
    if (send.mock.calls.length === 1) started.resolve(events(path));
    await finish.promise;
    return completion(JSON.parse(wire), { input: 4600, tier: null });
  });
  const running = live(directory, wave, group, send);
  let result;
  try {
    const visible = await Promise.race([started.promise, running.then(() => {
      throw new Error('Expected the stampede to send a request');
    })]);
    const reserves = visible.filter(({ event }) => event === 'reserve');
    expect(reserves).toHaveLength(12);
    expect(visible.some(({ event }) => event === 'result')).toBe(false);
    expect(new Set(reserves.map(({ id }) => id)).size).toBe(12);

    const blockedWriter = vi.fn();
    await expect(live(directory, 'w3.1', 'chat0', blockedWriter)).rejects.toThrow(/\bEADDRINUSE\b/);
    expect(blockedWriter).not.toHaveBeenCalled();
  } finally {
    finish.resolve();
    result = await running;
  }

  const reserves = events(path).filter(({ event }) => event === 'reserve');
  expect(reserves).toHaveLength(13);
  expect(send).toHaveBeenCalledTimes(13);
  expect(sent.size).toBe(13);
  const sessions = new Set();
  for (const reserve of reserves) {
    const wire = sent.get(reserve.id);
    const body = JSON.parse(wire);
    expect(body).toMatchObject({ service_tier: 'default', plugins: [], provider: { only: [STUDIO],
      allow_fallbacks: false, require_parameters: true, max_price: { prompt: 1.5, completion: 7.5, request: 0 } } });
    expect(reserve.wire_sha256).toBe(createHash('sha256').update(wire).digest('hex'));
    expect(reserve.wire_bytes).toBe(Buffer.byteLength(wire));
    expect(reserve.completion_bound).toBe(body.max_tokens);
    const textBytes = body.messages.reduce((sum, { content }) => sum + Buffer.byteLength(content), 0);
    expect(reserve.prompt_bound).toBeGreaterThanOrEqual(textBytes);
    expect(reserve.reserve_nusd / UNIT).toBeGreaterThanOrEqual(bill(body.model, textBytes, body.max_tokens, 0));
    sessions.add(body.session_id);
  }
  expect(sessions.size).toBe(13);
  expect(result.groups.stampede).toMatchObject({ attempts: 12, completed_verified: 12, logical_chats: 12 });
  expect(result.groups.singleflight).toMatchObject({ attempts: 1, completed_verified: 1, logical_chats: 12 });
  expect(result.budget.accounted_usd).toBeCloseTo(13 * 0.00699, 9);
  expect(result.blocked_budget).toEqual([expect.objectContaining({ reason: 'insufficient_unreserved_budget' })]);
  expect(result.blocked_budget[0].required_nusd).toBeGreaterThan(result.blocked_budget[0].available_nusd);

  const settledBytes = readFileSync(path);
  const resend = vi.fn();
  await live(directory, wave, group, resend);
  expect(resend).not.toHaveBeenCalled();
  expect(readFileSync(path)).toEqual(settledBytes);
});

it.each(['reservation_bound_exceeded', 'route_mismatch'])(
  'persists %s and stops later POSTs across the phase', async (reason) => {
    const directory = newLedger();
    const wave = 'w3.2';
    const send = vi.fn((wire) => {
      const body = JSON.parse(wire);
      return completion(body, reason === 'route_mismatch' ? { provider: 'Google' } : { output: body.max_tokens + 1 });
    });

    const result = await live(directory, wave, 'effort-none', send);
    expect(send).toHaveBeenCalledTimes(1);
    const [reserve, row] = events(journal(directory, wave)).slice(-2);
    expect(row).toMatchObject({ status: 'policy_stop', id: reserve.id, reason, score: null });
    expect(result.budget.accounted_usd).toBeGreaterThanOrEqual(reserve.reserve_nusd / UNIT);
    const followingWave = await live(directory, 'w3.1', 'chat0', send);
    expect(followingWave).toMatchObject({ stop: 'prior_billing_or_route_stop', attempts: 0,
      budget: { prior_policy_stop: true, phase_accounted_usd: result.budget.accounted_usd } });
    expect(send).toHaveBeenCalledTimes(1);
  },
);

it('retains the full reservation for a response without a bill and preserves the unknown after replay', async () => {
  const directory = newLedger();
  const wave = 'w3.2';
  const send = vi.fn((wire) => completion(JSON.parse(wire), { input: 4600, cost: null }));
  await live(directory, wave, 'effort-none', send);
  const path = journal(directory, wave);
  const [, reserve, result] = events(path);
  expect(result).toMatchObject({ event: 'result', id: reserve.id, status: 'ambiguous', reason: 'missing_price',
    observed_usd: null, score: null });
  const beforeReplay = readFileSync(path, 'utf8');
  expect(beforeReplay).not.toContain('gen-1796500000-FAKE123');

  const replay = await runW3({ wave, directory, mode: 'report' });
  const summary = replay.groups['effort-none'];
  expect(summary).toMatchObject({ attempts: 1, completed_verified: 0, exact_itt: 0, observed_usd: null, cacheEligible: false });
  expect(summary.data[0]).toMatchObject({ cache: 'unknown', uncached_tail: null });
  expect(replay.budget.accounted_usd).toBe(reserve.reserve_nusd / UNIT);
  await live(directory, wave, 'effort-none', send);
  expect(send).toHaveBeenCalledTimes(1);
  expect(readFileSync(path, 'utf8')).toBe(beforeReplay);
});

it('uses a separate negative-control ping and leaves savings unknown when the control has no cache meter', async () => {
  const directory = newLedger();
  const wave = 'w3.2';
  const sent = new Map();
  let ms = 1_796_500_000_000;
  await live(directory, wave, 'keep-untouched,keep-cross-chat', (wire, id) => {
    const body = JSON.parse(wire);
    sent.set(id, body);
    if (id.includes('.ping')) return completion(body, { input: 4700, output: 1, finish: 'length', content: '{' });
    const cached = id.startsWith('keep-untouched.probe') ? null : id.startsWith('keep-cross-chat.probe') ? 4096 : 0;
    return completion(body, { input: 4700, cached });
  }, { now: () => ms, sleep: async (delay) => { ms += delay; } });

  const report = await runW3({ wave, directory, mode: 'report' });
  for (const name of ['keep-untouched', 'keep-cross-chat']) {
    const [warm, ping, probe] = ['warm', 'ping', 'probe'].map((arm) => sent.get(`${name}.${arm}@1`));
    expect(probe.session_id).toBe(warm.session_id);
    expect(ping.session_id).not.toBe(warm.session_id);
    expect(ping).toMatchObject({ max_tokens: 1, reasoning: { effort: 'none' } });
    expect(report.groups[name].keep).toMatchObject({ first_gap_s: 300, last_gap_s: 300, break_even_probes: null,
      saving_vs_control_probe_usd: null, ping_has_warm_prefix: name === 'keep-cross-chat' });
    expect(probe.messages).toEqual(warm.messages);
    if (name === 'keep-cross-chat') expect(ping.messages).toEqual(warm.messages);
    else expect(ping.messages).not.toEqual(warm.messages);
  }
  expect(report.groups['keep-untouched'].data.at(-1)).toMatchObject({ cached: null, uncached_tail: null });
  expect(report.groups['keep-cross-chat'].data.at(-1)).toMatchObject({ cached: 4096, uncached_tail: 604 });
});

function withoutImageDetails(body) {
  const clone = structuredClone(body);
  for (const message of clone.messages) {
    if (Array.isArray(message.content)) {
      for (const part of message.content) if (part.type === 'image_url') delete part.image_url.detail;
    }
  }
  return clone;
}

function imageDetails(body) {
  return body.messages.flatMap(({ content }) => Array.isArray(content)
    ? content.filter((part) => part.type === 'image_url').map((part) => part.image_url.detail) : []);
}

it('isolates the age mutation, reloads on uncertainty, and sends the real caption only to recall', async () => {
  const directory = newLedger();
  const wave = 'w3.1';
  const captions = ['Перевод сорок восемь', 'Вторая квитанция'];
  const posts = new Map();
  await live(directory, wave, 'chat0,chat1', (wire, id) => {
    const body = JSON.parse(wire);
    posts.set(id, body);
    const [chat, arm] = id.split('@')[0].split('.');
    const first = chat === 'chat0';
    let answer = first ? ['4816'] : ['9999', '9999'];
    if (first && arm === 'caption') answer = captions;
    if (first && arm === 'low') answer = ['?'];
    return completion(body, { content: JSON.stringify(answer), input: first ? 4700 : 240,
      cached: first && arm === 'high-repeat' ? 4096 : 0 });
  });

  const get = (arm) => posts.get(`chat0.${arm}@1`);
  expect(get('high-repeat')).toEqual(get('high'));
  expect(withoutImageDetails(get('age'))).toEqual(withoutImageDetails(get('high')));
  expect(imageDetails(get('age'))).toEqual(['low', 'high']);
  expect(withoutImageDetails(get('reload'))).toEqual(withoutImageDetails(get('low')));
  expect(imageDetails(get('low'))).toEqual(['low', 'low']);
  expect(imageDetails(get('reload'))).toEqual(['high', 'high']);
  expect(posts.has('chat1.reload@1')).toBe(false);
  expect(imageDetails(get('recall'))).toEqual([]);
  const captionRequests = [...posts].filter(([, { messages }]) => messages.some(({ content }) =>
    typeof content === 'string' && content.includes(captions[0])));
  expect(captionRequests.map(([id]) => id)).toEqual(['chat0.recall@1']);
  expect(readFileSync(journal(directory, wave), 'utf8')).not.toContain(captions[0]);

  const report = await runW3({ wave, directory, mode: 'report' });
  expect(report.age_controls.find(({ name }) => name === 'chat0')).toMatchObject({ positive_repeat: true,
    same_except_detail: true, cacheEligible: true, lost_hit_after_mutation: true });
  expect(report.policies.low.sessions.find(({ name }) => name === 'chat0')).toMatchObject({
    solved: true, trigger: true, reload: true, same_except_detail: true });
  expect(report.policies.recall.sessions.find(({ name }) => name === 'chat0')).toMatchObject({ solved: true,
    stages: [{ id: 'chat0.caption@1' }, { id: 'chat0.recall@1' }] });
});

it('carries the model history through independent pairs and reports a crossing only for an intact trajectory', async () => {
  const directory = newLedger();
  const wave = 'w3.3';
  const posts = new Map();
  const result = await live(directory, wave, undefined, (wire, id) => {
    const body = JSON.parse(wire);
    posts.set(id, body);
    const [name, arm, index] = id.split('@')[0].split('.');
    const turn = Number(index);
    const failed = name === 'hydrogen1' && arm === 'text-c2' && turn === 2;
    const text = arm === 'text-c2' || arm === 'delta-fresh';
    const input = arm === 'delta-fresh' && turn > 1 ? 125 : text ? 4800 : 4500;
    return completion(body, { input, cached: arm === 'text-c2' && turn > 1 ? 4096 : 0,
      content: failed ? '8146' : text ? '9257' : '9368', finish: failed ? 'length' : 'stop' });
  });

  expect(result.attempts).toBe(120);
  expect(result.stop).toBeNull();
  const body = (name, arm, turn) => posts.get(`${name}.${arm}.${turn}@1`);
  const assistants = ({ messages }) => messages.filter(({ role }) => role === 'assistant').map(({ content }) => content);
  const uniqueSessions = new Set();
  for (const name of ['neon1', 'neon2', 'hydrogen1', 'hydrogen2']) {
    const starts = ['text-c2', 'g3t-hollow0'].map((arm) => body(name, arm, 1));
    expect(starts.map((request) => request.reasoning.effort)).toEqual(Array(2).fill(name.startsWith('neon') ? 'high' : 'low'));
    for (const request of starts) {
      expect(assistants(request)).toEqual([]);
      uniqueSessions.add(request.session_id);
    }
    const series = [...posts.keys()].filter((id) => id.startsWith(`${name}.`));
    expect(series).toHaveLength(24);
    expect(series[0]).toBe(`${name}.${name.endsWith('1') ? 'text-c2' : 'g3t-hollow0'}.1@1`);
    expect(imageDetails(starts[0])).toEqual([]);
    expect(imageDetails(starts[1]).length).toBeGreaterThan(0);
  }
  expect(uniqueSessions.size).toBe(8);
  const text3 = body('hydrogen1', 'text-c2', 3);
  expect(assistants(text3)).toEqual(['9257']);
  expect(assistants(body('hydrogen1', 'g3t-hollow0', 3))).toEqual(['9368', '9368']);
  expect(text3.messages.filter(({ role }) => role === 'user')).toHaveLength(4);
  expect(text3.messages.at(-1).content).toMatch(/^-A0=6712\n\+A0=6718$/m);
  expect(body('hydrogen1', 'g3t-hollow0', 6).messages.at(-1).content).toMatch(/^-A0=6718\n\+A0=6712$/m);
  expect(body('fresh', 'delta-fresh', 3).messages.filter(({ role }) => role === 'user')).toHaveLength(1);
  expect(body('fresh', 'delta-fresh', 3).messages.at(-1).content).toMatch(/^-A0=6712\n\+A0=6718$/m);
  expect(assistants(body('fresh', 'continuation', 4))).toEqual(['9368', '9368']);

  const report = await runW3({ wave, directory, mode: 'report' });
  expect(report.status).toBe('INCONCLUSIVE');
  const failed = report.sessions.find(({ name }) => name === 'hydrogen1@1');
  const full = report.sessions.find(({ name }) => name === 'hydrogen2@1');
  expect(failed).toMatchObject({ all_slots_settled: true, full_trajectory: false, itt_cost_crossing: 2, k_star_observed: null });
  expect(failed.arms['text-c2']).toMatchObject({ first: { attempts: 1 }, subsequent: { attempts: 11, completed_verified: 10 },
    t3: { prior_assistants: 1, comparable_prefix: false } });
  expect(full).toMatchObject({ all_slots_settled: true, full_trajectory: true, k_star_observed: 2 });
  expect(report.delta_reference).toMatchObject({ comparison: 'observational_independent_sessions', matched_archive_and_tasks: true,
    delta: { attempts: 12 }, text: { attempts: 12 }, point_thresholds_met: null });
});

it('reconciles the exact policy stop without releasing its reserve or sending it again', async () => {
  const directory = newLedger();
  const wave = 'w3.2';
  const group = 'effort-none,singleflight';
  const path = journal(directory, wave);
  const completedId = 'effort-none.warm@1';
  const stoppedId = 'effort-none.probe@1';
  const sent = [];
  const send = (wire, id) => {
    sent.push(id);
    return completion(JSON.parse(wire), { input: 4600, provider: id === stoppedId ? 'Google' : PROVIDER });
  };
  await live(directory, wave, group, send);
  const settledRows = events(path);
  const [reserve, settlement] = settledRows.slice(-2);
  expect(settlement).toMatchObject({ id: stoppedId, event: 'result', status: 'policy_stop', reason: 'route_mismatch' });

  const before = readFileSync(path, 'utf8');
  const sha256 = (value) => createHash('sha256').update(value).digest('hex');
  const evidence = sha256('Independent synthetic billing and route review');
  const reconcile = (proof, id = stoppedId) => runW3({ directory, wave, mode: 'reconcile', reconcile: id,
    evidence: proof, now: () => settlement.at + 1 });
  await expect(reconcile('invalid-sha256')).rejects.toThrow();
  await expect(reconcile(evidence, completedId)).rejects.toThrow();
  const blocked = await live(directory, wave, group, send);
  expect(blocked).toMatchObject({ stop: 'prior_billing_or_route_stop', budget: { prior_policy_stop: true } });
  expect(sent).toEqual([completedId, stoppedId]);
  expect(readFileSync(path, 'utf8')).toBe(before);

  const accounted = (reserve.reserve_nusd + 6_990_000) / UNIT;
  const recovered = await reconcile(evidence);
  const appended = readFileSync(path, 'utf8');
  expect(appended.startsWith(before)).toBe(true);
  expect(events(path).slice(settledRows.length)).toEqual([expect.objectContaining({ event: 'policy_reconciled',
    wave, id: stoppedId, evidence_sha256: evidence, result_sha256: sha256(before.trimEnd().split('\n').at(-1)) })]);
  expect(recovered).toMatchObject({ reconciliation: { id: stoppedId, appended: true },
    known_usd: 0.00699, held_above_known_usd: reserve.reserve_nusd / UNIT,
    budget: { prior_policy_stop: false, accounted_usd: accounted, phase_accounted_usd: accounted } });

  await expect(reconcile(evidence)).resolves.toMatchObject({ reconciliation: { id: stoppedId, appended: false } });
  await expect(reconcile(sha256('Different synthetic billing and route review'))).rejects.toThrow();
  expect(readFileSync(path, 'utf8')).toBe(appended);

  const resumed = await live(directory, wave, group, send);
  expect(resumed).toMatchObject({ stop: null, budget: { accounted_usd: (reserve.reserve_nusd + 13_980_000) / UNIT } });
  expect(sent).toEqual([completedId, stoppedId, 'singleflight.shared@1']);
  expect(readFileSync(path, 'utf8').startsWith(appended)).toBe(true);
});

it('requires two verified low canary completions and resumes a settled warm leg without sending it again', async () => {
  const directory = newLedger();
  const wave = 'w3.2';
  const canary = 'segment-text1';
  const next = 'segment-text2';
  const low = { lowRecovery: true };
  const send = vi.fn((wire) => completion(JSON.parse(wire), { input: 4600 }));
  await expect(live(directory, wave, next, send, low)).resolves.toMatchObject({
    stop: 'verified_low_canary_required', attempts: 0,
  });
  expect(send).not.toHaveBeenCalled();

  const seed = vi.fn((wire, id) => completion(JSON.parse(wire), {
    input: 4600, ...(id.endsWith('.probe@1') ? { finish: 'length', content: '{' } : {}),
  }));
  const incomplete = await live(directory, wave, canary, seed, low);
  expect(incomplete).toMatchObject({ verified: 2, low_recovery: { verified_pair: false },
    groups: { [canary]: { attempts: 2, completed_verified: 1 } } });
  await expect(live(directory, wave, next, send, low)).resolves.toMatchObject({
    stop: 'verified_low_canary_required', attempts: 2,
  });
  expect(send).not.toHaveBeenCalled();

  const restarted = newLedger();
  const restartPath = journal(restarted, wave);
  const rows = readFileSync(journal(directory, wave), 'utf8').split('\n');
  const warmIndex = rows.findIndex((line) => line && JSON.parse(line).event === 'result');
  const settledWarmPrefix = rows.slice(0, warmIndex + 1).join('\n') + '\n';
  writeFileSync(restartPath, settledWarmPrefix);
  const resumed = await live(restarted, wave, canary, send, low);
  expect(resumed).toMatchObject({ stop: null, attempts: 2, low_recovery: { verified_pair: true },
    groups: { [canary]: { protocol: 'low-recovery', pair_completed: true, same_session: true } } });
  expect(send.mock.calls.map(([, id]) => id)).toEqual(['segment-text1.probe@1']);
  const probe = JSON.parse(send.mock.calls[0][0]);
  expect(probe).toMatchObject({ reasoning: { effort: 'low' },
    session_id: JSON.parse(seed.mock.calls[0][0]).session_id });
  expect(readFileSync(restartPath, 'utf8').startsWith(settledWarmPrefix)).toBe(true);
  await expect(live(restarted, wave, 'keep-untouched', send, low)).rejects.toThrow();
  await expect(live(restarted, wave, next, send, low)).resolves.toMatchObject({
    stop: null, attempts: 4, keep_warm: 'not_measured',
    groups: { [next]: { protocol: 'low-recovery', pair_completed: true } },
  });
  expect(send.mock.calls.map(([, id]) => id)).toEqual([
    'segment-text1.probe@1', 'segment-text2.warm@1', 'segment-text2.probe@1',
  ]);
});

it('stops later cache POSTs on an HTTP 400 and carries both protocol holds through replay', async () => {
  const directory = newLedger();
  const wave = 'w3.2';
  const path = journal(directory, wave);
  const legacyId = 'segment-text0.warm@1';
  const rejectedLowId = 'segment-text2.warm@1';
  const send = vi.fn((wire, id) => [legacyId, rejectedLowId].includes(id)
    ? new Response(null, { status: 400 }) : completion(JSON.parse(wire), { input: 4600 }));

  const legacy = await live(directory, wave, 'segment-text0,segment-text1', send);
  expect(legacy).toMatchObject({ stop: legacyId + '/invalid_response', attempts: 1, known_usd: 0 });
  const [, legacyReserve] = events(path);
  const legacyBytes = readFileSync(path, 'utf8');
  await expect(live(directory, wave, 'segment-text0', send)).resolves.toMatchObject({ stop: 'legacy_route_paused' });
  expect(send.mock.calls.map(([, id]) => id)).toEqual([legacyId]);
  expect(readFileSync(path, 'utf8')).toBe(legacyBytes);

  const low = { lowRecovery: true };
  await live(directory, wave, 'segment-text1', send, low);
  const stopped = await live(directory, wave, 'segment-text2,segment-text3', send, low);
  expect(stopped).toMatchObject({ stop: rejectedLowId + '/invalid_response', attempts: 4 });
  expect(send.mock.calls.map(([, id]) => id)).toEqual([
    legacyId, 'segment-text1.warm@1', 'segment-text1.probe@1', rejectedLowId,
  ]);
  const [lowReserve] = events(path).slice(-2);
  const held = legacyReserve.reserve_nusd + lowReserve.reserve_nusd;
  const canaryCost = 13_980_000;
  const replay = await runW3({ directory, wave, mode: 'report' });
  expect(replay).toMatchObject({ attempts: 4, known_usd: canaryCost / UNIT, held_above_known_usd: held / UNIT,
    budget: { accounted_usd: (held + canaryCost) / UNIT, remaining_usd: (950_000_000 - held - canaryCost) / UNIT },
    protocols: [
      { protocol: 'legacy', attempts: 1, observed_usd: null, accounted_usd: legacyReserve.reserve_nusd / UNIT },
      { protocol: 'low-recovery', attempts: 3, observed_usd: null, accounted_usd: (lowReserve.reserve_nusd + canaryCost) / UNIT },
    ],
  });
  for (const [group, id] of [['segment-text0', legacyId], ['segment-text2', rejectedLowId]]) {
    expect(replay.groups[group].data).toMatchObject([{ id, status: 'ambiguous', http_status: 400, observed_usd: null }]);
  }
  expect(readFileSync(path, 'utf8').startsWith(legacyBytes)).toBe(true);
});

it('recovers a blocked low canary with one auditable receipt and verifies a fresh pair before continuing', async () => {
  const directory = newLedger();
  const wave = 'w3.2';
  const path = journal(directory, wave);
  const retired = 'segment-text1';
  const replacement = 'segment-text2';
  const next = 'segment-text3';
  const blockedId = retired + '.warm@1';
  const warmId = replacement + '.warm@1';
  const probeId = replacement + '.probe@1';
  let now = 1_796_500_000_000;
  const send = vi.fn((wire, id) => id === blockedId ? new Response(null, { status: 403 })
    : completion(JSON.parse(wire), { input: 4600, cached: id === probeId ? 4096 : 0 }));
  const dispatch = (group) => live(directory, wave, group, send, { lowRecovery: true, now: () => now });
  const sent = () => send.mock.calls.map(([, id]) => id);
  const sha256 = (value) => createHash('sha256').update(value).digest('hex');
  const review = (id, evidence) => runW3({ directory, wave, mode: 'reconcile', canaryRecovery: true,
    reconcile: id, evidence, now: () => now });

  const blocked = await dispatch(retired);
  expect(blocked).toMatchObject({ attempts: 1, known_usd: 0, low_recovery: { canary: retired, state: 'blocked',
    blocker: { id: blockedId, status: 'ambiguous', http_status: 403, replacement }, recovery_receipts: [] } });
  const original = readFileSync(path, 'utf8');
  const [, reserveLine, resultLine] = original.trimEnd().split('\n');
  const { reserve_nusd: reserved } = JSON.parse(reserveLine);
  expect(blocked.budget.accounted_usd).toBe(reserved / UNIT);
  await expect(dispatch(replacement)).resolves.toMatchObject({ stop: 'verified_low_canary_required' });

  now++;
  const evidence = sha256('Synthetic subsequent Hydrogen low default route attestation');
  await expect(review(warmId, evidence)).rejects.toThrow();
  await expect(review(blockedId, 'invalid-digest')).rejects.toThrow();
  expect(readFileSync(path, 'utf8')).toBe(original);
  const recovered = await review(blockedId, evidence);
  const receipt = { event: 'low_canary_recovered', wave, id: blockedId, at: now, next_group: replacement,
    reserve_sha256: sha256(reserveLine), result_sha256: sha256(resultLine), evidence_sha256: evidence };
  expect(recovered).toMatchObject({ attempts: 1, reconciliation: { id: blockedId, appended: true },
    low_recovery: { canary: replacement, state: 'ready', verified_pair: false, recovery_receipts: [receipt] } });
  expect(recovered.budget).toEqual(blocked.budget);
  const withReceipt = readFileSync(path, 'utf8');
  expect(withReceipt.startsWith(original)).toBe(true);
  expect(withReceipt.slice(original.length).trimEnd().split('\n').map((line) => JSON.parse(line))).toEqual([receipt]);
  await expect(review(blockedId, evidence)).resolves.toMatchObject({ reconciliation: { id: blockedId, appended: false } });
  await expect(review(blockedId, sha256('A different attestation'))).rejects.toThrow();
  await expect(dispatch(retired)).resolves.toMatchObject({ stop: 'retired_low_canary' });
  await expect(dispatch(next)).resolves.toMatchObject({ stop: 'verified_low_canary_required' });
  expect(sent()).toEqual([blockedId]);
  expect(readFileSync(path, 'utf8')).toBe(withReceipt);

  const verified = await dispatch(replacement);
  expect(verified).toMatchObject({ stop: null, attempts: 3, held_above_known_usd: reserved / UNIT,
    budget: { accounted_usd: (reserved + 8_143_200) / UNIT },
    low_recovery: { canary: replacement, state: 'verified', verified_pair: true },
    groups: { [retired]: { cacheEligible: false, observed_usd: null },
      [replacement]: { pair_completed: true, cacheEligible: true, same_session: true } } });
  expect(sent()).toEqual([blockedId, warmId, probeId]);
  const [failedBody, warm, probe] = send.mock.calls.map(([wire]) => JSON.parse(wire));
  expect(warm.session_id).not.toBe(failedBody.session_id);
  expect(probe.session_id).toBe(warm.session_id);
  for (const body of [warm, probe]) {
    expect(body).toMatchObject({ model: 'google/gemini-4-hydrogen', reasoning: { effort: 'low' },
      service_tier: 'default', provider: { only: [STUDIO], allow_fallbacks: false } });
  }

  await expect(dispatch(next)).resolves.toMatchObject({ stop: null, attempts: 5,
    groups: { [next]: { pair_completed: true } } });
  expect(sent()).toEqual([blockedId, warmId, probeId, next + '.warm@1', next + '.probe@1']);
  expect(readFileSync(path, 'utf8').startsWith(withReceipt)).toBe(true);
});

function observedRoute({ max_tokens, service_tier, plugins, provider }) {
  return { max_tokens, service_tier, plugins, provider: { only: provider.only, allow_fallbacks: provider.allow_fallbacks } };
}

it('completes the payable 10k photo matrix and compares a capped historical miss without charging it again', async () => {
  const directory = newLedger();
  const wave = 'w3.1';
  const path = journal(directory, 'w3.1-10k');
  const legacyPath = journal(directory, wave);
  let legacyHighSession;
  const legacy = await live(directory, wave, 'chat0', (wire, id) => {
    const body = JSON.parse(wire);
    if (id === 'chat0.high@1') {
      legacyHighSession = body.session_id;
      return completion(body, { input: 4700, output: body.max_tokens, finish: 'length', content: '[' });
    }
    return completion(body, { input: 4700, content: '["4816"]' });
  });
  const legacyIds = new Set(events(legacyPath).filter(({ event }) => event === 'reserve').map(({ id }) => id));
  const legacyBytes = readFileSync(legacyPath);
  const posts = [];
  let expectedBill = 0;
  const result = await live(directory, wave, undefined, (wire, id) => {
    const body = JSON.parse(wire);
    const [name, arm] = id.split('@')[0].split('.');
    const details = imageDetails(body);
    const images = details.reduce((total, detail) => total + (detail === 'low' ? 266 : 1080), 0);
    const input = (name === 'chat0' ? 4700 : 240) + images;
    const recoveredHigh = name === 'chat0' && arm === 'high';
    const lengthStop = name === 'chat1' && arm === 'sheet';
    const output = lengthStop ? 10_000 : recoveredHigh ? 512 : 12;
    let content = '["4816"]';
    if (arm === 'low') content = name === 'chat1' ? '["3508","1824"]' : '["?"]';
    if (arm === 'caption') content = JSON.stringify(name === 'chat2' ? [] : details.map(() => 'Учебная подпись'));
    if (lengthStop) content = '[';
    posts.push({ id, route: observedRoute(body), model: body.model, effort: body.reasoning.effort,
      session: body.session_id, reserve: events(path).at(-1) });
    expectedBill += bill(body.model, input, output, 0);
    return completion(body, { input, content, images, output, reasoning: lengthStop ? 9300 : recoveredHigh ? 480 : 0,
      finish: lengthStop ? 'length' : 'stop' });
  }, { cap10k: true });

  expect(result).toMatchObject({ planned: 91, attempts: 89, distinct_slots: 89, stop: null, held_usd: 0,
    unsent_by_reason: { no_low_trigger: ['chat1.reload'], no_valid_caption: ['chat2.recall'] },
    length: 1, completion_tokens: { max: 10_000 }, reasoning_tokens: { max: 9300 } });
  expect(result.stage_b).toHaveLength(21);
  expect(new Set(posts.map(({ id }) => id)).size).toBe(89);
  for (const { id, route, model, effort, reserve } of posts) {
    expect(legacyIds.has(id)).toBe(false);
    expect(route).toEqual(DEFAULT_10K);
    expect([model, effort]).toEqual([HYDROGEN, 'low']);
    expect({ event: reserve.event, id: reserve.id }).toEqual({ event: 'reserve', id });
    expect(reserve.reserve_nusd / UNIT).toBeGreaterThanOrEqual(bill(HYDROGEN, reserve.prompt_bound, 10_000, 0));
  }
  expect(posts.find(({ id }) => id.startsWith('chat0.high@')).session).not.toBe(legacyHighSession);
  expect(result.budget.accounted_usd).toBeCloseTo(expectedBill, 6);
  expect(result.budget.phase_accounted_usd).toBeCloseTo(legacy.budget.accounted_usd + expectedBill, 6);
  expect(readFileSync(legacyPath).equals(legacyBytes)).toBe(true);

  const report = await runW3({ directory, wave, mode: 'report', cap10k: true });
  const high = report.cap_comparison.find(({ arm }) => arm === 'chat/high');
  expect(high).toMatchObject({ matched_tasks: 1, fixed_slots: ['chat0.high'], broken_slots: [],
    matched_legacy: { exact_itt: 0, accuracy_completed: null, length: 1 },
    matched_cap_10k: { exact_itt: 1, accuracy_completed: 1, length: 0,
      completion_tokens: { n: 1, max: 512, p95: 512 }, reasoning_tokens: { n: 1, max: 480, p95: 480 } } });
});

it('resumes independent 10k photo slots after a caption 403 and admits a separately selected caption', async () => {
  const directory = newLedger();
  const wave = 'w3.1';
  const path = journal(directory, 'w3.1-10k');
  const deniedId = 'chat0.caption@1-10k';
  const separateCaptionId = 'chat4.caption@1-10k';
  const send = vi.fn((wire, id) => {
    if (id === deniedId) return Response.json({ error: { code: 403, message: 'Synthetic denial' } }, { status: 403 });
    const body = JSON.parse(wire);
    const content = id === separateCaptionId ? JSON.stringify(imageDetails(body).map(() => 'Учебная подпись')) : '["?"]';
    return completion(body, { content });
  });
  const sentIds = () => send.mock.calls.map(([, id]) => id);

  const denied = await live(directory, wave, 'chat0', send, { cap10k: true });
  expect(denied.stop).toContain(deniedId);
  expect(denied.held_usd).toBeGreaterThan(0);
  expect(events(path).at(-1)).toMatchObject({ event: 'result', id: deniedId, http_status: 403, status: 'ambiguous' });
  const deniedLedger = readFileSync(path, 'utf8');
  const deniedPosts = send.mock.calls.length;

  const resumed = await live(directory, wave, 'chat0,chat4', send, { cap10k: true, skipCaption: true });
  const independentSlots = ['chat0.sheet',
    ...['prior', 'high', 'age', 'low', 'reload', 'relevant', 'phash', 'sheet'].map((arm) => `chat4.${arm}`)];
  const skippedSlots = ['chat0.recall', 'chat4.caption', 'chat4.recall'];
  expect(resumed.stop).toBeNull();
  expect(sentIds().slice(deniedPosts).sort()).toEqual(independentSlots.map((slot) => `${slot}@1-10k`).sort());
  expect(resumed.skipped).toHaveLength(skippedSlots.length);
  expect(resumed.skipped).toEqual(expect.arrayContaining(skippedSlots.map((slot) =>
    expect.objectContaining({ slot, reason: 'caption_excluded_by_operator' }))));

  const filteredLedger = readFileSync(path, 'utf8');
  const report = await runW3({ directory, wave, cap10k: true, mode: 'report' });
  expect(report).toMatchObject({ planned: 91, attempts: 17, verified: 16, pending: 0, held_usd: denied.held_usd,
    policies: { recall: { completed: 0, sessions: [{ name: 'chat0', stages: [{ id: deniedId, status: 'ambiguous' }] }] } } });
  expect(report.not_dispatched).toHaveLength(91 - 17);
  expect(report.not_dispatched).toEqual(expect.arrayContaining(skippedSlots));
  expect(report.not_dispatched).not.toContain('chat0.caption');
  expect(filteredLedger.startsWith(deniedLedger)).toBe(true);
  expect(readFileSync(path, 'utf8')).toBe(filteredLedger);

  const resumedPosts = send.mock.calls.length;
  const separate = await live(directory, wave, 'chat4', send, { cap10k: true });
  expect(sentIds().slice(resumedPosts)).toEqual([separateCaptionId, 'chat4.recall@1-10k']);
  expect(separate).toMatchObject({ stop: null, attempts: 19, distinct_slots: 19, verified: 18, held_usd: denied.held_usd,
    policies: { recall: { completed: 1 } } });
  expect(events(path).filter(({ event }) => event === 'reserve').map(({ id }) => id).sort()).toEqual(sentIds().sort());
  expect(readFileSync(path, 'utf8').startsWith(filteredLedger)).toBe(true);
});

it('dispatches all 120 10k turns on independent sessions and withholds K* when the solved counts differ', async () => {
  const directory = newLedger();
  const wave = 'w3.3';
  const posts = [];
  let expectedBill = 0;
  const result = await live(directory, wave, undefined, (wire, id) => {
    const body = JSON.parse(wire);
    const [name, arm, index] = id.split('@')[0].split('.');
    const turn = Number(index);
    const text = arm === 'text-c2' || arm === 'delta-fresh';
    const input = arm === 'delta-fresh' && turn > 1 ? 125 : text ? 4800 : 4500;
    const cached = arm === 'text-c2' && turn > 1 ? 4096 : 0;
    const leadingAnswer = name.endsWith('2') ? '7812' : '6712';
    const answer = turn === 1 && (arm === 'text-c2' || name === 'hydrogen1') ? leadingAnswer : text ? '9257' : '9368';
    posts.push({ id, name, arm, turn, route: observedRoute(body), session: body.session_id, model: body.model,
      effort: body.reasoning.effort, assistants: body.messages.filter(({ role }) => role === 'assistant').map(({ content }) => content) });
    expectedBill += bill(body.model, input, 700, cached);
    return completion(body, { content: answer, input, output: 700, reasoning: 500, cached });
  }, { cap10k: true });

  expect(result).toMatchObject({ stop: null, attempts: 120, distinct_slots: 120, not_dispatched: [], held_usd: 0 });
  expect(new Set(posts.map(({ id }) => id)).size).toBe(120);
  expect(result.budget.accounted_usd).toBeCloseTo(expectedBill, 6);
  const sessions = [...Map.groupBy(posts, ({ session }) => session).values()];
  expect(sessions.map((requests) => requests.length)).toEqual(Array(10).fill(12));
  for (const requests of sessions) {
    expect(requests.map(({ turn }) => turn)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    expect(requests[0].assistants).toEqual([]);
  }
  for (const { route, model, effort, name } of posts) {
    expect(route).toEqual(DEFAULT_10K);
    expect([model, effort]).toEqual(name.startsWith('neon') ? [NEON, 'high'] : [HYDROGEN, 'low']);
  }
  const historyAtT3 = (arm) => posts.find((post) => post.name === 'hydrogen1' && post.arm === arm && post.turn === 3).assistants;
  expect(historyAtT3('text-c2')).toEqual(['6712', '9257']);
  expect(historyAtT3('g3t-hollow0')).toEqual(['6712', '9368']);

  const path = journal(directory, 'w3.3-10k');
  const settledBytes = readFileSync(path);
  const resend = vi.fn();
  await expect(live(directory, wave, undefined, resend, { cap10k: true })).resolves.toMatchObject({ stop: null, attempts: 120 });
  expect(resend).not.toHaveBeenCalled();
  expect(readFileSync(path).equals(settledBytes)).toBe(true);

  const report = await runW3({ directory, wave, mode: 'report', cap10k: true });
  const matched = report.sessions.find(({ name }) => name === 'hydrogen1@1');
  const unequal = report.sessions.find(({ name }) => name === 'hydrogen2@1');
  expect(matched).toMatchObject({ full_trajectory: true, k_star_observed: 2, k_star_status: 'observed' });
  expect(matched.curve[0].matched_usd_per_solved_difference).toBeCloseTo(-0.00045, 9);
  expect(matched.curve[1].matched_usd_per_solved_difference).toBeCloseTo(0.0049368, 9);
  expect(unequal).toMatchObject({ full_trajectory: true, itt_cost_crossing: 2, k_star_observed: null, k_star_status: 'INCONCLUSIVE' });
});

it('keeps the interrupted 10k turn pair and its hold without reconstructing a lost assistant history', async () => {
  const directory = newLedger();
  const wave = 'w3.3';
  const group = 'hydrogen1';
  const path = journal(directory, 'w3.3-10k');
  const send = vi.fn((wire, id) => {
    if (id.startsWith('hydrogen1.text-c2.2@')) throw new Error('Synthetic connection loss');
    return completion(JSON.parse(wire), { input: 4500, content: '6712' });
  });
  const first = await live(directory, wave, group, send, { cap10k: true });
  expect(first).toMatchObject({ attempts: 3, pending: 0 });
  expect(send).toHaveBeenCalledTimes(3);
  const [reserve, failure] = events(path).slice(-2);
  expect(failure).toMatchObject({ id: reserve.id, status: 'ambiguous', reason: 'transport', observed_usd: null });
  const original = readFileSync(path);

  const resend = vi.fn();
  const replay = await live(directory, wave, group, resend, { cap10k: true });
  expect(resend).not.toHaveBeenCalled();
  expect(readFileSync(path).equals(original)).toBe(true);
  expect(replay).toMatchObject({ attempts: 3, distinct_slots: 3, held_usd: reserve.reserve_nusd / UNIT,
    budget: { accounted_usd: first.budget.accounted_usd } });
  expect(replay.unsent_by_reason.interrupted_pair_history_unavailable).toHaveLength(21);
  expect(replay.unsent_by_reason.unstarted_group).toHaveLength(96);
  expect(replay.not_dispatched).not.toContain(reserve.slot);
});

async function retiredLowCanaries(directory) {
  const wave = 'w3.2';
  const deny = () => new Response(null, { status: 403 });
  let now = 1_796_500_000_000;
  const receipt = (id, evidence) => runW3({ directory, wave, mode: 'reconcile', canaryRecovery: true,
    reconcile: id, evidence, now: () => now });
  await live(directory, wave, 'segment-text1', deny, { lowRecovery: true });
  now++;
  await receipt('segment-text1.warm@1', createHash('sha256').update('Synthetic prior route check').digest('hex'));
  now++;
  const legacy = await live(directory, wave, 'segment-text2', deny, { lowRecovery: true, now: () => now });
  now++;
  return { legacy, attest: () => receipt('segment-text2.warm@1', OPTICS_EVIDENCE) };
}

it('gates the 10k low recovery on the attested canary and keeps a typed 403 stop across reopen', async () => {
  const directory = newLedger();
  const wave = 'w3.2';
  const path = journal(directory, wave);
  const { legacy, attest } = await retiredLowCanaries(directory);
  const original = readFileSync(path, 'utf8');
  const withheld = vi.fn();
  const dispatch = (group, send) => live(directory, wave, group, send, { cap10k: true, now: () => 1_796_500_000_003 });
  await expect(dispatch('segment-text3', withheld)).resolves.toMatchObject({ stop: 'optics_attestation_required', attempts: 2 });
  const attested = await attest();
  expect(attested).toMatchObject({ reconciliation: { id: 'segment-text2.warm@1', appended: true },
    budget: { accounted_usd: legacy.budget.accounted_usd } });
  expect(readFileSync(path, 'utf8').startsWith(original)).toBe(true);
  await expect(dispatch('segment-text4', withheld)).resolves.toMatchObject({ stop: 'verified_low_canary_required', attempts: 2 });
  expect(withheld).not.toHaveBeenCalled();

  const posts = [];
  const rawMarker = 'synthetic-raw-diagnostic-marker';
  const send = (wire, id) => {
    const body = JSON.parse(wire);
    posts.push({ id, route: observedRoute(body), model: body.model, effort: body.reasoning.effort });
    if (id === 'segment-text4.warm@1') {
      return Response.json({ error: { code: 403, message: rawMarker, metadata: { error_type: 'rate_limit_exceeded', raw: rawMarker } } }, {
        status: 403, headers: { 'Retry-After': '17', 'X-RateLimit-Limit': '60', 'X-RateLimit-Remaining': rawMarker,
          'X-RateLimit-Reset': '1796500017000', 'X-Unrelated': rawMarker },
      });
    }
    return completion(body, { input: 4600, cached: id.includes('.probe') ? 4096 : 0 });
  };
  const canary = await dispatch('segment-text3', send);
  expect(canary).toMatchObject({ stop: null, low_recovery: { verified_pair: true },
    groups: { 'segment-text3': { pair_completed: true } } });
  const stopped = await dispatch('segment-text4,segment-vp8l1', send);
  expect(stopped).toMatchObject({ attempts: 5, stop: 'low_recovery_forbidden' });
  expect(posts.map(({ id }) => id)).toEqual(['segment-text3.warm@1', 'segment-text3.probe@1', 'segment-text4.warm@1']);
  for (const { route, model, effort } of posts) {
    expect(route).toEqual(DEFAULT_10K);
    expect([model, effort]).toEqual([HYDROGEN, 'low']);
  }
  const [reserve] = events(path).slice(-2);
  const accounted = legacy.budget.accounted_usd + 0.0081432 + reserve.reserve_nusd / UNIT;
  expect(stopped.budget.accounted_usd).toBeCloseTo(accounted, 9);
  const stoppedBytes = readFileSync(path, 'utf8');
  // ! Historical v4 ledger invariant only: v4 discarded error.message (blinding 403 diagnostics). Revoked for v5+; do NOT copy into v5 tests (use v5/diagnostics.mjs with secret redaction).
  expect(stoppedBytes.includes(rawMarker)).toBe(false);
  await expect(dispatch('segment-text4,segment-vp8l1', withheld)).resolves.toMatchObject({ stop: 'low_recovery_forbidden', attempts: 5 });
  expect(withheld).not.toHaveBeenCalled();
  expect(readFileSync(path, 'utf8') === stoppedBytes).toBe(true);

  const report = await runW3({ directory, wave, mode: 'report', cap10k: true });
  expect(report.groups['segment-text4'].data[0]).toMatchObject({ http_status: 403, error_category: 'rate_limit',
    diagnostics: { error_code: 403, error_type: 'rate_limit_exceeded', limit_source: null, retry_after_seconds: 17,
      retry_after_utc_ms: null, rate_limit: 60, rate_remaining: null, rate_reset_utc_ms: 1_796_500_017_000, length: false },
    known_usd: null, held_usd: reserve.reserve_nusd / UNIT,
    sent_utc: '2026-12-05T19:46:40.003Z', received_utc: '2026-12-05T19:46:40.003Z' });
  for (const name of ['segment-text1', 'segment-text2']) {
    expect(report.groups[name].data[0]).toMatchObject({ http_status: 403, error_category: 'forbidden_unknown', diagnostics: null });
  }

  const photos = await live(directory, 'w3.1', 'tiny', (wire) => completion(JSON.parse(wire), {
    input: 1300, content: '["4816"]',
  }), { cap10k: true });
  const turns = await live(directory, 'w3.3', 'hydrogen1', (wire) => completion(JSON.parse(wire), {
    input: 4500, content: '6712',
  }), { cap10k: true });
  expect(photos).toMatchObject({ stop: null, attempts: 4 });
  expect(turns).toMatchObject({ stop: null, attempts: 24 });
  expect(turns.budget.phase_accounted_usd).toBeCloseTo(accounted + photos.budget.accounted_usd + turns.budget.accounted_usd, 9);
  expect(readFileSync(path, 'utf8') === stoppedBytes).toBe(true);
});

it('keeps a single verified 10k canary leg closed after a 429 with a date-valued Retry-After', async () => {
  const directory = newLedger();
  const wave = 'w3.2';
  const { attest } = await retiredLowCanaries(directory);
  await attest();
  const retryAt = Date.UTC(2026, 11, 6, 12);
  const send = vi.fn((wire, id) => id === 'segment-text3.probe@1'
    ? Response.json({ error: { code: 429, message: 'Synthetic throttling' } }, {
      status: 429, headers: { 'Retry-After': new Date(retryAt).toUTCString(), 'X-RateLimit-Remaining': '0' },
    }) : completion(JSON.parse(wire), { input: 4600 }));
  const dispatch = (group) => live(directory, wave, group, send, { cap10k: true, now: () => 1_796_500_000_003 });
  const stopped = await dispatch('segment-text3');
  expect(stopped).toMatchObject({ stop: 'low_canary_not_verified', low_recovery: { verified_pair: false },
    groups: { 'segment-text3': { completed_verified: 1, pair_completed: false } } });
  expect(stopped.groups['segment-text3'].data[1]).toMatchObject({ http_status: 429, error_category: 'rate_limit',
    diagnostics: { retry_after_seconds: null, retry_after_utc_ms: retryAt, rate_remaining: 0 } });
  await expect(dispatch('segment-text4')).resolves.toMatchObject({ stop: 'low_canary_not_verified' });
  expect(send.mock.calls.map(([, id]) => id)).toEqual(['segment-text3.warm@1', 'segment-text3.probe@1']);
});
