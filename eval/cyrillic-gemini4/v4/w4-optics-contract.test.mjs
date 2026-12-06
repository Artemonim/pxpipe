import { mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { expect, it, onTestFinished, vi } from 'vitest';
import { runW1 } from './w1-runner.mjs';
import { CONFIRM } from './w4-optics-confirm-plan.mjs';
import { FIXTURES, SEEDS } from './w4-optics-plan.mjs';
import { runOptics } from './w4-optics-runner.mjs';

const MODEL = 'google/gemini-4-hydrogen';
const ROUTES = { flex: 'google-ai-studio/flex', default: 'google-ai-studio' };
const NOW = 1_796_500_000_000;
const OPTICS_JOURNAL = 'raw-w4-optics.jsonl';
const EMPTY_CARD = ['', '', '', ''];
const INVALID_BODY_MARKER = 'synthetic-optics-unexpected-field';
const snapshot = JSON.parse(readFileSync(new URL('../results/metadata.json', import.meta.url), 'utf8'));
const catalogData = snapshot.models.find(({ model }) => model === MODEL).endpoints;

function newDirectory() {
  const directory = mkdtempSync(join(tmpdir(), 'pxpipe-w4-optics-contract-'));
  onTestFinished(() => {
    for (const entry of readdirSync(directory)) unlinkSync(join(directory, entry));
    rmdirSync(directory);
  });
  return directory;
}

const journalText = (directory) => readFileSync(join(directory, OPTICS_JOURNAL), 'utf8');
const journalRows = (directory) => journalText(directory).trimEnd().split('\n').map((line) => JSON.parse(line));
const live = (directory, tier, send) => runOptics({
  directory, mode: `live-${tier}`, send, catalog: () => ({ data: structuredClone(catalogData) }), now: () => NOW,
});
const parts = (body) => body.messages.flatMap(({ content }) => content);
const images = (body) => parts(body).filter((part) => part.type === 'image_url').map((part) => part.image_url);
const text = (body) => parts(body).filter((part) => part.type === 'text').map((part) => part.text).join('\n');

function cellInput(id) {
  const [tier, seed, arm, disclosure] = id.split('/');
  return { tier, seed, arm, disclosure, gold: FIXTURES[SEEDS.indexOf(seed)] };
}

// * Use the captured catalog prices and the metering shape from prior W4 observations.
function studioResponses() {
  let serial = 0;
  return (body, rows, {
    finish = 'stop', completion = 64, reasoning = 24, content = JSON.stringify({ rows }),
  } = {}) => {
    const tier = body.service_tier;
    const { pricing } = catalogData.endpoints.find(({ tag }) => tag === ROUTES[tier]);
    const prompt = images(body).length ? 900 : 240;
    return Response.json({
      id: `gen-${NOW}-optics${++serial}`, model: MODEL, provider: 'Google AI Studio', service_tier: tier,
      choices: [{ finish_reason: finish, message: { role: 'assistant', content } }],
      usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion,
        prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: reasoning },
        cost: prompt * Number(pricing.prompt) + completion * Number(pricing.completion) },
    });
  };
}

function expectFontMapping(body, cyrillicFont) {
  const clauses = text(body).split(/[.!?;\n]/u);
  expect(clauses.some((clause) => /латиниц/iu.test(clause) && clause.includes('JetBrains Mono'))).toBe(true);
  expect(clauses.some((clause) => /кириллиц/iu.test(clause) && clause.includes(cyrillicFont))).toBe(true);
}

async function decodeCard(part) {
  const png = Buffer.from(part.url.split(',')[1], 'base64');
  const bitmap = await loadImage(png);
  const context = createCanvas(bitmap.width, bitmap.height).getContext('2d');
  context.drawImage(bitmap, 0, 0);
  const pixels = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
  expect(pixels.every((value, index) => index % 4 !== 0
    || (value === pixels[index + 1] && value === pixels[index + 2]))).toBe(true);
  return context;
}

