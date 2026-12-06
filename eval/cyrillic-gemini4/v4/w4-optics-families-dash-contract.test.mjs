import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { runW1 } from './w1-runner.mjs';
import { runDash } from './w4-optics-families-dash-runner.mjs';

const MODEL = 'google/gemini-4-hydrogen';
const ROUTE = 'google-ai-studio/flex';
const ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
const NOW = 1_796_500_000_000;
const JOURNAL = 'raw-w4-optics-families-dash.jsonl';
const FULL_RESERVE_USD = 0.040312392;
const PNG_PREFIX = 'data:image/png;base64,';
const ANCHOR = 'JetBrains Mono';
const FONTS = [ANCHOR, 'Arial', 'Georgia', 'Consolas', 'PT Serif Caption', 'Times New Roman', 'Roboto', 'Segoe UI'];
const QUOTES = {
  'quote-3': ['«Your seat is ready»,', '— сообщил мне терминал.'],
  'quote-5': ['«Can we meet at six?»', '— спросили в чате.'],
};
const metadata = JSON.parse(readFileSync(new URL('../results/metadata.json', import.meta.url), 'utf8'));
const endpoints = metadata.models.find(({ model }) => model === MODEL).endpoints;
const { pricing } = endpoints.endpoints.find(({ tag }) => tag === ROUTE);

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const pngUrl = (bytes) => PNG_PREFIX + bytes.toString('base64');
const rowsOf = (bytes) => bytes.trimEnd().split('\n').map((line) => JSON.parse(line));
const catalog = () => ({ data: structuredClone(endpoints) });
const live = (directory, send) => runDash({ mode: 'live-flex', directory, send, catalog, now: () => NOW });
const journal = (directory) => readFileSync(join(directory, JOURNAL), 'utf8');

function newDirectory() {
  const directory = mkdtempSync(join(tmpdir(), 'pxpipe-w4-dash-contract-'));
  onTestFinished(() => {
    rmSync(join(directory, JOURNAL), { force: true });
    rmdirSync(directory);
  });
  return directory;
}

// * The recorded Flex catalog supplies the billable rates and completion already includes reasoning.
function studioResponses() {
  let serial = 0;
  return (rows, { finish = 'stop', completion = 64, reasoning = 24 } = {}) => {
    const prompt = 900;
    return Response.json({
      id: `gen-${NOW}-dash${++serial}`, model: MODEL, provider: 'Google AI Studio', service_tier: 'flex',
      choices: [{ finish_reason: finish, message: {
        role: 'assistant', content: finish === 'length' ? null : JSON.stringify({ rows }),
      } }],
      usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion,
        prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: reasoning },
        cost: prompt * Number(pricing.prompt) + completion * Number(pricing.completion) },
    });
  };
}

function identity(id) {
  const [, round, key, font] = id.split('/');
  return { round: Number(round), key, font };
}

// * Compare with the bytes attested by the original paid reservations and the original image pack.
function historicalWires() {
  const reserves = rowsOf(readFileSync(new URL('./raw-w4-optics-families.jsonl', import.meta.url), 'utf8'))
    .filter(({ event }) => event === 'reserve');
  const asset = (file) => readFileSync(new URL(`./w4-optics-families-assets/${file}`, import.meta.url));
  const { pages } = JSON.parse(asset('manifest.json'));
  const pack = asset('cards.pack');
  const anchors = Object.fromEntries(Object.keys(QUOTES).map((key) => {
    const reserve = reserves.find((row) => row.key === key && row.arm === 'JetBrains Mono+PT Serif Caption'
      && row.disclosure === 'none');
    const page = pages.find(({ sha256 }) => sha256 === reserve.target_sha256);
    return [key, { url: pngUrl(pack.subarray(page.offset, page.offset + page.bytes)),
      session: hash(reserve.id).slice(0, 32), wireHash: reserve.wire_sha256 }];
  }));
  return { anchors, sessions: new Set(reserves.map(({ id }) => hash(id).slice(0, 32))) };
}

function expectWire(wire, { key, font }, history) {
  const body = JSON.parse(wire);
  expect(body).toMatchObject({ model: MODEL, service_tier: 'flex', max_tokens: 10_000, temperature: 0,
    reasoning: { effort: 'low' }, provider: { only: [ROUTE], allow_fallbacks: false, require_parameters: true } });
  expect(body.session_id).toMatch(/^[0-9a-f]{32}$/u);
  expect(history.sessions.has(body.session_id)).toBe(false);
  const name = `${key}-${font.toLowerCase().replaceAll(' ', '-')}.png`;
  const expectedImage = pngUrl(readFileSync(new URL(`./w4-optics-families-dash-assets/${name}`, import.meta.url)));
  const image = body.messages[0].content.at(-1).image_url;
  expect(image.url === expectedImage, name).toBe(true);
  const session = body.session_id;
  const original = history.anchors[key];
  image.url = original.url;
  body.session_id = original.session;
  expect(hash(JSON.stringify(body)), name).toBe(original.wireHash);
  return session;
}

