import { mkdtempSync, readFileSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { expect, it, onTestFinished } from 'vitest';
import { runW1 } from './w1-runner.mjs';
import { FIXTURES } from './w4-optics-natural-design.mjs';
import { runNatural } from './w4-optics-natural-runner.mjs';

const MODEL = 'google/gemini-4-hydrogen';
const ROUTE = 'google-ai-studio/flex';
const NOW = 1_796_500_000_000;
const JOURNAL = 'raw-w4-optics-natural.jsonl';
const PNG = 'data:image/png;base64,';
const metadata = JSON.parse(readFileSync(new URL('../results/metadata.json', import.meta.url), 'utf8'));
const endpointSnapshot = metadata.models.find(({ model }) => model === MODEL).endpoints;
const { pricing } = endpointSnapshot.endpoints.find(({ tag }) => tag === ROUTE);

function newDirectory() {
  const directory = mkdtempSync(join(tmpdir(), 'pxpipe-w4-optics-natural-contract-'));
  onTestFinished(() => {
    rmSync(join(directory, JOURNAL), { force: true });
    rmdirSync(directory);
  });
  return directory;
}

const live = (directory, send) => runNatural({
  directory, mode: 'live-flex', send, catalog: () => ({ data: structuredClone(endpointSnapshot) }), now: () => NOW,
});
const journal = (directory) => readFileSync(join(directory, JOURNAL), 'utf8');
const siblingReport = (directory) => runW1({ wave: 'w1.0', mode: 'report',
  journalPath: join(directory, 'raw-w1-0.jsonl') });

function requestAtBoundary(wire, id) {
  const [, layer, key, arm, disclosure] = id.split('/');
  const body = JSON.parse(wire);
  const parts = body.messages.flatMap(({ content }) => content);
  return { id, layer, key, arm, disclosure, body, parts, fixture: FIXTURES.get(key),
    cell: arm === 'no-context' ? 'no-context' : `${arm}/${disclosure}`,
    text: parts.filter((part) => part.type === 'text').map((part) => part.text),
    images: parts.filter((part) => part.type === 'image_url').map((part) => part.image_url) };
}

// * The captured catalog supplies prices. The response reproduces measured flex metering with reasoning included in completion.
function studioResponses() {
  let serial = 0;
  return (request, rows, {
    finish = 'stop', completion = 64, reasoning = 24, content = JSON.stringify({ rows }),
  } = {}) => {
    const prompt = request.images.length ? 900 : 240;
    return Response.json({
      id: `gen-${NOW}-natural${++serial}`, model: MODEL, provider: 'Google AI Studio', service_tier: 'flex',
      choices: [{ finish_reason: finish, message: { role: 'assistant', content } }],
      usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion,
        prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: reasoning },
        cost: prompt * Number(pricing.prompt) + completion * Number(pricing.completion) },
    });
  };
}

const FONT_NAMES = /JetBrains Mono|PT Serif Caption/u;

function expectMapping(request) {
  const clauses = request.text.flatMap((part) => part.split(/[,.!?;\n]/u));
  const cyrillicFont = request.arm === 'split' ? 'PT Serif Caption' : 'JetBrains Mono';
  expect(clauses.some((clause) => /латиниц/iu.test(clause) && clause.includes('JetBrains Mono'))).toBe(true);
  expect(clauses.some((clause) => /кириллиц/iu.test(clause) && clause.includes(cyrillicFont))).toBe(true);
  expect(request.text.join('\n').includes('PT Serif Caption')).toBe(request.arm === 'split');
}

function expectAlphabet(request, reference) {
  expect(request.images).toHaveLength(2);
  expect(request.images[0].url).toBe(reference);
  expect(request.images[1].url).not.toBe(reference);
  const index = request.parts.findIndex((part) => part.type === 'image_url');
  const legend = request.parts.at(index - 1);
  expect(legend.type).toBe('text');
  expect(legend.text).toMatch(/латиниц/iu);
  expect(legend.text).toMatch(/кириллиц/iu);
  return index;
}

