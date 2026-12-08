/**
 * @fileoverview Two-stage synthetic cache experiment and read-only W1.3 archive report.
 */

import { createHash, randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DAILY_SOFT_STOP_USD,
  DEFAULT_CODEC,
  DEFAULT_MAX_TOKENS,
  DEFAULT_SERVICE_TIER,
  DailyBudgetGuard,
} from './budget-v5.mjs';
import {
  MODELS,
  PACING_CHARS_PER_TOKEN,
  buildJsonSchemaResponseFormat,
  dispatchOpenRouter,
  dispatchDirectGoogle,
  forecastPacedStarts,
  googleImagePart,
  estimateOpenRouterCostUsd,
  loadResearchEnv,
  openRouterImagePart,
} from './client-v5.mjs';
import {
  buildSyntheticAuditRecord,
  redactSecrets,
} from './diagnostics.mjs';
import { assertBudget, createJournal, loadBudgetFromJournals, makeResultRecord, withJournalLock } from './journal-v5.mjs';
import { parseModelJson } from './json-parse.mjs';
import { memoryFixtures } from '../v4/w1-memory-fixtures.mjs';
import { encodePagesParallel, loadDenseGeometry, rasterizeDenseText } from '../v2/dense-renderer.mjs';

/** @type {'V5-W1.3'} */
export const WAVE = 'V5-W1.3';

/** @type {string} */
export const JOURNAL_FILENAME = 'raw-w1-3-v2.jsonl';
const LEGACY_FILENAME = 'raw-w1-3.jsonl';
const PROTOCOL = 'V5-W1.1-C';
const HERE = dirname(fileURLToPath(import.meta.url));
const MINUTE = 60_000;
const MAX_TOKEN_DELTA = 50;
const CACHE_FLOOR = 4096;

/**
 * Russian characters per token. Divergence probes compare `cached_tokens` with `chars / 2.86`.
 * @type {number}
 */
export const CHARS_PER_TOKEN = 2.86;

/**
 * Stable prefix length for TTL, segment, invalidation, keep-warm, and stampede text.
 * 72_000 / 2.86 ≈ 25_175 tokens. The design floor is about 14_000 characters (~4_096 tokens).
 * A provider that leaves ~2_050 tail tokens uncached still caches about
 * (25_175 − 2_050) / 25_175 ≈ 0.92 of this prefix.
 * @type {number}
 */
export const MIN_PREFIX_CHARS = 72_000;

/** @type {number} */
export const PARTIAL_WARM_CHARS = 198_000;

/**
 * Appended settle tail, in tokens. The character length is `round(tokens * 2.86)`.
 * @type {number}
 */
export const PARTIAL_TAIL_TOKENS = 2_050;

/** @type {number} Character length of {@link PARTIAL_TAIL_TOKENS}. */
export const PARTIAL_TAIL_CHARS = Math.round(PARTIAL_TAIL_TOKENS * CHARS_PER_TOKEN);

/** @type {readonly number[]} Cross-chat and same-chat production cuts, in characters. */
export const PARTIAL_DIVERGE_CHARS = Object.freeze([70_900, 185_500]);

/**
 * Step past the warmed prefix, in tokens. The probe follows the canon for
 * `round(tokens * 2.86)` extra characters and then diverges.
 * @type {number}
 */
export const CACHE_STEP_TOKENS = 16_384;

/** @type {number} Character length of {@link CACHE_STEP_TOKENS}. */
export const CACHE_STEP_CHARS = Math.round(CACHE_STEP_TOKENS * CHARS_PER_TOKEN);

/** @type {number} Vision tokens charged for one high-detail page when the response meter is missing. */
export const VP8L_TOKENS_PER_PAGE = 1_120;

/** @type {number} `cached/reference >= 0.9` is a full hit. */
export const CACHE_FULL_RATIO = 0.9;

/** @type {number} `cached/reference >= 0.1` and below {@link CACHE_FULL_RATIO} is partial. */
export const CACHE_PARTIAL_RATIO = 0.1;

/** @type {readonly number[]} Minutes. Flex uses every delay. Default uses 10 and 30 only. */
export const TTL_DELAYS_MIN = Object.freeze([1, 5, 10, 30]);

/** @type {readonly number[]} */
export const TTL_DEFAULT_DELAYS_MIN = Object.freeze([10, 30]);

/** @type {readonly ('text'|'vp8l')[]} */
export const CARRIERS = Object.freeze(['text', 'vp8l']);

/** @type {number} Independent prefixes per delay, carrier, and tier. */
export const TTL_REPS = 3;

/** @type {number} */
export const SEGMENT_PROBES = 5;

/** @type {number} */
export const STAMPEDE_CALLS = 12;

/** @type {number} */
export const SINGLEFLIGHT_CALLERS = 12;

/** @type {number} A probe is inside the grace when it is sent by scheduled delay plus this many seconds. */
export const PROBE_GRACE_S = 90;

const QUESTION_A = 'Какая метка стоит в начале этого архива? Верни ее в поле code.';
const LEGACY_QUESTION = 'Повтори метку из начала архива. Поле code, без пояснений.';
const ACK = 'Принято.';

const SEGMENT_TAILS = Object.freeze([
  'Назови метку архива в поле code.',
  'Какой код указан в первой строке? Поле code.',
  'Какая метка указана в начале архива? Верни ее в поле code.',
  'Нужна только метка из начала. Поле code.',
  'Поле code: метка этого архива.',
  'Сообщи метку архива коротко в code.',
]);
const QUESTION_B = SEGMENT_TAILS[2];

const CODE_SCHEMA = Object.freeze({
  type: 'object',
  properties: Object.freeze({
    code: Object.freeze({
      type: 'string',
      description: 'Короткая метка из архива.',
    }),
  }),
  required: Object.freeze(['code']),
  additionalProperties: false,
});

const CODE_SCHEMA_ALT_DESCRIPTION = Object.freeze({
  type: 'object',
  properties: Object.freeze({
    code: Object.freeze({
      type: 'string',
      description: 'Индекс метки, а не формулировка вопроса.',
    }),
  }),
  required: Object.freeze(['code']),
  additionalProperties: false,
});

const GOOGLE_CODE_SCHEMA = Object.freeze({
  type: 'OBJECT', required: CODE_SCHEMA.required,
  properties: { code: { type: 'STRING', description: CODE_SCHEMA.properties.code.description } },
});

const CACHE_TOOLS = Object.freeze([{
  type: 'function',
  function: Object.freeze({
    name: 'read_index',
    description: 'Прочитать метку синтетического архива.',
    parameters: Object.freeze({
      type: 'object',
      properties: Object.freeze({}),
      additionalProperties: false,
    }),
  }),
}]);

/** @type {{partial: object}|null} */
let prefixCache = null;

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function plainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {string} text
 * @returns {string}
 */
