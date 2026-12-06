import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { runW3 } from './w3-runner.mjs';

const NEON = 'google/gemini-4-neon';
const STUDIO = 'google-ai-studio';
const PROVIDER = 'Google AI Studio';
const UNIT = 1_000_000_000;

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
  tier = 'default', finish = 'stop',
} = {}) {
  const amount = cost === undefined ? bill(body.model, input, output, cached ?? 0) : cost;
  return Response.json({
    id: 'gen-1796500000-FAKE123', model: body.model, provider, ...(tier === null ? {} : { service_tier: tier }),
    choices: [{ finish_reason: finish, message: { role: 'assistant', content } }],
    usage: {
      prompt_tokens: input, completion_tokens: output, ...(amount === null ? {} : { cost: amount }),
      prompt_tokens_details: { ...(cached === null ? {} : { cached_tokens: cached }), cache_write_tokens: 0 },
      completion_tokens_details: { reasoning_tokens: 0 },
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
