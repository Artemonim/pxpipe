import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { runW1 } from './w1-runner.mjs';
import { runFamilies } from './w4-optics-families-runner.mjs';
import { FIXTURES } from './w4-optics-natural-design.mjs';

const MODEL = 'google/gemini-4-hydrogen';
const STUDIO_FLEX = 'google-ai-studio/flex';
const NOW = 1_796_500_000_000;
const JOURNAL = 'raw-w4-optics-families.jsonl';
const W1_JOURNAL = 'raw-w1-0.jsonl';
const PNG_PREFIX = 'data:image/png;base64,';
const LATIN = ['JetBrains Mono', 'Arial', 'Georgia', 'Consolas'];
const CYRILLIC = ['PT Serif Caption', 'Times New Roman', 'Roboto', 'Segoe UI'];
const FONT_PAIRS = LATIN.flatMap((latin) => CYRILLIC.map((cyrillic) => `${latin}+${cyrillic}`)).sort();
const HINTS = ['alphabet', 'both', 'none', 'text'];
const metadata = JSON.parse(readFileSync(new URL('../results/metadata.json', import.meta.url), 'utf8'));
const endpoints = metadata.models.find(({ model }) => model === MODEL).endpoints;
const { pricing } = endpoints.endpoints.find(({ tag }) => tag === STUDIO_FLEX);

function newDirectory() {
  const directory = mkdtempSync(join(tmpdir(), 'pxpipe-w4-families-contract-'));
  onTestFinished(() => {
    rmSync(join(directory, JOURNAL), { force: true });
    rmSync(join(directory, W1_JOURNAL), { force: true });
    rmdirSync(directory);
  });
  return directory;
}

const catalog = () => ({ data: structuredClone(endpoints) });
const live = (directory, send, overrides = {}) => runFamilies({
  mode: 'live-flex', directory, send, catalog, now: () => NOW, ...overrides,
});
const journal = (directory) => readFileSync(join(directory, JOURNAL), 'utf8');
const rowsOf = (bytes) => bytes.trimEnd().split('\n').map((line) => JSON.parse(line));
const siblingReport = (directory) => runW1({ mode: 'report', journalPath: join(directory, W1_JOURNAL) });

function requestAtBoundary(wire, id) {
  const [, layer, key, pair, hint] = id.split('/');
  const body = JSON.parse(wire);
  const parts = body.messages.flatMap(({ content }) => content);
  return { id, layer, key, pair, hint, body, parts, fixture: FIXTURES.get(key),
    text: parts.filter(({ type }) => type === 'text').map(({ text }) => text),
    images: parts.filter(({ type }) => type === 'image_url').map(({ image_url }) => image_url) };
}

// * The endpoint snapshot supplies the measured flex rates. Completion already includes reasoning.
function studioResponses() {
  let serial = 0;
  return (rows, { finish = 'stop', completion = 64, reasoning = 24, content = JSON.stringify({ rows }) } = {}) => {
    const prompt = 900;
    return Response.json({
      id: `gen-${NOW}-families${++serial}`, model: MODEL, provider: 'Google AI Studio', service_tier: 'flex',
      choices: [{ finish_reason: finish, message: { role: 'assistant', content } }],
      usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion,
        prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: reasoning },
        cost: prompt * Number(pricing.prompt) + completion * Number(pricing.completion) },
    });
  };
}

function answerFor({ layer, key, pair, hint, fixture: { rows } }) {
  if (layer === 'strict') return rows.map((row) => row.replace('A', 'А'));
  if (pair.startsWith('Arial+')) return ['', ''];
  if (key === 'quote-1' && hint === 'text') return [rows[0], rows[1].replace('P', 'Р')];
  if (key === 'quote-3' && hint === 'both') return [rows[0], rows[1].replace('—', '-')];
  return rows;
}

