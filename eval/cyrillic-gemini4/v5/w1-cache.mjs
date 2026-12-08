/**
 * @fileoverview V5-W1.3 implicit-cache physics on synthetic Russian text.
 * One diagnostic `register(seed)` call is isolated from the corpus.
 * Live calls are dry-run unless `--live` is passed. The journal is `raw-w1-3.jsonl`.
 */

import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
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
  buildJsonSchemaResponseFormat,
  dispatchOpenRouter,
  estimateOpenRouterCostUsd,
  loadResearchEnv,
  openRouterImagePart,
} from './client-v5.mjs';
import {
  buildSyntheticAuditRecord,
  extractErrorDiagnostics,
  redactSecrets,
} from './diagnostics.mjs';
import { assertBudget, createJournal, loadBudgetFromJournals, makeResultRecord } from './journal-v5.mjs';
import { parseModelJson } from './json-parse.mjs';
import { memoryFixtures } from '../v4/w1-memory-fixtures.mjs';
import { encodePagesParallel, loadDenseGeometry, rasterizeDenseText } from '../v2/dense-renderer.mjs';

/** @type {'V5-W1.3'} */
export const WAVE = 'V5-W1.3';

/** @type {string} */
export const JOURNAL_FILENAME = 'raw-w1-3.jsonl';

/** @type {number} Planned OpenRouter calls, including the 12 stampede posts. */
export const PLAN_CALL_LIMIT = 190;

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
export const TTL_DELAYS_MIN = Object.freeze([1, 3, 5, 10, 20, 30]);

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

/** @type {number} Scheduler poll. Probes that are already due run before this wait. */
export const SCHEDULER_TICK_MS = 5_000;

/** @type {number} A probe is inside the grace when it is sent by scheduled delay plus this many seconds. */
export const PROBE_GRACE_S = 90;

/** @type {number} Other work starts only when the next due probe is farther away than this. */
export const SHORT_CLEARANCE_MS = 90_000;

/** @type {number} OpenRouter chat timeout shared with the v5 client. */
const RESEARCH_TIMEOUT_MS = 180_000;

/**
 * Wire seed sent by `OpenRouterClientV3` when the caller omits `seed`.
 * Raw stampede and tools bodies use the same value so they match `dispatchOpenRouter`.
 * @type {number}
 */
const DISPATCH_SEED = 20_261_204;

/** @type {string} */
const CHAT_COMPLETIONS_URL = 'https://openrouter.ai/api/v1/chat/completions';

/** @type {string} */
const DIAGNOSTIC_CELL = 'diagnostic-register';

/** @type {string} */
const DIAGNOSTIC_SEED = 'V5-W1.3-diagnostic';

/** @type {readonly string[]} Marker alphabet from the historical v4 register. */
const REGISTER_MARKS = Object.freeze(['Ж', 'Ф', 'Ц', 'Щ', 'Ш', 'Ю', 'Я', 'Ъ']);

const QUESTION_A = 'Какая метка стоит в начале этого архива? Верни ее в поле code.';
const QUESTION_B = 'Повтори метку из начала архива. Поле code, без пояснений.';
const ACK = 'Принято.';

const SEGMENT_TAILS = Object.freeze([
  'Назови метку архива в поле code.',
  'Какой код указан в первой строке? Поле code.',
  'Верни метку, не пересказывая архив. Поле code.',
  'Нужна только метка из начала. Поле code.',
  'Поле code: метка этого архива.',
  'Сообщи метку архива коротко в code.',
]);

const C2_VARIANTS = Object.freeze(['identical', 'png', 'plus1', 'low-detail']);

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

/** @type {{ diagnosticText: string, byId: Record<string, string>, partial: object }|null} */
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
 * Historical v4 `register(seed, 1920)`, rebuilt here so v5 does not import `w3-cache.mjs`.
 * SHA-256 hex is mapped with `a-f` to digits `0-5`, then each digit becomes one marker from
 * `ЖФЦЩШЮЯЪ` plus that digit. The result is diagnostic noise, not a cache prefix.
 * @param {string} seed
 * @param {number} [pairs]
 * @returns {string}
 */
