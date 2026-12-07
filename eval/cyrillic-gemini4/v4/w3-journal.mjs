// ! DEPRECATED v4 HISTORICAL HARNESS — DO NOT IMPORT OR COPY INTO v5.
// ! recoveryStop creates a persistent low_recovery_forbidden lockout without reading error.message and pins default tier. Do not copy into v5.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_SERIALIZED_REQUEST_BYTES } from '../webp.mjs';
import { buildCompletionBodyV3 } from '../v3/openrouter-v3.mjs';
import { boundPrompt, ENDPOINT, hash, routeAssessment, validDiagnostics } from './w1-traffic.mjs';
import { checkEndpoint } from './w2-measure.mjs';
import { rates, STUDIO } from './w2-plan.mjs';
import { requireHistory } from './w2-journal.mjs';
import { ATTEMPTS, CAP_PROTOCOL, cells, LOW_10K, LOW_PROTOCOL, lowCanaryState, lowVariant,
  nextLowCanary, originalWave, RECOVERY_CANARY, RECOVERY_ID, ticket, verifiedLowLeg } from './w3-plan.mjs';
import { PILOT_SHA256 } from './w4-optics-confirm-plan.mjs';

const history = [
  [57399, 'fbb552160293c12f3a945d2a35b6536daac53d5629a17640ac2a5f01280d4225'],
  [35848, '57aac0cad6c9ae70fc221bec035dd586a1b0b509332d661da118d08bf6886b03'],
  [33512, '69a9f8c3042039571dfda007501b189746e8b0954c4ad8ab9df5557bdedda37a'],
  [37943, '5c0f756b790175a7651938fe410efc3ce090f2a1bceccd527361442431c265a1'],
];
export function requireW3History(folder) {
  requireHistory(folder);
  for (const [i, [size, digest]] of history.entries()) {
    const bytes = readFileSync(join(folder, 'raw-w2-' + (i + 1) + '.jsonl'));
    if (bytes.length < size || hash(bytes.subarray(0, size)) !== digest) throw new Error('Incomplete or changed W2 ledger.');
  }
}

// * Pin all 32 initial refusals, both failed low canaries and the first recovery receipt.
export function requireCacheHistory(journal) {
  const prefix = readFileSync(journal).subarray(0, 60400);
  if (hash(prefix) !== '96aa7b92ac07fe645cd1d6eebc0a2aeb81fdc67a2ffa2bdb2829333d7998e0a6') {
    throw new Error('Incomplete or changed W3.2 history.');
  }
}

function quote(cell, bound) {
  const rate = rates(cell.model);
  return bound * (rate.input + rate.write) + cell.cap * rate.output;
}

export function keyFor(wave, nonce, cell, attempt) {
  const paired = { age: 'high', 'high-repeat': 'high', reload: 'low' };
  const scope = wave === 'w3.2' ? '' : paired[cell.arm] ?? cell.arm;
  const domain = cell.protocol === CAP_PROTOCOL ? [wave, CAP_PROTOCOL] : [];
  return hash([...domain, nonce, cell.group, attempt, scope].join('/')).slice(0, 24);
}

export function prepare(cell, spec) {
  const { model, cap, effort } = cell;
  const rate = rates(model);
  const body = buildCompletionBodyV3({ ...spec, model, serviceTier: 'standard', effort, maxTokens: cap,
    seed: null, toolChoice: spec.tools ? 'none' : null });
  body.service_tier = 'default';
  body.plugins = [];
  body.provider = { only: [STUDIO], allow_fallbacks: false, require_parameters: true,
    max_price: { prompt: rate.input / 1000, completion: rate.output / 1000, request: 0 } };
  const wire = JSON.stringify(body);
  const bounds = boundPrompt(body);
  const wireBytes = Buffer.byteLength(wire);
  if (wireBytes > MAX_SERIALIZED_REQUEST_BYTES) throw new Error('W3 wire limit exceeded.');
  const context = { ...spec.context, ...(body.session_id ? { session_sha256: hash(body.session_id) } : {}) };
  if (cell.protocol === CAP_PROTOCOL && !cell.turn) {
    const images = body.messages.flatMap(({ content }) => Array.isArray(content)
      ? content.filter((part) => part.type === 'image_url') : []);
    context.image_bytes = images.reduce((sum, part) => sum + Buffer.byteLength(part.image_url.url.split(',')[1], 'base64'), 0);
  }
  if (cell.group.startsWith('chat')) {
    context.without_detail_sha256 = hash(JSON.stringify(body, (key, value) => key === 'detail' ? undefined : value));
  }
  return { wire, settle: spec.settle, audit: { ...bounds, context, tier: 'default',
    endpoint: ENDPOINT, provider_tag: STUDIO, completion_bound: cap, wire_bytes: wireBytes, wire_sha256: hash(wire),
    reserve_nusd: quote(cell, bounds.prompt_bound) } };
}