function sha256Text(text) {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * @param {Buffer[]} buffers
 * @returns {string}
 */
function sha256Buffers(buffers) {
  const hash = createHash('sha256');
  for (const buffer of buffers) hash.update(buffer);
  return hash.digest('hex');
}

/**
 * @param {number} chars
 * @returns {number}
 */
function tokensFromChars(chars) {
  return chars / CHARS_PER_TOKEN;
}

/**
 * Page-count fallback for a VP8L prefix when the response omits `prompt_tokens`.
 * One high-detail page is {@link VP8L_TOKENS_PER_PAGE}. About 8_000 characters fit on one G3T page.
 * @param {number} chars
 * @returns {number}
 */
function vp8lTokensForChars(chars) {
  return Math.max(1, Math.ceil(chars / 8_000)) * VP8L_TOKENS_PER_PAGE;
}

/**
 * @param {string} carrier
 * @returns {boolean}
 */
function imageCarrier(carrier) {
  return carrier === 'vp8l' || carrier === 'png';
}

/**
 * @param {string} order
 * @returns {string}
 */
function systemPrompt(order) {
  // * Insertion order is the only difference. Values stay identical.
  const config = order === 'alt'
    ? { answer: 'code', task: 'settle', archive: '4816' }
    : { archive: '4816', task: 'settle', answer: 'code' };
  return `Ты читаешь синтетический архив. Конфиг ${JSON.stringify(config)}. Верни только JSON с полем code: короткая метка из начала архива.`;
}

/**
 * @param {object} [schema]
 * @returns {object}
 */
function codeResponseFormat(schema = CODE_SCHEMA) {
  return buildJsonSchemaResponseFormat('cache_code', schema);
}

/**
 * @param {string} id
 * @returns {string}
 */
function leadFor(id) {
  return `Начало архива ${id}. Метка раздела 4816. Этот фрагмент открывает только данный префикс. `;
}

/**
 * @param {number} index
 * @returns {string}
 */
function variationBridge(index) {
  const words = ['ноль', 'один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять'];
  const digits = String(index).split('').map((digit) => words[Number(digit)]).join(' ');
  return `Дополнение номер ${digits}. В этой вставке дежурный отметил отдельную смену, чтобы продолжение архива не повторяло предыдущий кусок дословно.`;
}

/**
 * @param {string} text
 * @param {number} start
 * @param {number} length
 * @returns {string}
 */
function sliceWrap(text, start, length) {
  if (text.length < length) throw new Error('corpus is shorter than one cache prefix');
  let out = '';
  let index = start % text.length;
  const origin = index;
  while (out.length < length) {
    const chunk = text.slice(index, index + (length - out.length));
    if (chunk.length === 0) {
      index = 0;
      continue;
    }
    out += chunk;
    index = (index + chunk.length) % text.length;
    if (index === origin && out.length < length) break;
  }
  if (out.length < length) throw new Error('wrapped corpus did not fill a cache prefix');
  return out.slice(0, length);
}

/**
 * @param {string} id
 * @param {string} corpus
 * @param {string} bodyKey
 * @returns {string}
 */
function prefixFromCorpus(id, corpus, bodyKey) {
  const lead = leadFor(id);
  let offset = 0;
  for (let index = 0; index < bodyKey.length; index += 1) {
    offset = (offset + (bodyKey.charCodeAt(index) * (index + 1))) % corpus.length;
  }
  const body = sliceWrap(corpus, offset, MIN_PREFIX_CHARS - lead.length);
  const text = lead + body;
  if (text.length !== MIN_PREFIX_CHARS) throw new Error(`prefix ${id} length ${text.length}`);
  return text;
}

/**
 * @param {string} seedText
 * @param {number} length
 * @returns {string}
 */
function fitLength(seedText, length) {
  const unit = ' Верни метку в поле code.';
  let out = seedText;
  if (out.length > length) return out.slice(0, length);
  while (out.length + unit.length <= length) out += unit;
  if (out.length < length) out += unit.slice(0, length - out.length);
  if (out.length !== length) throw new Error('fitted text missed its length');
  return out;
}

/**
 * @param {string} document
 * @param {number} at
 * @param {string} label
 * @returns {string}
 */
function divergeAt(document, at, label) {
  const head = document.slice(0, at);
  const suffix = `РАСХОЖДЕНИЕ ${label}. Дальше другая смена и другая пристань. Верни метку в поле code.`;
  const probe = head + suffix;
  let shared = 0;
  const limit = Math.min(probe.length, document.length);
  while (shared < limit && probe[shared] === document[shared]) shared += 1;
  if (shared !== at) throw new Error(`divergence ${label} shares ${shared} characters, expected ${at}`);
  return probe;
}

/**
 * @param {{ id: string, source: string }[]} sources
 * @returns {string}
 */
function buildPartialDocument(sources) {
  const need = PARTIAL_WARM_CHARS + CACHE_STEP_CHARS + 1_000;
  const parts = [];
  let round = 0;
  let text = '';
  while (text.length < need) {
    if (round > 5_000) throw new Error('partial corpus did not reach 198000 characters');
    for (const source of sources) {
      const piece = source.source.trim();
      if (piece.length === 0) throw new Error(`empty memory fixture ${source.id}`);
      parts.push(piece, variationBridge(round));
      round += 1;
      text = parts.join('\n');
      if (text.length >= need) break;
    }
  }
  return text;
}

/**
 * @param {string} tier
 * @param {string} carrier
 * @param {number} delay
 * @param {number} rep
 * @returns {string}
 */
function ttlPrefixId(tier, carrier, delay, rep) {
  return `ttl-${tier}-${carrier}-d${String(delay).padStart(2, '0')}-r${rep}`;
}

/**
 * Shared fixture corpus and the 198_000-character partial document.
 * Fixture sources are concatenated with seeded Russian bridges. No register noise is inserted.
 * @returns {{ partial: { document: string, warmText: string, tailText: string, diverge: Record<string, string>, stepText: string, stepDivergenceAt: number } }}
 */
export function buildPrefixes() {
  if (prefixCache) return prefixCache;
  const sources = memoryFixtures().map((item) => ({ id: item.id, source: item.source }));
  if (sources.length < 8) throw new Error('memoryFixtures returned too few sources');
  const document = buildPartialDocument(sources);
  const warmText = document.slice(0, PARTIAL_WARM_CHARS);
  const tail = fitLength(
    'РАСХОЖДЕНИЕ ВОПРОСА. Какая метка стоит в начале архива? Верни метку в поле code.',
    PARTIAL_TAIL_CHARS,
  );
  const tailText = warmText + tail;
  const stepDivergenceAt = PARTIAL_WARM_CHARS + CACHE_STEP_CHARS;
  const stepText = divergeAt(document, stepDivergenceAt, 'ШАГА');
  /** @type {Record<string, string>} */
  const diverge = {};
  for (const cut of PARTIAL_DIVERGE_CHARS) {
    diverge[String(cut)] = divergeAt(document, cut, String(cut));
  }
  let sharedTail = 0;
  const tailLimit = Math.min(tailText.length, document.length);
  while (sharedTail < tailLimit && tailText[sharedTail] === document[sharedTail]) sharedTail += 1;
  if (warmText.length !== PARTIAL_WARM_CHARS) throw new Error('partial warm length');
  if (tail.length !== PARTIAL_TAIL_CHARS || tailText.length !== PARTIAL_WARM_CHARS + PARTIAL_TAIL_CHARS) {
    throw new Error('partial tail length');
  }
  if (!tailText.startsWith(warmText) || sharedTail !== PARTIAL_WARM_CHARS) {
    throw new Error(`partial tail does not extend the warm text by ${PARTIAL_TAIL_CHARS} characters (${PARTIAL_TAIL_TOKENS} tokens)`);
  }
  if (!stepText.startsWith(warmText)) throw new Error('step probe does not extend the warm text');

  prefixCache = {
    partial: { document, warmText, tailText, diverge, stepText, stepDivergenceAt },
  };
  return prefixCache;
}

/**
 * Classifies a cache read against a reference token count.
 * Full is `cached/reference >= 0.9`. Partial is `0.1 <= ratio < 0.9`. Miss is `ratio < 0.1`.
 * A missing or non-positive reference returns `unknown`.
 * The TTL table passes measured `prompt_tokens`. The invalidation map passes expected prefix tokens.
 * @param {unknown} cached
 * @param {unknown} prompt
 * @returns {{ cached: number|null, prompt: number|null, ratio: number|null, bucket: 'full'|'partial'|'miss'|'unknown' }}
 */
export function classifyCache(cached, prompt) {
  const cachedOk = typeof cached === 'number' && Number.isFinite(cached) && cached >= 0;
  const promptOk = typeof prompt === 'number' && Number.isFinite(prompt) && prompt > 0;
  if (!cachedOk || !promptOk) {
    return {
      cached: cachedOk ? cached : null,
      prompt: promptOk ? prompt : null,
      ratio: null,
      bucket: 'unknown',
    };
  }
  const ratio = cached / prompt;
  let bucket = 'miss';
  if (ratio >= CACHE_FULL_RATIO) bucket = 'full';
  else if (ratio >= CACHE_PARTIAL_RATIO) bucket = 'partial';
  return { cached, prompt, ratio, bucket };
}

/**
 * @param {object} partial
 * @param {string} kind
 * @returns {{ text: string, sharedChars: number, divergenceAt: number|null, expectedTokens: number }}
 */
function partialProbeSpec(partial, kind) {
  if (kind === 'warm') {
    return {
      text: partial.warmText,
      sharedChars: PARTIAL_WARM_CHARS,
      divergenceAt: null,
      expectedTokens: tokensFromChars(PARTIAL_WARM_CHARS),
    };
  }
  if (kind === 'tail') {
    return {
      text: partial.tailText,
      sharedChars: PARTIAL_WARM_CHARS,
      divergenceAt: PARTIAL_WARM_CHARS,
      expectedTokens: tokensFromChars(PARTIAL_WARM_CHARS),
    };
  }
  if (kind === 'step') {
    return {
      text: partial.stepText,
      sharedChars: PARTIAL_WARM_CHARS,
      divergenceAt: partial.stepDivergenceAt,
      expectedTokens: tokensFromChars(PARTIAL_WARM_CHARS),
    };
  }
  const cut = Number(kind);
  return {
    text: partial.diverge[String(cut)],
    sharedChars: cut,
    divergenceAt: cut,
    expectedTokens: tokensFromChars(cut),
  };
}

/** Each group has one independent cache identity and an ordered list of measurements. */
export function buildPlan(stage = 'pilot') {
  if (!['pilot', 'stage-2'].includes(stage)) throw new Error('stage must be pilot or stage-2');
  const cells = [];
  function group(id, series, options, probes) {
    const groupId = stage === 'pilot' ? `pilot-${id}` : id;
    const common = {
      stage, group_id: groupId, series, carrier: 'text', route: 'openrouter',
      tier: DEFAULT_SERVICE_TIER, effort: 'low', max_tokens: DEFAULT_MAX_TOKENS,
      schema: 'canon', system_order: 'canon', question: QUESTION_A, ...options,
    };
    const warmId = `${groupId}-warm`;
    const add = (spec) => {
      const cell = { ...common, ...spec };
      const chars = cell.series === 'partial'
        ? partialProbeSpec(buildPrefixes().partial, cell.phase === 'warm' ? 'warm' : cell.arm === 'tail2050' ? 'tail' : cell.arm).text.length
        : MIN_PREFIX_CHARS;
      cell.estimate_prompt_tokens = 200 + (cell.carrier === 'vp8l' ? vp8lTokensForChars(chars) : Math.ceil(tokensFromChars(chars)));
      cells.push(cell);
    };
    add({ cell_id: warmId, phase: 'warm', arm: 'warm', depends_on: null });
    for (const probe of probes) {
      add({ phase: 'probe', depends_on: warmId, cell_id: `${groupId}-${probe.arm}`, ...probe });
    }
  }
  const ttl = (id, opts) => group(id, 'ttl', opts, [{ arm: 'probe', question: QUESTION_B }]);
  const ping = { arm: 'ping', max_tokens: 1 };
  if (stage === 'pilot') {
    for (const carrier of CARRIERS) ttl(`ttl-or-${carrier}`, { carrier, delay_min: 1 });
    group('inv-text', 'invalidation', {}, [{ arm: 'identical' }]);
    group('keep-a', 'keep-warm', {}, [ping]);
    for (const route of ['openrouter', 'direct-google']) {
      group(`wording-${route}`, 'wording', {
        route, tier: route === 'openrouter' ? 'flex' : 'default', question: QUESTION_B,
      }, [{ arm: 'legacy', question: LEGACY_QUESTION }]);
    }
    for (const carrier of CARRIERS) {
      ttl(`ttl-direct-${carrier}`, { carrier, delay_min: 1, route: 'direct-google', tier: 'default', conditional: true });
    }
  } else {
    // * Interleave delays in two-carrier cohorts so short probes can finish during longer waits.
    for (let rep = 0; rep < TTL_REPS; rep += 1) {
      for (const [tier, delay] of [['flex', 30], ['flex', 1], ['default', 30], ['flex', 5], ['flex', 10], ['default', 10]]) {
        for (const carrier of CARRIERS) {
          ttl(ttlPrefixId(tier, carrier, delay, rep), { tier, delay_min: delay, carrier, rep });
        }
      }
    }
    group('keep-a', 'keep-warm', {}, [{ ...ping, delay_min: 4 }, { arm: 'probe', question: QUESTION_B, delay_min: 9 }]);
    group('keep-b', 'keep-warm', {}, [{ arm: 'probe', question: QUESTION_B, delay_min: 9 }]);
    group('inv-text', 'invalidation', {}, [
      { arm: 'identical' }, { arm: 'effort', effort: 'medium' }, { arm: 'schema', schema: 'alt' },
      { arm: 'key-order', system_order: 'alt' }, { arm: 'tools', tools: true },
    ]);
    for (const arm of ['tail2050', '70900', '185500', 'step']) {
      group(`partial-text-${arm}`, 'partial', {}, [{ arm, cell_id: `partial-text-${arm}` }]);
    }
  }
  return cells;
}

/**
 * @param {object} cell
 * @returns {number}
 */
export function estimateCellUsd(cell) {
  const promptTokens = Math.max(1_024, cell.estimate_prompt_tokens || 4_096);
  return estimateOpenRouterCostUsd({
    model: MODELS.hydrogen,
    serviceTier: cell.tier === 'default' ? 'default' : 'flex',
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: cell.max_tokens,
      cached_tokens: 0,
    },
  });
}

/**
 * @param {object[]} records
 * @returns {object}
 */