it('sends the matched font and disclosure matrix, with the default pair on explicit request', async () => {
  const directory = newDirectory();
  const respond = studioResponses();
  const posts = [];
  const send = (wire, id) => {
    const body = JSON.parse(wire);
    const cell = cellInput(id);
    posts.push({ ...cell, body });
    return respond(body, cell.arm === 'no-context' ? EMPTY_CARD : cell.gold);
  };

  const flex = await live(directory, 'flex', send);
  expect(flex).toMatchObject({ stop: null, tiers: { flex: { started: 21, metered: 21 }, default: { started: 0 } } });
  expect(posts).toHaveLength(21);
  expect(posts.every(({ tier }) => tier === 'flex')).toBe(true);

  for (const fixture of Map.groupBy(posts, ({ seed }) => seed).values()) {
    expect(fixture).toHaveLength(7);
    const control = fixture.find(({ arm }) => arm === 'no-context').body;
    expect(images(control)).toHaveLength(0);
    expect(text(control)).not.toMatch(/JetBrains Mono|PT Serif Caption/u);
    for (const row of fixture[0].gold) expect(text(control)).not.toContain(row);
    for (const arm of ['shared', 'split']) {
      const select = (condition) => fixture.find((post) => post.arm === arm && post.disclosure === condition).body;
      const unprompted = select('none');
      const stated = select('text');
      const illustrated = select('alphabet');
      expect(text(unprompted)).not.toMatch(/JetBrains Mono|PT Serif Caption/u);
      expectFontMapping(stated, arm === 'shared' ? 'JetBrains Mono' : 'PT Serif Caption');
      const target = images(unprompted);
      expect(target).toHaveLength(1);
      expect(images(stated)).toEqual(target);
      expect(images(illustrated)).toHaveLength(2);
      expect(images(illustrated).at(-1)).toEqual(target[0]);
      expect(images(illustrated)[0]).not.toEqual(target[0]);
    }
  }
  expect(new Set(posts.map(({ seed }) => seed)).size).toBe(3);

  const first = posts.find(({ arm, disclosure }) => arm === 'shared' && disclosure === 'none');
  const paired = posts.find(({ seed, arm, disclosure }) => seed === first.seed && arm === 'split' && disclosure === 'none');
  const [shared, split] = await Promise.all([decodeCard(images(first.body)[0]), decodeCard(images(paired.body)[0])]);
  for (const [row, letters] of first.gold.entries()) {
    for (const [column, letter] of [...letters].entries()) {
      const tile = [16 + column * 32, 16 + row * 36, 32, 36];
      const baseline = Buffer.from(shared.getImageData(...tile).data);
      const treatment = Buffer.from(split.getImageData(...tile).data);
      expect(baseline.equals(treatment), letter).toBe(!/[А-Яа-яЁё]/u.test(letter));
    }
  }

  const combined = await live(directory, 'default', send);
  const standard = posts.slice(21);
  expect(standard).toHaveLength(2);
  expect(standard.map(({ tier, disclosure }) => [tier, disclosure])).toEqual([['default', 'none'], ['default', 'none']]);
  expect(new Set(standard.map(({ arm }) => arm))).toEqual(new Set(['shared', 'split']));
  for (const post of standard) {
    const matched = posts.find(({ tier, seed, arm, disclosure }) => tier === 'flex' && seed === post.seed
      && arm === post.arm && disclosure === post.disclosure);
    expect(post.body.messages).toEqual(matched.body.messages);
  }
  for (const { tier, body } of posts) {
    expect(body).toMatchObject({ model: MODEL, service_tier: tier, max_tokens: 10_000, reasoning: { effort: 'low' },
      provider: { only: [ROUTES[tier]], allow_fallbacks: false } });
    for (const { detail, url } of images(body)) {
      expect(detail).toBe('low');
      expect(url).toMatch(/^data:image\/png;base64,/u);
    }
  }
  expect(combined).toMatchObject({ stop: null, verdict: 'INCONCLUSIVE', tiers: {
    flex: { started: 21, metered: 21 }, default: { started: 2, metered: 2 },
  } });
  for (const arm of ['shared', 'split']) {
    expect(combined.default_pair[arm]).toMatchObject({
      default: { started: 1, exact_itt: 1 }, matched_flex: { started: 1, exact_itt: 1 },
    });
  }
});

