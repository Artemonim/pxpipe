/**
 * @fileoverview JSONL journal, resume ids, and the daily soft-stop check for v5 research.
 * Spend replay uses `observed_usd`, otherwise `estimated_usd`, otherwise numeric `held_usd`.
 * One result row is one charge. A multi-attempt sum is written into that single replay field.
 * A result with neither measured amount stores `held_usd: 0` and `billing_unknown: true` so the row is replayed.
 * This module does not redact. Dispatch stores already-redacted audit and diagnostic text.
 */

import { randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, fstatSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';

/** Holds the adjacent exclusive writer lock across replay, dispatch and append. */
export async function withJournalLock(filePath, work) {
  if (typeof work !== 'function') throw new TypeError('journal lock requires a callback');
  const path = `${filePath}.lock`;
  const owner = { host: hostname(), pid: process.pid, started_at: new Date().toISOString(), token: randomUUID() };
  const marker = JSON.stringify(owner);
  let fd;
  let published = false;
  try {
    fd = openSync(path, 'wx', 0o600);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error(`Writer lock exists: ${path}. Inspect its host, PID and start time. If metadata is incomplete, quiesce all writers first. Only after verifying the owner has stopped and excluding other starters, remove this exact lock and rerun the same stage.`);
  }
  try {
    writeFileSync(fd, marker, 'utf8');
    published = true;
    return await work();
  } finally {
    try {
      const ours = fstatSync(fd, { bigint: true });
      const current = lstatSync(path, { bigint: true });
      if (ours.ino !== current.ino || ours.dev !== current.dev || (published && readFileSync(path, 'utf8') !== marker)) {
        throw new Error(`Writer lock changed ownership: ${path}. Replacement left intact.`);
      }
      unlinkSync(path);
    } finally {
      closeSync(fd);
    }
  }
}

/**
 * @typedef {object} JournalRecord
 * @property {string} [event]
 * @property {number} [at]
 * @property {boolean} [ok]
 * @property {number|null} [http_status]
 * @property {string} [status]
 * @property {number|null} [observed_usd]
 * @property {number|null} [estimated_usd]
 * @property {number|null} [held_usd]
 */

/**
 * @typedef {object} ResultRecord
 * @property {'result'} event
 * @property {string} wave
 * @property {string|number} cell_id
 * @property {string} arm
 * @property {number} at
 * @property {string} route
 * @property {string} model
 * @property {string|null} service_tier
 * @property {string|null} effort
 * @property {boolean} ok
 * @property {number|null} http_status
 * @property {number|null} api_ms
 * @property {number} queue_wait_ms Pacing, lock, lane, and backoff sleep. Zero when the dispatch omitted it.
 * @property {number} attempts Attempts including the final one. One when the dispatch omitted it.
 * @property {(number|null)[]} retry_history HTTP statuses of retried attempts. Empty when omitted.
 * @property {object|null} usage
 * @property {number|null} observed_usd Replay uses this when it is non-null, and ignores `estimated_usd` on the same row.
 * @property {number|null} estimated_usd Replay uses this only when `observed_usd` is null.
 * @property {number|null} attempts_spend_usd Audit sum of billed attempts. Replay does not add this on top of the spend field.
 * @property {number} attempts_count_billed Attempts included in `attempts_spend_usd`. Zero when omitted.
 * @property {number|null} held_usd Explicit unknown spend. Zero is a booked hold, not a skipped row.
 * @property {boolean} billing_unknown True when the hold is the zero placeholder rather than a caller-supplied amount.
 * @property {boolean} strict_bare_json
 * @property {boolean} fenced_json_valid
 * @property {boolean} invalid_format True only when HTTP is 2xx and `parsed.ok` is not true.
 * @property {boolean} transport_error True when `http_status` is missing or outside 200–299.
 * @property {string|null} raw_answer
 * @property {string|null} reasoning_summary
 * @property {string|null} error_message
 * @property {string|null} raw_provider_error
 * @property {unknown} prompt_block_reason
 * @property {boolean} should_stop_batch
 * @property {true} synthetic_confirmed
 */

/**
 * @typedef {object} ResearchJournal
 * @property {(record: object) => object} append Writes one JSON object and one trailing newline.
 * @property {() => object[]} readAll Parses every non-empty line. A corrupt line throws.
 * @property {(idField?: string) => Set<unknown>} completedIds Ids whose result was an HTTP 2xx dispatch.
 */

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function plainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function stampAt(value) {
  if (value == null) return Date.now();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.getTime();
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  throw new TypeError('at must be a finite millisecond timestamp or a parseable date');
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function httpAccepted(value) {
  return Number.isInteger(value) && /** @type {number} */ (value) >= 200 && /** @type {number} */ (value) < 300;
}

/**
 * @param {string} name
 * @param {unknown} value
 * @returns {number|null}
 */
function nullableUsd(name, value) {
  if (value == null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative finite number or null`);
  }
  return value;
}

/**
 * Uses the first present numeric field. An explicit null does not hide a later alias.
 * @param {Record<string, unknown>} source
 * @param {string[]} names
 * @returns {number|null}
 */
function readProvidedUsd(source, names) {
  for (const name of names) {
    if (!Object.hasOwn(source, name) || source[name] == null) continue;
    return nullableUsd(name, source[name]);
  }
  return null;
}

/**
 * Keeps a measured amount and a hold from both entering the same replay.
 * A missing hold becomes zero with `billing_unknown` so `loadFromJournalLines` does not skip the row.
 * @param {Record<string, unknown>} source
 * @returns {{ observed_usd: number|null, estimated_usd: number|null, held_usd: number|null, billing_unknown: boolean }}
 */
function journalSpendFields(source) {
  const observedUsd = readProvidedUsd(source, ['observed_usd', 'observedUsd']);
  const estimatedUsd = readProvidedUsd(source, ['estimated_usd', 'estimatedUsd']);
  if (observedUsd != null || estimatedUsd != null) {
    return {
      observed_usd: observedUsd,
      estimated_usd: estimatedUsd,
      held_usd: null,
      billing_unknown: false,
    };
  }
  const hold = readProvidedUsd(source, ['estimatedHoldUsd', 'estimated_hold_usd', 'held_usd', 'heldUsd']);
  if (hold == null) {
    // * Zero is an explicit unknown charge. A null hold would be ignored by the guard.
    return { observed_usd: null, estimated_usd: null, held_usd: 0, billing_unknown: true };
  }
  return { observed_usd: null, estimated_usd: null, held_usd: hold, billing_unknown: false };
}

/**
 * @param {string} name
 * @param {unknown} value
 * @returns {number|null}
 */
function nullableNumber(name, value) {
  if (value == null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${name} must be a finite number or null`);
  }
  return value;
}

/**
 * @param {string} name
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function nonNegativeNumber(name, value, fallback) {
  if (value == null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative finite number`);
  }
  return value;
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function attemptCount(value) {
  if (value == null) return 1;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError('attempts must be a positive safe integer');
  }
  return value;
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function billedAttemptCount(value) {
  if (value == null) return 0;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError('attempts_count_billed must be a non-negative safe integer');
  }
  return value;
}

/**
 * @param {unknown} value
 * @returns {(number|null)[]}
 */
function retryHistoryOf(value) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new TypeError('retry_history must be an array');
  return value.map((status, index) => {
    if (status == null) return null;
    if (!Number.isInteger(status)) {
      throw new TypeError(`retry_history[${index}] must be an integer status or null`);
    }
    return status;
  });
}