function summarizeLegacy(records) {
  const raw = (Array.isArray(records) ? records : []).filter((row) => plainObject(row) && row.event === 'result' && (row.wave == null || row.wave === WAVE));
  const rows = dedupeByCell(raw);
  const ttl = summarizeTtl(rows);
  const invalidation = summarizeInvalidation(rows);
  const keep = summarizeKeep(rows);
  const stampede = summarizeStampede(rows);
  const singleflight = summarizeSingleflight(rows);
  const segment = summarizeSegment(rows);
  const partial = summarizePartial(rows);
  const gaps = ['text', 'vp8l'].map((carrier) => staleGap(ttl, 'flex', carrier));
  const lateProbes = rows
    .filter((row) => row.phase === 'probe' && isAcceptedRow(row) && row.within_grace === false)
    .map((row) => row.cell_id);
  let verdict = 'INCONCLUSIVE';
  if (gaps.every((gap) => gap.verdict === 'CONFIRMED')) verdict = 'CONFIRMED';
  else if (gaps.some((gap) => gap.verdict === 'NOT_CONFIRMED') && gaps.every((gap) => gap.verdict !== 'INCONCLUSIVE')) verdict = 'NOT_CONFIRMED';
  const verdictReasons = incompleteSeries(rows);
  if (verdictReasons.length > 0) verdict = 'INCONCLUSIVE';
  return {
    wave: WAVE,
    records: rows.length,
    probes_outside_grace: lateProbes,
    verdict_reasons: verdictReasons,
    chars_per_token: CHARS_PER_TOKEN,
    full_ratio: CACHE_FULL_RATIO,
    partial_ratio: CACHE_PARTIAL_RATIO,
    ttl,
    invalidation_map: invalidation,
    keep_warm: keep,
    stampede,
    singleflight,
    segment,
    partial,
    stale_chain_gap: gaps,
    verdict,
    notes: summaryNotes(),
  };
}

/**
 * @returns {string[]}
 */
function summaryNotes() {
  return [
    `Cache buckets: full >= ${CACHE_FULL_RATIO}, partial >= ${CACHE_PARTIAL_RATIO} and < ${CACHE_FULL_RATIO}, miss < ${CACHE_PARTIAL_RATIO}, unknown when the measured warm anchor is missing.`,
    'expected_prefix_tokens is the warm call prompt_tokens minus a rough question estimate (characters / 2.86, or the 2050-token partial tail). Partial probes scale that anchor by shared_chars / 198000. characters / 2.86 is not the classification denominator. vp8l page*1120 figures are planning estimates only.',
    'TTL median_cached_ratio stays cached_tokens/prompt_tokens on accepted on-time probes. stale_chain_gap uses those medians and requires meters >= 3, not the raw row count.',
    'stale_chain_gap is CONFIRMED only when the 30-minute cached/prompt median is >= 0.5 and >= half the 5-minute median. Otherwise NOT_CONFIRMED when both delays have at least 3 metered rows, or INCONCLUSIVE when a meter is missing. Probes later than delay*60+90s are excluded.',
    'Implicit cache is best-effort: RAM up to 24h and SSD up to 12h. There is no cache-write fee. The floor is 4096 tokens. A keep-alive ping does not guarantee the entry survives.',
    'probe_dispatch_at is the journal time minus api_ms minus queue_wait_ms, the start of the winning attempt. actual_elapsed_s is that stamp minus the warm timestamp.',
    `Prefixes below the partial document are ${MIN_PREFIX_CHARS} characters (72_000/2.86 ≈ 25_175 tokens). The partial tail is ${PARTIAL_TAIL_TOKENS} tokens (${PARTIAL_TAIL_CHARS} characters). The step diverges ${CACHE_STEP_TOKENS} tokens (${CACHE_STEP_CHARS} characters) past the warm text.`,
    'The stampede uses 12 parallel raw fetches because dispatchOpenRouter serializes calls on one queue, which would remove the stampede.',
    'The tools probe is a raw fetch with the same pinned flex body plus tools. dispatchOpenRouter does not forward tools. A refresh warm precedes it. Segment and invalidation may run while a timed probe is more than 90s away. Partial and stampede wait until TTL and keep-warm probes are finished.',
    'The diagnostic register call is labelled diagnostic_only. Its HTTP outcome, including a historical 403, does not stop the main series.',
  ];
}

/**
 * @param {object} row
 * @returns {{ cached: number|null, prompt: number|null, write: number|null, apiMs: number|null }}
 */
function metersOf(row) {
  const usage = plainObject(row.usage) ? row.usage : {};
  const num = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);
  return {
    cached: num(row.cached_tokens ?? usage.cached_tokens),
    prompt: num(row.prompt_tokens ?? usage.prompt_tokens),
    write: num(row.cache_write_tokens ?? usage.cache_write_tokens),
    apiMs: num(row.api_ms),
  };
}

/**
 * Bucket denominator is the measured warm anchor stored on the row.
 * A missing anchor stays unknown. Planning estimates are not substituted.
 * @param {object} row
 * @returns {{ cached: number|null, prompt: number|null, ratio: number|null, bucket: 'full'|'partial'|'miss'|'unknown' }}
 */
function classifyRow(row) {
  const meter = metersOf(row);
  const expected = typeof row.expected_prefix_tokens === 'number' && row.expected_prefix_tokens > 0
    ? row.expected_prefix_tokens
    : null;
  return classifyCache(meter.cached, expected);
}

/**
 * @param {object} row
 * @returns {boolean}
 */
function isAcceptedRow(row) {
  if (row.ok !== true) return false;
  if (!Number.isInteger(row.http_status) || row.http_status < 200 || row.http_status >= 300) return false;
  if (row.status === 'failed' || row.status === 'provider_error') return false;
  if (row.transport_error === true) return false;
  return true;
}

/**
 * One row per cell. An accepted HTTP 2xx row wins over a failure. Otherwise the later row wins.
 * @param {object[]} rows
 * @returns {object[]}
 */
function dedupeByCell(rows) {
  /** @type {Map<string, object>} */
  const chosen = new Map();
  for (const row of rows) {
    if (typeof row.cell_id !== 'string' || row.cell_id.length === 0) continue;
    const previous = chosen.get(row.cell_id);
    if (!previous) {
      chosen.set(row.cell_id, row);
      continue;
    }
    const previousOk = isAcceptedRow(previous);
    const nextOk = isAcceptedRow(row);
    if (nextOk !== previousOk) {
      if (nextOk) chosen.set(row.cell_id, row);
      continue;
    }
    if ((row.at ?? 0) >= (previous.at ?? 0)) chosen.set(row.cell_id, row);
  }
  return [...chosen.values()];
}

/**
 * @param {object[]} rows
 * @param {string} cellId
 * @returns {object|null}
 */
function lastAccepted(rows, cellId) {
  let found = null;
  for (const row of rows) {
    if (row.cell_id !== cellId || !isAcceptedRow(row)) continue;
    if (!found || (row.at ?? 0) >= (found.at ?? 0)) found = row;
  }
  return found;
}

/**
 * @param {object} cell
 * @param {number|null} warmPrompt
 * @returns {number|null}
 */
function measuredExpected(cell, warmPrompt) {
  if (typeof warmPrompt !== 'number' || !(warmPrompt > 0)) return null;
  const peel = typeof cell.question_token_estimate === 'number' && cell.question_token_estimate > 0
    ? cell.question_token_estimate
    : 0;
  const anchor = Math.max(1, warmPrompt - peel);
  if (cell.series === 'partial' && typeof cell.shared_chars === 'number' && PARTIAL_WARM_CHARS > 0) {
    return anchor * (cell.shared_chars / PARTIAL_WARM_CHARS);
  }
  return anchor;
}

/**
 * Non-TTL series that still lack an accepted row. Rewarmed ids (`base#n`) cover the base id.
 * @param {object[]} rows
 * @returns {string[]}
 */
function incompleteSeries(rows) {
  const accepted = new Set(rows.filter((row) => isAcceptedRow(row)).map((row) => row.cell_id));
  const covered = (cellId) => {
    if (accepted.has(cellId)) return true;
    for (const id of accepted) {
      if (id.startsWith(`${cellId}#`)) return true;
    }
    return false;
  };
  /** @type {string[]} */
  const reasons = [];
  const need = (label, ids) => {
    const missing = ids.filter((id) => !covered(id));
    if (missing.length > 0) reasons.push(`${label} missing ${missing.length}`);
  };
  need('segment', ['segment-text-warm', 'segment-vp8l-warm', ...[1, 2, 3, 4, 5].flatMap((index) => [`segment-text-probe-${index}`, `segment-vp8l-probe-${index}`])]);
  need('invalidation', ['inv-text-warm', 'inv-text-effort', 'inv-text-schema', 'inv-text-key-order', 'inv-text-tools-warm', 'inv-text-tools']);
  need('c2', [0, 1, 2].flatMap((run) => ['cold', 'hot', 'identical', 'png', 'plus1', 'low-detail'].map((arm) => `c2-r${run}-${arm}`)));
  need('partial', ['partial-text-warm', 'partial-text-tail2050', 'partial-text-70900', 'partial-text-185500', 'partial-text-step', 'partial-vp8l-tail-after', 'partial-vp8l-tail-before']);
  need('keep-warm', ['keep-a-warm', 'keep-b-warm', 'keep-a-ping', 'keep-a-probe', 'keep-b-probe']);
  need('stampede', Array.from({ length: STAMPEDE_CALLS }, (_, index) => `stampede-att-${String(index + 1).padStart(2, '0')}`));
  need('singleflight', ['singleflight']);
  return reasons;
}

/**
 * @param {number[]} values
 * @returns {number|null}
 */
function median(values) {
  const nums = values.filter((value) => typeof value === 'number' && Number.isFinite(value)).sort((left, right) => left - right);
  if (nums.length === 0) return null;
  const mid = Math.floor(nums.length / 2);
  if (nums.length % 2 === 1) return nums[mid];
  return (nums[mid - 1] + nums[mid]) / 2;
}

/**
 * @param {object[]} rows
 * @returns {object[]}
 */
function summarizeTtl(rows) {
  /** @type {Map<string, { delay_min: number, tier: string, carrier: string, probes: object[], warms: object[] }>} */
  const groups = new Map();
  for (const row of rows) {
    if (row.series !== 'ttl' || !isAcceptedRow(row)) continue;
    const tier = typeof row.requested_tier === 'string' ? row.requested_tier : row.service_tier;
    const key = `${tier}|${row.carrier}|${row.delay_min}`;
    if (!groups.has(key)) {
      groups.set(key, {
        delay_min: row.delay_min,
        tier: tier ?? 'unknown',
        carrier: row.carrier,
        probes: [],
        warms: [],
      });
    }
    const group = groups.get(key);
    if (row.phase === 'probe') group.probes.push(row);
    if (row.phase === 'warm') group.warms.push(row);
  }
  const table = [];
  for (const group of groups.values()) {
    const included = group.probes.filter((probe) => !ttlProbeLate(probe));
    const ratios = [];
    const cachedTokens = [];
    let meters = 0;
    for (const probe of included) {
      const meter = metersOf(probe);
      if (meter.cached == null || meter.prompt == null) continue;
      meters += 1;
      ratios.push(meter.cached / meter.prompt);
      cachedTokens.push(meter.cached);
    }
    const n = included.length;
    const lateExcluded = group.probes.length - included.length;
    table.push({
      delay_min: group.delay_min,
      tier: group.tier,
      carrier: group.carrier,
      n,
      meters,
      late_excluded: lateExcluded,
      median_cached_ratio: ratios.length > 0 ? median(ratios) : null,
      median_api_ms_warm: median(group.warms.map((row) => metersOf(row).apiMs).filter((value) => value != null)),
      median_api_ms_probe: median(included.map((row) => metersOf(row).apiMs).filter((value) => value != null)),
      median_cached_tokens: cachedTokens.length > 0 ? median(cachedTokens) : null,
      verdict: meters >= TTL_REPS ? 'METERED' : 'INCONCLUSIVE',
    });
  }
  table.sort((left, right) => String(left.tier).localeCompare(String(right.tier))
    || String(left.carrier).localeCompare(String(right.carrier))
    || left.delay_min - right.delay_min);
  return table;
}

