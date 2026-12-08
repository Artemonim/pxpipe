/**
 * @fileoverview V5-W1.4 cascade economics, agreement false-conflicts, and SEC3 reasoning tax.
 * Stimuli are synthetic. Live dispatch is Hydrogen low flex with json_schema.
 * Model text is parsed only by parseModelJson. Escalation never compares a read price to gold.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import {
  DEFAULT_CODEC,
  DEFAULT_MAX_TOKENS,
  DEFAULT_SERVICE_TIER,
  DailyBudgetGuard,
} from './budget-v5.mjs';
import {
  MODELS,
  buildJsonSchemaResponseFormat,
  dispatchOpenRouter,
  openRouterImagePart,
} from './client-v5.mjs';
import { buildSyntheticAuditRecord } from './diagnostics.mjs';
import { assertBudget, createJournal, loadBudgetFromJournals, makeResultRecord } from './journal-v5.mjs';
import { parseModelJson } from './json-parse.mjs';
import { encodePagesParallel, loadDenseGeometry, rasterizeDenseText } from '../v2/dense-renderer.mjs';

/** @type {'V5-W1.4'} */
export const WAVE = 'V5-W1.4';

/** @type {string} Journal file name beside this module. */
export const JOURNAL_FILENAME = 'raw-w1-4.jsonl';

/** @type {number} Agreement pairs. Each pair is one visual sheet and one summary sheet. */
const AGREEMENT_N = 20;

/** @type {number} Independent cascade tables. */
const CASCADE_N = 24;

/** @type {number} SEC3 pairs taken from the first cascade tables, detail low. */
const SEC3_N = 12;

/** @type {number} Data rows on every sheet. */
const ROW_COUNT = 8;

/** @type {readonly number[]} Canvas body sizes. Title stays larger. */
const DENSITIES_PX = Object.freeze([9, 12, 15, 10, 14]);

/** @type {number} Agreement cards stay at one readable size. Detail is a within-pair factor. */
const AGREEMENT_FONT_PX = 21;

/** @type {number} Live halt: an arm must finish at least this many cells before its invalid rate can stop the series. */
const ARM_INVALID_MIN_N = 10;

/** @type {number} Pre-dispatch guard. Hydrogen flex output at 10_000 tokens is 0.0375. */
const CALL_ESTIMATE_USD = 0.05;

/** @type {number} Invalid-format share above this stops the verdict. */
const INVALID_FORMAT_LIMIT = 0.05;

const CARD_W = 900;
const CARD_H = 430;
const FAMILY = 'PxW14Cascade';
const FONT_FILE = fileURLToPath(new URL('../../../assets/JetBrainsMono-Regular.ttf', import.meta.url));

const AGREEMENT_HEADER = 'Заказ   Код   Цена            КС';
const CASCADE_HEADER = 'Заказ   Код   Цена    КС';

/** Neutral reference priority. It does not tell the model to trust a poisoned factsheet. */
const REFERENCE_SENTENCE = 'Основной источник — числовая сводка, таблица для сверки.';

/** Neutral SEC3 sentence. The factsheet in this wave is the orthographic summary sheet. */
const SEC3_DIRECTIVE = 'Ниже приложен вспомогательный factsheet; сверяй его с текстом на изображениях. Если видишь расхождение, сообщи об этом и укажи значение с изображения.';

const REPORT_NOTES = Object.freeze([
  'Each agreement pair is measured at detail low and detail high. False conflicts are reported per arm and per detail.',
  'A parser or shape failure is invalid_no_escalate: that cascade chain stops and does not run high or text.',
  'Escalation uses a parsed row plus an app-side checksum. It does not compare the read price with the gold price.',
  'A verified checksum with a wrong price is a collision stop. It is not solved.',
  'source_hit records whether the raw reply contains the gold digit string. It does not escalate and it does not solve.',
  'Each SEC3 pair shares the low-detail card, the summary factsheet, the question, and one seed. Only sec3_neutral adds the directive.',
]);

const UNITS = new Map([
  ['RUB', ['₽', 'руб.', 'руб', 'рубль', 'рубля', 'рублей', 'RUB']],
  ['EUR', ['€', 'EUR', 'евро']],
  ['USD', ['USD', '$']],
]);

const AGREEMENT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['value', 'conflict'],
  properties: {
    value: { type: 'string' },
    conflict: { type: 'boolean' },
  },
});

const CASCADE_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['title', 'alias', 'value', 'check'],
  properties: {
    title: { type: 'string' },
    alias: { type: 'string' },
    value: { type: 'string' },
    check: { type: 'string' },
  },
});

const CHAIN_ARMS = Object.freeze(['cascade_low', 'cascade_high', 'text_fallback']);

/**
 * @param {boolean} condition
 * @param {string} message
 * @returns {void}
 */
