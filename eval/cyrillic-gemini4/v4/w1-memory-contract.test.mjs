import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runW1 } from './w1-runner.mjs';

const HYDROGEN = 'google/gemini-4-hydrogen';
const JOURNAL = 'raw-w1-1.jsonl';
const folders = [];

afterAll(() => {
  for (const folder of folders) {
    rmSync(join(folder, JOURNAL), { force: true });
    rmdirSync(folder);
  }
});

function newExperiment() {
  const folder = mkdtempSync(join(tmpdir(), 'pxpipe-w1-memory-'));
  folders.push(folder);
  let time = 1_000_000;
  return {
    folder,
    wave: 'w1.1',
    journalPath: join(folder, JOURNAL),
    now: () => time,
    elapse: (ms) => { time += ms; },
  };
}

// * The four known answers are read from the tariff-to-condition assignments of the two synthetic relation triples.
const tariffAnswers = new Map([
  ['r1.1', '1870'], ['r1.2', '1879'], ['r2.1', '2468'], ['r2.2', '2460'],
]);
const missingTariffs = new Set(['r1.3', 'r2.3']);
const promptSamples = { text: 7500, text_fs: 7700, bm25: 400, compact: 850, g4t: 900, g3r_fs: 2800 };

// * Uses the normalized OpenRouter shape of research-contract.test.mjs and the Hydrogen rates in report W0.1.
function completion(arm, {
  answer = null, content = JSON.stringify({ answer }), finish = 'stop', outputTokens = 12, cachedTokens = 0,
} = {}) {
  const promptTokens = promptSamples[arm] ?? (arm.endsWith('_fs') || arm === 'g4t_minus' ? 1300 : 160);
  const cacheRead = cachedTokens ?? 0;
  const cost = ((promptTokens - cacheRead) * 0.75 + cacheRead * 0.0375 + outputTokens * 3.75) / 1_000_000;
  return Response.json({
    model: HYDROGEN,
    provider: 'Google AI Studio',
    service_tier: 'flex',
    choices: [{ message: { role: 'assistant', content }, finish_reason: finish }],
    usage: {
      prompt_tokens: promptTokens,
      prompt_tokens_details: { cached_tokens: cachedTokens ?? undefined, cache_write_tokens: 0 },
      completion_tokens: outputTokens,
      completion_tokens_details: { reasoning_tokens: 4 },
      cost,
    },
  });
}

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const rubles = (text) => [...text.matchAll(/(\d+)\s*₽/gu)].map((match) => match[1]);

function captureWire(wire) {
  const body = JSON.parse(wire);
  const parts = body.messages.find((message) => message.role === 'user').content;
  const texts = parts.filter((part) => part.type === 'text').map((part) => part.text);
  const images = parts.filter((part) => part.type === 'image_url').map(({ image_url: { url, detail } }) => {
    const [mime, encoded] = url.split(',');
    const bytes = Buffer.from(encoded, 'base64');
    return { mime, detail, signature: bytes.toString('hex', 0, 8), codec: bytes.toString('ascii', 12, 16), hash: sha256(bytes) };
  });
  return {
    prefix: body.messages[0].content,
    question: texts.pop(), texts, images, maxTokens: body.max_tokens,
    sha256: sha256(wire), bytes: Buffer.byteLength(wire),
  };
}