/**
 * @param {object[]} table
 * @param {string} tier
 * @param {string} carrier
 * @returns {object}
 */
function staleGap(table, tier, carrier) {
  const at = (delay) => table.find((row) => row.tier === tier && row.carrier === carrier && row.delay_min === delay) ?? null;
  const five = at(5);
  const thirty = at(30);
  const base = { tier, carrier, delay_5: five, delay_30: thirty };
  if (!five || !thirty || (five.meters ?? 0) < TTL_REPS || (thirty.meters ?? 0) < TTL_REPS || five.median_cached_ratio == null || thirty.median_cached_ratio == null) {
    return { ...base, verdict: 'INCONCLUSIVE' };
  }
  // * Both cuts are absolute cached/prompt ratios. The 30-minute median must clear 0.5 and half of the 5-minute median.
  if (thirty.median_cached_ratio >= 0.5 && thirty.median_cached_ratio >= (0.5 * five.median_cached_ratio)) {
    return { ...base, verdict: 'CONFIRMED' };
  }
  return { ...base, verdict: 'NOT_CONFIRMED' };
}

/**
 * A TTL probe missed its grace window when the measured wait exceeds delay minutes plus 90 seconds.
 * @param {object} row
 * @returns {boolean}
 */
function ttlProbeLate(row) {
  if (row.series !== 'ttl' || row.phase !== 'probe') return false;
  if (typeof row.actual_elapsed_s !== 'number' || typeof row.delay_min !== 'number') return false;
  return row.actual_elapsed_s > (row.delay_min * 60) + PROBE_GRACE_S;
}

/**
 * @param {object[]} rows
 * @returns {object[]}
 */
function summarizeInvalidation(rows) {
  const probes = rows.filter((row) => isAcceptedRow(row) && (row.series === 'invalidation' || row.series === 'c2') && row.phase === 'probe');
  return probes.map((row) => {
    const meter = metersOf(row);
    const judged = classifyRow(row);
    const expected = imageCarrier(row.carrier)
      ? (meter.prompt ?? row.warm_prompt_tokens ?? row.vp8l_expected_tokens ?? null)
      : (typeof row.expected_prefix_tokens === 'number' ? row.expected_prefix_tokens : null);
    return {
      cell_id: row.cell_id,
      series: row.series,
      arm: row.arm,
      carrier: row.carrier,
      bucket: judged.bucket,
      ratio: judged.ratio,
      cached_tokens: meter.cached,
      expected_prefix_tokens: expected,
      prompt_tokens: meter.prompt,
    };
  });
}

/**
 * @param {object[]} rows
 * @returns {object}
 */
function summarizeKeep(rows) {
  const pingProbe = lastAccepted(rows, 'keep-a-probe');
  const controlProbe = lastAccepted(rows, 'keep-b-probe');
  const pingCall = lastAccepted(rows, 'keep-a-ping');
  const left = pingProbe ? metersOf(pingProbe) : null;
  const right = controlProbe ? metersOf(controlProbe) : null;
  const pingClass = pingProbe ? classifyRow(pingProbe) : null;
  const controlClass = controlProbe ? classifyRow(controlProbe) : null;
  const pingLimit = ((pingCall?.delay_min ?? 4) * 60) + PROBE_GRACE_S;
  const pingOnTime = pingCall != null
    && typeof pingCall.actual_elapsed_s === 'number'
    && pingCall.actual_elapsed_s <= pingLimit;
  let verdict = 'INCONCLUSIVE';
  // * A miss on the probes is not a failed ping unless the ping itself was an accepted on-time call.
  if (pingOnTime && pingClass && controlClass && pingClass.bucket !== 'unknown' && controlClass.bucket !== 'unknown') {
    if (pingClass.bucket === 'full' && controlClass.bucket === 'miss') verdict = 'PING_PRESERVED';
    else if (pingClass.bucket === 'full' && controlClass.bucket === 'full') verdict = 'BOTH_ALIVE';
    else if ((left?.cached ?? 0) > 0 && (right?.cached ?? 0) === 0) verdict = 'PING_PRESERVED';
    else if (pingClass.bucket === 'miss' && controlClass.bucket === 'miss') verdict = 'PING_FAILED';
    else if (pingClass.ratio != null && controlClass.ratio != null && pingClass.ratio > controlClass.ratio + 0.2) verdict = 'PING_PRESERVED';
    else if (pingClass.ratio != null && controlClass.ratio != null && pingClass.ratio + 0.2 < controlClass.ratio) verdict = 'PING_FAILED';
  }
  return {
    verdict,
    ping_cached_tokens: left?.cached ?? null,
    control_cached_tokens: right?.cached ?? null,
    ping_bucket: pingClass?.bucket ?? 'unknown',
    control_bucket: controlClass?.bucket ?? 'unknown',
    ping_call_cached_tokens: pingCall ? metersOf(pingCall).cached : null,
  };
}

/**
 * @param {object[]} rows
 * @returns {object}
 */
function summarizeStampede(rows) {
  const calls = rows.filter((row) => row.series === 'stampede' && isAcceptedRow(row));
  const latencies = [];
  let cachedPositive = 0;
  let meters = 0;
  for (const row of calls) {
    const meter = metersOf(row);
    if (meter.apiMs != null) latencies.push(meter.apiMs);
    if (meter.cached == null) continue;
    meters += 1;
    if (meter.cached > 0) cachedPositive += 1;
  }
  const min = latencies.length > 0 ? Math.min(...latencies) : null;
  const max = latencies.length > 0 ? Math.max(...latencies) : null;
  return {
    n: calls.length,
    cached_positive: cachedPositive,
    meters,
    latency_ms: { min, max, spread: min == null || max == null ? null : max - min },
    verdict: calls.length < STAMPEDE_CALLS || meters < calls.length ? 'INCONCLUSIVE' : 'METERED',
  };
}

/**
 * @param {object[]} rows
 * @returns {object}
 */
function summarizeSingleflight(rows) {
  const row = lastAccepted(rows, 'singleflight');
  if (!row) return { api_calls: null, callers: SINGLEFLIGHT_CALLERS, all_same_result: null, verdict: 'INCONCLUSIVE' };
  const apiCalls = typeof row.api_calls === 'number' ? row.api_calls : null;
  const allSame = row.all_same_result === true;
  return {
    api_calls: apiCalls,
    callers: typeof row.callers === 'number' ? row.callers : SINGLEFLIGHT_CALLERS,
    all_same_result: row.all_same_result === true ? true : row.all_same_result === false ? false : null,
    verdict: apiCalls === 1 && allSame ? 'SINGLE_DISPATCH' : 'INCONCLUSIVE',
  };
}

/**
 * @param {object[]} rows
 * @returns {object[]}
 */
function summarizeSegment(rows) {
  return CARRIERS.map((carrier) => {
    const probes = rows.filter((row) => isAcceptedRow(row) && row.series === 'segment' && row.carrier === carrier && row.phase === 'probe');
    let any = 0;
    let full = 0;
    const partialRatios = [];
    let metered = 0;
    for (const probe of probes) {
      const judged = classifyRow(probe);
      if (judged.bucket === 'unknown') continue;
      metered += 1;
      if (judged.cached > 0) any += 1;
      if (judged.bucket === 'full') full += 1;
      if (judged.bucket === 'partial') partialRatios.push(judged.ratio);
    }
    return {
      carrier,
      n: probes.length,
      any_hits: any,
      partial_ratios: partialRatios,
      full_hits: full,
      any_hit_ratio: metered ? any / metered : null,
      full_hit_ratio: metered ? full / metered : null,
      hit_ratio: metered > 0 ? full / SEGMENT_PROBES : null,
      verdict: probes.length < SEGMENT_PROBES || metered < probes.length ? 'INCONCLUSIVE' : 'METERED',
    };
  });
}

/**
 * @param {object[]} rows
 * @returns {object[]}
 */
function summarizePartial(rows) {
  return rows.filter((row) => isAcceptedRow(row) && row.series === 'partial' && row.phase === 'probe').map((row) => {
    const meter = metersOf(row);
    const judged = classifyRow(row);
    return {
      cell_id: row.cell_id,
      carrier: row.carrier,
      shared_chars: row.shared_chars ?? null,
      divergence_at: row.divergence_at ?? null,
      expected_prefix_tokens: row.expected_prefix_tokens ?? null,
      step_canon_tokens: row.step_canon_tokens ?? null,
      cached_tokens: meter.cached,
      bucket: judged.bucket,
      ratio: judged.ratio,
    };
  });
}

/**
 * @param {object} summary
 * @returns {string}
 */
