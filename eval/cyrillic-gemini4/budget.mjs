import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PATHS } from './config.mjs';

export const HARD_MAX_USD = 25;
export const SOFT_STOP_USD = 24.8;
export const MIN_VISION_TOKENS_PER_PAGE = 1078;
export const FLEX_RATES = Object.freeze({
  'google/gemini-4-hydrogen': Object.freeze({ input: 0.75, output: 3.75, cacheRead: 0.0375, cacheWriteFuture: 0.9375 }),
  'google/gemini-4-neon': Object.freeze({ input: 1.5, output: 7.5, cacheRead: 0.075, cacheWriteFuture: 1.875 }),
});
export const PHASE_ENVELOPES = Object.freeze({
  smoke_pilot: 0.3,
  // Lead allocation sums to the $24.80 soft stop; the $25 hard cap remains authoritative.
  phase1: 9,
  phase2_hydrogen: 12,
  cache: 1,
  neon: 2.5,
});
export const RESULTS_DIR = join(PATHS.root, 'results');
export const DEFAULT_LEDGER_PATH = join(RESULTS_DIR, 'raw.jsonl');

function fail(message) {
  throw new Error(`[budget] ${message}`);
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function rounded(value) {
  return Math.round(value * 1e9) / 1e9;
}

export class BudgetExhausted extends Error {
  constructor(message, details) {
    super(`[budget] budget_exhausted: ${message}`);
    this.name = 'BudgetExhausted';
    this.code = 'budget_exhausted';
    this.details = details;
  }
}

export function requestHash(body) {
  return createHash('sha256').update(JSON.stringify(body)).digest('hex');
}

export function requestIdentity(record, wireHash = record.request_sha256) {
  if (typeof wireHash !== 'string' || wireHash.length === 0) fail('request identity requires wire request_sha256');
  const semantic = {
    phase: record.phase,
    suite: record.suite,
    item: record.item,
    arm: record.arm,
    geometry: record.geometry,
    codec: record.codec ?? 'png',
    api: record.api ?? 'chat',
  };
  for (const [field, value] of Object.entries(semantic)) if (typeof value !== 'string' || value.length === 0) fail(`request identity field ${field} is missing`);
  return createHash('sha256').update(`${JSON.stringify(semantic)}:${wireHash}`).digest('hex');
}

export function estimateRequestCost({ model, textTokenUpperBound = 0, imagePages = 0, measuredVisionTokensPerPage = null, maxTokens }) {
  const rates = FLEX_RATES[model];
  if (!rates) fail(`no conservative Flex rates for model ${model}`);
  if (!finite(textTokenUpperBound) || !Number.isInteger(imagePages) || imagePages < 0 || !finite(maxTokens)) fail('invalid reservation inputs');
  const perPage = Math.max(MIN_VISION_TOKENS_PER_PAGE, finite(measuredVisionTokensPerPage) ? measuredVisionTokensPerPage : 0);
  const imageTokens = perPage * imagePages;
  const inputTokens = Math.ceil(textTokenUpperBound) + Math.ceil(imageTokens);
  const inputCost = inputTokens * rates.input / 1e6;
  const outputCost = Math.ceil(maxTokens) * rates.output / 1e6;
  return {
    model,
    input_rate_per_million: rates.input,
    output_rate_per_million: rates.output,
    text_token_upper_bound: Math.ceil(textTokenUpperBound),
    image_pages: imagePages,
    vision_token_bound_per_page: perPage,
    image_token_upper_bound: Math.ceil(imageTokens),
    max_tokens: Math.ceil(maxTokens),
    estimated_max_usd: rounded(inputCost + outputCost),
  };
}

export function estimateObservedCost(model, usage, fallbackEstimate) {
  const rates = FLEX_RATES[model];
  if (!rates) fail(`no observed-cost rates for model ${model}`);
  if (!usage || !finite(usage.prompt_tokens) || !finite(usage.completion_tokens)) {
    return finite(fallbackEstimate) ? fallbackEstimate : null;
  }
  const cached = finite(usage.cached_tokens) ? Math.min(usage.cached_tokens, usage.prompt_tokens) : 0;
  const uncached = Math.max(0, usage.prompt_tokens - cached);
  const cacheWrite = finite(usage.cache_write_tokens) ? usage.cache_write_tokens : 0;
  // Conservative: unknown write pricing is charged at the full input rate even in Dec 2026.
  const output = usage.completion_tokens + (finite(usage.reasoning_tokens) && usage.reasoning_included_in_completion === false ? usage.reasoning_tokens : 0);
  return rounded(uncached * rates.input / 1e6 + cached * rates.cacheRead / 1e6 + cacheWrite * rates.input / 1e6 + output * rates.output / 1e6);
}

export function conservativeCharge(record) {
  if (record.event !== 'completion') return 0;
  if (record.billing_status === 'not_billed') return 0;
  if (record.billing_status === 'confirmed' && finite(record.cost?.actual_usd)) return record.cost.actual_usd;
  if ((record.billing_status === 'ambiguous' || record.billing_status === 'estimated') && finite(record.cost?.estimated_usd)) return record.cost.estimated_usd;
  // A malformed billing record must never make spend look cheaper.
  return HARD_MAX_USD;
}

export function readLedger(path = DEFAULT_LEDGER_PATH) {
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, 'utf8');
  if (raw.length === 0) return [];
  const lines = raw.split('\n');
  if (lines.at(-1) !== '') fail(`${path} has an unterminated final JSONL record; refusing to discard possible spend`);
  const records = [];
  for (let index = 0; index < lines.length - 1; index++) {
    if (lines[index].length === 0) fail(`${path} contains an empty line at ${index + 1}`);
    try {
      records.push(JSON.parse(lines[index]));
    } catch (error) {
      throw new Error(`[budget] malformed JSONL at ${path}:${index + 1}; fail closed`, { cause: error });
    }
  }
  return records;
}

