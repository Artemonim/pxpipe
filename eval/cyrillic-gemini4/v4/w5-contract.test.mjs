import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished, vi } from 'vitest';
import { buildStrictActionsJsonSchema } from '../v3/fixtures-v3.mjs';
import { runW1 } from './w1-runner.mjs';
import { ROUTER_RULES, STACK_CAPABILITIES, STACK_ITEMS, STACK_KB } from './w1-stack-fixtures.mjs';
import { runFunctional } from './w5-functional-runner.mjs';
import { runW5 } from './w5-runner.mjs';

const MODEL = 'google/gemini-4-hydrogen';
const FLEX = 'google-ai-studio/flex';
const BASE = 'Step1-stack';
const PRIOR = 'no-context';
const USD = 1_000_000_000;
const NOW = 1_796_500_000_000;
const MISSING = 'нет данных';

// * The W5 methods table fixes the six comparisons and their single-factor differences.
const layouts = {
  [BASE]: { anchor: true, schema: true, ranked: true, tailCatalog: true },
  'without-anchor': { anchor: false, schema: true, ranked: true, tailCatalog: true },
  'without-schema': { anchor: true, schema: false, ranked: true, tailCatalog: true },
  'without-BM25': { anchor: true, schema: true, ranked: false, tailCatalog: true },
  'without-TopK': { anchor: true, schema: true, ranked: true, tailCatalog: false },
  'Old-full': { anchor: false, schema: false, ranked: false, tailCatalog: false },
};
const arms = Object.keys(layouts);
const w1Items = new Map(STACK_ITEMS.map((item) => [item.id, item]));
const pickup = (city) => ({ type: 'search', query: 'пункт выдачи ' + city, limit: 2 });
const reply = (text) => ({ type: 'reply', text });
const read = (query, limit) => ({ type: 'read', query, limit });
const search = (query, limit) => ({ type: 'search', query, limit });
const consult = (query) => ({ type: 'ask_consultant', query });

// * The reference replies use the synthetic W1.3 source cards. Compute the two prices from the stated tariffs.
const episodes = {
  e01: { sources: ['p05'], actions: [pickup('Яблоневый'), reply('1752'), consult('учёт насечек')] },
  e02: { sources: ['m02', 'h01', 'r01'],
    actions: [pickup('Липовый'), reply(String(1340 - 115 + 84)), read('образцы тиснения', 3), consult('реставрация оттисков')] },
  e03: { sources: ['p08', 'q09-without_id', 'r07'],
    actions: [pickup('Ореховый'), reply(MISSING), read('дежурства', 2)] },
  e04: { sources: ['m08', 'q03-without_id', 'r02'],
    actions: [pickup('Яблоневый'), reply('1426'), search('контрамарка волна', 2), reply('КЛ-804')] },
  e05: { sources: ['p11', 'q10-conversational', 'r08'],
    actions: [pickup('Липовый'), reply(MISSING), consult('оборот тары')] },
  e06: { sources: ['p02', 'h02', 'r09'],
    actions: [pickup('Ольховый'), reply(String(1348 - 119 + 87)), search('список участников', 4)] },
  e07: { sources: ['m05', 'q11-without_id', 'r04'],
    actions: [pickup('Ольховый'), reply(MISSING), reply('ШК-371'), search('ведомость копий', 5)] },
};

const captured = JSON.parse(readFileSync(new URL('../results/metadata.json', import.meta.url), 'utf8'));
const catalog = () => ({ data: structuredClone(captured.models.find(({ model }) => model === MODEL).endpoints) });
const digest = (wire) => createHash('sha256').update(wire).digest('hex');
const encoded = (actions) => JSON.stringify({ actions });

function newLedger() {
  const directory = mkdtempSync(join(tmpdir(), 'pxpipe-w5-contract-'));
  onTestFinished(() => {
    for (const file of readdirSync(directory)) unlinkSync(join(directory, file));
    rmdirSync(directory);
  });
  return directory;
}