function formatReport(summary) {
  const lines = [
    `legacy read-only ${LEGACY_FILENAME}; historical classifications lack the v2 paired controls`,
    `wave ${summary.wave}`,
    `records ${summary.records}`,
    'ttl delay_min | tier | carrier | n | meters | late_excluded | median_cached_ratio | median_api_ms_warm | median_api_ms_probe | median_cached_tokens | verdict',
  ];
  for (const row of summary.ttl) {
    lines.push([
      row.delay_min,
      row.tier,
      row.carrier,
      row.n,
      row.meters ?? 0,
      row.late_excluded ?? 0,
      formatNum(row.median_cached_ratio),
      formatNum(row.median_api_ms_warm),
      formatNum(row.median_api_ms_probe),
      formatNum(row.median_cached_tokens),
      row.verdict,
    ].join(' | '));
  }
  lines.push('invalidation cell | bucket | ratio | cached | expected');
  for (const row of summary.invalidation_map) {
    lines.push([
      row.cell_id,
      row.bucket,
      formatNum(row.ratio),
      formatNum(row.cached_tokens),
      formatNum(row.expected_prefix_tokens),
    ].join(' | '));
  }
  lines.push('partial cell | shared_chars | divergence_at | expected_tokens | step_canon_tokens | cached | bucket');
  for (const row of summary.partial) {
    lines.push([
      row.cell_id,
      row.shared_chars ?? 'n/a',
      row.divergence_at ?? 'n/a',
      formatNum(row.expected_prefix_tokens),
      formatNum(row.step_canon_tokens),
      formatNum(row.cached_tokens),
      row.bucket,
    ].join(' | '));
  }
  for (const row of summary.segment) {
    lines.push(`segment ${row.carrier} any_hit_ratio ${formatNum(row.any_hit_ratio)} full_hit_ratio ${formatNum(row.full_hit_ratio)} partial_ratios [${row.partial_ratios.map(formatNum)}] full ${row.full_hits}/${SEGMENT_PROBES} ${row.verdict}`);
  }
  lines.push(`keep_warm ${summary.keep_warm.verdict} ping_cached ${formatNum(summary.keep_warm.ping_cached_tokens)} control_cached ${formatNum(summary.keep_warm.control_cached_tokens)} ping_call_cached ${formatNum(summary.keep_warm.ping_call_cached_tokens)}`);
  lines.push(`stampede n ${summary.stampede.n} cached_positive ${summary.stampede.cached_positive} latency_spread_ms ${formatNum(summary.stampede.latency_ms.spread)} ${summary.stampede.verdict}`);
  lines.push(`singleflight api_calls ${summary.singleflight.api_calls ?? 'n/a'} callers ${summary.singleflight.callers} all_same_result ${summary.singleflight.all_same_result ?? 'n/a'} ${summary.singleflight.verdict}`);
  for (const gap of summary.stale_chain_gap) {
    lines.push(`stale_chain_gap ${gap.tier}/${gap.carrier} ${gap.verdict} ratio5 ${formatNum(gap.delay_5?.median_cached_ratio)} ratio30 ${formatNum(gap.delay_30?.median_cached_ratio)} cached5 ${formatNum(gap.delay_5?.median_cached_tokens)} cached30 ${formatNum(gap.delay_30?.median_cached_tokens)}`);
  }
  lines.push(`probes_outside_grace ${summary.probes_outside_grace.length}`);
  lines.push(`VERDICT ${summary.verdict}`);
  if (Array.isArray(summary.verdict_reasons) && summary.verdict_reasons.length > 0) {
    lines.push(`reasons ${summary.verdict_reasons.join('; ')}`);
  }
  lines.push(`daily_soft_stop_usd ${DAILY_SOFT_STOP_USD}`);
  for (const note of summary.notes) lines.push(`note: ${note}`);
  return lines.join('\n');
}

/**
 * @param {number|null} value
 * @returns {string}
 */
function formatNum(value) {
  return typeof value === 'number' && Number.isFinite(value) ? String(Math.round(value * 10000) / 10000) : 'n/a';
}

const renderCache = new Map();

/**
 * Renders lossless G3T pages once per unique warm prefix.
 * @param {string} text
 * @returns {Promise<{ bytes: Buffer, mime: string }[]>}
 */
async function renderPages(text) {
  const key = sha256Text(text);
  const cached = renderCache.get(key);
  if (cached) return cached;
  const geometry = await loadDenseGeometry('G3T');
  const encoded = await encodePagesParallel(DEFAULT_CODEC, rasterizeDenseText(text, geometry));
  const pages = encoded.map((page) => {
    const bytes = Buffer.from(page.bytes);
    if (bytes.toString('ascii', 12, 16) !== 'VP8L') throw new Error('G3T page is not VP8L');
    return { bytes, mime: page.mime };
  });
  if (pages.length === 0) throw new Error('renderer returned no pages');
  renderCache.set(key, pages);
  return pages;
}

/** Builds identical carrier bytes for both routes. Each independent warm generation owns a nonce. */
async function buildMessages(cell, identity) {
  const { partial } = buildPrefixes();
  let text;
  if (cell.series === 'partial') {
    const spec = partialProbeSpec(partial, cell.arm === 'tail2050' ? 'tail' : cell.arm);
    const lead = leadFor(identity);
    text = lead + spec.text.slice(lead.length);
  } else {
    const bodyKey = cell.group_id.replace(/ttl-(?:or|direct)-/u, 'ttl-').replace(/wording-.+$/u, 'wording');
    text = prefixFromCorpus(identity, partial.document, bodyKey);
  }
  const pages = cell.carrier === 'vp8l' ? await renderPages(text) : null;
  const system = systemPrompt(cell.system_order);
  return {
    prefix_sha256: sha256Text(text), image_sha256: pages ? sha256Buffers(pages.map((p) => p.bytes)) : null,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: pages ? pages.map((page) => openRouterImagePart(page, { detail: 'high' })) : text },
      { role: 'assistant', content: ACK }, { role: 'user', content: cell.question },
    ],
    ...(cell.route === 'direct-google' ? {
      systemInstruction: system,
      contents: [
        { role: 'user', parts: pages ? pages.map((p) => googleImagePart(p.bytes, p.mime, 'MEDIA_RESOLUTION_HIGH')) : [{ text }] },
        { role: 'model', parts: [{ text: ACK }] }, { role: 'user', parts: [{ text: cell.question }] },
      ],
    } : {}),
  };
}

/** Bound drift to 20% of the requested delay and at most 90 seconds. */
function windowMs(cell) {
  return cell.delay_min ? Math.min(PROBE_GRACE_S * 1000, cell.delay_min * MINUTE / 5) : PROBE_GRACE_S * 1000;
}

function successfulMeasurement(row) {
  return isAcceptedRow(row) || (row.arm === 'ping' && row.ping_truncated === true && row.http_status >= 200 && row.http_status < 300);
}

function positive(pair) {
  return pair?.usable === true && pair.cached_ratio >= 0.5;
}

function measurePair(cell, row, warm) {
  const p = row ? metersOf(row) : {};
  const w = warm ? metersOf(warm) : {};
  const elapsed = Number.isFinite(row?.dispatch_at) && Number.isFinite(warm?.response_at)
    ? row.dispatch_at - warm.response_at : null;
  const target = (cell.delay_min ?? 0) * MINUTE;
  const delta = p.prompt != null && w.prompt != null ? p.prompt - w.prompt : null;
  const sameShape = cell.series !== 'partial' && !['schema', 'tools'].includes(cell.arm);
  const reasons = [];
  if (!row || !successfulMeasurement(row)) reasons.push('probe_unavailable');
  if (!warm || !isAcceptedRow(warm)) reasons.push('warm_unavailable');
  if (!warm || !row || warm.cell_id !== row.warm_id || !row.prefix_id || row.prefix_id !== warm.prefix_id
    || [row, warm].some((r) => r.group_id !== cell.group_id || r.stage !== cell.stage || r.carrier !== cell.carrier
      || r.route !== cell.route || r.requested_tier !== cell.tier || r.model !== MODELS.hydrogen)
    || row.generation !== warm.generation || warm.phase !== 'warm' || !row.prefix_sha256
    || (cell.series !== 'partial' && row.prefix_sha256 !== warm.prefix_sha256)
    || (cell.carrier === 'vp8l' && (!row.image_sha256 || row.image_sha256 !== warm.image_sha256))) reasons.push('prefix_or_route_mismatch');
  if (w.prompt == null || w.prompt < CACHE_FLOOR) reasons.push('warm_below_floor_or_unmetered');
  if (!p.prompt || p.cached == null || p.cached > p.prompt) reasons.push('missing_or_invalid_probe_meter');
  if (delta == null || (sameShape && Math.abs(delta) > MAX_TOKEN_DELTA)) reasons.push('prompt_token_sentinel');
  if (!row?.schema_sha256 || !warm?.schema_sha256
    || (cell.arm !== 'schema' && row.schema_sha256 !== warm.schema_sha256)) reasons.push('schema_unverified');
  if (cell.arm === 'identical' && (!row?.request_sha256 || row.request_sha256 !== warm?.request_sha256)) {
    reasons.push('identical_request_mismatch');
  }
  if (elapsed == null || elapsed < target || elapsed > target + windowMs(cell)) reasons.push('outside_dispatch_window');
  if (row?.http_attempts?.slice(0, -1).some((attempt) => attempt.http_status !== 429 || attempt.reported_usage)) {
    reasons.push('prior_attempt_may_have_warmed_prefix');
  }
  return {
    cell_id: row?.cell_id ?? cell.cell_id, warm_id: row?.warm_id ?? null,
    warm_prompt_tokens: w.prompt ?? null, prompt_tokens: p.prompt ?? null, cached_tokens: p.cached ?? null,
    delta_prompt_tokens: delta, same_shape: sameShape, actual_elapsed_s: elapsed == null ? null : elapsed / 1000,
    target_s: target / 1000, latest_s: (target + windowMs(cell)) / 1000,
    cached_ratio: p.prompt && p.cached != null ? p.cached / p.prompt : null,
    usable: reasons.length === 0, reasons,
  };
}

function resultsFor(rows, stage) {
  return rows.filter((r) => r.protocol === PROTOCOL && r.wave === WAVE && r.stage === stage && r.event === 'result');
}

function measurementComplete(cell, row, warm, pair) {
  if (cell.series !== 'wording') return pair.usable;
  // * Both wordings need attributable request meters. The signed prompt delta is the observation.
  return warm?.ok === true && row.ok === true && pair.delta_prompt_tokens != null
    && Number.isFinite(warm.usage?.completion_tokens) && Number.isFinite(row.usage?.completion_tokens)
    && !pair.reasons.includes('prefix_or_route_mismatch') && !pair.reasons.includes('previous_unusable_probe');
}

/** Replay each physical prefix in journal order, keeping the latest eligible evidence per planned probe. */
function groupMeasurements(group, rows) {
  const selected = new Map();
  const generations = new Map();
  const gate = group.probes.length > 1 ? group.probes[0] : null;
  let latest = null;
  for (const row of rows) {
    if (row.group_id !== group.warm.group_id) continue;
    if (row.phase === 'warm' && row.logical_id === group.warm.cell_id) {
      latest = { warm: row, contaminated: false, control: null };
      generations.set(row.cell_id, latest);
      continue;
    }
    const cell = group.probes.find((p) => p.cell_id === row.logical_id);
    if (!cell) continue;
    const generation = generations.get(row.warm_id);
    const warm = generation?.warm;
    const pair = measurePair(cell, row, warm);
    if (generation?.contaminated) pair.reasons.push('previous_unusable_probe');
    const control = generation?.control;
    if (gate && cell !== gate) {
      if (!control || !Number.isFinite(control.row.response_at) || control.row.response_at > row.dispatch_at
        || (gate.arm === 'identical' && !positive(control.pair))) pair.reasons.push('unvalidated_control');
      pair.control_id = control?.row.cell_id ?? null;
    }
    pair.usable = pair.reasons.length === 0;
    const complete = measurementComplete(cell, row, warm, pair);
    const observation = { cell, row, warm, pair, complete, control };
    if (complete || !selected.get(cell.cell_id)?.complete) selected.set(cell.cell_id, observation);
    if (complete && cell === gate) generation.control = observation;
    if (generation && !complete && (Number.isFinite(row.dispatch_at) || row.http_attempts?.length || Number.isInteger(row.http_status))) {
      generation.contaminated = true;
    }
  }
  for (const cell of group.probes) {
    if (!selected.has(cell.cell_id)) {
      selected.set(cell.cell_id, { cell, warm: latest?.warm, pair: measurePair(cell, null, latest?.warm), complete: false });
    }
  }
  return { selected, latest };
}