it('sends each balanced dash cell once and derives Unicode judgments and within-round ITT pairs from the journal', async () => {
  const directory = newDirectory();
  const respond = studioResponses();
  const history = historicalWires();
  const rawMarker = 'synthetic-response-text-dash-must-not-store';
  const [first, second] = QUOTES['quote-3'];
  const [otherFirst, otherSecond] = QUOTES['quote-5'];
  const tail = second.slice(1);
  const variants = {
    'quote-3': {
      [ANCHOR]: [[first, second], [first, `–${tail}`], [first, second]],
      Arial: [[first, `-${tail}`], [rawMarker, second], [first, `--${tail}`]],
      Georgia: [[rawMarker, `−${tail}`], [first, tail], [first, `⁃${tail}`]],
      Consolas: [[first, `–${tail.slice(0, -1)}`], [first], [first, second]],
    },
    'quote-5': {
      [ANCHOR]: [[otherFirst, otherSecond.replace('—', '–')], [otherFirst, otherSecond],
        [otherFirst, otherSecond.replace('—', '–')]],
    },
  };
  const dispatches = [];
  const finished = await live(directory, (wire, id) => {
    const { round, key, font } = identity(id);
    dispatches.push({ wire, id, round, key, font });
    return respond(variants[key]?.[font]?.[round - 1] ?? QUOTES[key]);
  });

  expect(finished).toMatchObject({ stop: null, endpoint: ENDPOINT, budget: { started: 48, accounted_usd: 0.04392 } });
  expect(dispatches).toHaveLength(48);
  expect(new Set(dispatches.map(({ id }) => id)).size).toBe(48);
  expect(new Set(dispatches.map((record) => expectWire(record.wire, record, history))).size).toBe(48);
  expect(dispatches.map(({ round }) => round)).toEqual([1, 2, 3].flatMap((round) => Array(16).fill(round)));
  const rounds = Map.groupBy(dispatches, ({ round }) => round);
  expect(new Set([...rounds.values()].map(([firstDispatch]) => firstDispatch.key))).toEqual(new Set(Object.keys(QUOTES)));
  for (const group of rounds.values()) {
    const cards = Map.groupBy(group, ({ key }) => key);
    expect([...cards.keys()].sort()).toEqual(Object.keys(QUOTES));
    expect(group.slice(0, 8).map(({ key }) => key)).toEqual(Array(8).fill(group[0].key));
    const quote3 = cards.get('quote-3').map(({ font }) => font);
    const quote5 = cards.get('quote-5').map(({ font }) => font);
    expect(quote3.toSorted()).toEqual(FONTS.toSorted());
    expect(quote5).toEqual(quote3.toReversed());
  }

  const saved = journal(directory);
  const report = await runDash({ mode: 'report', directory });
  expect(report).toMatchObject({ verdict: 'INCONCLUSIVE', card_clusters: 2,
    overall: { planned: 48, metered: 48, completed: 48, valid: 47, solved: 37, exact_itt: 37 / 48,
      retention_itt: 38 / 48, retention_valid: 38 / 47, outcomes: { completed: 47, invalid_answer: 1 } },
    cards: {
      'quote-3': { dash: { retained: 16, 'U+002D': 1, 'U+2013': 1, 'U+2212': 1, missing: 1,
        unclassified: 3, unscored: 1 } },
      'quote-5': { dash: { retained: 22, 'U+2013': 2 } },
    },
  });
  expect(report.cards['quote-3'].fonts.Arial.vs_anchor).toMatchObject({ both_valid: 3,
    retention_itt: { gained: 1, lost: 2, ties: 0 }, exact_itt: { gained: 0, lost: 2, ties: 1 },
    rounds: [
      { round: 1, anchor: 'retained', trial: 'U+002D', retention_delta_itt: -1, exact_delta_itt: -1 },
      { round: 2, anchor: 'U+2013', trial: 'retained', retention_delta_itt: 1, exact_delta_itt: 0 },
      { round: 3, anchor: 'retained', trial: 'unclassified', retention_delta_itt: -1, exact_delta_itt: -1 },
    ],
  });
  expect(report.cards['quote-5'].fonts.Arial.vs_anchor.retention_itt).toEqual({ gained: 2, lost: 0, ties: 1 });
  expect(report.cards['quote-3'].fonts.Consolas.vs_anchor.both_valid).toBe(2);
  expect(report.observations.filter(({ key, font }) => key === 'quote-3' && font === 'Consolas')).toMatchObject([
    { round: 1, outcome: 'completed', dash: 'unclassified' },
    { round: 2, outcome: 'invalid_answer', dash: 'unscored' },
    { round: 3, outcome: 'completed', dash: 'retained' },
  ]);
  const minus = dispatches.find(({ key, font, round }) => key === 'quote-3' && font === 'Georgia' && round === 1);
  expect(rowsOf(saved).find(({ event, id }) => event === 'result' && id === minus.id).slots)
    .toEqual({ first_exact: false, dash: 'U+2212' });
  for (const marker of [rawMarker, first, otherSecond, `gen-${NOW}-dash`]) {
    expect(saved).not.toContain(marker);
    expect(JSON.stringify(report)).not.toContain(marker);
  }

  const retry = vi.fn();
  expect(await live(directory, retry)).toMatchObject({ stop: null, budget: { started: 48 } });
  expect(retry).not.toHaveBeenCalled();
  expect(journal(directory)).toBe(saved);
});