export function reconstructRegister(seed, pairs = 1920) {
  if (typeof seed !== 'string' || seed.length === 0) throw new TypeError('register seed must be a non-empty string');
  if (!Number.isSafeInteger(pairs) || pairs < 1) throw new TypeError('register pairs must be a positive integer');
  const blocks = [];
  for (let index = 0; blocks.length * 64 < pairs; index += 1) {
    const hex = sha256Text(`${seed}/${index}`);
    blocks.push(hex.replace(/[a-f]/gu, (symbol) => String(symbol.charCodeAt(0) - 97)));
  }
  const numbers = blocks.join('').slice(0, pairs);
  return numbers.replace(/\d/gu, (digit, offset) => REGISTER_MARKS[(offset + Number(digit)) % REGISTER_MARKS.length] + digit);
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
 * @returns {string}
 */
function prefixFromCorpus(id, corpus) {
  const lead = leadFor(id);
  let offset = 0;
  for (let index = 0; index < id.length; index += 1) {
    offset = (offset + (id.charCodeAt(index) * (index + 1))) % corpus.length;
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
 * Distinct Russian prefixes plus the 198_000-character partial document.
 * Fixture sources are concatenated with seeded Russian bridges. No register noise is inserted.
 * @returns {{ diagnosticText: string, byId: Record<string, string>, partial: { document: string, warmText: string, tailText: string, diverge: Record<string, string>, stepText: string, stepDivergenceAt: number } }}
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

  /** @type {Record<string, string>} */
  const byId = {};
  const ids = [];
  for (const delay of TTL_DELAYS_MIN) {
    for (const tier of ['flex', 'default']) {
      if (tier === 'default' && !TTL_DEFAULT_DELAYS_MIN.includes(delay)) continue;
      for (const carrier of CARRIERS) {
        for (let rep = 0; rep < TTL_REPS; rep += 1) ids.push(ttlPrefixId(tier, carrier, delay, rep));
      }
    }
  }
  ids.push('segment-text', 'segment-vp8l', 'inv-text', 'c2-r0', 'c2-r1', 'c2-r2', 'keep-a', 'keep-b', 'stampede', 'singleflight');
  for (const id of ids) byId[id] = prefixFromCorpus(id, document);

  const diagnosticText = reconstructRegister(DIAGNOSTIC_SEED, 1920);
  if (diagnosticText.length !== 3840 || !/^(?:[ЖФЦЩШЮЯЪ]\d){1920}$/u.test(diagnosticText)) {
    throw new Error('reconstructed register is not 1920 marker-digit pairs');
  }
  const marker = diagnosticText.slice(0, 32);
  for (const text of Object.values(byId)) {
    if (text.includes(marker)) throw new Error('register noise leaked into a cache prefix');
  }
  if (document.includes(marker)) throw new Error('register noise leaked into the partial document');
  const leads = new Set();
  for (const text of Object.values(byId)) {
    if (text.length !== MIN_PREFIX_CHARS) throw new Error('prefix is below the cache length');
    const lead = text.slice(0, 48);
    if (leads.has(lead)) throw new Error('two prefixes share a 48-character lead');
    leads.add(lead);
  }

  prefixCache = {
    diagnosticText,
    byId,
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

/**
 * @param {object[]} cells
 * @param {object} spec
 * @returns {object}
 */
function addCell(cells, spec) {
  const cell = {
    wave: WAVE,
    tier: DEFAULT_SERVICE_TIER,
    effort: 'low',
    max_tokens: DEFAULT_MAX_TOKENS,
    carrier: 'text',
    due_offset_ms: null,
    delay_min: null,
    depends_on: null,
    rep: null,
    long: false,
    heavy: false,
    after_timed: false,
    vp8l_expected_tokens: null,
    prelude: false,
    diagnostic_only: false,
    warm_sweep: false,
    transport: 'dispatch',
    tools: false,
    schema: 'canon',
    system_order: 'canon',
    question: 'A',
    codec: null,
    detail: null,
    tweak: false,
    byte_identical_to: null,
    shared_chars: null,
    divergence_at: null,
    expected_prefix_tokens: null,
    question_token_estimate: 0,
    generation: 0,
    ablation: false,
    step_canon_tokens: null,
    estimate_prompt_tokens: 8_000,
    tail_chars: 0,
    ...spec,
  };
  if (cell.max_tokens !== 1 && cell.max_tokens !== DEFAULT_MAX_TOKENS) {
    throw new Error(`max_tokens must be 1 or ${DEFAULT_MAX_TOKENS}`);
  }
  cells.push(cell);
  return cell;
}

/**
 * @param {object} cell
 * @param {number} chars
 * @param {number} questionChars
 * @returns {void}
 */
function estimateText(cell, chars, questionChars) {
  const systemChars = systemPrompt(cell.system_order).length;
  cell.estimate_prompt_tokens = Math.ceil(tokensFromChars(systemChars + chars + questionChars));
}

/**
 * @param {object} cell
 * @param {number} chars
 * @param {number} questionChars
 * @returns {void}
 */
function estimateImage(cell, chars, questionChars) {
  const pages = Math.max(1, Math.ceil(chars / 8_000));
  const systemChars = systemPrompt('canon').length;
  cell.estimate_prompt_tokens = (pages * 1_120) + Math.ceil(tokensFromChars(systemChars + questionChars));
}

/**
 * Cells for the diagnostic call and the six main series.
 * Timed probes carry `due_offset_ms` from their warm. They are not complete until that call returns.
 * @returns {object[]}
 */
export function buildPlan() {
  const prefixes = buildPrefixes();
  /** @type {object[]} */
  const cells = [];
  const responseName = codeResponseFormat();

  addCell(cells, {
    cell_id: DIAGNOSTIC_CELL,
    series: 'diagnostic',
    phase: 'other',
    arm: 'register',
    tier: 'default',
    prelude: true,
    diagnostic_only: true,
    prefix_id: null,
    question: 'diagnostic',
    transport: 'dispatch',
    estimate_prompt_tokens: Math.ceil(tokensFromChars(prefixes.diagnosticText.length)) + 200,
  });

  /**
   * @param {string} prefixId
   * @param {string} warmId
   * @param {object} extra
   * @returns {void}
   */
  function addWarm(prefixId, warmId, extra) {
    const warm = addCell(cells, {
      cell_id: warmId,
      phase: 'warm',
      arm: 'warm',
      prefix_id: prefixId,
      prefix_sha256: sha256Text(prefixes.byId[prefixId]),
      question: 'A',
      warm_sweep: true,
      ...extra,
    });
    // * chars/2.86 sizes the budget estimate only. Classification waits for the measured warm prompt.
    warm.expected_prefix_tokens = null;
    warm.question_token_estimate = tokensFromChars(QUESTION_A.length);
    if (warm.carrier === 'vp8l') {
      estimateImage(warm, prefixes.byId[prefixId].length, QUESTION_A.length);
      warm.vp8l_expected_tokens = vp8lTokensForChars(prefixes.byId[prefixId].length);
    } else {
      estimateText(warm, prefixes.byId[prefixId].length, QUESTION_A.length);
    }
  }

  addWarm('keep-a', 'keep-a-warm', { series: 'keep-warm', carrier: 'text' });
  addWarm('keep-b', 'keep-b-warm', { series: 'keep-warm', carrier: 'text' });
  addCell(cells, {
    cell_id: 'keep-a-ping',
    series: 'keep-warm',
    phase: 'other',
    arm: 'ping',
    prefix_id: 'keep-a',
    prefix_sha256: sha256Text(prefixes.byId['keep-a']),
    depends_on: 'keep-a-warm',
    delay_min: 4,
    due_offset_ms: 4 * 60 * 1000,
    max_tokens: 1,
    question: 'A',
    ablation: true,
    estimate_prompt_tokens: Math.ceil(tokensFromChars(MIN_PREFIX_CHARS)),
    expected_prefix_tokens: null,
    question_token_estimate: tokensFromChars(QUESTION_A.length),
  });
  for (const prefixId of ['keep-a', 'keep-b']) {
    addCell(cells, {
      cell_id: `${prefixId}-probe`,
      series: 'keep-warm',
      phase: 'probe',
      arm: 'probe',
      prefix_id: prefixId,
      prefix_sha256: sha256Text(prefixes.byId[prefixId]),
      depends_on: `${prefixId}-warm`,
      delay_min: 9,
      due_offset_ms: 9 * 60 * 1000,
      question: 'B',
      estimate_prompt_tokens: Math.ceil(tokensFromChars(MIN_PREFIX_CHARS)),
      expected_prefix_tokens: null,
      question_token_estimate: tokensFromChars(QUESTION_A.length),
    });
  }

  const delayDesc = [...TTL_DELAYS_MIN].sort((left, right) => right - left);
  for (const delay of delayDesc) {
    for (const tier of ['flex', 'default']) {
      if (tier === 'default' && !TTL_DEFAULT_DELAYS_MIN.includes(delay)) continue;
      for (const carrier of CARRIERS) {
        for (let rep = 0; rep < TTL_REPS; rep += 1) {
          const prefixId = ttlPrefixId(tier, carrier, delay, rep);
          const warmId = `${prefixId}-warm`;
          addWarm(prefixId, warmId, {
            series: 'ttl',
            tier,
            carrier,
            delay_min: delay,
            rep,
            detail: carrier === 'vp8l' ? 'high' : null,
            codec: carrier === 'vp8l' ? DEFAULT_CODEC : null,
          });
          const probe = addCell(cells, {
            cell_id: `${prefixId}-probe`,
            series: 'ttl',
            phase: 'probe',
            arm: 'probe',
            tier,
            carrier,
            prefix_id: prefixId,
            prefix_sha256: sha256Text(prefixes.byId[prefixId]),
            depends_on: warmId,
            delay_min: delay,
            due_offset_ms: delay * 60 * 1000,
            rep,
            question: 'B',
            detail: carrier === 'vp8l' ? 'high' : null,
            codec: carrier === 'vp8l' ? DEFAULT_CODEC : null,
            byte_identical_to: carrier === 'vp8l' ? warmId : null,
            expected_prefix_tokens: null,
            question_token_estimate: tokensFromChars(QUESTION_A.length),
            vp8l_expected_tokens: carrier === 'vp8l' ? vp8lTokensForChars(MIN_PREFIX_CHARS) : null,
          });
          if (carrier === 'vp8l') estimateImage(probe, MIN_PREFIX_CHARS, QUESTION_B.length);
          else estimateText(probe, MIN_PREFIX_CHARS, QUESTION_B.length);
        }
      }
    }
  }

  for (const carrier of CARRIERS) {
    const prefixId = `segment-${carrier}`;
    const warmId = `${prefixId}-warm`;
    const warm = addCell(cells, {
      cell_id: warmId,
      series: 'segment',
      phase: 'warm',
      arm: 'warm',
      carrier,
      prefix_id: prefixId,
      prefix_sha256: sha256Text(prefixes.byId[prefixId]),
      question: 'tail-0',
      detail: carrier === 'vp8l' ? 'high' : null,
      codec: carrier === 'vp8l' ? DEFAULT_CODEC : null,
      expected_prefix_tokens: null,
      question_token_estimate: tokensFromChars(SEGMENT_TAILS[0].length),
      vp8l_expected_tokens: carrier === 'vp8l' ? vp8lTokensForChars(MIN_PREFIX_CHARS) : null,
      tail_chars: SEGMENT_TAILS[0].length,
    });
    if (carrier === 'vp8l') estimateImage(warm, MIN_PREFIX_CHARS, SEGMENT_TAILS[0].length);
    else estimateText(warm, MIN_PREFIX_CHARS, SEGMENT_TAILS[0].length);
    for (let index = 1; index <= SEGMENT_PROBES; index += 1) {
      const probe = addCell(cells, {
        cell_id: `${prefixId}-probe-${index}`,
        series: 'segment',
        phase: 'probe',
        arm: `probe-${index}`,
        carrier,
        prefix_id: prefixId,
        prefix_sha256: sha256Text(prefixes.byId[prefixId]),
        depends_on: warmId,
        question: `tail-${index}`,
        detail: carrier === 'vp8l' ? 'high' : null,
        codec: carrier === 'vp8l' ? DEFAULT_CODEC : null,
        byte_identical_to: carrier === 'vp8l' ? warmId : null,
        expected_prefix_tokens: null,
        question_token_estimate: warm.question_token_estimate,
        vp8l_expected_tokens: warm.vp8l_expected_tokens,
        tail_chars: SEGMENT_TAILS[index].length,
      });
      if (carrier === 'vp8l') estimateImage(probe, MIN_PREFIX_CHARS, SEGMENT_TAILS[index].length);
      else estimateText(probe, MIN_PREFIX_CHARS, SEGMENT_TAILS[index].length);
    }
  }

  const invWarm = addCell(cells, {
    cell_id: 'inv-text-warm',
    series: 'invalidation',
    phase: 'warm',
    arm: 'warm',
    prefix_id: 'inv-text',
    prefix_sha256: sha256Text(prefixes.byId['inv-text']),
    question: 'A',
    expected_prefix_tokens: null,
    question_token_estimate: tokensFromChars(QUESTION_A.length),
  });
  estimateText(invWarm, MIN_PREFIX_CHARS, QUESTION_A.length);
  const invProbes = [
    ['inv-text-effort', 'effort-medium', { effort: 'medium' }],
    ['inv-text-schema', 'schema-description', { schema: 'alt' }],
    ['inv-text-key-order', 'key-order', { system_order: 'alt' }],
  ];
  for (const [cellId, arm, extra] of invProbes) {
    const probe = addCell(cells, {
      cell_id: cellId,
      series: 'invalidation',
      phase: 'probe',
      arm,
      prefix_id: 'inv-text',
      prefix_sha256: sha256Text(prefixes.byId['inv-text']),
      depends_on: 'inv-text-warm',
      question: 'A',
      expected_prefix_tokens: null,
      question_token_estimate: tokensFromChars(QUESTION_A.length),
      ...extra,
    });
    estimateText(probe, MIN_PREFIX_CHARS, QUESTION_A.length);
  }

  for (let run = 0; run < 3; run += 1) {
    const prefixId = `c2-r${run}`;
    const coldId = `c2-r${run}-cold`;
    /** @type {string[]} */
    const order = [...C2_VARIANTS.slice(run), ...C2_VARIANTS.slice(0, run)];
    /** @type {string[]} */
    const arms = ['cold', 'hot', ...order];
    let previous = null;
    for (const arm of arms) {
      const variant = arm === 'cold' || arm === 'hot' ? 'identical' : arm;
      const cellId = `c2-r${run}-${arm}`;
      const cell = addCell(cells, {
        cell_id: cellId,
        series: 'c2',
        phase: arm === 'cold' ? 'warm' : 'probe',
        arm,
        carrier: variant === 'png' ? 'png' : 'vp8l',
        prefix_id: prefixId,
        prefix_sha256: sha256Text(prefixes.byId[prefixId]),
        depends_on: previous,
        question: 'A',
        codec: variant === 'png' ? 'png' : DEFAULT_CODEC,
        detail: variant === 'low-detail' ? 'low' : 'high',
        tweak: variant === 'plus1',
        byte_identical_to: variant === 'png' || variant === 'plus1' ? null : coldId,
        estimate_prompt_tokens: (4 * VP8L_TOKENS_PER_PAGE) + 200,
        vp8l_expected_tokens: 4 * VP8L_TOKENS_PER_PAGE,
        expected_prefix_tokens: null,
      });
      previous = cell.cell_id;
    }
  }

  addCell(cells, {
    cell_id: 'singleflight',
    series: 'singleflight',
    phase: 'other',
    arm: 'shared',
    prefix_id: 'singleflight',
    prefix_sha256: sha256Text(prefixes.byId.singleflight),
    question: 'A',
    estimate_prompt_tokens: Math.ceil(tokensFromChars(MIN_PREFIX_CHARS)),
    expected_prefix_tokens: null,
    question_token_estimate: tokensFromChars(QUESTION_A.length),
  });

  const partialKinds = ['warm', 'tail', '70900', '185500', 'step'];
  for (const kind of partialKinds) {
    const spec = partialProbeSpec(prefixes.partial, kind);
    const cell = addCell(cells, {
      cell_id: kind === 'warm' ? 'partial-text-warm' : `partial-text-${kind === 'tail' ? 'tail2050' : kind}`,
      series: 'partial',
      phase: kind === 'warm' ? 'warm' : 'probe',
      arm: kind === 'tail' ? 'tail2050' : kind,
      prefix_id: 'partial-doc',
      prefix_sha256: sha256Text(prefixes.partial.warmText),
      depends_on: kind === 'warm' ? null : 'partial-text-warm',
      question: 'partial',
      heavy: true,
      long: true,
      shared_chars: spec.sharedChars,
      divergence_at: spec.divergenceAt,
      expected_prefix_tokens: null,
      question_token_estimate: 0,
      step_canon_tokens: kind === 'step' ? tokensFromChars(PARTIAL_WARM_CHARS) + CACHE_STEP_TOKENS : null,
      estimate_prompt_tokens: Math.ceil(tokensFromChars(spec.text.length)) + 200,
    });
    if (kind === 'step' && cell.divergence_at !== PARTIAL_WARM_CHARS + CACHE_STEP_CHARS) {
      throw new Error('step divergence is not warm length plus 16384 tokens of characters');
    }
  }
  addCell(cells, {
    cell_id: 'partial-vp8l-tail-after',
    series: 'partial',
    phase: 'warm',
    arm: 'tail-after',
    carrier: 'vp8l',
    prefix_id: 'partial-doc',
    prefix_sha256: sha256Text(prefixes.partial.warmText),
    question: 'tail-after',
    heavy: true,
    long: true,
    codec: DEFAULT_CODEC,
    detail: 'high',
    shared_chars: PARTIAL_WARM_CHARS,
    estimate_prompt_tokens: vp8lTokensForChars(PARTIAL_WARM_CHARS) + 400,
    expected_prefix_tokens: null,
    question_token_estimate: PARTIAL_TAIL_TOKENS,
    vp8l_expected_tokens: vp8lTokensForChars(PARTIAL_WARM_CHARS),
  });
  addCell(cells, {
    cell_id: 'partial-vp8l-tail-before',
    series: 'partial',
    phase: 'probe',
    arm: 'tail-before',
    carrier: 'vp8l',
    prefix_id: 'partial-doc',
    prefix_sha256: sha256Text(prefixes.partial.warmText),
    depends_on: 'partial-vp8l-tail-after',
    question: 'tail-before',
    heavy: true,
    long: true,
    codec: DEFAULT_CODEC,
    detail: 'high',
    byte_identical_to: 'partial-vp8l-tail-after',
    shared_chars: PARTIAL_WARM_CHARS,
    estimate_prompt_tokens: vp8lTokensForChars(PARTIAL_WARM_CHARS) + 400,
    expected_prefix_tokens: null,
    question_token_estimate: PARTIAL_TAIL_TOKENS,
    vp8l_expected_tokens: vp8lTokensForChars(PARTIAL_WARM_CHARS),
  });

  for (let index = 1; index <= STAMPEDE_CALLS; index += 1) {
    const label = String(index).padStart(2, '0');
    addCell(cells, {
      cell_id: `stampede-att-${label}`,
      series: 'stampede',
      phase: 'other',
      arm: `att-${label}`,
      prefix_id: 'stampede',
      prefix_sha256: sha256Text(prefixes.byId.stampede),
      question: 'A',
      heavy: true,
      long: true,
      transport: 'raw',
      estimate_prompt_tokens: Math.ceil(tokensFromChars(MIN_PREFIX_CHARS)),
      expected_prefix_tokens: null,
      question_token_estimate: tokensFromChars(QUESTION_A.length),
    });
  }

  // * A refresh warm immediately before the tools probe keeps that comparison inside the cache lifetime.
  // * Invalidation stays in the light set, so it can run in a gap longer than 90s.
  const toolsWarm = addCell(cells, {
    cell_id: 'inv-text-tools-warm',
    series: 'invalidation',
    phase: 'warm',
    arm: 'tools-refresh',
    prefix_id: 'inv-text',
    prefix_sha256: sha256Text(prefixes.byId['inv-text']),
    question: 'A',
    expected_prefix_tokens: null,
    question_token_estimate: tokensFromChars(QUESTION_A.length),
  });
  estimateText(toolsWarm, MIN_PREFIX_CHARS, QUESTION_A.length);
  const toolsProbe = addCell(cells, {
    cell_id: 'inv-text-tools',
    series: 'invalidation',
    phase: 'probe',
    arm: 'tools',
    prefix_id: 'inv-text',
    prefix_sha256: sha256Text(prefixes.byId['inv-text']),
    depends_on: 'inv-text-tools-warm',
    question: 'A',
    tools: true,
    transport: 'raw',
    expected_prefix_tokens: null,
    question_token_estimate: tokensFromChars(QUESTION_A.length),
  });
  estimateText(toolsProbe, MIN_PREFIX_CHARS, QUESTION_A.length);

  assertPlan(cells, prefixes, responseName);
  return cells;
}

/**
 * @param {object[]} cells
 * @param {object} prefixes
 * @param {object} responseName
 * @returns {void}
 */
function assertPlan(cells, prefixes, responseName) {
  if (responseName?.type !== 'json_schema') throw new Error('settle schema was not built');
  if (cells.length > PLAN_CALL_LIMIT) throw new Error(`plan has ${cells.length} calls, limit is ${PLAN_CALL_LIMIT}`);
  const ids = new Set();
  let ping = 0;
  let diagnostic = 0;
  for (const cell of cells) {
    if (ids.has(cell.cell_id)) throw new Error(`duplicate cell ${cell.cell_id}`);
    ids.add(cell.cell_id);
    if (cell.max_tokens === 1) {
      ping += 1;
      if (cell.cell_id !== 'keep-a-ping') throw new Error('only the keep-warm ping may set max_tokens=1');
    }
    if (cell.diagnostic_only) diagnostic += 1;
    if (cell.due_offset_ms != null && (cell.depends_on == null || !ids.has(cell.depends_on) && !cells.some((item) => item.cell_id === cell.depends_on))) {
      throw new Error(`timed cell ${cell.cell_id} has no warm`);
    }
  }
  if (ping !== 1 || diagnostic !== 1) throw new Error('plan must contain one ping and one diagnostic call');
  const count = (predicate) => cells.filter(predicate).length;
  if (count((cell) => cell.series === 'ttl' && cell.tier === 'flex' && cell.phase === 'warm') !== TTL_DELAYS_MIN.length * TTL_REPS * CARRIERS.length) {
    throw new Error('flex TTL warm count');
  }
  if (count((cell) => cell.series === 'ttl' && cell.tier === 'default') !== TTL_DEFAULT_DELAYS_MIN.length * TTL_REPS * CARRIERS.length * 2) {
    throw new Error('default TTL count');
  }
  if (count((cell) => cell.series === 'ttl' && cell.tier === 'default' && !TTL_DEFAULT_DELAYS_MIN.includes(cell.delay_min)) !== 0) {
    throw new Error('default tier leaked outside 10 and 30 minutes');
  }
  if (count((cell) => cell.series === 'segment' && cell.phase === 'probe') !== CARRIERS.length * SEGMENT_PROBES) {
    throw new Error('segment probe count');
  }
  if (count((cell) => cell.series === 'c2') !== 18) throw new Error('c2 count');
  if (count((cell) => cell.series === 'partial' && cell.carrier === 'text') !== 5) throw new Error('partial text count');
  if (count((cell) => cell.series === 'partial' && cell.carrier === 'vp8l') !== 2) throw new Error('partial vp8l count');
  if (count((cell) => cell.series === 'stampede') !== STAMPEDE_CALLS) throw new Error('stampede count');
  if (count((cell) => cell.series === 'singleflight') !== 1) throw new Error('singleflight count');
  if (count((cell) => cell.series === 'keep-warm') !== 5) throw new Error('keep-warm count');
  if (count((cell) => cell.series === 'invalidation') !== 6) throw new Error('invalidation count');
  for (const cell of cells) {
    if (cell.series === 'diagnostic' || cell.series === 'partial') continue;
    if (typeof prefixes.byId[cell.prefix_id] !== 'string') throw new Error(`missing prefix ${cell.prefix_id}`);
  }
  const step = cells.find((cell) => cell.cell_id === 'partial-text-step');
  if (!step || step.divergence_at !== PARTIAL_WARM_CHARS + CACHE_STEP_CHARS) {
    throw new Error('step probe is not anchored at warm length plus 16384 tokens of characters');
  }
  if (PARTIAL_TAIL_CHARS !== Math.round(PARTIAL_TAIL_TOKENS * CHARS_PER_TOKEN)) {
    throw new Error('partial tail character conversion drifted');
  }
  if (CACHE_STEP_CHARS !== Math.round(CACHE_STEP_TOKENS * CHARS_PER_TOKEN)) {
    throw new Error('cache step character conversion drifted');
  }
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
export function summarize(records) {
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
 * @param {string|null} cellId
 * @returns {object|null}
 */
function baselineById(rows, cellId) {
  if (typeof cellId !== 'string' || cellId.length === 0) return null;
  let found = null;
  for (const row of rows) {
    if (row.cell_id !== cellId || row.ok !== true) continue;
    if (!found || row.at >= found.at) found = row;
  }
  return found;
}

/**
 * @param {object[]} rows
 * @param {string} prefixId
 * @param {string} series
 * @returns {object|null}
 */
function latestWarm(rows, prefixId, series) {
  let found = null;
  for (const row of rows) {
    if (row.phase !== 'warm' || row.prefix_id !== prefixId || row.series !== series || row.ok !== true) continue;
    if (!found || row.at >= found.at) found = row;
  }
  return found;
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
    let full = 0;
    let metered = 0;
    for (const probe of probes) {
      const judged = classifyRow(probe);
      if (judged.bucket === 'unknown') continue;
      metered += 1;
      if (judged.bucket === 'full') full += 1;
    }
    return {
      carrier,
      n: probes.length,
      full_hits: full,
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
    lines.push(`segment ${row.carrier} hit_ratio ${formatNum(row.hit_ratio)} full ${row.full_hits}/${SEGMENT_PROBES} ${row.verdict}`);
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

/**
 * @param {object[]} cells
 * @returns {string}
 */
function formatDryRun(cells) {
  /** @type {Record<string, number>} */
  const counts = {};
  for (const cell of cells) counts[cell.series] = (counts[cell.series] ?? 0) + 1;
  const lines = [
    `wave ${WAVE}`,
    `planned_api_calls ${cells.length}`,
    `call_limit ${PLAN_CALL_LIMIT}`,
    `min_prefix_chars ${MIN_PREFIX_CHARS}`,
    `partial_warm_chars ${PARTIAL_WARM_CHARS}`,
    `partial_tail_tokens ${PARTIAL_TAIL_TOKENS}`,
    `partial_tail_chars ${PARTIAL_TAIL_CHARS}`,
    `cache_step_tokens ${CACHE_STEP_TOKENS}`,
    `cache_step_chars ${CACHE_STEP_CHARS}`,
    `step_divergence_at ${PARTIAL_WARM_CHARS + CACHE_STEP_CHARS}`,
  ];
  for (const [series, count] of Object.entries(counts)) lines.push(`count ${series} ${count}`);
  lines.push('schedule cell | phase | delay_min | due_offset_s | tier | carrier');
  const timed = cells.filter((cell) => cell.due_offset_ms != null);
  timed.sort((left, right) => left.due_offset_ms - right.due_offset_ms || left.cell_id.localeCompare(right.cell_id));
  for (const cell of timed) {
    lines.push([
      cell.cell_id,
      cell.phase,
      cell.delay_min,
      Math.round(cell.due_offset_ms / 1000),
      cell.tier,
      cell.carrier,
    ].join(' | '));
  }
  lines.push('note: dry-run does not call the API and does not write the journal.');
  lines.push('note: live warms keep-warm and TTL prefixes first (long delays first), fires due probes before other work, and polls at most every 5s.');
  lines.push('note: a probe is not written, and therefore not complete, until it is sent. Resume reads warm timestamps from the journal.');
  lines.push('note: stampede bypasses the serial OpenRouter queue with 12 parallel raw fetches. Singleflight is 12 callers on one promise.');
  for (const note of summaryNotes()) lines.push(`note: ${note}`);
  return lines.join('\n');
}

/**
 * @returns {void}
 */
function selfCheck() {
  const full = classifyCache(900, 1000);
  const edge = classifyCache(0.9, 1);
  const partial = classifyCache(0.1, 1);
  const justUnder = classifyCache(0.099, 1);
  const miss = classifyCache(0, 1000);
  const unknown = classifyCache(null, 1000);
  if (full.bucket !== 'full' || edge.bucket !== 'full' || partial.bucket !== 'partial' || justUnder.bucket !== 'miss' || miss.bucket !== 'miss' || unknown.bucket !== 'unknown') {
    throw new Error('classifyCache thresholds moved');
  }
  const cells = buildPlan();
  if (cells.length > PLAN_CALL_LIMIT) throw new Error('plan exceeds the call limit');
  const prefixes = buildPrefixes();
  if (prefixes.partial.stepDivergenceAt !== PARTIAL_WARM_CHARS + CACHE_STEP_CHARS) {
    throw new Error('step divergence drifted');
  }
}

/** @type {Map<string, { bytes: Buffer, mime: string }[]>} */
const renderCache = new Map();

/**
 * Renders G3T pages once per text, codec, and pixel tweak. Warm and probe reuse the same bytes.
 * A new process may render again. The renderer is deterministic, so the bytes match.
 * @param {string} text
 * @param {string} codec
 * @param {boolean} tweak
 * @returns {Promise<{ bytes: Buffer, mime: string }[]>}
 */
async function renderPages(text, codec, tweak) {
  const key = `${codec}|${tweak ? '1' : '0'}|${sha256Text(text)}`;
  const cached = renderCache.get(key);
  if (cached) return cached;
  const geometry = await loadDenseGeometry('G3T');
  const rasters = rasterizeDenseText(text, geometry).map((page, index) => {
    const pixels = new Uint8Array(page.pixels);
    // * One flipped corner pixel. The clean raster is a separate cache entry.
    if (tweak && index === 0 && pixels.length > 0) pixels[0] ^= 255;
    return { ...page, pixels };
  });
  const encoded = await encodePagesParallel(codec, rasters);
  const pages = encoded.map((page) => {
    const bytes = Buffer.from(page.bytes);
    if (codec === DEFAULT_CODEC || codec === 'webplossless') {
      if (bytes.toString('ascii', 12, 16) !== 'VP8L') throw new Error('G3T page is not VP8L');
    }
    return { bytes, mime: page.mime };
  });
  if (pages.length === 0) throw new Error('renderer returned no pages');
  renderCache.set(key, pages);
  return pages;
}

/**
 * @param {string} text
 * @returns {string[]}
 */
function c2Chunks(text) {
  const body = text.slice(0, 3_200);
  return [0, 1, 2, 3].map((index) => body.slice(index * 800, (index + 1) * 800));
}

/**
 * @param {string} text
 * @returns {string[]}
 */
function splitThree(text) {
  const size = Math.floor(text.length / 3);
  if (size < 1) throw new Error('segment prefix is empty');
  return [text.slice(0, size), text.slice(size, size * 2), text.slice(size * 2)];
}

/**
 * Generation 0 keeps the planned prefix. A later TTL generation shifts the lead by a nonce
 * and keeps the same length, so the warm and its probe still share one prefix.
 * @param {object} cell
 * @param {object} prefixes
 * @returns {string}
 */
function prefixTextFor(cell, prefixes) {
  const base = prefixes.byId[cell.prefix_id];
  const generation = cell.generation || 0;
  if (!generation || typeof base !== 'string') return base;
  const nonce = `Повтор прогрева ${generation}. `;
  if (nonce.length >= base.length) return nonce.slice(0, base.length);
  return nonce + base.slice(nonce.length);
}

/**
 * @param {string} questionKey
 * @returns {string}
 */
function questionText(questionKey) {
  if (questionKey === 'A' || questionKey === 'diagnostic') return QUESTION_A;
  if (questionKey === 'B') return QUESTION_B;
  if (typeof questionKey === 'string' && questionKey.startsWith('tail-')) {
    const index = Number(questionKey.slice('tail-'.length));
    if (Number.isInteger(index) && SEGMENT_TAILS[index]) return SEGMENT_TAILS[index];
  }
  return QUESTION_A;
}

/**
 * @param {object} cell
 * @param {object} prefixes
 * @param {Map<string, string>} imageHashes
 * @param {Set<string>} renderedThisProcess
 * @returns {Promise<{ messages: object[], imageSha256: string|null, byteIdentical: boolean|null, imageDiagnosis: string|null }>}
 */
async function buildMessages(cell, prefixes, imageHashes, renderedThisProcess) {
  if (cell.diagnostic_only) {
    return {
      messages: [
        { role: 'system', content: 'Диагностический вызов регистра. Верни JSON с полем code.' },
        { role: 'user', content: `${prefixes.diagnosticText}\nВерни первую метку в поле code.` },
      ],
      imageSha256: null,
      byteIdentical: null,
      imageDiagnosis: null,
    };
  }
  const system = systemPrompt(cell.system_order);
  if (cell.series === 'partial' && cell.carrier === 'text') {
    const spec = partialProbeSpec(prefixes.partial, cell.arm === 'tail2050' ? 'tail' : cell.arm);
    return {
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: spec.text },
      ],
      imageSha256: null,
      byteIdentical: null,
      imageDiagnosis: null,
    };
  }
  if (cell.series === 'partial' && cell.carrier === 'vp8l') {
    const pages = await renderPages(prefixes.partial.warmText, DEFAULT_CODEC, false);
    const tailPart = { type: 'text', text: prefixes.partial.tailText.slice(PARTIAL_WARM_CHARS) };
    const imageParts = pages.map((page) => openRouterImagePart(page, { detail: 'high' }));
    const content = cell.arm === 'tail-before' ? [tailPart, ...imageParts] : [...imageParts, tailPart];
    const imageSha256 = sha256Buffers(pages.map((page) => page.bytes));
    const identity = rememberImageHash(cell, imageSha256, imageHashes, renderedThisProcess);
    return {
      messages: [
        { role: 'system', content: system },
        { role: 'user', content },
      ],
      imageSha256,
      byteIdentical: identity.byteIdentical,
      imageDiagnosis: identity.imageDiagnosis,
    };
  }
  if (cell.series === 'c2') {
    const chunks = c2Chunks(prefixes.byId[cell.prefix_id]);
    /** @type {{ bytes: Buffer, mime: string }[]} */
    const pages = [];
    for (let index = 0; index < chunks.length; index += 1) {
      const rendered = await renderPages(chunks[index], cell.codec, cell.tweak && index === 0);
      pages.push(...rendered);
    }
    const imageSha256 = sha256Buffers(pages.map((page) => page.bytes));
    const identity = rememberImageHash(cell, imageSha256, imageHashes, renderedThisProcess);
    return {
      messages: [
        { role: 'system', content: system },
        {
          role: 'user',
          content: pages.map((page) => openRouterImagePart(page, { detail: cell.detail })),
        },
        { role: 'user', content: QUESTION_A },
      ],
      imageSha256,
      byteIdentical: identity.byteIdentical,
      imageDiagnosis: identity.imageDiagnosis,
    };
  }
  if (cell.series === 'segment') {
    const chunks = splitThree(prefixes.byId[cell.prefix_id]);
    /** @type {object[]} */
    const messages = [{ role: 'system', content: system }];
    /** @type {Buffer[]} */
    const buffers = [];
    for (const chunk of chunks) {
      if (cell.carrier === 'vp8l') {
        const pages = await renderPages(chunk, DEFAULT_CODEC, false);
        buffers.push(...pages.map((page) => page.bytes));
        messages.push({
          role: 'user',
          content: pages.map((page) => openRouterImagePart(page, { detail: 'high' })),
        });
      } else {
        messages.push({ role: 'user', content: chunk });
      }
      messages.push({ role: 'assistant', content: ACK });
    }
    messages.push({ role: 'user', content: questionText(cell.question) });
    const imageSha256 = buffers.length > 0 ? sha256Buffers(buffers) : null;
    const identity = imageSha256
      ? rememberImageHash(cell, imageSha256, imageHashes, renderedThisProcess)
      : { byteIdentical: null, imageDiagnosis: null };
    return {
      messages,
      imageSha256,
      byteIdentical: identity.byteIdentical,
      imageDiagnosis: identity.imageDiagnosis,
    };
  }
  const prefix = prefixTextFor(cell, prefixes);
  const question = questionText(cell.question);
  // * The settle question is its own user message. Warm and probe share the prefix message byte for byte.
  if (cell.carrier === 'vp8l') {
    const pages = await renderPages(prefix, DEFAULT_CODEC, false);
    const imageSha256 = sha256Buffers(pages.map((page) => page.bytes));
    const identity = rememberImageHash(cell, imageSha256, imageHashes, renderedThisProcess);
    return {
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: pages.map((page) => openRouterImagePart(page, { detail: cell.detail ?? 'high' })) },
        { role: 'user', content: question },
      ],
      imageSha256,
      byteIdentical: identity.byteIdentical,
      imageDiagnosis: identity.imageDiagnosis,
    };
  }
  return {
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: prefix },
      { role: 'user', content: question },
    ],
    imageSha256: null,
    byteIdentical: null,
    imageDiagnosis: null,
  };
}

/**
 * @param {object} cell
 * @param {string} imageSha256
 * @param {Map<string, string>} imageHashes
 * @param {Set<string>} renderedThisProcess
 * @returns {{ byteIdentical: boolean|null, imageDiagnosis: string|null }}
 */
function rememberImageHash(cell, imageSha256, imageHashes, renderedThisProcess) {
  let byteIdentical = null;
  let imageDiagnosis = null;
  if (cell.byte_identical_to) {
    const previous = imageHashes.get(cell.byte_identical_to);
    if (typeof previous === 'string') {
      byteIdentical = previous === imageSha256;
      if (!byteIdentical) {
        const inProcess = renderedThisProcess.has(cell.byte_identical_to);
        imageDiagnosis = inProcess ? 'vp8l_byte_mismatch_in_process' : 'vp8l_byte_mismatch';
        // * The mismatch is journaled. It is not dropped.
        console.error(`image byte mismatch cell=${cell.cell_id} warm=${cell.byte_identical_to} diagnosis=${imageDiagnosis}`);
      }
    }
  }
  imageHashes.set(cell.cell_id, imageSha256);
  renderedThisProcess.add(cell.cell_id);
  return { byteIdentical, imageDiagnosis };
}

/**
 * @param {object} cell
 * @param {object[]} messages
 * @returns {object}
 */
function pinnedChatBody(cell, messages) {
  const tier = cell.tier === 'default' ? 'default' : 'flex';
  /** @type {Record<string, unknown>} */
  const body = {
    model: MODELS.hydrogen,
    messages,
    temperature: 0,
    reasoning: { effort: cell.effort, exclude: false },
    max_tokens: cell.max_tokens,
    provider: {
      only: [tier === 'flex' ? 'google-ai-studio/flex' : 'google-ai-studio'],
      allow_fallbacks: false,
    },
    stream: false,
    seed: DISPATCH_SEED,
    response_format: cell.schema === 'alt' ? codeResponseFormat(CODE_SCHEMA_ALT_DESCRIPTION) : codeResponseFormat(),
  };
  if (tier === 'flex') body.service_tier = 'flex';
  if (cell.tools === true) body.tools = CACHE_TOOLS;
  return body;
}

/**
 * @param {unknown} payload
 * @returns {string}
 */
function assistantText(payload) {
  const message = plainObject(payload) ? payload.choices?.[0]?.message : null;
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('');
}

/**
 * @param {unknown} payload
 * @returns {string|null}
 */
function assistantReasoning(payload) {
  const message = plainObject(payload) ? payload.choices?.[0]?.message : null;
  if (!plainObject(message)) return null;
  if (typeof message.reasoning === 'string' && message.reasoning.length > 0) return message.reasoning;
  if (typeof message.reasoning_content === 'string' && message.reasoning_content.length > 0) return message.reasoning_content;
  return null;
}

/**
 * @param {unknown} payload
 * @returns {object}
 */
function usageFromPayload(payload) {
  const usage = plainObject(payload) && plainObject(payload.usage) ? payload.usage : {};
  const details = plainObject(usage.prompt_tokens_details)
    ? usage.prompt_tokens_details
    : plainObject(usage.input_tokens_details) ? usage.input_tokens_details : {};
  const num = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);
  return {
    prompt_tokens: num(usage.prompt_tokens ?? usage.input_tokens),
    completion_tokens: num(usage.completion_tokens ?? usage.output_tokens),
    reasoning_tokens: num(usage.reasoning_tokens ?? usage.completion_tokens_details?.reasoning_tokens),
    cached_tokens: num(usage.cached_tokens ?? details.cached_tokens),
    cache_write_tokens: num(usage.cache_write_tokens ?? details.cache_write_tokens),
    image_tokens: null,
    video_tokens: null,
    text_tokens: null,
  };
}

/**
 * Reads OpenRouter generation billing when the chat completion omits `usage.cost`.
 * The lookup is GET `/api/v1/generation?id=` with the research bearer token. `total_cost` is USD.
 * A failed lookup leaves the caller on the estimate path.
 * @param {string|null} generationId
 * @param {string} apiKey
 * @param {string[]} secrets
 * @returns {Promise<number|null>}
 */
async function recoverGenerationCost(generationId, apiKey, secrets) {
  if (typeof generationId !== 'string' || generationId.length === 0) return null;
  try {
    const response = await fetch(`https://openrouter.ai/api/v1/generation?id=${encodeURIComponent(generationId)}`, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      signal: AbortSignal.timeout(20_000),
    });
    const parsed = parseEnvelope(await response.text());
    if (!response.ok || parsed.payload == null) return null;
    const data = plainObject(parsed.payload.data) ? parsed.payload.data : parsed.payload;
    const raw = data.total_cost;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return raw;
    if (typeof raw === 'string' && /^(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(raw)) return Number(raw);
    return null;
  } catch (error) {
    const message = redactSecrets(error instanceof Error ? error.message : String(error), secrets);
    console.error(`generation cost lookup failed: ${message}`);
    return null;
  }
}

/**
 * @param {string} text
 * @returns {{ payload: object|null, invalidJson: boolean }}
 */
function parseEnvelope(text) {
  // * HTTP envelope only. Model text goes through parseModelJson.
  if (text.length === 0) return { payload: null, invalidJson: false };
  try {
    const payload = JSON.parse(text);
    return { payload: plainObject(payload) ? payload : null, invalidJson: false };
  } catch {
    return { payload: null, invalidJson: true };
  }
}

/**
 * @param {object} cell
 * @param {object[]} messages
 * @param {string[]} secrets
 * @param {string} apiKey
 * @returns {Promise<object>}
 */
async function rawChat(cell, messages, secrets, apiKey) {
  const body = pinnedChatBody(cell, messages);
  const started = performance.now();
  /** @type {Response|null} */
  let response = null;
  /** @type {object|null} */
  let payload = null;
  let invalidJson = false;
  /** @type {unknown} */
  let transportError = null;
  try {
    response = await fetch(CHAT_COMPLETIONS_URL, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(RESEARCH_TIMEOUT_MS),
    });
    const text = await response.text();
    const parsed = parseEnvelope(text);
    payload = parsed.payload;
    invalidJson = parsed.invalidJson;
  } catch (error) {
    transportError = error;
  }
  const transportMessage = transportError == null ? null : redactSecrets(
    transportError instanceof Error ? transportError.message : String(transportError),
    secrets,
  );
  const content = assistantText(payload);
  const diagnostics = extractErrorDiagnostics(
    response ? { status: response.status, headers: response.headers } : null,
    payload ?? (invalidJson
      ? { error: { message: 'upstream returned invalid JSON' } }
      : transportMessage
        ? { error: { message: transportMessage } }
        : null),
    { extraSecrets: secrets },
  );
  const finish = plainObject(payload) && typeof payload.choices?.[0]?.finish_reason === 'string'
    ? payload.choices[0].finish_reason
    : '';
  const badFinish = finish === 'length' || finish === 'max_tokens' || finish === 'content_filter';
  const httpStatus = Number.isInteger(response?.status) ? response.status : null;
  const ok = Boolean(response?.ok) && !invalidJson && content.length > 0 && !badFinish;
  const usage = usageFromPayload(payload);
  const usageCost = plainObject(payload) && typeof payload.usage?.cost === 'number' && Number.isFinite(payload.usage.cost) && payload.usage.cost >= 0
    ? payload.usage.cost
    : null;
  let observed = usageCost;
  let observedSource = usageCost == null ? null : 'usage.cost';
  if (observed == null) {
    const generationId = plainObject(payload) && typeof payload.id === 'string' ? payload.id : null;
    const recovered = await recoverGenerationCost(generationId, apiKey, secrets);
    if (recovered != null) {
      observed = recovered;
      observedSource = 'generation.total_cost';
    }
  }
  let estimated = null;
  if (observed == null && usage.prompt_tokens != null && usage.completion_tokens != null) {
    try {
      estimated = estimateOpenRouterCostUsd({
        model: MODELS.hydrogen,
        serviceTier: cell.tier === 'default' ? 'default' : 'flex',
        usage: {
          prompt_tokens: usage.prompt_tokens,
          completion_tokens: usage.completion_tokens,
          cached_tokens: usage.cached_tokens ?? 0,
        },
      });
    } catch {
      estimated = null;
    }
  }
  const audit = buildSyntheticAuditRecord({
    rawAnswer: content,
    reasoningSummary: assistantReasoning(payload),
    syntheticConfirmed: true,
    extraSecrets: secrets,
  });
  return {
    route: 'openrouter',
    model: MODELS.hydrogen,
    service_tier: cell.tier === 'default' ? 'default' : 'flex',
    effort: cell.effort,
    ok,
    http_status: httpStatus,
    api_ms: Math.round(performance.now() - started),
    content,
    parsed: parseModelJson(content),
    usage,
    observed_usd: observed,
    observed_source: observedSource,
    estimated_usd: estimated,
    queue_wait_ms: 0,
    attempts: 1,
    retry_history: [],
    attempts_spend_usd: observed ?? estimated ?? 0,
    attempts_count_billed: observed != null || estimated != null ? 1 : 0,
    audit,
    diagnostics,
    error_message: ok ? null : diagnostics.error_message ?? (content.length === 0 ? 'empty completion content' : null),
    raw_provider_error: diagnostics.raw_provider_error,
    prompt_block_reason: diagnostics.prompt_block_reason,
    should_stop_batch: diagnostics.should_stop_batch,
  };
}

