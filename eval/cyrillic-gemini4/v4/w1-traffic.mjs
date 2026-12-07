// ! DEPRECATED v4 HISTORICAL HARNESS — DO NOT IMPORT OR COPY INTO v5.
// ! readDiagnostics strips error.message and error.metadata.raw, blinding 4xx/5xx troubleshooting. Use eval/cyrillic-gemini4/v5/diagnostics.mjs instead.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { buildCompletionBodyV3 } from '../v3/openrouter-v3.mjs';
import { V3_MODEL_RATES } from '../v3/config-v3.mjs';
import { MAX_SERIALIZED_REQUEST_BYTES } from '../webp.mjs';

export const ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
const IMAGE_UPPER_BOUND = 2240;
const REQUEST_TIMEOUT_MS = 120_000;
const DOTENV = new URL('../../../.env', import.meta.url);
export const hash = (data) => createHash('sha256').update(data).digest('hex');

function ratesFor(model, tier) {
  if (!['flex', 'default'].includes(tier) || !['google/gemini-4-hydrogen', 'google/gemini-4-neon'].includes(model)
      || (model === 'google/gemini-4-neon' && tier !== 'flex')) return null;
  return V3_MODEL_RATES[tier === 'flex' ? 'flex' : 'standard'][model];
}

function quote(prompt, completion, rates) {
  return Math.ceil((prompt * rates.input + completion * rates.output) * 1000);
}

/** Checks the reservation at journal read time, including sibling waves whose fixtures are not loaded. */
export function validReservation(row) {
  const rates = ratesFor(row.model, row.tier);
  return rates && row.endpoint === ENDPOINT && row.provider_tag === (row.tier === 'flex' ? 'google-ai-studio/flex' : 'google-ai-studio')
    && Array.isArray(row.price_per_m) && row.price_per_m.length === 2
    && row.price_per_m[0] === rates.input && row.price_per_m[1] === rates.output
    && [row.prompt_bound, row.completion_bound, row.wire_bytes, row.reserve_nusd].every((n) => Number.isSafeInteger(n) && n > 0)
    && row.completion_bound <= 16384 && row.wire_bytes <= MAX_SERIALIZED_REQUEST_BYTES
    && Number.isSafeInteger(row.image_count) && row.image_count >= 0 && row.prompt_bound >= row.image_count * IMAGE_UPPER_BOUND
    && typeof row.wire_sha256 === 'string' && /^[a-f0-9]{64}$/.test(row.wire_sha256)
    && row.reserve_nusd === quote(row.prompt_bound, row.completion_bound, rates);
}

/** Bounds model input through UTF-8 bytes of the chat/schema/tool fields plus framing and decoded visual tokens. */
export function boundPrompt(body) {
  let imageCount = 0;
  let parts = 0;
  const messages = body.messages.map(({ role, content }) => {
    if (typeof content === 'string') return { role, content };
    return { role, content: content.map((part) => {
      parts++;
      if (part.type === 'text' && typeof part.text === 'string') return part;
      if (part.type !== 'image_url' || !/^data:image\/(?:webp|png);base64,/.test(part.image_url?.url)) {
        throw new Error('Unpriced content part.');
      }
      imageCount++;
      return { type: 'image_url', detail: part.image_url.detail };
    }) };
  });
  const chatBytes = Buffer.byteLength(JSON.stringify({
    messages, tools: body.tools, tool_choice: body.tool_choice, response_format: body.response_format,
  }));
  const framing = 256 + (body.messages.length + parts + (body.tools?.length ?? 0)) * 64;
  return { prompt_bound: chatBytes + framing + imageCount * IMAGE_UPPER_BOUND, image_count: imageCount };
}

