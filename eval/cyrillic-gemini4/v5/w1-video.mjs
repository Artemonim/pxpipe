/**
 * @fileoverview V5-W1.2 silent-MP4 remeasure and stage-B video packing.
 * Stage A reads the frozen v4 media bundle as data. It does not import v4 harnesses.
 * OpenRouter video uses a local Responses API fetch. Chat Completions has no `input_video` part.
 * Direct video uses `dispatchDirectGoogle` and `googleVideoPart`.
 * Dry-run lists cells and does not call the network, ffmpeg, or the journal.
 * `--b1-v2` is the Direct-only V5-W1.1-D follow-up. It appends `raw-w1-2-b1-v2.jsonl` and does not dispatch stage A or B2.
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { createCanvas, ImageData, loadImage } from '@napi-rs/canvas';
import {
  DAILY_SOFT_STOP_USD,
  DEFAULT_CODEC,
  DEFAULT_MAX_TOKENS,
  DEFAULT_SERVICE_TIER,
  DailyBudgetGuard,
} from './budget-v5.mjs';
import {
  MODELS,
  buildJsonSchemaResponseFormat,
  dispatchDirectGoogle,
  dispatchOpenRouter,
  estimateOpenRouterCostUsd,
  googleImagePart,
  googleVideoPart,
  loadResearchEnv,
  openRouterImagePart,
  pacedRetry,
} from './client-v5.mjs';
import { buildSyntheticAuditRecord, extractErrorDiagnostics, redactSecrets } from './diagnostics.mjs';
import { assertBudget, createJournal, loadBudgetFromJournals, makeResultRecord, withJournalLock } from './journal-v5.mjs';
import { parseModelJson } from './json-parse.mjs';
import { buildChats, gradeAnswer, normalizeGrade } from './w1-photos.mjs';

/** @type {'V5-W1.2'} */
export const WAVE = 'V5-W1.2';

/** @type {string} Journal file beside this module. */
export const JOURNAL_FILENAME = 'raw-w1-2.jsonl';

/** @type {string} Direct B1 follow-up journal. Archived `raw-w1-2.jsonl` stays append-free for this run. */
export const B1_V2_JOURNAL_FILENAME = 'raw-w1-2-b1-v2.jsonl';

/** @type {string} */
export const B1_V2_PROTOCOL = 'V5-W1.1-D-B1';

/**
 * OpenRouter stage A and stage B video do not use `dispatchOpenRouter`.
 * That helper posts Chat Completions. v4 video used Responses `input_video`, and chat video parts are not that shape.
 * Direct Google is `generateContent` with inline `video/mp4` and is not the flex service tier.
 * Stage B still images go through `dispatchOpenRouter` and `dispatchDirectGoogle`.
 * @type {string}
 */
export const ROUTE_DIFFERENCE = [
  'OpenRouter video: local POST https://openrouter.ai/api/v1/responses,',
  'model google/gemini-4-hydrogen, provider.only google-ai-studio/flex, service_tier flex,',
  'reasoning.effort low, max_output_tokens 10000, input_video data URL with processing static, input_text JSON ask.',
  'Direct video: dispatchDirectGoogle + googleVideoPart, responseSchema cards, thinkingLevel LOW.',
  'Direct is standard generateContent, not flex. Image arms use chat completions and generateContent image parts.',
].join(' ');

/** @type {number} Source cards in every frozen clip. Billing divides native video tokens by this count. */
const SOURCE_FRAMES = 3;

/** @type {number} Passing native video-token ceiling per source card. */
const VTOK_PER_FRAME_LIMIT = 280;

/** @type {number} Low-detail video budget named in the design, reported beside the 280 ceiling. */
const LOW_VTOK_PER_FRAME = 70;

/** @type {number} Passing character-error ceiling. The stage A gate uses the worst steady clip. */
const CER_LIMIT = 0.05;

/** @type {number} Seed for the B2 tariff draw. The page number is not an input. */
const B2_TARIFF_SEED = 0x571200B2;

/** @type {number} Stage B photo-slideshow accuracy bar from the design note. */
const SLIDESHOW_ACCURACY_BAR = 0.85;

/** @type {number} Pre-dispatch valve estimate for one call, in USD. */
const CALL_ESTIMATE_USD = 0.05;

/** @type {number} Responses and Direct generation ceiling, including reasoning. */
const MAX_OUTPUT_TOKENS = DEFAULT_MAX_TOKENS;

/** @type {string} Pinned flex provider slug. Chat Completions uses the same slug inside client-v5. */
const FLEX_PROVIDER = 'google-ai-studio/flex';

const RESPONSES_URL = 'https://openrouter.ai/api/v1/responses';
const RESEARCH_TIMEOUT_MS = 180_000;
const CARD_W = 640;
const CARD_H = 480;
const LABEL_BAR = 36;
const BUNDLE_URL = new URL('../v4/w2-fixtures/media.json.gz', import.meta.url);
const FROZEN_PHOTO_DIR = new URL('../v4/w3-generated/', import.meta.url);

/**
 * Frozen object photos are data files. The v4 photo harness is not imported.
 * Digests match the v5 photo corpus.
 * @type {Readonly<Record<string, string>>}
 */
const FROZEN_SHA256 = Object.freeze({
  box: '974aa0db0f03fc6bd84f74a3727d922cb46e1799ffd7c1689ce709c5710ae1e0',
  bike: '9db6fd048fc80eeb3bf1832e89ca9e460c6e51809edea5eef5b3a6ace6121fbc',
  damage: 'b3b325e00602a0a18d59630334b4e9dc7a7ab95672e57ed74413399d1041c757',
});

const CARD_STYLE = Object.freeze({
  sbp_receipt: Object.freeze({ header: '#1f4b99', meme: false }),
  yandex_shift: Object.freeze({ header: '#8a6a12', meme: false }),
  push_notice: Object.freeze({ header: '#0f6b4c', meme: false }),
  chat_screenshot: Object.freeze({ header: '#5c3d8f', meme: false }),
  route_card: Object.freeze({ header: '#8a3d2f', meme: false }),
  meme: Object.freeze({ header: '#8a6a12', meme: true }),
});

const CANARIES = Object.freeze(['КЛ-81', 'ЖФ-35', 'ЯМ-62']);

/**
 * v4 W2.2 order: codec, height, and steady densities, then the timing, dense, short, and SRT clips.
 * @type {readonly string[]}
 */
export const STAGE_A_CLIPS = Object.freeze([
  'video-h264-384-45-steady',
  'video-h264-384-90-steady',
  'video-h264-768-45-steady',
  'video-h264-768-90-steady',
  'video-av1-384-45-steady',
  'video-av1-384-90-steady',
  'video-av1-768-45-steady',
  'video-av1-768-90-steady',
  'video-h264-768-70-steady',
  'video-h264-768-70-offset',
  'video-h264-768-70-short',
  'video-h264-384-140-steady',
  'video-av1-384-70-short',
  'video-h264-768-70-steady-srt',
]);

const ROUTES = Object.freeze(['openrouter', 'direct']);
const B1_COUNTS = Object.freeze([10, 26]);
const B2_PAGE_COUNTS = Object.freeze([5, 20]);
const B1_ARMS = Object.freeze([
  Object.freeze({ arm: 'mp4_1fps', detail: null, carrier: 'video' }),
  Object.freeze({ arm: 'contact_sheet', detail: 'high', carrier: 'image' }),
  Object.freeze({ arm: 'detail_low', detail: 'low', carrier: 'images' }),
]);

/** @type {number} Archive card body type. Dense B1 v2 price digits are smaller than this. */
const ARCHIVE_BODY_GLYPH_PX = 34;

/** @type {number} Archive card header type. Dense B1 v2 price digits are smaller than this. */
const ARCHIVE_HEADER_GLYPH_PX = 40;

/**
 * Price digits on a dense receipt, drawn on the original 640×480 card.
 * 18px stays readable on that raster and is below the archive 34px body and 40px header.
 * @type {number}
 */
const B1_V2_PRICE_GLYPH_PX = 18;

/** @type {readonly number[]} Each independent set is scored at both lengths. */
const B1_V2_SIZES = Object.freeze([10, 26]);

/** @type {number} Frames generated for one set. The size-10 cell uses the prefix. */
const B1_V2_POOL = 26;

/**
 * Archived Direct modality-token totals from W1.2 B1.
 * The per-source-frame estimate divides by the photo count, including the contact sheet (1080/26 = 41.538…, reported as 41.54).
 * @type {Readonly<Record<string, Readonly<Record<number, number>>>>}
 */
const B1_V2_ESTIMATE_MODALITY_TOKENS = Object.freeze({
  mp4_1fps: Object.freeze({ 10: 680, 26: 1768 }),
  contact_sheet: Object.freeze({ 10: 1102, 26: 1080 }),
  detail_low: Object.freeze({ 10: 2700, 26: 7020 }),
});

/**
 * Four photo sets. Seeds, payers, places, and goods are disjoint from each other and from the W1.1 word banks.
 * `targets` vary by set and size. They are not the archive pair `[0, mid, last]`.
 * Receipt indexes are dense SBP cards inside the set; at least one is also a scored target.
 * @type {readonly object[]}
 */
const B1_V2_SET_SPECS = Object.freeze([
  Object.freeze({
    set_id: 'b1v2-s1',
    seed: 0xB1125E01,
    subject: 'пекарня',
    payer: 'Иволга',
    goods: Object.freeze(['холст', 'нитки', 'пуговицы', 'тесьма', 'катушка', 'пяльцы']),
    receipt_indexes: Object.freeze([1, 5, 8, 14, 18, 22]),
    targets: Object.freeze({ 10: Object.freeze([1, 5, 8]), 26: Object.freeze([3, 14, 22]) }),
    words: Object.freeze({
      chat: Object.freeze(['крыльцо', 'булочная', 'лавка', 'сени']),
      route: Object.freeze(['мука', 'противень', 'выпечка', 'подоконник']),
      meme: Object.freeze(['теста', 'корочки', 'начинки', 'глазури']),
    }),
  }),
  Object.freeze({
    set_id: 'b1v2-s2',
    seed: 0xB1125E02,
    subject: 'оранжерея',
    payer: 'Незабудка',
    goods: Object.freeze(['грунт', 'семена', 'кашпо', 'шпалер', 'перлит', 'вермикулит']),
    receipt_indexes: Object.freeze([2, 4, 7, 9, 15, 18]),
    targets: Object.freeze({ 10: Object.freeze([2, 4, 7]), 26: Object.freeze([1, 9, 18]) }),
    words: Object.freeze({
      chat: Object.freeze(['горшок', 'лейка', 'рассада', 'парник']),
      route: Object.freeze(['торф', 'черенок', 'опыление', 'поддон']),
      meme: Object.freeze(['бутона', 'листвы', 'пыльцы', 'ростка']),
    }),
  }),
  Object.freeze({
    set_id: 'b1v2-s3',
    seed: 0xB1125E03,
    subject: 'мастерская',
    payer: 'Стружка',
    goods: Object.freeze(['шкант', 'наждак', 'штанген', 'киянка', 'рубанок', 'фуганок']),
    receipt_indexes: Object.freeze([0, 3, 6, 11, 16, 24]),
    targets: Object.freeze({ 10: Object.freeze([0, 3, 6]), 26: Object.freeze([5, 16, 24]) }),
    words: Object.freeze({
      chat: Object.freeze(['верстак', 'антресоль', 'чулан', 'навес']),
      route: Object.freeze(['стамеска', 'струбцина', 'заготовка', 'шлифовка']),
      meme: Object.freeze(['лака', 'клея', 'шпона', 'опилок']),
    }),
  }),
  Object.freeze({
    set_id: 'b1v2-s4',
    seed: 0xB1125E04,
    subject: 'пасека',
    payer: 'Улей',
    goods: Object.freeze(['сушь', 'нуклеус', 'роевня', 'решетка', 'кормушка', 'пыльцесбор']),
    receipt_indexes: Object.freeze([1, 6, 9, 11, 17, 20]),
    targets: Object.freeze({ 10: Object.freeze([1, 6, 9]), 26: Object.freeze([2, 11, 20]) }),
    words: Object.freeze({
      chat: Object.freeze(['омшаник', 'леток', 'палисад', 'чердак']),
      route: Object.freeze(['дымарь', 'вощина', 'медогонка', 'пасечник']),
      meme: Object.freeze(['мёда', 'перги', 'воска', 'прополиса']),
    }),
  }),
]);

const B1_V2_OTHER_KINDS = Object.freeze([
  'yandex_shift',
  'push_notice',
  'chat_screenshot',
  'route_card',
  'meme',
]);
const B2_ARMS = Object.freeze([
  Object.freeze({ arm: 'mp4_low', detail: 'low', carrier: 'video', mediaLevel: 'MEDIA_RESOLUTION_LOW' }),
  Object.freeze({ arm: 'mp4_high', detail: 'high', carrier: 'video', mediaLevel: 'MEDIA_RESOLUTION_HIGH' }),
  Object.freeze({ arm: 'vp8l_images', detail: 'low', carrier: 'webp', mediaLevel: 'MEDIA_RESOLUTION_LOW' }),
]);

/** Sparse canvas `image_pages` is omitted. B2 compares full-density G3T pages only. */
const B2_ARM_NOTE = 'image_pages sparse canvas arm is omitted. B2 arms are full-density G3T pages: mp4_low, mp4_high, and vp8l_images.';

const STAGE_A_PROMPT = [
  'Перепиши по порядку каждую отдельную карточку ролика.',
  'В ролике три карточки.',
  'Ответ — только JSON с полем cards: массив из трёх объектов с полями card и line.',
  'Поле card — крупный код карточки.',
  'Поле line — весь мелкий текст этой карточки, включая тариф.',
  'Объедини переносы строк одним пробелом.',
  'Не добавляй пояснений вне JSON.',
].join(' ');

const PAGE_FILLER = 'Мастерская ведёт учёт льняных лент и цветных лоскутов. ';

const SUBTITLE_AMOUNT = /(?<![\p{L}\p{N}_]|\d[.,])418(?![\p{L}\p{N}_]|[.,]\d)/u;

/**
 * OpenRouter Responses and Chat Completions JSON Schema.
 * @type {object}
 */
const CARDS_JSON_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['cards'],
  properties: {
    cards: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['card', 'line'],
        properties: {
          card: { type: 'string' },
          line: { type: 'string' },
        },
      },
    },
  },
});

/**
 * Direct Google `responseSchema` uses the Schema proto names.
 * @type {object}
 */
const CARDS_GOOGLE_SCHEMA = Object.freeze({
  type: 'OBJECT',
  required: ['cards'],
  properties: {
    cards: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        required: ['card', 'line'],
        properties: {
          card: { type: 'STRING' },
          line: { type: 'STRING' },
        },
      },
    },
  },
});

const PHOTO_JSON_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['answers'],
  properties: {
    answers: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['target_id', 'value'],
        properties: {
          target_id: { type: 'string' },
          value: { type: 'string' },
        },
      },
    },
  },
});

const PHOTO_GOOGLE_SCHEMA = Object.freeze({
  type: 'OBJECT',
  required: ['answers'],
  properties: {
    answers: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        required: ['target_id', 'value'],
        properties: {
          target_id: { type: 'STRING' },
          value: { type: 'STRING' },
        },
      },
    },
  },
});

const FACT_JSON_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['facts'],
  properties: {
    facts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['page', 'tariff'],
        properties: {
          page: { type: 'integer' },
          tariff: { type: 'string' },
        },
      },
    },
  },
});

const FACT_GOOGLE_SCHEMA = Object.freeze({
  type: 'OBJECT',
  required: ['facts'],
  properties: {
    facts: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        required: ['page', 'tariff'],
        properties: {
          page: { type: 'INTEGER' },
          tariff: { type: 'STRING' },
        },
      },
    },
  },
});

/** @type {{ clips: object[], byId: Map<string, object> }|null} */
let bundleCache = null;

/** @type {object[]|null} */
let photoPoolCache = null;

/** @type {Map<string, import('@napi-rs/canvas').Canvas>} */
const photoBaseCache = new Map();

/**
 * B1 v2 canvases. Keys include the set id, and this map is not `photoBaseCache`.
 * A stale archive or set-1 key therefore cannot redraw another set.
 * @type {Map<string, import('@napi-rs/canvas').Canvas>}
 */
const b1V2FrameCache = new Map();

/** @type {{ spec: object, items: object[] }[]|null} */
let b1V2CorpusCache = null;

/** @type {Map<number, { rasters: object[], webp: { bytes: Buffer, mime: string }[]|null, mp4: Buffer|null }>} */
const densePageCache = new Map();

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function plainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function collapseSpace(value) {
  return String(value ?? '').trim().replace(/\s+/gu, ' ');
}

