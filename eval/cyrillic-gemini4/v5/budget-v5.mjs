/**
 * @fileoverview UTC-day soft stop-valve for v5 research spend.
 * The guard records OpenRouter charges and Direct/Batch estimates.
 * It does not enforce per-wave micro-caps and it does not change `max_tokens`.
 */

/** @type {number} Soft stop for one UTC day, in USD. */
export const DAILY_SOFT_STOP_USD = 40;

/**
 * Informational envelope for the post-2027-01-12 live W6.4 probe.
 * The guard does not reserve or subtract this amount.
 * @type {number}
 */
export const W64_RESERVED_USD = 0.30;

/** @type {number} Completion cap for ordinary and repeat measurements, including reasoning. */
export const DEFAULT_MAX_TOKENS = 10_000;

/** @type {'flex'} Default Gemini service tier. `default` is only for an explicit tier comparison. */
export const DEFAULT_SERVICE_TIER = 'flex';

/** @type {'webplossless'} VP8L codec name used by the research renderers. */
export const DEFAULT_CODEC = 'webplossless';

/** Flex USD per 1M tokens. */
export const GEMINI4_FLEX_RATES_PER_M = Object.freeze({
  'google/gemini-4-hydrogen': Object.freeze({ input: 0.75, cacheRead: 0.0375, output: 3.75 }),
  'google/gemini-4-neon': Object.freeze({ input: 1.50, cacheRead: 0.075, output: 7.50 }),
});

/** Standard USD per 1M tokens. Batch pricing is half of this card. */
export const GEMINI4_DEFAULT_RATES_PER_M = Object.freeze({
  'google/gemini-4-hydrogen': Object.freeze({ input: 1.50, cacheRead: 0.075, output: 7.50 }),
  'google/gemini-4-neon': Object.freeze({ input: 3.00, cacheRead: 0.15, output: 15.00 }),
});

const RATE_QUANTUM = 10_000n;
const TOKENS_PER_MILLION = 1_000_000n;
const USD_DENOMINATOR = TOKENS_PER_MILLION * RATE_QUANTUM;

/**
 * @typedef {object} RateCard
 * @property {number} input
 * @property {number} cacheRead
 * @property {number} output
 */

/**
 * @typedef {object} DayLedger
 * @property {string} day
 * @property {number} confirmedOpenRouterUsd
 * @property {number} estimatedDirectUsd
 * @property {number} heldUnknownUsd
 * @property {number} calls
 */

/**
 * @typedef {object} BudgetSummary
 * @property {string} utc_day
 * @property {number} daily_soft_stop_usd
 * @property {number} confirmed_openrouter_usd
 * @property {number} estimated_direct_usd
 * @property {number} held_unknown_usd
 * @property {number} total_spent_usd
 * @property {number} remaining_usd
 * @property {number} calls
 * @property {boolean} tripped
 */

/**
 * @param {unknown} value
 * @returns {string}
 */
function label(value) {
  if (typeof value === 'string') return value.length > 80 ? `${value.slice(0, 80)}...` : value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return typeof value;
}

/**
 * Rounds to the nearest nano-USD so repeated additions do not drift across the valve.
 * @param {number} value
 * @returns {number}
 */
function roundUsd(value) {
  const sign = value < 0 ? -1 : 1;
  return (sign * Math.round(Math.abs(value) * 1e9)) / 1e9;
}

/**
 * @param {number} left
 * @param {number} right
 * @returns {number}
 */
function addUsd(left, right) {
  return roundUsd(left + right);
}

/**
 * @param {string} name
 * @param {unknown} value
 */
function assertTokenCount(name, value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative safe integer`);
  }
}

/**
 * @param {string} name
 * @param {unknown} value
 * @param {boolean} allowNull
 */
function assertUsdAmount(name, value, allowNull) {
  if (allowNull && value === null) return;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative finite number`);
  }
}

/**
 * @param {number} ratePerMillion
 * @returns {bigint}
 */
function rateUnits(ratePerMillion) {
  const scaled = Math.round(ratePerMillion * 10_000);
  if (!Number.isSafeInteger(scaled) || Math.abs((ratePerMillion * 10_000) - scaled) > 1e-6) {
    throw new Error('rate card entry is not a 0.0001 USD step');
  }
  return BigInt(scaled);
}

/**
 * Converts an exact 1e-10 USD numerator into the nearest decimal number.
 * @param {bigint} numerator
 * @returns {number}
 */
function numeratorToUsd(numerator) {
  if (numerator === 0n) return 0;
  if (numerator < 0n) throw new Error('negative USD numerator');
  const whole = numerator / USD_DENOMINATOR;
  const fraction = numerator % USD_DENOMINATOR;
  if (fraction === 0n) return Number(whole);
  const digits = fraction.toString().padStart(10, '0').replace(/0+$/u, '');
  return Number(`${whole.toString()}.${digits}`);
}