it('accounts for the full hold before sending and seals the series on an unknown charge', async () => {
  const directory = newDirectory();
  const readSibling = () => runW1({ mode: 'report', journalPath: join(directory, 'raw-w1-0.jsonl') });
  const rawMarker = 'synthetic-provider-error-dash-must-not-store';
  const inFlight = [];
  const stopped = await live(directory, async (wire, id) => {
    const rows = rowsOf(journal(directory));
    const sibling = await readSibling();
    inFlight.push({ wire, id, rows, accounted: sibling.budget.phase_accounted_usd });
    // * W3.2 records this HTTP status and numeric provider error shape with billing unconfirmed.
    return Response.json({ error: { code: 403, message: rawMarker } }, { status: 403 });
  });

  expect(inFlight).toHaveLength(1);
  const [{ wire, id, rows, accounted }] = inFlight;
  expect(rows.map(({ event }) => event)).toEqual(['experiment', 'reserve']);
  expect(rows[1]).toMatchObject({ id, wire_sha256: hash(wire), completion_bound: 10_000,
    reserve_nusd: 40_312_392, endpoint: ENDPOINT, provider_tag: ROUTE });
  expect(accounted).toBe(FULL_RESERVE_USD);
  expect(stopped).toMatchObject({ stop: 'http_or_api_error', budget: { started: 1, sealed: true,
    accounted_usd: FULL_RESERVE_USD, families_including_dash_usd: 0.7392749 },
    overall: { planned: 48, metered: 0, exact_itt: 0, held_usd: FULL_RESERVE_USD, observed_usd: null,
      outcomes: { http_or_api_error: 1, unstarted: 47 } } });
  expect((await readSibling()).budget.phase_accounted_usd).toBe(FULL_RESERVE_USD);
  const saved = journal(directory);
  expect(saved).not.toContain(rawMarker);

  const retry = vi.fn();
  expect(await live(directory, retry)).toMatchObject({ stop: 'series_sealed', budget: { started: 1, sealed: true } });
  expect(retry).not.toHaveBeenCalled();
  expect(journal(directory)).toBe(saved);
});

it('scores settled length outcomes in ITT and stops when output fits the balance but the entire reserve cannot', async () => {
  const directory = newDirectory();
  const respond = studioResponses();
  let posts = 0;
  const stopped = await live(directory, (_wire, id) => {
    posts++;
    if (posts === 1) return respond(QUOTES[identity(id).key], { completion: 2_000, reasoning: 1_800 });
    return respond([], { finish: 'length', completion: 10_000, reasoning: 9_900 });
  });

  // * $0.008175 + 4 × $0.038175 leaves $0.039125. It covers $0.0375 of output but omits part of the prompt reserve.
  expect(posts).toBe(5);
  expect(stopped).toMatchObject({ stop: 'insufficient_unreserved_budget',
    budget: { cap_usd: 0.2, started: 5, accounted_usd: 0.160875, available_usd: 0.039125,
      next_reservation_usd: FULL_RESERVE_USD, sealed: false },
    overall: { length: 4, planned: 48, metered: 5, completed: 1, valid: 1, solved: 1,
      exact_itt: 1 / 48, accuracy_completed: 1, held_usd: 0,
      outcomes: { completed: 1, truncated: 4, unstarted: 43 },
      tokens: { completion_tokens: { p95: 10_000, max: 10_000 }, reasoning_tokens: { p95: 9_900, max: 9_900 } } },
  });
  const saved = journal(directory);
  expect(rowsOf(saved).filter(({ event }) => event === 'reserve')).toHaveLength(5);
  const retry = vi.fn();
  expect(await live(directory, retry)).toMatchObject({ stop: 'insufficient_unreserved_budget', budget: { started: 5 } });
  expect(retry).not.toHaveBeenCalled();
  expect(journal(directory)).toBe(saved);
});