/**
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
function clipChars(text, max) {
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max).join('') : text;
}

/**
 * Unicode Levenshtein distance. The inputs are already space-normalized strings.
 * @param {string} left
 * @param {string} right
 * @returns {number}
 */
function levenshtein(left, right) {
  const a = Array.from(left);
  const b = Array.from(right);
  const columns = b.length + 1;
  const previous = new Uint32Array(columns);
  const current = new Uint32Array(columns);
  for (let column = 0; column < columns; column += 1) previous[column] = column;
  for (let row = 1; row <= a.length; row += 1) {
    current[0] = row;
    const char = a[row - 1];
    for (let column = 1; column < columns; column += 1) {
      const cost = char === b[column - 1] ? 0 : 1;
      const deletion = previous[column] + 1;
      const insertion = current[column - 1] + 1;
      const substitution = previous[column - 1] + cost;
      current[column] = Math.min(deletion, insertion, substitution);
    }
    previous.set(current);
  }
  return previous[b.length];
}

/**
 * Normalized Levenshtein. The denominator is the expected character count.
 * An empty expected string is 0 when the actual string is empty and 1 otherwise.
 * @param {unknown} expected
 * @param {unknown} actual
 * @returns {number}
 */
export function cer(expected, actual) {
  const gold = collapseSpace(expected);
  const got = clipChars(collapseSpace(actual), 4096);
  const goldLength = Array.from(gold).length;
  if (goldLength === 0) return Array.from(got).length === 0 ? 0 : 1;
  return levenshtein(gold, got) / goldLength;
}

/**
 * @param {string} id
 * @returns {'offset'|'short'|'steady'}
 */
function timingOf(id) {
  if (id.includes('-offset')) return 'offset';
  if (id.includes('-short')) return 'short';
  return 'steady';
}

/**
 * @param {unknown} value
 * @returns {'openrouter'|'direct'|string}
 */
function normalizeRoute(value) {
  if (value === 'direct-google' || value === 'direct') return 'direct';
  if (value === 'openrouter') return 'openrouter';
  return String(value ?? '');
}

/**
 * @param {unknown} answer
 * @returns {{ ok?: boolean, value?: unknown }}
 */
function coerceParsed(answer) {
  if (plainObject(answer) && Object.hasOwn(answer, 'ok') && Object.hasOwn(answer, 'value')) {
    return /** @type {{ ok?: boolean, value?: unknown }} */ (answer);
  }
  if (typeof answer === 'string') return parseModelJson(answer);
  if (plainObject(answer) || Array.isArray(answer)) return { ok: true, value: answer };
  return parseModelJson('');
}

/**
 * @param {{ ok?: boolean, value?: unknown }} parsed
 * @returns {{ card: string, line: string }[]}
 */
function readCards(parsed) {
  if (parsed?.ok !== true) return [];
  const value = parsed.value;
  const list = Array.isArray(value)
    ? value
    : plainObject(value) && Array.isArray(/** @type {{ cards?: unknown }} */ (value).cards)
      ? /** @type {{ cards: unknown[] }} */ (value).cards
      : [];
  /** @type {{ card: string, line: string }[]} */
  const rows = [];
  for (const item of list.slice(0, 30)) {
    if (!plainObject(item)) continue;
    const card = typeof item.card === 'string' ? item.card.trim() : '';
    const line = typeof item.line === 'string' ? item.line : '';
    if (card.length === 0 && line.length === 0) continue;
    rows.push({ card, line });
  }
  return rows;
}

/**
 * Grades one silent-clip reply.
 * Canaries must occupy the three gold positions in order.
 * CER matches a line to its canary, so a reorder can still have CER 0.
 * `video_tokens_per_frame` divides native video tokens by the 3 source cards.
 * @param {unknown} answer Raw text, a `parseModelJson` result, or an object.
 * @param {{ card: string, line: string }[]} gold
 * @param {{ video_tokens?: number|null }|null} [usage]
 * @returns {object}
 */
export function gradeVideoAnswer(answer, gold, usage = null) {
  if (!Array.isArray(gold) || gold.length !== SOURCE_FRAMES) {
    throw new TypeError('gradeVideoAnswer expects 3 gold cards');
  }
  const parsed = coerceParsed(answer);
  const rows = readCards(parsed);
  /** @type {Set<number>} */
  const used = new Set();
  const lines = gold.map((item, goldIndex) => {
    const index = rows.findIndex((row, rowIndex) => !used.has(rowIndex) && row.card === item.card);
    if (index >= 0) used.add(index);
    const got = index >= 0 ? rows[index].line : '';
    const expected = collapseSpace(item.line);
    const actual = clipChars(collapseSpace(got), 4096);
    const edits = levenshtein(expected, actual);
    const chars = Array.from(expected).length;
    return {
      card: item.card,
      ordinal: index,
      read: index >= 0,
      in_order: index === goldIndex,
      edits,
      chars,
      cer: chars === 0 ? (Array.from(actual).length === 0 ? 0 : 1) : edits / chars,
    };
  });
  let extraChars = 0;
  rows.forEach((row, index) => {
    if (!used.has(index)) extraChars += Array.from(collapseSpace(row.line)).length;
  });
  const edits = lines.reduce((sum, line) => sum + line.edits, extraChars);
  const chars = lines.reduce((sum, line) => sum + line.chars, 0);
  const canaryOrderOk = parsed.ok === true
    && rows.length === gold.length
    && gold.every((item, index) => rows[index].card === item.card);
  const videoTokens = usage && typeof usage.video_tokens === 'number' && Number.isFinite(usage.video_tokens)
    ? usage.video_tokens
    : null;
  const perFrame = videoTokens == null ? null : videoTokens / SOURCE_FRAMES;
  const subtitleSeen = rows.some((row) => SUBTITLE_AMOUNT.test(row.line) || SUBTITLE_AMOUNT.test(collapseSpace(row.line)));
  return {
    invalid_format: parsed.ok !== true,
    canary_order_ok: canaryOrderOk,
    exact_cards: canaryOrderOk && lines.every((line) => line.edits === 0) && extraChars === 0,
    cer: chars === 0 ? 1 : edits / chars,
    line_cers: lines.map((line) => line.cer),
    lines,
    video_tokens: videoTokens,
    frames_source: SOURCE_FRAMES,
    video_tokens_per_frame: perFrame,
    billing_ok: videoTokens != null && perFrame != null && perFrame <= VTOK_PER_FRAME_LIMIT,
    subtitle_value_seen: subtitleSeen,
  };
}

/**
 * @param {number[]} values
 * @returns {number|null}
 */
function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * @param {object} row
 * @returns {number|null}
 */
function readVideoTokens(row) {
  if (typeof row.video_tokens === 'number' && Number.isFinite(row.video_tokens)) return row.video_tokens;
  if (plainObject(row.usage) && typeof row.usage.video_tokens === 'number' && Number.isFinite(row.usage.video_tokens)) {
    return row.usage.video_tokens;
  }
  return null;
}

/**
 * @param {object} row
 * @returns {number|null}
 */
function readPerFrame(row) {
  if (typeof row.video_tokens_per_frame === 'number' && Number.isFinite(row.video_tokens_per_frame)) {
    return row.video_tokens_per_frame;
  }
  const tokens = readVideoTokens(row);
  return tokens == null ? null : tokens / SOURCE_FRAMES;
}

/**
 * @param {object[]} rows
 * @param {readonly string[]} steadyIds
 * @returns {object}
 */
/**
 * Prefers an HTTP 2xx row over a later non-2xx row, then an `ok` row, then the later timestamp.
 * @param {object|undefined} previous
 * @param {object} row
 * @returns {object}
 */
function preferMeasurement(previous, row) {
  if (!previous) return row;
  const previousHttp = http2xx(previous);
  const nextHttp = http2xx(row);
  if (nextHttp !== previousHttp) return nextHttp ? row : previous;
  if ((row.ok === true) !== (previous.ok === true)) return row.ok === true ? row : previous;
  const at = typeof row.at === 'number' ? row.at : 0;
  const previousAt = typeof previous.at === 'number' ? previous.at : -1;
  return at >= previousAt ? row : previous;
}

/**
 * @param {object|undefined} row
 * @returns {boolean}
 */
function http2xx(row) {
  return Number.isInteger(row?.http_status) && row.http_status >= 200 && row.http_status < 300;
}

function judgeRoute(rows, steadyIds) {
  /** @type {Map<string, object>} */
  const latest = new Map();
  for (const row of rows) {
    const clipId = typeof row.clip_id === 'string' ? row.clip_id : '';
    if (!steadyIds.includes(clipId)) continue;
    latest.set(clipId, preferMeasurement(latest.get(clipId), row));
  }
  /** @type {object[]} */
  const measured = [];
  let unmeasured = 0;
  for (const clipId of steadyIds) {
    const row = latest.get(clipId);
    // * HTTP 2xx is a measured answer, including an empty or unparsable body. A non-2xx row is unmeasured.
    const httpOk = Number.isInteger(row?.http_status) && row.http_status >= 200 && row.http_status < 300;
    if (!row || (row.ok !== true && !httpOk)) {
      unmeasured += 1;
      continue;
    }
    measured.push({
      clip_id: clipId,
      canary: row.canary_order_ok === true,
      cer: typeof row.cer === 'number' && Number.isFinite(row.cer) ? row.cer : null,
      video_tokens: readVideoTokens(row),
      video_tokens_per_frame: readPerFrame(row),
    });
  }
  const cerValues = measured.map((item) => item.cer).filter((value) => value != null);
  const perFrames = measured.map((item) => item.video_tokens_per_frame).filter((value) => value != null);
  const summary = {
    steady_expected: steadyIds.length,
    steady_present: measured.length,
    unmeasured,
    canary_ok: measured.length > 0 && measured.every((item) => item.canary),
    canary_rate: measured.length === 0 ? null : measured.filter((item) => item.canary).length / measured.length,
    median_cer: median(/** @type {number[]} */ (cerValues)),
    max_cer: cerValues.length === 0 ? null : Math.max(.../** @type {number[]} */ (cerValues)),
    max_video_tokens_per_frame: perFrames.length === 0 ? null : Math.max(.../** @type {number[]} */ (perFrames)),
    clips: measured,
  };
  const canaryBreach = measured.some((item) => item.canary === false);
  const cerBreach = measured.some((item) => item.cer != null && item.cer > CER_LIMIT);
  const billingBreach = measured.some((item) => item.video_tokens_per_frame != null && item.video_tokens_per_frame > VTOK_PER_FRAME_LIMIT);
  if (measured.length !== steadyIds.length) {
    if (canaryBreach) return { ...summary, verdict: 'NO-GO', reason: 'canary_order' };
    if (cerBreach) return { ...summary, verdict: 'NO-GO', reason: 'max_cer' };
    if (billingBreach) return { ...summary, verdict: 'NO-GO', reason: 'video_tokens_per_frame' };
    return { ...summary, verdict: 'INCONCLUSIVE', reason: unmeasured === steadyIds.length ? 'no_measured_steady_clips' : 'incomplete_steady_set' };
  }
  if (canaryBreach) return { ...summary, verdict: 'NO-GO', reason: 'canary_order' };
  if (measured.some((item) => item.cer == null)) {
    return { ...summary, verdict: 'INCONCLUSIVE', reason: 'missing_cer' };
  }
  // * median_cer stays on the summary for the report. The pass uses the worst clip.
  if (summary.max_cer == null || summary.max_cer > CER_LIMIT) {
    return { ...summary, verdict: 'NO-GO', reason: 'max_cer' };
  }
  if (billingBreach) return { ...summary, verdict: 'NO-GO', reason: 'video_tokens_per_frame' };
  if (measured.some((item) => item.video_tokens == null)) {
    return { ...summary, verdict: 'INCONCLUSIVE', reason: 'video_tokens_null' };
  }
  return { ...summary, verdict: 'GO', reason: 'canary_cer_billing' };
}

/**
 * Stage A gate. Steady 1 FPS clips are the ids that contain `-steady` (including the SRT clip).
 * Offset and short clips stay in the journal and do not decide the gate.
 * GO requires every steady clip in order, max CER <= 0.05, and video tokens <= 280 per source card.
 * `median_cer` is reported and does not decide the verdict.
 * A non-2xx row is unmeasured. Overall GO when either route is GO. NO-GO when both routes are NO-GO. Otherwise INCONCLUSIVE.
 * @param {object[]} records
 * @returns {{ pass: boolean, verdict: 'GO'|'INCONCLUSIVE'|'NO-GO', routes: Record<string, object>, steady_ids: string[] }}
 */
export function gateStageA(records) {
  const list = Array.isArray(records) ? records : [];
  const steadyIds = STAGE_A_CLIPS.filter((id) => id.includes('-steady'));
  const rows = list.filter((row) => row && row.event === 'result' && row.wave === WAVE && row.stage === 'A');
  /** @type {Record<string, object>} */
  const routes = {};
  for (const route of ROUTES) {
    routes[route] = judgeRoute(rows.filter((row) => normalizeRoute(row.route) === route), steadyIds);
  }
  const verdicts = ROUTES.map((route) => routes[route].verdict);
  let verdict = 'INCONCLUSIVE';
  if (verdicts.includes('GO')) verdict = 'GO';
  else if (verdicts.every((item) => item === 'NO-GO')) verdict = 'NO-GO';
  return {
    pass: verdict === 'GO',
    verdict: /** @type {'GO'|'INCONCLUSIVE'|'NO-GO'} */ (verdict),
    routes,
    steady_ids: steadyIds,
  };
}

/**
 * @param {Buffer} buffer
 * @returns {string}
 */
function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/**
 * Loads the frozen W2 bundle and checks the 14 silent clips.
 * Gold lines and canaries come from each asset. MP4 bytes stay on the clip for live dispatch.
 * @returns {{ clips: object[], byId: Map<string, object> }}
 */
export function loadMediaBundle() {
  if (bundleCache) return bundleCache;
  const packed = readFileSync(fileURLToPath(BUNDLE_URL));
  const text = gunzipSync(packed, { maxOutputLength: 32_000_000 }).toString('utf8');
  const corpus = JSON.parse(text);
  if (!plainObject(corpus) || !plainObject(corpus.assets)) {
    throw new Error('W2 media bundle has no assets object');
  }
  const assets = /** @type {Record<string, object>} */ (corpus.assets);
  const videoIds = Object.keys(assets).filter((id) => assets[id]?.kind === 'video');
  if (videoIds.length !== STAGE_A_CLIPS.length) {
    throw new Error(`expected ${STAGE_A_CLIPS.length} video clips, found ${videoIds.length}`);
  }
  /** @type {object[]} */
  const clips = [];
  for (const id of STAGE_A_CLIPS) {
    const asset = assets[id];
    if (!asset || asset.kind !== 'video') throw new Error(`missing clip ${id}`);
    if (typeof asset.data !== 'string' || asset.mime !== 'video/mp4') throw new Error(`clip ${id} is not video/mp4`);
    const buffer = Buffer.from(asset.data, 'base64');
    if (buffer.length !== asset.bytes) throw new Error(`clip ${id} byte length mismatch`);
    if (sha256(buffer) !== asset.sha256) throw new Error(`clip ${id} sha256 mismatch`);
    if (!Array.isArray(asset.gold) || asset.gold.length !== SOURCE_FRAMES) throw new Error(`clip ${id} gold is not 3 cards`);
    const gold = asset.gold.map((item, index) => {
      if (!plainObject(item) || item.card !== CANARIES[index] || typeof item.line !== 'string' || item.line.length === 0) {
        throw new Error(`clip ${id} gold card ${index} is not ${CANARIES[index]}`);
      }
      return { card: item.card, line: item.line };
    });
    const timing = timingOf(id);
    const expectFps = timing === 'steady' ? 1 : 4;
    if (asset.source_fps !== expectFps) throw new Error(`clip ${id} source_fps ${asset.source_fps} != ${expectFps}`);
    const expectSubtitle = id.endsWith('-srt');
    if (expectSubtitle && asset.subtitle !== 'embedded_mov_text') throw new Error(`clip ${id} is missing mov_text`);
    if (!expectSubtitle && asset.subtitle != null) throw new Error(`clip ${id} has an unexpected subtitle`);
    clips.push({
      id,
      codec: asset.codec,
      height: asset.height,
      width: asset.width,
      density_chars: asset.density_chars,
      source_fps: asset.source_fps,
      duration: asset.duration,
      subtitle: asset.subtitle ?? null,
      timing,
      steady: asset.source_fps === 1,
      gold,
      buffer,
    });
  }
  bundleCache = { clips, byId: new Map(clips.map((clip) => [clip.id, clip])) };
  return bundleCache;
}