function expectWire(request) {
  const { body, fixture, hint, images, layer, pair, parts, text } = request;
  const [latin, cyrillic] = pair.split('+');
  const hasMapping = hint === 'text' || hint === 'both';
  const hasAlphabet = hint === 'alphabet' || hint === 'both';
  expect(body).toMatchObject({ model: MODEL, service_tier: 'flex', max_tokens: 10_000, temperature: 0,
    reasoning: { effort: 'low' }, plugins: [],
    provider: { only: [STUDIO_FLEX], allow_fallbacks: false, max_price: { request: 0 } } });
  expect(body.messages.map(({ role }) => role)).toEqual(['user']);
  expect(body.tools).toBeUndefined();
  expect(body.response_format.json_schema.schema.properties.rows).toMatchObject({
    minItems: layer === 'strict' ? 4 : 2, maxItems: layer === 'strict' ? 4 : 2,
  });
  expect(images).toHaveLength(hasAlphabet ? 2 : 1);
  expect(parts.at(-1).type).toBe('image_url');
  for (const { detail, url } of images) {
    expect(detail).toBe('low');
    expect(url.startsWith(PNG_PREFIX)).toBe(true);
  }
  if (hasMapping) {
    const clauses = text.flatMap((part) => part.split(/[.!?;\n]/u));
    expect(clauses.some((clause) => /латиниц/iu.test(clause) && clause.includes(latin))).toBe(true);
    expect(clauses.some((clause) => /кириллиц/iu.test(clause) && clause.includes(cyrillic))).toBe(true);
  } else {
    expect([...LATIN, ...CYRILLIC].some((font) => text.join('\n').includes(font))).toBe(false);
  }
  for (const row of fixture.rows) expect(text.join('\n')).not.toContain(row);
  if (fixture.span) expect(text.join('\n')).not.toContain(fixture.span.text);
}

const pngSample = (file) => PNG_PREFIX +
  readFileSync(new URL(`./w4-optics-families-assets/${file}`, import.meta.url)).toString('base64');