const registry = new Map([...ATTEMPTS.keys()].map((wave) => [wave, new Map(cells(wave).map((c) => [c.id, c]))]));
const positive = (v) => Number.isSafeInteger(v) && v > 0;
const count = (v) => Number.isSafeInteger(v) && v >= 0;
const digest = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);

export function w3EvidenceDigest(value) {
  const normalized = typeof value === 'string' ? value.toLowerCase() : null;
  return digest(normalized) ? normalized : null;
}

export function validW3Reconciliation(row, record) {
  const result = record?.result;
  return result?.status === 'policy_stop' && !record.reconciliation
    && Object.keys(row).length === 6 && row.event === 'policy_reconciled'
    && row.wave === result.wave && row.id === result.id && count(row.at) && row.at >= result.at
    && row.result_sha256 === hash(JSON.stringify(result)) && digest(row.evidence_sha256);
}

export function validW3CanaryRecovery(row, records) {
  const { group, blocker, receipts } = lowCanaryState(records);
  if (!blocker || blocker.reserve.id !== row.id || blocker.canaryRecovery) return false;
  const { reserve, result, reconciliation } = blocker;
  if (reserve.protocol === LOW_10K) return false;
  const next = nextLowCanary(records, group);
  if (!next || (result?.status === 'policy_stop' && !reconciliation)) return false;
  return Object.keys(row).length === 8 && row.event === 'low_canary_recovered' && row.wave === 'w3.2'
    && reserve.wave === row.wave && row.next_group === next && count(row.at)
    && row.at > Math.max(reserve.at, result?.at ?? 0, receipts.at(-1)?.at ?? 0)
    && row.at >= (reconciliation?.at ?? 0)
    && row.reserve_sha256 === hash(JSON.stringify(reserve))
    && row.result_sha256 === (result ? hash(JSON.stringify(result)) : null)
    && digest(row.evidence_sha256) && !receipts.some((receipt) => receipt.evidence_sha256 === row.evidence_sha256);
}

function registeredCell(r) {
  const original = registry.get(r.wave)?.get(r.slot);
  if (original && r.protocol === original.protocol) return original;
  return r.wave === 'w3.2' ? lowVariant(original, r.protocol) : null;
}

// ! Historical v4 recoveryStop creates a persistent low_recovery_forbidden lockout without reading error.message and pins default tier. Do not copy into v5.
export function recoveryStop(records) {
  const receipt = records.get(RECOVERY_ID)?.canaryRecovery;
  if (receipt?.next_group !== RECOVERY_CANARY || receipt.evidence_sha256 !== PILOT_SHA256) return 'optics_attestation_required';
  for (const { reserve, result } of records.values()) {
    if (reserve.protocol !== LOW_10K) continue;
    if (!result) return 'unsettled_low_reservation';
    if (result.http_status === 403 || result.diagnostics.error_code === 403
        || ['permission_denied', 'content_policy_violation'].includes(result.diagnostics.error_type)) return 'low_recovery_forbidden';
    if (reserve.group === RECOVERY_CANARY && !verifiedLowLeg({ reserve, result })) return 'low_canary_not_verified';
  }
  return null;
}

function validCacheSequence(cell, records, at) {
  const { group, arm, protocol } = cell;
  if ([...records.values()].some(({ reserve }) => reserve.group === group && reserve.protocol !== protocol)) return false;
  const canary = lowCanaryState(records);
  if (protocol === LOW_10K) {
    if (recoveryStop(records) || canary.group !== RECOVERY_CANARY) return false;
  } else if (records.get(RECOVERY_ID)?.canaryRecovery?.evidence_sha256 === PILOT_SHA256
      || [...records.values()].some((r) => r.reserve.protocol === LOW_10K)) return false;
  if (canary.receipts.some((receipt) => records.get(receipt.id).reserve.group === group)
      || at < (canary.receipts.at(-1)?.at ?? 0)) return false;
  if (!protocol) return true;
  if (group === canary.group ? canary.blocker : !canary.verified) return false;
  if (arm === 'warm' || arm === 'cold') return true;
  const predecessor = arm === 'probe' ? 'warm' : arm === 'hot' ? 'cold' : 'hot';
  const previous = records.get(group + '.' + predecessor + '@1')?.result;
  return previous?.route.verification === 'verified'
    && (previous.status === 'completed' || (protocol !== LOW_10K && group !== canary.group && previous.status === 'failed'))
    && (predecessor !== 'hot' || previous.usage.cached_tokens > 0);
}