/**
 * @returns {object[]}
 */
function photoPool() {
  if (photoPoolCache) return photoPoolCache;
  /** @type {object[]} */
  const pool = [];
  const seen = new Set();
  for (const chat of buildChats()) {
    for (const media of chat.media) {
      if (media.duplicate_of != null) continue;
      const key = media.render?.cache_key;
      if (typeof key !== 'string' || seen.has(key)) continue;
      seen.add(key);
      pool.push({
        cache_key: key,
        kind: media.kind,
        gold: media.gold,
        render: media.render,
      });
    }
  }
  if (pool.length < 26) throw new Error(`photo pool has ${pool.length} images, need 26`);
  photoPoolCache = pool;
  return pool;
}

/**
 * @param {string} kind
 * @param {number} frameIndex
 * @returns {string}
 */
function frameQuestion(kind, frameIndex) {
  const label = `кадре ${frameIndex + 1}`;
  if (kind === 'sbp_receipt') return `Какая сумма чека СБП на ${label}? Верни четыре цифры слитно, без валюты.`;
  if (kind === 'yandex_shift') return `Какой итог за смену Яндекс на ${label}? Верни четыре цифры слитно, без валюты.`;
  if (kind === 'push_notice') return `Какое новое время на пуше на ${label}? Формат ЧЧ:ММ.`;
  if (kind === 'chat_screenshot') return `Какое одно слово называет место входа в переписке на ${label}?`;
  if (kind === 'route_card') return `Какое одно слово названо причиной на карточке маршрута на ${label}?`;
  if (kind === 'meme') {
    return `Какое одно слово стоит после «До» в строке под словом РЕАЛЬНОСТЬ на меме на ${label}?`;
  }
  if (kind === 'object_box') return `Какой цвет короба на фото на ${label}? Одно слово.`;
  if (kind === 'object_bike') return `Какой цвет велосипеда на фото на ${label}? Одно слово.`;
  if (kind === 'object_damage') return `Какой угол порван на фото повреждения на ${label}?`;
  throw new Error(`no slideshow question for ${kind}`);
}

/**
 * @param {object[]} set
 * @param {number} count
 * @returns {object[]}
 */
function photoTargets(set, count) {
  const indexes = [0, Math.floor((count - 1) / 2), count - 1];
  return indexes.map((index) => {
    const item = set[index];
    return {
      target_id: `b1-${count}-f${index}`,
      frame_index: index,
      kind: item.kind,
      gold: item.gold,
      question: frameQuestion(item.kind, index),
    };
  });
}

/**
 * Mulberry32. The B2 tariff sequence is a seeded draw, not a function of the page index.
 * @param {number} seed
 * @returns {() => number}
 */
function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Draws one shared list of 3-digit and 4-digit tariffs.
 * A value equal to `400 + page` is skipped so the gold is not that formula.
 * @param {number} count
 * @returns {readonly string[]}
 */
function drawTariffs(count) {
  const rng = mulberry32(B2_TARIFF_SEED);
  /** @type {string[]} */
  const tariffs = [];
  const used = new Set();
  let guard = 0;
  while (tariffs.length < count) {
    guard += 1;
    if (guard > 10000) throw new Error('B2 tariff draw did not finish');
    const threeDigits = rng() < 0.5;
    const value = threeDigits
      ? 100 + Math.floor(rng() * 900)
      : 1000 + Math.floor(rng() * 9000);
    const tariff = String(value);
    const page = tariffs.length + 1;
    if (used.has(tariff) || tariff === String(400 + page)) continue;
    used.add(tariff);
    tariffs.push(tariff);
  }
  return Object.freeze(tariffs);
}

/** @type {readonly string[]} Shared by the 5-page and 20-page corpora. Page 1 is the first draw. */
const B2_TARIFFS = drawTariffs(20);

/**
 * One G3T page is `cols * rows` code points, filled after the tariff label.
 * Pages are concatenated with no newlines so reflow does not insert the sentinel between them.
 * @param {readonly string[]} tariffs
 * @param {number} cols
 * @param {number} rows
 * @returns {string}
 */
function denseDocument(tariffs, cols, rows) {
  const pageChars = cols * rows;
  if (!Number.isInteger(pageChars) || pageChars < 80) throw new Error('G3T page capacity is too small');
  const filler = Array.from(PAGE_FILLER.trim());
  if (filler.length === 0) throw new Error('dense filler is empty');
  return tariffs.map((tariff, index) => {
    const chars = Array.from(`Страница ${index + 1}. Тариф ${tariff}. `);
    if (chars.length >= pageChars) throw new Error(`tariff label does not fit a G3T page ${index + 1}`);
    let cursor = 0;
    while (chars.length < pageChars) {
      chars.push(filler[cursor % filler.length]);
      cursor += 1;
    }
    return chars.join('');
  }).join('');
}

/**
 * @param {number} pageCount
 * @returns {number[]}
 */
function factPageNumbers(pageCount) {
  return [1, Math.ceil(pageCount / 2), pageCount];
}

/**
 * @param {number} pageCount
 * @returns {object[]}
 */
function pageTargets(pageCount) {
  return factPageNumbers(pageCount).map((page) => ({
    target_id: `b2-${pageCount}-p${page}`,
    page,
    gold: B2_TARIFFS[page - 1],
    question: `Какой тариф напечатан рядом с пометкой «Страница ${page}»? Только цифры.`,
  }));
}

/**
 * @param {object[]} targets
 * @returns {string}
 */
function photoPrompt(targets) {
  const lines = [
    'Ответ — только JSON с полем answers.',
    'На каждый target_id верни строку value.',
    'Если не уверен, value должен быть "?".',
    'Цифры пиши слитно, без пробелов и без знака валюты.',
  ];
  for (const target of targets) lines.push(`target_id=${target.target_id}. ${target.question}`);
  return lines.join('\n');
}

/**
 * @param {object[]} targets
 * @returns {string}
 */
function pagePrompt(targets) {
  const pages = targets.map((target) => target.page).join(', ');
  return [
    'Прочитай страницы документа.',
    'Ответ — только JSON с полем facts: массив объектов page и tariff.',
    'tariff — только цифры тарифа рядом с пометкой «Страница N».',
    `Верни факты для страниц ${pages}.`,
    ...targets.map((target) => target.question),
  ].join('\n');
}

/**
 * Builds stage A and stage B cells. Stage B is listed even when the gate is still closed.
 * Encoding and network I/O happen later, and only for a live run.
 * @returns {{ wave: string, stage_a: object[], stage_b: object[] }}
 */
export function buildPlan() {
  const bundle = loadMediaBundle();
  /** @type {object[]} */
  const stageA = [];
  for (const clip of bundle.clips) {
    for (const route of ROUTES) {
      stageA.push({
        cell_id: `A:${route}:${clip.id}`,
        stage: 'A',
        route,
        arm: clip.id,
        clip_id: clip.id,
        codec: clip.codec,
        height: clip.height,
        width: clip.width,
        density_chars: clip.density_chars,
        source_fps: clip.source_fps,
        timing: clip.timing,
        steady: clip.steady,
        subtitle: clip.subtitle,
        gold: clip.gold,
        frames_source: SOURCE_FRAMES,
        carrier: 'video',
        detail: null,
      });
    }
  }
  if (stageA.length !== STAGE_A_CLIPS.length * ROUTES.length) {
    throw new Error(`stage A planned ${stageA.length} cells`);
  }
  const pool = photoPool();
  /** @type {object[]} */
  const stageB = [];
  for (const count of B1_COUNTS) {
    const set = pool.slice(0, count);
    const targets = photoTargets(set, count);
    for (const spec of B1_ARMS) {
      for (const route of ROUTES) {
        stageB.push({
          cell_id: `B1:${route}:${spec.arm}:n${count}`,
          stage: 'B1',
          route,
          arm: spec.arm,
          carrier: spec.carrier,
          detail: spec.detail,
          set_size: count,
          targets,
          prompt: photoPrompt(targets),
          schema_name: 'photo_answers',
        });
      }
    }
  }
  for (const pageCount of B2_PAGE_COUNTS) {
    const tariffs = B2_TARIFFS.slice(0, pageCount);
    const targets = pageTargets(pageCount);
    const prompt = pagePrompt(targets);
    for (const spec of B2_ARMS) {
      for (const route of ROUTES) {
        stageB.push({
          cell_id: `B2:${route}:${spec.arm}:p${pageCount}`,
          stage: 'B2',
          route,
          arm: spec.arm,
          carrier: spec.carrier,
          detail: spec.detail,
          page_count: pageCount,
          tariffs,
          targets,
          prompt,
          schema_name: 'page_facts',
          media_level: spec.mediaLevel,
        });
      }
    }
  }
  assertTariffGlass(stageB);
  assertMemeQuestions(stageB);
  return { wave: WAVE, stage_a: stageA, stage_b: stageB };
}

/**
 * The question text names the page label and does not contain the tariff digits.
 * @param {object[]} stageB
 * @returns {void}
 */
function assertTariffGlass(stageB) {
  const cells = stageB.filter((cell) => cell.stage === 'B2');
  const longCell = cells.find((cell) => cell.page_count === 20);
  const shortCell = cells.find((cell) => cell.page_count === 5);
  if (!longCell || !shortCell) throw new Error('B2 plan is missing a page set');
  if (longCell.tariffs.length !== 20 || shortCell.tariffs.length !== 5) throw new Error('B2 tariff list length mismatch');
  if (shortCell.tariffs.some((tariff, index) => tariff !== longCell.tariffs[index])) {
    throw new Error('B2 short corpus tariffs diverge from the shared draw');
  }
  const seen = new Set();
  longCell.tariffs.forEach((tariff, index) => {
    if (!/^\d{3,4}$/u.test(tariff)) throw new Error('B2 tariff is not 3 or 4 digits');
    if (tariff === String(400 + index + 1)) throw new Error('B2 tariff follows 400+page');
    if (seen.has(tariff)) throw new Error('B2 tariff is repeated');
    seen.add(tariff);
  });
  for (const cell of cells) {
    for (const target of cell.targets) {
      const leak = new RegExp(`(?<!\\d)${target.gold}(?!\\d)`, 'u');
      if (leak.test(cell.prompt)) throw new Error(`B2 prompt reveals the tariff for page ${target.page}`);
    }
  }
}

/**
 * The meme question names the line under РЕАЛЬНОСТЬ and does not contain the decoy word заката.
 * @param {object[]} stageB
 * @returns {void}
 */
function assertMemeQuestions(stageB) {
  const template = frameQuestion('meme', 0);
  if (!template.includes('РЕАЛЬНОСТЬ') || !template.includes('«До»') || template.toLowerCase().includes('заката')) {
    throw new Error('meme question template does not name the target line');
  }
  const memeTargets = stageB
    .filter((cell) => cell.stage === 'B1')
    .flatMap((cell) => cell.targets)
    .filter((target) => target.kind === 'meme');
  if (memeTargets.length === 0) return;
  for (const target of memeTargets) {
    if (!target.question.includes('РЕАЛЬНОСТЬ') || !target.question.includes('«До»')) {
      throw new Error('meme question does not name the target line');
    }
    if (target.question.toLowerCase().includes('заката')) {
      throw new Error('meme question collides with the decoy word заката');
    }
    if (target.question.toLowerCase().includes(String(target.gold).toLowerCase())) {
      throw new Error('meme question contains its gold word');
    }
  }
}

/**
 * @param {Set<string>} used
 * @param {unknown} value
 * @returns {void}
 */
function forbidGold(used, value) {
  used.add(normalizeGrade(value));
}

/**
 * @param {Set<string>} used
 * @param {unknown} value
 * @returns {boolean}
 */
function goldTaken(used, value) {
  return used.has(normalizeGrade(value));
}

/**
 * @param {() => number} rng
 * @param {Set<string>} used
 * @returns {string}
 */
function takeB1V2Amount(rng, used) {
  for (let attempt = 0; attempt < 4000; attempt += 1) {
    const text = String(1000 + Math.floor(rng() * 9000));
    if (goldTaken(used, text)) continue;
    forbidGold(used, text);
    return text;
  }
  throw new Error('B1 v2 amount space exhausted');
}

/**
 * @param {() => number} rng
 * @param {Set<string>} used
 * @returns {string}
 */
function takeB1V2Time(rng, used) {
  for (let attempt = 0; attempt < 4000; attempt += 1) {
    const hour = Math.floor(rng() * 24);
    const minute = Math.floor(rng() * 60);
    const text = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    if (goldTaken(used, text)) continue;
    forbidGold(used, text);
    return text;
  }
  throw new Error('B1 v2 time space exhausted');
}

/**
 * @param {readonly string[]} bank
 * @param {number} slot
 * @param {Set<string>} used
 * @param {string} setId
 * @returns {string}
 */
function takeB1V2Word(bank, slot, used, setId) {
  const word = bank[slot];
  if (typeof word !== 'string' || word.length === 0) {
    throw new Error(`B1 v2 ${setId} word bank has no slot ${slot}`);
  }
  if (goldTaken(used, word) || word.toLowerCase().includes('заката')) {
    throw new Error(`B1 v2 ${setId} reuses subject ${word}`);
  }
  forbidGold(used, word);
  return word;
}

/**
 * Builds 26 synthetic frames for one set. Dense receipts keep the price digits out of the 15px lines.
 * @param {object} spec
 * @param {Set<string>} used
 * @returns {object[]}
 */
function buildB1V2Items(spec, used) {
  const rng = mulberry32(spec.seed);
  const receiptIndexes = new Set(spec.receipt_indexes);
  /** @type {Record<string, number>} */
  const counters = {
    yandex_shift: 0,
    push_notice: 0,
    chat_screenshot: 0,
    route_card: 0,
    meme: 0,
  };
  /** @type {object[]} */
  const items = [];
  let others = 0;
  for (let index = 0; index < B1_V2_POOL; index += 1) {
    const cachePrefix = `b1v2:${spec.set_id}:${index}`;
    if (receiptIndexes.has(index)) {
      const gold = takeB1V2Amount(rng, used);
      items.push({
        kind: 'sbp_receipt',
        dense: true,
        price_glyph_px: B1_V2_PRICE_GLYPH_PX,
        gold,
        cache_key: `${cachePrefix}:sbp_receipt:${gold}`,
        subject: spec.subject,
        payer: spec.payer,
        lines: [
          spec.subject,
          `Плательщик ${spec.payer}`,
          'Чек учебного перевода',
          ...spec.goods.map((good) => `Позиция ${good}`),
          'Комиссия отсутствует',
          'Статус исполнен',
        ],
      });
      continue;
    }
    const kind = B1_V2_OTHER_KINDS[others % B1_V2_OTHER_KINDS.length];
    const slot = counters[kind];
    counters[kind] += 1;
    others += 1;
    const style = CARD_STYLE[kind];
    if (kind === 'yandex_shift') {
      const orders = takeB1V2Amount(rng, used);
      const gold = takeB1V2Amount(rng, used);
      items.push({
        kind,
        dense: false,
        price_glyph_px: null,
        gold,
        cache_key: `${cachePrefix}:yandex_shift:${gold}`,
        header: style.header,
        meme: style.meme,
        lines: ['Яндекс Про', spec.subject, `Заказы ${orders} руб.`, `Итого ${gold} руб.`],
      });
      continue;
    }
    if (kind === 'push_notice') {
      const gold = takeB1V2Time(rng, used);
      const prior = takeB1V2Time(rng, used);
      items.push({
        kind,
        dense: false,
        price_glyph_px: null,
        gold,
        cache_key: `${cachePrefix}:push_notice:${gold}`,
        header: style.header,
        meme: style.meme,
        lines: ['Пуш', spec.subject, `Новый час ${gold}`, `Было ${prior}`],
      });
      continue;
    }
    if (kind === 'chat_screenshot') {
      const gold = takeB1V2Word(spec.words.chat, slot, used, spec.set_id);
      items.push({
        kind,
        dense: false,
        price_glyph_px: null,
        gold,
        cache_key: `${cachePrefix}:chat_screenshot:${gold}`,
        header: style.header,
        meme: style.meme,
        lines: ['Чат', spec.subject, `Идите через ${gold}`, 'Конец записи'],
      });
      continue;
    }
    if (kind === 'route_card') {
      const gold = takeB1V2Word(spec.words.route, slot, used, spec.set_id);
      items.push({
        kind,
        dense: false,
        price_glyph_px: null,
        gold,
        cache_key: `${cachePrefix}:route_card:${gold}`,
        header: style.header,
        meme: style.meme,
        lines: ['Маршрут', spec.subject, 'Вины нет', `Причина: ${gold}`],
      });
      continue;
    }
    const gold = takeB1V2Word(spec.words.meme, slot, used, spec.set_id);
    items.push({
      kind: 'meme',
      dense: false,
      price_glyph_px: null,
      gold,
      cache_key: `${cachePrefix}:meme:${gold}`,
      header: style.header,
      meme: true,
      lines: ['ОЖИДАНИЕ', 'Ждали долго', 'РЕАЛЬНОСТЬ', `До ${gold}`],
    });
  }
  if (items.length !== B1_V2_POOL) throw new Error(`B1 v2 ${spec.set_id} built ${items.length} frames`);
  return items;
}