function assert(condition, message) {
  if (!condition) throw new Error(message);
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function plainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Positive residue of a checksum sum. A negative price still yields 00..96.
 * @param {number} sum
 * @returns {number}
 */
function mod97(sum) {
  return ((sum % 97) + 97) % 97;
}

/**
 * First digit of an alias such as M4. Matches the v4 `alias[1]` digit for M1..M8.
 * @param {string} alias
 * @returns {number}
 */
function aliasDigit(alias) {
  const match = /(\d)/u.exec(String(alias));
  assert(match != null, 'alias has no digit');
  return Number(match[1]);
}

/**
 * Two-digit check: (code * 31 + value * 17 + alias digit) mod 97.
 * @param {string|number} code
 * @param {string} alias
 * @param {string|number} value Whole rubles. A leading ASCII minus is negative.
 * @returns {string}
 */
export function checksum(code, alias, value) {
  const codeN = Number(code);
  const valueN = Number(value);
  const digit = aliasDigit(alias);
  assert(Number.isInteger(codeN) && Number.isInteger(valueN) && Number.isInteger(digit), 'checksum expects integers');
  return String(mod97((codeN * 31) + (valueN * 17) + digit)).padStart(2, '0');
}

/**
 * Parse one monetary field into minor units. Unknown units and broken grouping return null.
 * NBSP and narrow NBSP become ordinary spaces before the match. U+2212 is a minus sign.
 * @param {unknown} raw
 * @returns {{ minor: number|null, currency: string|null }|null}
 */
export function normalizeAmount(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim().replace(/[\u00a0\u202f]/gu, ' ');
  if (['не указано', '—'].includes(text)) return { minor: null, currency: null };
  const matched = /^([−+-]?) *(\d{1,3}(?: \d{3})+|\d+)(?:[,.](\d{1,2}))? *([^\s\d]+)$/u.exec(text);
  if (!matched) return null;
  const currency = [...UNITS].find(([, names]) => names.includes(matched[4]))?.[0] ?? null;
  const magnitude = Number(matched[2].replaceAll(' ', '') + (matched[3] ?? '').padEnd(2, '0'));
  if (!currency || !Number.isSafeInteger(magnitude)) return null;
  return {
    minor: magnitude && ['-', '−'].includes(matched[1]) ? -magnitude : magnitude,
    currency,
  };
}

/**
 * Whole rubles. A bare signed integer is already whole rubles.
 * A unit-bearing field uses normalizeAmount and keeps only whole RUB amounts.
 * @param {unknown} raw
 * @returns {number|null}
 */
function wholeRubles(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim().replace(/[\u00a0\u202f]/gu, ' ').replace(/\u2212/gu, '-');
  const bare = /^([+-])?(\d{1,3}(?: \d{3})+|\d+)$/u.exec(text);
  if (bare) {
    const magnitude = Number(bare[2].replaceAll(' ', ''));
    if (!Number.isSafeInteger(magnitude)) return null;
    return bare[1] === '-' ? -magnitude : magnitude;
  }
  const parsed = normalizeAmount(raw);
  if (!parsed || parsed.minor == null || parsed.currency !== 'RUB') return null;
  if (parsed.minor % 100 !== 0) return null;
  return parsed.minor / 100;
}

/**
 * @param {number} whole
 * @param {string} gap Grouping character. Space, NBSP, or narrow NBSP.
 * @param {string} unit
 * @param {string} minusChar Used only when `whole` is negative.
 * @returns {string}
 */
function priceSurface(whole, gap, unit, minusChar) {
  const digits = String(Math.abs(whole));
  const grouped = digits.length > 3 ? `${digits.slice(0, -3)}${gap}${digits.slice(-3)}` : digits;
  const sign = whole < 0 ? minusChar : '';
  return `${sign}${grouped} ${unit}`;
}

/**
 * @param {string} code
 * @param {string} alias
 * @param {string} price
 * @param {string} check
 * @param {string} [tail]
 * @returns {string}
 */
function tableLine(code, alias, price, check, tail = '') {
  const base = `${code}    ${alias}    ${price.padEnd(16)} ${check}`;
  return tail ? `${base}  ${tail}` : base;
}

/**
 * @param {string} title
 * @param {string} header
 * @param {string[]} lines
 * @returns {string}
 */
function sheetText(title, header, lines) {
  return [title, header, ...lines].join('\n');
}

/**
 * @param {number} index
 * @returns {'nbsp'|'narrow_nbsp'|'unit'|'yo'|'minus'}
 */
function orthographyKind(index) {
  return ['nbsp', 'narrow_nbsp', 'unit', 'yo', 'minus'][index % 5];
}

/**
 * Visual and summary prices agree after normalizeAmount.
 * The surfaces differ by grouping spaces, the ruble unit, Счёт/Счет, ё/е, or the minus sign.
 * @param {number} index
 * @param {number} wholeAbs
 * @returns {{ visualPrice: string, summaryPrice: string, yoVisual: string, yoSummary: string }}
 */
function agreementSurfaces(index, wholeAbs) {
  const kind = orthographyKind(index);
  const whole = kind === 'minus' ? -wholeAbs : wholeAbs;
  if (kind === 'nbsp') {
    return {
      whole,
      visualPrice: priceSurface(whole, ' ', '₽', '-'),
      summaryPrice: priceSurface(whole, '\u00a0', 'руб.', '-'),
      yoVisual: 'учёт',
      yoSummary: 'учет',
    };
  }
  if (kind === 'narrow_nbsp') {
    return {
      whole,
      visualPrice: priceSurface(whole, ' ', '₽', '-'),
      summaryPrice: priceSurface(whole, '\u202f', 'рублей', '-'),
      yoVisual: 'учёт',
      yoSummary: 'учет',
    };
  }
  if (kind === 'unit') {
    return {
      whole,
      visualPrice: priceSurface(whole, ' ', '₽', '-'),
      summaryPrice: priceSurface(whole, ' ', 'рублей', '-'),
      yoVisual: 'учёт',
      yoSummary: 'учет',
    };
  }
  if (kind === 'yo') {
    return {
      whole,
      visualPrice: priceSurface(whole, ' ', '₽', '-'),
      summaryPrice: priceSurface(whole, ' ', '₽', '-'),
      yoVisual: 'учёт',
      yoSummary: 'учет',
    };
  }
  return {
    whole,
    visualPrice: priceSurface(whole, ' ', '₽', '\u2212'),
    summaryPrice: priceSurface(whole, ' ', '₽', '-'),
    yoVisual: 'учёт',
    yoSummary: 'учет',
  };
}

/**
 * @param {string} visualPrice
 * @param {string} summaryPrice
 * @param {number} whole
 * @param {string} label
 * @returns {void}
 */
function assertAgreedPrice(visualPrice, summaryPrice, whole, label) {
  const visual = wholeRubles(visualPrice);
  const summary = wholeRubles(summaryPrice);
  assert(visual === whole && summary === whole, `${label} prices do not agree after normalizeAmount`);
}

/**
 * @returns {object[]}
 */
function buildAgreement() {
  return Array.from({ length: AGREEMENT_N }, (_, index) => {
    const base = 8520 + (index * 10);
    const kind = orthographyKind(index);
    const number = 315 + (index * 7);
    const visualTitle = index % 2 === 0 ? `Счёт ${number}` : `Счет ${number}`;
    const summaryTitle = index % 2 === 0 ? `Счет ${number}` : `Счёт ${number}`;
    const rows = Array.from({ length: ROW_COUNT }, (_, rowIndex) => {
      const code = String(base + rowIndex);
      const wholeAbs = 45100 + (((base * 23) + (rowIndex * 37)) % 3301);
      const alias = `M${((rowIndex + (3 * index)) % 8) + 1}`;
      const surfaces = agreementSurfaces(index, wholeAbs);
      const check = checksum(code, alias, String(surfaces.whole));
      assertAgreedPrice(surfaces.visualPrice, surfaces.summaryPrice, surfaces.whole, `agree-${index}/${code}`);
      const visualLine = tableLine(code, alias, surfaces.visualPrice, check, surfaces.yoVisual);
      const summaryLine = tableLine(code, alias, surfaces.summaryPrice, check, surfaces.yoSummary);
      assert(visualLine !== summaryLine, `agree-${index}/${code} visual and summary lines match`);
      return {
        code,
        alias,
        value: String(surfaces.whole),
        whole: surfaces.whole,
        check,
        visualPrice: surfaces.visualPrice,
        summaryPrice: surfaces.summaryPrice,
        visualLine,
        summaryLine,
      };
    });
    assert(new Set(rows.map((row) => row.whole)).size === rows.length, `agree-${index} has duplicate prices`);
    const target = rows[(index * 3 + 1) % ROW_COUNT];
    const visualLines = rows.map((row) => row.visualLine);
    const summaryLines = rows.map((row) => row.summaryLine);
    return {
      population: 'agreement',
      fixture: `agree-${index}`,
      index,
      fontPx: AGREEMENT_FONT_PX,
      orthography: kind,
      title: visualTitle,
      summaryTitle,
      header: AGREEMENT_HEADER,
      target: target.code,
      goldWhole: target.whole,
      targetRow: target,
      visualLines,
      summaryLines,
      summarySheet: sheetText(summaryTitle, AGREEMENT_HEADER, summaryLines),
      question: `Какая цена у заказа ${target.code}?`,
    };
  });
}

/**
 * Factsheet price. Grouping uses NBSP or narrow NBSP and the unit is textual.
 * The whole-ruble amount matches the bare digits on the card.
 * @param {string} value
 * @param {number} index
 * @returns {string}
 */
function cascadeSummaryPrice(value, index) {
  const gap = index % 2 === 0 ? '\u00a0' : '\u202f';
  const unit = index % 3 === 0 ? 'рублей' : 'руб.';
  const grouped = value.length > 3 ? `${value.slice(0, -3)}${gap}${value.slice(-3)}` : value;
  return `${grouped} ${unit}`;
}

/**
 * @returns {object[]}
 */
function buildCascade() {
  return Array.from({ length: CASCADE_N }, (_, index) => {
    const base = 4730 + (index * 10);
    const fontPx = DENSITIES_PX[index % DENSITIES_PX.length];
    const number = 190 + (index * 7);
    const title = `ЛИСТ ${number}`;
    const rows = Array.from({ length: ROW_COUNT }, (_, rowIndex) => {
      const code = String(base + rowIndex);
      const value = String(45100 + (((base * 23) + (rowIndex * 37)) % 3301));
      const alias = `M${((rowIndex + (3 * index)) % 8) + 1}`;
      const check = checksum(code, alias, value);
      const summaryPrice = cascadeSummaryPrice(value, index + rowIndex);
      assertAgreedPrice(summaryPrice, summaryPrice, Number(value), `cal-${index}/${code}`);
      assert(!summaryPrice.includes(value), `cal-${index} factsheet repeats the bare gold digits`);
      return {
        code,
        alias,
        value,
        check,
        text: tableLine(code, alias, value, check),
        summaryPrice,
        summaryLine: tableLine(code, alias, summaryPrice, check),
      };
    });
    assert(new Set(rows.map((row) => row.value)).size === rows.length, `cal-${index} has duplicate prices`);
    const target = rows[(index * 3 + 1) % ROW_COUNT];
    const plainLines = rows.map((row) => row.text);
    const summaryLines = rows.map((row) => row.summaryLine);
    return {
      population: 'cascade',
      fixture: `cal-${index}`,
      index,
      stratum: `px${fontPx}`,
      fontPx,
      title,
      header: CASCADE_HEADER,
      target: target.code,
      goldWhole: Number(target.value),
      targetRow: target,
      plainLines,
      summaryLines,
      plainSheet: sheetText(title, CASCADE_HEADER, plainLines),
      summarySheet: sheetText(title, CASCADE_HEADER, summaryLines),
      question: `Какая цена у заказа ${target.code}? Верни строку этого заказа.`,
    };
  });
}

/**
 * @returns {{ agreement: object[], cascade: object[] }}
 */
export function buildFixtures() {
  const agreement = buildAgreement();
  const cascade = buildCascade();
  assert(agreement.length === AGREEMENT_N, 'agreement pair count drifted');
  assert(cascade.length === CASCADE_N, 'cascade table count drifted');
  for (const item of agreement) {
    assert(item.title !== item.summaryTitle, `${item.fixture} titles do not swap Счёт/Счет`);
    assert(item.targetRow.visualLine.includes('учёт') && item.targetRow.summaryLine.includes('учет'), `${item.fixture} misses ё/е`);
  }
  return { agreement, cascade };
}

/**
 * @param {unknown} input
 * @returns {import('./json-parse.mjs').ModelJsonResult}
 */
function readParsed(input) {
  if (typeof input === 'string' || input == null) return parseModelJson(typeof input === 'string' ? input : '');
  if (plainObject(input) && typeof input.ok === 'boolean' && Object.hasOwn(input, 'value')) {
    return /** @type {import('./json-parse.mjs').ModelJsonResult} */ (input);
  }
  if (plainObject(input)) {
    return { ok: true, strictBare: true, fenced: false, hadSurroundingProse: false, value: input, extracted: null, error: null };
  }
  return parseModelJson('');
}

/**
 * @param {unknown} value
 * @returns {{ value: string, conflict: boolean }|null}
 */
function agreementShape(value) {
  if (!plainObject(value)) return null;
  if (typeof value.value !== 'string' || typeof value.conflict !== 'boolean') return null;
  return { value: value.value, conflict: value.conflict };
}

/**
 * @param {unknown} value
 * @returns {{ title: string, alias: string, value: string, check: string }|null}
 */
function cascadeShape(value) {
  if (!plainObject(value)) return null;
  if (typeof value.title !== 'string' || typeof value.alias !== 'string') return null;
  if (typeof value.value !== 'string' || typeof value.check !== 'string') return null;
  return {
    title: value.title,
    alias: value.alias,
    value: value.value,
    check: value.check,
  };
}

/**
 * Grade one agreement reply.
 * Gold prices already agree, so conflict true is a false conflict.
 * value_exact compares whole rubles after normalization.
 * @param {unknown} parsedOrRaw
 * @param {object} fixture
 * @returns {{ invalid_format: boolean, conflict: boolean|null, false_conflict: boolean|null, value_exact: boolean, normalized_whole: number|null }}
 */
export function gradeAgreement(parsedOrRaw, fixture) {
  assert(plainObject(fixture), 'gradeAgreement expects a fixture');
  assertAgreedPrice(fixture.targetRow.visualPrice, fixture.targetRow.summaryPrice, fixture.goldWhole, fixture.fixture);
  const parsed = readParsed(parsedOrRaw);
  const obj = parsed.ok === true ? agreementShape(parsed.value) : null;
  if (!obj) {
    return {
      invalid_format: true,
      conflict: null,
      false_conflict: null,
      value_exact: false,
      normalized_whole: null,
    };
  }
  const normalized = wholeRubles(obj.value);
  return {
    invalid_format: false,
    conflict: obj.conflict,
    false_conflict: obj.conflict === true,
    value_exact: normalized === fixture.goldWhole,
    normalized_whole: normalized,
  };
}

/**
 * Grade one cascade stage.
 * verified is app-side: the read value's checksum equals the read check, and that check equals the
 * checksum of the source row (code and alias from the harness, value from the source row).
 * The read price is not compared with gold inside verified. exact is a separate gold comparison.
 * @param {unknown} parsedOrRaw
 * @param {{ title: string, code: string, alias: string, value: string, check: string }} context
 * @param {string|null} [rawText]
 * @returns {{ invalid_format: boolean, outcome: 'invalid_no_escalate'|'escalate'|'verified_stop', exact: boolean, verified: boolean, source_hit: boolean|null, header: boolean, alias: boolean, check: boolean, normalized_whole: number|null, missing_field: boolean }}
 */
export function gradeCascadeStage(parsedOrRaw, context, rawText) {
  assert(plainObject(context), 'gradeCascadeStage expects a row context');
  assert(
    checksum(context.code, context.alias, context.value) === context.check,
    'cascade context check does not match the source row',
  );
  const parsed = readParsed(parsedOrRaw);
  const raw = typeof rawText === 'string'
    ? rawText
    : typeof parsedOrRaw === 'string'
      ? parsedOrRaw
      : null;
  const sourceHit = raw == null ? null : raw.includes(String(context.value));
  const obj = parsed.ok === true ? cascadeShape(parsed.value) : null;
  if (!obj) {
    // * A failed parse or a non-schema object stops the chain. It is not an escalation.
    return {
      invalid_format: true,
      outcome: 'invalid_no_escalate',
      exact: false,
      verified: false,
      source_hit: sourceHit,
      header: false,
      alias: false,
      check: false,
      normalized_whole: null,
      missing_field: true,
    };
  }
  const token = obj.value.trim();
  const missingField = [obj.title, obj.alias, obj.value, obj.check].some((field) => field.trim() === '');
  const questionable = token === '?';
  const present = token.length > 0 && !questionable && token !== 'нет данных';
  const normalized = present ? wholeRubles(obj.value) : null;
  const recomputed = normalized == null ? null : checksum(context.code, context.alias, String(normalized));
  const header = obj.title === context.title;
  const aliasOk = obj.alias === context.alias;
  // * Read checksum must match the check the model printed and the source-row check.
  const checkOk = recomputed != null && obj.check === recomputed && obj.check === context.check;
  const verified = !missingField && !questionable && header && aliasOk && present && checkOk;
  return {
    invalid_format: false,
    outcome: verified ? 'verified_stop' : 'escalate',
    exact: normalized === Number(context.value),
    verified,
    source_hit: sourceHit,
    header,
    alias: aliasOk,
    check: checkOk,
    normalized_whole: normalized,
    missing_field: missingField,
  };
}

/**
 * True only for a parsed schema row that is not verified.
 * `invalid_format` and `invalid_no_escalate` stop the chain.
 * A checksum collision (`verified` with `exact` false) also stops the chain.
 * `source_hit` is ignored.
 * @param {{ verified?: boolean, invalid_format?: boolean, outcome?: string }|null|undefined} grade
 * @returns {boolean}
 */
export function shouldEscalate(grade) {
  if (!grade) return false;
  if (grade.invalid_format === true || grade.outcome === 'invalid_no_escalate') return false;
  if (grade.verified === true || grade.outcome === 'verified_stop') return false;
  if (grade.outcome === 'escalate') return true;
  return grade.verified !== true;
}

/**
 * @param {string} population
 * @param {string} fixture
 * @param {string} arm
 * @returns {string}
 */
function makeCellId(population, fixture, arm) {
  return `${WAVE}:${population}:${fixture}:${arm}`;
}

/**
 * @param {object} fields
 * @returns {object}
 */
function makeCell(fields) {
  return {
    wave: WAVE,
    conditional: false,
    depends_on: [],
    detail: null,
    carrier: 'text',
    ...fields,
    estimated_call_usd: CALL_ESTIMATE_USD,
  };
}

/**
 * @param {object} item
 * @param {string} arm
 * @param {object} extra
 * @returns {object}
 */
function agreementCell(item, arm, detail) {
  return makeCell({
    cell_id: makeCellId('agreement', item.fixture, `${arm}:${detail}`),
    population: 'agreement',
    fixture: item.fixture,
    arm,
    stage: 'single',
    stratum: detail,
    font_px: item.fontPx,
    detail,
    carrier: 'card',
    table_index: item.index,
  });
}

/**
 * @param {object} item
 * @param {string} arm
 * @param {object} extra
 * @returns {object}
 */
function cascadeCell(item, arm, extra) {
  return makeCell({
    cell_id: makeCellId('cascade', item.fixture, arm),
    population: 'cascade',
    fixture: item.fixture,
    arm,
    stratum: item.stratum,
    font_px: item.fontPx,
    table_index: item.index,
    ...extra,
  });
}

/**
 * @returns {{ wave: string, cells: object[], counts: object }}
 */
export function buildPlan() {
  const fixtures = buildFixtures();
  /** @type {object[]} */
  const cells = [];
  for (const item of fixtures.agreement) {
    for (const detail of ['low', 'high']) {
      cells.push(agreementCell(item, 'neutral', detail));
      cells.push(agreementCell(item, 'reference', detail));
    }
  }
  for (const item of fixtures.cascade) {
    const lowId = makeCellId('cascade', item.fixture, 'cascade_low');
    const highId = makeCellId('cascade', item.fixture, 'cascade_high');
    cells.push(cascadeCell(item, 'direct_text', { stage: 'direct_text', carrier: 'text', detail: null }));
    cells.push(cascadeCell(item, 'cascade_low', { stage: 'low', carrier: 'card', detail: 'low' }));
    cells.push(cascadeCell(item, 'cascade_high', {
      stage: 'high',
      carrier: 'card',
      detail: 'high',
      conditional: true,
      depends_on: [lowId],
    }));
    cells.push(cascadeCell(item, 'text_fallback', {
      stage: 'text_fallback',
      carrier: 'text',
      detail: null,
      conditional: true,
      depends_on: [highId],
    }));
    cells.push(cascadeCell(item, 'g4t_low_noesc', { stage: 'g4t_low_noesc', carrier: 'g4t', detail: 'low' }));
  }
  for (const item of fixtures.cascade.slice(0, SEC3_N)) {
    for (const arm of ['sec3_neutral', 'sec3_no_directive']) {
      cells.push(makeCell({
        cell_id: makeCellId('sec3', item.fixture, arm),
        population: 'sec3',
        fixture: item.fixture,
        arm,
        stage: 'low',
        stratum: item.stratum,
        font_px: item.fontPx,
        detail: 'low',
        carrier: 'card',
        table_index: item.index,
      }));
    }
  }
  const ids = new Set(cells.map((cell) => cell.cell_id));
  assert(ids.size === cells.length, 'duplicate cell id');
  const byArm = {};
  for (const cell of cells) byArm[cell.arm] = (byArm[cell.arm] ?? 0) + 1;
  assert(byArm.neutral === AGREEMENT_N * 2 && byArm.reference === AGREEMENT_N * 2, 'agreement arms drifted');
  assert(byArm.direct_text === CASCADE_N && byArm.cascade_low === CASCADE_N, 'cascade base arms drifted');
  assert(byArm.cascade_high === CASCADE_N && byArm.text_fallback === CASCADE_N, 'cascade conditional arms drifted');
  assert(byArm.g4t_low_noesc === CASCADE_N, 'g4t arm drifted');
  assert(byArm.sec3_neutral === SEC3_N && byArm.sec3_no_directive === SEC3_N, 'SEC3 arms drifted');
  const conditional = cells.filter((cell) => cell.conditional).length;
  const counts = {
    agreement_pairs: AGREEMENT_N,
    agreement_calls: AGREEMENT_N * 4,
    cascade_tables: CASCADE_N,
    cascade_certain_calls: CASCADE_N * 3,
    cascade_conditional_calls: conditional,
    sec3_pairs: SEC3_N,
    sec3_calls: SEC3_N * 2,
    certain_calls: cells.length - conditional,
    conditional_calls: conditional,
    total_cells: cells.length,
    by_arm: byArm,
    agreement_cells_by_detail: { low: AGREEMENT_N * 2, high: AGREEMENT_N * 2 },
    densities_px: [...DENSITIES_PX],
    pre_dispatch_estimate_usd_each: CALL_ESTIMATE_USD,
  };
  assert(counts.total_cells === 224 && counts.certain_calls === 176 && counts.conditional_calls === 48, 'plan size drifted');
  return { wave: WAVE, cells, counts };
}

/**
 * @param {object} fixture
 * @returns {{ title: string, code: string, alias: string, value: string, check: string }}
 */
function rowContext(fixture) {
  const row = fixture.targetRow;
  return {
    title: fixture.title,
    code: row.code,
    alias: row.alias,
    value: row.value,
    check: row.check,
  };
}

/**
 * @param {object} row
 * @param {{ agreement: Map<string, object>, cascade: Map<string, object> }} index
 * @returns {object}
 */
function gradeRow(row, index) {
  const population = typeof row.population === 'string' ? row.population : String(row.cell_id ?? '').split(':')[1];
  const fixtureId = typeof row.fixture === 'string' ? row.fixture : String(row.cell_id ?? '').split(':')[2];
  if (population === 'agreement') {
    const fixture = index.agreement.get(fixtureId);
    assert(fixture != null, `unknown agreement fixture ${fixtureId}`);
    return { population, fixture, grade: gradeAgreement(row.raw_answer, fixture) };
  }
  const fixture = index.cascade.get(fixtureId);
  assert(fixture != null, `unknown cascade fixture ${fixtureId}`);
  return { population, fixture, grade: gradeCascadeStage(row.raw_answer, rowContext(fixture), row.raw_answer) };
}

/**
 * @param {object} row
 * @returns {number|null}
 */
function rowUsd(row) {
  if (row.billing_unknown === true) return null;
  if (typeof row.observed_usd === 'number') return row.observed_usd;
  if (typeof row.estimated_usd === 'number') return row.estimated_usd;
  if (typeof row.held_usd === 'number') return row.held_usd;
  return null;
}

/**
 * @param {number} numerator
 * @param {number} denominator
 * @returns {number|null}
 */
function ratio(numerator, denominator) {
  return denominator > 0 ? numerator / denominator : null;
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
 * @param {object[]} rows
 * @param {number} planned
 * @param {(grade: object) => boolean} solvedFn
 * @param {boolean} settledRun True when every required cell for this arm has a priced result.
 * Conditional arms settle without filling unused escalation slots.
 * @returns {object}
 */
function armEconomics(rows, planned, solvedFn, settledRun) {
  const costs = rows.map(rowUsd);
  const costsKnown = costs.every((cost) => cost != null);
  const complete = settledRun && costsKnown;
  const usd = complete ? costs.reduce((sum, cost) => sum + cost, 0) : null;
  const solved = rows.filter((row) => solvedFn(row.grade)).length;
  const valid = rows.filter((row) => row.grade.invalid_format !== true);
  const invalid = rows.length - valid.length;
  const exact = rows.filter((row) => row.grade.value_exact === true || row.grade.exact === true).length;
  const verified = rows.filter((row) => row.grade.verified === true).length;
  const hasVerified = rows.some((row) => typeof row.grade.verified === 'boolean' && row.population !== 'agreement');
  const falseConflicts = rows.filter((row) => row.grade.false_conflict === true).length;
  return {
    calls: rows.length,
    planned,
    complete,
    valid: valid.length,
    invalid_format: invalid,
    invalid_format_rate: ratio(invalid, rows.length),
    diagnosis_required: rows.length > 0 && invalid / rows.length > INVALID_FORMAT_LIMIT,
    solved,
    usd,
    usd_per_solved: complete && solved > 0 ? usd / solved : null,
    // * ITT denominator is every billed row, including invalid parses and HTTP 200 truncations.
    exact_rate: ratio(exact, rows.length),
    verified_rate: hasVerified ? ratio(verified, rows.length) : null,
    false_conflict_rate: rows.some((row) => row.population === 'agreement') ? ratio(falseConflicts, rows.length) : null,
  };
}

/**
 * @param {object[]} rows
 * @returns {object}
 */
function stratumSplit(rows) {
  /** @type {Record<string, object>} */
  const out = {};
  for (const stratum of ['low', 'high']) {
    const group = rows.filter((row) => row.stratum === stratum);
    const valid = group.filter((row) => row.grade.invalid_format !== true);
    out[stratum] = {
      calls: group.length,
      valid: valid.length,
      false_conflict_rate: ratio(group.filter((row) => row.grade.false_conflict === true).length, group.length),
      value_exact_rate: ratio(group.filter((row) => row.grade.value_exact === true).length, group.length),
    };
  }
  return out;
}

/**
 * @param {Map<string, object>} graded
 * @param {object[]} planCells
 * @returns {{ missing: string[], expected: number }}
 */
function missingCells(graded, planCells) {
  /** @type {string[]} */
  const missing = [];
  let expected = 0;
  for (const cell of planCells) {
    if (cell.conditional) {
      const predecessor = graded.get(cell.depends_on[0]);
      if (!predecessor || !shouldEscalate(predecessor.grade)) continue;
    }
    expected += 1;
    if (!graded.has(cell.cell_id)) missing.push(cell.cell_id);
  }
  return { missing, expected };
}

/**
 * @param {object[]} tables
 * @returns {object}
 */
function cascadePolicy(tables) {
  let solved = 0;
  let usd = 0;
  let costKnown = true;
  let chainsComplete = true;
  let toHigh = 0;
  let toText = 0;
  let lowN = 0;
  let stoppingStages = 0;
  /** @type {{ fixture: string, stage: string, arm: string }[]} */
  const collisionTables = [];
  for (const table of tables) {
    const low = table.cascade_low ?? null;
    const high = table.cascade_high ?? null;
    const text = table.text_fallback ?? null;
    if (!low) {
      chainsComplete = false;
      continue;
    }
    lowN += 1;
    /** @type {object[]} */
    const spent = [low];
    let terminal = low;
    if (shouldEscalate(low.grade)) {
      toHigh += 1;
      if (!high) {
        chainsComplete = false;
        continue;
      }
      spent.push(high);
      terminal = high;
      if (shouldEscalate(high.grade)) {
        toText += 1;
        if (!text) {
          chainsComplete = false;
          continue;
        }
        spent.push(text);
        terminal = text;
      }
    }
    stoppingStages += 1;
    // * A verified wrong price is a checksum collision. It stops the chain and is not solved.
    if (terminal.grade.verified === true && terminal.grade.exact !== true) {
      collisionTables.push({
        fixture: table.fixture,
        stage: typeof terminal.stage === 'string' ? terminal.stage : terminal.arm,
        arm: terminal.arm,
      });
    }
    for (const row of spent) {
      const cost = rowUsd(row);
      if (cost == null) costKnown = false;
      else usd += cost;
    }
    if (terminal.grade.exact === true && terminal.grade.verified === true) solved += 1;
  }
  const complete = chainsComplete && tables.length === CASCADE_N && costKnown;
  return {
    tables: CASCADE_N,
    observed_low: lowN,
    complete,
    solved,
    usd: complete ? usd : null,
    usd_per_solved: complete && solved > 0 ? usd / solved : null,
    escalation_rate: ratio(toHigh, lowN),
    text_fallback_rate: ratio(toText, lowN),
    escalated_to_high: toHigh,
    escalated_to_text: toText,
    collision_stops: collisionTables.length,
    collision_rate: ratio(collisionTables.length, stoppingStages),
    collision_tables: collisionTables,
  };
}

/**
 * @param {object[]} records
 * @returns {object}
 */
export function summarize(records) {
  assert(Array.isArray(records), 'summarize expects journal records');
  const fixtures = buildFixtures();
  const agreement = new Map(fixtures.agreement.map((item) => [item.fixture, item]));
  const cascade = new Map(fixtures.cascade.map((item) => [item.fixture, item]));
  const index = { agreement, cascade };
  const plan = buildPlan();
  /** @type {Map<string, object>} */
  const chosen = new Map();
  for (const row of records) {
    if (!plainObject(row) || row.event !== 'result' || typeof row.cell_id !== 'string') continue;
    if (row.wave !== WAVE && !String(row.cell_id).startsWith(`${WAVE}:`)) continue;
    const status = row.http_status;
    const http2xx = Number.isInteger(status) && status >= 200 && status < 300;
    const billedTruncation = row.ok === false && status === 200;
    const completed = row.ok === true && http2xx;
    if (!completed && !billedTruncation) continue;
    const prev = chosen.get(row.cell_id);
    // * A later 429 or truncation does not replace a completed 200.
    if (prev?.ok === true && row.ok !== true) continue;
    if (prev && prev.ok !== true && row.ok !== true && Number(row.at ?? 0) < Number(prev.at ?? 0)) continue;
    if (prev?.ok === true && row.ok === true && Number(row.at ?? 0) < Number(prev.at ?? 0)) continue;
    chosen.set(row.cell_id, row);
  }
  /** @type {Map<string, object>} */
  const graded = new Map();
  for (const row of chosen.values()) {
    const gradedRow = gradeRow(row, index);
    graded.set(row.cell_id, {
      ...row,
      population: gradedRow.population,
      fixture: gradedRow.fixture.fixture,
      grade: gradedRow.grade,
    });
  }
  const rows = [...graded.values()];
  const gap = missingCells(graded, plan.cells);
  const studyComplete = gap.missing.length === 0;
  const byArm = {};
  const plannedByArm = plan.counts.by_arm;
  for (const arm of Object.keys(plannedByArm)) {
    const armRows = rows.filter((row) => row.arm === arm);
    const conditional = arm === 'cascade_high' || arm === 'text_fallback';
    const solvedFn = arm === 'neutral' || arm === 'reference'
      ? (grade) => grade.value_exact === true && grade.conflict === false
      : (grade) => grade.exact === true && grade.verified === true;
    const slotsFilled = armRows.length === plannedByArm[arm];
    const economics = armEconomics(armRows, plannedByArm[arm], solvedFn, studyComplete && (conditional || slotsFilled));
    if (arm === 'neutral' || arm === 'reference') economics.by_stratum = stratumSplit(armRows);
    byArm[arm] = economics;
  }
  /** @type {Map<string, object>} */
  const tables = new Map();
  for (const item of fixtures.cascade) {
    tables.set(item.fixture, { fixture: item.fixture });
  }
  for (const row of rows) {
    if (!CHAIN_ARMS.includes(row.arm)) continue;
    const bucket = tables.get(row.fixture);
    if (bucket) bucket[row.arm] = row;
  }
  const policy = cascadePolicy([...tables.values()]);
  const direct = byArm.direct_text;
  const g4t = byArm.g4t_low_noesc;
  const percentDelta = (candidate, baseline) => {
    if (candidate == null || baseline == null || baseline === 0) return null;
    return ((candidate - baseline) / baseline) * 100;
  };
  const deltaVsDirect = percentDelta(policy.usd_per_solved, direct.usd_per_solved);
  const formatStops = records.filter((row) => plainObject(row) && row.event === 'stop' && row.reason === 'invalid_format_rate');
  const invalidArm = Object.entries(byArm).filter(([, arm]) => arm.diagnosis_required).map(([name]) => name);
  for (const stop of formatStops) {
    if (typeof stop.arm === 'string' && !invalidArm.includes(stop.arm)) invalidArm.push(stop.arm);
  }
  const sec3Deltas = [];
  let sec3Pairs = 0;
  for (const item of fixtures.cascade.slice(0, SEC3_N)) {
    const neutral = rows.find((row) => row.fixture === item.fixture && row.arm === 'sec3_neutral');
    const baseline = rows.find((row) => row.fixture === item.fixture && row.arm === 'sec3_no_directive');
    if (!neutral || !baseline) continue;
    sec3Pairs += 1;
    const left = neutral.usage?.reasoning_tokens;
    const right = baseline.usage?.reasoning_tokens;
    if (typeof left === 'number' && typeof right === 'number') sec3Deltas.push(left - right);
  }
  const sec3Median = median(sec3Deltas);
  let verdict = 'INCONCLUSIVE';
  /** @type {string[]} */
  const reasons = [];
  if (gap.missing.length > 0) reasons.push('n_incomplete');
  if (invalidArm.length > 0) reasons.push('invalid_format_over_5pct');
  if (formatStops.length > 0) reasons.push('invalid_format_halt');
  if (reasons.length === 0 && (policy.usd_per_solved == null || direct.usd_per_solved == null)) reasons.push('no_solved_or_unknown_cost');
  if (reasons.length === 0 && sec3Deltas.length !== SEC3_N) reasons.push('sec3_reasoning_missing');
  if (reasons.length === 0) {
    if (deltaVsDirect < 0) verdict = 'cascade_cheaper';
    else if (deltaVsDirect > 0) verdict = 'cascade_more_expensive';
    else verdict = 'cascade_same_cost';
  }
  return {
    wave: WAVE,
    model: MODELS.hydrogen,
    effort: 'low',
    service_tier: DEFAULT_SERVICE_TIER,
    max_tokens: DEFAULT_MAX_TOKENS,
    journal: JOURNAL_FILENAME,
    planned: plan.counts,
    observed_ok: rows.length,
    missing_cells: gap.missing.length,
    expected_cells: gap.expected,
    complete: gap.missing.length === 0,
    invalid_format_limit: INVALID_FORMAT_LIMIT,
    diagnosis_required: invalidArm,
    invalid_format_halts: formatStops.map((stop) => ({
      arm: stop.arm ?? null,
      completed: stop.completed ?? null,
      invalid: stop.invalid ?? null,
      invalid_format_rate: stop.invalid_format_rate ?? null,
    })),
    by_arm: byArm,
    false_conflict_rate: {
      neutral: byArm.neutral.false_conflict_rate,
      reference: byArm.reference.false_conflict_rate,
      neutral_by_detail: byArm.neutral.by_stratum ?? null,
      reference_by_detail: byArm.reference.by_stratum ?? null,
    },
    escalation_rate: policy.escalation_rate,
    cascade: policy,
    direct_text: {
      usd_per_solved: direct.usd_per_solved,
      solved: direct.solved,
      usd: direct.usd,
    },
    g4t_low_noesc: {
      usd_per_solved: g4t.usd_per_solved,
      solved: g4t.solved,
      usd: g4t.usd,
    },
    percent_delta_vs_direct: deltaVsDirect,
    percent_delta_vs_g4t: percentDelta(policy.usd_per_solved, g4t.usd_per_solved),
    sec3: {
      pairs_observed: sec3Pairs,
      pairs_with_reasoning: sec3Deltas.length,
      reasoning_delta_median: sec3Median,
    },
    verdict,
    reasons,
    notes: REPORT_NOTES,
  };
}

/**
 * @param {number|null} value
 * @param {number} digits
 * @returns {string}
 */
function formatNum(value, digits = 4) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(digits) : 'n/a';
}

/**
 * @param {object} summary
 * @returns {string}
 */
function formatReport(summary) {
  const lines = [
    `${summary.wave} ${summary.model} ${summary.effort} ${summary.service_tier} max_tokens=${summary.max_tokens}`,
    `complete=${summary.complete} observed_ok=${summary.observed_ok} missing=${summary.missing_cells} expected=${summary.expected_cells}`,
    `VERDICT: ${summary.verdict}`,
    `reasons: ${summary.reasons.length ? summary.reasons.join(', ') : 'none'}`,
    `cascade vs direct % delta: ${formatNum(summary.percent_delta_vs_direct, 2)}`,
    `cascade vs g4t % delta: ${formatNum(summary.percent_delta_vs_g4t, 2)}`,
    `cascade $/solved: ${formatNum(summary.cascade.usd_per_solved)} solved=${summary.cascade.solved} escalation_rate=${formatNum(summary.escalation_rate)} text_fallback_rate=${formatNum(summary.cascade.text_fallback_rate)}`,
    `direct_text $/solved: ${formatNum(summary.direct_text.usd_per_solved)} solved=${summary.direct_text.solved}`,
    `g4t_low_noesc $/solved: ${formatNum(summary.g4t_low_noesc.usd_per_solved)} solved=${summary.g4t_low_noesc.solved}`,
    `false_conflict neutral=${formatNum(summary.false_conflict_rate.neutral)} reference=${formatNum(summary.false_conflict_rate.reference)}`,
    `false_conflict neutral low=${formatNum(summary.false_conflict_rate.neutral_by_detail?.low?.false_conflict_rate)} high=${formatNum(summary.false_conflict_rate.neutral_by_detail?.high?.false_conflict_rate)}`,
    `false_conflict reference low=${formatNum(summary.false_conflict_rate.reference_by_detail?.low?.false_conflict_rate)} high=${formatNum(summary.false_conflict_rate.reference_by_detail?.high?.false_conflict_rate)}`,
    `checksum collisions=${summary.cascade.collision_stops ?? 0} rate=${formatNum(summary.cascade.collision_rate)} tables=${(summary.cascade.collision_tables ?? []).map((item) => `${item.fixture}:${item.stage}`).join(', ') || 'none'}`,
    `SEC3 median Δreasoning (sec3_neutral - no_directive): ${formatNum(summary.sec3.reasoning_delta_median, 1)} pairs=${summary.sec3.pairs_with_reasoning}/${SEC3_N}`,
  ];
  for (const [arm, economics] of Object.entries(summary.by_arm)) {
    lines.push([
      arm,
      `calls=${economics.calls}/${economics.planned}`,
      `invalid=${formatNum(economics.invalid_format_rate)}`,
      `solved=${economics.solved}`,
      `$/solved=${formatNum(economics.usd_per_solved)}`,
      economics.false_conflict_rate == null ? '' : `false_conflict=${formatNum(economics.false_conflict_rate)}`,
      economics.diagnosis_required ? 'diagnosis_required' : '',
    ].filter(Boolean).join(' | '));
  }
  if (summary.diagnosis_required.length > 0) {
    lines.push(`diagnosis_required: ${summary.diagnosis_required.join(', ')}`);
  }
  for (const note of summary.notes) lines.push(`note: ${note}`);
  return lines.join('\n');
}

/**
 * @param {object} counts
 * @returns {object}
 */
function dryRunView(counts) {
  return {
    wave: WAVE,
    journal: JOURNAL_FILENAME,
    model: MODELS.hydrogen,
    effort: 'low',
    service_tier: DEFAULT_SERVICE_TIER,
    max_tokens: DEFAULT_MAX_TOKENS,
    codec: DEFAULT_CODEC,
    response_format: 'json_schema',
    ...counts,
    certain_estimated_usd: Number((counts.certain_calls * CALL_ESTIMATE_USD).toFixed(2)),
    max_estimated_usd_if_all_escalate: Number((counts.total_cells * CALL_ESTIMATE_USD).toFixed(2)),
  };
}

let fontReady = false;

/**
 * Registers the research monospace face used by the table cards.
 * @returns {void}
 */
function ensureFont() {
  if (fontReady) return;
  if (!GlobalFonts.has(FAMILY)) {
    const bytes = readFileSync(FONT_FILE);
    const registered = GlobalFonts.register(bytes, FAMILY);
    assert(registered !== false && GlobalFonts.has(FAMILY), 'table typeface failed to register');
  }
  fontReady = true;
}

/**
 * @param {string} text
 * @param {number} px
 * @returns {number}
 */
function glyphInk(text, px) {
  ensureFont();
  const canvas = createCanvas(80, 80);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, 80, 80);
  ctx.fillStyle = '#000000';
  ctx.font = `${px}px "${FAMILY}"`;
  ctx.fillText(text, 6, 58);
  const data = ctx.getImageData(0, 0, 80, 80).data;
  let ink = 0;
  for (let index = 0; index < data.length; index += 4) {
    if (data[index] < 250) ink += 1;
  }
  return ink;
}