/**
 * @param {Record<string, unknown>} source
 * @param {string} name
 * @returns {number|null}
 */
function readOptionalUsd(source, name) {
  if (!Object.hasOwn(source, name) || source[name] == null) return null;
  return nullableUsd(name, source[name]);
}

/**
 * Books one replay amount for the whole dispatch.
 * `DailyBudgetGuard` reads `observed_usd` when it is non-null and does not also add `estimated_usd`.
 * When more than one attempt was billed, the larger `attempts_spend_usd` replaces that single field:
 * `observed_usd` if the final attempt reported one, otherwise `estimated_usd`.
 * A final attempt with neither measured amount still books the sum as `estimated_usd`.
 * @param {Record<string, unknown>} source
 * @returns {{ observed_usd: number|null, estimated_usd: number|null, held_usd: number|null, billing_unknown: boolean, attempts_spend_usd: number|null, attempts_count_billed: number }}
 */
function journalReplaySpend(source) {
  const fields = journalSpendFields(source);
  const attempts = attemptCount(source.attempts);
  const spendSum = readOptionalUsd(source, 'attempts_spend_usd');
  const billed = {
    attempts_spend_usd: spendSum,
    attempts_count_billed: billedAttemptCount(source.attempts_count_billed),
  };
  if (attempts <= 1 || spendSum == null) return { ...fields, ...billed };
  if (fields.observed_usd != null) {
    // * The guard would ignore a side estimated adjustment, so the whole sum replaces observed_usd.
    if (spendSum > fields.observed_usd) fields.observed_usd = spendSum;
    return { ...fields, ...billed };
  }
  if (fields.estimated_usd != null) {
    if (spendSum > fields.estimated_usd) fields.estimated_usd = spendSum;
    return { ...fields, ...billed };
  }
  if (spendSum > 0) {
    return {
      observed_usd: null,
      estimated_usd: spendSum,
      held_usd: null,
      billing_unknown: false,
      ...billed,
    };
  }
  return { ...fields, ...billed };
}