/** Serializes the very bytes sent and reserves a worst-case uncached prompt plus the total completion limit. */
export function prepareRequest(spec) {
  const { model, serviceTier: tier, effort, maxTokens, messages, tools, responseFormat } = spec;
  const rates = ratesFor(model, tier);
  if (!rates) throw new Error('Requested route has no approved price ceiling.');
  if (tools && !tools.every((tool) => tool.type === 'function' && tool.function?.name)) {
    throw new Error('Only client-side function declarations are priced.');
  }
  const { input, output } = rates;
  const body = buildCompletionBodyV3({
    model, messages, serviceTier: tier === 'default' ? 'standard' : tier,
    effort, reasoningMaxTokens: spec.reasoningMaxTokens, maxTokens, seed: null, sessionId: spec.sessionId, tools, toolChoice: tools ? 'none' : null, responseFormat,
  });
  body.service_tier = tier;
  body.plugins = [];
  body.provider = {
    only: [tier === 'flex' ? 'google-ai-studio/flex' : 'google-ai-studio'],
    allow_fallbacks: false, require_parameters: true, max_price: { prompt: input, completion: output },
  };
  const wire = JSON.stringify(body);
  const wireBytes = Buffer.byteLength(wire);
  if (wireBytes > MAX_SERIALIZED_REQUEST_BYTES) throw new Error('Synthetic request exceeds the wire limit.');
  const bounds = boundPrompt(body);
  return { wire, audit: {
    model, tier, endpoint: ENDPOINT, provider_tag: body.provider.only[0], price_per_m: [input, output],
    ...(Object.hasOwn(spec, 'reasoningMaxTokens') ? { reasoning_wire: body.reasoning } : {}),
    ...bounds, completion_bound: maxTokens, wire_bytes: wireBytes, wire_sha256: hash(wire),
    reserve_nusd: quote(bounds.prompt_bound, maxTokens, rates),
  } };
}

/** Loads the designated project-local research key only when a live invocation needs traffic. */
export function localSender() {
  let key;
  try {
    key = parseEnv(readFileSync(DOTENV, 'utf8')).OPENROUTER_KEY;
  } catch {
    throw new Error('Cannot read the project research key file.');
  }
  if (!key || /\s/.test(key)) throw new Error('Set a valid OPENROUTER_KEY in the project .env.');
  return (wire, _id, signal) => fetch(ENDPOINT, {
    method: 'POST', redirect: 'error', signal: signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: { 'Content-Type': 'application/json', 'X-OpenRouter-Cache': 'false', Authorization: `Bearer ${key}` }, body: wire,
  });
}

const count = (n) => Number.isSafeInteger(n) && n >= 0 ? n : null;
const price = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;

const BASE_PROVIDERS = ['Google AI Studio', 'google-ai-studio'];
const FLEX_PROVIDERS = ['Google AI Studio Flex', 'google-ai-studio/flex'];
const costMatches = (actual, expected) => price(actual) !== null && price(expected) !== null
  && Math.abs(actual - expected) <= 0.5e-9;

function defaultPriceMatches(usage, observed, model) {
  const { prompt_tokens: prompt, cached_tokens: cached, completion_tokens: output } = usage;
  if (![prompt, cached, output].every((n) => count(n) !== null) || prompt === 0 || cached > prompt
      || usage.write_tokens !== 0 || usage.unpriced_components !== false) return false;
  const rates = V3_MODEL_RATES.standard[model];
  if (!rates) return false;
  const inputUsd = ((prompt - cached) * rates.input + cached * rates.cacheRead) / 1e6;
  const outputUsd = output * rates.output / 1e6;
  return costMatches(observed, inputUsd + outputUsd)
    && (usage.billed_prompt_usd == null || costMatches(usage.billed_prompt_usd, inputUsd))
    && (usage.billed_completion_usd == null || costMatches(usage.billed_completion_usd, outputUsd));
}

/** Checks the observed tier or corroborates an absent default tier using independently metered usage and cost. */
export function routeAssessment(route, audit, usage, observed) {
  const tier = route.tier === 'standard' ? 'default' : route.tier;
  const providerAllowed = BASE_PROVIDERS.includes(route.provider)
    || (audit.tier === 'flex' && FLEX_PROVIDERS.includes(route.provider));
  if ((route.model !== null && route.model !== audit.model) || (route.provider !== null && !providerAllowed)
      || (tier !== null && tier !== audit.tier)) return { verification: 'mismatch', evidence: null };
  if (route.model === audit.model && providerAllowed) {
    if (tier === audit.tier) return { verification: 'verified', evidence: 'service_tier' };
    if (tier === null && audit.tier === 'default' && defaultPriceMatches(usage, observed, audit.model)) {
      return { verification: 'verified', evidence: 'metered_default_rate' };
    }
  }
  return { verification: 'unknown', evidence: null };
}

function readRoute(payload, audit, usage, observed) {
  const model = payload?.model;
  const provider = payload?.provider;
  const tier = payload?.service_tier;
  const knownProvider = BASE_PROVIDERS.includes(provider) || FLEX_PROVIDERS.includes(provider);
  const route = {
    model: model == null ? null : (model === audit.model ? model : 'other'),
    provider: provider == null ? null : (knownProvider ? provider : 'other'),
    tier: tier == null ? null : (['default', 'standard', 'flex', 'priority', 'auto'].includes(tier) ? tier : 'other'),
  };
  return { ...route, ...routeAssessment(route, audit, usage, observed) };
}