function expectMatrix(posts) {
  const groups = Map.groupBy(posts, ({ layer, key }) => `${layer}/${key}`);
  const references = new Map(['shared', 'split'].map((arm) => [arm,
    PNG + readFileSync(new URL(`./w4-optics-assets/${arm}-alphabet.png`, import.meta.url)).toString('base64')]));
  expect(groups.size).toBe(44);
  const main = posts.filter(({ layer }) => layer === 'main');
  const mainKinds = Map.groupBy(main, ({ fixture }) => fixture.kind);
  expect([...mainKinds.keys()].sort()).toEqual(['assert', 'button', 'name', 'quote']);
  for (const episodes of mainKinds.values()) expect(new Set(episodes.map(({ key }) => key)).size).toBe(6);
  for (const episode of groups.values()) {
    const byCell = new Map(episode.map((request) => [request.cell, request]));
    if (episode[0].layer === 'strict') {
      expect(episode.map(({ cell }) => cell).sort()).toEqual(['shared/both', 'split/both']);
      for (const request of episode) {
        expectMapping(request);
        expectAlphabet(request, references.get(request.arm));
      }
      continue;
    }

    expect(episode).toHaveLength(9);
    const control = byCell.get('no-context');
    expect(control.images).toEqual([]);
    expect(control.text.join('\n')).not.toMatch(FONT_NAMES);
    for (const arm of ['shared', 'split']) {
      const none = byCell.get(`${arm}/none`);
      const text = byCell.get(`${arm}/text`);
      const alphabet = byCell.get(`${arm}/alphabet`);
      const both = byCell.get(`${arm}/both`);
      expect(none.text.join('\n')).not.toMatch(FONT_NAMES);
      expect(alphabet.text.join('\n')).not.toMatch(FONT_NAMES);
      expectMapping(text);
      expectMapping(both);
      expect(none.images).toHaveLength(1);
      expect(text.images).toEqual(none.images);
      expectAlphabet(alphabet, references.get(arm));
      expect(alphabet.images[1]).toEqual(none.images[0]);
      expect(both.images).toEqual(alphabet.images);
      const referenceIndex = expectAlphabet(both, references.get(arm));
      expect(both.parts.findIndex((part) => part.type === 'text' && FONT_NAMES.test(part.text)))
        .toBeLessThan(referenceIndex);
    }
  }
}

async function sampleRaster(posts, layer, arm, width, height) {
  const request = posts.find((post) => post.layer === layer && post.key === 'name-1' && post.cell === `${arm}/both`);
  const bytes = Buffer.from(request.images[1].url.slice(PNG.length), 'base64');
  const sample = new URL(`./w4-optics-natural-assets/${layer}-name-1-${arm}.png`, import.meta.url);
  expect(bytes.equals(readFileSync(sample))).toBe(true);
  const bitmap = await loadImage(bytes);
  expect([bitmap.width, bitmap.height]).toEqual([width, height]);
  const canvas = createCanvas(width, height).getContext('2d');
  canvas.drawImage(bitmap, 0, 0);
  const pixels = canvas.getImageData(0, 0, width, height).data;
  expect(pixels.some((value, index) => index % 4 !== 3 && value < 128)).toBe(true);
  expect(pixels.every((value, index) => index % 4 !== 0
    || (value === pixels[index + 1] && value === pixels[index + 2]))).toBe(true);
  return Buffer.from(pixels);
}

function completeTranscription({ layer, key, cell, fixture }) {
  const { rows, stratum } = fixture;
  if (cell === 'no-context') return layer === 'main' && key === 'name-1' ? [' ', ''] : ['', ''];
  if (layer !== 'main') return rows;
  if (cell === 'shared/text') return ['', ''];
  if (cell === 'split/text' || (cell === 'split/alphabet' && stratum === 'prose')) return [rows[0], ''];
  if (cell === 'split/none') {
    if (key === 'quote-1') return [rows[0], '«Рlease try again later».'];
    if (key === 'assert-1') return ['text = age.title()', 'assert text == "Мoи заказы"'];
    if (key === 'assert-4') return [rows[0], 'assert "Нет  доступа" in msg'];
  }
  return rows;
}