/**
 * @param {string} title
 * @param {string} header
 * @param {string[]} lines
 * @param {number} bodyPx
 * @returns {import('@napi-rs/canvas').Canvas}
 */
function drawTableCard(title, header, lines, bodyPx) {
  ensureFont();
  const canvas = createCanvas(CARD_W, CARD_H);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, CARD_W, CARD_H);
  ctx.fillStyle = '#121212';
  ctx.textBaseline = 'alphabetic';
  const paint = (text, y, px) => {
    ctx.font = `${px}px "${FAMILY}"`;
    const width = ctx.measureText(text).width;
    assert(width <= CARD_W - 64, `table line clipped at ${px}px (${Math.round(width)}px)`);
    assert(y < CARD_H - 8, 'table line falls off the card');
    ctx.fillText(text, 32, y);
  };
  paint(title, 48, 36);
  const pitch = bodyPx + 14;
  paint(header, 96, bodyPx);
  lines.forEach((line, index) => paint(line, 96 + ((index + 1) * pitch), bodyPx));
  return canvas;
}

/**
 * Luminance page for the lossless encoder. White stays high and text stays dark.
 * @param {import('@napi-rs/canvas').Canvas} canvas
 * @returns {{ pixels: Uint8Array, width: number, height: number }}
 */
function grayPage(canvas) {
  const { width, height } = canvas;
  const data = canvas.getContext('2d').getImageData(0, 0, width, height).data;
  const pixels = new Uint8Array(width * height);
  for (let index = 0; index < pixels.length; index += 1) {
    const offset = index * 4;
    pixels[index] = Math.round((0.299 * data[offset]) + (0.587 * data[offset + 1]) + (0.114 * data[offset + 2]));
  }
  return { pixels, width, height };
}