export function successfulRequests(records) {
  const successes = new Set();
  for (const record of records) {
    if (record.event === 'completion' && record.status === 'success' && record.technical_error !== true && typeof record.request_sha256 === 'string') {
      // Old records derive the same semantic identity from existing fields; probe and phase1 never alias.
      successes.add(record.request_identity ?? requestIdentity(record));
    }
  }
  return successes;
}

const ATOMIC_RENAME_ATTEMPTS = 8;
const ATOMIC_RENAME_BASE_DELAY_MS = 25;
const ATOMIC_RENAME_MAX_DELAY_MS = 250;
const ATOMIC_WAIT_CELL = new Int32Array(new SharedArrayBuffer(4));
let atomicSequence = 0;

function atomicRenameFailure(path, temporary, error, attempts) {
  return new Error(
    `[budget] atomic rename failed after ${attempts} attempt(s): ${temporary} -> ${path}: ${error.code ?? error.message}; temporary file retained at ${temporary}`,
    { cause: error },
  );
}

export function atomicJson(path, value) {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true });
  const temporary = `${path}.${process.pid}.${atomicSequence++}.tmp`;
  const serialized = `${JSON.stringify(value, null, 2)}\n`;
  // wx prevents a stale PID/sequence collision from overwriting retained diagnostic evidence.
  const descriptor = openSync(temporary, 'wx');
  try {
    writeFileSync(descriptor, serialized, 'utf8');
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  for (let attempt = 1; attempt <= ATOMIC_RENAME_ATTEMPTS; attempt++) {
    try {
      renameSync(temporary, path);
      return;
    } catch (error) {
      const retryable = ['EPERM', 'EACCES', 'EBUSY'].includes(error?.code);
      if (!retryable) throw atomicRenameFailure(path, temporary, error, attempt);
      if (attempt === ATOMIC_RENAME_ATTEMPTS) throw atomicRenameFailure(path, temporary, error, attempt);
      const delay = Math.min(ATOMIC_RENAME_BASE_DELAY_MS * 2 ** (attempt - 1), ATOMIC_RENAME_MAX_DELAY_MS);
      Atomics.wait(ATOMIC_WAIT_CELL, 0, 0, delay);
    }
  }
}

