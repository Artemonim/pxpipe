import { estimateObservedCost, FLEX_RATES } from './budget.mjs';
import { MAX_SERIALIZED_REQUEST_BYTES } from './webp.mjs';

export const OPENROUTER_ORIGIN = 'https://openrouter.ai';
export const CHAT_COMPLETIONS_URL = `${OPENROUTER_ORIGIN}/api/v1/chat/completions`;
export const RESPONSES_URL = `${OPENROUTER_ORIGIN}/api/v1/responses`;
export const GENERATION_URL = `${OPENROUTER_ORIGIN}/api/v1/generation`;
export const KEY_USAGE_URL = `${OPENROUTER_ORIGIN}/api/v1/key`;
export const REQUEST_SEED = 20261204;

function numberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function numericCostDetails(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const output = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'number' && Number.isFinite(entry)) output[key] = entry;
    else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const nested = numericCostDetails(entry);
      if (nested && Object.keys(nested).length > 0) output[key] = nested;
    }
  }
  return Object.keys(output).length > 0 ? output : null;
}

function safeMessage(value, key) {
  let message = String(value ?? 'unknown upstream error');
  if (key) message = message.replaceAll(key, '[redacted]');
  message = message.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');
  return message.slice(0, 500);
}

export class OpenRouterError extends Error {
  constructor(message, details = {}) {
    super(`[openrouter] ${message}`);
    this.name = 'OpenRouterError';
    Object.assign(this, details);
  }
}

export function resolveOpenRouterKey(env = process.env, { allowLocalAlias = true } = {}) {
  // Deliberately do not inspect OPENROUTER_API_KEY or any other credential variable.
  const primary = env.OPENROUTER_TOOLS_API_KEY;
  const alias = allowLocalAlias ? env.OPENROUTER_KEY : undefined;
  const key = typeof primary === 'string' && primary.length > 0 ? primary : typeof alias === 'string' && alias.length > 0 ? alias : null;
  if (!key) throw new OpenRouterError('OPENROUTER_TOOLS_API_KEY is required for live calls; OPENROUTER_KEY is accepted only for the explicitly assigned local run');
  return key;
}

function imageDataUrl(image) {
  const rawBytes = Buffer.isBuffer(image) || image instanceof Uint8Array ? image : image?.bytes ?? image?.png;
  if (!rawBytes || rawBytes.length === 0) throw new OpenRouterError('image part requires nonempty encoded bytes');
  const bytes = Buffer.from(rawBytes);
  const mime = (Buffer.isBuffer(image) || image instanceof Uint8Array || image?.png) && !image?.mime ? 'image/png' : image?.mime;
  if (!['image/png', 'image/webp'].includes(mime)) throw new OpenRouterError(`unsupported image mime ${JSON.stringify(mime)}`);
  if (mime === 'image/png') {
    const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (!signature.every((value, index) => bytes[index] === value)) throw new OpenRouterError('image/png payload signature mismatch');
  } else if (bytes.length < 12 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP') {
    throw new OpenRouterError('image/webp payload is not RIFF/WEBP');
  }
  return `data:${mime};base64,${bytes.toString('base64')}`;
}

export function textPart(text) {
  return { type: 'text', text: String(text) };
}

export function imagePart(image) {
  return { type: 'image_url', image_url: { url: imageDataUrl(image) } };
}

export function inputTextPart(text) {
  return { type: 'input_text', text: String(text) };
}

export function inputImagePart(image) {
  return { type: 'input_image', image_url: imageDataUrl(image) };
}

export function serializedRequestBytes(body) {
  return Buffer.byteLength(JSON.stringify(body), 'utf8');
}

function validateRequest(model, messages, effort, maxTokens) {
  if (!Object.hasOwn(FLEX_RATES, model)) throw new OpenRouterError(`model ${model} lacks an approved conservative Flex rate`);
  if (!Array.isArray(messages) || messages.length === 0) throw new OpenRouterError('messages/input must be a nonempty array');
  if (!['none', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(effort)) throw new OpenRouterError(`unsupported reasoning effort ${effort}`);
  if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 8192) throw new OpenRouterError('maxTokens must be an integer 1..8192');
}