describe('W1.1 causal matrix', () => {
  const dispatched = new Map();
  let experiment;
  let summary;
  let sendCount = 0;

  // * Setup renders the full archive matrix and flushes each dispatch to the local journal.
  beforeAll(async () => {
    experiment = newExperiment();
    const send = async (wire, id) => {
      const packet = captureWire(wire);
      dispatched.set(id, packet);
      sendCount++;
      experiment.elapse(25);
      const [fixture, arm] = id.split('/');
      if (id === 'p1/no_context') return completion(arm, { answer: 'береговой смотритель' });
      if (id === 'p1/bm25') {
        return completion(arm, { content: '{"answer":', finish: 'length', outputTokens: packet.maxTokens });
      }
      if (id === 'p2/bm25') return completion(arm, { content: '{"answer":' });
      if (arm === 'g4t_fs' && tariffAnswers.has(fixture)) return completion(arm, { answer: tariffAnswers.get(fixture) });
      if (arm === 'wrong_fs' && missingTariffs.has(fixture)) return completion(arm, { answer: '999' });
      return completion(arm);
    };
    summary = await runW1({ ...experiment, mode: 'live', send });
  }, 30_000);

  it('delivers the paired carriers and factsheet interventions with independent cold prefixes', () => {
    expect(summary.stop).toBeNull();
    expect(sendCount).toBe(288);
    expect(dispatched.size).toBe(288);
    const packetsByFixture = Map.groupBy(dispatched.entries(), ([id]) => id.split('/')[0]);
    expect(packetsByFixture.size).toBe(24);
    expect(new Set([...dispatched.values()].map((packet) => packet.prefix)).size).toBe(288);

    const fixtureArms = new Map();
    for (const [fixture, entries] of packetsByFixture) {
      expect(entries).toHaveLength(12);
      const arms = Object.fromEntries(entries.map(([id, packet]) => [id.split('/')[1], packet]));
      fixtureArms.set(fixture, arms);
      expect(new Set(entries.map(([, packet]) => packet.question)).size).toBe(1);
      expect(arms.no_context).toMatchObject({ texts: [], images: [] });
      expect(arms.fs.images).toEqual([]);
      expect(arms.fs.texts).toHaveLength(1);
      expect(arms.text).toMatchObject({ images: [] });
      expect(arms.text.texts).toHaveLength(1);
      expect(arms.text_fs).toMatchObject({ texts: [...arms.text.texts, ...arms.fs.texts], images: [] });
      for (const arm of ['blank_fs', 'wrong_fs', 'g4t_fs', 'g3r_fs']) {
        expect(arms[arm].texts).toEqual(arms.fs.texts);
        expect(arms[arm].images.length).toBeGreaterThan(0);
      }
      expect(arms.g4t.texts).toEqual([]);
      expect(arms.g4t.images).toEqual(arms.g4t_fs.images);
      expect(arms.g4t_minus.images).toEqual(arms.g4t_fs.images);
      expect(arms.g4t_fs.images.length).toBeGreaterThanOrEqual(3);
      for (const arm of ['g4t_fs', 'wrong_fs', 'blank_fs']) {
        expect(arms[arm].images).toHaveLength(arms.g4t.images.length);
        for (const image of arms[arm].images) {
          expect(image).toMatchObject({ mime: 'data:image/png;base64', detail: 'low', signature: '89504e470d0a1a0a' });
        }
      }
      expect(arms.blank_fs.images).not.toEqual(arms.g4t_fs.images);
      expect(new Set(arms.blank_fs.images.map((image) => image.hash)).size).toBe(1);
      for (const image of arms.g3r_fs.images) {
        expect(image).toMatchObject({ mime: 'data:image/webp;base64', codec: 'VP8L' });
      }
      const chunks = arms.bm25.texts.join('\n\n').split('\n\n');
      expect(new Set(chunks).size).toBe(3);
      expect(arms.text.texts[0].split('\n\n')).toEqual(expect.arrayContaining(chunks));
      expect(arms.bm25.images).toEqual([]);
      expect(arms.compact.images).toEqual([]);
      const compactLength = arms.compact.texts.join('').length;
      expect(compactLength).toBeGreaterThan(0);
      expect(compactLength).toBeLessThan(arms.text.texts[0].length);
    }

    const relationTriples = Map.groupBy([...fixtureArms].filter(([id]) => id.includes('.')), ([id]) => id.split('.')[0]);
    expect(relationTriples.size).toBe(4);
    for (const triple of relationTriples.values()) {
      expect(triple).toHaveLength(3);
      const amounts = rubles(triple[0][1].text.texts[0]);
      expect(new Set(amounts).size).toBe(3);
      for (const [id, arms] of triple) {
        expect(rubles(arms.fs.texts[0])).toEqual(amounts);
        const possibleWrong = triple.filter(([other]) => other !== id).map(([, other]) => other.g4t_fs.images);
        expect(possibleWrong).toContainEqual(arms.wrong_fs.images);
        const remaining = rubles(arms.g4t_minus.texts.join(' '));
        expect(remaining).toHaveLength(2);
        expect(new Set(remaining).size).toBe(2);
        expect(amounts).toEqual(expect.arrayContaining(remaining));
        if (tariffAnswers.has(id)) {
          expect(remaining).toEqual(amounts.filter((amount) => amount !== tariffAnswers.get(id)));
        }
      }
    }

    // * In the reciprocal ledger pair, the wrong archive for the unanswerable second ledger contains no second-ledger cranberry color.
    const firstLedger = fixtureArms.get('p1');
    expect(fixtureArms.get('p2').wrong_fs.images).toEqual(firstLedger.g4t_fs.images);
    expect(firstLedger.text.texts[0]).not.toMatch(/втор\p{L}*\s+журнал[^.\n]*сухой\s+клюквы/iu);
  });

  it('keeps failures and no-context hits in ITT and screens correlated gains as archive clusters after ledger reload', async () => {
    const saved = readFileSync(experiment.journalPath, 'utf8');
    const rows = saved.trimEnd().split('\n').map((line) => JSON.parse(line));
    const reservations = rows.filter((row) => row.event === 'reserve');
    expect(reservations).toHaveLength(288);
    for (const reservation of reservations) {
      const packet = dispatched.get(reservation.id);
      expect(reservation).toMatchObject({ wire_sha256: packet.sha256, wire_bytes: packet.bytes });
    }
    expect(reservations.reduce((total, row) => total + row.reserve_nusd, 0)).toBeGreaterThan(950_000_000);
    const reloaded = await runW1({ ...experiment, mode: 'report' });
    expect(readFileSync(experiment.journalPath, 'utf8')).toBe(saved);
    expect(reloaded.decision_w1_1).toEqual(summary.decision_w1_1);
    expect(reloaded.budget).toMatchObject({ wave_limit_usd: 0.95, known_prices: 288, missing_prices: 0 });
    const truncatedTokens = dispatched.get('p1/bm25').maxTokens;
    // * The twelve metered input samples total 25,670 tokens per document; all but the truncated output use 12 tokens.
    const billedUsd = (24 * 25_670 * 0.75 + (287 * 12 + truncatedTokens) * 3.75) / 1_000_000;
    expect(reloaded.budget.observed_usd).toBeCloseTo(billedUsd, 11);
    expect(reloaded.budget.wave_accounted_usd).toBeCloseTo(billedUsd, 6);
    expect(reloaded.budget.wave_accounted_usd).toBeLessThanOrEqual(0.95);
    const otherWave = await runW1({
      wave: 'w1.0', mode: 'report', journalPath: join(experiment.folder, 'raw-w1-0.jsonl'),
    });
    expect(otherWave.budget).toMatchObject({
      wave_accounted_usd: 0, phase_accounted_usd: reloaded.budget.wave_accounted_usd, reserved_w64_usd: 0.30,
    });

    const bm25 = reloaded.arms.bm25;
    expect(bm25).toMatchObject({
      dispatched: 24, completed: 23, solved: 9, invalid_answers: 1,
      exact_itt_planned: 9 / 24, accuracy_completed: 9 / 23, state_counts: { truncated: 1 },
    });
    const truncatedCost = (400 * 0.75 + truncatedTokens * 3.75) / 1_000_000;
    expect(bm25.usd_per_solved).toBeCloseTo((23 * 0.000345 + truncatedCost) / 9, 11);
    const pixel = reloaded.paired.find((contrast) => contrast.first === 'g4t_fs' && contrast.second === 'wrong_fs');
    expect(pixel).toMatchObject({
      complete_verified_cold: true, paired_dispatched: 24, independent_clusters: 10,
      gained: expect.arrayContaining([...tariffAnswers.keys(), ...missingTariffs]), lost: [],
      descriptive_document_mcnemar_two_sided_p: 1 / 32,
      independent_cluster_superiority_p: 1 / 4,
    });
    expect(pixel.descriptive_document_bounds.difference).toBeCloseTo(6 / 24, 12);
    expect(pixel.gained).toHaveLength(6);
    expect(reloaded.decision_w1_1).toMatchObject({
      pixel_screen_kill: true, screen: 'NO-GO', section6_confirmation: 'INCONCLUSIVE',
      causal_evidence_qualification: 'POSSIBLE_LANGUAGE_PRIOR',
      answerable_no_context: { planned: 14, dispatched: 14, verified_itt_exact: 1, returned_exact_fixtures: ['p1'] },
    });
  });
});