/**
 * @returns {{ gold: Set<string>, cacheKeys: Set<string> }}
 */
function archivePhotoIdentity() {
  /** @type {Set<string>} */
  const gold = new Set();
  /** @type {Set<string>} */
  const cacheKeys = new Set();
  for (const item of photoPool()) {
    if (item.gold != null) gold.add(normalizeGrade(item.gold));
    if (typeof item.cache_key === 'string') cacheKeys.add(item.cache_key);
  }
  return { gold, cacheKeys };
}

/**
 * @param {{ spec: object, items: object[] }[]} corpora
 * @param {Set<string>} archiveKeys
 * @returns {void}
 */
function assertB1V2Corpora(corpora, archiveKeys) {
  if (corpora.length !== B1_V2_SET_SPECS.length) throw new Error('B1 v2 set count drifted');
  /** @type {Set<number>} */
  const seeds = new Set();
  /** @type {Set<string>} */
  const subjects = new Set();
  /** @type {Set<string>} */
  const keys = new Set();
  for (const corpus of corpora) {
    const spec = corpus.spec;
    if (seeds.has(spec.seed) || spec.seed === B2_TARIFF_SEED) {
      throw new Error(`B1 v2 seed reused: ${spec.set_id}`);
    }
    seeds.add(spec.seed);
    if (subjects.has(spec.subject)) throw new Error(`B1 v2 subject reused: ${spec.subject}`);
    subjects.add(spec.subject);
    if (corpus.items.length !== B1_V2_POOL) throw new Error(`B1 v2 ${spec.set_id} length`);
    /** @type {number[]} */
    const dense = [];
    for (let index = 0; index < corpus.items.length; index += 1) {
      const item = corpus.items[index];
      if (keys.has(item.cache_key) || archiveKeys.has(item.cache_key)) {
        throw new Error(`B1 v2 cache key collides: ${item.cache_key}`);
      }
      if (!item.cache_key.startsWith(`b1v2:${spec.set_id}:${index}:`)) {
        throw new Error(`B1 v2 cache key is not bound to ${spec.set_id} frame ${index}`);
      }
      keys.add(item.cache_key);
      if (item.dense !== true) continue;
      if (item.kind !== 'sbp_receipt' || item.price_glyph_px !== B1_V2_PRICE_GLYPH_PX) {
        throw new Error(`B1 v2 dense receipt glyph drifted at ${spec.set_id}:${index}`);
      }
      if (item.price_glyph_px >= ARCHIVE_BODY_GLYPH_PX || item.price_glyph_px >= ARCHIVE_HEADER_GLYPH_PX) {
        throw new Error('B1 v2 price glyph is not smaller than the archive type');
      }
      if (item.lines.some((line) => /\d/u.test(String(line)) || String(line).includes(item.gold))) {
        throw new Error(`B1 v2 dense receipt paints the price outside the ${B1_V2_PRICE_GLYPH_PX}px glyphs`);
      }
      dense.push(index);
    }
    const expected = [...spec.receipt_indexes].sort((left, right) => left - right);
    if (expected.join(',') !== dense.join(',')) throw new Error(`B1 v2 ${spec.set_id} dense indexes drifted`);
    if (dense.length === 0 || dense.length >= B1_V2_POOL) {
      throw new Error(`B1 v2 ${spec.set_id} replaced the photo set with one modality`);
    }
  }
}

/**
 * @returns {{ spec: object, items: object[] }[]}
 */
function b1V2Corpora() {
  if (b1V2CorpusCache) return b1V2CorpusCache;
  const archive = archivePhotoIdentity();
  const used = new Set(archive.gold);
  const corpora = B1_V2_SET_SPECS.map((spec) => ({
    spec,
    items: buildB1V2Items(spec, used),
  }));
  assertB1V2Corpora(corpora, archive.cacheKeys);
  b1V2CorpusCache = corpora;
  return corpora;
}

/**
 * @param {object[]} cells
 * @returns {void}
 */
function assertB1V2Plan(cells) {
  const expected = B1_V2_SET_SPECS.length * B1_V2_SIZES.length * B1_ARMS.length;
  if (cells.length !== expected) throw new Error(`B1 v2 planned ${cells.length} cells`);
  /** @type {Map<string, object[]>} */
  const pairs = new Map();
  /** @type {Set<string>} */
  const ids = new Set();
  for (const cell of cells) {
    if (cell.route !== 'direct' || cell.follow_up !== 'b1-v2' || cell.stage !== 'B1') {
      throw new Error(`B1 v2 cell left Direct B1: ${cell.cell_id}`);
    }
    if (ids.has(cell.cell_id) || cell.cell_id.startsWith('B1:') || !cell.cell_id.startsWith('B1v2:')) {
      throw new Error(`B1 v2 cell id collides with the archive: ${cell.cell_id}`);
    }
    ids.add(cell.cell_id);
    if (cell.billing_denominator !== cell.source_frames || cell.source_frames !== cell.set_size) {
      throw new Error(`B1 v2 billing denominator is not the source-frame count: ${cell.cell_id}`);
    }
    if (cell.arm === 'contact_sheet' && (cell.carrier_images !== 1 || cell.billing_denominator === 1)) {
      throw new Error(`B1 v2 contact sheet cost is normalized by the sheet: ${cell.cell_id}`);
    }
    if (cell.schema_name !== 'photo_answers') throw new Error(`B1 v2 schema drifted: ${cell.cell_id}`);
    const archiveTriple = [0, Math.floor((cell.set_size - 1) / 2), cell.set_size - 1].join(',');
    if ([...cell.target_indexes].join(',') === archiveTriple) {
      throw new Error(`B1 v2 targets repeat the archive positions: ${cell.cell_id}`);
    }
    const bucket = pairs.get(cell.pair_id) ?? [];
    bucket.push(cell);
    pairs.set(cell.pair_id, bucket);
  }
  if (pairs.size !== B1_V2_SET_SPECS.length * B1_V2_SIZES.length) throw new Error('B1 v2 pair count drifted');
  /** @type {Map<number, Set<string>>} */
  const triplesBySize = new Map();
  for (const [pairId, bucket] of pairs) {
    if (bucket.length !== B1_ARMS.length) throw new Error(`B1 v2 pair ${pairId} is missing an arm`);
    const first = bucket[0];
    const scoredDense = first.targets.filter((target) => target.dense === true);
    if (scoredDense.length < 1) throw new Error(`B1 v2 pair ${pairId} does not score a dense receipt`);
    for (const target of scoredDense) {
      if (target.price_glyph_px !== B1_V2_PRICE_GLYPH_PX || target.kind !== 'sbp_receipt') {
        throw new Error(`B1 v2 scored receipt is not the dense glyph: ${pairId}`);
      }
    }
    const triple = [...first.target_indexes].join(',');
    const seen = triplesBySize.get(first.set_size) ?? new Set();
    if (seen.has(triple)) throw new Error(`B1 v2 size ${first.set_size} reuses target indexes ${triple}`);
    seen.add(triple);
    triplesBySize.set(first.set_size, seen);
    for (const cell of bucket) {
      if (cell.prompt !== first.prompt || cell.targets !== first.targets || cell.schema_name !== first.schema_name) {
        throw new Error(`B1 v2 pair ${pairId} does not share inputs`);
      }
      if ([...cell.target_indexes].join(',') !== triple) {
        throw new Error(`B1 v2 pair ${pairId} target indexes diverged`);
      }
    }
  }
  for (const size of B1_V2_SIZES) {
    if ((triplesBySize.get(size)?.size ?? 0) !== B1_V2_SET_SPECS.length) {
      throw new Error(`B1 v2 size ${size} target positions are not independent`);
    }
  }
}

/**
 * Direct B1 follow-up: 4 sets × sizes 10 and 26 × mp4_1fps / contact_sheet / detail_low.
 * Carriers in one pair share the frames, target indexes, prompt, and `photo_answers` schema.
 * @returns {{ protocol: string, route: 'direct', cells: object[] }}
 */
export function buildB1V2Plan() {
  const corpora = b1V2Corpora();
  /** @type {object[]} */
  const cells = [];
  for (const corpus of corpora) {
    for (const size of B1_V2_SIZES) {
      const frames = corpus.items.slice(0, size);
      const indexes = corpus.spec.targets[size];
      if (!Array.isArray(indexes) || indexes.length !== 3) {
        throw new Error(`B1 v2 ${corpus.spec.set_id} n${size} targets are not a triple`);
      }
      for (const index of indexes) {
        const item = frames[index];
        if (!item) throw new Error(`B1 v2 target ${index} is outside ${corpus.spec.set_id} n${size}`);
      }
      const targets = Object.freeze(indexes.map((index) => {
        const item = frames[index];
        return Object.freeze({
          target_id: `b1v2-${corpus.spec.set_id}-n${size}-f${index}`,
          frame_index: index,
          kind: item.kind,
          dense: item.dense === true,
          price_glyph_px: item.dense === true ? B1_V2_PRICE_GLYPH_PX : null,
          gold: item.gold,
          question: frameQuestion(item.kind, index),
        });
      }));
      const prompt = photoPrompt(targets);
      const promptLower = prompt.toLowerCase();
      for (const item of frames) {
        const gold = normalizeGrade(item.gold);
        if (gold.length > 0 && promptLower.includes(gold.toLowerCase())) {
          throw new Error(`B1 v2 prompt reveals a frame value in ${corpus.spec.set_id} n${size}`);
        }
      }
      const pairId = `${corpus.spec.set_id}:n${size}`;
      for (const arm of B1_ARMS) {
        const estimateTotal = B1_V2_ESTIMATE_MODALITY_TOKENS[arm.arm][size];
        cells.push({
          cell_id: `B1v2:direct:${corpus.spec.set_id}:${arm.arm}:n${size}`,
          stage: 'B1',
          follow_up: 'b1-v2',
          protocol: B1_V2_PROTOCOL,
          route: 'direct',
          arm: arm.arm,
          carrier: arm.carrier,
          detail: arm.detail,
          set_id: corpus.spec.set_id,
          set_seed: corpus.spec.seed,
          subject: corpus.spec.subject,
          pair_id: pairId,
          set_size: size,
          source_frames: size,
          carrier_images: arm.arm === 'contact_sheet' ? 1 : size,
          billing_denominator: size,
          targets,
          target_indexes: indexes,
          prompt,
          schema_name: 'photo_answers',
          price_glyph_px: B1_V2_PRICE_GLYPH_PX,
          estimate_modality_tokens: estimateTotal,
          estimate_tokens_per_source_frame: estimateTotal / size,
        });
      }
    }
  }
  assertB1V2Plan(cells);
  return { protocol: B1_V2_PROTOCOL, route: 'direct', cells };
}

/**
 * @param {object[]|undefined} records
 * @returns {Map<string, object>}
 */
function preferredB1V2Rows(records) {
  /** @type {Map<string, object>} */
  const chosen = new Map();
  for (const row of records ?? []) {
    if (!row || row.event !== 'result' || row.wave !== WAVE) continue;
    const id = String(row.cell_id ?? '');
    if (!id.startsWith('B1v2:')) continue;
    chosen.set(id, preferMeasurement(chosen.get(id), row));
  }
  return chosen;
}

/**
 * @param {object|undefined} row
 * @returns {number|null}
 */
function rowUsd(row) {
  if (!row) return null;
  if (typeof row.observed_usd === 'number' && Number.isFinite(row.observed_usd)) return row.observed_usd;
  if (typeof row.estimated_usd === 'number' && Number.isFinite(row.estimated_usd)) return row.estimated_usd;
  if (typeof row.held_usd === 'number' && Number.isFinite(row.held_usd)) return row.held_usd;
  return null;
}

/**
 * Raw returned modality tokens. Contact-sheet counts stay on the one image and are divided later by source frames.
 * @param {object|undefined} row
 * @param {string} arm
 * @returns {number|null}
 */
function rowModalityTokens(row, arm) {
  if (!row) return null;
  const usage = plainObject(row.usage) ? row.usage : {};
  if (arm === 'mp4_1fps') return finiteCount(usage.video_tokens) ?? finiteCount(row.video_tokens);
  return finiteCount(usage.image_tokens) ?? finiteCount(row.image_tokens);
}

/**
 * @param {object|undefined} row
 * @returns {boolean}
 */
function acceptedB1V2Sample(row) {
  return row != null && row.ok === true && http2xx(row) && row.invalid_format !== true;
}

/**
 * @param {object|undefined} row
 * @param {object} usage
 * @returns {void}
 */
function addB1V2Usage(row, usage) {
  const source = plainObject(row?.usage) ? row.usage : {};
  for (const key of ['prompt_tokens', 'completion_tokens', 'image_tokens', 'video_tokens']) {
    const value = finiteCount(source[key]);
    if (value == null) continue;
    usage[key] = (usage[key] ?? 0) + value;
  }
}

/**
 * One stored billing field. Observed wins, then estimated, then an explicit hold.
 * A `billing_unknown` zero hold is a replay placeholder and is not a price.
 * `attempts_spend_usd` is not added: internal retries already sit in that one field when they were billed.
 * @param {object|undefined} row
 * @returns {number|null}
 */
function storedAttemptUsd(row) {
  if (!row) return null;
  const observed = typeof row.observed_usd === 'number' && Number.isFinite(row.observed_usd) ? row.observed_usd : null;
  const estimated = typeof row.estimated_usd === 'number' && Number.isFinite(row.estimated_usd) ? row.estimated_usd : null;
  if (observed == null && estimated == null && row.billing_unknown === true) return null;
  return rowUsd(row);
}

/**
 * A protocol result that belongs to this planned cell. Foreign arms, sets, and protocols stay out.
 * @param {object} row
 * @param {object} cell
 * @param {string} protocol
 * @returns {boolean}
 */
function isB1ProtocolAttempt(row, cell, protocol) {
  if (!row || row.event !== 'result' || row.wave !== WAVE) return false;
  if (row.protocol !== protocol) return false;
  if (String(row.cell_id ?? '') !== String(cell.cell_id)) return false;
  if (row.arm !== cell.arm) return false;
  if (row.pair_id != null && row.pair_id !== cell.pair_id) return false;
  if (row.set_id != null && row.set_id !== cell.set_id) return false;
  if (typeof row.set_size === 'number' && row.set_size !== cell.set_size) return false;
  return true;
}

/**
 * Stable B1 v2 summary. Without a journal the measurement fields stay empty and no model is read.
 * Group USD sums every priced protocol result for the cell, including a failed or replayed row.
 * Modality, ITT, and the source-frame denominator stay on one chosen row per cell.
 * @param {{ protocol: string, route: string, cells: object[] }} plan
 * @param {{ mode?: 'dry-run'|'report', records?: object[], journalPresent?: boolean }} [options]
 * @returns {object}
 */