/**
 * @param {object} cell
 * @param {object} dispatch
 * @param {object} extras
 * @returns {object}
 */
/**
 * Places the winning attempt at journal time minus its own duration and the queue wait before it.
 * `api_ms` is the winning attempt. `queue_wait_ms` is pacing, lane wait, and retry backoff.
 * @param {object} dispatch
 * @returns {{ probe_dispatch_at: number }}
 */
function winningAttemptStamp(dispatch) {
  const apiMs = typeof dispatch.api_ms === 'number' && Number.isFinite(dispatch.api_ms) && dispatch.api_ms >= 0
    ? dispatch.api_ms
    : 0;
  const queueWait = typeof dispatch.queue_wait_ms === 'number' && Number.isFinite(dispatch.queue_wait_ms) && dispatch.queue_wait_ms >= 0
    ? dispatch.queue_wait_ms
    : 0;
  return { probe_dispatch_at: Date.now() - apiMs - queueWait };
}

/**
 * HTTP 200 completes a keep-warm ping, including a length truncation from max_tokens=1.
 * `completedIds` then keeps the cell because `ok` is true.
 * @param {object} dispatch
 * @returns {object}
 */
function acceptPing(dispatch) {
  const status = dispatch.http_status;
  const httpOk = Number.isInteger(status) && status >= 200 && status < 300;
  if (!httpOk) return dispatch;
  return {
    ...dispatch,
    ok: true,
    ping_truncated: dispatch.ok !== true,
    should_stop_batch: false,
  };
}