it('dispatches the complete selected font matrix and measures paired results separately from strict diagnostics', async () => {
  const directory = newDirectory();
  const respond = studioResponses();
  const requests = [];
  const finished = await live(directory, (wire, id) => {
    const request = requestAtBoundary(wire, id);
    requests.push(request);
    return respond(answerFor(request));
  });

  expect(finished).toMatchObject({ stop: null, layers: { main: 384, strict: 16 }, budget: { started: 400 },
    selection: { strong: ['quote-1', 'name-1', 'assert-1', 'button-1'], weak: ['quote-3', 'quote-5'],
      strict: 'optics-confirm-01', exact_of_8: { 'quote-1': 8, 'name-1': 8, 'assert-1': 8, 'button-1': 8,
        'quote-3': 0, 'quote-5': 1 } } });
  expect(requests).toHaveLength(400);
  expect(new Set(requests.map(({ id }) => id)).size).toBe(400);
  expect(new Set(requests.map(({ body }) => body.session_id)).size).toBe(400);
  for (const request of requests) expectWire(request);

  const main = requests.slice(0, 384);
  const strict = requests.slice(384);
  const byKey = Map.groupBy(main, ({ key }) => key);
  expect([...byKey.keys()].sort()).toEqual(['assert-1', 'button-1', 'name-1', 'quote-1', 'quote-3', 'quote-5']);
  const alphabetByPair = new Map();
  for (const card of byKey.values()) {
    expect(card.every(({ layer }) => layer === 'main')).toBe(true);
    const pairs = Map.groupBy(card, ({ pair }) => pair);
    expect([...pairs.keys()].sort()).toEqual(FONT_PAIRS);
    const targets = [];
    for (const [pair, quartet] of pairs) {
      expect(quartet.map(({ hint }) => hint).sort()).toEqual(HINTS);
      const target = quartet[0].images.at(-1).url;
      expect(quartet.every(({ images }) => images.at(-1).url === target)).toBe(true);
      targets.push(target);
      const alphabets = quartet.filter(({ images }) => images.length === 2).map(({ images }) => images[0].url);
      expect(alphabets.every((png) => png === alphabets[0] && png !== target)).toBe(true);
      if (alphabetByPair.has(pair)) expect(alphabetByPair.get(pair) === alphabets[0]).toBe(true);
      else alphabetByPair.set(pair, alphabets[0]);
    }
    expect(new Set(targets).size).toBe(16);
  }
  expect(new Set(alphabetByPair.values()).size).toBe(16);
  expect(alphabetByPair.get('Arial+Times New Roman') === pngSample('alphabet-arial-times.png')).toBe(true);
  expect(main.find(({ key, pair }) => key === 'quote-3' && pair === 'Georgia+Roboto').images.at(-1).url
    === pngSample('quote-3-georgia-roboto.png')).toBe(true);
  expect(strict.every(({ layer, key, hint }) => layer === 'strict' && key === 'optics-confirm-01' && hint === 'text'))
    .toBe(true);
  expect(strict.map(({ pair }) => pair).sort()).toEqual(FONT_PAIRS);

  const report = await runFamilies({ mode: 'report', directory });
  expect(report).toMatchObject({ verdict: 'INCONCLUSIVE', overall: { planned: 400, metered: 400, held_usd: 0 },
    main: { planned: 384, valid: 384, solved: 264, exact_itt: 264 / 384,
      strength: { strong: { planned: 256, solved: 180, errors: { latin_to_cyrillic: 12 } },
        weak: { planned: 128, solved: 84, errors: { latin_to_cyrillic: 0 } } },
      analysis: { valid: 384, eligible: true } },
    strict: { planned: 16, valid: 16, solved: 0, errors: { latin_to_cyrillic: 16 },
      metrics: { ambiguous: { planned: 576, hits: 560 } } } });
  const { contrasts } = report.main.analysis;
  expect(contrasts).toHaveLength(16);
  const contrast = (factor, trial, metric, baseline) => contrasts.find((row) =>
    row.factor === factor && row.trial === trial && row.metric === metric && row.baseline === baseline);
  // * The card-level signs are six losses out of six. The two extreme allocations give p = 2/64 before Holm.
  expect(contrast('latin', 'Arial', 'cards', 'JetBrains Mono')).toMatchObject({
    n: 6, wins: 0, losses: 6, ties: 0, gained: 0, lost: 88, mean_pp: -550 / 6,
    inference: { p_exact: 1 / 32, p_holm: 1 / 2, reject_holm: false, median_ci_marginal_pp: [-100, -75] },
  });
  expect(contrast('disclosure', 'both', 'cards', 'text')).toMatchObject({
    n: 6, wins: 1, losses: 1, ties: 4, gained: 12, lost: 12, mean_pp: 0,
  });
  expect(contrast('disclosure', 'both', 'ambiguous', 'text')).toMatchObject({
    wins: 1, losses: 0, gained: 12, lost: 0,
  });
  const weakId = main.find(({ key, pair, hint }) => key === 'quote-3' && pair === 'Georgia+Roboto' && hint === 'both').id;
  expect(report.observations.find(({ id }) => id === weakId)).toMatchObject({ exact: false, edits: 1,
    examples: [expect.objectContaining({ code: 'O', expected: '—', expected_type: 'P', output_type: 'P' })] });
});