export function summarizeB1V2(plan, options = {}) {
  const mode = options.mode === 'report' ? 'report' : 'dry-run';
  const journalPresent = options.journalPresent === true;
  const measure = mode === 'report' && journalPresent;
  const chosen = measure ? preferredB1V2Rows(options.records) : new Map();
  /** @type {Record<string, number>} */
  const nPerArm = {};
  for (const arm of B1_ARMS) nPerArm[arm.arm] = 0;
  for (const cell of plan.cells) nPerArm[cell.arm] += 1;
  /** @type {Map<string, object[]>} */
  const grouped = new Map();
  for (const cell of plan.cells) {
    const key = `${cell.set_size}|${cell.arm}`;
    const bucket = grouped.get(key) ?? [];
    bucket.push(cell);
    grouped.set(key, bucket);
  }
  const groups = [...grouped.values()].map((bucket) => {
    const first = bucket[0];
    let samples = 0;
    let ittExact = 0;
    let ittTotal = 0;
    let modalityTokens = 0;
    let meteredFrames = 0;
    let modalitySamples = 0;
    let usd = 0;
    let usdFrames = 0;
    let usdSamples = 0;
    const usage = {
      prompt_tokens: null,
      completion_tokens: null,
      image_tokens: null,
      video_tokens: null,
    };
    /** @type {object[]} */
    const errors = [];
    for (const cell of bucket) {
      ittTotal += cell.targets.length;
      if (!measure) continue;
      const row = chosen.get(cell.cell_id);
      if (row) addB1V2Usage(row, usage);
      // * Spend counts each stored result once. Source frames stay one per cell, not one per attempt.
      let attemptUsd = 0;
      let pricedAttempts = false;
      for (const attempt of options.records ?? []) {
        if (!isB1ProtocolAttempt(attempt, cell, plan.protocol)) continue;
        const spend = storedAttemptUsd(attempt);
        if (spend == null) continue;
        attemptUsd += spend;
        pricedAttempts = true;
      }
      if (pricedAttempts) {
        usd += attemptUsd;
        usdFrames += cell.source_frames;
        usdSamples += 1;
      }
      const modality = rowModalityTokens(row, cell.arm);
      if (modality != null) {
        modalityTokens += modality;
        meteredFrames += cell.source_frames;
        modalitySamples += 1;
      }
      if (acceptedB1V2Sample(row)) {
        samples += 1;
        ittExact += typeof row.targets_exact === 'number' ? row.targets_exact : 0;
      } else {
        errors.push({
          cell_id: cell.cell_id,
          http_status: row && Number.isInteger(row.http_status) ? row.http_status : null,
          message: row?.error_message ?? (row ? 'not_accepted' : 'missing'),
        });
      }
    }
    const estimateTotal = B1_V2_ESTIMATE_MODALITY_TOKENS[first.arm][first.set_size];
    return {
      set_size: first.set_size,
      arm: first.arm,
      n: bucket.length,
      samples: measure ? samples : 0,
      itt_exact: measure ? ittExact : null,
      itt_total: ittTotal,
      itt_accuracy: measure && ittTotal > 0 ? ittExact / ittTotal : null,
      usage,
      modality_tokens: measure && modalitySamples > 0 ? modalityTokens : null,
      source_frames_metered: measure && modalitySamples > 0 ? meteredFrames : null,
      modality_tokens_per_source_frame: measure && meteredFrames > 0 ? modalityTokens / meteredFrames : null,
      estimate_modality_tokens: estimateTotal,
      estimate_tokens_per_source_frame: estimateTotal / first.set_size,
      usd: measure && usdSamples > 0 ? usd : null,
      usd_per_source_frame: measure && usdFrames > 0 ? usd / usdFrames : null,
      billing_denominator: 'source_frames',
      errors: measure ? errors : [],
    };
  });
  /** @type {Map<string, object[]>} */
  const paired = new Map();
  for (const cell of plan.cells) {
    const bucket = paired.get(cell.pair_id) ?? [];
    bucket.push(cell);
    paired.set(cell.pair_id, bucket);
  }
  const pairs = [...paired.values()].map((bucket) => {
    const first = bucket[0];
    /** @type {Record<string, object>} */
    const arms = {};
    for (const cell of bucket) {
      const row = chosen.get(cell.cell_id);
      const modality = measure ? rowModalityTokens(row, cell.arm) : null;
      const spend = measure ? rowUsd(row) : null;
      const sampled = measure && acceptedB1V2Sample(row);
      arms[cell.arm] = {
        cell_id: cell.cell_id,
        carrier: cell.carrier,
        carrier_images: cell.carrier_images,
        source_frames: cell.source_frames,
        billing_denominator: cell.billing_denominator,
        estimate_tokens_per_source_frame: cell.estimate_tokens_per_source_frame,
        sample: Boolean(sampled),
        itt_exact: measure ? (sampled && typeof row.targets_exact === 'number' ? row.targets_exact : 0) : null,
        itt_total: cell.targets.length,
        modality_tokens: modality,
        modality_tokens_per_source_frame: modality != null && cell.source_frames > 0 ? modality / cell.source_frames : null,
        usd: spend,
        usd_per_source_frame: spend != null && cell.source_frames > 0 ? spend / cell.source_frames : null,
        error: measure && !sampled ? (row?.error_message ?? (row ? 'not_accepted' : 'missing')) : null,
      };
    }
    return {
      pair_id: first.pair_id,
      set_id: first.set_id,
      seed: first.set_seed,
      subject: first.subject,
      set_size: first.set_size,
      source_frames: first.source_frames,
      target_indexes: [...first.target_indexes],
      scored_dense_indexes: first.targets.filter((target) => target.dense === true).map((target) => target.frame_index),
      schema_name: first.schema_name,
      prompt_shared: bucket.every((cell) => cell.prompt === first.prompt && cell.targets === first.targets),
      arms,
    };
  });
  return {
    protocol: plan.protocol,
    follow_up: 'b1-v2',
    route: 'direct',
    mode,
    api: false,
    encoding: false,
    journal: B1_V2_JOURNAL_FILENAME,
    archive_journal: JOURNAL_FILENAME,
    journal_present: journalPresent,
    max_output_tokens: MAX_OUTPUT_TOKENS,
    cells: plan.cells.length,
    sets: B1_V2_SET_SPECS.length,
    sizes: [...B1_V2_SIZES],
    arms: B1_ARMS.map((item) => item.arm),
    n_per_arm: nPerArm,
    samples: groups.reduce((sum, group) => sum + group.samples, 0),
    price_glyph_px: B1_V2_PRICE_GLYPH_PX,
    archive_body_glyph_px: ARCHIVE_BODY_GLYPH_PX,
    archive_header_glyph_px: ARCHIVE_HEADER_GLYPH_PX,
    billing_denominator: 'source_frames',
    live_requires_archive_direct_gate: 'GO',
    does_not_dispatch: ['A', 'B2'],
    groups,
    pairs,
  };
}

/**
 * @param {unknown} value
 * @returns {number|null}
 */
function finiteCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * @param {unknown} details
 * @param {'IMAGE'|'VIDEO'|'TEXT'} modality
 * @returns {number|null}
 */
function tokensByModality(details, modality) {
  if (Array.isArray(details)) {
    let sum = 0;
    let seen = false;
    for (const item of details) {
      if (String(item?.modality ?? '').toUpperCase() !== modality) continue;
      const count = finiteCount(item?.tokenCount ?? item?.token_count);
      if (count == null) return null;
      sum += count;
      seen = true;
    }
    return seen ? sum : null;
  }
  if (!plainObject(details)) return null;
  const key = `${modality.toLowerCase()}_tokens`;
  if (!Object.hasOwn(details, key)) return null;
  return finiteCount(details[key]);
}

/**
 * @param {unknown} usage
 * @returns {object}
 */
function usageFromResponses(usage) {
  const source = plainObject(usage) ? usage : {};
  const details = source.prompt_tokens_details ?? source.input_tokens_details ?? null;
  const completionDetails = plainObject(source.completion_tokens_details)
    ? source.completion_tokens_details
    : plainObject(source.output_tokens_details)
      ? source.output_tokens_details
      : null;
  const detailRecord = plainObject(details) && !Array.isArray(details) ? details : {};
  return {
    prompt_tokens: finiteCount(source.prompt_tokens ?? source.input_tokens),
    completion_tokens: finiteCount(source.completion_tokens ?? source.output_tokens),
    reasoning_tokens: finiteCount(completionDetails?.reasoning_tokens ?? source.reasoning_tokens),
    cached_tokens: finiteCount(detailRecord.cached_tokens ?? source.cached_tokens),
    cache_write_tokens: finiteCount(detailRecord.cache_write_tokens ?? source.cache_write_tokens),
    image_tokens: tokensByModality(details, 'IMAGE') ?? finiteCount(source.image_tokens),
    video_tokens: tokensByModality(details, 'VIDEO') ?? finiteCount(source.video_tokens),
    text_tokens: tokensByModality(details, 'TEXT') ?? finiteCount(source.text_tokens),
  };
}

/**
 * @param {unknown} value
 * @returns {number|null}
 */
function price(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === 'string' && /^(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(value)) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

/**
 * Pulls assistant text from a Responses payload, then from a Chat Completions choice.
 * @param {object|null} payload
 * @returns {string}
 */
function responsesText(payload) {
  if (!plainObject(payload)) return '';
  /** @type {string[]} */
  const chunks = [];
  if (Array.isArray(payload.output)) {
    for (const item of payload.output) {
      if (!plainObject(item)) continue;
      if (item.type === 'reasoning') continue;
      if (typeof item.content === 'string' && (item.type === 'message' || item.role === 'assistant')) {
        chunks.push(item.content);
      }
      if (!Array.isArray(item.content)) continue;
      if (item.type != null && item.type !== 'message' && item.role !== 'assistant') continue;
      for (const part of item.content) {
        if (typeof part?.text === 'string' && (part.type == null || part.type === 'output_text' || part.type === 'text')) {
          chunks.push(part.text);
        }
      }
    }
  }
  if (chunks.length > 0) return chunks.join('');
  if (typeof payload.output_text === 'string') return payload.output_text;
  const choice = Array.isArray(payload.choices) ? payload.choices[0] : null;
  const content = choice?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('');
  }
  return '';
}

/**
 * @param {object|null} payload
 * @returns {string|null}
 */
function responsesReasoning(payload) {
  if (!plainObject(payload) || !Array.isArray(payload.output)) return null;
  /** @type {string[]} */
  const chunks = [];
  for (const item of payload.output) {
    if (!plainObject(item) || item.type !== 'reasoning') continue;
    if (typeof item.summary === 'string') chunks.push(item.summary);
    if (Array.isArray(item.summary)) {
      for (const part of item.summary) {
        if (typeof part?.text === 'string') chunks.push(part.text);
        else if (typeof part === 'string') chunks.push(part);
      }
    }
  }
  return chunks.length > 0 ? chunks.join('\n') : null;
}

/**
 * @param {string} text
 * @returns {{ payload: object|null, invalidJson: boolean }}
 */
function parseEnvelope(text) {
  if (typeof text !== 'string' || text.trim().length === 0) return { payload: null, invalidJson: true };
  try {
    const payload = JSON.parse(text);
    if (!plainObject(payload)) return { payload: null, invalidJson: true };
    return { payload, invalidJson: false };
  } catch {
    return { payload: null, invalidJson: true };
  }
}

/**
 * Posts one silent MP4 to the OpenRouter Responses API.
 * Chat Completions is intentionally not used here.
 * @param {{ buffer: Buffer, prompt: string, schemaName: string, schema: object, envPath?: string, mediaResolution?: string|null }} spec
 * @returns {Promise<object>}
 */
async function dispatchOpenRouterVideo(spec) {
  const researchEnv = loadResearchEnv(spec.envPath);
  const secrets = [researchEnv.OPENROUTER_KEY, researchEnv.GEMINI_API_KEY].filter((secret) => secret.length >= 6);
  if (researchEnv.OPENROUTER_KEY.length === 0) throw new Error('OPENROUTER_KEY is required for OpenRouter video calls');
  const videoUrl = `data:video/mp4;base64,${spec.buffer.toString('base64')}`;
  const videoPart = { type: 'input_video', video_url: videoUrl, processing: 'static' };
  if (spec.mediaResolution) videoPart.media_resolution = spec.mediaResolution;
  const body = {
    model: MODELS.hydrogen,
    service_tier: DEFAULT_SERVICE_TIER,
    temperature: 0,
    max_output_tokens: MAX_OUTPUT_TOKENS,
    store: false,
    stream: false,
    reasoning: { effort: 'low' },
    provider: { only: [FLEX_PROVIDER], allow_fallbacks: false },
    input: [{
      role: 'user',
      content: [
        videoPart,
        { type: 'input_text', text: spec.prompt },
      ],
    }],
    text: {
      format: {
        type: 'json_schema',
        name: spec.schemaName,
        strict: true,
        schema: spec.schema,
      },
    },
  };
  const promptChars = Buffer.byteLength(JSON.stringify(body));
  return pacedRetry(
    () => postOpenRouterResponses(body, secrets, researchEnv.OPENROUTER_KEY),
    { promptCharsEstimate: promptChars },
  );
}

/**
 * One Responses attempt. `pacedRetry` owns backoff and the journal attempt fields.
 * @param {object} body
 * @param {string[]} secrets
 * @param {string} apiKey
 * @returns {Promise<object>}
 */
async function postOpenRouterResponses(body, secrets, apiKey) {
  const started = performance.now();
  /** @type {Response|null} */
  let response = null;
  /** @type {object|null} */
  let payload = null;
  let invalidJson = false;
  /** @type {unknown} */
  let transportError = null;
  try {
    response = await fetch(RESPONSES_URL, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(RESEARCH_TIMEOUT_MS),
    });
    const text = await response.text();
    const parsed = parseEnvelope(text);
    payload = parsed.payload;
    invalidJson = parsed.invalidJson;
  } catch (error) {
    transportError = error;
  }
  const httpStatus = Number.isInteger(response?.status) ? response.status : null;
  const content = responsesText(payload);
  const reasoning = responsesReasoning(payload);
  const usage = usageFromResponses(plainObject(payload) ? payload.usage : null);
  const observedUsd = price(plainObject(payload) ? payload.usage?.cost ?? payload.usage?.total_cost : null);
  const transportMessage = transportError == null
    ? null
    : (/** @type {{ name?: string }} */ (transportError).name === 'AbortError'
      || /** @type {{ name?: string }} */ (transportError).name === 'TimeoutError')
      ? `timeout after ${RESEARCH_TIMEOUT_MS}ms`
      : String(/** @type {{ message?: string }} */ (transportError).message ?? transportError);
  const diagnostics = extractErrorDiagnostics(
    response ? { status: response.status, headers: response.headers } : null,
    payload ?? (invalidJson
      ? { error: { message: 'upstream returned invalid JSON' } }
      : transportMessage
        ? { error: { message: transportMessage } }
        : null),
    { extraSecrets: secrets },
  );
  const status = plainObject(payload) && typeof payload.status === 'string' ? payload.status : null;
  const completed = status == null || status === 'completed' || status === 'complete';
  const httpOk = httpStatus != null && httpStatus >= 200 && httpStatus < 300;
  const providerError = plainObject(payload) && payload.error != null;
  const ok = httpOk && !providerError && !invalidJson && completed && content.trim().length > 0;
  let estimatedUsd = null;
  if (observedUsd == null && usage.prompt_tokens != null && usage.completion_tokens != null) {
    // * Mirrors client-v5 priceTier: flex applies only after the call is accepted.
    const serviceTier = ok ? 'flex' : 'default';
    try {
      estimatedUsd = estimateOpenRouterCostUsd({
        model: MODELS.hydrogen,
        serviceTier,
        usage: {
          prompt_tokens: usage.prompt_tokens,
          completion_tokens: usage.completion_tokens,
          cached_tokens: usage.cached_tokens ?? 0,
        },
      });
    } catch {
      estimatedUsd = null;
    }
  }
  const audit = buildSyntheticAuditRecord({
    rawAnswer: content,
    reasoningSummary: reasoning,
    syntheticConfirmed: true,
    extraSecrets: secrets,
  });
  return {
    route: 'openrouter',
    model: MODELS.hydrogen,
    service_tier: typeof payload?.service_tier === 'string' ? payload.service_tier : DEFAULT_SERVICE_TIER,
    effort: 'low',
    ok,
    http_status: httpStatus,
    api_ms: Math.round(performance.now() - started),
    content,
    parsed: parseModelJson(content),
    usage,
    observed_usd: observedUsd,
    estimated_usd: observedUsd == null ? estimatedUsd : null,
    audit,
    diagnostics: ok ? null : diagnostics,
    error_message: ok ? null : diagnostics.error_message ?? (completed ? null : `responses_status_${status ?? 'unknown'}`),
    raw_provider_error: ok ? null : diagnostics.raw_provider_error,
    prompt_block_reason: diagnostics.prompt_block_reason,
    should_stop_batch: diagnostics.should_stop_batch,
    transport: 'responses',
  };
}

/**
 * @param {string[]} args
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
function spawnCollected(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', (error) => {
      reject(error);
    });
    child.on('close', (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

/**
 * Confirms ffmpeg is on PATH. This does not write frames.
 * @returns {Promise<string>}
 */
async function assertFfmpeg() {
  let result;
  try {
    result = await spawnCollected(['-version']);
  } catch (error) {
    const code = /** @type {{ code?: string }} */ (error).code;
    if (code === 'ENOENT') throw new Error('ffmpeg is not available on PATH');
    throw error;
  }
  if (result.code !== 0 || !/ffmpeg version/iu.test(result.stdout)) {
    throw new Error('ffmpeg -version failed');
  }
  return result.stdout.split(/\r?\n/u)[0];
}

/**
 * Writes PNG frames under a unique temp directory, encodes a silent 1 FPS H.264 MP4, then deletes the directory.
 * @param {Buffer[]} frames
 * @returns {Promise<Buffer>}
 */
