import { isDeepStrictEqual } from 'node:util';
import { grade } from './w2-measure.mjs';
import { batchUrl, MODELS, SOURCE, SOURCE_BYTES } from './w2-direct-plan.mjs';
import { BATCH, POLICY_FINISHES, PROMPT_BLOCKS } from './w2-repeat-plan.mjs';

const count = (n) => Number.isSafeInteger(n) && n >= 0 ? n : null;
const allow = (v, values) => v == null ? null : values.includes(v) ? v : 'other';
const finishes = ['STOP', 'MAX_TOKENS', 'OTHER', 'CONTINUATION', ...POLICY_FINISHES];
const states = ['PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'EXPIRED', 'UNSPECIFIED'];
const tierNames = ['standard', 'unspecified', 'flex', 'priority'];
const digestLine = (s) => typeof s === 'string' && s.length <= 128 ? /^(\d{1,10}) ([a-fA-F0-9]{64})$/.exec(s.trim()) : null;
const matches = (m) => Boolean(m && m[1] === String(SOURCE_BYTES) && m[2].toLowerCase() === SOURCE);

function sandbox(parts, text) {
  // * A server-side retry can supersede an earlier error. Only the final ordered tool pair can certify the digest.
  const tools = parts.filter((p) => p?.executableCode || p?.codeExecutionResult);
  const executions = parts.filter((p) => p?.codeExecutionResult);
  const lastCode = tools.at(-2);
  const lastResult = tools.at(-1);
  const execution = lastResult?.codeExecutionResult;
  const python = Boolean(execution && !lastResult.executableCode && !lastCode?.codeExecutionResult
    && lastCode?.executableCode?.language === 'PYTHON' && typeof lastCode.executableCode.code === 'string'
    && lastCode.executableCode.code.trim());
  const output = digestLine(execution?.output);
  return { code_parts: tools.filter((p) => p.executableCode).length, execution_parts: executions.length, python,
    outcome: allow(execution?.outcome, ['OUTCOME_OK', 'OUTCOME_FAILED', 'OUTCOME_DEADLINE_EXCEEDED']),
    dependency_missing: executions.some((p) => /ModuleNotFoundError|No module named|ImportError/.test(
      typeof p.codeExecutionResult.output === 'string' ? p.codeExecutionResult.output.slice(0, 2048) : '')),
    stdout_format: Boolean(output), stdout_match: matches(output),
    answer_format: Boolean(digestLine(text)), answer_match: matches(digestLine(text)) };
}

function usageOf(u) {
  const images = Array.isArray(u?.promptTokensDetails) ? u.promptTokensDetails.filter((p) => p?.modality === 'IMAGE') : [];
  const prompt = count(u?.promptTokenCount);
  const candidates = count(u?.candidatesTokenCount);
  const thoughts = count(u?.thoughtsTokenCount);
  const tool = count(u?.toolUsePromptTokenCount);
  const total = count(u?.totalTokenCount);
  const details = { prompt_tokens: prompt, candidate_tokens: candidates, reasoning_tokens: thoughts,
    tool_tokens: tool, total_tokens: total, cached_tokens: count(u?.cachedContentTokenCount),
    image_tokens: images.length === 1 ? count(images[0].tokenCount) : null };
  const fields = ['promptTokenCount', 'candidatesTokenCount', 'thoughtsTokenCount', 'toolUsePromptTokenCount',
    'totalTokenCount', 'cachedContentTokenCount'];
  const invalid = fields.some((k) => u?.[k] != null && count(u[k]) === null);
  return { ...details, invalid };
}

// * Missing protobuf counters are not measurements. The sum can certify a zero contribution but never a cache miss.
function metering(usage, reserve) {
  const { prompt_tokens: input, candidate_tokens: output, reasoning_tokens: thoughts, tool_tokens: tool,
    cached_tokens: cached, total_tokens: total, image_tokens: images } = usage;
  const generated = (output ?? 0) + (thoughts ?? 0);
  const sum = (input ?? 0) + generated + (tool ?? 0);
  const complete = !usage.invalid && input > 0 && output !== null && total === sum
    && !(cached > input || images > input);
  const estimate = complete ? Math.ceil((input - (cached ?? 0) + (tool ?? 0)) * reserve.input_nusd_per_token
    + (cached ?? 0) * reserve.cached_nusd_per_token + generated * reserve.output_nusd_per_token) : null;
  const over = input > reserve.prompt_bound || images > reserve.prompt_bound || cached > reserve.prompt_bound
    || generated > reserve.completion_bound || tool > reserve.tool_bound
    || total > reserve.prompt_bound + reserve.completion_bound + reserve.tool_bound || estimate > reserve.reserve_nusd;
  return { over, estimated_nusd: estimate, completion_tokens: complete || (output !== null && thoughts !== null) ? generated : null,
    cost_basis: !complete ? 'unknown' : cached === null ? 'paid_uncached_assumption' : 'paid_meter_estimate' };
}

function batchObservation(payload, reserve, previous, accepted) {
  const saved = previous?.batch?.name ?? null;
  let name = null;
  try { if (accepted) { batchUrl(payload?.name); name = payload.name; } }
  catch { /* * A missing or unsafe handle cannot become a URL. */ }
  const meta = accepted ? payload?.metadata : null;
  const model = meta?.model;
  const key = reserve.batch_key;
  const rawState = meta?.state;
  const state = allow(typeof rawState === 'string' ? rawState.replace(/^(BATCH|JOB)_STATE_/, '') : null, states);
  const terminal = ['SUCCEEDED', 'FAILED', 'CANCELLED', 'EXPIRED'].includes(state);
  const done = payload?.done === true || (payload?.done === undefined && terminal);
  const mismatch = accepted && ((saved && payload?.name != null && name !== saved) || (model != null && !MODELS.some((m) => [m, 'models/' + m].includes(model)))
    || (name && meta?.name != null && meta.name !== name)
    || (meta?.displayName != null && meta.displayName !== key)
    || (meta?.batchStats?.requestCount != null && String(meta.batchStats.requestCount) !== '1'));
  const batch = { name: saved ?? name, state: name ? state : null, done: Boolean(name && done), binding: 'unknown' };
  const conflict = { batch: { ...batch, binding: 'conflict' } };
  if (mismatch) return conflict;
  if (!accepted || !name) return { batch };
  // * REST may repeat the same output in the operation response and batch metadata. Compare the normalized lists.
  const containers = [payload.response, payload.response?.output, meta?.output];
  const lists = containers.map((c) => c?.inlinedResponses).filter((v) => v != null)
    .map((v) => Array.isArray(v) ? v : v.inlinedResponses);
  if (containers.some((c) => c?.responsesFile != null) || (terminal && !done)
      || (done && ['PENDING', 'RUNNING'].includes(state))
      || (lists.length && (state !== 'SUCCEEDED' || payload.error))) return conflict;
  // * An incomplete GET does not consume a known handle. A later GET can still prove the terminal result.
  if ((done && !terminal && !payload.error) || (state === 'SUCCEEDED' && !lists.length)) {
    return { batch: { ...batch, done: false } };
  }
  if (state !== 'SUCCEEDED') return { batch: { ...batch, binding: 'handle' } };
  if (lists.some((list) => !Array.isArray(list) || list.length !== 1
      || list[0]?.metadata?.key !== key || !isDeepStrictEqual(list, lists[0]))) return conflict;
  const item = lists[0][0];
  if (item.error && item.response) return conflict;
  return { batch: { ...batch, binding: 'inline' }, body: item.error ? null : item.response };
}

export function directOutcome(r, reserve) {
  const { over, ...meters } = metering(r.usage, reserve);
  const mismatch = r.model_version === 'other' || ['priority', 'flex', 'other'].includes(r.service_tier)
    || r.batch?.binding === 'conflict';
  const verification = mismatch ? 'mismatch' : r.model_version === null ? 'unknown' : 'verified';
  const route = { verification, evidence: verification === 'verified' ? 'google_model_version' : null };
  if (mismatch) { meters.estimated_nusd = null; meters.cost_basis = 'unknown'; }
  let status = 'failed';
  let reason = r.transport_accepted ? 'incomplete_model_output' : 'transport_rejected';
  if (over || mismatch) {
    status = 'policy_stop';
    reason = over ? 'reservation_bound_exceeded' : 'route_mismatch';
  } else if (r.http_status === null || r.http_status === 408 || r.http_status >= 500 || !r.parsed) {
    status = 'ambiguous';
    reason = 'unknown_transport';
  } else if (r.batch && !r.batch.done && r.batch.name && !['FAILED', 'CANCELLED', 'EXPIRED'].includes(r.batch.state)) {
    status = 'pending';
    reason = 'batch_pending';
  } else if (r.model_completed) {
    const tool = r.sandbox;
    const executed = !reserve.code || (tool.python && tool.code_parts > 0 && tool.execution_parts > 0
      && tool.outcome === 'OUTCOME_OK' && tool.stdout_format);
    if (!executed) reason = 'tool_failed';
    else { status = 'completed'; reason = null; }
  }
  return { ...meters, route, status, reason, observed_usd: null };
}

export function pollable(result) {
  return Boolean(result?.batch?.name && !result.batch.done && result.status !== 'policy_stop'
    && !['FAILED', 'CANCELLED', 'EXPIRED'].includes(result.batch.state));
}

/** Project external data onto fixed enums, counters and local grading facts before returning to the writer. */
export async function measureDirect(transport, request, reserve, previous) {
  const start = performance.now();
  let response, payload;
  try {
    response = previous ? await transport.status(batchUrl(previous.batch.name))
      : await transport.send(request.wire, reserve.endpoint, reserve.id);
    payload = await response.json();
  } catch { /* * Transport uncertainty retains the full reservation. */ }
  const api_ms = performance.now() - start;
  const accepted = response?.ok === true;
  const { batch, body } = reserve.wave === BATCH ? batchObservation(payload, reserve, previous, accepted)
    : { batch: null, body: payload };
  const candidate = Array.isArray(body?.candidates) && body.candidates.length === 1 ? body.candidates[0] : null;
  const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
  const answerParts = reserve.code ? parts.slice(parts.findLastIndex((p) => p?.codeExecutionResult) + 1) : parts;
  const text = answerParts.filter((p) => p && !p.thought && typeof p.text === 'string').map((p) => p.text).join('').trim();
  // * OTHER explicitly blocks a prompt but carries no policy evidence as a candidate finish reason.
  const prompt_block_reason = allow(body?.promptFeedback?.blockReason, PROMPT_BLOCKS);
  const finish = allow(candidate?.finishReason, finishes);
  const complete = accepted && !body?.error && !PROMPT_BLOCKS.includes(prompt_block_reason) && finish === 'STOP' && Boolean(text)
    && !parts.some((p) => p?.functionCall || (!reserve.code && (p?.executableCode || p?.codeExecutionResult)));
  const tool = reserve.code ? sandbox(parts, text) : null;
  const tier = body?.usageMetadata?.serviceTier;
  const r = { api_ms, http_status: count(response?.status), transport_accepted: accepted,
    parsed: Boolean(payload && typeof payload === 'object' && !Array.isArray(payload)
      && (!accepted || (batch ? batch.binding !== 'unknown' : Array.isArray(body?.candidates) || body?.promptFeedback))), batch,
    model_version: allow(body?.modelVersion, MODELS), service_tier: allow(typeof tier === 'string' ? tier.toLowerCase() : tier, tierNames),
    finish, prompt_block_reason, model_completed: complete, usage: usageOf(body?.usageMetadata), sandbox: tool };
  const outcome = directOutcome(r, reserve);
  const score = !complete || outcome.status === 'policy_stop' ? null : tool
    ? { valid: tool.answer_format, exact: outcome.status === 'completed' && tool.stdout_match && tool.answer_match }
    : grade(reserve, text);
  return { ...r, ...outcome, score };
}