function stageMeasurements(stage, rows) {
  return groupPlan(buildPlan(stage)).flatMap((group) => {
    const { selected } = groupMeasurements(group, rows);
    return group.probes.map((cell) => selected.get(cell.cell_id));
  });
}

function requestMeters(row) {
  return row ? {
    cell_id: row.cell_id, route: row.route, http_status: row.http_status, ok: row.ok,
    prompt_tokens: row.usage?.prompt_tokens ?? null, completion_tokens: row.usage?.completion_tokens ?? null,
    candidate_tokens: row.route === 'direct-google' ? row.usage?.completion_tokens ?? null
      : (Number.isFinite(row.usage?.completion_tokens) && Number.isFinite(row.usage?.reasoning_tokens)
        ? row.usage.completion_tokens - row.usage.reasoning_tokens : null),
    reasoning_tokens: row.usage?.reasoning_tokens ?? null, cached_tokens: row.usage?.cached_tokens ?? null,
    cache_write_tokens: row.usage?.cache_write_tokens ?? null, finish_reason: row.finish_reason ?? null,
    invalid_format: row.invalid_format, ping_truncated: row.ping_truncated === true,
    dispatch_at: row.dispatch_at, response_at: row.response_at,
    attempts: row.attempts, retry_history: row.retry_history,
  } : null;
}

/**
 * Direct evidence paired with one usable OpenRouter zero.
 * `invalid` is absent or not a usable pair. `positive` clears the same 0.50 bar as OpenRouter.
 * `measured` is a usable pair that does not clear that bar.
 * @param {object[]} ttl
 * @param {string} carrier
 * @returns {'invalid'|'positive'|'measured'}
 */
function directCarrierState(ttl, carrier) {
  const probe = ttl.find((row) => row.route === 'direct-google' && row.carrier === carrier);
  if (!probe || probe.usable !== true) return 'invalid';
  return positive(probe) ? 'positive' : 'measured';
}

/** Recompute the gate from persisted measurements; a verdict alone cannot authorize stage two. */
function pilotOutcome(records) {
  const rows = resultsFor(records, 'pilot');
  const probes = stageMeasurements('pilot', rows);
  const ttl = probes.filter(({ cell }) => cell.series === 'ttl').map(({ cell, row, pair }) => ({
    carrier: cell.carrier,
    route: cell.route,
    ...pair,
    conditional: cell.conditional === true,
    measured: row != null,
    transport_error: row?.transport_error === true,
  }));
  const or = ttl.filter((p) => p.route === 'openrouter');
  const zeros = or.filter((p) => p.usable && p.cached_tokens === 0).map((p) => p.carrier);
  const routeLimitations = zeros.filter((carrier) => directCarrierState(ttl, carrier) === 'positive');
  const control = probes.find(({ cell }) => cell.series === 'invalidation').pair;
  const pingProbe = probes.find(({ cell }) => cell.series === 'keep-warm');
  const ping = { ...pingProbe.pair, request: requestMeters(pingProbe.row) };
  const wording = probes.filter(({ cell }) => cell.series === 'wording').map(({ cell, row, warm, pair, complete }) => {
    const neutral = requestMeters(warm);
    const legacy = requestMeters(row);
    const delta = (key) => Number.isFinite(neutral?.[key]) && Number.isFinite(legacy?.[key]) ? legacy[key] - neutral[key] : null;
    return { route: cell.route, neutral, legacy, pair, complete,
      delta_completion_tokens: delta('completion_tokens'), delta_candidate_tokens: delta('candidate_tokens'),
      delta_cached_tokens: delta('cached_tokens'), attribution: 'unestablished' };
  });
  // * PASS needs both comparable OpenRouter timed arms, a positive identical control, a cached ping, and both wording rows.
  const wordingPresent = wording.length > 0 && wording.every((w) => w.complete);
  const pingKept = ping.usable === true && ping.cached_tokens > 0;
  let verdict = 'INCONCLUSIVE';
  if (or.length === 2 && or.every(positive) && positive(control) && pingKept && wordingPresent) verdict = 'PASS';
  else if (zeros.length > 0) {
    const states = zeros.map((carrier) => directCarrierState(ttl, carrier));
    // * A usable OpenRouter zero is NO_GO only after every required Direct pair is usable and none is positive.
    if (states.every((state) => state !== 'invalid')) {
      if (states.some((state) => state === 'positive')) verdict = 'OPENROUTER_LIMITATION';
      else if (or.every((p) => p.usable)) verdict = 'NO_GO';
    }
  }
  return { verdict, ttl, direct_required: zeros, route_limitations: routeLimitations,
    identical: { ...control, positive: positive(control) }, ping, wording };
}

/** All attempts contribute spend. Only measured, comparable pairs contribute to the scientific result. */
function summarizeV2(records) {
  const rows = resultsFor(records, 'stage-2');
  const probes = stageMeasurements('stage-2', rows);
  const keepProbe = probes.find(({ cell }) => cell.group_id === 'keep-a' && cell.arm === 'probe');
  const pairs = probes.map((observation) => {
    // * The keep verdict uses the ping that preceded the selected nine-minute probe.
    const { cell, row, pair } = observation.cell.arm === 'ping' && keepProbe.complete ? keepProbe.control : observation;
    return { ...pair, logical_id: cell.cell_id, series: cell.series, arm: cell.arm, tier: cell.tier, carrier: cell.carrier,
      delay_min: cell.delay_min ?? null, request: requestMeters(row),
      expected_prefix_tokens: row?.expected_prefix_tokens ?? null, shared_chars: row?.shared_chars ?? null,
      divergence_at: row?.divergence_at ?? null, step_canon_tokens: row?.step_canon_tokens ?? null,
      prefix_cached_ratio: pair.usable ? classifyCache(pair.cached_tokens, row?.expected_prefix_tokens).ratio : null,
      bucket: pair.usable ? classifyCache(pair.cached_tokens, row?.expected_prefix_tokens).bucket : 'unknown',
      measured: row != null,
      transport_error: row?.transport_error === true };
  });
  const ttl = [];
  for (const tier of ['flex', 'default']) {
    for (const carrier of CARRIERS) {
      for (const delay of tier === 'flex' ? TTL_DELAYS_MIN : TTL_DEFAULT_DELAYS_MIN) {
        const arm = pairs.filter((p) => p.series === 'ttl' && p.tier === tier && p.carrier === carrier && p.delay_min === delay);
        const valid = arm.filter((p) => p.usable);
        ttl.push({ tier, carrier, delay_min: delay, planned: arm.length, meters: valid.length,
          median_cached_ratio: median(valid.map((p) => p.cached_ratio)), median_cached_tokens: median(valid.map((p) => p.cached_tokens)) });
      }
    }
  }
  const all = [...resultsFor(records, 'pilot'), ...rows];
  const keep = pairs.filter((p) => p.series === 'keep-warm');
  const [ping, left, right] = keep;
  const missing = pairs.filter((p) => !p.usable);
  const stageStatus = missing.length ? 'INCOMPLETE' : 'COMPLETE';
  let keepVerdict = 'INCONCLUSIVE';
  if (keep.every((p) => p.usable)) {
    if (left.bucket === 'full' && right.bucket === 'miss' && ping.cached_tokens > 0) keepVerdict = 'PING_PRESERVED';
    else if (left.bucket === 'full' && right.bucket === 'full') keepVerdict = 'BOTH_ALIVE';
    else if (left.bucket === 'miss' && right.bucket === 'miss') keepVerdict = 'BOTH_MISSED';
    else keepVerdict = 'MIXED';
  }
  return {
    protocol: PROTOCOL, stage_2_status: stageStatus, missing_probes: missing.map((p) => p.logical_id),
    records: all.length, itt_usd: all.reduce((s, r) => s + (r.observed_usd ?? r.estimated_usd ?? r.held_usd ?? 0), 0),
    held_usd: all.reduce((s, r) => s + (r.held_usd ?? 0), 0),
    unpriced_rows: all.filter((r) => r.observed_usd == null && r.estimated_usd == null).length,
    pilot: pilotOutcome(records), ttl, stale_chain_gap: CARRIERS.map((carrier) => staleGap(ttl, 'flex', carrier)),
    invalidation_map: pairs.filter((p) => p.series === 'invalidation'), partial: pairs.filter((p) => p.series === 'partial'),
    keep_warm: { measurements: keep, verdict: keepVerdict },
    unusable_ttl: pairs.filter((p) => p.series === 'ttl' && p.request && !p.usable),
    missed_windows: records.filter((r) => r.protocol === PROTOCOL && r.event === 'window_missed')
      .map(({ logical_id, warm_id, at, deadline }) => ({ logical_id, warm_id, at, deadline })),
  };
}

function summarize(records) {
  return !records.length || records.some((r) => r?.protocol === PROTOCOL) ? summarizeV2(records) : summarizeLegacy(records);
}

function wirePayload(text) {
  try { return JSON.parse(text); } catch { return null; }
}

/**
 * A 429 reports usage when the parsed envelope carries OpenRouter `usage` or Google `usageMetadata`.
 * An error object beside that meter does not erase it.
 * @param {unknown} envelope
 * @returns {boolean}
 */
function envelopeReportedUsage(envelope) {
  if (!envelope || typeof envelope !== 'object') return false;
  const body = /** @type {{ usage?: unknown, usageMetadata?: unknown }} */ (envelope);
  return body.usage != null || body.usageMetadata != null;
}

/**
 * Archives one provider body. A top-level `user_id` is redacted here only.
 * Long string ids use `extraSecrets`; other stable ids are replaced on the parsed object.
 * Usage, error code, message, metadata, and other fields stay in the archive.
 * @param {string} responseText
 * @param {unknown} envelope
 * @param {string[]} secrets
 * @returns {string|null}
 */
function archiveProviderBody(responseText, envelope, secrets) {
  const list = Array.isArray(secrets) ? secrets : [];
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope) || !Object.hasOwn(envelope, 'user_id')) {
    return redactSecrets(responseText, list);
  }
  const userId = /** @type {{ user_id?: unknown }} */ (envelope).user_id;
  if (typeof userId === 'string' && userId.length >= 6) return redactSecrets(responseText, [...list, userId]);
  if (userId == null || userId === '') return redactSecrets(responseText, list);
  const archived = { .../** @type {object} */ (envelope), user_id: '[REDACTED_SECRET]' };
  return redactSecrets(JSON.stringify(archived), list);
}