function answerOutcome(choice) {
  if (!choice?.message || typeof choice.message !== 'object' || Array.isArray(choice.message)
      || (choice.message.role != null && choice.message.role !== 'assistant')) return 'invalid';
  if (choice?.message?.tool_calls?.length || choice?.message?.function_call) return 'tool_call';
  if (choice?.finish_reason === 'length') return 'truncated';
  if (choice?.finish_reason === 'tool_calls') return 'tool_call';
  if (choice?.finish_reason !== 'stop' || typeof choice?.message?.content !== 'string'
      || !choice.message.content.trim()) return 'invalid';
  try {
    const answer = JSON.parse(choice.message.content);
    return answer?.ok === true && Object.keys(answer).length === 1 ? 'acknowledged' : 'other_answer';
  } catch {
    return 'other_answer';
  }
}

export function hasUnpricedComponents(meter) {
  // * Unrecognized charge-bearing fields disable price-based tier inference. Explicit tier evidence is independent.
  const extra = (object, known) => Object.entries(object ?? {}).some(([key, value]) =>
    !known.includes(key) && value !== null && value !== false && value !== 0);
  return extra(meter, ['prompt_tokens', 'completion_tokens', 'total_tokens', 'cost', 'cost_details', 'cached_tokens',
    'cache_write_tokens', 'reasoning_tokens', 'prompt_tokens_details', 'completion_tokens_details', 'server_tool_use'])
    || extra(meter?.prompt_tokens_details, ['cached_tokens', 'cache_write_tokens', 'text_tokens', 'image_tokens'])
    || extra(meter?.completion_tokens_details, ['reasoning_tokens', 'text_tokens'])
    || extra(meter?.server_tool_use, [])
    || extra(meter?.cost_details, ['upstream_inference_cost', 'upstream_inference_prompt_cost', 'upstream_inference_completions_cost'])
    || ['upstream_inference_prompt_cost', 'upstream_inference_completions_cost'].some((key) =>
      meter?.cost_details?.[key] != null && price(meter.cost_details[key]) === null)
    || (meter?.cost_details?.upstream_inference_cost != null
      && !costMatches(price(meter.cost_details.upstream_inference_cost), price(meter.cost)));
}

const errorCodes = [400, 401, 402, 403, 404, 408, 412, 413, 422, 429, 500, 502, 503, 504];
const errorTypes = ['rate_limit_exceeded', 'permission_denied', 'content_policy_violation', 'payment_required', 'authentication',
  'provider_overloaded', 'provider_unavailable', 'invalid_request', 'context_length_exceeded',
  'max_tokens_exceeded', 'token_limit_exceeded', 'server', 'timeout'];
const limitSources = ['openrouter_credits', 'openrouter_key_limit', 'openrouter_in_flight_budget',
  'openrouter_guardrail_budget', 'openrouter_workspace_budget'];
const allowed = (list, value) => list.includes(value) ? value : null;

// * Only documented Chat Completions codes and numeric retry counters cross the transport boundary.
// ! Historical v4 allowlist drops error.message and error.metadata.raw (caused opaque HTTP 403). Use v5/diagnostics.mjs in new code.
function readDiagnostics(response, payload) {
  const error = payload?.error ?? payload?.choices?.[0]?.error;
  const header = (name) => response?.headers?.get(name);
  const integer = (value) => typeof value === 'string' && /^\d{1,15}$/.test(value) ? count(Number(value)) : null;
  const retry = header('Retry-After');
  const date = typeof retry === 'string' && retry.length === 29 ? Date.parse(retry) : NaN;
  return {
    error_code: allowed(errorCodes, error?.code), error_type: allowed(errorTypes, error?.metadata?.error_type),
    limit_source: allowed(limitSources, error?.metadata?.limit_source),
    retry_after_seconds: integer(retry),
    retry_after_utc_ms: Number.isFinite(date) && new Date(date).toUTCString() === retry ? count(date) : null,
    rate_limit: integer(header('X-RateLimit-Limit')), rate_remaining: integer(header('X-RateLimit-Remaining')),
    rate_reset_utc_ms: integer(header('X-RateLimit-Reset')),
    length: payload?.choices?.[0]?.finish_reason === 'length',
  };
}