/**
 * @param {object} cell
 * @param {object} dispatch
 * @param {object} extras
 * @returns {object}
 */
function journalResult(cell, dispatch, extras) {
  const usage = dispatch.usage ?? null;
  const record = {
    ...makeResultRecord({
      wave: WAVE,
      cell_id: cell.cell_id,
      arm: cell.arm,
      route: dispatch.route,
      model: dispatch.model,
      service_tier: dispatch.service_tier,
      effort: dispatch.effort,
      ok: dispatch.ok,
      http_status: dispatch.http_status,
      api_ms: dispatch.api_ms,
      usage,
      observed_usd: dispatch.observed_usd,
      estimated_usd: dispatch.estimated_usd,
      parsed: dispatch.parsed,
      audit: dispatch.audit,
      diagnostics: dispatch.diagnostics,
      error_message: dispatch.error_message,
      raw_provider_error: dispatch.raw_provider_error,
      prompt_block_reason: dispatch.prompt_block_reason,
      should_stop_batch: dispatch.should_stop_batch,
      queue_wait_ms: dispatch.queue_wait_ms,
      attempts: dispatch.attempts,
      retry_history: dispatch.retry_history,
      attempts_spend_usd: dispatch.attempts_spend_usd,
      attempts_count_billed: dispatch.attempts_count_billed,
    }),
    series: cell.series,
    phase: cell.phase,
    requested_tier: cell.tier,
    carrier: cell.carrier,
    prefix_id: cell.prefix_id,
    prefix_sha256: cell.prefix_sha256 ?? null,
    delay_min: cell.delay_min,
    scheduled_delay_min: cell.delay_min,
    rep: cell.rep,
    diagnostic_only: cell.diagnostic_only === true,
    cached_tokens: usage?.cached_tokens ?? null,
    cache_write_tokens: usage?.cache_write_tokens ?? null,
    prompt_tokens: usage?.prompt_tokens ?? null,
    shared_chars: cell.shared_chars,
    divergence_at: cell.divergence_at,
    expected_prefix_tokens: measuredExpected(cell, extras.warm_prompt_tokens ?? null),
    planning_token_estimate: cell.estimate_prompt_tokens ?? null,
    question_token_estimate: cell.question_token_estimate ?? 0,
    probe_dispatch_at: extras.probe_dispatch_at ?? null,
    step_canon_tokens: cell.step_canon_tokens,
    image_sha256: extras.image_sha256 ?? null,
    byte_identical: extras.byte_identical ?? null,
    image_diagnosis: extras.image_diagnosis ?? null,
    actual_elapsed_s: extras.actual_elapsed_s ?? null,
    within_grace: extras.within_grace ?? null,
    api_calls: extras.api_calls ?? 1,
    callers: extras.callers ?? 1,
    all_same_result: extras.all_same_result ?? null,
    observed_source: dispatch.observed_source ?? null,
    warm_prompt_tokens: extras.warm_prompt_tokens ?? null,
    vp8l_expected_tokens: cell.vp8l_expected_tokens ?? null,
    error_diagnostics: dispatch.diagnostics ?? null,
    ping_truncated: extras.ping_truncated === true,
  };
  // * The bucket uses the measured warm anchor. Page-count and chars/2.86 figures stay planning fields.
  const reference = record.expected_prefix_tokens;
  const judged = classifyCache(record.cached_tokens, reference);
  record.cached_ratio = judged.ratio;
  record.cache_bucket = judged.bucket;
  record.cache_reference_tokens = reference;
  return record;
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

/**
 * @param {object} cell
 * @param {unknown} error
 * @param {string[]} secrets
 * @returns {object}
 */
function thrownRecord(cell, error, secrets) {
  const message = redactSecrets(error instanceof Error ? error.message : String(error), secrets);
  const dispatch = {
    route: 'openrouter',
    model: MODELS.hydrogen,
    service_tier: cell.tier,
    effort: cell.effort,
    ok: false,
    http_status: null,
    api_ms: null,
    usage: null,
    observed_usd: null,
    estimated_usd: 0,
    parsed: parseModelJson(''),
    audit: buildSyntheticAuditRecord({ rawAnswer: '', syntheticConfirmed: true, extraSecrets: secrets }),
    diagnostics: extractErrorDiagnostics(null, { error: { message } }, { extraSecrets: secrets }),
    error_message: message,
    raw_provider_error: null,
    prompt_block_reason: null,
    should_stop_batch: false,
  };
  return journalResult(cell, dispatch, {});
}

/**
 * @param {string} message
 * @returns {boolean}
 */
function isBudgetStop(message) {
  return message === 'daily_soft_stop_reached';
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isRequestTooLarge(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('request_too_large');
}

/**
 * @returns {string}
 */
function journalPath() {
  return join(dirname(fileURLToPath(import.meta.url)), JOURNAL_FILENAME);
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
 * @param {object[]} rows
 * @returns {Map<string, number>}
 */
function warmStamps(rows) {
  /** @type {Map<string, number>} */
  const stamps = new Map();
  for (const row of rows) {
    if (row.event !== 'result' || row.phase !== 'warm' || row.ok !== true) continue;
    if (typeof row.cell_id !== 'string' || typeof row.at !== 'number') continue;
    const previous = stamps.get(row.cell_id);
    if (previous == null || row.at > previous) stamps.set(row.cell_id, row.at);
  }
  return stamps;
}

/**
 * Live orchestration. Due probes run before other cells. The warm sweep finishes before ordinary work.
 * The loop polls at most every 5 seconds while a probe is not yet due.
 * @returns {Promise<void>}
 */
async function runLive() {
  selfCheck();
  const cells = buildPlan();
  const prefixes = buildPrefixes();
  const env = loadResearchEnv();
  if (env.OPENROUTER_KEY.length === 0) throw new Error('OPENROUTER_KEY is required for live cache calls');
  const secrets = [env.OPENROUTER_KEY, env.GEMINI_API_KEY].filter((secret) => secret.length >= 6);
  const journal = createJournal(journalPath());
  const guard = new DailyBudgetGuard();
  loadBudgetFromJournals(guard, v5JournalPaths());
  const rows = journal.readAll();
  const done = journal.completedIds();
  const warmedAt = warmStamps(rows);
  /** @type {Set<string>} */
  const attempted = new Set();
  /** @type {Map<string, string>} */
  const imageHashes = new Map();
  /** @type {Set<string>} Hashes produced by a render in this process, as opposed to a resumed journal row. */
  const renderedThisProcess = new Set();
  for (const row of rows) {
    if (row.event !== 'result' || typeof row.cell_id !== 'string') continue;
    if (typeof row.image_sha256 === 'string' && /^[a-f0-9]{64}$/u.test(row.image_sha256)) {
      imageHashes.set(row.cell_id, row.image_sha256);
    }
  }
  let formatCounted = 0;
  let formatInvalid = 0;
  let formatStop = false;

  /**
   * @param {object} record
   * @param {object} cell
   * @returns {boolean}
   */
  function commit(record, cell) {
    const stamped = journal.append(record);
    bookSpend(guard, stamped);
    rows.push(stamped);
    const httpOk = stamped.ok === true && Number.isInteger(stamped.http_status) && stamped.http_status >= 200 && stamped.http_status < 300;
    if (httpOk) done.add(stamped.cell_id);
    if (stamped.phase === 'warm' && httpOk) warmedAt.set(stamped.cell_id, stamped.at);
    const status2xx = Number.isInteger(stamped.http_status) && stamped.http_status >= 200 && stamped.http_status < 300;
    if (!cell.diagnostic_only && cell.arm !== 'ping' && status2xx) {
      formatCounted += 1;
      if (stamped.invalid_format === true) formatInvalid += 1;
      if (formatCounted >= 20 && (formatInvalid / formatCounted) > 0.05) formatStop = true;
    }
    console.log(`${stamped.cell_id} http=${stamped.http_status} ok=${stamped.ok} cached=${stamped.cached_tokens} prompt=${stamped.prompt_tokens} bucket=${stamped.cache_bucket}`);
    if (cell.diagnostic_only) {
      console.log(`diagnostic_only http=${stamped.http_status} should_stop_batch=${stamped.should_stop_batch} continue`);
      console.log(JSON.stringify(stamped.error_diagnostics ?? {
        http_status: stamped.http_status,
        error_message: stamped.error_message,
        raw_provider_error: stamped.raw_provider_error,
      }));
      return false;
    }
    if (stamped.should_stop_batch === true) {
      // * A keep-warm ping can fail without cancelling the later probe or the rest of the series.
      if (cell.arm === 'ping') {
        console.error(`keep-warm ping should_stop_batch http=${stamped.http_status} cell=${stamped.cell_id} continue`);
        return false;
      }
      console.error(`STOP should_stop_batch http=${stamped.http_status} cell=${stamped.cell_id}`);
      return true;
    }
    if (formatStop) {
      console.error(`STOP invalid_format rate=${formatInvalid}/${formatCounted} cell=${stamped.cell_id}`);
      return true;
    }
    return false;
  }

  /**
   * @param {object} cell
   * @returns {Promise<boolean>}
   */
  async function runOne(cell) {
    attempted.add(cell.cell_id);
    const built = await buildMessages(cell, prefixes, imageHashes, renderedThisProcess);
    const warmAt = cell.depends_on ? warmedAt.get(cell.depends_on) ?? null : null;
    let dispatch;
    try {
      assertBudget(guard, estimateCellUsd(cell));
      if (cell.ablation === true) {
        dispatch = await dispatchOpenRouter({
          model: MODELS.hydrogen,
          effort: cell.effort,
          serviceTier: cell.tier,
          maxTokens: cell.max_tokens,
          messages: built.messages,
          ablation: true,
          syntheticConfirmed: true,
        });
      } else if (cell.transport === 'raw') {
        dispatch = await rawChat(cell, built.messages, secrets, env.OPENROUTER_KEY);
      } else {
        dispatch = await dispatchOpenRouter({
          model: MODELS.hydrogen,
          effort: cell.effort,
          serviceTier: cell.tier,
          maxTokens: cell.max_tokens,
          messages: built.messages,
          responseFormat: cell.schema === 'alt' ? codeResponseFormat(CODE_SCHEMA_ALT_DESCRIPTION) : codeResponseFormat(),
          syntheticConfirmed: true,
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (isBudgetStop(message)) {
        console.error('STOP daily_soft_stop_reached');
        return true;
      }
      const record = thrownRecord(cell, error, secrets);
      const stop = commit(record, cell);
      if (isRequestTooLarge(error)) {
        console.error(`request_too_large cell=${cell.cell_id} continue`);
        return false;
      }
      if (cell.diagnostic_only || cell.arm === 'ping') return false;
      if (stop) return true;
      throw error;
    }
    if (cell.arm === 'ping') dispatch = acceptPing(dispatch);
    const timing = winningAttemptStamp(dispatch);
    const actualElapsedS = warmAt == null ? null : Math.round((timing.probe_dispatch_at - warmAt) / 1000);
    const withinGrace = actualElapsedS == null || cell.delay_min == null
      ? null
      : actualElapsedS <= (cell.delay_min * 60) + PROBE_GRACE_S;
    const warmRow = cell.series === 'c2'
      ? latestWarm(rows, cell.prefix_id, cell.series)
      : baselineById(rows, cell.depends_on);
    const warmPrompt = warmRow ? metersOf(warmRow).prompt : null;
    const record = journalResult(cell, dispatch, {
      warm_prompt_tokens: warmPrompt,
      image_sha256: built.imageSha256,
      byte_identical: built.byteIdentical,
      image_diagnosis: built.imageDiagnosis,
      probe_dispatch_at: timing.probe_dispatch_at,
      actual_elapsed_s: actualElapsedS,
      within_grace: withinGrace,
      ping_truncated: dispatch.ping_truncated === true,
      api_calls: 1,
      callers: 1,
    });
    return commit(record, cell);
  }

  /**
   * Twelve identical bodies in one parallel burst.
   * The v5 client queues OpenRouter calls because they share global fetch. A queue would serialize this burst.
   * @returns {Promise<boolean>}
   */
  async function runStampede() {
    // * Each attempt has its own cell id. A resume sends only the attempts that are not already complete.
    // * The posts stay parallel. The client queue would serialize them and hide a stampede.
    // * A generation-cost GET, when usage.cost is missing, runs after that attempt's response.
    const group = cells.filter((cell) => cell.series === 'stampede' && open(cell));
    if (group.length === 0) return false;
    for (const cell of group) attempted.add(cell.cell_id);
    const sample = group[0];
    assertBudget(guard, estimateCellUsd(sample) * group.length);
    const built = await buildMessages(sample, prefixes, imageHashes, renderedThisProcess);
    const results = await Promise.all(group.map(async (cell) => {
      try {
        const dispatch = await rawChat(cell, built.messages, secrets, env.OPENROUTER_KEY);
        return { cell, dispatch, error: null };
      } catch (error) {
        return { cell, dispatch: null, error };
      }
    }));
    let stop = false;
    for (const result of results) {
      const record = result.dispatch
        ? journalResult(result.cell, result.dispatch, {
          image_sha256: built.imageSha256,
          byte_identical: built.byteIdentical,
          image_diagnosis: built.imageDiagnosis,
          api_calls: 1,
          callers: 1,
        })
        : thrownRecord(result.cell, result.error, secrets);
      if (commit(record, result.cell)) stop = true;
    }
    return stop;
  }

  /**
   * @returns {Promise<boolean>}
   */
  async function runSingleflight(cell) {
    attempted.add(cell.cell_id);
    const built = await buildMessages(cell, prefixes, imageHashes, renderedThisProcess);
    assertBudget(guard, estimateCellUsd(cell));
    const spec = {
      model: MODELS.hydrogen,
      effort: cell.effort,
      serviceTier: cell.tier,
      maxTokens: cell.max_tokens,
      messages: built.messages,
      responseFormat: codeResponseFormat(),
      syntheticConfirmed: true,
    };
    const registry = {
      /** @type {Promise<object>|null} */
      inflight: null,
      apiCalls: 0,
    };
    // * The first caller stores the dispatch promise before awaiting it. A racy registry would count api_calls > 1.
    const requestShared = () => {
      if (registry.inflight == null) {
        registry.apiCalls += 1;
        registry.inflight = dispatchOpenRouter(spec);
      }
      return registry.inflight;
    };
    const callers = [];
    for (let index = 0; index < SINGLEFLIGHT_CALLERS; index += 1) {
      const delayMs = index;
      callers.push((async () => {
        await new Promise((resolve) => {
          setTimeout(resolve, delayMs);
        });
        return requestShared();
      })());
    }
    const results = await Promise.all(callers);
    const allSame = results.length === SINGLEFLIGHT_CALLERS && results.every((item) => item === results[0]);
    const record = journalResult(cell, results[0], {
      image_sha256: built.imageSha256,
      byte_identical: built.byteIdentical,
      image_diagnosis: built.imageDiagnosis,
      api_calls: registry.apiCalls,
      callers: SINGLEFLIGHT_CALLERS,
      all_same_result: allSame,
    });
    return commit(record, cell);
  }

  const diagnostic = cells.find((cell) => cell.diagnostic_only);
  // * 429 and transport failures (no HTTP status) are retried. Any other recorded HTTP status closes the diagnostic.
  const diagnosticSettled = rows.some((row) => row.event === 'result'
    && row.cell_id === DIAGNOSTIC_CELL
    && Number.isInteger(row.http_status)
    && row.http_status !== 429);
  if (diagnostic && !diagnosticSettled) {
    const stop = await runOne(diagnostic);
    if (stop) return;
  }

  /**
   * @param {object} cell
   * @returns {number|null}
   */
  function dueAt(cell) {
    if (cell.due_offset_ms == null || cell.depends_on == null) return null;
    const stamp = warmedAt.get(cell.depends_on);
    if (stamp == null) return null;
    return stamp + cell.due_offset_ms;
  }

  /**
   * @param {object} cell
   * @returns {boolean}
   */
  function open(cell) {
    return !done.has(cell.cell_id) && !attempted.has(cell.cell_id);
  }

  /**
   * @param {string} cellId
   * @returns {string}
   */
  function baseCellId(cellId) {
    const mark = cellId.lastIndexOf('#');
    return mark < 0 ? cellId : cellId.slice(0, mark);
  }

  /**
   * @param {string} baseProbeId
   * @returns {boolean}
   */
  function probeCovered(baseProbeId) {
    if (done.has(baseProbeId)) return true;
    for (const id of done) {
      if (typeof id === 'string' && id.startsWith(`${baseProbeId}#`)) return true;
    }
    return false;
  }

  /**
   * @param {string} baseWarmId
   * @returns {number}
   */
  function maxGeneration(baseWarmId) {
    let max = 0;
    const take = (id) => {
      if (typeof id !== 'string' || !id.startsWith(`${baseWarmId}#`)) return;
      const generation = Number(id.slice(baseWarmId.length + 1));
      if (Number.isInteger(generation)) max = Math.max(max, generation);
    };
    for (const cell of cells) take(cell.cell_id);
    for (const row of rows) take(row.cell_id);
    return max;
  }

  /**
   * @param {object} probe
   * @returns {void}
   */
  function rewarmLateProbe(probe) {
    const baseProbeId = baseCellId(probe.cell_id);
    const baseWarmId = baseCellId(probe.depends_on);
    const warmTemplate = cells.find((cell) => cell.cell_id === baseWarmId);
    const probeTemplate = cells.find((cell) => cell.cell_id === baseProbeId) ?? probe;
    if (!warmTemplate) {
      attempted.add(probe.cell_id);
      return;
    }
    const generation = maxGeneration(baseWarmId) + 1;
    const warmId = `${baseWarmId}#${generation}`;
    const probeId = `${baseProbeId}#${generation}`;
    if (!cells.some((cell) => cell.cell_id === warmId)) {
      cells.push({
        ...warmTemplate,
        cell_id: warmId,
        generation,
        warm_sweep: true,
        depends_on: null,
      });
    }
    if (!cells.some((cell) => cell.cell_id === probeId)) {
      cells.push({
        ...probeTemplate,
        cell_id: probeId,
        depends_on: warmId,
        generation,
        byte_identical_to: probeTemplate.byte_identical_to ? warmId : null,
      });
    }
    attempted.add(probe.cell_id);
    console.log(`rewarm ${baseProbeId} generation ${generation}`);
  }

  // * A resumed generation whose warm is still inside the grace window is probed. A late one is left for re-warm.
  for (const row of rows) {
    if (row.phase !== 'warm' || row.ok !== true || typeof row.cell_id !== 'string' || !row.cell_id.includes('#')) continue;
    const generation = Number(row.cell_id.slice(row.cell_id.lastIndexOf('#') + 1));
    if (!Number.isInteger(generation) || typeof row.at !== 'number') continue;
    const baseWarmId = baseCellId(row.cell_id);
    const baseProbeId = baseWarmId.endsWith('-warm') ? `${baseWarmId.slice(0, -'-warm'.length)}-probe` : null;
    if (baseProbeId == null || probeCovered(baseProbeId)) continue;
    const probeId = `${baseProbeId}#${generation}`;
    if (cells.some((cell) => cell.cell_id === probeId)) continue;
    const template = cells.find((cell) => cell.cell_id === baseProbeId);
    if (!template || template.due_offset_ms == null) continue;
    if (Date.now() > row.at + template.due_offset_ms + (PROBE_GRACE_S * 1000)) continue;
    cells.push({
      ...template,
      cell_id: probeId,
      depends_on: row.cell_id,
      generation,
      byte_identical_to: template.byte_identical_to ? row.cell_id : null,
    });
    warmedAt.set(row.cell_id, row.at);
  }

  while (formatStop === false) {
    const due = cells
      .filter((cell) => cell.due_offset_ms != null && open(cell))
      .map((cell) => ({ cell, at: dueAt(cell) }))
      .filter((item) => item.at != null && Date.now() >= item.at)
      .sort((left, right) => left.at - right.at);
    if (due.length > 0) {
      const next = due[0].cell;
      if (next.series === 'ttl' && next.phase === 'probe' && probeCovered(baseCellId(next.cell_id))) {
        attempted.add(next.cell_id);
        continue;
      }
      // * A probe already past delay+90s is not sent. A new warm generation starts the clock again.
      if (next.series === 'ttl' && next.phase === 'probe' && Date.now() > due[0].at + (PROBE_GRACE_S * 1000)) {
        rewarmLateProbe(next);
        continue;
      }
      if (await runOne(next)) return;
      continue;
    }
    const warm = cells.find((cell) => cell.warm_sweep && open(cell));
    const nextDue = cells
      .map((cell) => dueAt(cell))
      .filter((stamp) => stamp != null && stamp > Date.now());
    const gap = nextDue.length === 0 ? null : Math.min(...nextDue) - Date.now();
    // * Do not start a warm when a probe is already inside the 90s grace window.
    if (warm && gap != null && gap <= SHORT_CLEARANCE_MS) {
      await new Promise((resolve) => {
        setTimeout(resolve, Math.min(SCHEDULER_TICK_MS, Math.max(1, gap)));
      });
      continue;
    }
    if (warm) {
      if (await runOne(warm)) return;
      continue;
    }
    const heavyBlocked = cells.some((cell) => {
      if ((cell.series !== 'ttl' && cell.series !== 'keep-warm') || cell.due_offset_ms == null || !open(cell)) return false;
      const warmId = cell.depends_on;
      if (typeof warmId !== 'string') return false;
      if (done.has(warmId) || warmedAt.has(warmId)) return true;
      return !attempted.has(warmId);
    });
    const other = cells.find((cell) => {
      if (!open(cell) || cell.prelude || cell.warm_sweep || cell.due_offset_ms != null) return false;
      if (cell.series === 'stampede') {
        const first = cells.find((item) => item.series === 'stampede' && open(item));
        if (!first || cell.cell_id !== first.cell_id) return false;
      }
      // * Partial pages and the stampede wait until every TTL and keep-warm probe has been sent or abandoned.
      if (cell.heavy && heavyBlocked) return false;
      if (cell.depends_on && !done.has(cell.depends_on)) return false;
      // * Light segment and invalidation cells can run while a later probe is still more than 90s away.
      return gap == null || gap > SHORT_CLEARANCE_MS;
    });
    if (other) {
      let stop = false;
      try {
        if (other.series === 'stampede') stop = await runStampede();
        else if (other.series === 'singleflight') stop = await runSingleflight(other);
        else stop = await runOne(other);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!isBudgetStop(message)) throw error;
        console.error('STOP daily_soft_stop_reached');
        return;
      }
      if (stop) return;
      continue;
    }
    if (gap == null) break;
    await new Promise((resolve) => {
      setTimeout(resolve, Math.min(SCHEDULER_TICK_MS, Math.max(1, gap)));
    });
  }
}

/**
 * @param {string[]} argv
 * @returns {'dry-run'|'live'|'report'|'help'}
 */
function parseMode(argv) {
  if (argv.length === 0 || argv.includes('--help')) return 'help';
  const known = new Set(['--dry-run', '--live', '--report', '--help']);
  const unknown = argv.filter((arg) => !known.has(arg));
  if (unknown.length > 0) throw new Error(`unknown argument ${unknown.join(', ')}`);
  const modes = ['dry-run', 'live', 'report'].filter((mode) => argv.includes(`--${mode}`));
  if (modes.length !== 1) throw new Error('pass exactly one of --dry-run, --live, or --report');
  return /** @type {'dry-run'|'live'|'report'} */ (modes[0]);
}

/**
 * @returns {void}
 */
function printHelp() {
  console.log([
    'Usage: node w1-cache.mjs --dry-run|--live|--report',
    '--dry-run  Print plan counts and the timed schedule. No API call and no journal write.',
    '--live     Run the cache series. Warm TTL prefixes first, then probe on the delay schedule.',
    '--report   Read raw-w1-3.jsonl and print the TTL table, invalidation map, and gate.',
  ].join('\n'));
}

/**
 * @returns {Promise<void>}
 */
async function main() {
  const mode = parseMode(process.argv.slice(2));
  if (mode === 'help') {
    printHelp();
    return;
  }
  if (mode === 'dry-run') {
    selfCheck();
    console.log(formatDryRun(buildPlan()));
    return;
  }
  if (mode === 'report') {
    const filePath = journalPath();
    const records = existsSync(filePath) ? createJournal(filePath).readAll() : [];
    console.log(formatReport(summarize(records)));
    return;
  }
  await runLive();
}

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