/**
 * A cell is completed when some `event: 'result'` row has `ok === true` and an HTTP status in 200–299.
 * Grade, `invalid_format`, and fenced JSON do not matter.
 * Rows with `status` `failed` or `provider_error` do not complete a cell, so a later resume retries them.
 * A later success keeps the id. A later failure does not remove it.
 * `should_stop_batch` does not by itself complete or exclude an id. The runner stops the series on that flag.
 * @param {object[]} records
 * @param {string} idField
 * @returns {Set<unknown>}
 */
function completedIdSet(records, idField) {
  /** @type {Set<unknown>} */
  const ids = new Set();
  for (const record of records) {
    if (!plainObject(record)) continue;
    const source = /** @type {Record<string, unknown>} */ (record);
    if (source.event !== 'result') continue;
    if (source.ok !== true || !httpAccepted(source.http_status)) continue;
    if (source.status === 'failed' || source.status === 'provider_error') continue;
    const id = source[idField];
    if (id != null) ids.add(id);
  }
  return ids;
}

/**
 * Creates a synchronous JSONL journal. `append` stamps `at` with `Date.now` when the record omits it.
 * The parent directory must already exist.
 * @param {string} filePath
 * @returns {ResearchJournal}
 */
export function createJournal(filePath) {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    throw new TypeError('filePath must be a non-empty string');
  }

  /**
   * Parses journal text. `JSON.parse` here reads our JSONL ledger, not model output.
   * @param {string} text
   * @returns {object[]}
   */
  function parseJournalText(text) {
    const records = [];
    const lines = text.replace(/^\uFEFF/u, '').split(/\r?\n/u);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index].trim();
      if (line.length === 0) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        throw new SyntaxError(`journal line ${index + 1} is not valid JSON`);
      }
      if (!plainObject(record)) throw new SyntaxError(`journal line ${index + 1} is not an object`);
      records.push(record);
    }
    return records;
  }

  /**
   * @returns {object[]}
   */
  function readAll() {
    if (!existsSync(filePath)) return [];
    return parseJournalText(readFileSync(filePath, 'utf8'));
  }

  return {
    /**
     * @param {object} record
     * @returns {object}
     */
    append(record) {
      if (!plainObject(record)) throw new TypeError('journal record must be an object');
      const stamped = { ...record, at: stampAt(/** @type {{ at?: unknown }} */ (record).at) };
      const line = JSON.stringify(stamped);
      if (typeof line !== 'string') throw new TypeError('journal record is not serializable');
      appendFileSync(filePath, `${line}\n`, 'utf8');
      return stamped;
    },

    readAll,

    /**
     * @param {string} [idField]
     * @returns {Set<unknown>}
     */
    completedIds(idField = 'cell_id') {
      if (typeof idField !== 'string' || idField.length === 0) {
        throw new TypeError('idField must be a non-empty string');
      }
      return completedIdSet(readAll(), idField);
    },
  };
}