// * Use four distinct edits so the expected score follows directly from the changed code points.
function withTranscriptionErrors(gold) {
  const rowWithLatinA = gold.findIndex((row) => row.includes('A'));
  const otherRows = gold.map((_, index) => index).filter((index) => index !== rowWithLatinA);
  const answer = [...gold];
  answer[rowWithLatinA] = gold[rowWithLatinA].replace('A', 'А');
  answer[otherRows[0]] = gold[otherRows[0]].slice(1);
  answer[otherRows[1]] = gold[otherRows[1]] + '🜁';
  answer[otherRows[2]] = '!' + gold[otherRows[2]].slice(1);
  return answer;
}

it('charges truncation and invalid JSON shapes, keeps their ITT losses, and scores Unicode edits by cluster', async () => {
  const directory = newDirectory();
  const respond = studioResponses();
  const sent = await live(directory, 'flex', (wire, id) => {
    const body = JSON.parse(wire);
    const { seed, arm, disclosure, gold } = cellInput(id);
    if (arm === 'no-context') return respond(body, seed === SEEDS[0] ? ['Z', '', '', ''] : EMPTY_CARD);
    if (disclosure === 'text' && arm === 'shared' && seed === SEEDS[1]) {
      return respond(body, gold, { finish: 'length', completion: 10_000, reasoning: 9_900, content: '{"rows":[' });
    }
    if (disclosure === 'text' && arm === 'shared' && seed === SEEDS[2]) {
      return respond(body, gold, { content: JSON.stringify({ rows: gold, provenance: INVALID_BODY_MARKER }) });
    }
    if (disclosure === 'text' && arm === 'split' && seed === SEEDS[0]) {
      return respond(body, withTranscriptionErrors(gold));
    }
    return respond(body, gold);
  });

  expect(sent.stop).toBeNull();
  const report = await runOptics({ directory, mode: 'report' });
  expect(report.tiers.flex).toMatchObject({ metered: 21, limit_usage: { known_finishes: 21, length: 1 } });
  const shared = report.cells['shared/text'];
  expect(shared).toMatchObject({
    exact_itt: 1 / 3, accuracy_completed: 1 / 2, valid: 1, metered: 3, rows_exact: 4, rows_itt: 12,
    characters: { expected_itt: 108, correct: 36, unscored: 72, missing: 0 },
    limit_usage: { length: 1, length_rate: 1 / 3,
      completion_tokens: { max: 10_000 }, reasoning_tokens: { max: 9_900 } },
  });
  expect(shared.by_cluster.map(({ outcome }) => outcome)).toEqual(['completed', 'truncated', 'invalid_answer']);
  expect(shared.limit_usage.completion_tokens.p95).toBeCloseTo(9006.4, 10);
  expect(shared.limit_usage.reasoning_tokens.p95).toBeCloseTo(8912.4, 10);
  expect(shared.usd_per_solved).toBeCloseTo(0.040005, 9);
  expect(report.cells['split/text']).toMatchObject({
    exact_itt: 2 / 3, rows_exact: 8,
    characters: { correct: 105, script_substitution: 1, missing: 1, other: 1, extra: 1, unscored: 0,
      by_script_valid: { latin: { script_substitution: 1 }, cyrillic: { script_substitution: 0 } } },
  });
  expect(report.contrasts['split-minus-shared/text']).toMatchObject({
    gained: SEEDS.slice(1), lost: [SEEDS[0]], paired_valid: 1,
  });
  expect(report.no_context).toMatchObject({ guessed: 1, abstentions: 2, exact_itt: 2 / 3 });
  expect(journalText(directory)).not.toContain(INVALID_BODY_MARKER);
});