/** Capture only synthetic POST responses. GET cost lookups never move the winning POST timestamps. */
async function dispatchCell(cell, identity, warm, generation, { fetchImpl, envPath, secrets }) {
  const preparing = Date.now();
  const built = await buildMessages(cell, identity);
  const preparationMs = Date.now() - preparing;
  const attempts = [];
  async function recordedFetch(url, init) {
    if (init?.method !== 'POST') return fetchImpl(url, init);
    const body = JSON.parse(init.body);
    const schema = body.response_format ?? body.generationConfig?.responseSchema;
    const requestHash = sha256Text(init.body);
    const schemaHash = schema ? sha256Text(JSON.stringify(schema)) : null;
    const attempt = { request_sha256: requestHash, schema_sha256: schemaHash,
      dispatch_at: Date.now(), response_at: null, http_status: null, response: null, error: null };
    attempts.push(attempt);
    try {
      const response = await fetchImpl(url, init);
      attempt.http_status = response.status;
      const responseText = await response.clone().text();
      attempt.response_at = Date.now();
      // * Usage is read from the provider envelope before archive redaction. The client still receives `response`.
      const envelope = wirePayload(responseText);
      if (response.status === 429) attempt.reported_usage = envelopeReportedUsage(envelope);
      attempt.response = archiveProviderBody(responseText, envelope, secrets);
      return response;
    } catch (error) {
      attempt.response_at = Date.now();
      attempt.error = redactSecrets(error.message, secrets);
      throw error;
    }
  }
  const common = { model: MODELS.hydrogen, syntheticConfirmed: true, fetchImpl: recordedFetch, envPath,
    promptCharsEstimate: cell.estimate_prompt_tokens * PACING_CHARS_PER_TOKEN };
  let dispatch;
  try {
    dispatch = cell.route === 'direct-google'
      ? await dispatchDirectGoogle({ ...common, systemInstruction: built.systemInstruction, contents: built.contents,
        responseSchema: GOOGLE_CODE_SCHEMA, thinkingLevel: 'LOW', maxOutputTokens: cell.max_tokens })
      : await dispatchOpenRouter({ ...common, effort: cell.effort, serviceTier: cell.tier, messages: built.messages,
        maxTokens: cell.max_tokens, responseFormat: codeResponseFormat(cell.schema === 'alt' ? CODE_SCHEMA_ALT_DESCRIPTION : CODE_SCHEMA),
        ...(cell.tools ? { tools: CACHE_TOOLS } : {}) });
  } catch (error) {
    const message = redactSecrets(error.message, secrets);
    dispatch = { ...common, route: cell.route, service_tier: cell.tier, effort: cell.effort, ok: false,
      parsed: parseModelJson(''), error_message: message, should_stop_batch: true,
      audit: buildSyntheticAuditRecord({ syntheticConfirmed: true, rawAnswer: null }) };
  }
  const last = attempts.at(-1);
  const payload = wirePayload(last?.response);
  const part = cell.series === 'partial' ? partialProbeSpec(buildPrefixes().partial, cell.arm === 'tail2050' ? 'tail' : cell.arm) : null;
  const estimated = estimateCellUsd(cell);
  const questionTokens = tokensFromChars(QUESTION_A.length);
  const reference = measuredExpected({ ...cell, shared_chars: part?.sharedChars, question_token_estimate: questionTokens }, warm?.prompt_tokens);
  const byteIdentical = warm && built.image_sha256 ? warm.image_sha256 === built.image_sha256 : null;
  const id = generation === 0 ? cell.cell_id : `${cell.cell_id}#${generation}`;
  const row = {
    ...makeResultRecord({ ...dispatch, wave: WAVE, cell_id: id, arm: cell.arm,
      estimatedHoldUsd: attempts.length ? estimated : 0 }),
    protocol: PROTOCOL, stage: cell.stage, series: cell.series, group_id: cell.group_id, logical_id: cell.cell_id,
    generation, phase: cell.phase, carrier: cell.carrier, requested_tier: cell.tier, delay_min: cell.delay_min ?? null,
    rep: cell.rep ?? null, prefix_id: identity, prefix_sha256: built.prefix_sha256, image_sha256: built.image_sha256,
    byte_identical: byteIdentical, image_diagnosis: byteIdentical === false ? 'vp8l_byte_mismatch' : null,
    scheduled_delay_min: cell.delay_min ?? null, diagnostic_only: cell.series === 'wording' || cell.conditional === true,
    vp8l_expected_tokens: cell.carrier === 'vp8l' ? vp8lTokensForChars(MIN_PREFIX_CHARS) : null,
    planning_token_estimate: cell.estimate_prompt_tokens, question_token_estimate: questionTokens,
    api_calls: attempts.length, callers: 1, all_same_result: null, observed_source: dispatch.observed_source ?? null,
    warm_id: warm?.cell_id ?? null, warm_prompt_tokens: warm?.prompt_tokens ?? null,
    prompt_tokens: dispatch.usage?.prompt_tokens ?? null, cached_tokens: dispatch.usage?.cached_tokens ?? null,
    cache_write_tokens: dispatch.usage?.cache_write_tokens ?? null, max_tokens: cell.max_tokens,
    schema: cell.schema, shared_chars: part?.sharedChars ?? null, divergence_at: part?.divergenceAt ?? null,
    step_canon_tokens: cell.arm === 'step' ? tokensFromChars(PARTIAL_WARM_CHARS) + CACHE_STEP_TOKENS : null,
    expected_prefix_tokens: reference, cache_reference_tokens: reference,
    cached_ratio: null, cache_bucket: 'unknown', actual_elapsed_s: null, within_grace: null,
    requested_effort: cell.effort, thinking_level: dispatch.thinking_level ?? null,
    dispatch_at: last?.dispatch_at ?? null, response_at: last?.response_at ?? null,
    preparation_ms: preparationMs,
    request_sha256: last?.request_sha256 ?? null, schema_sha256: last?.schema_sha256 ?? null,
    probe_dispatch_at: cell.phase === 'probe' ? last?.dispatch_at ?? null : null,
    finish_reason: payload?.choices?.[0]?.finish_reason ?? payload?.candidates?.[0]?.finishReason ?? null,
    ping_truncated: cell.arm === 'ping' && dispatch.outcome_code === 'truncated',
    error_diagnostics: dispatch.diagnostics ?? null, http_attempts: attempts,
  };
  if (cell.phase === 'probe') {
    const pair = measurePair(cell, row, warm);
    Object.assign(row, { pair, actual_elapsed_s: pair.actual_elapsed_s,
      within_grace: !pair.reasons.includes('outside_dispatch_window'), cached_ratio: pair.cached_ratio,
      cache_bucket: pair.usable ? classifyCache(row.cached_tokens, row.expected_prefix_tokens).bucket : 'unknown' });
  }
  return row;
}

function journalPath(directory = HERE, legacy = false) {
  return join(directory, legacy ? LEGACY_FILENAME : JOURNAL_FILENAME);
}

function groupPlan(cells) {
  const groups = new Map();
  for (const cell of cells) {
    if (cell.phase === 'warm') groups.set(cell.group_id, { warm: cell, probes: [] });
    else groups.get(cell.group_id).probes.push(cell);
  }
  return [...groups.values()];
}

/** Resume the unfinished comparison. A dependent control must belong to the same physical generation. */
function restoreGroup(group, rows, now) {
  const { selected, latest } = groupMeasurements(group, rows);
  const remaining = group.probes.filter((p) => !selected.get(p.cell_id).complete);
  if (!remaining.length) return null;
  const previous = latest?.warm;
  const gate = group.probes.length > 1 ? group.probes[0] : null;
  // * A comparable negative identical control closes the mutation series for this prefix.
  if (gate?.arm === 'identical' && latest?.control && !positive(latest.control.pair)) return null;
  let warm = previous && isAcceptedRow(previous) && !latest.contaminated ? previous : null;
  if (warm) {
    const next = gate && !latest.control ? gate : remaining[0];
    const deadline = warm.response_at + (next.delay_min ?? 0) * MINUTE + windowMs(next);
    if (!Number.isFinite(warm.response_at) || now > deadline) warm = null;
  }
  const needsGate = gate && (!warm || !latest.control) && !remaining.includes(gate);
  const probes = needsGate ? [gate, ...remaining] : remaining;
  if (previous && !warm) console.log(`rewarm ${group.warm.group_id} previous=${previous.cell_id} remaining=${probes.length}`);
  return { ...group, probes, anchor: warm, identity: warm?.prefix_id ?? randomUUID(),
    generation: warm?.generation ?? ((previous?.generation ?? -1) + 1) };
}

function nextWindow(group) {
  const cell = group.probes[0];
  const due = group.anchor.response_at + (cell.delay_min ?? 0) * MINUTE;
  return { group, cell, due, deadline: due + windowMs(cell) };
}

/** Admit a warm only if the paced serial client can still meet outstanding probe windows. */
function chooseWork(groups, now, duration, forecast = forecastPacedStarts) {
  const pending = groups.filter((g) => g.anchor).map(nextWindow).sort((a, b) => a.deadline - b.deadline);
  const ready = pending.find((p) => p.due <= now);
  if (ready) return ready;
  const planned = (cell, earliest) => ({ earliest, tokens: cell.estimate_prompt_tokens, duration: duration(cell) });
  const open = groups.filter((g) => !g.anchor);
  for (const group of open) {
    const warm = planned(group.warm, now);
    const [start] = forecast([warm], now);
    const anchor = start + warm.duration;
    const windows = pending.flatMap((p) => p.group.probes.map((cell) => {
      const due = p.group.anchor.response_at + (cell.delay_min ?? 0) * MINUTE;
      return { cell, due, deadline: due + windowMs(cell) };
    }));
    const existingCount = windows.length;
    for (const probe of group.probes) {
      const due = anchor + (probe.delay_min ?? 0) * MINUTE;
      windows.push({ cell: probe, due, deadline: due + windowMs(probe) });
    }
    // * Cap simultaneous arrivals to a two-carrier cohort while allowing distant windows to overlap.
    const first = windows[existingCount];
    if (pending.filter((p) => Math.abs(p.due - first.due) < 20_000).length >= 2) continue;
    windows.sort((a, b) => a.due - b.due || a.deadline - b.deadline);
    const starts = forecast([warm, ...windows.map((p) => planned(p.cell, p.due))], now);
    if (windows.every((p, i) => starts[i + 1] + 3000 <= p.deadline)) return { group, cell: group.warm };
  }
  // * If no existing pair can be harmed, measure the next group even under unusually slow pacing.
  if (!pending.length && open.length) return { group: open[0], cell: open[0].warm };
  return { wait: Math.max(1, Math.min(5000, ...pending.map((p) => p.due - now))) };
}

