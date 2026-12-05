import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  BudgetExhausted,
  FLEX_RATES,
  atomicJson,
  readLedger,
  requestHash,
} from '../budget.mjs';
import {
  REPO_ROOT,
  V2_HARD_MAX_USD,
  V2_MIN_VISION_TOKENS_PER_PAGE,
  V2_PATHS,
  V2_PER_MESSAGE_TOKEN_OVERHEAD,
  V2_PHASE_ENVELOPES,
  V2_SOFT_STOP_USD,
  V2_TEXT_TOKEN_CHAR_MULTIPLIER,
} from './config-v2.mjs';

const LOCK_WAIT_CELL = new Int32Array(new SharedArrayBuffer(4));
const LOCK_MAX_ATTEMPTS = 240;
const LOCK_WAIT_MS = 25;
const EMPTY_LOCK_STALE_MS = 10_000;

function fail(message, code = 'budget_v2_error') {
  const error = new Error(`[budget-v2] ${message}`);
  error.code = code;
  throw error;
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function rounded(value) {
  return Math.round(value * 1e9) / 1e9;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function durableAppendLine(filePath, record) {
  mkdirSync(dirname(filePath), { recursive: true });
  const fd = openSync(filePath, 'a');
  try {
    writeFileSync(fd, `${JSON.stringify(record)}\n`, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function parseDotEnv(envPath) {
  const vars = {};
  if (!existsSync(envPath)) return vars;
  const raw = readFileSync(envPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (key !== 'OPENROUTER_TOOLS_API_KEY' && key !== 'OPENROUTER_KEY') continue;
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (value.length > 0) vars[key] = value;
  }
  return vars;
}

export function loadResearchEnv(env = process.env, { allowKeyAlias = false, envPath = join(REPO_ROOT, '.env') } = {}) {
  const fileVars = parseDotEnv(envPath);
  const toolsKey =
    (typeof env.OPENROUTER_TOOLS_API_KEY === 'string' && env.OPENROUTER_TOOLS_API_KEY.length > 0
      ? env.OPENROUTER_TOOLS_API_KEY
      : null) ??
    fileVars.OPENROUTER_TOOLS_API_KEY ??
    null;

  if (toolsKey) {
    return { OPENROUTER_TOOLS_API_KEY: toolsKey };
  }

  if (allowKeyAlias) {
    const aliasKey =
      (typeof env.OPENROUTER_KEY === 'string' && env.OPENROUTER_KEY.length > 0 ? env.OPENROUTER_KEY : null) ??
      fileVars.OPENROUTER_KEY ??
      null;
    if (aliasKey) {
      return { OPENROUTER_KEY: aliasKey };
    }
  }

  return {};
}

export function conservativeChargeV2(record) {
  if (record.event !== 'completion') return 0;
  if (record.billing_status === 'not_billed') return 0;
  if (record.billing_status === 'confirmed' && finite(record.cost?.actual_usd)) return record.cost.actual_usd;
  if ((record.billing_status === 'ambiguous' || record.billing_status === 'estimated') && finite(record.cost?.estimated_usd)) {
    return record.cost.estimated_usd;
  }
  return V2_HARD_MAX_USD;
}

/**
 * Stable logical job identity (independent of maxTokens retry bumps) so a job already solved
 * at 8192 tokens is never re-dispatched at 4096 tokens on a subsequent resume.
 */
export function v2LogicalJobId(record) {
  const fields = {
    run: record.run,
    phase: record.phase,
    suite: record.suite,
    item: record.item,
    arm: record.arm,
    geometry: record.geometry,
    codec: record.codec ?? 'png',
    api: record.api ?? 'chat',
    series: record.series ?? 1,
  };
  for (const [key, value] of Object.entries(fields)) {
    if ((typeof value !== 'string' && typeof value !== 'number') || String(value).length === 0) {
      fail(`missing logical job field ${key}`);
    }
  }
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

export function v2RequestIdentity(record, wireHash = record.request_sha256) {
  if (typeof wireHash !== 'string' || wireHash.length === 0) fail('wireHash is required');
  return createHash('sha256').update(`${v2LogicalJobId(record)}:${wireHash}`).digest('hex');
}

export function estimateV2RequestCost({
  model,
  textCodepoints = 0,
  messageCount = 1,
  imagePages = 0,
  maxTokens,
}) {
  const rates = FLEX_RATES[model];
  if (!rates) fail(`unsupported model ${model}`);
  if (
    !finite(textCodepoints) ||
    !Number.isInteger(messageCount) ||
    messageCount < 1 ||
    !Number.isInteger(imagePages) ||
    imagePages < 0 ||
    !finite(maxTokens)
  ) {
    fail('invalid v2 reservation inputs');
  }
  const textTokenUpperBound =
    Math.ceil(textCodepoints * V2_TEXT_TOKEN_CHAR_MULTIPLIER) + messageCount * V2_PER_MESSAGE_TOKEN_OVERHEAD;
  const imageTokenUpperBound = imagePages * V2_MIN_VISION_TOKENS_PER_PAGE;
  const inputTokens = textTokenUpperBound + imageTokenUpperBound;
  const inputCost = inputTokens * rates.input / 1e6;
  const outputCost = Math.ceil(maxTokens) * rates.output / 1e6;
  return {
    model,
    input_rate_per_million: rates.input,
    output_rate_per_million: rates.output,
    text_token_upper_bound: textTokenUpperBound,
    image_pages: imagePages,
    vision_token_bound_per_page: V2_MIN_VISION_TOKENS_PER_PAGE,
    image_token_upper_bound: imageTokenUpperBound,
    max_tokens: Math.ceil(maxTokens),
    estimated_max_usd: rounded(inputCost + outputCost),
  };
}

function tryReclaimStaleLock(lockPath) {
  try {
    const stat = statSync(lockPath);
    const raw = readFileSync(lockPath, 'utf8').trim();
    let isStale = false;
    if (raw.length === 0) {
      // * Empty lock left by crash between openSync and writeFileSync becomes stale after grace window.
      isStale = Date.now() - stat.mtimeMs > EMPTY_LOCK_STALE_MS;
    } else {
      const meta = JSON.parse(raw);
      isStale = Number.isInteger(meta?.pid) && !isPidAlive(meta.pid);
    }
    if (!isStale) return false;
    // * Atomically rename stale lock before unlinking so two reclaimers can never delete a fresh lock.
    const graveyard = `${lockPath}.stale.${process.pid}.${Date.now()}`;
    renameSync(lockPath, graveyard);
    try { unlinkSync(graveyard); } catch { /* ignore */ }
    return true;
  } catch {
    return false;
  }
}

function withLedgerLock(lockPath, fn) {
  mkdirSync(dirname(lockPath), { recursive: true });
  let acquired = false;
  for (let attempt = 0; attempt < LOCK_MAX_ATTEMPTS; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx');
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }), 'utf8');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      acquired = true;
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      if (tryReclaimStaleLock(lockPath)) continue;
      Atomics.wait(LOCK_WAIT_CELL, 0, 0, LOCK_WAIT_MS);
    }
  }
  if (!acquired) fail(`could not acquire ledger lock ${lockPath} after ${LOCK_MAX_ATTEMPTS} attempts`, 'lock_timeout');
  try {
    return fn();
  } finally {
    try { unlinkSync(lockPath); } catch { /* already cleaned */ }
  }
}

/**
 * Computes durable spend across all completions and unresolved pre-dispatch reservations.
 * A reservation remains active across multi-attempt 429 retries until an explicit terminal
 * `reservation_settled` or `reservation_cancelled` event is persisted for its `attempt_id`.
 */
export function computeLedgerSpendV2(records, envelope = null) {
  let confirmed = 0;
  let ambiguous = 0;
  let estimated = 0;

  const terminalAttemptIds = new Set();
  for (const r of records) {
    if (
      (r.event === 'reservation_settled' || r.event === 'reservation_cancelled') &&
      typeof r.attempt_id === 'string'
    ) {
      terminalAttemptIds.add(r.attempt_id);
    }
  }

  for (const r of records) {
    if (envelope !== null && r.envelope !== envelope) continue;
    if (r.event === 'completion') {
      const charge = conservativeChargeV2(r);
      if (r.billing_status === 'confirmed') confirmed += charge;
      else if (r.billing_status === 'ambiguous') ambiguous += charge;
      else if (r.billing_status === 'estimated') estimated += charge;
      else if (r.billing_status !== 'not_billed') ambiguous += charge;
    } else if (r.event === 'reservation' && typeof r.attempt_id === 'string' && !terminalAttemptIds.has(r.attempt_id)) {
      ambiguous += finite(r.estimated_max_usd) ? r.estimated_max_usd : V2_HARD_MAX_USD;
    }
  }

  return {
    confirmed: rounded(confirmed),
    ambiguous: rounded(ambiguous),
    estimated: rounded(estimated),
    total: rounded(confirmed + ambiguous + estimated),
  };
}

export function successfulV2JobIds(records) {
  const identities = new Set();
  const logicalIds = new Set();
  for (const r of records) {
    if (r.event === 'completion' && r.status === 'success' && r.technical_error !== true) {
      if (typeof r.request_identity === 'string') identities.add(r.request_identity);
      if (typeof r.logical_job_id === 'string') logicalIds.add(r.logical_job_id);
    }
  }
  return { identities, logicalIds };
}

export class BudgetLedgerV2 {
  constructor({ path = V2_PATHS.ledger, lockPath = null, concurrency = 3 } = {}) {
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) {
      fail('concurrency must be 1..16');
    }
    this.path = path;
    this.lockPath = lockPath ?? `${path}.lock`;
    this.concurrency = concurrency;
    this.records = readLedger(path);
    this.inFlight = new Map();
    this.sequence = 0;
  }

  reload() {
    this.records = readLedger(this.path);
    return this.records;
  }

  spent(envelope = null) {
    return computeLedgerSpendV2(this.records, envelope);
  }

  snapshot() {
    this.reload();
    const spent = this.spent();
    const byEnvelope = Object.fromEntries(
      Object.entries(V2_PHASE_ENVELOPES).map(([name, limit]) => [
        name,
        { limit_usd: limit, ...this.spent(name) },
      ]),
    );
    return {
      hard_max_usd: V2_HARD_MAX_USD,
      soft_stop_usd: V2_SOFT_STOP_USD,
      ...spent,
      projected_usd: spent.total,
      by_envelope: byEnvelope,
    };
  }

  /**
   * Atomically locks the durable ledger, verifies in-process concurrency, checks whether the logical job
   * already succeeded or has an active in-flight reservation across ANY process, checks budget limits,
   * and durably fsyncs a `reservation` event BEFORE any network POST.
   * Returns `{ skipped: true }` if the logical job is already solved/in-flight, or `{ skipped: false, reservation }`.
   */
  reserveOrSkip({
    envelope,
    model,
    textCodepoints,
    messageCount,
    imagePages,
    maxTokens,
    run = null,
    item = null,
    requestIdentity = null,
    logicalJobId = null,
  }) {
    if (!Object.hasOwn(V2_PHASE_ENVELOPES, envelope)) fail(`unknown v2 envelope ${envelope}`);
    const estimate = estimateV2RequestCost({ model, textCodepoints, messageCount, imagePages, maxTokens });

    return withLedgerLock(this.lockPath, () => {
      if (this.inFlight.size >= this.concurrency) fail('dispatch exceeded concurrency limit', 'concurrency_limit');
      this.reload();

      // * Atomic cross-process duplicate check: never re-dispatch a completed or actively reserved logical job.
      const done = successfulV2JobIds(this.records);
      if (
        (requestIdentity && done.identities.has(requestIdentity)) ||
        (logicalJobId && done.logicalIds.has(logicalJobId))
      ) {
        return { skipped: true, reason: 'already_succeeded', reservation: null };
      }

      const terminal = new Set(
        this.records
          .filter((r) => r.event === 'reservation_settled' || r.event === 'reservation_cancelled')
          .map((r) => r.attempt_id),
      );
      if (
        logicalJobId &&
        this.records.some((r) => r.event === 'reservation' && r.logical_job_id === logicalJobId && !terminal.has(r.attempt_id))
      ) {
        return { skipped: true, reason: 'active_or_unresolved_reservation', reservation: null };
      }

      const spent = this.spent();
      if (spent.total >= V2_HARD_MAX_USD) {
        throw new BudgetExhausted(`v2 hard max $${V2_HARD_MAX_USD.toFixed(2)} reached`, { scope: 'global', spent });
      }
      const projected = spent.total + estimate.estimated_max_usd;
      if (projected > V2_SOFT_STOP_USD + 1e-12) {
        throw new BudgetExhausted(
          `v2 soft stop: projected $${projected.toFixed(6)} > $${V2_SOFT_STOP_USD.toFixed(2)}`,
          { scope: 'global', spent, next: estimate },
        );
      }
      const phaseSpent = this.spent(envelope).total;
      const phaseProjected = phaseSpent + estimate.estimated_max_usd;
      if (phaseProjected > V2_PHASE_ENVELOPES[envelope] + 1e-12) {
        throw new BudgetExhausted(
          `v2 envelope ${envelope}: projected $${phaseProjected.toFixed(6)} > $${V2_PHASE_ENVELOPES[envelope].toFixed(2)}`,
          { scope: envelope, phase_spent_usd: phaseSpent, next: estimate },
        );
      }

      const attemptId = `v2-${process.pid}-${Date.now()}-${this.sequence++}`;
      const record = {
        schema_version: 2,
        event: 'reservation',
        timestamp: new Date().toISOString(),
        attempt_id: attemptId,
        run,
        item,
        envelope,
        request_identity: requestIdentity,
        logical_job_id: logicalJobId,
        ...estimate,
      };
      durableAppendLine(this.path, record);
      this.records.push(record);
      const reservation = { id: attemptId, attempt_id: attemptId, envelope, ...estimate };
      this.inFlight.set(attemptId, reservation);
      return { skipped: false, reservation };
    });
  }

  /** Convenience wrapper for tests and non-deduplicated reservations. */
  reserve(args) {
    const out = this.reserveOrSkip(args);
    if (out.skipped) fail(`unexpected skip: ${out.reason}`);
    return out.reservation;
  }

  /**
   * Explicitly settles a reservation AFTER the entire logical call (including any 429 retries) has ended
   * and all billed attempt completion records have been persisted.
   */
  settleReservation(reservation) {
    if (!reservation) return;
    withLedgerLock(this.lockPath, () => {
      const rec = {
        schema_version: 2,
        event: 'reservation_settled',
        timestamp: new Date().toISOString(),
        attempt_id: reservation.attempt_id,
        envelope: reservation.envelope,
      };
      durableAppendLine(this.path, rec);
      this.records.push(rec);
    });
  }

  /**
   * Cancels a durable pre-dispatch reservation ONLY when no network attempt was made (e.g. reported === false).
   */
  cancelUndispatched(reservation, reason = 'cancelled_before_dispatch') {
    if (!reservation) return;
    withLedgerLock(this.lockPath, () => {
      const rec = {
        schema_version: 2,
        event: 'reservation_cancelled',
        timestamp: new Date().toISOString(),
        attempt_id: reservation.attempt_id,
        envelope: reservation.envelope,
        reason,
      };
      durableAppendLine(this.path, rec);
      this.records.push(rec);
    });
  }

  releaseSlot(reservation) {
    if (reservation) this.inFlight.delete(reservation.attempt_id);
  }

  append(record) {
    if (record.event === 'completion') {
      if (typeof record.request_sha256 !== 'string' || typeof record.run !== 'string' || typeof record.envelope !== 'string') {
        fail('completion record missing identity/envelope');
      }
      if (!['success', 'error'].includes(record.status)) fail('invalid completion status');
      if (!['confirmed', 'ambiguous', 'estimated', 'not_billed'].includes(record.billing_status)) {
        fail('invalid billing status');
      }
      const charge = conservativeChargeV2(record);
      if (!finite(charge)) fail('invalid charge');
    }

    withLedgerLock(this.lockPath, () => {
      const entry = { schema_version: 2, ...record };
      durableAppendLine(this.path, entry);
      this.reload();
      const total = this.spent().total;
      if (total >= V2_HARD_MAX_USD) {
        throw new BudgetExhausted(`v2 recorded spend $${total.toFixed(6)} hit hard max`, { scope: 'global', total });
      }
    });
  }

  hasCompletedJob(requestIdentity, logicalJobId = null) {
    const done = successfulV2JobIds(this.records);
    return (
      (requestIdentity && done.identities.has(requestIdentity)) ||
      (logicalJobId && done.logicalIds.has(logicalJobId))
    );
  }
}

export function dryRunBudgetV2(estimates, envelope, ledger = new BudgetLedgerV2()) {
  if (!Object.hasOwn(V2_PHASE_ENVELOPES, envelope)) fail(`unknown v2 envelope ${envelope}`);
  ledger.reload();
  const estimatedMax = rounded(estimates.reduce((sum, e) => sum + e.estimated_max_usd, 0));
  const pages = estimates.reduce((sum, e) => sum + e.image_pages, 0);
  const globalSpent = ledger.spent();
  const envelopeSpent = ledger.spent(envelope);
  const globalProjected = rounded(globalSpent.total + estimatedMax);
  const envelopeProjected = rounded(envelopeSpent.total + estimatedMax);
  return {
    calls: estimates.length,
    pages,
    estimated_max_usd: estimatedMax,
    durable_global_spend_usd: globalSpent,
    durable_envelope_spend_usd: envelopeSpent,
    remaining_envelope_usd: rounded(Math.max(0, V2_PHASE_ENVELOPES[envelope] - envelopeSpent.total)),
    remaining_global_usd: rounded(Math.max(0, V2_SOFT_STOP_USD - globalSpent.total)),
    projected_envelope_usd: envelopeProjected,
    projected_global_usd: globalProjected,
    envelope,
    envelope_usd: V2_PHASE_ENVELOPES[envelope],
    envelope_exceeded: envelopeProjected > V2_PHASE_ENVELOPES[envelope],
    soft_stop_exceeded: globalProjected > V2_SOFT_STOP_USD,
    hard_max_exceeded: globalProjected > V2_HARD_MAX_USD,
  };
}

export { BudgetExhausted, FLEX_RATES, atomicJson, readLedger, requestHash };