it('holds the reservation during a lost reply, accounts for it across waves, and never retries it', async () => {
  const directory = newDirectory();
  let inFlight;
  const send = vi.fn(() => {
    inFlight = journalRows(directory);
    throw new TypeError('Synthetic lost provider reply');
  });
  const stopped = await live(directory, 'flex', send);
  expect(send).toHaveBeenCalledTimes(1);
  expect(inFlight).toHaveLength(2);
  expect(inFlight[1]).toMatchObject({ event: 'reserve', id: send.mock.calls[0][1] });
  const held = inFlight[1].reserve_nusd / 1e9;
  expect(held).toBeGreaterThan(0.0375);
  expect(stopped).toMatchObject({ stop: 'transport', budget: { accounted_usd: held, phase_accounted_usd: held },
    tiers: { flex: { started: 1, metered: 0, observed_usd: null }, default: { started: 0 } } });

  const saved = journalText(directory);
  const sibling = await runW1({ wave: 'w1.0', mode: 'report', journalPath: join(directory, 'raw-w1-0.jsonl') });
  expect(sibling.budget.phase_accounted_usd).toBe(held);
  expect(await live(directory, 'flex', send)).toMatchObject({ stop: 'tier_sealed', budget: { accounted_usd: held } });
  expect(send).toHaveBeenCalledTimes(1);
  expect(journalText(directory)).toBe(saved);
});

it('stops before the next unaffordable reserve and keeps unsent cards in ITT', async () => {
  const directory = newDirectory();
  const respond = studioResponses();
  const send = vi.fn((wire, id) => {
    const { arm, gold } = cellInput(id);
    return respond(JSON.parse(wire), arm === 'no-context' ? EMPTY_CARD : gold, { completion: 9_900, reasoning: 9_800 });
  });

  const report = await live(directory, 'flex', send);
  expect(report).toMatchObject({
    stop: 'insufficient_unreserved_budget', budget: { cap_usd: 0.4 },
    tiers: { flex: { started: 10, metered: 10 }, default: { started: 0 } },
  });
  expect(report.budget.available_usd).toBeGreaterThan(0);
  expect(report.budget.available_usd).toBeLessThan(0.0375);
  expect(send).toHaveBeenCalledTimes(10);

  const sent = send.mock.calls.map(([, id]) => id);
  const reserved = journalRows(directory).filter(({ event }) => event === 'reserve').map(({ id }) => id);
  expect(reserved).toEqual(sent);
  const counts = Map.groupBy(sent.map(cellInput), ({ arm, disclosure }) => `${arm}/${disclosure}`);
  for (const [condition, cell] of Object.entries(report.cells)) {
    expect(cell.exact_itt).toBe((counts.get(condition)?.length ?? 0) / 3);
  }
});

const liveConfirmation = (directory, send, mode = 'live-flex') => runOptics({
  directory, mode, confirm: true, send, catalog: () => ({ data: structuredClone(catalogData) }), now: () => NOW,
});

function confirmationInput(id) {
  const [, seed, arm, disclosure] = id.split('/');
  const cluster = CONFIRM.seeds.indexOf(seed);
  return { seed, cluster, condition: `${arm}/${disclosure}`, gold: CONFIRM.fixtures[cluster] };
}