export function validDiagnostics(d) {
  return d && Object.keys(d).length === 9 && typeof d.length === 'boolean'
    && allowed(errorCodes, d.error_code) === d.error_code && allowed(errorTypes, d.error_type) === d.error_type
    && allowed(limitSources, d.limit_source) === d.limit_source
    && ['retry_after_seconds', 'retry_after_utc_ms', 'rate_limit', 'rate_remaining', 'rate_reset_utc_ms']
      .every((key) => count(d[key]) === d[key]) && (d.retry_after_seconds === null || d.retry_after_utc_ms === null);
}

/** Normalizes every external response to a small allowlist. The sender returns a Fetch Response. */
export async function measureRequest(send, wire, audit, id, {
  cacheMeasurement = false, grade, timeApi = false, diagnostics = false, stopOnRefusal = false,
} = {}) {
  let response;
  let payload;
  let bodyInterrupted = false;
  const start = timeApi ? performance.now() : null;
  try {
    response = await send(wire, id);
    payload = await response.json();
  } catch (error) {
    // * W1 repeats distinguish a lost body after successful headers from malformed JSON. Both retain the full reservation.
    bodyInterrupted = stopOnRefusal && response?.ok === true && typeof response.json === 'function'
      && ['AbortError', 'TimeoutError', 'TypeError'].includes(error?.name);
  }
  const apiMs = timeApi ? performance.now() - start : null;
  const usage = {
    prompt_tokens: count(payload?.usage?.prompt_tokens), completion_tokens: count(payload?.usage?.completion_tokens),
    cached_tokens: count(payload?.usage?.cached_tokens ?? payload?.usage?.prompt_tokens_details?.cached_tokens),
    write_tokens: count(payload?.usage?.cache_write_tokens ?? payload?.usage?.prompt_tokens_details?.cache_write_tokens),
    reasoning_tokens: count(payload?.usage?.reasoning_tokens ?? payload?.usage?.completion_tokens_details?.reasoning_tokens),
    ...(grade ? { image_tokens: count(payload?.usage?.prompt_tokens_details?.image_tokens) } : {}),
    unpriced_components: hasUnpricedComponents(payload?.usage),
    billed_prompt_usd: price(payload?.usage?.cost_details?.upstream_inference_prompt_cost),
    billed_completion_usd: price(payload?.usage?.cost_details?.upstream_inference_completions_cost),
  };
  const observed = price(payload?.usage?.cost);
  const route = readRoute(payload, audit, usage, observed);
  const outcome = answerOutcome(payload?.choices?.[0]);
  const statusCode = count(response?.status);
  const denied = [400, 401, 402, 403, 404, 405, 413, 422].includes(statusCode)
    || (stopOnRefusal && payload?.choices?.[0]?.message?.refusal != null)
    || payload?.choices?.[0]?.finish_reason === 'content_filter';
  let status = 'completed';
  let reason = null;
  if ((observed !== null && Math.ceil(observed * 1e9) > audit.reserve_nusd)
      || usage.prompt_tokens > audit.prompt_bound || usage.completion_tokens > audit.completion_bound) {
    status = 'policy_stop'; reason = 'reservation_bound_exceeded';
  } else if (route.verification === 'mismatch' || denied) {
    status = 'policy_stop'; reason = denied ? 'request_denied' : 'route_mismatch';
  } else if (!response?.ok || !payload || payload.error || !payload.choices?.[0] || (diagnostics && payload.choices[0].error)
      || usage.prompt_tokens === null || usage.completion_tokens === null || outcome === 'invalid'
      || (usage.cached_tokens !== null && usage.cached_tokens > usage.prompt_tokens)
      || (usage.reasoning_tokens !== null && usage.reasoning_tokens > usage.completion_tokens)) {
    status = 'ambiguous'; reason = !response || bodyInterrupted ? 'transport' : 'invalid_response';
  } else if (observed === null) {
    status = 'ambiguous'; reason = 'missing_price';
  } else if (outcome === 'tool_call' || (outcome === 'truncated' && !cacheMeasurement)) {
    status = 'failed'; reason = outcome;
  } else if (route.verification === 'unknown') {
    status = 'unverified'; reason = 'missing_route_evidence';
  }
  const generationId = payload?.id;
  return { status, reason, route, usage, outcome, http_status: statusCode, observed_usd: observed,
    ...(diagnostics ? { diagnostics: readDiagnostics(response, payload) } : {}),
    ...(timeApi ? { api_ms: apiMs } : {}),
    ...(grade ? { score: ['completed', 'unverified'].includes(status) ? grade(payload.choices[0].message.content) : null } : {}),
    generation_id: typeof generationId === 'string' && /^gen-[0-9]{6,16}-[A-Za-z0-9]{3,80}$/.test(generationId)
      ? generationId : null };
}