/**
 * @param {number} promptTokens
 * @param {number} cachedTokens
 * @param {number} outputTokens
 * @param {RateCard} rates
 * @param {boolean} half
 * @returns {number}
 */
function priceTokens(promptTokens, cachedTokens, outputTokens, rates, half) {
  const uncached = BigInt(promptTokens - cachedTokens);
  let numerator = (uncached * rateUnits(rates.input))
    + (BigInt(cachedTokens) * rateUnits(rates.cacheRead))
    + (BigInt(outputTokens) * rateUnits(rates.output));
  if (half) {
    if (numerator % 2n !== 0n) throw new Error('batch discount split a USD quantum');
    numerator /= 2n;
  }
  return numeratorToUsd(numerator);
}

/**
 * @param {string} model
 * @param {string} tier
 * @param {boolean} batchDiscount
 * @returns {{ rates: RateCard, half: boolean }}
 */
function selectRates(model, tier, batchDiscount) {
  if (tier !== 'flex' && tier !== 'default') {
    throw new Error(`Unknown tier: ${label(tier)}`);
  }
  const table = batchDiscount || tier === 'default' ? GEMINI4_DEFAULT_RATES_PER_M : GEMINI4_FLEX_RATES_PER_M;
  if (typeof model !== 'string' || !Object.hasOwn(table, model)) {
    throw new Error(`Unknown model: ${label(model)}`);
  }
  return {
    rates: /** @type {RateCard} */ (table[model]),
    half: batchDiscount,
  };
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function plainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {object} record
 * @param {string} camel
 * @param {string} snake
 * @returns {{ present: boolean, value: unknown }}
 */
function fieldOf(record, camel, snake) {
  const source = /** @type {Record<string, unknown>} */ (record);
  const hasCamel = Object.hasOwn(source, camel);
  const hasSnake = Object.hasOwn(source, snake);
  if (hasCamel && hasSnake && !Object.is(source[camel], source[snake])) {
    throw new TypeError(`conflicting ${camel} and ${snake}`);
  }
  if (hasCamel) return { present: true, value: source[camel] };
  if (hasSnake) return { present: true, value: source[snake] };
  return { present: false, value: undefined };
}

/**
 * @param {unknown} at
 * @returns {number}
 */
function coerceTimestamp(at) {
  if (typeof at === 'number' && Number.isFinite(at)) return at;
  if (at instanceof Date && Number.isFinite(at.getTime())) return at.getTime();
  if (typeof at === 'string') {
    const parsed = Date.parse(at);
    if (Number.isFinite(parsed)) return parsed;
  }
  throw new TypeError('at must be a finite millisecond timestamp or a parseable date');
}

/**
 * Maps one journal object onto `recordSpend`. Returns null for non-spend rows.
 * @param {unknown} record
 * @returns {{ at: number, observedUsd: number|null, estimatedUsd: number|null, heldUsd: number|null }|null}
 */
function journalSpend(record) {
  if (!plainObject(record)) return null;
  const source = /** @type {Record<string, unknown>} */ (record);
  const observed = fieldOf(source, 'observedUsd', 'observed_usd');
  const estimated = fieldOf(source, 'estimatedUsd', 'estimated_usd');
  const held = fieldOf(source, 'heldUsd', 'held_usd');
  const present = [observed, estimated, held].filter((slot) => slot.present);
  if (present.length === 0) return null;
  // * A null-only metadata row is not spend, even when it has no timestamp.
  if (present.every((slot) => slot.value == null)) return null;
  if (!Object.hasOwn(source, 'at')) {
    throw new TypeError('spend journal record is missing at');
  }
  return {
    at: coerceTimestamp(source.at),
    observedUsd: observed.present && observed.value != null ? /** @type {number} */ (observed.value) : null,
    estimatedUsd: estimated.present && estimated.value != null ? /** @type {number} */ (estimated.value) : null,
    heldUsd: held.present && held.value != null ? /** @type {number} */ (held.value) : null,
  };
}

/**
 * @param {unknown} item
 * @param {number} index
 * @returns {unknown}
 */
function parseJournalItem(item, index) {
  if (typeof item === 'string') {
    const trimmed = item.replace(/^\uFEFF/u, '').trim();
    if (trimmed.length === 0) return null;
    try {
      return JSON.parse(trimmed);
    } catch {
      throw new SyntaxError(`journal item ${index + 1} is not valid JSON`);
    }
  }
  if (plainObject(item)) return item;
  throw new TypeError(`journal item ${index + 1} must be a JSON string or object`);
}

/**
 * @param {unknown} lines
 * @returns {unknown[]}
 */
function expandJournal(lines) {
  if (typeof lines === 'string') {
    return lines.split(/\r?\n/u).map((line, index) => parseJournalItem(line, index)).filter((item) => item != null);
  }
  if (Array.isArray(lines)) {
    return lines.map((item, index) => parseJournalItem(item, index)).filter((item) => item != null);
  }
  throw new TypeError('loadFromJournalLines expects JSONL text or an array of lines or records');
}

/**
 * UTC calendar day `YYYY-MM-DD`.
 * @param {number} [nowMs]
 * @returns {string}
 */
export function utcDayKey(nowMs = Date.now()) {
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
    throw new TypeError('utcDayKey expects a finite UTC timestamp in milliseconds');
  }
  const date = new Date(nowMs);
  if (Number.isNaN(date.getTime())) {
    throw new RangeError('utcDayKey timestamp is outside the representable range');
  }
  return date.toISOString().slice(0, 10);
}