export function buildCompletionBody({ model, messages, effort, maxTokens, sessionId = null }) {
  validateRequest(model, messages, effort, maxTokens);
  return {
    model,
    messages,
    temperature: 0,
    seed: REQUEST_SEED,
    reasoning: { effort, exclude: true },
    max_tokens: maxTokens,
    provider: { only: ['google-ai-studio'], allow_fallbacks: false },
    service_tier: 'flex',
    stream: false,
    ...(sessionId === null ? {} : { session_id: String(sessionId) }),
  };
}

export function buildResponsesBody({ model, messages, effort, maxTokens, sessionId = null }) {
  validateRequest(model, messages, effort, maxTokens);
  if (sessionId !== null) throw new OpenRouterError('Responses API session_id is not registered for this experiment');
  return {
    model,
    input: messages,
    temperature: 0,
    seed: REQUEST_SEED,
    reasoning: { effort },
    max_output_tokens: maxTokens,
    provider: { only: ['google-ai-studio'], allow_fallbacks: false },
    service_tier: 'flex',
    stream: false,
  };
}

function extractContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    let text = '';
    for (const part of content) {
      if (part?.type === 'text' && typeof part.text === 'string') text += part.text;
    }
    return text;
  }
  return '';
}

function normalizeUsage(usage) {
  const promptDetails = usage?.prompt_tokens_details ?? {};
  const completionDetails = usage?.completion_tokens_details ?? {};
  return {
    prompt_tokens: numberOrNull(usage?.prompt_tokens),
    cached_tokens: numberOrNull(usage?.cached_tokens ?? promptDetails.cached_tokens),
    cache_write_tokens: numberOrNull(usage?.cache_write_tokens ?? promptDetails.cache_write_tokens),
    completion_tokens: numberOrNull(usage?.completion_tokens),
    reasoning_tokens: numberOrNull(usage?.reasoning_tokens ?? completionDetails.reasoning_tokens),
    reasoning_included_in_completion: true,
    cost: numberOrNull(usage?.cost),
    cost_details: numericCostDetails(usage?.cost_details),
  };
}

function parseCompletion(payload, requestedModel) {
  const choice = payload?.choices?.[0];
  const content = extractContent(choice?.message?.content);
  const finishReason = typeof choice?.finish_reason === 'string' ? choice.finish_reason : null;
  const usage = normalizeUsage(payload?.usage);
  const result = {
    api: 'chat',
    generation_id: typeof payload?.id === 'string' ? payload.id : null,
    content,
    finish_reason: finishReason,
    requested_model: requestedModel,
    returned_model: typeof payload?.model === 'string' ? payload.model : null,
    provider: typeof payload?.provider === 'string' ? payload.provider : null,
    service_tier: typeof payload?.service_tier === 'string' ? payload.service_tier : null,
    usage,
  };
  let technicalError = null;
  if (result.returned_model !== requestedModel) technicalError = `returned model ${JSON.stringify(result.returned_model)} does not match ${JSON.stringify(requestedModel)}`;
  else if (result.service_tier !== 'flex') technicalError = `returned service_tier ${JSON.stringify(result.service_tier)} is not flex`;
  else if (!result.provider) technicalError = 'response provider is missing';
  else if (finishReason === 'length' || finishReason === 'max_tokens') technicalError = `truncated completion finish_reason=${finishReason}`;
  else if (content.length === 0) technicalError = 'empty completion content';
  else if (!Number.isFinite(usage.prompt_tokens) || !Number.isFinite(usage.completion_tokens)) technicalError = 'required prompt/completion usage counters are missing';
  return { result, technicalError };
}

function responsesText(payload) {
  if (typeof payload?.output_text === 'string') return payload.output_text;
  let content = '';
  for (const item of payload?.output ?? []) {
    if (item?.type !== 'message' || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (part?.type === 'output_text' && typeof part.text === 'string') content += part.text;
    }
  }
  return content;
}

function normalizeResponsesUsage(usage) {
  const inputDetails = usage?.input_tokens_details ?? {};
  const outputDetails = usage?.output_tokens_details ?? {};
  return {
    prompt_tokens: numberOrNull(usage?.input_tokens),
    cached_tokens: numberOrNull(usage?.cached_tokens ?? inputDetails.cached_tokens),
    cache_write_tokens: numberOrNull(usage?.cache_write_tokens ?? inputDetails.cache_write_tokens),
    completion_tokens: numberOrNull(usage?.output_tokens),
    reasoning_tokens: numberOrNull(usage?.reasoning_tokens ?? outputDetails.reasoning_tokens),
    reasoning_included_in_completion: true,
    cost: numberOrNull(usage?.cost),
    cost_details: numericCostDetails(usage?.cost_details),
  };
}