export class BudgetLedger {
  constructor({ path = DEFAULT_LEDGER_PATH, concurrency = 3 } = {}) {
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) fail('concurrency must be an integer 1..16');
    this.path = path;
    this.concurrency = concurrency;
    this.records = readLedger(path);
    this.inFlight = new Map();
    this.sequence = 0;
  }

  spent(envelope = null) {
    let confirmed = 0;
    let ambiguous = 0;
    let estimated = 0;
    for (const record of this.records) {
      if (envelope !== null && record.envelope !== envelope) continue;
      const charge = conservativeCharge(record);
      if (record.billing_status === 'confirmed') confirmed += charge;
      else if (record.billing_status === 'ambiguous') ambiguous += charge;
      else if (record.billing_status === 'estimated') estimated += charge;
      else if (record.event === 'completion' && record.billing_status !== 'not_billed') ambiguous += charge;
    }
    return { confirmed: rounded(confirmed), ambiguous: rounded(ambiguous), estimated: rounded(estimated), total: rounded(confirmed + ambiguous + estimated) };
  }

  reserved(envelope = null) {
    let value = 0;
    for (const reservation of this.inFlight.values()) {
      if (envelope === null || reservation.envelope === envelope) value += reservation.estimated_max_usd;
    }
    return rounded(value);
  }

  snapshot() {
    const spent = this.spent();
    const byEnvelope = Object.fromEntries(Object.entries(PHASE_ENVELOPES).map(([name, limit]) => [name, {
      limit_usd: limit,
      ...this.spent(name),
      reserved_usd: this.reserved(name),
    }]));
    return {
      hard_max_usd: HARD_MAX_USD,
      soft_stop_usd: SOFT_STOP_USD,
      ...spent,
      reserved_usd: this.reserved(),
      projected_usd: rounded(spent.total + this.reserved()),
      by_envelope: byEnvelope,
    };
  }

  reserve({ envelope, model, textTokenUpperBound, imagePages, measuredVisionTokensPerPage, maxTokens }) {
    if (!Object.hasOwn(PHASE_ENVELOPES, envelope)) fail(`unknown phase envelope ${envelope}`);
    const estimate = estimateRequestCost({ model, textTokenUpperBound, imagePages, measuredVisionTokensPerPage, maxTokens });
    if (this.inFlight.size >= this.concurrency) fail('dispatch attempted above configured concurrency');
    const spent = this.spent();
    if (spent.total >= HARD_MAX_USD) {
      throw new BudgetExhausted(`hard max $${HARD_MAX_USD.toFixed(2)} reached`, { scope: 'global', spent });
    }
    const projected = spent.total + this.reserved() + estimate.estimated_max_usd;
    if (projected > SOFT_STOP_USD + 1e-12) {
      throw new BudgetExhausted(`soft stop: confirmed+ambiguous+estimated+reserved+next=$${projected.toFixed(6)} > $${SOFT_STOP_USD.toFixed(2)}`, {
        scope: 'global', spent, reserved_usd: this.reserved(), next: estimate,
      });
    }
    const phaseSpent = this.spent(envelope).total;
    const phaseProjected = phaseSpent + this.reserved(envelope) + estimate.estimated_max_usd;
    if (phaseProjected > PHASE_ENVELOPES[envelope] + 1e-12) {
      throw new BudgetExhausted(`phase ${envelope}: projected $${phaseProjected.toFixed(6)} > envelope $${PHASE_ENVELOPES[envelope].toFixed(2)}; reduce scope explicitly with --limit or stop`, {
        scope: envelope, phase_spent_usd: phaseSpent, phase_reserved_usd: this.reserved(envelope), next: estimate,
      });
    }
    const id = `${process.pid}-${Date.now()}-${this.sequence++}`;
    const reservation = { id, envelope, ...estimate };
    this.inFlight.set(id, reservation);
    return reservation;
  }

  release(reservation) {
    if (reservation) this.inFlight.delete(reservation.id);
  }

  append(record) {
    if (record.event === 'completion') {
      if (typeof record.request_sha256 !== 'string' || typeof record.run !== 'string' || typeof record.envelope !== 'string') fail('completion ledger record lacks request identity');
      if (!['success', 'error'].includes(record.status)) fail('completion status must be success or error');
      if (!['confirmed', 'ambiguous', 'estimated', 'not_billed'].includes(record.billing_status)) fail('invalid billing status');
      const charge = conservativeCharge(record);
      if (!finite(charge)) fail('invalid conservative charge');
    }
    mkdirSync(RESULTS_DIR, { recursive: true });
    const line = `${JSON.stringify({ schema_version: 1, ...record })}\n`;
    // Synchronous append serializes all in-process workers and preserves a durable JSONL boundary.
    appendFileSync(this.path, line, 'utf8');
    this.records.push(record);
    const total = this.spent().total;
    if (total >= HARD_MAX_USD) {
      throw new BudgetExhausted(`recorded conservative spend $${total.toFixed(6)} reached hard max; no further dispatch`, { scope: 'global', total });
    }
  }

  hasSuccessful(identity) {
    return successfulRequests(this.records).has(identity);
  }
}

export function dryRunBudget(estimates, envelope, ledger = new BudgetLedger(), newEstimatedMax = null, newCalls = null, newPages = null) {
  if (!Object.hasOwn(PHASE_ENVELOPES, envelope)) fail(`unknown envelope ${envelope}`);
  const estimatedMax = rounded(estimates.reduce((sum, estimate) => sum + estimate.estimated_max_usd, 0));
  const pages = estimates.reduce((sum, estimate) => sum + estimate.image_pages, 0);
  const effectiveNew = newEstimatedMax === null ? estimatedMax : rounded(newEstimatedMax);
  const globalSpent = ledger.spent();
  const envelopeSpent = ledger.spent(envelope);
  const globalProjected = rounded(globalSpent.total + ledger.reserved() + effectiveNew);
  const envelopeProjected = rounded(envelopeSpent.total + ledger.reserved(envelope) + effectiveNew);
  return {
    calls: estimates.length,
    pages,
    estimated_max_usd: estimatedMax,
    new_calls: newCalls ?? estimates.length,
    new_pages: newPages ?? pages,
    new_estimated_max_usd: effectiveNew,
    durable_global_spend_usd: globalSpent,
    durable_envelope_spend_usd: envelopeSpent,
    reserved_usd: ledger.reserved(),
    envelope_reserved_usd: ledger.reserved(envelope),
    remaining_envelope_usd: rounded(Math.max(0, PHASE_ENVELOPES[envelope] - envelopeSpent.total - ledger.reserved(envelope))),
    remaining_global_usd: rounded(Math.max(0, SOFT_STOP_USD - globalSpent.total - ledger.reserved())),
    projected_envelope_usd: envelopeProjected,
    projected_global_usd: globalProjected,
    envelope,
    envelope_usd: PHASE_ENVELOPES[envelope],
    envelope_exceeded: envelopeProjected > PHASE_ENVELOPES[envelope],
    soft_stop_exceeded: globalProjected > SOFT_STOP_USD,
    hard_max_exceeded: globalProjected > HARD_MAX_USD,
  };
}