it('runs 12 fresh matched flex layouts in a separate journal and applies the fixed paired family', async () => {
  const directory = newDirectory();
  const respond = studioResponses();
  const pilotTargets = new Set();
  await live(directory, 'flex', (wire, id) => {
    const body = JSON.parse(wire);
    const { arm, gold } = cellInput(id);
    const target = images(body).at(-1);
    if (target) pilotTargets.add(target.url);
    return respond(body, arm === 'no-context' ? EMPTY_CARD : gold);
  });
  const pilotJournal = journalText(directory);

  // * Four contrasts have twelve non-ties with matching signs. Shared alphabet vs text has seven.
  const primaryGains = [16, 1, 15, 2, 14, 3, 9, 4, 8, 5, 7, 6];
  const sharedAlphabetHits = [17, 18, 19, 17, 18, 19, 17, 18, 19, 18, 19, 19];
  const hits = {
    'shared/none': Array(12).fill(18), 'shared/text': Array(12).fill(19), 'shared/alphabet': sharedAlphabetHits,
    'split/none': Array(12).fill(18), 'split/text': primaryGains.map((gain) => 19 + gain), 'split/alphabet': Array(12).fill(18),
  };
  const posts = [];
  const send = (wire, id) => {
    const body = JSON.parse(wire);
    const { seed, cluster, condition, gold } = confirmationInput(id);
    posts.push({ id, seed, condition, body });
    if (condition === 'no-context/none') return respond(body, EMPTY_CARD, cluster === 0 ? { content: '{}' } : undefined);
    const correct = hits[condition][cluster];
    return respond(body, gold.map((row, i) => row.slice(0, Math.max(0, correct - i * 9))));
  };
  const sent = await liveConfirmation(directory, send);
  expect(sent.stop).toBeNull();
  expect(await liveConfirmation(directory, send)).toMatchObject({ stop: null, tiers: { flex: { started: 84 } } });
  expect(posts).toHaveLength(84);
  expect(new Set(posts.map(({ id }) => id)).size).toBe(84);

  const groups = Map.groupBy(posts, ({ seed }) => seed);
  const confirmationTargets = new Set();
  expect(groups.size).toBe(12);
  for (const group of groups.values()) {
    expect(group).toHaveLength(7);
    const pictures = new Map(group.map(({ condition, body }) => [condition, images(body)]));
    expect(new Set(pictures.keys())).toEqual(new Set([...Object.keys(hits), 'no-context/none']));
    expect(pictures.get('no-context/none')).toEqual([]);
    for (const arm of ['shared', 'split']) {
      const target = pictures.get(`${arm}/none`);
      const alphabet = pictures.get(`${arm}/alphabet`);
      expect(target).toHaveLength(1);
      expect(pictures.get(`${arm}/text`)).toEqual(target);
      expect(alphabet).toHaveLength(2);
      expect(alphabet[1]).toEqual(target[0]);
      expect(alphabet[0].url).not.toBe(target[0].url);
      expect(pilotTargets.has(target[0].url)).toBe(false);
      confirmationTargets.add(target[0].url);
    }
  }
  expect(confirmationTargets.size).toBe(24);
  for (const { body } of posts) {
    expect(body).toMatchObject({ model: MODEL, service_tier: 'flex', temperature: 0, max_tokens: 10_000,
      reasoning: { effort: 'low' }, provider: { only: [ROUTES.flex], allow_fallbacks: false } });
  }
  expect(readdirSync(directory).sort()).toEqual(['raw-w4-optics-confirm.jsonl', OPTICS_JOURNAL]);
  expect(journalText(directory)).toBe(pilotJournal);

  const report = await runOptics({ directory, mode: 'report', confirm: true });
  expect(report).toMatchObject({ clusters: 12, tiers: { flex: { planned: 84, metered: 84 } },
    no_context: { planned: 12, valid: 11, abstentions: 11, guessed: 0 },
    analysis: { primary: 'split-minus-shared/text', eligible: true,
      targets: { planned: 72, valid: 72, unstarted: 0, started_without_valid_answer: 0 } } });
  expect(Object.keys(report.tiers)).toEqual(['flex']);
  expect(report).not.toHaveProperty('default_pair');
  // * The provider fixture charges $0.000915 per target and $0.000420 per control at flex prices.
  expect(report.budget.accounted_usd).toBeCloseTo(0.070920, 6);
  expect(report.budget.phase_accounted_usd).toBeCloseTo(0.088650, 6);
  const sibling = await runW1({ wave: 'w1.0', mode: 'report', journalPath: join(directory, 'raw-w1-0.jsonl') });
  expect(sibling.budget.phase_accounted_usd).toBeCloseTo(0.088650, 6);

  const primary = report.contrasts['split-minus-shared/text'];
  expect(primary.deltas.map(({ delta_character_itt }) => delta_character_itt)).toEqual(primaryGains.map((gain) => gain / 36));
  expect(primary.mean_delta_character_itt).toBeCloseTo(7.5 / 36, 12);
  expect(primary.median_delta_character_itt).toBeCloseTo(6.5 / 36, 12);
  expect(primary.inference.median_ci_marginal).toEqual({ lower: 3 / 36, upper: 14 / 36, coverage: 0.96142578125 });

  // * One fully concordant tail has only one sign assignment. With three minority signs out of eight there are 93.
  const expectedFamily = {
    'split-minus-shared/text': [12, 0, 0, 1 / 2048, 9 / 2048, true],
    'split-minus-shared/none': [0, 0, 12, 1, 1, false],
    'split-minus-shared/alphabet': [3, 5, 4, 93 / 128, 1, false],
    'shared/text-minus-none': [12, 0, 0, 1 / 2048, 9 / 2048, true],
    'shared/alphabet-minus-none': [5, 3, 4, 93 / 128, 1, false],
    'shared/alphabet-minus-text': [0, 7, 5, 1 / 64, 5 / 64, false],
    'split/text-minus-none': [12, 0, 0, 1 / 2048, 9 / 2048, true],
    'split/alphabet-minus-none': [0, 0, 12, 1, 1, false],
    'split/alphabet-minus-text': [0, 12, 0, 1 / 2048, 9 / 2048, true],
  };
  expect(new Set(Object.keys(report.contrasts))).toEqual(new Set(Object.keys(expectedFamily)));
  for (const [name, [positive, negative, ties, p, holm, reject]] of Object.entries(expectedFamily)) {
    expect(report.contrasts[name], name).toMatchObject({ clusters: 12, paired_valid: 12, signs: { positive, negative, ties },
      inference: { p_exact_two_sided: p, p_holm: holm, reject_holm: reject } });
  }
});