function parseResponses(payload, requestedModel) {
  const content = responsesText(payload);
  const status = typeof payload?.status === 'string' ? payload.status : null;
  const incompleteReason = typeof payload?.incomplete_details?.reason === 'string' ? payload.incomplete_details.reason : null;
  const finishReason = status === 'completed' ? 'stop' : incompleteReason === 'max_output_tokens' ? 'length' : status;
  const usage = normalizeResponsesUsage(payload?.usage);
  const result = {
    api: 'responses',
    generation_id: typeof payload?.id === 'string' ? payload.id : null,
    content,
    finish_reason: finishReason,
    response_status: status,
    incomplete_reason: incompleteReason,
    requested_model: requestedModel,
    returned_model: typeof payload?.model === 'string' ? payload.model : null,
    provider: typeof payload?.provider === 'string' ? payload.provider : null,
    service_tier: typeof payload?.service_tier === 'string' ? payload.service_tier : null,
    usage,
  };
  let technicalError = null;
  if (result.returned_model !== requestedModel) technicalError = `returned model ${JSON.stringify(result.returned_model)} does not match ${JSON.stringify(requestedModel)}`;
  else if (result.service_tier !== 'flex') technicalError = `returned service_tier ${JSON.stringify(result.service_tier)} is not flex`;
  else if (!result.provider) technicalError = 'response provider is missing';
  else if (status === 'incomplete' || status === 'failed' || status === 'cancelled') technicalError = `truncated/incomplete Responses status=${status} reason=${incompleteReason}`;
  else if (status !== 'completed') technicalError = `unexpected Responses status ${JSON.stringify(status)}`;
  else if (content.length === 0) technicalError = 'empty Responses content';
  else if (!Number.isFinite(usage.prompt_tokens) || !Number.isFinite(usage.completion_tokens)) technicalError = 'required input/output usage counters are missing';
  return { result, technicalError };
}

function imageDeliveryGuard(messages, usage) {
  let imageCount = 0;
  for (const message of messages) {
    if (!Array.isArray(message?.content)) continue;
    for (const part of message.content) {
      if (part?.type === 'image_url' || part?.type === 'input_image') imageCount++;
    }
  }
  const minimumPromptTokens = imageCount * 1000;
  const promptTokens = Number.isFinite(usage?.prompt_tokens) ? usage.prompt_tokens : null;
  return {
    image_count: imageCount,
    threshold_tokens_per_image: 1000,
    minimum_prompt_tokens: minimumPromptTokens,
    actual_prompt_tokens: promptTokens,
    passed: promptTokens === null ? null : promptTokens >= minimumPromptTokens,
  };
}

function explicitlyNotBilled(response, payload) {
  const headers = ['x-openrouter-billed', 'x-billed', 'x-request-billed'];
  for (const name of headers) {
    const value = response.headers.get(name)?.toLowerCase();
    if (value === 'false' || value === '0' || value === 'no') return true;
  }
  return payload?.error?.metadata?.billed === false || payload?.billed === false;
}

async function responsePayload(response) {
  const text = await response.text();
  if (text.length === 0) return null;
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new OpenRouterError('upstream returned invalid JSON', { billingStatus: response.ok ? 'ambiguous' : 'not_billed', httpStatus: response.status, cause: error });
  }
}