/**
 * Estimates Direct Google or Batch API USD.
 * Cached tokens are a subset of prompt tokens and are billed at `cacheRead`.
 * `tier` defaults to `'default'` (Direct Google Standard pricing, NOT `DEFAULT_SERVICE_TIER` `'flex'`).
 * Pass `tier: 'flex'` explicitly for Flex pricing. Omitting it prices Standard and avoids a 2× undercount.
 * `batchDiscount: true` applies 0.5× to the `default` card and does not stack on flex.
 * `tier` must still be `flex` or `default`.
 * @param {{ model: string, tier?: 'flex'|'default', promptTokens: number, cachedTokens?: number, outputTokens: number, batchDiscount?: boolean }} quote
 * @returns {number}
 */
export function estimateDirectCostUsd(quote) {
  if (!plainObject(quote)) throw new TypeError('estimateDirectCostUsd expects an object');
  const source = /** @type {Record<string, unknown>} */ (quote);
  const tier = source.tier === undefined ? 'default' : source.tier;
  const cachedTokens = source.cachedTokens === undefined ? 0 : source.cachedTokens;
  const batchDiscount = source.batchDiscount === undefined ? false : source.batchDiscount;
  if (typeof batchDiscount !== 'boolean') throw new TypeError('batchDiscount must be a boolean');
  assertTokenCount('promptTokens', source.promptTokens);
  assertTokenCount('cachedTokens', cachedTokens);
  assertTokenCount('outputTokens', source.outputTokens);
  if (/** @type {number} */ (cachedTokens) > /** @type {number} */ (source.promptTokens)) {
    throw new RangeError('cachedTokens exceeds promptTokens');
  }
  const selected = selectRates(/** @type {string} */ (source.model), /** @type {string} */ (tier), batchDiscount);
  return priceTokens(
    /** @type {number} */ (source.promptTokens),
    /** @type {number} */ (cachedTokens),
    /** @type {number} */ (source.outputTokens),
    selected.rates,
    selected.half,
  );
}

/**
 * Per-UTC-day ledger and the $40 soft stop-valve.
 * Spend is recorded even when it crosses the valve. `canDispatch` is the only gate.
 */
export class DailyBudgetGuard {
  /**
   * @param {{ dailySoftStopUsd?: number, now?: () => number }} [options]
   */
  constructor({ dailySoftStopUsd = DAILY_SOFT_STOP_USD, now = Date.now } = {}) {
    if (typeof dailySoftStopUsd !== 'number' || !Number.isFinite(dailySoftStopUsd) || !(dailySoftStopUsd > 0)) {
      throw new TypeError('dailySoftStopUsd must be a positive finite number');
    }
    if (typeof now !== 'function') throw new TypeError('now must be a function');
    this.dailySoftStopUsd = dailySoftStopUsd;
    this.now = now;
  }

  /** @type {Map<string, DayLedger>} */
  #ledger = new Map();