/**
 * Replaces the guard ledger with spend from the journal files that exist.
 * Missing paths are skipped. Lines are concatenated in path order and replayed once.
 * An empty selection clears the ledger. A corrupt file leaves the previous ledger in place.
 * `DailyBudgetGuard` replays numeric `held_usd`, including zero. `billing_unknown` is not a spend amount.
 * @param {{ loadFromJournalLines: (lines: string) => void, summary?: () => object }} guard
 * @param {string[]} filePaths
 * @returns {object|undefined}
 */
export function loadBudgetFromJournals(guard, filePaths) {
  if (!plainObject(guard) || typeof guard.loadFromJournalLines !== 'function') {
    throw new TypeError('guard must provide loadFromJournalLines');
  }
  if (!Array.isArray(filePaths)) throw new TypeError('filePaths must be an array');
  /** @type {string[]} */
  const pieces = [];
  for (const filePath of filePaths) {
    if (typeof filePath !== 'string' || filePath.length === 0) {
      throw new TypeError('journal path must be a non-empty string');
    }
    if (!existsSync(filePath)) continue;
    pieces.push(readFileSync(filePath, 'utf8'));
  }
  guard.loadFromJournalLines(pieces.join('\n'));
  return typeof guard.summary === 'function' ? guard.summary() : undefined;
}

/**
 * Builds one synthetic result row from a normalized dispatch object.
 * `raw_answer` and `reasoning_summary` are copied from `audit` without a second redaction.
 * `strict_bare_json` and `fenced_json_valid` follow the v5 parser flags.
 * `invalid_format` is true only when the HTTP status is 2xx and `parsed.ok` is not true.
 * A missing status or any non-2xx status sets `invalid_format` false and `transport_error` true.
 * When both measured amounts are null, `estimatedHoldUsd` or `held_usd` becomes the hold.
 * With neither supplied, `held_usd` is 0 and `billing_unknown` is true so replay does not skip the row.
 * A measured `observed_usd` or `estimated_usd` leaves `held_usd` null so the guard cannot add the hold again.
 * `queue_wait_ms`, `attempts`, and `retry_history` are copied from the dispatch. Missing values become 0, 1, and [].
 * `attempts_spend_usd` is stored for audit and is not added a second time during replay.
 * When `attempts` is greater than 1 and that sum exceeds the final measured amount, the replay field becomes the sum.
 * @param {object} input
 * @returns {ResultRecord}
 */