export function validW3Reservation(r, records, nonce) {
  const cell = registeredCell(r);
  const wave = originalWave(r.wave);
  if (!cell || cell.blocked || records.size >= ATTEMPTS.get(r.wave) || !positive(r.attempt)
      || r.id !== ticket(r.slot, r.attempt, r.protocol) || r.completion_bound !== cell.cap
      || !Object.entries(cell).every(([k, v]) => k === 'id' || r[k] === v)
      || !positive(r.wire_bytes) || r.wire_bytes > MAX_SERIALIZED_REQUEST_BYTES || !digest(r.wire_sha256)
      || !Number.isSafeInteger(r.image_count) || r.image_count < 0 || !positive(r.prompt_bound)
      || r.prompt_bound < 256 + 2240 * r.image_count || r.reserve_nusd !== quote(cell, r.prompt_bound)
      || r.endpoint !== ENDPOINT || r.tier !== 'default' || r.provider_tag !== STUDIO) return false;
  if (!r.context || !count(r.at) || r.event !== 'reserve') return false;
  if (r.protocol === CAP_PROTOCOL && (r.attempt !== 1 || (wave === 'w3.1'
      && (!count(r.context.image_bytes) || r.context.image_bytes > r.wire_bytes
        || (r.image_count === 0) !== (r.context.image_bytes === 0))))) return false;
  if (wave !== 'w3.1' || cell.group.startsWith('chat')) {
    if (!digest(r.context.session_sha256)) return false;
    if ([CAP_PROTOCOL, LOW_10K].includes(r.protocol)) {
      const seed = keyFor(wave, nonce, cell, r.attempt);
      const session = wave === 'w3.2' ? hash(seed + 'shared').slice(0, 32) : seed;
      if (!nonce || hash(session) !== r.context.session_sha256) return false;
    }
  }
  if (r.wave === 'w3.2' && (!validCacheSequence(cell, records, r.at) || !digest(r.context.prefix_sha256)
      || r.context.synthetic_chats !== (cell.group === 'singleflight' ? 12 : 1))) return false;
  if (wave === 'w3.1' && cell.group.startsWith('chat') && (!Array.isArray(r.context.targets)
      || !digest(r.context.without_detail_sha256) || !positive(r.context.source_images)
      || !r.context.targets.length || !r.context.targets.every((id) => count(id) && id < 10)
      || !count(r.context.duplicates) || !count(r.context.false_merges))) return false;
  if (wave === 'w3.1' && r.protocol === CAP_PROTOCOL && cell.group.startsWith('chat')) {
    const prior = (arm) => records.get(ticket(cell.group + '.' + arm, 1, r.protocol));
    if (cell.arm === 'recall' && !prior('caption')?.result?.score?.valid) return false;
    if (cell.arm === 'reload' && (!prior('low')?.result?.score?.uncertain
        || prior('low').reserve.context.without_detail_sha256 !== r.context.without_detail_sha256)) return false;
    if (['age', 'high-repeat'].includes(cell.arm) && (prior('high')?.result?.status !== 'completed'
        || prior('high').reserve.context.without_detail_sha256 !== r.context.without_detail_sha256)) return false;
  }
  if (wave === 'w3.3') {
    const earlier = [...records.values()].filter(({ reserve }) => reserve.group === cell.group);
    const last = earlier.at(-1)?.reserve;
    const same = earlier.filter(({ reserve }) => reserve.attempt === r.attempt);
    const expected = [...registry.get(r.wave).values()].filter((x) => x.group === cell.group)[same.length];
    const turns = cell.arm === 'delta-fresh' ? 0 : cell.arm === 'continuation' ? Math.min(2, cell.turn - 1) : cell.turn - 1;
    const retained = same.filter(({ reserve }) => reserve.arm === cell.arm && reserve.turn >= cell.turn - turns)
      .filter(({ result }) => result?.score?.retained).length;
    if ((r.attempt !== last?.attempt && r.attempt !== (last?.attempt ?? 0) + 1)
        || expected?.id !== r.slot || !digest(r.context.archive_sha256) || !digest(r.context.prefix_sha256)
        || !digest(r.context.task_sha256) || r.context.prior_turns !== turns || r.context.assistant_turns !== retained
        || r.context.archive_sent !== (cell.arm !== 'delta-fresh' || cell.turn === 1)
        || typeof r.context.source_available !== 'boolean' || typeof r.context.negative !== 'boolean'
        || (same.length && !same.at(-1).result)) return false;
  } else if (r.attempt !== 1) return false;
  const e = r.catalog;
  if (e?.model !== cell.model || e.request_fee_usd !== 0) return false;
  try {
    checkEndpoint({ data: { id: cell.model, endpoints: [{ tag: e.tag, model_id: e.model, provider_name: e.provider,
      status: 0, service_tier: e.catalog_tier, pricing: e.pricing, supported_parameters: e.supported_parameters }] } }, cell.model, STUDIO);
    return true;
  } catch { return false; }
}