it('accounts for a settled length response and leaves an unknown charge reserved across the phase without retry', async () => {
  const directory = newDirectory();
  const respond = studioResponses();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const posts = [];
  const contentMarker = 'synthetic-content-not-for-the-journal';
  const run = live(directory, async (wire, id) => {
    posts.push(id);
    if (posts.length === 1) return respond(requestAtBoundary(wire, id).fixture.rows);
    if (posts.length === 2) return respond([], { finish: 'length', completion: 10_000, reasoning: 9_900, content: null });
    if (posts.length === 3) return respond([], { content: JSON.stringify({ rows: [contentMarker] }) });
    entered.resolve({ id, wire, bytes: journal(directory) });
    await release.promise;
    // * W3.2 measured HTTP 403 with a numeric error code and an unconfirmed charge.
    return Response.json({ error: { code: 403, message: contentMarker } }, { status: 403 });
  });
  const siblingSend = vi.fn(() => Response.json({ error: { code: 403 } }, { status: 403 }));
  let held;
  let stopped;
  try {
    const inFlight = await Promise.race([entered.promise, run.then(() => { throw new Error('Expected a request in flight'); })]);
    const reserve = rowsOf(inFlight.bytes).at(-1);
    expect(reserve).toMatchObject({ event: 'reserve', id: inFlight.id, completion_bound: 10_000,
      wire_sha256: createHash('sha256').update(inFlight.wire).digest('hex') });
    held = reserve.reserve_nusd / 1e9;
    expect(held).toBeGreaterThan(0.0375);
    await expect(runW1({ mode: 'live', journalPath: join(directory, W1_JOURNAL), send: siblingSend }))
      .rejects.toThrow(/\bEADDRINUSE\b/u);
    expect(siblingSend).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    stopped = await run;
  }

  expect(posts).toHaveLength(4);
  expect(stopped).toMatchObject({ stop: 'http_or_api_error', budget: { sealed: true, started: 4 },
    overall: { held_usd: held, metered: 3, completed: 2, valid: 1, observed_usd: null, length: 1,
      outcomes: { truncated: 1, invalid_answer: 1, http_or_api_error: 1, unstarted: 396 },
      tokens: { completion_tokens: { max: 10_000, p95: 9_006.4 }, reasoning_tokens: { max: 9_900, p95: 8_912.4 } } },
    main: { exact_itt: 1 / 384, accuracy_completed: 1 / 2, analysis: { eligible: false } },
    strict: { started: 0, exact_itt: 0 } });
  expect(stopped.main.analysis.contrasts.every(({ inference }) => inference === null)).toBe(true);
  const saved = journal(directory);
  expect(saved).not.toContain(contentMarker);
  expect(saved).not.toContain(`gen-${NOW}-families`);
  const expected = 2 * 0.000915 + 0.038175 + held;
  expect((await siblingReport(directory)).budget.phase_accounted_usd).toBeCloseTo(expected, 9);
  const retrySend = vi.fn();
  expect(await live(directory, retrySend)).toMatchObject({ stop: 'series_sealed', budget: { started: 4 } });
  expect(retrySend).not.toHaveBeenCalled();
  expect(journal(directory)).toBe(saved);
});

it('seals the durable pre-POST reservation when a dispatched slot has no recorded settlement', async () => {
  const directory = newDirectory();
  const respond = studioResponses();
  let dispatched = false;
  const send = vi.fn((wire, id) => {
    dispatched = true;
    return respond(requestAtBoundary(wire, id).fixture.rows);
  });
  // * A backward clock at result time exercises a durable journal with no settlement after dispatch.
  await expect(live(directory, send, { now: () => (dispatched ? NOW - 1 : NOW) })).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
  const saved = journal(directory);
  const [experiment, reserve] = rowsOf(saved);
  expect(rowsOf(saved)).toHaveLength(2);
  expect(experiment.event).toBe('experiment');
  expect(reserve).toMatchObject({ event: 'reserve', id: send.mock.calls[0][1] });
  const held = reserve.reserve_nusd / 1e9;
  const retry = vi.fn();
  expect(await live(directory, retry)).toMatchObject({ stop: 'series_sealed', budget: { started: 1, accounted_usd: held },
    overall: { outcomes: { pending: 1, unstarted: 399 }, held_usd: held } });
  expect(retry).not.toHaveBeenCalled();
  expect(journal(directory)).toBe(saved);
});

it('stops before reserving another slot when repeated capped responses consume the wave budget', async () => {
  const directory = newDirectory();
  const respond = studioResponses();
  const send = vi.fn(() => respond([], { finish: 'length', completion: 10_000, reasoning: 10_000, content: null }));

  const stopped = await live(directory, send);

  // * Each capped response costs $0.038175. After 78, the remaining $0.02235 cannot reserve even the next output alone.
  expect(stopped).toMatchObject({ stop: 'insufficient_unreserved_budget', budget: { cap_usd: 3, started: 78, sealed: false },
    overall: { length: 78, metered: 78, held_usd: 0, outcomes: { truncated: 78, unstarted: 322 } } });
  expect(stopped.budget.available_usd).toBeCloseTo(0.02235, 9);
  expect(stopped.budget.next_reservation_usd).toBeGreaterThan(stopped.budget.available_usd);
  expect(send).toHaveBeenCalledTimes(78);
  const saved = journal(directory);
  expect(rowsOf(saved).filter(({ event }) => event === 'reserve')).toHaveLength(78);
  const retry = vi.fn();
  expect(await live(directory, retry)).toMatchObject({ stop: 'insufficient_unreserved_budget', budget: { started: 78 } });
  expect(retry).not.toHaveBeenCalled();
  expect(journal(directory)).toBe(saved);
});