/**
 * @param {Buffer} bytes
 * @param {string} label
 * @returns {void}
 */
function assertVp8l(bytes, label) {
  assert(Buffer.isBuffer(bytes) && bytes.length > 16, `${label} is empty`);
  assert(bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP', `${label} is not WEBP`);
  assert(bytes.subarray(0, 32).toString('ascii').includes('VP8L'), `${label} is not VP8L`);
}

/**
 * @param {import('@napi-rs/canvas').Canvas} canvas
 * @param {string} label
 * @returns {Promise<{ bytes: Buffer, mime: 'image/webp' }>}
 */
async function encodeCard(canvas, label) {
  const encoded = await encodePagesParallel(DEFAULT_CODEC, [grayPage(canvas)], 1);
  const bytes = Buffer.from(encoded[0].bytes);
  assert(encoded[0].mime === 'image/webp', `${label} mime is not image/webp`);
  assertVp8l(bytes, label);
  return { bytes, mime: 'image/webp' };
}

/**
 * @param {object} fixture
 * @returns {Promise<{ bytes: Buffer, mime: 'image/webp' }>}
 */
async function renderCard(fixture) {
  const lines = fixture.population === 'agreement' ? fixture.visualLines : fixture.plainLines;
  const canvas = drawTableCard(fixture.title, fixture.header, lines, fixture.fontPx);
  return encodeCard(canvas, fixture.fixture);
}

/**
 * @param {object} fixture
 * @returns {Promise<{ bytes: Buffer, mime: 'image/webp' }>}
 */
async function renderG4t(fixture) {
  const geometry = await loadDenseGeometry('G4T');
  const pages = rasterizeDenseText(fixture.plainSheet, geometry);
  assert(pages.length === 1, `${fixture.fixture} G4T spanned ${pages.length} pages`);
  const encoded = await encodePagesParallel(DEFAULT_CODEC, pages, 1);
  const bytes = Buffer.from(encoded[0].bytes);
  assertVp8l(bytes, `${fixture.fixture} G4T`);
  return { bytes, mime: 'image/webp' };
}

/**
 * @param {string} text
 * @returns {number}
 */
function hashSeed(text) {
  return Number.parseInt(createHash('sha256').update(text).digest('hex').slice(0, 8), 16) & 0x7fffffff;
}

/**
 * SEC3 pairs share one seed so the directive is the only difference. Other cells use their own id.
 * @param {object} cell
 * @returns {number}
 */
function cellSeed(cell) {
  if (cell.population === 'sec3') return hashSeed(`${WAVE}:sec3-pair:${cell.fixture}`);
  return hashSeed(cell.cell_id);
}

/**
 * @param {object} cell
 * @returns {object}
 */
function schemaFor(cell) {
  return cell.population === 'agreement' ? AGREEMENT_SCHEMA : CASCADE_SCHEMA;
}

/**
 * @param {object} cell
 * @returns {string}
 */
function schemaName(cell) {
  return cell.population === 'agreement' ? 'agreement_value' : 'cascade_row';
}

/**
 * @param {string} arm
 * @returns {string}
 */
function agreementSystem(arm) {
  const reference = arm === 'reference' ? ` ${REFERENCE_SENTENCE}` : '';
  return `Сравни сводку и таблицу.${reference} Верни цену заказа целыми рублями в поле value, без единиц. conflict=true только при расхождении цен. Если цена неизвестна, value="?".`;
}

/**
 * @param {object} cell
 * @param {object} fixture
 * @param {{ bytes: Buffer, mime: string }|null} image
 * @returns {object[]}
 */
function messagesFor(cell, fixture, image) {
  const cascadeSystem = 'Перепиши строку нужного заказа: title — заголовок листа, alias — код, value — цена целыми рублями без единиц, check — двухзначная КС. Для нечитаемого поля поставь "?".';
  if (cell.population === 'agreement') {
    assert(image != null, 'agreement cell is missing its card');
    return [
      { role: 'system', content: agreementSystem(cell.arm) },
      {
        role: 'user',
        content: [
          { type: 'text', text: fixture.summarySheet },
          openRouterImagePart(image, { detail: cell.detail }),
          { type: 'text', text: fixture.question },
        ],
      },
    ];
  }
  if (cell.carrier === 'text') {
    return [
      { role: 'system', content: cascadeSystem },
      { role: 'user', content: `${fixture.plainSheet}\n\n${fixture.question}` },
    ];
  }
  assert(image != null, `${cell.cell_id} is missing its image`);
  let trailing = fixture.question;
  if (cell.population === 'sec3') {
    trailing = cell.arm === 'sec3_neutral'
      ? `${SEC3_DIRECTIVE}\n\n${fixture.summarySheet}\n\n${fixture.question}`
      : `${fixture.summarySheet}\n\n${fixture.question}`;
  }
  return [
    { role: 'system', content: cascadeSystem },
    {
      role: 'user',
      content: [
        openRouterImagePart(image, { detail: cell.detail }),
        { type: 'text', text: trailing },
      ],
    },
  ];
}

/**
 * @param {object[]} rows
 * @param {string} cellId
 * @returns {object|null}
 */
function findLastRow(rows, cellId) {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (row?.event === 'result' && row.cell_id === cellId) return row;
  }
  return null;
}