it('rejects confirmation on default and withholds inference when one target is invalid', async () => {
  const directory = newDirectory();
  const respond = studioResponses();
  const send = vi.fn((wire, id) => {
    const body = JSON.parse(wire);
    const { cluster, condition, gold } = confirmationInput(id);
    if (condition === 'no-context/none') return respond(body, EMPTY_CARD);
    return respond(body, gold, cluster === 0 && condition === 'split/text' ? { content: '{}' } : undefined);
  });

  await expect(liveConfirmation(directory, send, 'live-default')).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
  expect(readdirSync(directory)).toEqual([]);

  const empty = await runOptics({ directory, mode: 'report', confirm: true });
  expect(empty.analysis).toMatchObject({ eligible: false,
    targets: { planned: 72, valid: 0, unstarted: 72, started_without_valid_answer: 0 } });

  const report = await liveConfirmation(directory, send);
  expect(report).toMatchObject({ stop: null, tiers: { flex: { started: 84, metered: 84 } },
    analysis: { eligible: false, targets: { planned: 72, valid: 71, unstarted: 0, started_without_valid_answer: 1 } } });
  expect(Object.values(report.contrasts).map(({ inference }) => inference)).toEqual(Array(9).fill(null));
  expect(report.contrasts['split-minus-shared/text']).toMatchObject({ clusters: 12, paired_valid: 11,
    mean_delta_character_itt: -1 / 12, mean_delta_character_valid: 0, signs: { positive: 0, negative: 1, ties: 11 } });
  expect(report.cells['split/text'].characters).toMatchObject({ expected_itt: 432, correct: 396, unscored: 36 });
});