export function validW3Block(r) {
  return Boolean(registeredCell(r)) && positive(r.attempt) && r.id === ticket(r.slot, r.attempt, r.protocol)
    && (r.protocol !== CAP_PROTOCOL || r.attempt === 1)
    && r.reason === 'insufficient_unreserved_budget' && positive(r.required_nusd)
    && Number.isSafeInteger(r.available_nusd) && r.available_nusd >= 0 && r.available_nusd < r.required_nusd;
}

export function validW3Result(r, reserve) {
  const abort = reserve.group === 'keep-abort' && reserve.arm === 'ping';
  const { route, usage, observed_usd: observed, status, reason, outcome } = r;
  const price = (n) => Number.isFinite(n) && n >= 0;
  if ([CAP_PROTOCOL, LOW_10K].includes(reserve.protocol)
      && (!validDiagnostics(r.diagnostics) || (outcome === 'truncated' && !r.diagnostics.length))) return false;
  if (r.event !== 'result' || r.id !== reserve.id || r.wave !== reserve.wave || !count(r.at)
      || !price(r.api_ms) || r.generation_id !== undefined || !usage || !route
      || r.abort_requested !== abort || typeof r.aborted !== 'boolean' || (r.aborted && (!abort || status !== 'ambiguous'))
      || !(r.http_status === null || count(r.http_status)) || !(observed === null || price(observed))
      || !['invalid', 'truncated', 'tool_call', 'other_answer', 'acknowledged'].includes(outcome)
      || !(usage.image_tokens === null || count(usage.image_tokens)) || typeof usage.unpriced_components !== 'boolean'
      || ![usage.billed_prompt_usd, usage.billed_completion_usd].every((n) => n === null || price(n))
      || (status !== 'completed' && r.score !== null)) return false;
  const expected = routeAssessment(route, reserve, usage, observed);
  if (expected.verification !== route.verification || expected.evidence !== route.evidence) return false;
  const overrun = Math.ceil((observed ?? 0) * 1e9) > reserve.reserve_nusd || usage.prompt_tokens > reserve.prompt_bound
    || usage.completion_tokens > reserve.completion_bound || usage.reasoning_tokens > reserve.completion_bound;
  if (overrun) return status === 'policy_stop' && reason === 'reservation_bound_exceeded';
  if (route.verification === 'mismatch') return status === 'policy_stop' && reason === 'route_mismatch';
  if (status === 'policy_stop') return false;
  if (status === 'ambiguous') {
    if (reason === 'transport') return r.http_status === null && observed === null && outcome === 'invalid';
    return reason === 'invalid_response' || (reason === 'missing_price' && observed === null);
  }
  if (usage.unpriced_components || outcome === 'invalid') return false;
  if (status === 'failed') return reason === outcome;
  if (!['other_answer', 'acknowledged'].includes(outcome)) return false;
  if (status === 'unverified') return true;
  const s = r.score;
  if (typeof s?.valid !== 'boolean' || (s.exact && !s.valid)) return false;
  if (reserve.arm === 'caption') return s.exact === null && count(s.characters) && s.characters <= reserve.context.source_images * 90;
  if (typeof s.exact !== 'boolean') return false;
  if (originalWave(reserve.wave) === 'w3.3') return typeof s.retained === 'boolean' && typeof s.refused === 'boolean'
    && (!s.valid || s.retained) && (!s.refused || s.valid) && (s.retained ? digest(s.answer_sha256) : s.answer_sha256 === null);
  if (reserve.wave === 'w3.2') return true;
  const length = reserve.context.targets?.length ?? (reserve.group.startsWith('memory') ? 2 : 1);
  return typeof s.uncertain === 'boolean' && Array.isArray(s.matches) && s.matches.length === length
    && s.matches.every((match) => typeof match === 'boolean' && (!match || s.valid))
    && s.exact === s.matches.every(Boolean);
}