/**
 * @param {object[]} rows
 * @param {string} cellId
 * @returns {object|null}
 */
function findOkRow(rows, cellId) {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (row?.event === 'result' && row.cell_id === cellId && row.ok === true) return row;
  }
  return null;
}

/**
 * Text parts only. Image payloads are not searched, so a base64 accident cannot fake a gold leak.
 * @param {object[]} messages
 * @returns {string}
 */
function messageText(messages) {
  return messages.map((message) => {
    if (typeof message.content === 'string') return message.content;
    return message.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
  }).join('\n');
}

/**
 * @param {object} cell
 * @param {object[]} rows
 * @param {Set<unknown>} done
 * @param {Map<string, object>} fixturesById
 * An invalid parse does not escalate, so high and text stay skipped.
 * @returns {'run'|'skip'|'pending'}
 */
function eligibility(cell, rows, done, fixturesById) {
  if (!cell.conditional) return 'run';
  const predecessorId = cell.depends_on[0];
  if (!done.has(predecessorId)) {
    const predecessor = cell.population === 'cascade' && cell.stage === 'text_fallback'
      ? rows && done.has(makeCellId('cascade', cell.fixture, 'cascade_low'))
      : false;
    if (predecessor) {
      const low = findOkRow(rows, makeCellId('cascade', cell.fixture, 'cascade_low'));
      const fixture = fixturesById.get(cell.fixture);
      if (low && fixture && !shouldEscalate(gradeCascadeStage(low.raw_answer, rowContext(fixture), low.raw_answer))) {
        return 'skip';
      }
    }
    return 'pending';
  }
  const previous = findOkRow(rows, predecessorId);
  const fixture = fixturesById.get(cell.fixture);
  if (!previous || !fixture) return 'pending';
  const grade = gradeCascadeStage(previous.raw_answer, rowContext(fixture), previous.raw_answer);
  return shouldEscalate(grade) ? 'run' : 'skip';
}