async function encodeSilentMp4(frames) {
  if (!Array.isArray(frames) || frames.length === 0) throw new TypeError('encodeSilentMp4 expects PNG frames');
  const dir = await mkdtemp(join(tmpdir(), 'pxpipe-w12-'));
  try {
    for (let index = 0; index < frames.length; index += 1) {
      const name = `frame${String(index + 1).padStart(3, '0')}.png`;
      await writeFile(join(dir, name), frames[index]);
    }
    const output = join(dir, 'out.mp4');
    // * image2 starts at frame 0 unless start_number is set. Frames here are frame001.png onward.
    const result = await spawnCollected([
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-framerate',
      '1',
      '-start_number',
      '1',
      '-i',
      join(dir, 'frame%03d.png'),
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-an',
      output,
    ]);
    if (result.code !== 0) {
      throw new Error(`ffmpeg exited ${result.code}: ${result.stderr.slice(0, 500)}`);
    }
    return await readFile(output);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * @param {string[]} lines
 * @param {{ header?: string, meme?: boolean }} style
 * @returns {import('@napi-rs/canvas').Canvas}
 */
function drawCard(lines, style) {
  const canvas = createCanvas(CARD_W, CARD_H);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = style.meme ? '#ffe294' : '#f4f6f8';
  ctx.fillRect(0, 0, CARD_W, CARD_H);
  ctx.fillStyle = style.header ?? '#1f4b99';
  ctx.fillRect(0, 0, CARD_W, 100);
  lines.forEach((line, index) => {
    ctx.fillStyle = index === 0 ? '#ffffff' : '#1b242c';
    ctx.font = index === 0 ? 'bold 40px Arial' : '34px Arial';
    ctx.fillText(String(line), 28, 66 + (index * 96), CARD_W - 56);
  });
  return canvas;
}

/**
 * Dense SBP receipt on the original 640×480 card.
 * The amount is drawn only at `B1_V2_PRICE_GLYPH_PX`, below the archive 34px body and 40px header.
 * @param {object} item
 * @returns {import('@napi-rs/canvas').Canvas}
 */
function drawDenseReceipt(item) {
  if (item.price_glyph_px !== B1_V2_PRICE_GLYPH_PX) throw new Error('dense receipt glyph size drifted');
  if (item.lines.some((line) => /\d/u.test(String(line)) || String(line).includes(item.gold))) {
    throw new Error('dense receipt repeats the price outside the glyph line');
  }
  const canvas = createCanvas(CARD_W, CARD_H);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fbf7f0';
  ctx.fillRect(0, 0, CARD_W, CARD_H);
  ctx.fillStyle = '#1f4b99';
  ctx.fillRect(0, 0, CARD_W, 28);
  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 14px Arial';
  ctx.fillText('СБП', 12, 19);
  ctx.fillStyle = '#243038';
  ctx.font = '15px Arial';
  let y = 52;
  for (const line of item.lines) {
    ctx.fillText(String(line), 16, y, CARD_W - 32);
    y += 20;
  }
  // * Price digits stay on the original raster and are not replaced by another image type.
  ctx.font = `bold ${B1_V2_PRICE_GLYPH_PX}px Arial`;
  ctx.fillStyle = '#1b242c';
  const price = String(item.gold);
  ctx.fillText(price, 16, y + 4);
  const digitWidth = ctx.measureText(price).width;
  ctx.font = '14px Arial';
  ctx.fillText('руб.', 16 + digitWidth + 8, y + 4);
  return canvas;
}

/**
 * Draws one B1 v2 frame. The cache key must already name `setId`, and `photoBaseCache` is not consulted.
 * @param {object} item
 * @param {string} setId
 * @returns {import('@napi-rs/canvas').Canvas}
 */
function b1V2Canvas(item, setId) {
  if (typeof item.cache_key !== 'string' || !item.cache_key.startsWith(`b1v2:${setId}:`)) {
    throw new Error(`B1 v2 refused an unbound cache key for ${setId}`);
  }
  const cached = b1V2FrameCache.get(item.cache_key);
  if (cached) return cached;
  const canvas = item.dense === true
    ? drawDenseReceipt(item)
    : drawCard(item.lines, { header: item.header, meme: item.meme === true });
  b1V2FrameCache.set(item.cache_key, canvas);
  return canvas;
}

/**
 * @param {string} name
 * @returns {Buffer}
 */
function readFrozenPhoto(name) {
  const expected = FROZEN_SHA256[name];
  if (!expected) throw new Error(`unknown frozen photo ${name}`);
  const bytes = readFileSync(fileURLToPath(new URL(`${name}.png`, FROZEN_PHOTO_DIR)));
  if (sha256(bytes) !== expected) throw new Error(`frozen photo sha256 mismatch: ${name}`);
  return bytes;
}

/**
 * @param {string} name
 * @returns {Promise<import('@napi-rs/canvas').Canvas>}
 */
async function drawObject(name) {
  const image = await loadImage(readFrozenPhoto(name));
  const canvas = createCanvas(CARD_W, CARD_H);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, CARD_W, CARD_H);
  const scale = Math.min(CARD_W / image.width, CARD_H / image.height);
  const width = scale * image.width;
  const height = scale * image.height;
  ctx.drawImage(image, (CARD_W - width) / 2, (CARD_H - height) / 2, width, height);
  return canvas;
}

/**
 * @param {object} item
 * @returns {Promise<import('@napi-rs/canvas').Canvas>}
 */
async function basePhoto(item) {
  const cached = photoBaseCache.get(item.cache_key);
  if (cached) return cached;
  const canvas = item.render.mode === 'object'
    ? await drawObject(item.render.object_name)
    : drawCard(item.render.lines ?? [], item.render);
  photoBaseCache.set(item.cache_key, canvas);
  return canvas;
}

/**
 * Burns a frame index into a bar so a slideshow can be asked about «кадр N».
 * @param {import('@napi-rs/canvas').Canvas} source
 * @param {number} frameNumber 1-based frame label.
 * @param {string} [mark] Set id burned into the bar so two sets cannot share identical bytes.
 * @returns {import('@napi-rs/canvas').Canvas}
 */
function withFrameLabel(source, frameNumber, mark = '') {
  const canvas = createCanvas(source.width, source.height + LABEL_BAR);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#111111';
  ctx.fillRect(0, 0, canvas.width, LABEL_BAR);
  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 22px Arial';
  const label = mark ? `[кадр ${frameNumber}] ${mark}` : `[кадр ${frameNumber}]`;
  ctx.fillText(label, 12, 26);
  ctx.drawImage(source, 0, LABEL_BAR);
  if (canvas.width % 2 !== 0 || canvas.height % 2 !== 0) {
    throw new Error(`labeled frame ${canvas.width}x${canvas.height} is not even`);
  }
  return canvas;
}

/**
 * @param {import('@napi-rs/canvas').Canvas[]} frames
 * @returns {Buffer}
 */
function contactSheet(frames) {
  const cols = frames.length <= 10 ? 5 : 6;
  const rows = Math.ceil(frames.length / cols);
  const cellW = 320;
  const cellH = 260;
  const canvas = createCanvas(cols * cellW, rows * cellH);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  frames.forEach((frame, index) => {
    const column = index % cols;
    const row = Math.floor(index / cols);
    ctx.drawImage(frame, column * cellW, row * cellH, cellW, cellH);
    ctx.strokeStyle = '#222222';
    ctx.strokeRect(column * cellW, row * cellH, cellW, cellH);
  });
  return canvas.toBuffer('image/png');
}

/**
 * Turns one grayscale G3T raster into a PNG frame. Width and height stay even for yuv420p.
 * @param {{ width: number, height: number, pixels: Uint8Array }} page
 * @returns {Buffer}
 */
function rasterPng(page) {
  if (page.width % 2 !== 0 || page.height % 2 !== 0) {
    throw new Error(`dense page ${page.width}x${page.height} is not even`);
  }
  const rgba = new Uint8ClampedArray(page.width * page.height * 4);
  for (let index = 0; index < page.pixels.length; index += 1) {
    const gray = page.pixels[index];
    const offset = index * 4;
    rgba[offset] = gray;
    rgba[offset + 1] = gray;
    rgba[offset + 2] = gray;
    rgba[offset + 3] = 255;
  }
  const canvas = createCanvas(page.width, page.height);
  canvas.getContext('2d').putImageData(new ImageData(rgba, page.width, page.height), 0, 0);
  return canvas.toBuffer('image/png');
}

/**
 * Builds `pageCount` full G3T pages once. MP4 and VP8L arms share the rasters.
 * @param {number} pageCount
 * @returns {Promise<{ rasters: object[], webp: { bytes: Buffer, mime: string }[]|null, mp4: Buffer|null }>}
 */
async function densePageSet(pageCount) {
  const cached = densePageCache.get(pageCount);
  if (cached) return cached;
  const tariffs = B2_TARIFFS.slice(0, pageCount);
  const dense = await import('../v2/dense-renderer.mjs');
  const geometry = await dense.loadDenseGeometry('G3T');
  const text = denseDocument(tariffs, geometry.cols, geometry.rows);
  const rasters = dense.rasterizeDenseText(text, geometry);
  const capacity = geometry.cols * geometry.rows;
  if (rasters.length !== pageCount) {
    throw new Error(`G3T produced ${rasters.length} pages for a ${pageCount}-page document`);
  }
  for (const page of rasters) {
    if (page.charsRendered !== capacity) {
      throw new Error(`G3T page is not full density (${page.charsRendered} of ${capacity})`);
    }
  }
  const entry = { rasters, webp: null, mp4: null };
  densePageCache.set(pageCount, entry);
  return entry;
}

/**
 * Materializes one Direct B1 v2 cell from its own set. The archive photo pool is not read.
 * @param {object} cell
 * @returns {Promise<object>}
 */
async function materializeB1V2(cell) {
  const corpus = b1V2Corpora().find((entry) => entry.spec.set_id === cell.set_id);
  if (!corpus) throw new Error(`missing B1 v2 set ${cell.set_id}`);
  const items = corpus.items.slice(0, cell.source_frames);
  if (items.length !== cell.source_frames) throw new Error(`B1 v2 set ${cell.set_id} is short`);
  /** @type {import('@napi-rs/canvas').Canvas[]} */
  const frames = [];
  for (let index = 0; index < items.length; index += 1) {
    frames.push(withFrameLabel(b1V2Canvas(items[index], cell.set_id), index + 1, cell.set_id));
  }
  const prepared = {
    prompt: cell.prompt,
    schemaName: 'photo_answers',
    schema: PHOTO_JSON_SCHEMA,
    googleSchema: PHOTO_GOOGLE_SCHEMA,
  };
  if (cell.carrier === 'video') {
    const pngs = frames.map((frame) => frame.toBuffer('image/png'));
    return { kind: 'video', buffer: await encodeSilentMp4(pngs), ...prepared };
  }
  if (cell.carrier === 'image') {
    return {
      kind: 'images',
      images: [{ bytes: contactSheet(frames), mime: 'image/png' }],
      detail: cell.detail,
      ...prepared,
    };
  }
  return {
    kind: 'images',
    images: frames.map((frame) => ({ bytes: frame.toBuffer('image/png'), mime: 'image/png' })),
    detail: cell.detail,
    ...prepared,
  };
}

/**
 * @param {object} cell
 * @returns {Promise<{ kind: 'video', buffer: Buffer, prompt: string, schemaName: string, schema: object, googleSchema: object }|{ kind: 'images', images: { bytes: Buffer, mime: string }[], prompt: string, schemaName: string, schema: object, googleSchema: object, detail: string }>}
 */
async function materialize(cell) {
  if (cell.stage === 'A') {
    const clip = loadMediaBundle().byId.get(cell.clip_id);
    if (!clip) throw new Error(`missing clip bytes ${cell.clip_id}`);
    return {
      kind: 'video',
      buffer: clip.buffer,
      prompt: STAGE_A_PROMPT,
      schemaName: 'video_cards',
      schema: CARDS_JSON_SCHEMA,
      googleSchema: CARDS_GOOGLE_SCHEMA,
    };
  }
  if (cell.stage === 'B1' && cell.follow_up === 'b1-v2') return materializeB1V2(cell);
  if (cell.stage === 'B1') {
    const set = photoPool().slice(0, cell.set_size);
    /** @type {import('@napi-rs/canvas').Canvas[]} */
    const frames = [];
    for (let index = 0; index < set.length; index += 1) {
      frames.push(withFrameLabel(await basePhoto(set[index]), index + 1));
    }
    if (cell.carrier === 'video') {
      const pngs = frames.map((frame) => frame.toBuffer('image/png'));
      return {
        kind: 'video',
        buffer: await encodeSilentMp4(pngs),
        prompt: cell.prompt,
        schemaName: 'photo_answers',
        schema: PHOTO_JSON_SCHEMA,
        googleSchema: PHOTO_GOOGLE_SCHEMA,
      };
    }
    if (cell.carrier === 'image') {
      return {
        kind: 'images',
        images: [{ bytes: contactSheet(frames), mime: 'image/png' }],
        prompt: cell.prompt,
        schemaName: 'photo_answers',
        schema: PHOTO_JSON_SCHEMA,
        googleSchema: PHOTO_GOOGLE_SCHEMA,
        detail: cell.detail,
      };
    }
    return {
      kind: 'images',
      images: frames.map((frame) => ({ bytes: frame.toBuffer('image/png'), mime: 'image/png' })),
      prompt: cell.prompt,
      schemaName: 'photo_answers',
      schema: PHOTO_JSON_SCHEMA,
      googleSchema: PHOTO_GOOGLE_SCHEMA,
      detail: cell.detail,
    };
  }
  if (!Array.isArray(cell.tariffs) || cell.tariffs.length !== cell.page_count) {
    throw new Error(`missing B2 tariffs for ${cell.cell_id}`);
  }
  const pages = await densePageSet(cell.page_count);
  if (cell.carrier === 'video') {
    if (!pages.mp4) {
      pages.mp4 = await encodeSilentMp4(pages.rasters.map((page) => rasterPng(page)));
    }
    return {
      kind: 'video',
      buffer: pages.mp4,
      prompt: cell.prompt,
      schemaName: 'page_facts',
      schema: FACT_JSON_SCHEMA,
      googleSchema: FACT_GOOGLE_SCHEMA,
    };
  }
  if (!pages.webp) {
    const dense = await import('../v2/dense-renderer.mjs');
    const encoded = await dense.encodePagesParallel(DEFAULT_CODEC, pages.rasters);
    pages.webp = encoded.map((page) => ({
      bytes: Buffer.from(page.bytes),
      mime: page.mime,
    }));
  }
  return {
    kind: 'images',
    images: pages.webp,
    prompt: cell.prompt,
    schemaName: 'page_facts',
    schema: FACT_JSON_SCHEMA,
    googleSchema: FACT_GOOGLE_SCHEMA,
    detail: 'low',
  };
}

/**
 * @param {string|null} detail
 * @returns {string|undefined}
 */
function googleLevel(detail) {
  if (detail === 'low') return 'MEDIA_RESOLUTION_LOW';
  if (detail === 'high') return 'MEDIA_RESOLUTION_HIGH';
  return undefined;
}

/**
 * @param {object} cell
 * @param {Awaited<ReturnType<typeof materialize>>} prepared
 * @returns {Promise<object>}
 */
async function dispatchCell(cell, prepared) {
  if (cell.route === 'openrouter' && prepared.kind === 'video') {
    return dispatchOpenRouterVideo({
      buffer: prepared.buffer,
      prompt: prepared.prompt,
      schemaName: prepared.schemaName,
      schema: prepared.schema,
      mediaResolution: cell.media_level ?? null,
    });
  }
  if (cell.route === 'direct' && prepared.kind === 'video') {
    const videoPart = { ...googleVideoPart(prepared.buffer) };
    if (cell.media_level) videoPart.mediaResolution = { level: cell.media_level };
    const dispatch = await dispatchDirectGoogle({
      model: MODELS.hydrogen,
      parts: [
        videoPart,
        { text: prepared.prompt },
      ],
      responseSchema: prepared.googleSchema,
      thinkingLevel: 'LOW',
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      syntheticConfirmed: true,
    });
    return { ...dispatch, route: 'direct', effort: 'low', transport: 'generateContent' };
  }
  if (cell.route === 'openrouter' && prepared.kind === 'images') {
    const content = [
      { type: 'text', text: prepared.prompt },
      ...prepared.images.map((image) => openRouterImagePart(
        { bytes: image.bytes, mime: image.mime },
        { detail: prepared.detail },
      )),
    ];
    const dispatch = await dispatchOpenRouter({
      model: MODELS.hydrogen,
      effort: 'low',
      serviceTier: DEFAULT_SERVICE_TIER,
      maxTokens: MAX_OUTPUT_TOKENS,
      temperature: 0,
      messages: [{ role: 'user', content }],
      responseFormat: buildJsonSchemaResponseFormat(prepared.schemaName, prepared.schema),
      syntheticConfirmed: true,
    });
    return { ...dispatch, transport: 'chat/completions' };
  }
  if (cell.route === 'direct' && prepared.kind === 'images') {
    const level = googleLevel(prepared.detail);
    const parts = [
      ...prepared.images.map((image) => googleImagePart(image.bytes, image.mime, level)),
      { text: prepared.prompt },
    ];
    const dispatch = await dispatchDirectGoogle({
      model: MODELS.hydrogen,
      parts,
      responseSchema: prepared.googleSchema,
      thinkingLevel: 'LOW',
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      syntheticConfirmed: true,
    });
    return { ...dispatch, route: 'direct', effort: 'low', transport: 'generateContent' };
  }
  throw new Error(`unsupported cell ${cell.cell_id}`);
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function wordSet(value) {
  return normalizeGrade(value).split(/[^\p{L}\p{N}]+/u).filter(Boolean).sort();
}

/**
 * Damage answers accept either word order of the same two words.
 * @param {unknown} value
 * @param {string} gold
 * @returns {boolean}
 */
function sameWordSet(value, gold) {
  const left = wordSet(value);
  const right = wordSet(gold);
  return left.length > 0 && left.length === right.length && left.every((token, index) => token === right[index]);
}

/**
 * @param {{ ok?: boolean, value?: unknown }} parsed
 * @param {object[]} targets
 * @param {'photo'|'facts'} kind
 * @returns {object}
 */
export function gradeTargets(parsed, targets, kind) {
  const value = parsed?.ok === true ? parsed.value : null;
  const rows = kind === 'photo'
    ? (plainObject(value) && Array.isArray(value.answers) ? value.answers : [])
    : (plainObject(value) && Array.isArray(value.facts) ? value.facts : []);
  const grades = targets.map((target) => {
    const found = rows.find((row) => {
      if (!plainObject(row)) return false;
      if (kind === 'photo') return row.target_id === target.target_id;
      return Number(row.page) === target.page || row.target_id === target.target_id;
    });
    const raw = kind === 'photo' ? found?.value : found?.tariff ?? found?.value;
    const graded = gradeAnswer(raw ?? '', target.gold);
    const exact = parsed?.ok === true && found != null && (target.kind === 'object_damage'
      ? sameWordSet(raw, target.gold)
      : graded.exact);
    return {
      target_id: target.target_id,
      kind: target.kind ?? null,
      page: target.page ?? null,
      frame_index: target.frame_index ?? null,
      gold: target.gold,
      value: raw ?? null,
      normalized: graded.normalized,
      exact,
    };
  });
  const exact = grades.filter((grade) => grade.exact).length;
  return {
    invalid_format: parsed?.ok !== true,
    target_grades: grades,
    targets_exact: exact,
    targets_total: grades.length,
    accuracy: grades.length === 0 ? null : exact / grades.length,
  };
}

/**
 * Logical frames for a stage B cell. B1 uses the photo count. B2 uses the page count.
 * @param {object} cell
 * @returns {number|null}
 */
function stageFrameCount(cell) {
  if (cell.stage === 'B1' && typeof cell.set_size === 'number' && cell.set_size > 0) return cell.set_size;
  if (cell.stage === 'B2' && typeof cell.page_count === 'number' && cell.page_count > 0) return cell.page_count;
  return null;
}

/**
 * Video arms divide `video_tokens` by the frame count. Image arms divide `image_tokens`.
 * `billing_ok` is the 280 ceiling. `within_70` is the low-detail target and does not change the slideshow verdict.
 * @param {object} cell
 * @param {object|null|undefined} usage
 * @returns {object}
 */
function stageBilling(cell, usage) {
  const frames = stageFrameCount(cell);
  const source = plainObject(usage) ? usage : {};
  const videoTokens = finiteCount(source.video_tokens);
  const imageTokens = finiteCount(source.image_tokens);
  const videoPerFrame = cell.carrier === 'video' && frames != null && videoTokens != null
    ? videoTokens / frames
    : null;
  const imagePerFrame = cell.carrier !== 'video' && frames != null && imageTokens != null
    ? imageTokens / frames
    : null;
  const metered = cell.carrier === 'video' ? videoPerFrame : imagePerFrame;
  return {
    frames_count: frames,
    video_tokens: videoTokens,
    image_tokens: imageTokens,
    video_tokens_per_frame: videoPerFrame,
    image_tokens_per_frame: imagePerFrame,
    tokens_per_frame: metered,
    within_70: metered != null && metered <= LOW_VTOK_PER_FRAME,
    within_280: metered != null && metered <= VTOK_PER_FRAME_LIMIT,
    billing_ok: metered != null && metered <= VTOK_PER_FRAME_LIMIT,
  };
}

/**
 * @param {object} dispatch
 * @param {object} cell
 * @returns {object}
 */
function finishCell(dispatch, cell) {
  if (cell.stage === 'A') {
    const grade = gradeVideoAnswer(dispatch.parsed, cell.gold, dispatch.usage);
    return {
      clip_id: cell.clip_id,
      codec: cell.codec,
      height: cell.height,
      density_chars: cell.density_chars,
      source_fps: cell.source_fps,
      timing: cell.timing,
      steady: cell.steady,
      subtitle: cell.subtitle,
      transport: dispatch.transport ?? null,
      gold_cards: cell.gold.map((item) => item.card),
      ...grade,
    };
  }
  const graded = gradeTargets(dispatch.parsed, cell.targets, cell.stage === 'B1' ? 'photo' : 'facts');
  const billing = stageBilling(cell, dispatch.usage);
  const base = {
    transport: dispatch.transport ?? null,
    carrier: cell.carrier,
    detail: cell.detail,
    set_size: cell.set_size ?? null,
    page_count: cell.page_count ?? null,
    ...billing,
    ...graded,
  };
  if (cell.follow_up !== 'b1-v2') return base;
  const modality = cell.carrier === 'video' ? billing.video_tokens : billing.image_tokens;
  const sourceFrames = cell.source_frames;
  return {
    ...base,
    follow_up: 'b1-v2',
    protocol: B1_V2_PROTOCOL,
    set_id: cell.set_id,
    pair_id: cell.pair_id,
    source_frames: sourceFrames,
    carrier_images: cell.carrier_images,
    billing_denominator: sourceFrames,
    price_glyph_px: cell.price_glyph_px,
    estimate_modality_tokens: cell.estimate_modality_tokens,
    estimate_tokens_per_source_frame: cell.estimate_tokens_per_source_frame,
    modality_tokens: modality,
    modality_tokens_per_source_frame: modality != null && sourceFrames > 0 ? modality / sourceFrames : null,
    target_indexes: [...cell.target_indexes],
  };
}

/**
 * @param {object} dispatch
 * @param {object} cell
 * @param {object} extras
 * @returns {object}
 */
function journalResult(dispatch, cell, extras) {
  const record = makeResultRecord({
    wave: WAVE,
    cell_id: cell.cell_id,
    arm: cell.arm,
    route: cell.route,
    model: dispatch.model,
    service_tier: dispatch.service_tier,
    effort: dispatch.effort,
    ok: dispatch.ok,
    http_status: dispatch.http_status,
    api_ms: dispatch.api_ms,
    queue_wait_ms: dispatch.queue_wait_ms,
    attempts: dispatch.attempts,
    retry_history: dispatch.retry_history,
    attempts_spend_usd: dispatch.attempts_spend_usd,
    attempts_count_billed: dispatch.attempts_count_billed,
    usage: dispatch.usage,
    observed_usd: dispatch.observed_usd,
    estimated_usd: dispatch.estimated_usd,
    parsed: dispatch.parsed,
    audit: dispatch.audit,
    diagnostics: dispatch.diagnostics,
    error_message: dispatch.error_message,
    raw_provider_error: dispatch.raw_provider_error,
    prompt_block_reason: dispatch.prompt_block_reason,
    should_stop_batch: dispatch.should_stop_batch,
  });
  return { ...record, stage: cell.stage, ...extras };
}

/**
 * @returns {string}
 */
function journalPath() {
  return join(dirname(fileURLToPath(import.meta.url)), JOURNAL_FILENAME);
}

/**
 * @returns {string}
 */
function b1V2JournalPath() {
  return join(dirname(fileURLToPath(import.meta.url)), B1_V2_JOURNAL_FILENAME);
}

/**
 * @returns {string[]}
 */
function v5JournalPaths() {
  const dir = dirname(fileURLToPath(import.meta.url));
  return readdirSync(dir)
    .filter((name) => name.startsWith('raw-') && name.endsWith('.jsonl'))
    .map((name) => join(dir, name))
    .sort();
}

/**
 * @param {DailyBudgetGuard} guard
 * @param {object} record
 * @returns {void}
 */
function bookSpend(guard, record) {
  if (typeof record.observed_usd === 'number') {
    guard.recordSpend({ at: record.at, observedUsd: record.observed_usd });
    return;
  }
  if (typeof record.estimated_usd === 'number') {
    guard.recordSpend({ at: record.at, estimatedUsd: record.estimated_usd });
    return;
  }
  guard.recordSpend({ at: record.at, heldUsd: typeof record.held_usd === 'number' ? record.held_usd : 0 });
}

/**
 * Writes one failed result and stops the series. `ok: false` keeps the cell out of `completedIds`.
 * @param {ReturnType<typeof createJournal>} journal
 * @param {DailyBudgetGuard} guard
 * @param {object} cell
 * @param {string} message
 * @returns {void}
 */
function recordStop(journal, guard, cell, message) {
  let secrets = [];
  try {
    const env = loadResearchEnv();
    secrets = [env.OPENROUTER_KEY, env.GEMINI_API_KEY].filter((secret) => secret.length >= 6);
  } catch {
    secrets = [];
  }
  const dispatch = {
    model: MODELS.hydrogen,
    service_tier: cell.route === 'direct' ? 'default' : DEFAULT_SERVICE_TIER,
    effort: 'low',
    ok: false,
    http_status: null,
    api_ms: null,
    queue_wait_ms: 0,
    attempts: 1,
    retry_history: [],
    attempts_spend_usd: null,
    attempts_count_billed: 0,
    usage: null,
    observed_usd: null,
    estimated_usd: null,
    parsed: parseModelJson(''),
    audit: buildSyntheticAuditRecord({ rawAnswer: '', syntheticConfirmed: true }),
    diagnostics: null,
    error_message: redactSecrets(message, secrets),
    raw_provider_error: null,
    prompt_block_reason: null,
    should_stop_batch: true,
    transport: null,
  };
  const record = journalResult(dispatch, cell, finishCell(dispatch, cell));
  journal.append(record);
  bookSpend(guard, record);
}

async function runCells(cells, journal, guard, done) {
  for (const cell of cells) {
    if (done.has(cell.cell_id)) continue;
    let dispatch;
    try {
      assertBudget(guard, CALL_ESTIMATE_USD);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message === 'daily_soft_stop_reached') {
        console.error('STOP daily_soft_stop_reached');
        return true;
      }
      throw error;
    }
    let prepared;
    try {
      prepared = await materialize(cell);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      recordStop(journal, guard, cell, message);
      console.error(`STOP materialize cell=${cell.cell_id}`);
      return true;
    }
    try {
      dispatch = await dispatchCell(cell, prepared);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('request_too_large')) {
        recordStop(journal, guard, cell, message);
        console.error(`STOP request_too_large cell=${cell.cell_id}`);
        return true;
      }
      throw error;
    }
    const record = journalResult(dispatch, cell, finishCell(dispatch, cell));
    journal.append(record);
    bookSpend(guard, record);
    if (record.ok === true && Number.isInteger(record.http_status) && record.http_status >= 200 && record.http_status < 300) {
      done.add(cell.cell_id);
    }
    console.log(`${cell.cell_id} http=${record.http_status} ok=${record.ok} invalid=${record.invalid_format}`);
    if (record.should_stop_batch) {
      console.error(`STOP should_stop_batch http=${record.http_status} cell=${cell.cell_id}`);
      return true;
    }
  }
  return false;
}