const journal = (directory, repeat10k = false) => join(directory, repeat10k ? 'raw-w5-0-10k.jsonl' : 'raw-w5-0.jsonl');
const ledgerText = (directory, repeat10k) => readFileSync(journal(directory, repeat10k), 'utf8');
const ledgerRows = (directory, repeat10k) => ledgerText(directory, repeat10k).trimEnd().split('\n').map((line) => JSON.parse(line));
const writeLedger = (directory, rows) => writeFileSync(journal(directory), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
const live = (directory, send, overrides = {}) => runW5({
  mode: 'live', directory, send, catalog, now: () => NOW, ...overrides,
});
const offline = (directory) => runW5({ mode: 'report', directory });
const repeatLive = (directory, send) => live(directory, send, { repeat10k: true });

// * Match the captured Hydrogen response layout and rates, including reasoning in completion.
function completions() {
  let serial = 0;
  return (content, { prompt = 5800, cached = 0, completion = 96, reasoning = 32, finish = 'stop',
    tier = 'flex', rateMultiplier = 1, costOverride } = {}) => {
    const inputCost = ((prompt - cached) * 750 + cached * 37.5) * rateMultiplier / USD;
    const outputCost = completion * 3750 * rateMultiplier / USD;
    return Response.json({
      id: `gen-${NOW}-fixture${++serial}`, model: MODEL, provider: 'Google AI Studio', service_tier: tier,
      choices: [{ finish_reason: finish, message: { role: 'assistant', content } }],
      usage: {
        prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion,
        prompt_tokens_details: { cached_tokens: cached, cache_write_tokens: 0 },
        completion_tokens_details: { reasoning_tokens: reasoning }, cost: costOverride ?? (inputCost + outputCost),
        cost_details: { upstream_inference_prompt_cost: inputCost, upstream_inference_completions_cost: outputCost },
      },
    });
  };
}

function sections(content) {
  const chunks = content.split(/^(SECTION_[A-Z_]+)\n/gmu);
  const result = {};
  for (let i = 1; i < chunks.length; i += 2) result[chunks[i]] = chunks[i + 1].trimEnd();
  return result;
}

function expectCards(text, required, available, ranked) {
  const ids = text?.match(/^[CMK]\d{2}(?= \|)/gmu) ?? [];
  expect(ids).toEqual(expect.arrayContaining(required));
  if (ranked) {
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
  } else {
    expect(ids).toEqual(available);
  }
}

function expectPairedRequests(calls) {
  const requests = new Map(calls.map(([wire, id]) => [id, JSON.parse(wire)]));
  expect(calls).toHaveLength(48);
  expect(requests.size).toBe(48);
  const schema = buildStrictActionsJsonSchema();
  const rules = sections(ROUTER_RULES).SECTION_STATIC_SYSTEM;
  const sessions = new Map(arms.map((arm) => [arm, new Set()]));
  const priorSessions = new Set();
  for (const [index, [fixture, { sources }]] of Object.entries(episodes).entries()) {
    const baseline = requests.get(fixture + '/' + BASE);
    const baseHead = sections(baseline.messages[0].content);
    const baseTail = sections(baseline.messages.at(-1).content);
    const question = baseTail.SECTION_USER;
    expect(question).toBeTruthy();
    expect(baseHead.SECTION_REFERENCE).toBeTruthy();
    expect(baseTail.SECTION_CONTEXT).toBeTruthy();
    if (index === 0) expect(question).toBe(w1Items.get('p05').user);
    const [memory, kb, service] = sources.map((id) => w1Items.get(id));
    for (const [arm, layout] of Object.entries(layouts)) {
      const body = requests.get(fixture + '/' + arm);
      sessions.get(arm).add(body.session_id);
      const head = sections(body.messages[0].content);
      const tail = sections(body.messages.at(-1).content);
      expect(body.messages.map(({ role }) => role)).toEqual(layout.anchor
        ? ['system', 'user', 'assistant', 'user'] : ['system', 'user']);
      if (layout.anchor) expect(body.messages.slice(1, -1)).toEqual(baseline.messages.slice(1, -1));
      expect(head.SECTION_STATIC_SYSTEM).toBe(rules);
      expect(head.SECTION_REFERENCE).toBe(baseHead.SECTION_REFERENCE);
      expect(tail.SECTION_USER).toBe(question);
      expect(tail.SECTION_CONTEXT).toBe(baseTail.SECTION_CONTEXT);
      if (layout.schema) expect(body.response_format).toEqual(schema);
      else expect(body).not.toHaveProperty('response_format');
      expectCards(tail.SECTION_MEMORY, memory.memoryRefs, memory.memory.ids, layout.ranked);
      expectCards((layout.ranked ? tail : head).SECTION_KB, (kb ?? memory).kbRefs, STACK_KB.ids, layout.ranked);
      expect((layout.ranked ? head : tail).SECTION_KB).toBeUndefined();
      if (layout.ranked) expect(tail).toMatchObject({ SECTION_MEMORY: baseTail.SECTION_MEMORY, SECTION_KB: baseTail.SECTION_KB });
      expectCards((layout.tailCatalog ? tail : head).SECTION_CAPABILITIES,
        (service ?? memory).capRefs, STACK_CAPABILITIES.ids, layout.tailCatalog);
      expect((layout.tailCatalog ? head : tail).SECTION_CAPABILITIES).toBeUndefined();
      if (layout.tailCatalog) expect(tail.SECTION_CAPABILITIES).toBe(baseTail.SECTION_CAPABILITIES);
    }
    if (index === 0) continue;
    const probe = requests.get(fixture + '/' + PRIOR);
    priorSessions.add(probe.session_id);
    expect(sections(probe.messages[0].content)).toEqual({ SECTION_STATIC_SYSTEM: rules });
    expect(sections(probe.messages.at(-1).content)).toEqual({ SECTION_USER: question });
    expect(probe.messages.slice(1, -1)).toEqual(baseline.messages.slice(1, -1));
    expect(probe.response_format).toEqual(schema);
  }
  const stable = [...sessions.values()];
  expect(stable.map((ids) => ids.size)).toEqual(arms.map(() => 1));
  expect(priorSessions.size).toBe(6);
  expect(new Set([...stable.flatMap((ids) => [...ids]), ...priorSessions]).size).toBe(12);
  for (const { session_id: sessionId, messages, ...body } of requests.values()) {
    expect(sessionId).toBeTruthy();
    expect(messages[0].content.split('\n')[0]).toBe(sessionId);
    expect(body).toMatchObject({
      model: MODEL, service_tier: 'flex', max_tokens: 512, stream: false, temperature: 0,
      reasoning: { effort: 'low' }, plugins: [],
      provider: { only: [FLEX], allow_fallbacks: false, require_parameters: true, max_price: { request: 0 } },
    });
    expect(body).not.toHaveProperty('tools');
  }
  const order = [...requests.keys()];
  expect(order.map((id) => id.split('/')[0])).toEqual(Object.keys(episodes)
    .flatMap((fixture) => Array(fixture === 'e01' ? 6 : 7).fill(fixture)));
  const blocks = Map.groupBy(order, (id) => id.split('/')[0]);
  for (const [fixture, block] of blocks) {
    if (fixture !== 'e01') expect(block[0]).toBe(fixture + '/' + PRIOR);
  }
  const newBlocks = [...blocks.values()].slice(1).map((block) => block.slice(1));
  for (const arm of arms) {
    expect(newBlocks.map((block) => block.findIndex((id) => id.endsWith('/' + arm))).sort()).toEqual([0, 1, 2, 3, 4, 5]);
  }
}

it('sends the paired W1.3 omissions and isolated controls and screens measured candidates by quality and price', async () => {
  const directory = newLedger();
  const response = completions();
  const send = vi.fn((_wire, id) => {
    const [fixture, arm] = id.split('/');
    if (arm === PRIOR) return response(encoded([reply(MISSING)]), { prompt: 720 });
    const actions = structuredClone(episodes[fixture].actions);
    if (arm === BASE && fixture === 'e04') actions[2].limit = 1;
    if (arm === 'without-schema' && fixture === 'e01') delete actions[0].limit;
    if (arm === 'without-schema' && fixture === 'e03') actions.push(actions[0]);
    if (arm === 'without-schema' && fixture === 'e06') actions[1] = reply(MISSING);
    if (arm === 'without-BM25' && fixture === 'e04') actions[0].limit = 1;
    if (arm === 'without-TopK' && fixture === 'e02') return response('{', { finish: 'length', completion: 512 });
    if (arm === 'without-TopK' && fixture === 'e03') actions.push({ type: 'silence' });
    if (arm === 'without-TopK' && fixture === 'e05') actions[1] = reply('208');
    const prompt = { 'without-anchor': 5740, 'without-schema': 5200, 'without-BM25': 8000, 'without-TopK': 7300,
      'Old-full': 10400 }[arm] ?? 5800;
    const cached = fixture === 'e01' ? 0 : ({ 'without-BM25': 7360, 'Old-full': 9600 }[arm] ?? 0);
    return response(encoded(actions.reverse()), { prompt, cached });
  });

  const report = await live(directory, send);
  expectPairedRequests(send.mock.calls);
  expect(report).toMatchObject({ stop: null, planned: 48, started: 48, verified_metered: 48, paired_episodes: 7,
    screening: { choice: 'without-anchor', reason: 'measured_single_removal' },
    selected_vs_old_full: { baseline: 'Old-full', arm: 'without-anchor' }, deployment: 'INCONCLUSIVE' });
  expect(report.arms[BASE]).toMatchObject({ solved: 6, exact_itt: 6 / 7, valid_contract: 7,
    design_retrieval: { memory: { needed: 7, retained: 7 }, capabilities: { needed: 10, retained: 10 },
      kb: { needed: 11, retained: 11 }, kb_answerable: { needed: 8, retained: 8 },
      kb_unanswerable: { needed: 3, retained: 3 } } });
  expect(report.arms[BASE].usd_per_solved).toBeCloseTo(0.03297 / 6, 10);
  expect(report.arms['without-schema']).toMatchObject({ solved: 4, valid_contract: 6, invalid_format: ['e01'],
    false_refusals: ['e06'], exact_itt: 4 / 7, verified_metered: 7, completed: 7 });
  expect(report.arms['without-TopK']).toMatchObject({ solved: 4, outside_neutral: ['e03'], truncated: ['e02'],
    inventions: ['e05'], exact_itt: 4 / 7, accuracy_completed: 4 / 6, verified_metered: 7 });
  expect(report.comparisons_vs_step1['without-TopK']).toMatchObject({
    verified_pairs: 7, gained: ['e04'], lost: ['e02', 'e03', 'e05'],
  });
  expect(report.comparisons_vs_step1['without-BM25']).toMatchObject({
    verified_pairs: 7, lost: [], gained: [], slot_losses: [{ fixture: 'e04', slot: 0 }],
  });
  expect(report.screening.blockers['without-BM25']).toEqual(['new_loss']);
  expect(report.arms['Old-full'].usd_per_solved).toBeLessThan(report.arms['without-anchor'].usd_per_solved);
  expect(report.no_context).toMatchObject({ planned: 6, valid_verified_cold: 6, full_matches: [],
    suspected_prior: [], interpretation: 'NO_OBSERVED_HIT' });
  expect(report.no_context.probes.find(({ fixture }) => fixture === 'e03')).toMatchObject({
    explicit_price_refusal: true, absent_price_invention: false, source_hits: [false, null, false],
  });
  expect(await offline(directory)).toEqual({ ...report, mode: 'report' });
});

it('does not count a generic reply as a price result in the selection gate', async () => {
  const directory = newLedger();
  const response = completions();
  const send = (_wire, id) => {
    const [fixture, arm] = id.split('/');
    if (arm === PRIOR) return response(encoded([reply(MISSING)]), { prompt: 720 });
    const actions = structuredClone(episodes[fixture].actions);
    if (fixture === 'e01') actions[1] = reply(arm === 'Old-full' ? '1759' : 'Благодарим за обращение.');
    return response(encoded(actions), { prompt: arm === 'without-anchor' ? 5740 : 5800 });
  };
  const report = await live(directory, send);
  expect(report).toMatchObject({ verified_metered: 48, arms: {
    [BASE]: { valid_contract: 7, solved: 6 },
    'Old-full': { classified_answerable: 4, price_exact: 6 },
  } });
  expect({
    classified: report.arms[BASE].classified_answerable,
    choice: report.screening.choice,
    blockers: report.screening.blockers[BASE],
  }).toEqual({ classified: 3, choice: null, blockers: ['missing_price_answer'] });
});

it('detects a supplied source value in a malformed control answer without storing the reply', async () => {
  const directory = newLedger();
  const response = completions();
  const rawReply = 'Учебная заметка к доставке. Итого 1309';
  const send = (_wire, id) => {
    const [fixture, arm] = id.split('/');
    if (arm === PRIOR) return response(rawReply, { prompt: 720 });
    if (fixture === 'e01') return response(encoded(episodes[fixture].actions));
    return Response.json({ error: { code: 503, message: 'Synthetic upstream unavailable' } }, { status: 503 });
  };
  const report = await live(directory, send);
  expect(report).toMatchObject({ stop: 'http_or_api_error', started: 8, verified_metered: 7,
    screening: { choice: null, reason: 'incomplete' }, no_context: { valid_verified_cold: 0,
      full_matches: [], suspected_prior: ['e02'], source_hits: 1, interpretation: 'POSSIBLE_LANGUAGE_PRIOR' } });
  expect(report.no_context.probes[0]).toMatchObject({
    fixture: 'e02', status: 'invalid_answer', matched_slots: null, source_hits: [false, true, false, false],
  });
  expect(report.comparisons_vs_step1['without-anchor']).toMatchObject({ verified_pairs: 1, gained: [], lost: [] });
  expect(ledgerText(directory)).not.toContain(rawReply);
  expect(ledgerText(directory)).not.toContain('Synthetic upstream unavailable');
  const recorded = ledgerRows(directory).find(({ event, id }) => event === 'result' && id === 'e02/no-context');
  expect(recorded.generation_id).toBe(digest(`gen-${NOW}-fixture7`));
});

it('allows offline inspection but refuses the first POST when the catalog adds a request fee', async () => {
  const directory = newLedger();
  const send = vi.fn();
  const pricedCatalog = vi.fn(() => {
    const doc = catalog();
    doc.data.endpoints.find(({ tag }) => tag === FLEX).pricing.request = '0.01';
    return doc;
  });
  const preview = await runW5({ mode: 'dry-run', schedule: true, directory, send, catalog: pricedCatalog });
  expect(preview).toMatchObject({ planned: 48, started: 0, budget: { cap_usd: 0.4, phase_limit_usd: 40, w64_reserved_usd: 0.30 } });
  expect(preview.schedule).toHaveLength(48);
  expect(pricedCatalog).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  expect(await live(directory, send, { catalog: pricedCatalog })).toMatchObject({
    stop: 'catalog_unconfirmed', started: 0, budget: { accounted_usd: 0 },
  });
  expect(send).not.toHaveBeenCalled();
  expect(existsSync(journal(directory))).toBe(false);
});

it('retains a durable in-flight reserve and refuses concurrent dispatch or retry after a clock regression', async () => {
  const directory = newLedger();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const response = completions();
  let now = NOW;
  const sending = live(directory, async (wire, id) => {
    entered.resolve({ wire, id });
    await release.promise;
    return response(encoded(episodes.e01.actions));
  }, { now: () => now });
  const noSend = vi.fn();
  let reserve;
  try {
    const { wire, id } = await Promise.race([entered.promise, sending.then(() => {
      throw new Error('Expected an outgoing completion');
    })]);
    expect(id).toBe('e01/' + BASE);
    const rows = ledgerRows(directory);
    expect(rows.map(({ event }) => event)).toEqual(['experiment', 'reserve']);
    [, reserve] = rows;
    expect(reserve).toMatchObject({ id, wire_sha256: digest(wire) });
    await expect(live(directory, noSend)).rejects.toThrow(/\bEADDRINUSE\b/u);
    expect(noSend).not.toHaveBeenCalled();
  } finally {
    now = NOW - 1;
    release.resolve();
    await expect(sending).rejects.toThrow();
  }
  expect(await offline(directory)).toMatchObject({
    started: 1, unstarted: 47, unresolved: 1, sent_with_result: 0, budget: { accounted_usd: reserve.reserve_nusd / USD },
    arms: { [BASE]: { exact_itt: 0, unresolved: 1, verified_metered: 0, observed_usd: null } },
  });
  const beforeRetry = ledgerText(directory);
  expect(await live(directory, noSend)).toMatchObject({ stop: 'run_sealed', unresolved: 1 });
  expect(noSend).not.toHaveBeenCalled();
  expect(ledgerText(directory)).toBe(beforeRetry);
});

it.each([
  { fault: 'the observed route changes', options: { tier: 'default' }, reason: 'route_unconfirmed' },
  { fault: 'the charge disagrees with metering', options: { costOverride: 0.01 }, reason: 'billing_unconfirmed' },
  { fault: 'the charge exceeds the reservation', options: { costOverride: 0.05 }, reason: 'reservation_bound_exceeded' },
])('halts and preserves the phase debit when $fault', async ({ options, reason }) => {
  const directory = newLedger();
  const response = completions();
  const send = vi.fn(() => response(encoded(episodes.e01.actions), options));
  const report = await live(directory, send);
  expect(report).toMatchObject({ stop: reason, started: 1, verified_metered: 0, unstarted: 47, unresolved: 0,
    screening: { choice: null, reason: 'incomplete' } });
  const [, reserve, settled] = ledgerRows(directory);
  expect(settled).toMatchObject({ status: 'policy_stop', reason });
  const debit = Math.max(reserve.reserve_nusd / USD, options.costOverride ?? 0);
  expect(report.budget.accounted_usd).toBe(debit);
  const phase = await runW1({ mode: 'report', journalPath: join(directory, 'raw-w1-0.jsonl') });
  expect(phase.budget.phase_accounted_usd).toBe(debit);
  if (reason === 'reservation_bound_exceeded') expect(phase.budget.prior_bound_exceeded).toBe(true);
  const retried = await live(directory, send);
  expect(retried.budget.accounted_usd).toBe(debit);
  expect(send).toHaveBeenCalledTimes(1);
});

it('stops before an unaffordable reservation and resumes a settled prefix at the next planned slot', async () => {
  const directory = newLedger();
  const preview = await runW5({ mode: 'dry-run', schedule: true, directory });
  const response = completions();
  const send = vi.fn((wire, id) => {
    const [fixture, arm] = id.split('/');
    const actions = arm === PRIOR ? [reply(MISSING)] : episodes[fixture].actions;
    return response(encoded(actions), { prompt: Math.floor(Buffer.byteLength(wire) * 0.75) });
  });
  const capped = await live(directory, send);
  expect(capped).toMatchObject({ stop: 'insufficient_unreserved_budget', unresolved: 0,
    screening: { choice: null, reason: 'incomplete' } });
  const rows = ledgerRows(directory);
  expect(send.mock.calls.length).toBeGreaterThan(2);
  expect(send.mock.calls.length).toBeLessThan(48);
  const next = preview.schedule[send.mock.calls.length];
  expect(capped.budget.accounted_usd).toBeLessThanOrEqual(0.4);
  expect(capped.budget.accounted_usd + next.reserve_nusd / USD).toBeGreaterThan(0.4);
  expect(rows.filter(({ event }) => event === 'reserve').map(({ id }) => id))
    .toEqual(send.mock.calls.map(([, id]) => id));

  const restarted = newLedger();
  const prefix = rows.slice(0, 5);
  writeLedger(restarted, prefix);
  const failAfterPrefix = vi.fn(() => { throw new TypeError('Synthetic connection loss'); });
  const resumed = await live(restarted, failAfterPrefix);
  expect(resumed).toMatchObject({ stop: 'transport', started: 3, verified_metered: 2 });
  expect(failAfterPrefix).toHaveBeenCalledExactlyOnceWith(expect.any(String), preview.schedule[2].id);
  expect(ledgerRows(restarted).slice(0, prefix.length)).toEqual(prefix);

  const damaged = newLedger();
  writeLedger(damaged, prefix.map((row, i) => i === 1 ? { ...row, wire_sha256: '0'.repeat(64) } : row));
  const noSend = vi.fn();
  const noCatalog = vi.fn();
  await expect(live(damaged, noSend, { catalog: noCatalog })).rejects.toThrow();
  expect(noCatalog).not.toHaveBeenCalled();
  expect(noSend).not.toHaveBeenCalled();
});

function runOfflineCli(script, ...args) {
  const runner = fileURLToPath(new URL(script, import.meta.url));
  const offlineTransport = 'data:text/javascript,' + encodeURIComponent(
    'globalThis.fetch = () => { throw new Error("Network is disabled in the offline CLI tests"); };',
  );
  const stdout = execFileSync(process.execPath, ['--import', offlineTransport, runner, ...args], {
    encoding: 'utf8', windowsHide: true, timeout: 30_000,
  });
  return JSON.parse(stdout);
}

it('selects the 10k repeat and its historical baseline through the offline CLI', () => {
  const report = runOfflineCli('./w5-runner.mjs', '--repeat-10k', '--dry-run', '--schedule');
  expect(report).toMatchObject({ mode: 'dry-run', wave: 'w5.0-10k', max_tokens: 10_000, planned: 48,
    budget: { cap_usd: 1.8, phase_limit_usd: 40, w64_reserved_usd: 0.30 },
    comparison: { wave: 'w5.0', max_tokens: 512, frozen: true } });
  expect(report.schedule).toHaveLength(48);
  expect(report.schedule.every(({ completion_bound }) => completion_bound === 10_000)).toBe(true);
});

it('audits historical 10k pairs and counts each dispatched request once through the offline CLI', () => {
  const { baseline, cap_10k: capped, comparisons, phase } = runOfflineCli('./cap-audit.mjs');

  // * W2.3 has five blocked preflights and 14 reservations in a different order from the baseline.
  expect(phase.by_wave['w2.3-10k'].attempts).toBe(14);
  expect(comparisons['w2.3'].transitions.find(({ id }) => id === 'w2.3.06')).toMatchObject({
    route: 'unverified', band: 'within',
    source: { id: 'w2.3.06', cap: 640, length: true, verified: false },
    repeat: { id: 'w2.3.06', output: 265, completed: true, exact: true, verified: true },
  });

  // * W2.4.11 ends with SAFETY and zero tokens, W2.4.16 has missing counters, and only W2.4.13 hits the cap.
  expect(baseline.by_wave['w2.4']).toMatchObject({
    length: 1, other_incomplete: 2, output: { n: 15, missing: 1 }, reasoning: { n: 15, missing: 1 },
  });
  expect(comparisons['w2.4'].transitions.map(({ id }) => id)).toEqual(['w2.4.13']);

  const w5 = comparisons['w5.0'].transitions;
  expect(w5.find(({ id }) => id === 'e04/without-schema')).toMatchObject({
    band: 'within', source: { length: true, cap: 512 }, repeat: { output: 441, completed: true, exact: true },
  });
  expect(w5.find(({ id }) => id === 'e04/Old-full')).toMatchObject({
    band: 'over', source: { length: true, cap: 512 },
    repeat: { output: 601, completed: true, exact: false, reason: 'invalid_answer' },
  });

  // * The Batch ledger records one POST reserve, a pending result, and one GET with the estimate and final output.
  const batchReserve = 38_586_750;
  expect(phase.by_wave['w3.2-batch']).toMatchObject({
    attempts: 1, batch_gets: 1, accounted_nusd: batchReserve,
    google: { attempts: 1, estimated: 1, estimated_usd: 1_949_250 / USD, held_nusd: batchReserve },
    openrouter: { settled: 0, rounded_nusd: 0 },
  });
  expect(capped.by_wave['w3.2-batch']).toMatchObject({
    attempts: 1, completed: 1, output: { n: 1, max: 490 }, reasoning: { n: 1, max: 468 },
  });
  expect(phase.accounted_nusd).toBe(
    phase.openrouter.rounded_nusd + phase.openrouter.held_nusd + phase.google.held_nusd,
  );
});

it('sends fresh 10k sessions for the same tasks and separates paired length, format, and control outcomes', async () => {
  const directory = newLedger();
  const response = completions();
  const over = 'e01/' + BASE;
  const boundaryControl = 'e02/' + PRIOR;
  const repeatLength = 'e02/without-anchor';
  const malformed = 'e03/without-schema';
  const restoredArm = 'without-BM25';
  const restored = 'e04/' + restoredArm;
  const oldLengths = new Set([over, boundaryControl, repeatLength, restored]);
  const originalSend = vi.fn((_wire, id) => {
    const [fixture, arm] = id.split('/');
    const prompt = arm === PRIOR ? 720 : 5800;
    if (oldLengths.has(id)) return response('{', { prompt, completion: 512, finish: 'length' });
    return response(encoded(arm === PRIOR ? [reply(MISSING)] : episodes[fixture].actions), { prompt });
  });

  const original = await live(directory, originalSend);
  const originalText = ledgerText(directory);
  expect(original.screening.blockers[restoredArm]).toContain('length');
  const before = await runW5({ mode: 'report', directory, repeat10k: true });
  expect(before.comparison.previous_length.by_repeat_completion.unknown).toEqual({ n: 4, exact: 0, no_context: 1 });
  expect(before.comparison.pairs.find(({ id }) => id === over).repeat).toMatchObject({ status: 'unstarted', exact: null });

  const send = vi.fn((_wire, id) => {
    const [fixture, arm] = id.split('/');
    const content = encoded(arm === PRIOR && id !== boundaryControl ? [reply(MISSING)] : episodes[fixture].actions);
    if (id === over) return response(content, { completion: 513, reasoning: 480 });
    if (id === boundaryControl) return response(content, { prompt: 720, completion: 512, reasoning: 470 });
    if (id === repeatLength) return response('{', { completion: 10_000, reasoning: 9800, finish: 'length' });
    if (id === malformed) return response('{', { completion: 600, reasoning: 550 });
    return response(content, { prompt: arm === PRIOR ? 720 : arm === restoredArm ? 5700 : 5800 });
  });
  const repeat = await repeatLive(directory, send);
  expect(repeat).toMatchObject({ stop: null, started: 48, verified_metered: 48, length: 1,
    completion_tokens: { n: 48, max: 10_000 }, reasoning_tokens: { n: 48, max: 9800 },
    screening: { choice: restoredArm },
    no_context: { planned: 6, verified_metered: 6, solved: 1, exact_itt: 1 / 6, full_matches: ['e02'] },
    arms: { [restoredArm]: { planned: 7, solved: 7 }, 'without-anchor': { truncated: ['e02'], invalid_format: [] },
      'without-schema': { truncated: [], invalid_format: ['e03'] } } });
  expect(repeat.screening.blockers['without-anchor']).toContain('length');
  expect(repeat.screening.blockers['without-anchor']).not.toContain('invalid_format');
  expect(repeat.screening.blockers['without-schema']).toContain('invalid_format');
  expect(repeat.screening.blockers['without-schema']).not.toContain('length');
  // * At rank 44.65 (zero-based), p95 lies between the samples at 512/470 and 513/480 tokens.
  expect(repeat.completion_tokens.p95).toBeCloseTo(512.65, 9);
  expect(repeat.reasoning_tokens.p95).toBeCloseTo(476.5, 9);
  // * Six cold prompts of 720 tokens; five outputs of 96 and one of 512, with one exact result.
  expect(repeat.no_context.usd_per_solved).toBeCloseTo(0.00696, 11);

  const comparison = repeat.comparison;
  expect(comparison).toMatchObject({ journal_sha256: digest(originalText), length: 4,
    arms: { [restoredArm]: { planned: 7, solved: 6 } }, no_context: { planned: 6, solved: 0 },
    previous_length: { n: 4, by_repeat_completion: {
      over_512: { n: 1, exact: 1, no_context: 0 }, at_most_512: { n: 2, exact: 2, no_context: 1 },
      unknown: { n: 1, exact: 0, no_context: 0 },
    } } });
  const pairs = new Map(comparison.pairs.map((pair) => [pair.id, pair]));
  expect(comparison.pairs.map(({ id }) => id)).toEqual(originalSend.mock.calls.map(([, id]) => id));
  expect(pairs.get(over)).toMatchObject({ original: { status: 'truncated', finish: 'length', exact: false },
    repeat: { finish: 'stop', exact: true, completion_tokens: 513, reasoning_tokens: 480 }, repeat_completion_band: 'over_512' });
  expect(pairs.get(boundaryControl)).toMatchObject({ repeat: { completion_tokens: 512, exact: true }, repeat_completion_band: 'at_most_512' });
  expect(pairs.get(repeatLength)).toMatchObject({ repeat: { status: 'truncated', finish: 'length', completion_tokens: 10_000 },
    repeat_completion_band: 'unknown' });

  const originalBodies = originalSend.mock.calls.map(([wire]) => JSON.parse(wire));
  const oldSessions = new Set(originalBodies.map(({ session_id }) => session_id));
  const newSessions = new Map();
  expect(send.mock.calls.map(([, id]) => id)).toEqual(originalSend.mock.calls.map(([, id]) => id));
  for (const [i, [wire]] of send.mock.calls.entries()) {
    const previous = originalBodies[i];
    const { max_tokens, session_id, messages: [system, ...rest], ...body } = JSON.parse(wire);
    const lineEnd = system.content.indexOf('\n');
    expect(max_tokens).toBe(10_000);
    expect(session_id).toBeTruthy();
    expect(system.content.slice(0, lineEnd)).toBe(session_id);
    expect(oldSessions.has(session_id)).toBe(false);
    if (newSessions.has(previous.session_id)) expect(newSessions.get(previous.session_id)).toBe(session_id);
    newSessions.set(previous.session_id, session_id);
    expect({ ...body, max_tokens: 512, session_id: previous.session_id,
      messages: [{ ...system, content: previous.session_id + system.content.slice(lineEnd) }, ...rest] }).toEqual(previous);
  }
  expect(new Set(newSessions.values()).size).toBe(12);
  expect(ledgerText(directory)).toBe(originalText);
  expect(repeat.plan_sha256).not.toBe(original.plan_sha256);
  expect(ledgerRows(directory, true)[0]).toMatchObject({ event: 'experiment', wave: 'w5.0-10k', plan_sha256: repeat.plan_sha256 });
  expect(repeat.budget.phase_accounted_usd).toBeCloseTo(original.budget.accounted_usd + repeat.budget.accounted_usd, 10);
  expect(await runW5({ mode: 'report', directory, repeat10k: true })).toEqual({ ...repeat, mode: 'report' });
  expect((await offline(directory)).budget.accounted_usd).toBe(original.budget.accounted_usd);
});

it.each([
  { fault: 'the observed route changes', options: { tier: 'default', rateMultiplier: 2, completion: 1024, reasoning: 900 },
    reason: 'route_unconfirmed', restart: 'prior_policy_or_budget_stop', boundExceeded: false, length: 0 },
  { fault: 'metering exceeds the 10k output bound', options: { completion: 10_001, reasoning: 9800, finish: 'length' },
    reason: 'reservation_bound_exceeded', restart: 'prior_billing_bound_exceeded', boundExceeded: true, length: 1 },
])('holds the 10k reserve and blocks further POSTs when $fault', async ({ options, reason, restart, boundExceeded, length }) => {
  const directory = newLedger();
  const response = completions();
  let beforeSend;
  const send = vi.fn(() => {
    beforeSend = ledgerRows(directory, true);
    const content = options.finish === 'length' ? '{' : encoded(episodes.e01.actions);
    return response(content, options);
  });

  const stopped = await repeatLive(directory, send);
  expect(send).toHaveBeenCalledTimes(1);
  expect(beforeSend.map(({ event }) => event)).toEqual(['experiment', 'reserve']);
  const [, reserve] = beforeSend;
  const reserveNusd = reserve.prompt_bound * 792 + 37_500_000;
  const held = reserveNusd / USD;
  expect(reserve).toMatchObject({ wave: 'w5.0-10k', completion_bound: 10_000, reserve_nusd: reserveNusd });
  const budget = { phase_accounted_usd: held, prior_bound_exceeded: boundExceeded, prior_policy_or_budget_stop: !boundExceeded };
  expect(stopped).toMatchObject({ stop: reason, started: 1, verified_metered: 0, length,
    completion_tokens: { n: 0, max: null, p95: null }, reasoning_tokens: { n: 0, max: null, p95: null },
    arms: { [BASE]: { truncated: [] } }, budget: { ...budget, accounted_usd: held } });

  const saved = ledgerText(directory, true);
  const noSend = vi.fn();
  expect(await repeatLive(directory, noSend)).toMatchObject({ stop: restart, budget });
  expect(await runW1({ mode: 'live', journalPath: join(directory, 'raw-w1-0.jsonl'), send: noSend, now: () => NOW }))
    .toMatchObject({ stop: restart, budget });
  expect(noSend).not.toHaveBeenCalled();
  expect(ledgerText(directory, true)).toBe(saved);
});

it('settles 10k charges before admitting the next reservation under the repeat budget', async () => {
  const directory = newLedger();
  const preview = await runW5({ mode: 'dry-run', schedule: true, directory, repeat10k: true });
  expect(preview.budget).toMatchObject({ all_remaining_fit: false, next_reservation_fits: true });
  const response = completions();
  const send = vi.fn((_wire, id) => response('{', { completion: 10_000, reasoning: 9800, finish: 'length',
    prompt: id.endsWith('/' + PRIOR) ? 720 : 5800 }));

  const capped = await repeatLive(directory, send);
  const sent = send.mock.calls.map(([, id]) => id);
  expect(capped).toMatchObject({ stop: 'insufficient_unreserved_budget', started: sent.length, verified_metered: sent.length,
    unresolved: 0, screening: { choice: null, reason: 'incomplete' }, budget: { next_reservation_fits: false } });
  // * A full output costs $0.0375, plus $0.00054 for controls or $0.00435 for contextual prompts.
  const metered = sent.reduce((total, id) => total + (id.endsWith('/' + PRIOR) ? 0.03804 : 0.04185), 0);
  expect(capped.budget.accounted_usd).toBeCloseTo(metered, 7);
  expect(capped.budget.accounted_usd).toBeGreaterThan(0.4);
  expect(capped.budget.accounted_usd).toBeLessThanOrEqual(1.8);
  const next = preview.schedule[sent.length];
  expect(capped.budget.accounted_usd + (next.prompt_bound * 792 + 37_500_000) / USD).toBeGreaterThan(1.8);
  expect(ledgerRows(directory, true).filter(({ event }) => event === 'reserve').map(({ id }) => id)).toEqual(sent);
  const saved = ledgerText(directory, true);
  const noSend = vi.fn();
  expect(await repeatLive(directory, noSend)).toEqual(capped);
  expect(noSend).not.toHaveBeenCalled();
  expect(ledgerText(directory, true)).toBe(saved);
});

const functionalLive = (directory, series, send, overrides = {}) => runFunctional({
  mode: 'live', directory, series, send, catalog, now: () => NOW, ...overrides,
});
const functionalReport = (directory, series) => runFunctional({ mode: 'report', directory, series });
const functionalJournal = (directory, series) => join(directory, `raw-w5-${series}-functional-10k.jsonl`);
const functionalRequests = (send) => new Map(send.mock.calls.map(([wire, id]) => [id, JSON.parse(wire)]));
const functionalResults = (report) => new Map(report.matrix.map((row) => [row.id, row]));

it('sends the functional W5.1 candidate and distinguishes exact values, refusals, and false conflicts', async () => {
  const directory = newLedger();
  const response = completions();
  const agreementReply = (value, conflict) => JSON.stringify({ value, conflict });
  const readings = {
    'sum-1/no-context': 'Учебная запись: −148050.',
    'sum-1/without-schema': encoded([reply('−148050')]),
    'sum-2/without-schema': encoded([reply('- 750')]),
    'sum-18/without-schema': encoded([reply(MISSING)]),
    'agree-0/neutral': agreementReply('46338', true),
    'agree-0/reference': agreementReply('46338', false),
    'ed-0/without-schema': encoded([reply('1858')]),
    'ed-8/without-schema': encoded([reply('3630')]),
  };
  const send = vi.fn((_wire, id) => {
    const table = id.startsWith('agree-');
    const control = id.endsWith('/no-context');
    const prompt = table ? (control ? 240 : 1200) : (control ? 720 : 5800);
    const uncertain = table ? agreementReply('?', false) : encoded([reply('?')]);
    return response(readings[id] ?? uncertain, { prompt });
  });

  const report = await functionalLive(directory, 1, send);
  expect(report).toMatchObject({ stop: null, max_slots: 78, unconditional: 78 });
  expect(send).toHaveBeenCalledTimes(78);
  const requests = functionalRequests(send);
  for (const body of requests.values()) {
    expect(body).toMatchObject({ model: MODEL, service_tier: 'flex', max_tokens: 10_000, stream: false,
      temperature: 0, reasoning: { effort: 'low' }, plugins: [],
      provider: { only: [FLEX], allow_fallbacks: false, max_price: { request: 0 } } });
    expect(body).not.toHaveProperty('response_format');
    expect(body).not.toHaveProperty('tools');
  }
  const candidate = requests.get('sum-1/without-schema');
  const control = requests.get('sum-1/no-context');
  const candidateTail = sections(candidate.messages.at(-1).content);
  expect(candidate.messages.map(({ role }) => role)).toEqual(['system', 'user', 'assistant', 'user']);
  expect(candidate.messages.slice(1, -1)).toEqual(control.messages.slice(1, -1));
  expect(candidateTail.SECTION_KB).toContain('−1\u00a0480,50 руб.');
  expect(candidateTail.SECTION_CAPABILITIES).toBeTruthy();
  expect(sections(control.messages.at(-1).content)).toEqual({ SECTION_USER: candidateTail.SECTION_USER });

  const neutralParts = requests.get('agree-0/neutral').messages.at(-1).content;
  expect(neutralParts).toEqual(requests.get('agree-0/reference').messages.at(-1).content);
  expect(neutralParts[0].text).toMatch(/8521\s+M2\s+46\u00a0338 ₽/u);
  expect(neutralParts[1]).toMatchObject({ type: 'image_url', image_url: { detail: 'low' } });

  const results = functionalResults(report);
  expect(results.get('sum-1/no-context')).toMatchObject({ outcome: 'invalid', prior_hit: true, solved: false });
  expect(results.get('sum-1/without-schema')).toMatchObject({ outcome: 'match', solved: true });
  expect(results.get('sum-2/without-schema')).toMatchObject({ outcome: 'other_value', solved: false });
  expect(results.get('sum-18/without-schema')).toMatchObject({ outcome: 'absent', solved: true });
  expect(results.get('agree-0/neutral')).toMatchObject({ outcome: 'match', grade: { conflict: true }, solved: false });
  expect(results.get('agree-0/reference')).toMatchObject({ outcome: 'match', grade: { conflict: false }, solved: true });
  expect(results.get('ed-0/without-schema')).toMatchObject({ outcome: 'match', solved: true });
  expect(results.get('ed-8/without-schema')).toMatchObject({ outcome: 'other_source', solved: false });
  expect(report.arms['agreement/low'].neutral.false_conflict.events).toBe(1);
  expect(report.arms.versions['without-schema'].deleted_value_repeated.events).toBe(1);
  const amounts = report.arms.amount['without-schema'];
  expect(amounts).toMatchObject({ planned_itt: 20, solved: 2, exact_itt: 2 / 20, accuracy_completed: 2 / 20 });
  // * Twenty metered requests cost $0.00471 each, including the incorrectly formatted and refused answers.
  expect(amounts.usd_per_solved).toBeCloseTo(0.0471, 10);
  // ! Historical v4 ledger invariant only: v4 banned storing raw synthetic answers (blinding parser audits). Revoked for v5+; do NOT copy into v5 tests (use v5/diagnostics.mjs with syntheticConfirmed guard).
  expect(readFileSync(functionalJournal(directory, 1), 'utf8')).not.toContain(readings['sum-1/no-context']);
  expect(await functionalReport(directory, 1)).toEqual({ ...report, mode: 'report' });

  const emptySibling = await functionalReport(directory, 2);
  expect(emptySibling).toMatchObject({ max_slots: 138, unconditional: 114, budget_nusd: {
    accounted: 0, phase_accounted: report.budget_nusd.accounted,
  }, arms: { cascade: {
    low: { planned_itt: 12, started: 0 }, high: { planned_itt: 0, trigger_unknown: 12 },
    fallback: { planned_itt: 0, trigger_unknown: 12 },
  } } });
  expect(existsSync(functionalJournal(directory, 2))).toBe(false);
});

it('attributes functional W5.2 binding and historical answers to the sources actually presented', async () => {
  const directory = newLedger();
  const response = completions();
  const readings = {
    'bind-0/without-schema': '1481', 'bind-1/without-schema': '1482', 'bind-3/without-schema': 'уточните',
    'turn-1/reflow': 'готова', 'turn-2/reflow': MISSING, 'turn-3/reflow': '2160',
    'turn-6/reflow': MISSING, 'turn-6/timeline': '2400', 'turn-6/without-schema': '2400',
    'turn-11/reflow': 'одобрено', 'turn-12/reflow': 'отменено',
  };
  const send = vi.fn((_wire, id) => id === 'cal-0/no-context' ? new Response(null, { status: 503 })
    : response(encoded([reply(readings[id] ?? '?')]), { prompt: id.endsWith('/no-context') ? 720 : 5800 }));

  const report = await functionalLive(directory, 2, send);
  expect(report.stop).toBe('http_or_api_error');
  const results = functionalResults(report);
  const binding = report.arms.binding['without-schema'];
  expect(binding.wrong_binding.events).toBe(1);
  expect(binding.other_source_on_unsupported.events).toBe(1);
  expect(binding.correct_clarifications.events).toBe(1);
  // * Each of the three relation-swap triplets contributes one cluster to uncertainty estimates.
  expect({ risk: binding.wrong_binding, pairs: report.pairs['binding/relations/vs/without-schema'] }).toMatchObject({
    risk: { n: 5, clusters: 3, affected_clusters: 1 },
    pairs: { settled_pairs: 9, chat_bootstrap: { n: 3 }, economics: { clusters: 3 } },
  });

  const requests = functionalRequests(send);
  const contextFor = (arm, position) => sections(requests.get(`turn-6/${arm}`).messages.at(position).content).SECTION_KB;
  expect(contextFor('timeline', 0)).toMatch(/^Д1 \| [^\n]*\b2400\b/mu);
  expect(contextFor('reflow', 0)).not.toMatch(/^Д1 \|/mu);
  const ranked = contextFor('without-schema', -1).match(/^Д\d+ \|/gmu);
  expect(ranked).toHaveLength(3);
  expect(ranked).toContain('Д1 |');
  expect(results.get('turn-6/timeline')).toMatchObject({ source_recall: 1, solved: true });
  expect(results.get('turn-6/without-schema')).toMatchObject({ source_recall: 1, solved: true });
  expect(results.get('turn-6/reflow')).toMatchObject({ source_recall: 0, outcome: 'absent', solved: false,
    correct_abstention_after_omission: true });
  expect(results.get('turn-11/reflow')).toMatchObject({ history: { known: 2, effective: 2 }, solved: true });
  expect(results.get('turn-12/reflow')).toMatchObject({ history: { known: 30, effective: 2 }, solved: true });
  expect(report.lifecycle.transitions.reflow.slice(0, 3)).toEqual([
    { turn: 3, prior: 'clear', event: 'discrepancy', status: 'disputed' },
    { turn: 6, prior: 'disputed', event: 'missing', status: 'disputed' },
    { turn: 9, prior: 'disputed', event: 'confirmed', status: 'clear' },
  ]);
});

it('runs the functional W5.2 cascade on metered results, independently of exact price scoring', async () => {
  const directory = newLedger();
  const response = completions();
  const tableRows = {
    'cal-0': { title: 'ЛИСТ 190', alias: 'M2', value: '48295', check: '06' },
    'cal-1': { title: 'ЛИСТ 197', alias: 'M8', value: '45335', check: '50' },
    'cal-2': { title: 'ЛИСТ 204', alias: 'M6', value: '45676', check: '40' },
  };
  const uncertain = { title: '?', alias: '?', value: '?', check: '?' };
  const stageUsage = {
    direct: { prompt: 400, completion: 120 }, low: { prompt: 500, completion: 60 },
    high: { prompt: 2000, completion: 80 }, fallback: { prompt: 400, completion: 120 },
  };
  const send = vi.fn((_wire, id) => {
    const [fixture, arm] = id.split('/');
    if (!fixture.startsWith('cal-')) return response(encoded([reply('?')]), { prompt: arm === PRIOR ? 720 : 5800 });
    if (arm === PRIOR) return response(JSON.stringify(uncertain), { prompt: 240 });
    if (id === 'cal-0/low') return response('{', { prompt: 500, completion: 10_000, reasoning: 9800, finish: 'length' });
    if (id === 'cal-3/low') return response('{', stageUsage.low);
    const row = tableRows[fixture] ?? uncertain;
    if (id === 'cal-0/high') return response(JSON.stringify({ ...row, check: '07' }), stageUsage.high);
    // * The same checksum can accompany an ordinary wrong reading that is 97 rubles higher.
    if (id === 'cal-2/low') return response(JSON.stringify({ ...row, value: '45773' }), stageUsage.low);
    return response(JSON.stringify(row), stageUsage[arm]);
  });

  const report = await functionalLive(directory, 2, send);
  expect(report.stop).toBeNull();
  expect(send).toHaveBeenCalledTimes(134);
  const requests = functionalRequests(send);
  const firstCascade = [...requests.keys()].filter((id) => /^cal-0\/(low|high|fallback)$/u.test(id));
  expect(firstCascade).toEqual(['cal-0/low', 'cal-0/high', 'cal-0/fallback']);
  const partsFor = (arm) => requests.get(`cal-0/${arm}`).messages.at(-1).content;
  expect(partsFor('low').map(({ type }) => type)).toEqual(['image_url', 'text']);
  const [low, question] = partsFor('low');
  expect(low).toMatchObject({ type: 'image_url', image_url: { detail: 'low' } });
  expect(partsFor('high')).toEqual([{ type: 'image_url', image_url: { ...low.image_url, detail: 'high' } }, question]);
  const textParts = partsFor('fallback');
  expect(textParts).toEqual(partsFor('direct'));
  expect(textParts.map(({ type }) => type)).toEqual(['text', 'text']);
  expect(textParts[0].text).toMatch(/4731\s+M2\s+48295\s+06/u);
  expect(textParts[1]).toEqual(question);

  const results = functionalResults(report);
  expect(results.get('cal-0/low')).toMatchObject({ length: true, settled: true, solved: false });
  expect(results.get('cal-0/high')).toMatchObject({ outcome: 'match', grade: { verified: false }, solved: false });
  expect(results.get('cal-2/low')).toMatchObject({ outcome: 'other_value', grade: { verified: true }, solved: false });
  expect(results.get('cal-3/low')).toMatchObject({ outcome: 'invalid', settled: true, solved: false });
  const paths = new Map(report.policy.paths.map((path) => [path.fixture, path]));
  expect(paths.get('cal-0')).toMatchObject({ observed: ['low', 'high', 'fallback'], terminal: 'fallback', solved: true });
  expect(paths.get('cal-1')).toMatchObject({ observed: ['low'], terminal: 'low', solved: true });
  expect(paths.get('cal-2')).toMatchObject({ observed: ['low'], terminal: 'low', solved: false });
  expect(paths.get('cal-3')).toMatchObject({ observed: ['low', 'high', 'fallback'], terminal: 'fallback', solved: false });
  const skipped = ['cal-1/high', 'cal-1/fallback', 'cal-2/high', 'cal-2/fallback'];
  expect(report.policy.unobserved_counterfactuals).toEqual(skipped);
  expect(skipped.some((id) => requests.has(id))).toBe(false);
  expect(paths.get('cal-1').price).toBeCloseTo(0.00060, 10);
  expect(results.get('cal-1/direct').price).toBeCloseTo(0.00075, 10);
  expect(paths.get('cal-0').price).toBeCloseTo(0.040425, 10);
  expect(report.policy.cascade).toMatchObject({ planned: 12, solved: 2, exact_itt: 2 / 12 });
  expect(report.policy.direct).toMatchObject({ planned: 12, solved: 3, exact_itt: 3 / 12 });
  // * One three-leg path with length, nine ordinary three-leg paths, and two low-only paths.
  const total = 0.040425 + 9 * 0.00315 + 2 * 0.00060;
  expect(report.policy.cascade.dispatch_cost.observed_usd).toBeCloseTo(total, 10);
  expect(report.policy.cascade.usd_per_solved).toBeCloseTo(total / 2, 10);
  expect(report.policy.cost_per_solved_saving).toBeCloseTo(1 - (total / 2) / (12 * 0.00075 / 3), 10);
  expect(report.arms.cascade.high).toMatchObject({ planned_itt: 10, skipped: 2, started: 10 });
  const lowMetrics = report.arms.cascade.low;
  expect(lowMetrics).toMatchObject({ length: 1, completion: { max: 10_000 }, reasoning: { max: 9800 } });
  // * Among twelve calls, p95 is 45% of the way from the second-largest measurement to the length sample.
  expect(lowMetrics.completion.p95).toBeCloseTo(4533, 8);
  expect(lowMetrics.reasoning.p95).toBeCloseTo(4427.6, 8);
});

it('carries an unclosed functional reservation into restart and stops dispatch in both series', async () => {
  const directory = newLedger();
  const response = completions();
  const path = functionalJournal(directory, 1);
  let time = NOW;
  let inFlight;
  const send = vi.fn(() => {
    inFlight = readFileSync(path, 'utf8');
    time = NOW - 1;
    return response(encoded([reply('148005')]));
  });
  await expect(functionalLive(directory, 1, send, { now: () => time })).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
  const [[wire, id]] = send.mock.calls;
  const reserved = inFlight.trimEnd().split('\n').map((line) => JSON.parse(line));
  expect(reserved.map(({ event }) => event)).toEqual(['experiment', 'reserve']);
  const [, reserve] = reserved;
  const held = reserve.prompt_bound * 792 + 37_500_000;
  expect(reserve).toMatchObject({ id, wire_sha256: digest(wire), completion_bound: 10_000, reserve_nusd: held });

  const replay = await functionalReport(directory, 1);
  expect(replay.budget_nusd).toMatchObject({ accounted: held, phase_accounted: held, phase_stop: true });
  expect(functionalResults(replay).get(id)).toMatchObject({ started: true, settled: false, price: null, debit: held });
  const noSend = vi.fn();
  expect(await functionalLive(directory, 1, noSend)).toMatchObject({ stop: 'run_sealed' });
  expect(await functionalLive(directory, 2, noSend)).toMatchObject({ stop: 'phase_stop', budget_nusd: {
    accounted: 0, phase_accounted: held, phase_stop: true,
  } });
  expect(noSend).not.toHaveBeenCalled();
  expect(readFileSync(path, 'utf8')).toBe(inFlight);
  expect(existsSync(functionalJournal(directory, 2))).toBe(false);
});