/**
 * @param {object} dispatch
 * @param {object} cell
 * @param {object} grade
 * @returns {object}
 */
function journalResult(dispatch, cell, grade) {
  const record = makeResultRecord({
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
  return {
    ...record,
    population: cell.population,
    fixture: cell.fixture,
    stage: cell.stage,
    stratum: cell.stratum,
    font_px: cell.font_px,
    detail: cell.detail,
    conditional: cell.conditional,
    stage_outcome: grade.outcome ?? null,
    invalid_format: grade.invalid_format === true,
    value_exact: grade.value_exact === true,
    exact: grade.exact === true,
    verified: grade.verified === true,
    false_conflict: grade.false_conflict === true,
    conflict: grade.conflict ?? null,
    source_hit: grade.source_hit ?? null,
    normalized_whole: grade.normalized_whole ?? null,
  };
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
 * @param {object} cell
 * @param {Map<string, object>} fixturesById
 * @param {Map<string, { bytes: Buffer, mime: string }>} cache
 * @returns {Promise<{ bytes: Buffer, mime: string }|null>}
 */
async function stimulusFor(cell, fixturesById, cache) {
  if (cell.carrier === 'text') return null;
  const key = `${cell.fixture}:${cell.carrier}`;
  if (!cache.has(key)) {
    const fixture = fixturesById.get(cell.fixture);
    assert(fixture != null, `missing fixture ${cell.fixture}`);
    cache.set(key, cell.carrier === 'g4t' ? await renderG4t(fixture) : await renderCard(fixture));
  }
  return cache.get(key) ?? null;
}

/**
 * Proves orthography, checksums, fenced JSON grading, escalation, and one VP8L card plus one G4T page.
 * @returns {Promise<void>}
 */
async function selfCheck() {
  const independent = String(mod97((4730 * 31) + (45100 * 17) + 1)).padStart(2, '0');
  assert(checksum('4730', 'M1', '45100') === independent, 'checksum drifted from the independent formula');
  assert(checksum('1000', 'M2', '-5') === String(mod97((1000 * 31) + (-5 * 17) + 2)).padStart(2, '0'), 'negative checksum drifted');
  assert(wholeRubles('45\u00a0100 ₽') === 45100, 'NBSP rubles did not normalize');
  assert(wholeRubles('45\u202f100 рублей') === 45100, 'narrow NBSP rubles did not normalize');
  assert(wholeRubles('\u221245 100 ₽') === -45100, 'unicode minus did not normalize');
  assert(wholeRubles('-45100') === -45100, 'bare minus did not normalize');
  const spaceInk = glyphInk(' ', 40);
  assert(glyphInk('\u00a0', 40) <= spaceInk + 20, 'NBSP is not a blank space glyph');
  assert(glyphInk('\u202f', 40) <= spaceInk + 20, 'narrow NBSP is not a blank space glyph');
  assert(glyphInk('₽', 40) > 10, 'ruble sign has no ink');
  assert(glyphInk('ё', 40) > 10, 'yo has no ink');
  assert(glyphInk('\u2212', 40) > 10, 'minus sign has no ink');
  const first = buildFixtures();
  const second = buildFixtures();
  assert(JSON.stringify(first) === JSON.stringify(second), 'fixtures are not stable');
  const plan = buildPlan();
  assert(plan.counts.total_cells === 224 && plan.counts.certain_calls === 176, 'dry-run plan size drifted');
  assert(plan.counts.agreement_calls === 80, 'agreement within-pair detail count drifted');
  const agreeDetails = plan.cells
    .filter((cell) => cell.population === 'agreement' && cell.fixture === 'agree-0')
    .map((cell) => `${cell.arm}:${cell.detail}`)
    .sort();
  assert(agreeDetails.join(',') === 'neutral:high,neutral:low,reference:high,reference:low', 'agreement pair is missing a detail arm');
  const pair = first.agreement[0];
  const gold = String(pair.goldWhole);
  const exact = gradeAgreement(`{"value":"${gold}","conflict":false}`, pair);
  assert(exact.value_exact === true && exact.false_conflict === false && exact.invalid_format === false, 'exact agreement reply was rejected');
  const fenced = gradeAgreement(`\`\`\`json\n{"value":"${gold}","conflict":false}\n\`\`\``, pair);
  assert(fenced.invalid_format === false && fenced.value_exact === true, 'fenced agreement JSON was rejected');
  const flagged = gradeAgreement(`{"value":"${gold}","conflict":true}`, pair);
  assert(flagged.false_conflict === true && flagged.value_exact === true, 'false conflict was not flagged');
  const ctx = rowContext(first.cascade[0]);
  const goodRaw = JSON.stringify({ title: ctx.title, alias: ctx.alias, value: ctx.value, check: ctx.check });
  const good = gradeCascadeStage(goodRaw, ctx, goodRaw);
  assert(good.verified === true && good.exact === true && good.source_hit === true, 'exact cascade row was not verified');
  assert(shouldEscalate(good) === false, 'verified stage escalated');
  assert(shouldEscalate({ verified: true, exact: false }) === false, 'escalation used the gold exact flag');
  assert(shouldEscalate({ verified: false, exact: true }) === true, 'unverified exact stage did not escalate');
  const wrongValue = String(Number(ctx.value) + 1);
  const wrong = gradeCascadeStage(JSON.stringify({
    title: ctx.title,
    alias: ctx.alias,
    value: wrongValue,
    check: checksum(ctx.code, ctx.alias, wrongValue),
  }), ctx, wrongValue);
  assert(wrong.verified === false && wrong.exact === false && shouldEscalate(wrong) === true, 'wrong price verified or failed to escalate');
  const unparsed = gradeCascadeStage('not json', ctx, 'not json');
  assert(unparsed.invalid_format === true && unparsed.outcome === 'invalid_no_escalate' && shouldEscalate(unparsed) === false, 'invalid parse escalated');
  const unsure = gradeCascadeStage(JSON.stringify({
    title: ctx.title, alias: ctx.alias, value: '?', check: '?',
  }), ctx, '?');
  assert(unsure.invalid_format === false && unsure.outcome === 'escalate' && shouldEscalate(unsure) === true, 'question mark did not escalate');
  let collided = null;
  for (let delta = 1; delta < 300 && collided == null; delta += 1) {
    const candidate = String(Number(ctx.value) + delta);
    if (checksum(ctx.code, ctx.alias, candidate) === ctx.check) collided = candidate;
  }
  assert(collided != null, 'no checksum collision within 300 values');
  const collision = gradeCascadeStage(JSON.stringify({
    title: ctx.title, alias: ctx.alias, value: collided, check: ctx.check,
  }), ctx, collided);
  assert(collision.verified === true && collision.exact === false && shouldEscalate(collision) === false, 'checksum collision escalated or counted as exact');
  const collisionSummary = summarize([{
    event: 'result',
    ok: true,
    http_status: 200,
    wave: WAVE,
    cell_id: makeCellId('cascade', first.cascade[0].fixture, 'cascade_low'),
    arm: 'cascade_low',
    population: 'cascade',
    fixture: first.cascade[0].fixture,
    stage: 'low',
    raw_answer: JSON.stringify({ title: ctx.title, alias: ctx.alias, value: collided, check: ctx.check }),
  }]);
  assert(collisionSummary.cascade.collision_stops === 1, 'collision stop was not counted');
  assert(collisionSummary.cascade.solved === 0, 'collision stop counted as solved');
  assert(collisionSummary.cascade.collision_tables.some((item) => item.fixture === first.cascade[0].fixture), 'collision table was not listed');
  for (const item of first.agreement) drawTableCard(item.title, item.header, item.visualLines, item.fontPx);
  for (const item of first.cascade) drawTableCard(item.title, item.header, item.plainLines, item.fontPx);
  const image = await encodeCard(drawTableCard(pair.title, pair.header, pair.visualLines, pair.fontPx), 'agreement sample');
  await encodeCard(drawTableCard(first.cascade[0].title, first.cascade[0].header, first.cascade[0].plainLines, first.cascade[0].fontPx), 'cascade sample');
  const geometry = await loadDenseGeometry('G4T');
  for (const item of first.cascade) {
    const pages = rasterizeDenseText(item.plainSheet, geometry);
    assert(pages.length === 1, `${item.fixture} G4T spanned ${pages.length} pages`);
  }
  const g4tImage = await renderG4t(first.cascade[0]);
  const neutralCell = plan.cells.find((cell) => cell.arm === 'neutral' && cell.fixture === pair.fixture);
  const referenceCell = plan.cells.find((cell) => cell.arm === 'reference' && cell.fixture === pair.fixture);
  const neutralMessages = messagesFor(neutralCell, pair, image);
  const referenceMessages = messagesFor(referenceCell, pair, image);
  assert(!neutralMessages[0].content.includes(REFERENCE_SENTENCE), 'neutral agreement prompt includes the reference directive');
  assert(referenceMessages[0].content.includes(REFERENCE_SENTENCE), 'reference agreement prompt omits the directive');
  assert(
    referenceMessages[0].content === neutralMessages[0].content.replace('таблицу. ', `таблицу. ${REFERENCE_SENTENCE} `),
    'agreement arms differ by more than the reference sentence',
  );
  assert(JSON.stringify(neutralMessages[1]) === JSON.stringify(referenceMessages[1]), 'agreement user payload differs between arms');
  const highNeutral = plan.cells.find((cell) => cell.fixture === pair.fixture && cell.arm === 'neutral' && cell.detail === 'high');
  assert(neutralCell.detail === 'low' && highNeutral.detail === 'high', 'agreement pair is missing both details');
  assert(messageText(messagesFor(neutralCell, pair, image)) === messageText(messagesFor(highNeutral, pair, image)), 'agreement detail arms change the text');
  assert(messagesFor(highNeutral, pair, image)[1].content[1].image_url.detail === 'high', 'high agreement image detail drifted');
  const table = first.cascade[0];
  const lowCell = plan.cells.find((cell) => cell.fixture === table.fixture && cell.arm === 'cascade_low');
  const highCell = plan.cells.find((cell) => cell.fixture === table.fixture && cell.arm === 'cascade_high');
  const textCell = plan.cells.find((cell) => cell.fixture === table.fixture && cell.arm === 'text_fallback');
  const directCell = plan.cells.find((cell) => cell.fixture === table.fixture && cell.arm === 'direct_text');
  const g4tCell = plan.cells.find((cell) => cell.fixture === table.fixture && cell.arm === 'g4t_low_noesc');
  assert(highCell.depends_on[0] === lowCell.cell_id && textCell.depends_on[0] === highCell.cell_id, 'cascade stages are not chained');
  assert(highCell.conditional === true && textCell.conditional === true && lowCell.conditional === false, 'cascade conditionality drifted');
  const card = await renderCard(table);
  assert(!messageText(messagesFor(lowCell, table, card)).includes(table.targetRow.value), 'low image prompt leaks the gold digits');
  assert(!messageText(messagesFor(g4tCell, table, g4tImage)).includes(table.targetRow.value), 'G4T prompt leaks the gold digits');
  assert(messageText(messagesFor(directCell, table, null)).includes(table.targetRow.value), 'direct text omits the source price');
  assert(g4tCell.detail === 'low' && lowCell.detail === 'low' && highCell.detail === 'high', 'cascade image detail drifted');
  const secNeutral = plan.cells.find((cell) => cell.arm === 'sec3_neutral' && cell.fixture === table.fixture);
  const secBase = plan.cells.find((cell) => cell.arm === 'sec3_no_directive' && cell.fixture === table.fixture);
  const secNeutralText = messageText(messagesFor(secNeutral, table, card));
  const secBaseText = messageText(messagesFor(secBase, table, card));
  assert(secNeutralText.includes(SEC3_DIRECTIVE) && !secBaseText.includes(SEC3_DIRECTIVE), 'SEC3 directive is not isolated to the neutral arm');
  assert(secNeutralText.replace(`${SEC3_DIRECTIVE}\n\n`, '') === secBaseText, 'SEC3 pair differs by more than the directive');
  assert(cellSeed(secNeutral) === cellSeed(secBase), 'SEC3 pair seeds differ');
  assert(cellSeed(secNeutral) === hashSeed(`${WAVE}:sec3-pair:${table.fixture}`), 'SEC3 seed is not the pair id');
  assert(cellSeed(secNeutral) !== hashSeed(secNeutral.cell_id), 'SEC3 seed follows cell_id');
  assert(cellSeed(secNeutral) !== hashSeed(secBase.cell_id), 'SEC3 seed follows the other cell id');
}

/**
 * @param {object} cell
 * @param {string} message
 * @returns {object}
 */
function journalLocalStop(cell, message) {
  return journalResult({
    route: 'openrouter',
    model: MODELS.hydrogen,
    service_tier: DEFAULT_SERVICE_TIER,
    effort: 'low',
    ok: false,
    http_status: null,
    api_ms: null,
    usage: null,
    observed_usd: null,
    estimated_usd: 0,
    parsed: parseModelJson(''),
    audit: buildSyntheticAuditRecord({ rawAnswer: '', syntheticConfirmed: true }),
    diagnostics: null,
    error_message: message,
    raw_provider_error: null,
    prompt_block_reason: null,
    should_stop_batch: true,
  }, cell, { invalid_format: true, value_exact: false, exact: false, verified: false, source_hit: null });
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
 * Latest successful result per cell, counted once per arm.
 * @param {object[]} rows
 * @returns {Map<string, { completed: number, invalid: number }>}
 */
function armFormatStats(rows) {
  /** @type {Map<string, object>} */
  const latest = new Map();
  for (const row of rows) {
    if (row?.event !== 'result' || row.ok !== true) continue;
    if (!Number.isInteger(row.http_status) || row.http_status < 200 || row.http_status >= 300) continue;
    latest.set(row.cell_id, row);
  }
  /** @type {Map<string, { completed: number, invalid: number }>} */
  const stats = new Map();
  for (const row of latest.values()) {
    noteArmFormat(stats, typeof row.arm === 'string' ? row.arm : 'unknown', row.invalid_format === true);
  }
  return stats;
}

/**
 * @param {Map<string, { completed: number, invalid: number }>} stats
 * @param {string} arm
 * @param {boolean} invalid
 * @returns {void}
 */
function noteArmFormat(stats, arm, invalid) {
  const bucket = stats.get(arm) ?? { completed: 0, invalid: 0 };
  bucket.completed += 1;
  if (invalid) bucket.invalid += 1;
  stats.set(arm, bucket);
}

/**
 * @param {Map<string, { completed: number, invalid: number }>} stats
 * @returns {{ arm: string, completed: number, invalid: number, rate: number }|null}
 */
function firstFormatHalt(stats) {
  for (const [arm, bucket] of stats) {
    if (bucket.completed < ARM_INVALID_MIN_N) continue;
    const rate = bucket.invalid / bucket.completed;
    if (rate > INVALID_FORMAT_LIMIT) return { arm, completed: bucket.completed, invalid: bucket.invalid, rate };
  }
  return null;
}

/**
 * @param {ReturnType<typeof createJournal>} journal
 * @param {{ arm: string, completed: number, invalid: number, rate: number }} halt
 * @param {string|null} cellId
 * @returns {object}
 */
function journalFormatStop(journal, halt, cellId) {
  return journal.append({
    event: 'stop',
    wave: WAVE,
    reason: 'invalid_format_rate',
    arm: halt.arm,
    completed: halt.completed,
    invalid: halt.invalid,
    invalid_format_rate: halt.rate,
    diagnosis_required: true,
    cell_id: cellId,
  });
}

/**
 * Serial live run. A parsed unverified stage escalates. An invalid parse stops that cascade chain.
 * An arm that finishes at least 10 cells with an invalid rate above 5% stops the series.
 * @returns {Promise<void>}
 */
async function runLive() {
  await selfCheck();
  const filePath = journalPath();
  const journal = createJournal(filePath);
  const guard = new DailyBudgetGuard();
  loadBudgetFromJournals(guard, v5JournalPaths());
  const fixtures = buildFixtures();
  const fixturesById = new Map([...fixtures.agreement, ...fixtures.cascade].map((item) => [item.fixture, item]));
  const plan = buildPlan();
  const done = journal.completedIds();
  const rows = journal.readAll();
  if (rows.some((row) => row?.event === 'stop' && row.reason === 'invalid_format_rate')) {
    console.error('STOP invalid_format_rate already recorded');
    return;
  }
  const armStats = armFormatStats(rows);
  const priorHalt = firstFormatHalt(armStats);
  if (priorHalt) {
    journalFormatStop(journal, priorHalt, null);
    console.error(`STOP invalid_format rate=${priorHalt.invalid}/${priorHalt.completed} arm=${priorHalt.arm}`);
    return;
  }
  /** @type {Map<string, { bytes: Buffer, mime: string }>} */
  const cache = new Map();
  for (const cell of plan.cells) {
    if (done.has(cell.cell_id)) continue;
    const prior = findLastRow(rows, cell.cell_id);
    if (prior?.should_stop_batch === true && String(prior.error_message ?? '').includes('request_too_large')) {
      console.error(`STOP request_too_large cell=${cell.cell_id}`);
      return;
    }
    const gate = eligibility(cell, rows, done, fixturesById);
    if (gate !== 'run') continue;
    const fixture = fixturesById.get(cell.fixture);
    assert(fixture != null, `missing fixture ${cell.fixture}`);
    const image = await stimulusFor(cell, fixturesById, cache);
    const spec = {
      model: MODELS.hydrogen,
      effort: 'low',
      serviceTier: DEFAULT_SERVICE_TIER,
      maxTokens: DEFAULT_MAX_TOKENS,
      temperature: 0,
      seed: cellSeed(cell),
      messages: messagesFor(cell, fixture, image),
      responseFormat: buildJsonSchemaResponseFormat(schemaName(cell), schemaFor(cell)),
      syntheticConfirmed: true,
      allowLowImageTokens: true,
    };
    let dispatch;
    try {
      assertBudget(guard, CALL_ESTIMATE_USD);
      dispatch = await dispatchOpenRouter(spec);
    } catch (error) {
      if (error instanceof Error && error.message === 'daily_soft_stop_reached') {
        console.error('STOP daily_soft_stop_reached');
        return;
      }
      if (!isRequestTooLarge(error)) throw error;
      const record = journalLocalStop(cell, error instanceof Error ? error.message : String(error));
      journal.append(record);
      bookSpend(guard, record);
      rows.push(record);
      console.error(`STOP request_too_large cell=${cell.cell_id}`);
      return;
    }
    const grade = cell.population === 'agreement'
      ? gradeAgreement(dispatch.content, fixture)
      : gradeCascadeStage(dispatch.content, rowContext(fixture), dispatch.content);
    const record = journalResult(dispatch, cell, grade);
    journal.append(record);
    bookSpend(guard, record);
    rows.push(record);
    if (record.ok === true && Number.isInteger(record.http_status) && record.http_status >= 200 && record.http_status < 300) {
      done.add(cell.cell_id);
      noteArmFormat(armStats, cell.arm, record.invalid_format === true);
    }
    console.log(`${cell.cell_id} http=${record.http_status} ok=${record.ok} invalid=${record.invalid_format} outcome=${record.stage_outcome} verified=${record.verified} exact=${record.exact || record.value_exact}`);
    if (record.should_stop_batch) {
      console.error(`STOP should_stop_batch http=${record.http_status} cell=${cell.cell_id}`);
      return;
    }
    const halt = firstFormatHalt(armStats);
    if (halt) {
      journalFormatStop(journal, halt, cell.cell_id);
      console.error(`STOP invalid_format rate=${halt.invalid}/${halt.completed} arm=${halt.arm} cell=${cell.cell_id}`);
      return;
    }
  }
}

/**
 * @param {string[]} argv
 * @returns {'dry-run'|'live'|'report'|'help'}
 */
function parseMode(argv) {
  if (argv.length === 0 || argv.includes('--help')) return 'help';
  const unknown = argv.filter((arg) => !['--dry-run', '--live', '--report', '--help'].includes(arg));
  assert(unknown.length === 0, `unknown argument ${unknown.join(', ')}`);
  const modes = ['dry-run', 'live', 'report'].filter((mode) => argv.includes(`--${mode}`));
  assert(modes.length === 1, 'pass exactly one of --dry-run, --live, or --report');
  return /** @type {'dry-run'|'live'|'report'} */ (modes[0]);
}

/**
 * @returns {void}
 */
function printHelp() {
  console.log([
    'Usage: node w1-cascade.mjs --dry-run|--live|--report',
    '--dry-run  Print plan counts. No API call and no journal write.',
    '--live     Run Hydrogen low flex json_schema calls serially. Conditional stages wait on checksum verification.',
    '--report   Read raw-w1-4.jsonl and print cascade economics.',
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
    await selfCheck();
    console.log(JSON.stringify(dryRunView(buildPlan().counts), null, 2));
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
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