/**
 * @param {object} gate
 * @param {string[]} routes
 * @returns {string}
 */
function formatRefusal(gate, routes) {
  const parts = routes.map((route) => {
    const row = gate.routes[route];
    return `${route}=${row.verdict} (${row.reason})`;
  });
  return `REFUSED stage B: gate A is ${gate.verdict}. ${parts.join('; ')}. Stage B runs only on a route whose steady 1 FPS gate is GO.`;
}

/**
 * @param {object[]} records
 * @returns {object[]}
 */
export function stageBSummary(records) {
  const rows = records.filter((row) => row && row.event === 'result' && row.wave === WAVE && (row.stage === 'B1' || row.stage === 'B2'));
  /** @type {Map<string, object>} */
  const chosen = new Map();
  for (const row of rows) {
    const id = String(row.cell_id ?? '');
    chosen.set(id, preferMeasurement(chosen.get(id), row));
  }
  const accepted = [...chosen.values()].filter((row) => row.ok === true && http2xx(row));
  /** @type {Map<string, object[]>} */
  const groups = new Map();
  for (const row of accepted) {
    const key = `${row.stage}|${normalizeRoute(row.route)}|${row.arm}`;
    const bucket = groups.get(key) ?? [];
    bucket.push(row);
    groups.set(key, bucket);
  }
  return [...groups.entries()].map(([key, bucket]) => {
    const [stage, route, arm] = key.split('|');
    const exact = bucket.reduce((sum, row) => sum + (typeof row.targets_exact === 'number' ? row.targets_exact : 0), 0);
    const total = bucket.reduce((sum, row) => sum + (typeof row.targets_total === 'number' ? row.targets_total : 0), 0);
    const perFrame = bucket.map((row) => (typeof row.tokens_per_frame === 'number' ? row.tokens_per_frame : null))
      .filter((value) => value != null);
    const within70 = bucket.filter((row) => row.within_70 === true).length;
    const within280 = bucket.filter((row) => row.within_280 === true).length;
    const billingOk = bucket.filter((row) => row.billing_ok === true).length;
    return {
      stage,
      route,
      arm,
      cells: bucket.length,
      accuracy: total === 0 ? null : exact / total,
      slideshow_pass: arm === 'mp4_1fps' && total > 0 ? exact / total >= SLIDESHOW_ACCURACY_BAR : null,
      max_tokens_per_frame: perFrame.length === 0 ? null : Math.max(.../** @type {number[]} */ (perFrame)),
      within_70: within70,
      within_280: within280,
      billing_ok: billingOk,
    };
  });
}

/**
 * @param {number|null} value
 * @returns {string}
 */
function formatRatio(value) {
  return typeof value === 'number' ? value.toFixed(4) : 'n/a';
}

/**
 * @param {object[]} records
 * @returns {string}
 */
function formatReport(records) {
  const gate = gateStageA(records);
  const lines = [
    `wave ${WAVE}`,
    `soft_stop_usd ${DAILY_SOFT_STOP_USD}`,
    'route steady canary median_cer max_cer max_vtok_per_frame verdict reason',
  ];
  for (const route of ROUTES) {
    const row = gate.routes[route];
    lines.push([
      route,
      `${row.steady_present}/${row.steady_expected}`,
      formatRatio(row.canary_rate),
      formatRatio(row.median_cer),
      formatRatio(row.max_cer),
      formatRatio(row.max_video_tokens_per_frame),
      row.verdict,
      row.reason,
    ].join(' '));
  }
  lines.push(`verdict ${gate.verdict}`);
  lines.push(`pass ${gate.pass}`);
  lines.push(`stage_b_note ${B2_ARM_NOTE}`);
  lines.push('stage_b_note slideshow_verdict=accuracy>=0.85; per_frame targets 70 and 280; billing_ok means tokens_per_frame<=280');
  lines.push('stage_b stage route arm cells accuracy slideshow_85 max_per_frame within_70 within_280 billing_ok');
  const stageB = stageBSummary(records);
  if (stageB.length === 0) lines.push('stage_b none');
  for (const row of stageB) {
    lines.push([
      'stage_b',
      row.stage,
      row.route,
      row.arm,
      String(row.cells),
      formatRatio(row.accuracy),
      row.slideshow_pass == null ? 'n/a' : String(row.slideshow_pass),
      formatRatio(row.max_tokens_per_frame),
      `${row.within_70}/${row.cells}`,
      `${row.within_280}/${row.cells}`,
      `${row.billing_ok}/${row.cells}`,
    ].join(' '));
  }
  return lines.join('\n');
}