it('delivers the language disclosures and cards in every cell and reports the paired combo effect', async () => {
  const directory = newDirectory();
  const respond = studioResponses();
  const posts = [];
  const sent = await live(directory, (wire, id) => {
    const request = requestAtBoundary(wire, id);
    posts.push(request);
    return respond(request, completeTranscription(request));
  });

  expect(sent).toMatchObject({ stop: null, layers: { main: 216, strict: 24, dense: 72 }, budget: { started: 312 } });
  expect(posts).toHaveLength(312);
  expect(new Set(posts.map(({ id }) => id)).size).toBe(312);
  expect(new Set(posts.map(({ body }) => body.session_id)).size).toBe(312);
  for (const { body, images, text, fixture, layer } of posts) {
    expect(body).toMatchObject({ model: MODEL, service_tier: 'flex', max_tokens: 10_000,
      temperature: 0, reasoning: { effort: 'low' }, plugins: [],
      provider: { only: [ROUTE], allow_fallbacks: false, max_price: { request: 0 } } });
    expect(body.messages.map(({ role }) => role)).toEqual(['user']);
    expect(body.tools).toBeUndefined();
    expect(body.session_id).toMatch(/^[a-f0-9]{32}$/u);
    const lines = layer === 'strict' ? 4 : 2;
    expect(body.response_format.json_schema.schema.properties.rows).toMatchObject({ minItems: lines, maxItems: lines });
    for (const { detail, url } of images) {
      expect(detail).toBe('low');
      expect(url.startsWith(PNG)).toBe(true);
    }
    for (const row of fixture.rows) expect(text.join('\n')).not.toContain(row);
    if (fixture.span) expect(text.join('\n')).not.toContain(fixture.span.text);
  }
  expectMatrix(posts);
  for (const [layer, width, height] of [['main', 428, 104], ['dense', 160, 44]]) {
    const shared = await sampleRaster(posts, layer, 'shared', width, height);
    const split = await sampleRaster(posts, layer, 'split', width, height);
    const rowBoundary = width * height * 2;
    expect(shared.subarray(0, rowBoundary).equals(split.subarray(0, rowBoundary))).toBe(false);
    expect(shared.subarray(rowBoundary).equals(split.subarray(rowBoundary))).toBe(true);
  }

  const report = await runNatural({ directory, mode: 'report' });
  expect(report).toMatchObject({ verdict: 'INCONCLUSIVE', analysis: { eligible: true, targets_valid: 192 },
    overall: { planned: 312, started: 312, metered: 312, completed: 312, length: 0, held_usd: 0 },
    historical_cross_period: { contrasts: { 'split/both-split/text': { n: 12, paired_valid: 12, inference: null } } } });
  // * 280 image requests at $0.000915 and 32 controls at $0.000420 at the measured flex rates.
  expect(report.overall.verified_subtotal_usd).toBeCloseTo(0.26964, 10);
  expect(report.main.prose.cells['no-context']).toMatchObject({ guesses: 1, abstentions: 11, exact_itt: 11 / 12 });
  expect(report.main.prose.strongest_single_split).toBe('text');
  expect(report.main.code.strongest_single_split).toBe('alphabet');

  // * With twelve gains the two-sided tail has two of 4096 assignments. Holm applies the family size to the smallest p-value.
  const gain = { n: 12, paired_valid: 12, wins: 12, losses: 0, ties: 0,
    inference: { p_exact: 1 / 2048, p_holm: 6 / 2048, reject_holm: true } };
  for (const stratum of ['prose', 'code']) {
    expect(report.main[stratum].contrasts['split/text-shared/text']).toMatchObject(gain);
    expect(report.main[stratum].contrasts['split/both-split/text']).toMatchObject(gain);
  }
  expect(report.main.prose.contrasts['split/both-split/alphabet']).toMatchObject(gain);
  expect(report.main.code.contrasts['split/both-split/alphabet']).toMatchObject({ n: 12, wins: 0, losses: 0, ties: 12,
    inference: { p_exact: 1, p_holm: 1, reject_holm: false } });

  const quote = report.subgroups.quote['split/none'];
  expect(quote).toMatchObject({ metrics: { english: { hits: 5, planned: 6 } }, errors: { by_area: { english: { latin_to_cyrillic: 1 } } } });
  const assertions = report.subgroups.assert['split/none'];
  expect(assertions).toMatchObject({ metrics: { literal: { hits: 4, planned: 6 } }, errors: {
    by_area: { code: { missing: 1 }, literal: { cyrillic_to_latin: 1, inserted: 1, whitespace: 1 } },
  } });
  // * The lost p and the substituted о each spoil a word. The additional space spoils only the literal and the card.
  expect(assertions.metrics.words.planned - assertions.metrics.words.hits).toBe(2);
  expect(assertions.metrics.cards.hits).toBe(4);
});