  /**
   * @param {string} day
   * @returns {DayLedger}
   */
  #create(day) {
    let entry = this.#ledger.get(day);
    if (!entry) {
      entry = {
        day,
        confirmedOpenRouterUsd: 0,
        estimatedDirectUsd: 0,
        heldUnknownUsd: 0,
        calls: 0,
      };
      this.#ledger.set(day, entry);
    }
    return entry;
  }

  /**
   * @param {string} day
   * @returns {DayLedger}
   */
  #view(day) {
    return this.#ledger.get(day) ?? {
      day,
      confirmedOpenRouterUsd: 0,
      estimatedDirectUsd: 0,
      heldUnknownUsd: 0,
      calls: 0,
    };
  }

  /**
   * Replaces the in-memory ledger with a replay of JSONL text or parsed records.
   * A failed replay restores the previous ledger.
   * Confirmed `observed_usd` wins; otherwise `estimated_usd`; otherwise `held_usd`.
   * Rows without a numeric spend amount are ignored. Other journal rows are ignored.
   * @param {string|unknown[]} lines
   * @returns {void}
   */
  loadFromJournalLines(lines) {
    const records = expandJournal(lines);
    const previous = this.#ledger;
    this.#ledger = new Map();
    try {
      for (const record of records) {
        const spend = journalSpend(record);
        if (spend) this.recordSpend(spend);
      }
    } catch (error) {
      this.#ledger = previous;
      throw error;
    }
  }

  /**
   * Adds one call to the UTC day of `at`.
   * A non-null `observedUsd` is OpenRouter-confirmed and is not added again as an estimate or a hold.
   * Otherwise a non-null `estimatedUsd` is the Direct/Batch estimate.
   * Otherwise `heldUsd` is kept only for genuinely unknown billing.
   * @param {{ at?: number|string|Date|null, observedUsd?: number|null, estimatedUsd?: number|null, heldUsd?: number|null }} [entry]
   * @returns {void}
   */
  recordSpend(entry = {}) {
    if (!plainObject(entry)) throw new TypeError('recordSpend expects an object');
    const source = /** @type {Record<string, unknown>} */ (entry);
    // * undefined at is omitted and uses the guard clock. null is not a timestamp.
    const at = coerceTimestamp(source.at === undefined ? this.now() : source.at);
    const observedUsd = source.observedUsd === undefined ? null : source.observedUsd;
    const estimatedUsd = source.estimatedUsd === undefined ? null : source.estimatedUsd;
    // * A missing hold is absent. Only an explicit 0 books a zero-dollar unknown charge.
    const heldUsd = source.heldUsd === undefined ? null : source.heldUsd;
    assertUsdAmount('observedUsd', observedUsd, true);
    assertUsdAmount('estimatedUsd', estimatedUsd, true);
    assertUsdAmount('heldUsd', heldUsd, true);
    if (observedUsd === null && estimatedUsd === null && heldUsd === null) {
      throw new TypeError('recordSpend requires observedUsd, estimatedUsd, or heldUsd');
    }
    const bucket = this.#create(utcDayKey(at));
    if (observedUsd !== null) {
      bucket.confirmedOpenRouterUsd = addUsd(bucket.confirmedOpenRouterUsd, /** @type {number} */ (observedUsd));
    } else if (estimatedUsd !== null) {
      bucket.estimatedDirectUsd = addUsd(bucket.estimatedDirectUsd, /** @type {number} */ (estimatedUsd));
    } else {
      bucket.heldUnknownUsd = addUsd(bucket.heldUnknownUsd, /** @type {number} */ (heldUsd));
    }
    bucket.calls += 1;
  }

  /**
   * Snapshot for the UTC day of `nowMs`.
   * `tripped` is true only after recorded spend is already above the valve.
   * A day that lands exactly on the valve is not tripped; the next positive call is refused by `canDispatch`.
   * @param {number} [nowMs]
   * @returns {BudgetSummary}
   */
  summary(nowMs = this.now()) {
    const utcDay = utcDayKey(nowMs);
    const entry = this.#view(utcDay);
    const totalSpent = roundUsd(entry.confirmedOpenRouterUsd + entry.estimatedDirectUsd + entry.heldUnknownUsd);
    return {
      utc_day: utcDay,
      daily_soft_stop_usd: this.dailySoftStopUsd,
      confirmed_openrouter_usd: entry.confirmedOpenRouterUsd,
      estimated_direct_usd: entry.estimatedDirectUsd,
      held_unknown_usd: entry.heldUnknownUsd,
      total_spent_usd: totalSpent,
      remaining_usd: roundUsd(this.dailySoftStopUsd - totalSpent),
      calls: entry.calls,
      tripped: totalSpent > this.dailySoftStopUsd,
    };
  }

  /**
   * Allows a call when today's spend plus the next estimate is still within the soft stop.
   * @param {{ estimatedNextCallUsd?: number, nowMs?: number }} [options]
   * @returns {BudgetSummary & { allowed: boolean, reason: 'daily_soft_stop_reached'|null }}
   */
  canDispatch({ estimatedNextCallUsd = 0, nowMs = this.now() } = {}) {
    if (typeof estimatedNextCallUsd !== 'number' || !Number.isFinite(estimatedNextCallUsd) || estimatedNextCallUsd < 0) {
      throw new TypeError('estimatedNextCallUsd must be a non-negative finite number');
    }
    const snapshot = this.summary(nowMs);
    const allowed = roundUsd(snapshot.total_spent_usd + estimatedNextCallUsd) <= snapshot.daily_soft_stop_usd;
    return {
      allowed,
      reason: allowed ? null : 'daily_soft_stop_reached',
      ...snapshot,
    };
  }
}
