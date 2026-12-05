import { createHash } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import {
  BudgetExhausted,
  atomicJson,
  readLedger,
  requestHash,
} from '../budget.mjs';
import {
  computeLedgerSpendV2,
  loadResearchEnv,
} from '../v2/budget-v2.mjs';
import {
  V3_BASE_VISION_TOKENS_PER_PAGE,
  V3_COMBINED_HARD_MAX_USD,
  V3_COMBINED_SOFT_STOP_USD,
  V3_MODEL_RATES,
  V3_PATHS,
  V3_PER_MESSAGE_TOKEN_OVERHEAD,
  V3_STAGE_ENVELOPES,
  V3_TEXT_TOKEN_CHAR_MULTIPLIER,
} from './config-v3.mjs';

const LOCK_WAIT_CELL = new Int32Array(new SharedArrayBuffer(4));
const LOCK_MAX_ATTEMPTS = 240;
const LOCK_WAIT_MS = 25;
const EMPTY_LOCK_STALE_MS = 10_000;

function fail(message, code = 'budget_v3_error') {
  const error = new Error(`[budget-v3] ${message}`);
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

function tryReclaimStaleLock(lockPath) {
  try {
    const stat = statSync(lockPath);
    const raw = readFileSync(lockPath, 'utf8').trim();
    let isStale = false;
    if (raw.length === 0) {
      isStale = Date.now() - stat.mtimeMs > EMPTY_LOCK_STALE_MS;
    } else {
      const meta = JSON.parse(raw);
      isStale = Number.isInteger(meta?.pid) && !isPidAlive(meta.pid);
    }
    if (!isStale) return false;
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
  if (!acquired) fail(`could not acquire ledger lock ${lockPath}`, 'lock_timeout');
  try {
    return fn();
  } finally {
    try { unlinkSync(lockPath); } catch { /* already cleaned */ }
  }
}

/**
 * Computes conservative vision-token upper bound for arbitrary canvas sizes so
 * large-canvas probes (e.g. 2048x2048, 3136x1456, 4096x512) never trigger overruns.
 */
export function visionTokenUpperBoundForDims(imageDims, imagePages = 0) {
  if (Array.isArray(imageDims) && imageDims.length > 0) {
    let total = 0;
    for (const dim of imageDims) {
      const w = dim?.width;
      const h = dim?.height;
      if (!finite(w) || !finite(h) || w <= 0 || h <= 0) {
        fail(`invalid imageDims entry ${JSON.stringify(dim)}`);
      }
      if (w <= 1568 && h <= 728) {
        total += V3_BASE_VISION_TOKENS_PER_PAGE;
      } else {
        // * Conservative 768px tile multiplier guards against multi-tile billing on oversized canvases.
        const tiles = Math.ceil(w / 768) * Math.ceil(h / 768);
        total += Math.max(V3_BASE_VISION_TOKENS_PER_PAGE, tiles * V3_BASE_VISION_TOKENS_PER_PAGE);
      }
    }
    return total;
  }
  if (!Number.isInteger(imagePages) || imagePages < 0) fail('imagePages must be a non-negative integer');
  return imagePages * V3_BASE_VISION_TOKENS_PER_PAGE;
}

export function conservativeChargeV3(record) {
  if (record.event !== 'completion') return 0;
  if (record.billing_status === 'not_billed') return 0;
  if (record.billing_status === 'confirmed' && finite(record.cost?.actual_usd)) return record.cost.actual_usd;
  if ((record.billing_status === 'ambiguous' || record.billing_status === 'estimated') && finite(record.cost?.estimated_usd)) {
    return record.cost.estimated_usd;
  }
  return V3_COMBINED_HARD_MAX_USD;
}

export function v3LogicalJobId(record) {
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
    variant: record.variant ?? '',
  };
  for (const [key, value] of Object.entries(fields)) {
    if (key === 'variant') continue;
    if ((typeof value !== 'string' && typeof value !== 'number') || String(value).length === 0) {
      fail(`missing logical job field ${key}`);
    }
  }
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

export function v3RequestIdentity(record, wireHash = record.request_sha256) {
  if (typeof wireHash !== 'string' || wireHash.length === 0) fail('wireHash is required');
  return createHash('sha256').update(`${v3LogicalJobId(record)}:${wireHash}`).digest('hex');
}

export function estimateV3RequestCost({
  model,
  serviceTier = 'flex',
  textCodepoints = 0,
  messageCount = 1,
  imagePages = 0,
  imageDims = null,
  maxTokens,
}) {
  const tierTable = V3_MODEL_RATES[serviceTier];
  if (!tierTable) fail(`unsupported serviceTier ${serviceTier}`);
  const rates = tierTable[model];
  if (!rates) fail(`unsupported model ${model} for tier ${serviceTier}`);
  if (
    !finite(textCodepoints) ||
    !Number.isInteger(messageCount) ||
    messageCount < 1 ||
    !Number.isInteger(imagePages) ||
    imagePages < 0 ||
    !finite(maxTokens)
  ) {
    fail('invalid v3 reservation inputs');
  }
  const textTokenUpperBound =
    Math.ceil(textCodepoints * V3_TEXT_TOKEN_CHAR_MULTIPLIER) + messageCount * V3_PER_MESSAGE_TOKEN_OVERHEAD;
  const imageTokenUpperBound = visionTokenUpperBoundForDims(imageDims, imagePages);
  const resolvedPages = Array.isArray(imageDims) && imageDims.length > 0 ? imageDims.length : imagePages;
  const inputTokens = textTokenUpperBound + imageTokenUpperBound;
  const inputCost = inputTokens * rates.input / 1e6;
  const outputCost = Math.ceil(maxTokens) * rates.output / 1e6;
  return {
    model,
    service_tier: serviceTier,
    input_rate_per_million: rates.input,
    output_rate_per_million: rates.output,
    text_token_upper_bound: textTokenUpperBound,
    image_pages: resolvedPages,
    image_token_upper_bound: imageTokenUpperBound,
    max_tokens: Math.ceil(maxTokens),
    estimated_max_usd: rounded(inputCost + outputCost),
  };
}

export function estimateObservedCostV3(model, usage, fallbackEstimate, serviceTier = 'flex') {
  const rates = V3_MODEL_RATES[serviceTier]?.[model];
  if (!rates) fail(`unsupported model ${model} for tier ${serviceTier}`);
  if (!usage || !finite(usage.prompt_tokens) || !finite(usage.completion_tokens)) {
    return finite(fallbackEstimate) ? fallbackEstimate : null;
  }
  const cached = finite(usage.cached_tokens) ? Math.min(usage.cached_tokens, usage.prompt_tokens) : 0;
  const uncached = Math.max(0, usage.prompt_tokens - cached);
  const cacheWrite = finite(usage.cache_write_tokens) ? usage.cache_write_tokens : 0;
  const output =
    usage.completion_tokens +
    (finite(usage.reasoning_tokens) && usage.reasoning_included_in_completion === false ? usage.reasoning_tokens : 0);
  return rounded(
    uncached * rates.input / 1e6 +
    cached * rates.cacheRead / 1e6 +
    cacheWrite * rates.input / 1e6 +
    output * rates.output / 1e6,
  );
}

export function computeLedgerSpendV3(records, envelope = null) {
  let confirmed = 0;
  let ambiguous = 0;
  let estimated = 0;

  const terminalAttemptIds = new Set();
  const billedByAttempt = new Map();
  for (const r of records) {
    if (
      (r.event === 'reservation_settled' || r.event === 'reservation_cancelled') &&
      typeof r.attempt_id === 'string'
    ) {
      terminalAttemptIds.add(r.attempt_id);
    }
    if (envelope !== null && r.envelope !== envelope) continue;
    if (r.event === 'completion' && typeof r.attempt_id === 'string' && r.billing_status !== 'not_billed') {
      const charge = conservativeChargeV3(r);
      billedByAttempt.set(r.attempt_id, (billedByAttempt.get(r.attempt_id) ?? 0) + charge);
    }
  }

  for (const r of records) {
    if (envelope !== null && r.envelope !== envelope) continue;
    if (r.event === 'completion') {
      const charge = conservativeChargeV3(r);
      if (r.billing_status === 'confirmed') confirmed += charge;
      else if (r.billing_status === 'ambiguous') ambiguous += charge;
      else if (r.billing_status === 'estimated') estimated += charge;
      else if (r.billing_status !== 'not_billed') ambiguous += charge;
    } else if (r.event === 'reservation' && typeof r.attempt_id === 'string' && !terminalAttemptIds.has(r.attempt_id)) {
      // * Never double-count an open reservation with its already-recorded billed completion,
      // * while keeping full reserve active across intermediate `not_billed` 429 retry completions.
      const reserveAmt = finite(r.estimated_max_usd) ? r.estimated_max_usd : V3_COMBINED_HARD_MAX_USD;
      const alreadyBilled = billedByAttempt.get(r.attempt_id) ?? 0;
      const residualReserve = Math.max(0, reserveAmt - alreadyBilled);
      ambiguous += residualReserve;
    }
  }

  return {
    confirmed: rounded(confirmed),
    ambiguous: rounded(ambiguous),
    estimated: rounded(estimated),
    total: rounded(confirmed + ambiguous + estimated),
  };
}

export function successfulV3JobIds(records) {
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

export class BudgetLedgerV3 {
  constructor({
    path = V3_PATHS.ledger,
    v2LedgerPath = V3_PATHS.v2Ledger,
    lockPath = null,
    concurrency = 3,
  } = {}) {
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) {
      fail('concurrency must be 1..16');
    }
    this.path = path;
    this.v2LedgerPath = v2LedgerPath;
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

  v2PriorSpend() {
    if (!this.v2LedgerPath) return { confirmed: 0, ambiguous: 0, estimated: 0, total: 0 };
    return computeLedgerSpendV2(readLedger(this.v2LedgerPath));
  }

  spentV3(envelope = null) {
    return computeLedgerSpendV3(this.records, envelope);
  }

  spentCombined() {
    const v2 = this.v2PriorSpend();
    const v3 = this.spentV3();
    return {
      v2_total: v2.total,
      v3_total: v3.total,
      confirmed: rounded(v2.confirmed + v3.confirmed),
      ambiguous: rounded(v2.ambiguous + v3.ambiguous),
      estimated: rounded(v2.estimated + v3.estimated),
      total: rounded(v2.total + v3.total),
    };
  }

  snapshot() {
    this.reload();
    const combined = this.spentCombined();
    const v3 = this.spentV3();
    const byEnvelope = Object.fromEntries(
      Object.entries(V3_STAGE_ENVELOPES).map(([name, limit]) => [
        name,
        { limit_usd: limit, ...this.spentV3(name) },
      ]),
    );
    return {
      hard_max_usd: V3_COMBINED_HARD_MAX_USD,
      soft_stop_usd: V3_COMBINED_SOFT_STOP_USD,
      combined,
      v3,
      by_envelope: byEnvelope,
    };
  }

  reserveOrSkip({
    envelope,
    model,
    serviceTier = 'flex',
    textCodepoints,
    messageCount,
    imagePages = 0,
    imageDims = null,
    maxTokens,
    run = null,
    item = null,
    requestIdentity = null,
    logicalJobId = null,
    matchExactIdentityOnly = false,
  }) {
    if (!Object.hasOwn(V3_STAGE_ENVELOPES, envelope)) fail(`unknown v3 envelope ${envelope}`);
    const estimate = estimateV3RequestCost({
      model,
      serviceTier,
      textCodepoints,
      messageCount,
      imagePages,
      imageDims,
      maxTokens,
    });

    return withLedgerLock(this.lockPath, () => {
      if (this.inFlight.size >= this.concurrency) fail('dispatch exceeded concurrency limit', 'concurrency_limit');
      this.reload();

      const done = successfulV3JobIds(this.records);
      const alreadyDone = matchExactIdentityOnly && requestIdentity
        ? done.identities.has(requestIdentity)
        : (requestIdentity && done.identities.has(requestIdentity)) ||
          (logicalJobId && done.logicalIds.has(logicalJobId));
      if (alreadyDone) {
        return { skipped: true, reason: 'already_succeeded', reservation: null };
      }

      const terminal = new Set(
        this.records
          .filter((r) => r.event === 'reservation_settled' || r.event === 'reservation_cancelled')
          .map((r) => r.attempt_id),
      );
      const hasOpenReserve = matchExactIdentityOnly && requestIdentity
        ? this.records.some((r) => r.event === 'reservation' && r.request_identity === requestIdentity && !terminal.has(r.attempt_id))
        : logicalJobId &&
          this.records.some((r) => r.event === 'reservation' && r.logical_job_id === logicalJobId && !terminal.has(r.attempt_id));
      if (hasOpenReserve) {
        return { skipped: true, reason: 'active_or_unresolved_reservation', reservation: null };
      }

      const combined = this.spentCombined();
      if (combined.total >= V3_COMBINED_HARD_MAX_USD) {
        throw new BudgetExhausted(
          `combined v2+v3 hard max $${V3_COMBINED_HARD_MAX_USD.toFixed(2)} reached`,
          { scope: 'global', combined },
        );
      }
      const projected = combined.total + estimate.estimated_max_usd;
      if (projected > V3_COMBINED_SOFT_STOP_USD + 1e-12) {
        throw new BudgetExhausted(
          `combined v2+v3 soft stop: projected $${projected.toFixed(6)} > $${V3_COMBINED_SOFT_STOP_USD.toFixed(2)}`,
          { scope: 'global', combined, next: estimate },
        );
      }
      const phaseSpent = this.spentV3(envelope).total;
      const phaseProjected = phaseSpent + estimate.estimated_max_usd;
      if (phaseProjected > V3_STAGE_ENVELOPES[envelope] + 1e-12) {
        throw new BudgetExhausted(
          `v3 envelope ${envelope}: projected $${phaseProjected.toFixed(6)} > $${V3_STAGE_ENVELOPES[envelope].toFixed(2)}`,
          { scope: envelope, phase_spent_usd: phaseSpent, next: estimate },
        );
      }

      const attemptId = `v3-${process.pid}-${Date.now()}-${this.sequence++}`;
      const record = {
        schema_version: 3,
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

  reserve(args) {
    const out = this.reserveOrSkip(args);
    if (out.skipped) fail(`unexpected skip: ${out.reason}`);
    return out.reservation;
  }

  settleReservation(reservation) {
    if (!reservation) return;
    withLedgerLock(this.lockPath, () => {
      const rec = {
        schema_version: 3,
        event: 'reservation_settled',
        timestamp: new Date().toISOString(),
        attempt_id: reservation.attempt_id,
        envelope: reservation.envelope,
      };
      durableAppendLine(this.path, rec);
      this.records.push(rec);
    });
  }

  cancelUndispatched(reservation, reason = 'cancelled_before_dispatch') {
    if (!reservation) return;
    withLedgerLock(this.lockPath, () => {
      const rec = {
        schema_version: 3,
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
      const charge = conservativeChargeV3(record);
      if (!finite(charge)) fail('invalid charge');
    }

    withLedgerLock(this.lockPath, () => {
      const entry = { schema_version: 3, ...record };
      durableAppendLine(this.path, entry);
      this.reload();
      const total = this.spentCombined().total;
      if (total >= V3_COMBINED_HARD_MAX_USD) {
        throw new BudgetExhausted(
          `combined v2+v3 spend $${total.toFixed(6)} hit hard max`,
          { scope: 'global', total },
        );
      }
    });
  }

  hasCompletedJob(requestIdentity, logicalJobId = null) {
    const done = successfulV3JobIds(this.records);
    return (
      (requestIdentity && done.identities.has(requestIdentity)) ||
      (logicalJobId && done.logicalIds.has(logicalJobId))
    );
  }
}

export function dryRunBudgetV3(estimates, envelope, ledger = new BudgetLedgerV3()) {
  if (!Object.hasOwn(V3_STAGE_ENVELOPES, envelope)) fail(`unknown v3 envelope ${envelope}`);
  ledger.reload();
  const estimatedMax = rounded(estimates.reduce((sum, e) => sum + e.estimated_max_usd, 0));
  const pages = estimates.reduce((sum, e) => sum + e.image_pages, 0);
  const combined = ledger.spentCombined();
  const envelopeSpent = ledger.spentV3(envelope);
  const globalProjected = rounded(combined.total + estimatedMax);
  const envelopeProjected = rounded(envelopeSpent.total + estimatedMax);
  return {
    calls: estimates.length,
    pages,
    estimated_max_usd: estimatedMax,
    durable_combined_spend_usd: combined,
    durable_envelope_spend_usd: envelopeSpent,
    remaining_envelope_usd: rounded(Math.max(0, V3_STAGE_ENVELOPES[envelope] - envelopeSpent.total)),
    remaining_global_usd: rounded(Math.max(0, V3_COMBINED_SOFT_STOP_USD - combined.total)),
    projected_envelope_usd: envelopeProjected,
    projected_global_usd: globalProjected,
    envelope,
    envelope_usd: V3_STAGE_ENVELOPES[envelope],
    envelope_exceeded: envelopeProjected > V3_STAGE_ENVELOPES[envelope],
    soft_stop_exceeded: globalProjected > V3_COMBINED_SOFT_STOP_USD,
    hard_max_exceeded: globalProjected > V3_COMBINED_HARD_MAX_USD,
  };
}

export { BudgetExhausted, atomicJson, loadResearchEnv, readLedger, requestHash };
