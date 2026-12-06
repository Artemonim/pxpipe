import { mkdtempSync, readFileSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { runW1 } from './w1-runner.mjs';

const MODEL = 'google/gemini-4-hydrogen';
const DYNAMIC_SCHEMA = 'Dynamic-TopK+schema';
const BM25 = 'Text-BM25-top3';
const ANCHORED = 'Text-C2-anchor';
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
function completion(body, id) {
  const [group, fixture, arm] = id.split('/');
  const truncated = id === `s2/q03-literal/${BM25}`;
  const cached = arm === DYNAMIC_SCHEMA && fixture === 'r02' ? 4096 : 0;
  const missingCache = arm === DYNAMIC_SCHEMA && fixture === 'r03';
  const prompt = group === 'memory' && arm === 'Text-full' ? 1000 : (promptByArm[arm] ?? 5000);
  const output = truncated ? body.max_tokens : 20;
  const value = group === 's2' ? { answer: priceAnswer(fixture, arm) } : { actions: actions(group, fixture, arm) };
  return Response.json({
    model: MODEL, provider: 'Google AI Studio', service_tier: 'flex',
    choices: [{ message: { role: 'assistant', content: truncated ? '{' : JSON.stringify(value) },
      finish_reason: truncated ? 'length' : 'stop' }],
    usage: {
      prompt_tokens: prompt,
      prompt_tokens_details: { cached_tokens: missingCache ? undefined : cached, cache_write_tokens: 0 },
      completion_tokens: output,
      completion_tokens_details: { reasoning_tokens: 8 },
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
const packets = new Map();
let folder;
let journalPath;
let run;
let report;
let reserves;
let scores;
let sendCount = 0;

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
  const events = readFileSync(journalPath, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
  reserves = new Map(events.filter((row) => row.event === 'reserve').map((row) => [row.id, row]));
  scores = new Map(events.filter((row) => row.event === 'result').map((row) => [row.id, row.score]));
  report = await runW1({ wave: 'w1.3', mode: 'report', journalPath });
});

afterAll(() => {
  rmSync(journalPath, { force: true });
  rmdirSync(folder);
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