async function fetchWithTimeout(url, { method = 'GET', key = null, body = null, timeoutMs = 90000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = { accept: 'application/json' };
    if (key) headers.authorization = `Bearer ${key}`;
    if (body !== null) headers['content-type'] = 'application/json';
    return await fetch(url, {
      method,
      headers,
      body: body === null ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

export class OpenRouterClient {
  constructor({ env = process.env, allowLocalAlias = true, timeoutMs = 90000, maxMissingCostSuccesses = 2, retryBackoffMs = [1000, 2000] } = {}) {
    this.env = env;
    this.allowLocalAlias = allowLocalAlias;
    this.timeoutMs = timeoutMs;
    this.maxMissingCostSuccesses = maxMissingCostSuccesses;
    this.retryBackoffMs = retryBackoffMs;
    this.key = null;
    this.missingCostSuccesses = 0;
  }

  apiKey() {
    if (!this.key) this.key = resolveOpenRouterKey(this.env, { allowLocalAlias: this.allowLocalAlias });
    return this.key;
  }

  async recoverGenerationCost(generationId) {
    if (!generationId) return { cost: null, cost_details: null, attempts: 0 };
    let attempts = 0;
    for (let index = 0; index < 2; index++) {
      attempts++;
      try {
        const response = await fetchWithTimeout(`${GENERATION_URL}?id=${encodeURIComponent(generationId)}`, { key: this.apiKey(), timeoutMs: Math.min(this.timeoutMs, 20000) });
        if (!response.ok) {
          if ([400, 401, 402, 403].includes(response.status)) break;
        } else {
          const payload = await responsePayload(response);
          const data = payload?.data ?? payload ?? {};
          const usage = data.usage ?? {};
          const cost = numberOrNull(usage.cost ?? data.cost);
          if (cost !== null) return { cost, cost_details: numericCostDetails(usage.cost_details ?? data.cost_details), attempts };
        }
      } catch {
        // Generation lookup is free and bounded; the original completion remains estimated.
      }
      if (index === 0) await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return { cost: null, cost_details: null, attempts };
  }

  async complete(spec, { onAttempt = null } = {}) {
    if (this.missingCostSuccesses >= this.maxMissingCostSuccesses) {
      throw new OpenRouterError(`missing-cost circuit breaker is open after ${this.missingCostSuccesses} estimated completions; reconcile /generation or stop`, { code: 'missing_cost_circuit_breaker', billingStatus: 'not_billed', reported: false });
    }
    const api = spec.api ?? 'chat';
    if (!['chat', 'responses'].includes(api)) throw new OpenRouterError(`unsupported API ${api}`);
    const body = api === 'responses' ? buildResponsesBody(spec) : buildCompletionBody(spec);
    const requestJsonBytes = serializedRequestBytes(body);
    if (requestJsonBytes > MAX_SERIALIZED_REQUEST_BYTES) {
      throw new OpenRouterError(`request_too_large: serialized JSON ${requestJsonBytes} exceeds ${MAX_SERIALIZED_REQUEST_BYTES} bytes before dispatch`, {
        code: 'request_too_large', billingStatus: 'not_billed', reported: false, requestJsonBytes,
      });
    }
    const endpoint = api === 'responses' ? RESPONSES_URL : CHAT_COMPLETIONS_URL;
    const key = this.apiKey();
    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const started = performance.now();
      let response;
      let payload;
      try {
        response = await fetchWithTimeout(endpoint, { method: 'POST', key, body, timeoutMs: this.timeoutMs });
        payload = await responsePayload(response);
      } catch (cause) {
        const error = cause instanceof OpenRouterError
          ? cause
          : new OpenRouterError(safeMessage(cause?.name === 'AbortError' ? `timeout after ${this.timeoutMs}ms` : cause?.message, key), {
            code: cause?.name === 'AbortError' ? 'timeout' : 'network_error', billingStatus: 'ambiguous', cause,
          });
        error.httpStatus ??= response?.status ?? null;
        error.billingStatus ??= 'ambiguous';
        error.latencyMs = performance.now() - started;
        if (onAttempt) await onAttempt({ attempt, httpStatus: error.httpStatus, result: null, error });
        error.reported = Boolean(onAttempt);
        throw error;
      }
      const latencyMs = performance.now() - started;
      if (!response.ok) {
        const notBilled = explicitlyNotBilled(response, payload);
        const ambiguous = response.status >= 500 || (response.status === 429 && !notBilled);
        const error = new OpenRouterError(safeMessage(payload?.error?.message ?? `HTTP ${response.status}`, key), {
          code: `http_${response.status}`,
          httpStatus: response.status,
          billingStatus: ambiguous ? 'ambiguous' : 'not_billed',
          latencyMs,
        });
        if (onAttempt) await onAttempt({ attempt, httpStatus: response.status, result: null, error });
        error.reported = Boolean(onAttempt);
        lastError = error;
        if (response.status === 429 && notBilled && attempt < 3) {
          await new Promise((resolve) => setTimeout(resolve, this.retryBackoffMs[attempt - 1] ?? 2000));
          continue;
        }
        // 400/401/402/403 and every other non-retryable response fail closed.
        throw error;
      }

      const parsed = api === 'responses' ? parseResponses(payload, spec.model) : parseCompletion(payload, spec.model);
      const result = parsed.result;
      result.latency_ms = latencyMs;
      result.request_json_bytes = requestJsonBytes;
      result.image_delivery_guard = imageDeliveryGuard(spec.messages, result.usage);
      const technicalError = result.image_delivery_guard.passed === false
        ? `image_dropped: prompt_tokens=${result.usage.prompt_tokens} below ${result.image_delivery_guard.minimum_prompt_tokens} for ${result.image_delivery_guard.image_count} fixed pages`
        : parsed.technicalError;
      if (result.usage.cost === null) {
        const recovered = await this.recoverGenerationCost(result.generation_id);
        result.cost_recovery_attempts = recovered.attempts;
        if (recovered.cost !== null) {
          result.usage.cost = recovered.cost;
          result.usage.cost_details = recovered.cost_details;
        }
      } else result.cost_recovery_attempts = 0;
      if (result.usage.cost === null) {
        this.missingCostSuccesses++;
        result.billing_status = 'estimated';
        result.estimated_cost_usd = estimateObservedCost(spec.model, result.usage, spec.fallbackEstimate);
        result.missing_cost = true;
      } else {
        this.missingCostSuccesses = 0;
        result.billing_status = 'confirmed';
        result.estimated_cost_usd = null;
        result.missing_cost = false;
      }
      if (technicalError) {
        const error = new OpenRouterError(`${technicalError}; technical/transport error, not OCR`, {
          code: finishCode(technicalError), billingStatus: result.billing_status, httpStatus: response.status, result, latencyMs,
        });
        if (onAttempt) await onAttempt({ attempt, httpStatus: response.status, result, error });
        error.reported = Boolean(onAttempt);
        throw error;
      }
      if (onAttempt) await onAttempt({ attempt, httpStatus: response.status, result, error: null });
      return result;
    }
    throw lastError ?? new OpenRouterError('completion ended without a result', { billingStatus: 'ambiguous' });
  }

  async keyUsage() {
    const key = this.apiKey();
    const response = await fetchWithTimeout(KEY_USAGE_URL, { key, timeoutMs: Math.min(this.timeoutMs, 20000) });
    const payload = await responsePayload(response);
    if (!response.ok) throw new OpenRouterError(safeMessage(payload?.error?.message ?? `key usage HTTP ${response.status}`, key), { code: `http_${response.status}`, httpStatus: response.status, billingStatus: 'not_billed' });
    const data = payload?.data ?? {};
    const output = {};
    for (const field of ['usage', 'usage_daily', 'usage_weekly', 'usage_monthly', 'limit', 'limit_remaining']) {
      if (typeof data[field] === 'number' && Number.isFinite(data[field])) output[field] = data[field];
    }
    return output;
  }
}

function finishCode(message) {
  if (message.startsWith('image_dropped')) return 'image_dropped';
  if (message.startsWith('truncated')) return 'truncated';
  if (message.startsWith('empty')) return 'empty';
  return 'transport_contract';
}

export async function publicMetadataSnapshot(models) {
  const response = await fetchWithTimeout(`${OPENROUTER_ORIGIN}/api/v1/models`, { timeoutMs: 30000 });
  const payload = await responsePayload(response);
  if (!response.ok) throw new OpenRouterError(`public models HTTP ${response.status}`, { code: `http_${response.status}`, billingStatus: 'not_billed' });
  const snapshots = [];
  for (const model of models) {
    const modelData = payload?.data?.find((entry) => entry.id === model) ?? null;
    const suffix = model.split('/').map(encodeURIComponent).join('/');
    const endpointsResponse = await fetchWithTimeout(`${OPENROUTER_ORIGIN}/api/v1/models/${suffix}/endpoints`, { timeoutMs: 30000 });
    const endpointsPayload = await responsePayload(endpointsResponse);
    if (!endpointsResponse.ok) throw new OpenRouterError(`public endpoints HTTP ${endpointsResponse.status} for ${model}`, { code: `http_${endpointsResponse.status}`, billingStatus: 'not_billed' });
    snapshots.push({ model, model_data: modelData, endpoints: endpointsPayload?.data ?? endpointsPayload });
  }
  return { source: OPENROUTER_ORIGIN, public_unauthenticated: true, fetched_at: new Date().toISOString(), models: snapshots };
}