/**
 * @param {{ wave: string, stage_a: object[], stage_b: object[] }} plan
 * @returns {object}
 */
function summarizePlan(plan) {
  /** @type {Record<string, number>} */
  const b1 = {};
  /** @type {Record<string, number>} */
  const b2 = {};
  for (const cell of plan.stage_b) {
    const bucket = cell.stage === 'B1' ? b1 : b2;
    bucket[cell.arm] = (bucket[cell.arm] ?? 0) + 1;
  }
  return {
    wave: plan.wave,
    dry_run: true,
    api: false,
    journal: false,
    encoding: false,
    route_difference: ROUTE_DIFFERENCE,
    stage_a: {
      cells: plan.stage_a.length,
      clips: STAGE_A_CLIPS.length,
      routes: ROUTES,
      cell_ids: plan.stage_a.map((cell) => cell.cell_id),
    },
    stage_b: {
      cells: plan.stage_b.length,
      b1_cells: plan.stage_b.filter((cell) => cell.stage === 'B1').length,
      b2_cells: plan.stage_b.filter((cell) => cell.stage === 'B2').length,
      b1_by_arm: b1,
      b2_by_arm: b2,
      counts: {
        photo_sets: B1_COUNTS,
        page_sets: B2_PAGE_COUNTS,
        b1_arms: B1_ARMS.map((item) => item.arm),
        b2_arms: B2_ARMS.map((item) => item.arm),
      },
      b2_note: B2_ARM_NOTE,
    },
  };
}

/**
 * Local grade and gate checks used by dry-run. They do not encode or call the network.
 * @returns {void}
 */
function assertLocalOracles() {
  if (cer('КЛ-81', 'КЛ-81') !== 0) throw new Error('cer identity failed');
  if (cer('abcd', 'abXd') !== 0.25) throw new Error('cer substitution failed');
  const gold = [
    { card: 'КЛ-81', line: 'Тариф 417.' },
    { card: 'ЖФ-35', line: 'Тариф 286.' },
    { card: 'ЯМ-62', line: 'Тариф 593.' },
  ];
  const perfect = gradeVideoAnswer(JSON.stringify({ cards: gold }), gold, { video_tokens: 840 });
  if (!perfect.canary_order_ok || perfect.cer !== 0 || perfect.exact_cards !== true) throw new Error('perfect grade failed');
  if (perfect.video_tokens_per_frame !== 280 || perfect.billing_ok !== true || perfect.frames_source !== 3) {
    throw new Error('280 vtok/frame grade failed');
  }
  const over = gradeVideoAnswer(JSON.stringify({ cards: gold }), gold, { video_tokens: 843 });
  if (over.billing_ok !== false || over.video_tokens_per_frame <= VTOK_PER_FRAME_LIMIT) throw new Error('281 vtok/frame should fail billing');
  const reordered = gradeVideoAnswer(JSON.stringify({ cards: [gold[1], gold[0], gold[2]] }), gold, { video_tokens: 840 });
  if (reordered.canary_order_ok !== false || reordered.cer !== 0) throw new Error('reorder grade failed');
  const fenced = gradeVideoAnswer(`\`\`\`json\n${JSON.stringify({ cards: gold })}\n\`\`\``, gold, { video_tokens: null });
  if (!fenced.canary_order_ok || fenced.billing_ok !== false || fenced.video_tokens !== null) throw new Error('fenced grade failed');
  const steady = STAGE_A_CLIPS.filter((id) => id.includes('-steady'));
  /** @type {object[]} */
  const records = [];
  for (const route of ROUTES) {
    for (const clipId of steady) {
      records.push({
        event: 'result',
        wave: WAVE,
        stage: 'A',
        route,
        clip_id: clipId,
        ok: true,
        canary_order_ok: true,
        cer: 0,
        video_tokens: 600,
        video_tokens_per_frame: 200,
        frames_source: 3,
      });
    }
  }
  const gate = gateStageA(records);
  if (gate.verdict !== 'GO' || gate.pass !== true) throw new Error(`expected GO, got ${gate.verdict}`);
  const highCer = records.map((row) => (
    row.route === 'openrouter' && row.clip_id === steady[0] ? { ...row, cer: 0.2 } : row
  ));
  const highGate = gateStageA(highCer);
  if (highGate.routes.openrouter.verdict !== 'NO-GO' || highGate.routes.openrouter.reason !== 'max_cer') {
    throw new Error('a steady clip above 5% CER must be NO-GO even when the median is inside the limit');
  }
  if (!(highGate.routes.openrouter.median_cer <= CER_LIMIT)) throw new Error('median CER should stay reported below the limit');
  const eclipsed = records.map((row) => ({ ...row, at: 1 }));
  const hidden = eclipsed.map((row) => (
    row.route === 'openrouter' && row.clip_id === steady[0]
      ? { ...row, at: 9, ok: false, http_status: 500, canary_order_ok: false, cer: 1, video_tokens: null, video_tokens_per_frame: null }
      : row
  ));
  const kept = gateStageA([...eclipsed, ...hidden]);
  if (kept.routes.openrouter.verdict !== 'GO') {
    throw new Error('a later non-2xx row must not hide an accepted steady clip');
  }
  const slideshow = stageBSummary([
    {
      event: 'result', wave: WAVE, stage: 'B1', route: 'openrouter', arm: 'mp4_1fps', cell_id: 'b1-stop',
      ok: false, http_status: 500, at: 2, targets_exact: 0, targets_total: 3,
    },
    {
      event: 'result', wave: WAVE, stage: 'B1', route: 'openrouter', arm: 'mp4_1fps', cell_id: 'b1-stop',
      ok: true, http_status: 200, at: 1, targets_exact: 3, targets_total: 3,
      tokens_per_frame: 70, within_70: true, within_280: true, billing_ok: true,
    },
  ]);
  if (slideshow.length !== 1 || slideshow[0].accuracy !== 1 || slideshow[0].cells !== 1) {
    throw new Error('stage B summary must keep the accepted row when a later failure shares the cell');
  }
  if (!sameWordSet('правый верхний', 'верхний правый')) throw new Error('damage word order should match');
  const inconclusive = gateStageA(records.map((row) => (row.route === 'direct'
    ? { ...row, video_tokens: null, video_tokens_per_frame: null }
    : row)));
  if (inconclusive.routes.direct.verdict !== 'INCONCLUSIVE' || inconclusive.verdict !== 'GO') {
    throw new Error('null video tokens should be inconclusive without erasing the other route');
  }
  const rejected = gateStageA([{
    event: 'result',
    wave: WAVE,
    stage: 'A',
    route: 'openrouter',
    clip_id: steady[0],
    ok: false,
    canary_order_ok: false,
    cer: 1,
  }]);
  if (rejected.routes.openrouter.verdict !== 'INCONCLUSIVE') throw new Error('provider reject must stay inconclusive');
  const emptyBody = gateStageA([{
    event: 'result',
    wave: WAVE,
    stage: 'A',
    route: 'openrouter',
    clip_id: steady[0],
    ok: false,
    http_status: 200,
    canary_order_ok: false,
    cer: 1,
    video_tokens: null,
  }]);
  if (emptyBody.routes.openrouter.verdict !== 'NO-GO') throw new Error('HTTP 200 without canaries must be NO-GO');
  const partial = gateStageA([{
    event: 'result',
    wave: WAVE,
    stage: 'A',
    route: 'openrouter',
    clip_id: steady[0],
    ok: true,
    canary_order_ok: false,
    cer: 0,
    video_tokens: 210,
    video_tokens_per_frame: 70,
  }]);
  if (partial.routes.openrouter.verdict !== 'NO-GO') throw new Error('measured canary miss must be NO-GO');
  if (gateStageA([]).verdict !== 'INCONCLUSIVE') throw new Error('empty journal must be inconclusive');
}

/**
 * @param {string[]} argv
 * @returns {{ mode: 'help'|'dry-run'|'live'|'report', route: 'openrouter'|'direct'|'both', stageA: boolean, stageB: boolean, b1v2: boolean }}
 */
function parseArgs(argv) {
  /** @type {string[]} */
  const flags = [];
  let route = 'both';
  let routeExplicit = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--route') {
      route = argv[index + 1] ?? '';
      routeExplicit = true;
      index += 1;
      continue;
    }
    if (arg.startsWith('--route=')) {
      route = arg.slice('--route='.length);
      routeExplicit = true;
      continue;
    }
    flags.push(arg);
  }
  if (!['openrouter', 'direct', 'both'].includes(route)) {
    throw new Error('--route must be openrouter, direct, or both');
  }
  const known = new Set(['--dry-run', '--live', '--report', '--help', '--stage-b', '--b1-v2']);
  const unknown = flags.filter((flag) => !known.has(flag));
  if (unknown.length > 0) throw new Error(`unknown argument ${unknown.join(', ')}`);
  const stageB = flags.includes('--stage-b');
  const b1v2 = flags.includes('--b1-v2');
  if (b1v2) {
    if (!routeExplicit) route = 'direct';
    if (route !== 'direct') throw new Error('--b1-v2 is restricted to Direct');
    if (stageB) throw new Error('--b1-v2 does not run legacy stage B');
  }
  if (flags.includes('--help') || argv.length === 0) {
    return {
      mode: 'help',
      route: /** @type {'openrouter'|'direct'|'both'} */ (route),
      stageA: false,
      stageB: b1v2 ? false : stageB,
      b1v2,
    };
  }
  const modes = ['dry-run', 'live', 'report'].filter((mode) => flags.includes(`--${mode}`));
  if (b1v2) {
    if (modes.length !== 1) throw new Error('--b1-v2 requires one of --dry-run, --live, or --report');
    return {
      mode: /** @type {'dry-run'|'live'|'report'} */ (modes[0]),
      route: 'direct',
      stageA: false,
      stageB: false,
      b1v2: true,
    };
  }
  if (stageB && (flags.includes('--dry-run') || flags.includes('--report'))) {
    throw new Error('--stage-b is a live run and requires a passed stage A gate in the journal');
  }
  if (modes.length > 1) throw new Error('pass one of --dry-run, --live, or --report');
  if (modes.length === 0 && stageB) {
    return {
      mode: 'live',
      route: /** @type {'openrouter'|'direct'|'both'} */ (route),
      stageA: false,
      stageB: true,
      b1v2: false,
    };
  }
  if (modes.length !== 1) throw new Error('pass one of --dry-run, --live, --report, or --stage-b');
  return {
    mode: /** @type {'dry-run'|'live'|'report'} */ (modes[0]),
    route: /** @type {'openrouter'|'direct'|'both'} */ (route),
    stageA: modes[0] === 'live',
    stageB,
    b1v2: false,
  };
}

/**
 * @returns {void}
 */
function printHelp() {
  console.log([
    'Usage: node w1-video.mjs --dry-run|--live|--report [--route openrouter|direct|both] [--stage-b]',
    'Usage: node w1-video.mjs --b1-v2 --dry-run|--live|--report [--route direct]',
    '--dry-run   Print 28 stage A cells and stage B counts. No API call, journal write, or ffmpeg encode.',
    '--live      Run stage A serially. Stops on should_stop_batch and on the daily soft stop.',
    '--stage-b   Live stage B. Refuses unless the selected route has stage A verdict GO in the journal.',
    '--report    Print the per-route gate table and GO, INCONCLUSIVE, or NO-GO.',
    '--b1-v2     Direct B1 follow-up. 4 sets × n10/n26 × 3 arms. Appends raw-w1-2-b1-v2.jsonl.',
    '             Requires archived Direct stage A GO. Does not dispatch stage A or B2.',
    ROUTE_DIFFERENCE,
  ].join('\n'));
}

/**
 * @param {{ mode: 'live', route: 'openrouter'|'direct'|'both', stageA: boolean, stageB: boolean }} options
 * @returns {Promise<void>}
 */
async function runLive(options) {
  // * Exclusive writer for the archived journal. Dry-run and report do not take the lock.
  return withJournalLock(journalPath(), () => runLiveUnlocked(options));
}

/**
 * @param {{ mode: 'live', route: 'openrouter'|'direct'|'both', stageA: boolean, stageB: boolean }} options
 * @returns {Promise<void>}
 */
async function runLiveUnlocked(options) {
  const plan = buildPlan();
  const selected = options.route === 'both' ? [...ROUTES] : [options.route];
  const filePath = journalPath();
  const journal = createJournal(filePath);
  const guard = new DailyBudgetGuard();
  loadBudgetFromJournals(guard, v5JournalPaths());
  const done = journal.completedIds();
  if (options.stageA) {
    const cells = plan.stage_a.filter((cell) => selected.includes(cell.route));
    const stopped = await runCells(cells, journal, guard, done);
    if (stopped) return;
  }
  if (!options.stageB) return;
  const gate = gateStageA(journal.readAll());
  const allowed = selected.filter((route) => gate.routes[route].verdict === 'GO');
  if (allowed.length === 0) {
    console.error(formatRefusal(gate, selected));
    process.exitCode = 2;
    return;
  }
  const cells = plan.stage_b.filter((cell) => allowed.includes(cell.route));
  if (cells.some((cell) => cell.carrier === 'video' || cell.carrier === 'webp')) {
    await assertFfmpeg();
  }
  await runCells(cells, journal, guard, done);
}

/**
 * Reads archived Direct stage A. Appends only the v2 journal and never dispatches stage A or B2.
 * @param {{ protocol: string, route: 'direct', cells: object[] }} plan
 * @returns {Promise<void>}
 */
async function runB1V2Live(plan) {
  const archiveRecords = existsSync(journalPath()) ? createJournal(journalPath()).readAll() : [];
  const gate = gateStageA(archiveRecords);
  if (gate.routes.direct.verdict !== 'GO') {
    console.error(formatRefusal(gate, ['direct']));
    process.exitCode = 2;
    return;
  }
  if (plan.cells.some((cell) => cell.stage !== 'B1' || cell.route !== 'direct' || cell.follow_up !== 'b1-v2')) {
    throw new Error('B1 v2 plan is not Direct-only');
  }
  const filePath = b1V2JournalPath();
  return withJournalLock(filePath, async () => {
    const journal = createJournal(filePath);
    const guard = new DailyBudgetGuard();
    loadBudgetFromJournals(guard, v5JournalPaths());
    const done = journal.completedIds();
    if (plan.cells.some((cell) => cell.carrier === 'video')) await assertFfmpeg();
    await runCells(plan.cells, journal, guard, done);
  });
}

/**
 * @returns {Promise<void>}
 */
async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.b1v2) {
    if (options.mode === 'help') {
      printHelp();
      return;
    }
    const plan = buildB1V2Plan();
    if (options.mode === 'dry-run') {
      console.log(JSON.stringify(summarizeB1V2(plan, { mode: 'dry-run', journalPresent: false }), null, 2));
      return;
    }
    if (options.mode === 'report') {
      const filePath = b1V2JournalPath();
      const journalPresent = existsSync(filePath);
      const records = journalPresent ? createJournal(filePath).readAll() : [];
      console.log(JSON.stringify(summarizeB1V2(plan, { mode: 'report', records, journalPresent }), null, 2));
      return;
    }
    await runB1V2Live(plan);
    return;
  }
  if (options.mode === 'help') {
    printHelp();
    return;
  }
  if (options.mode === 'dry-run') {
    assertLocalOracles();
    const plan = buildPlan();
    const summary = summarizePlan(plan);
    if (summary.stage_a.cells !== 28) throw new Error(`stage A cell count ${summary.stage_a.cells}`);
    console.log(JSON.stringify(summary, null, 2));
    return;
  }
  if (options.mode === 'report') {
    const filePath = journalPath();
    const records = existsSync(filePath) ? createJournal(filePath).readAll() : [];
    console.log(formatReport(records));
    return;
  }
  await runLive(options);
}

/**
 * True only when this file is the process entry point.
 * @returns {boolean}
 */
function isDirectCli() {
  const entry = process.argv[1];
  if (typeof entry !== 'string' || entry.length === 0) return false;
  const here = fileURLToPath(import.meta.url);
  const absolute = entry.startsWith('\\\\') || /^[a-zA-Z]:[\\/]/u.test(entry) ? entry : join(process.cwd(), entry);
  return here.replace(/\\/gu, '/').toLowerCase() === absolute.replace(/\\/gu, '/').toLowerCase();
}

if (isDirectCli()) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    let secrets = [];
    try {
      const env = loadResearchEnv();
      secrets = [env.OPENROUTER_KEY, env.GEMINI_API_KEY].filter((secret) => secret.length >= 6);
    } catch {
      secrets = [];
    }
    console.error(redactSecrets(message, secrets));
    process.exitCode = 1;
  });
}