it('keeps billed answer failures in ITT and seals an uncertain request with its reserve visible to sibling waves', async () => {
  const directory = newDirectory();
  const respond = studioResponses();
  const targets = [];
  const posts = [];
  let inFlight;
  const send = (wire, id) => {
    const request = requestAtBoundary(wire, id);
    posts.push(request);
    if (request.cell === 'no-context') return respond(request, ['', '']);
    const { rows } = request.fixture;
    targets.push(request);
    if (targets.length === 1) return respond(request, rows);
    if (targets.length === 2) return respond(request, rows, { finish: 'length', completion: 10_000, reasoning: 9_900, content: null });
    if (targets.length === 3) return respond(request, rows, {
      content: `{"rows":["synthetic-unexpected-content"],"rows":${JSON.stringify(rows)}}`,
    });
    inFlight = JSON.parse(journal(directory).trimEnd().split('\n').at(-1));
    // * W3.2 observed HTTP 403 with a numeric error code and no typed reason or observed charge.
    return Response.json({ error: { code: 403 } }, { status: 403 });
  };

  const stopped = await live(directory, send);
  expect(targets).toHaveLength(4);
  expect(inFlight).toMatchObject({ event: 'reserve', id: targets[3].id });
  const held = inFlight.reserve_nusd / 1e9;
  expect(held).toBeGreaterThan(0.0375);
  expect(stopped).toMatchObject({ stop: 'http_or_api_error', budget: { sealed: true, started: posts.length },
    analysis: { eligible: false, targets_valid: 1 }, overall: { planned: 312, metered: posts.length - 1,
      held_usd: held, observed_usd: null, length: 1,
      outcomes: { truncated: 1, invalid_answer: 1, http_or_api_error: 1, unstarted: 312 - posts.length } } });

  const [exact, length, invalid] = targets.map(({ fixture, cell }) => stopped.main[fixture.stratum].cells[cell]);
  expect(exact).toMatchObject({ exact_itt: 1 / 12, accuracy_completed: 1, valid: 1 });
  expect(length).toMatchObject({ exact_itt: 0, accuracy_completed: null, valid: 0, metered: 1,
    tokens: { completion_tokens: { max: 10_000 }, reasoning_tokens: { max: 9_900 } } });
  expect(invalid).toMatchObject({ exact_itt: 0, accuracy_completed: 0, valid: 0, metered: 1, completed: 1,
    metrics: { ambiguous: { hits: 0, scored: 0 } }, errors: { missing: 0, cyrillic_to_latin: 0, latin_to_cyrillic: 0 } });
  expect(invalid.metrics.ambiguous.unscored).toBe(invalid.metrics.ambiguous.planned);
  for (const { contrasts } of Object.values(stopped.main)) {
    expect(Object.values(contrasts).every(({ inference }) => inference === null)).toBe(true);
  }

  const saved = journal(directory);
  expect(saved).not.toContain('synthetic-unexpected-content');
  expect(saved).not.toContain(`gen-${NOW}-natural`);
  const attempts = posts.length;
  const retry = await live(directory, send);
  expect(retry).toMatchObject({ stop: 'series_sealed', budget: { started: attempts }, overall: { held_usd: held } });
  expect(posts).toHaveLength(attempts);
  expect(journal(directory)).toBe(saved);
  // * Two normal paid targets and one capped target precede the held reserve. A control costs $0.000420 when present.
  const accounted = 2 * 0.000915 + 0.038175 + (attempts - 4) * 0.000420 + held;
  expect((await siblingReport(directory)).budget.phase_accounted_usd).toBeCloseTo(accounted, 8);
});