export function makeResultRecord(input) {
  if (!plainObject(input)) throw new TypeError('makeResultRecord expects an object');
  const source = /** @type {Record<string, unknown>} */ (input);
  if (typeof source.wave !== 'string' || source.wave.length === 0) {
    throw new TypeError('wave must be a non-empty string');
  }
  if (typeof source.arm !== 'string' || source.arm.length === 0) {
    throw new TypeError('arm must be a non-empty string');
  }
  if (typeof source.cell_id !== 'string' && typeof source.cell_id !== 'number') {
    throw new TypeError('cell_id must be a string or number');
  }
  if (typeof source.cell_id === 'string' && source.cell_id.length === 0) {
    throw new TypeError('cell_id must be a non-empty string or a number');
  }
  if (typeof source.route !== 'string' || source.route.length === 0) {
    throw new TypeError('route must be a non-empty string');
  }
  if (typeof source.model !== 'string' || source.model.length === 0) {
    throw new TypeError('model must be a non-empty string');
  }
  if (typeof source.ok !== 'boolean') throw new TypeError('ok must be a boolean');
  const audit = plainObject(source.audit) ? /** @type {Record<string, unknown>} */ (source.audit) : null;
  if (audit?.synthetic_confirmed !== true) {
    throw new Error('STOP_GUARD: raw answer archival requires explicit syntheticConfirmed === true');
  }
  const parsed = plainObject(source.parsed) ? /** @type {{ ok?: unknown, strictBare?: unknown, fenced?: unknown }} */ (source.parsed) : null;
  const diagnostics = plainObject(source.diagnostics) ? /** @type {Record<string, unknown>} */ (source.diagnostics) : null;
  const parsedOk = parsed?.ok === true;
  const httpStatus = nullableNumber('http_status', source.http_status);
  const httpOk = httpAccepted(httpStatus);
  // * Format is scored only after HTTP 2xx. Any other outcome is a transport failure.
  const invalidFormat = httpOk && !parsedOk;
  const transportError = !httpOk;
  return {
    event: 'result',
    wave: source.wave,
    cell_id: source.cell_id,
    arm: source.arm,
    at: stampAt(source.at),
    route: source.route,
    model: source.model,
    service_tier: typeof source.service_tier === 'string' ? source.service_tier : null,
    effort: typeof source.effort === 'string' ? source.effort : null,
    ok: source.ok,
    http_status: httpStatus,
    api_ms: nullableNumber('api_ms', source.api_ms),
    queue_wait_ms: nonNegativeNumber('queue_wait_ms', source.queue_wait_ms, 0),
    attempts: attemptCount(source.attempts),
    retry_history: retryHistoryOf(source.retry_history),
    usage: plainObject(source.usage) ? { .../** @type {object} */ (source.usage) } : null,
    ...journalReplaySpend(source),
    strict_bare_json: parsedOk && parsed?.strictBare === true,
    fenced_json_valid: parsedOk && parsed?.fenced === true,
    invalid_format: invalidFormat,
    transport_error: transportError,
    raw_answer: typeof audit.raw_answer === 'string' || audit.raw_answer == null ? /** @type {string|null} */ (audit.raw_answer ?? null) : null,
    reasoning_summary: typeof audit.reasoning_summary === 'string' || audit.reasoning_summary == null
      ? /** @type {string|null} */ (audit.reasoning_summary ?? null)
      : null,
    error_message: typeof source.error_message === 'string'
      ? source.error_message
      : typeof diagnostics?.error_message === 'string'
        ? diagnostics.error_message
        : null,
    raw_provider_error: typeof diagnostics?.raw_provider_error === 'string'
      ? diagnostics.raw_provider_error
      : typeof source.raw_provider_error === 'string'
        ? source.raw_provider_error
        : null,
    prompt_block_reason: source.prompt_block_reason !== undefined
      ? source.prompt_block_reason
      : diagnostics?.prompt_block_reason ?? null,
    should_stop_batch: source.should_stop_batch === true || diagnostics?.should_stop_batch === true,
    synthetic_confirmed: true,
  };
}

/**
 * Throws `daily_soft_stop_reached` when the guard refuses the next call.
 * This check does not record a hold. The caller journals spend after the dispatch.
 * @param {{ canDispatch: (options: { estimatedNextCallUsd: number }) => { allowed?: boolean } }} guard
 * @param {number} estimatedNextCallUsd
 * @returns {{ allowed: true }}
 */
export function assertBudget(guard, estimatedNextCallUsd) {
  if (!plainObject(guard) || typeof guard.canDispatch !== 'function') {
    throw new TypeError('guard must provide canDispatch');
  }
  const decision = guard.canDispatch({ estimatedNextCallUsd });
  if (decision?.allowed !== true) throw new Error('daily_soft_stop_reached');
  return decision;
}