async function runLive(stage = 'pilot', { directory = HERE, envPath, fetchImpl = globalThis.fetch } = {}) {
  const plan = buildPlan(stage);
  const path = journalPath(directory);
  return withJournalLock(path, async () => {
    const journal = createJournal(path);
    const records = journal.readAll();
    if (records.some((r) => r.protocol !== PROTOCOL || r.wave !== WAVE)) throw new Error('v2 journal contains foreign rows');
    if (stage === 'stage-2' && (pilotOutcome(records).verdict !== 'PASS'
      || records.findLast((r) => r.event === 'pilot_gate')?.verdict !== 'PASS')) {
      throw new Error('stage-2 requires a persisted passing pilot in raw-w1-3-v2.jsonl; run --live --stage pilot');
    }
    const guard = new DailyBudgetGuard();
    const ledgers = readdirSync(directory).filter((name) => name.startsWith('raw-') && name.endsWith('.jsonl'));
    loadBudgetFromJournals(guard, ledgers.map((name) => join(directory, name)));
    let boundary;
    const completed = resultsFor(records, stage);
    let invalid = completed.filter((r) => r.arm !== 'ping' && r.invalid_format).length;
    let formatted = completed.filter((r) => r.arm !== 'ping' && r.http_status >= 200 && r.http_status < 300).length;
    const durations = new Map();
    const duration = (cell) => durations.get(`${cell.carrier}/${cell.phase}`) ?? (cell.carrier === 'vp8l' ? 12_000 : 8_000);
    let lastLog = 0;
    let missed = false;
    async function runGroups(cells) {
      const groups = groupPlan(cells).map((g) => restoreGroup(g, completed, Date.now())).filter(Boolean);
      while (groups.length) {
        const now = Date.now();
        const job = chooseWork(groups, now, duration);
        if (job.wait) {
          if (now - lastLog >= MINUTE) {
            const next = groups.filter((g) => g.anchor).map(nextWindow).sort((a, b) => a.due - b.due)[0];
            console.log(`${stage} waiting groups=${groups.length} next=${next.cell.cell_id} due=${new Date(next.due).toISOString()}`);
            lastLog = now;
          }
          await new Promise((resolve) => setTimeout(resolve, job.wait));
          continue;
        }
        const { group, cell } = job;
        const finish = () => groups.splice(groups.indexOf(group), 1);
        const [earliestPost] = forecastPacedStarts([{ earliest: now, tokens: cell.estimate_prompt_tokens, duration: 0 }], now);
        if (job.deadline != null && earliestPost > job.deadline) {
          journal.append({ wave: WAVE, protocol: PROTOCOL, stage, event: 'window_missed', logical_id: cell.cell_id,
            warm_id: group.anchor.cell_id, deadline: job.deadline, earliest_post: earliestPost });
          console.warn(`${stage} ${cell.cell_id} window expired before POST; resume with a fresh warm`);
          missed = true;
          finish();
          continue;
        }
        if (!boundary) {
          const env = loadResearchEnv(envPath);
          if (!env.OPENROUTER_KEY || (stage === 'pilot' && !env.GEMINI_API_KEY)) throw new Error('missing research key for the planned route');
          boundary = { envPath, fetchImpl, secrets: Object.values(env).filter(Boolean) };
        }
        assertBudget(guard, estimateCellUsd(cell));
        console.log(`${stage} dispatch ${cell.cell_id} generation=${group.generation} remaining_groups=${groups.length}`);
        const before = Date.now();
        const row = journal.append(await dispatchCell(cell, group.identity, group.anchor, group.generation, boundary));
        bookSpend(guard, row);
        records.push(row);
        completed.push(row);
        const measured = row.preparation_ms + (row.response_at ?? before) - (row.dispatch_at ?? before);
        durations.set(`${cell.carrier}/${cell.phase}`, Math.max(1000, Math.round((duration(cell) + measured) / 2)));
        console.log(`${stage} ${row.cell_id} http=${row.http_status} prompt=${row.prompt_tokens} cached=${row.cached_tokens} elapsed_s=${row.actual_elapsed_s ?? '-'} attempts=${row.attempts} reasons=${row.pair?.reasons.join(',') || '-'} day_usd=${guard.summary().total_spent_usd}`);
        if (cell.arm !== 'ping' && row.http_status >= 200 && row.http_status < 300) {
          formatted += 1;
          if (row.invalid_format) invalid += 1;
        }
        const wordingRejection = cell.series === 'wording' && [400, 403].includes(row.http_status);
        if (row.should_stop_batch && !wordingRejection) throw new Error(`provider stop ${row.cell_id} http=${row.http_status}`);
        if (formatted >= 20 && invalid / formatted > 0.05) throw new Error(`format stop ${invalid}/${formatted}`);
        if (!successfulMeasurement(row)) {
          finish();
        } else if (cell.phase === 'warm') {
          group.anchor = row;
        } else if (!measurementComplete(cell, row, group.anchor, row.pair)) {
          console.warn(`${stage} ${row.cell_id} incomparable; resume this group with a fresh warm`);
          finish();
        } else {
          group.probes.shift();
          if (group.probes.length && cell.arm === 'identical' && !positive(row.pair)) {
            console.warn(`${stage} skipped ${group.probes.length} mutations: ${row.cell_id} is not a validated positive control`);
            finish();
          } else if (!group.probes.length) finish();
        }
      }
    }
    await runGroups(plan.filter((c) => !c.conditional));
    if (stage === 'pilot') {
      const required = pilotOutcome(records).direct_required;
      await runGroups(plan.filter((c) => c.conditional && required.includes(c.carrier)));
      const pilot = pilotOutcome(records);
      if (records.findLast((r) => r.event === 'pilot_gate')?.verdict !== pilot.verdict) {
        journal.append({ protocol: PROTOCOL, wave: WAVE, stage, event: 'pilot_gate', verdict: pilot.verdict });
      }
      console.log(JSON.stringify(pilot));
      return pilot;
    }
    const report = summarizeV2(records);
    console.log(`${stage} status=${report.stage_2_status} missing=${report.missing_probes.join(',') || '-'} rows=${report.records} itt_usd=${report.itt_usd} keep=${report.keep_warm.verdict}`);
    if (missed) throw new Error('missed unsent windows; repeat the same stage to resume unfinished pairs');
    return report;
  });
}

/**
 * @param {object} guard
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

/** Dry-run uses the live admission rule and a private pacing timeline. No files, credentials or timers. */
async function formatDryRun(stage) {
  const cells = buildPlan(stage);
  const required = cells.filter((c) => !c.conditional);
  const sample = cells.find((c) => c.carrier === 'text' && c.phase === 'warm');
  const wire = await buildMessages(sample, 'offline-sample');
  const directCell = cells.find((c) => c.route === 'direct-google' && c.carrier === 'text');
  const direct = directCell && await buildMessages(directCell, 'offline-sample');
  const counts = {};
  for (const cell of required) counts[cell.series] = (counts[cell.series] ?? 0) + 1;
  const groups = groupPlan(required).map((g) => ({ ...g, anchor: null }));
  const history = [];
  const origin = MINUTE;
  let now = origin;
  const forecast = (requests, at) => forecastPacedStarts(requests, at, history, history.at(-1)?.at ?? 0);
  const duration = (cell) => cell.carrier === 'vp8l' ? 12_000 : 8000;
  const trace = [];
  let late = 0;
  while (groups.length) {
    const job = chooseWork(groups, now, duration, forecast);
    if (job.wait) { now += job.wait; continue; }
    const { group, cell } = job;
    const tokens = cell.estimate_prompt_tokens;
    const [start] = forecast([{ earliest: now, tokens, duration: duration(cell) }], now);
    history.push({ at: start, tokens });
    now = start + duration(cell);
    if (job.deadline != null && start > job.deadline) late += 1;
    trace.push(`+${((start - origin) / 1000).toFixed(0)}s ${cell.cell_id} ${cell.route}/${cell.tier} ${cell.carrier} max_tokens=${cell.max_tokens} window_s=${job.deadline == null ? '-' : `${(job.due - origin) / 1000}..${(job.deadline - origin) / 1000}`}`);
    if (cell.phase === 'warm') group.anchor = { response_at: now };
    else {
      group.probes.shift();
      if (!group.probes.length) groups.splice(groups.indexOf(group), 1);
    }
  }
  const commands = cells.filter((c) => c.conditional).map((c) => `conditional ${c.cell_id} on metered OR zero for ${c.carrier}`);
  return [
    `${PROTOCOL} stage=${stage} journal=${JOURNAL_FILENAME} no_network=true no_writes=true`,
    `calls=${required.length} conditional=${cells.length - required.length} counts=${JSON.stringify(counts)}`,
    `estimated_minutes=${((now - origin) / MINUTE).toFixed(1)} predicted_late=${late} assumed_post_ms=text:8000,vp8l:12000 no_retries`,
    `daily_soft_stop_usd=${DAILY_SOFT_STOP_USD} normal_max_tokens=${DEFAULT_MAX_TOKENS} ping_max_tokens=1`,
    `text_roles=${wire.messages.map((m) => m.role).join(',')} prefix_chars=${wire.messages[1].content.length} ack=${wire.messages[2].content}`,
    ...(direct ? [`direct_system_instruction=true direct_contents=${direct.contents.map((turn) => turn.role).join(',')}`] : []),
    ...trace, ...commands,
  ].join('\n');
}

function printHelp() {
  console.log([
    'node eval/cyrillic-gemini4/v5/w1-cache.mjs --dry-run [--stage pilot|stage-2]',
    'node eval/cyrillic-gemini4/v5/w1-cache.mjs --live --stage pilot',
    'node eval/cyrillic-gemini4/v5/w1-cache.mjs --live --stage stage-2',
    'node eval/cyrillic-gemini4/v5/w1-cache.mjs --report [--legacy]',
    'Bare --live runs only the pilot. Stage 2 requires measured PASS and the pilot decision in the v2 journal.',
    'A valid OpenRouter zero triggers a same-carrier Direct TTL control. Wording differences alone do not establish causation.',
  ].join('\n'));
}

async function main(argv = process.argv.slice(2)) {
  if (!argv.length || (argv.length === 1 && argv[0] === '--help')) return printHelp();
  const args = [...argv];
  const pos = args.indexOf('--stage');
  let stage;
  if (pos >= 0) {
    [, stage] = args.splice(pos, 2);
    if (!['pilot', 'stage-2'].includes(stage)) throw new Error('--stage needs pilot or stage-2');
  }
  const legacy = args.includes('--legacy');
  if (legacy) args.splice(args.indexOf('--legacy'), 1);
  const [mode] = args;
  if (args.length !== 1 || !['--dry-run', '--live', '--report'].includes(mode)
    || (legacy && mode !== '--report') || (stage && mode === '--report')) throw new Error('invalid arguments; see --help');
  if (mode === '--dry-run') {
    for (const s of stage ? [stage] : ['pilot', 'stage-2']) console.log(await formatDryRun(s));
  } else if (mode === '--report') {
    const rows = createJournal(journalPath(HERE, legacy)).readAll();
    console.log(legacy ? formatReport(summarizeLegacy(rows)) : JSON.stringify(summarizeV2(rows), null, 2));
  } else {
    const result = await runLive(stage);
    if ((stage ?? 'pilot') === 'pilot' && result.verdict !== 'PASS') process.exitCode = 2;
    if (stage === 'stage-2' && result.stage_2_status !== 'COMPLETE') process.exitCode = 2;
  }
}

export { buildMessages, pilotOutcome, runLive, summarize, summarizeV2 };

/**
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
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