it('closes the pilot on verified cheaper BM25 even when pixel causality passes and compact has unknown or warm samples', async () => {
  const experiment = newExperiment();
  const send = async (_wire, id) => {
    const [fixture, arm] = id.split('/');
    if (arm === 'wrong_fs') return completion(arm, { answer: '0' });
    if (arm === 'bm25' && tariffAnswers.has(fixture)) return completion(arm, { answer: tariffAnswers.get(fixture) });
    if (id === 'p1/compact') return completion(arm, { cachedTokens: 64 });
    if (id === 'p2/compact') return completion(arm, { cachedTokens: null });
    return completion(arm);
  };
  const summary = await runW1({ ...experiment, mode: 'live', send });
  expect(summary.stop).toBeNull();
  expect(summary.arms.bm25).toMatchObject({ solved: 14, verified_cold: 24 });
  expect(summary.arms.g4t_fs.solved).toBe(10);
  expect(summary.arms.bm25.usd_per_solved).toBeCloseTo(24 * 0.000345 / 14, 11);
  expect(summary.arms.g4t_fs.usd_per_solved).toBeCloseTo(24 * 0.00102 / 10, 11);
  expect(summary.arms.compact).toMatchObject({ verified_cold: 22, cache_hits: 1, unknown_cache: 1 });
  expect(summary.decision_w1_1).toMatchObject({
    pixel_screen_kill: false, screen: 'NO-GO', section6_confirmation: 'INCONCLUSIVE',
    economically_dominant_text: expect.arrayContaining([
      expect.objectContaining({ text_arm: 'bm25', noninferior_with_bounds: true, saving_with_bounds: true, established: true }),
      expect.objectContaining({ text_arm: 'compact', established: null }),
    ]),
  });
});
