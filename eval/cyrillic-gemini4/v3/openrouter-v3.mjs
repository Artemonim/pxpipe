import { MAX_SERIALIZED_REQUEST_BYTES } from '../webp.mjs';
import {
  CHAT_COMPLETIONS_URL,
  GENERATION_URL,
  KEY_USAGE_URL,
  OpenRouterError,
  REQUEST_SEED,
  resolveOpenRouterKey,
  serializedRequestBytes,
} from '../openrouter-client.mjs';
import { V3_MODEL_RATES } from './config-v3.mjs';
import { estimateObservedCostV3 } from './budget-v3.mjs';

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

function imageDataUrl(image) {
  const rawBytes = Buffer.isBuffer(image) || image instanceof Uint8Array ? image : image?.bytes ?? image?.png;
  if (!rawBytes || rawBytes.length === 0) throw new OpenRouterError('image part requires nonempty encoded bytes');
  const bytes = Buffer.from(rawBytes);
  const mime =
    (Buffer.isBuffer(image) || image instanceof Uint8Array || image?.png) && !image?.mime
      ? 'image/png'
      : image?.mime;
  if (!['image/png', 'image/webp', 'image/jpeg'].includes(mime)) {
    throw new OpenRouterError(`unsupported image mime ${JSON.stringify(mime)}`);
  }
  if (mime === 'image/png') {
    const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (!signature.every((value, index) => bytes[index] === value)) {
      throw new OpenRouterError('image/png payload signature mismatch');
    }
  } else if (mime === 'image/webp') {
    if (bytes.length < 12 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP') {
      throw new OpenRouterError('image/webp payload is not RIFF/WEBP');
    }
  } else if (mime === 'image/jpeg') {
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
      throw new OpenRouterError('image/jpeg payload signature mismatch');
    }
  }
  return `data:${mime};base64,${bytes.toString('base64')}`;
}

export function textPartV3(text) {
  return { type: 'text', text: String(text) };
}

export function imagePartV3(image, { detail = null, mediaResolution = null } = {}) {
  const imageUrl = { url: imageDataUrl(image) };
  if (detail !== null) imageUrl.detail = detail;
  const part = { type: 'image_url', image_url: imageUrl };
  if (mediaResolution !== null) part.media_resolution = mediaResolution;
  return part;
}

function validateSpecV3(spec) {
  const tier = spec.serviceTier ?? 'flex';
  if (!Object.hasOwn(V3_MODEL_RATES, tier)) {
    throw new OpenRouterError(`unsupported serviceTier ${tier}`);
  }
  if (!Object.hasOwn(V3_MODEL_RATES[tier], spec.model)) {
    throw new OpenRouterError(`model ${spec.model} lacks approved rate for tier ${tier}`);
  }
  if (!Array.isArray(spec.messages) || spec.messages.length === 0) {
    throw new OpenRouterError('messages must be a nonempty array');
  }
  if (spec.effort !== null && spec.effort !== undefined) {
    if (!['none', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(spec.effort)) {
      throw new OpenRouterError(`unsupported reasoning effort ${spec.effort}`);
    }
  }
  if (!Number.isInteger(spec.maxTokens) || spec.maxTokens < 1 || spec.maxTokens > 16384) {
    throw new OpenRouterError('maxTokens must be an integer 1..16384');
  }
  if (spec.reasoningMaxTokens !== null && spec.reasoningMaxTokens !== undefined) {
    if (!Number.isInteger(spec.reasoningMaxTokens) || spec.reasoningMaxTokens < 1 || spec.reasoningMaxTokens > 16384) {
      throw new OpenRouterError('reasoningMaxTokens must be an integer 1..16384');
    }
  }
  const temp = spec.temperature ?? 0;
  if (typeof temp !== 'number' || !Number.isFinite(temp) || temp < 0 || temp > 2) {
    throw new OpenRouterError(`invalid temperature ${temp}`);
  }
}

export function buildCompletionBodyV3({
  model,
  messages,
  effort = 'low',
  maxTokens,
  serviceTier = 'flex',
  temperature = 0,
  seed = REQUEST_SEED,
  excludeReasoning = true,
  reasoningMaxTokens = null,
  sessionId = null,
  responseFormat = null,
  tools = null,
  toolChoice = null,
  extraBody = null,
}) {
  validateSpecV3({ model, messages, effort, maxTokens, serviceTier, temperature, reasoningMaxTokens });

  // * OpenRouter accepts either reasoning.max_tokens or reasoning.effort; avoid sending conflicting pair.
  const reasoning = reasoningMaxTokens !== null
    ? { max_tokens: reasoningMaxTokens, exclude: Boolean(excludeReasoning) }
    : { effort, exclude: Boolean(excludeReasoning) };

  const body = {
    model,
    messages,
    temperature,
    reasoning,
    max_tokens: maxTokens,
    provider: { only: ['google-ai-studio'], allow_fallbacks: false },
    stream: false,
  };
  // * OpenRouter Google AI Studio routes default 2x tier when `service_tier` is omitted (null in metadata.json),
  // * whereas `service_tier: 'flex'` explicitly pins the 1x Flex endpoint (regression VB-H1 / ASTRA-H5).
  if (serviceTier === 'flex') body.service_tier = 'flex';
  if (seed !== null && seed !== undefined) body.seed = seed;
  if (sessionId !== null && sessionId !== undefined) body.session_id = String(sessionId);
  if (responseFormat !== null && responseFormat !== undefined) body.response_format = responseFormat;
  if (tools !== null && tools !== undefined) body.tools = tools;
  if (toolChoice !== null && toolChoice !== undefined) body.tool_choice = toolChoice;
  if (extraBody && typeof extraBody === 'object' && !Array.isArray(extraBody)) {
    Object.assign(body, extraBody);
  }
  return body;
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

function extractReasoningText(message) {
  if (!message || typeof message !== 'object') return null;
  if (typeof message.reasoning === 'string' && message.reasoning.length > 0) {
    return message.reasoning;
  }
  if (typeof message.reasoning_content === 'string' && message.reasoning_content.length > 0) {
    return message.reasoning_content;
  }
  if (Array.isArray(message.reasoning_details) && message.reasoning_details.length > 0) {
    const chunks = [];
    for (const item of message.reasoning_details) {
      if (typeof item?.text === 'string' && item.text.length > 0) chunks.push(item.text);
      else if (typeof item?.summary === 'string' && item.summary.length > 0) chunks.push(item.summary);
    }
    if (chunks.length > 0) return chunks.join('\n');
  }
  return null;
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

function imageDeliveryGuard(messages, usage, minTokensPerImage = 1000) {
  let imageCount = 0;
  for (const message of messages) {
    if (!Array.isArray(message?.content)) continue;
    for (const part of message.content) {
      if (part?.type === 'image_url' || part?.type === 'input_image') imageCount++;
    }
  }
  const minimumPromptTokens = imageCount * minTokensPerImage;
  const promptTokens = Number.isFinite(usage?.prompt_tokens) ? usage.prompt_tokens : null;
  return {
    image_count: imageCount,
    threshold_tokens_per_image: minTokensPerImage,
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
    const ambiguous = response.ok || response.status >= 500 || response.status === 429;
    throw new OpenRouterError('upstream returned invalid JSON', {
      billingStatus: ambiguous ? 'ambiguous' : 'not_billed',
      httpStatus: response.status,
      cause: error,
    });
  }
}

async function fetchJsonWithTimeout(url, { method = 'GET', key = null, body = null, timeoutMs = 90000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = { accept: 'application/json' };
    if (key) headers.authorization = `Bearer ${key}`;
    if (body !== null) headers['content-type'] = 'application/json';
    const response = await fetch(url, {
      method,
      headers,
      body: body === null ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    // * Keep abort timer active until full response body is read (regression ASTRA R2 #4).
    const payload = await responsePayload(response);
    return { response, payload };
  } finally {
    clearTimeout(timer);
  }
}

function finishCode(message) {
  if (message.startsWith('image_dropped')) return 'image_dropped';
  if (message.startsWith('truncated')) return 'truncated';
  if (message.startsWith('content_filter')) return 'content_filter';
  if (message.startsWith('empty')) return 'empty';
  return 'transport_contract';
}

export class OpenRouterClientV3 {
  constructor({
    env = process.env,
    allowLocalAlias = true,
    timeoutMs = 120000,
    maxMissingCostSuccesses = 2,
    retryBackoffMs = [1000, 2000],
    maxUnbilled429Attempts = 3,
  } = {}) {
    this.env = env;
    this.allowLocalAlias = allowLocalAlias;
    this.timeoutMs = timeoutMs;
    this.maxMissingCostSuccesses = maxMissingCostSuccesses;
    this.retryBackoffMs = retryBackoffMs;
    this.maxUnbilled429Attempts = Number.isInteger(maxUnbilled429Attempts) && maxUnbilled429Attempts >= 1
      ? maxUnbilled429Attempts
      : 3;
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
        const { response, payload } = await fetchJsonWithTimeout(`${GENERATION_URL}?id=${encodeURIComponent(generationId)}`, {
          key: this.apiKey(),
          timeoutMs: Math.min(this.timeoutMs, 20000),
        });
        if (!response.ok) {
          if ([400, 401, 402, 403].includes(response.status)) break;
        } else {
          const data = payload?.data ?? payload ?? {};
          const usage = data.usage ?? {};
          const cost = numberOrNull(usage.cost ?? data.cost);
          if (cost !== null) {
            return {
              cost,
              cost_details: numericCostDetails(usage.cost_details ?? data.cost_details),
              attempts,
            };
          }
        }
      } catch {
        // * Generation lookup is free and bounded; the original completion stays estimated.
      }
      if (index === 0) await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return { cost: null, cost_details: null, attempts };
  }

  async complete(spec, { onAttempt = null, maxUnbilled429Attempts = this.maxUnbilled429Attempts } = {}) {
    if (this.missingCostSuccesses >= this.maxMissingCostSuccesses) {
      throw new OpenRouterError(
        `missing-cost circuit breaker open after ${this.missingCostSuccesses} estimated completions`,
        { code: 'missing_cost_circuit_breaker', billingStatus: 'not_billed', reported: false },
      );
    }

    const serviceTier = spec.serviceTier ?? 'flex';
    let body;
    let key;
    try {
      body = buildCompletionBodyV3({ ...spec, serviceTier });
      key = this.apiKey();
    } catch (err) {
      if (err && typeof err === 'object') {
        err.billingStatus ??= 'not_billed';
        err.reported = false;
      }
      throw err;
    }
    const requestJsonBytes = serializedRequestBytes(body);
    if (requestJsonBytes > MAX_SERIALIZED_REQUEST_BYTES) {
      throw new OpenRouterError(
        `request_too_large: serialized JSON ${requestJsonBytes} exceeds ${MAX_SERIALIZED_REQUEST_BYTES} bytes`,
        { code: 'request_too_large', billingStatus: 'not_billed', reported: false, requestJsonBytes },
      );
    }

    const maxAttempts = Number.isInteger(maxUnbilled429Attempts) && maxUnbilled429Attempts >= 1
      ? maxUnbilled429Attempts
      : 3;
    let lastError = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const started = performance.now();
      let response;
      let payload;
      try {
        const out = await fetchJsonWithTimeout(CHAT_COMPLETIONS_URL, {
          method: 'POST',
          key,
          body,
          timeoutMs: this.timeoutMs,
        });
        response = out.response;
        payload = out.payload;
      } catch (cause) {
        const error = cause instanceof OpenRouterError
          ? cause
          : new OpenRouterError(
              safeMessage(cause?.name === 'AbortError' ? `timeout after ${this.timeoutMs}ms` : cause?.message, key),
              { code: cause?.name === 'AbortError' ? 'timeout' : 'network_error', billingStatus: 'ambiguous', cause },
            );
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
        if (response.status === 429 && notBilled && attempt < maxAttempts) {
          await new Promise((resolve) => setTimeout(resolve, this.retryBackoffMs[attempt - 1] ?? 2000));
          continue;
        }
        throw error;
      }

      const choice = payload?.choices?.[0];
      const content = extractContent(choice?.message?.content);
      const reasoningText = spec.excludeReasoning === false ? extractReasoningText(choice?.message) : null;
      const finishReason = typeof choice?.finish_reason === 'string' ? choice.finish_reason : null;
      const nativeFinishReason = typeof choice?.native_finish_reason === 'string' ? choice.native_finish_reason : null;
      const usage = normalizeUsage(payload?.usage);
      const result = {
        api: 'chat',
        generation_id: typeof payload?.id === 'string' ? payload.id : null,
        content,
        reasoning_text: reasoningText,
        reasoning_chars: reasoningText ? Array.from(reasoningText).length : 0,
        finish_reason: finishReason,
        native_finish_reason: nativeFinishReason,
        requested_model: spec.model,
        returned_model: typeof payload?.model === 'string' ? payload.model : null,
        provider: typeof payload?.provider === 'string' ? payload.provider : null,
        service_tier: typeof payload?.service_tier === 'string' ? payload.service_tier : null,
        usage,
        latency_ms: latencyMs,
        request_json_bytes: requestJsonBytes,
        image_delivery_guard: imageDeliveryGuard(spec.messages, usage, spec.minVisionTokensPerPage ?? 1000),
      };

      let technicalError = null;
      if (result.returned_model !== spec.model) {
        technicalError = `returned model ${JSON.stringify(result.returned_model)} does not match ${JSON.stringify(spec.model)}`;
      } else if (serviceTier === 'flex' && result.service_tier !== 'flex') {
        technicalError = `returned service_tier ${JSON.stringify(result.service_tier)} is not flex`;
      } else if (serviceTier === 'standard' && result.service_tier === 'flex') {
        technicalError = `requested standard (default) tier but routed to flex`;
      } else if (!result.provider) {
        technicalError = 'response provider is missing';
      } else if (!spec.allowLowImageTokens && result.image_delivery_guard.passed === false) {
        technicalError = `image_dropped: prompt_tokens=${result.usage.prompt_tokens} below ${result.image_delivery_guard.minimum_prompt_tokens}`;
      } else if (finishReason === 'length' || finishReason === 'max_tokens') {
        technicalError = `truncated completion finish_reason=${finishReason}`;
      } else if (finishReason === 'content_filter' && !spec.allowSafetyRefusal) {
        technicalError = `content_filter native=${nativeFinishReason}`;
      } else if (content.length === 0 && !spec.allowSafetyRefusal) {
        technicalError = 'empty completion content';
      } else if (!Number.isFinite(usage.prompt_tokens) || !Number.isFinite(usage.completion_tokens)) {
        technicalError = 'required prompt/completion usage counters are missing';
      }

      if (result.usage.cost === null) {
        const recovered = await this.recoverGenerationCost(result.generation_id);
        result.cost_recovery_attempts = recovered.attempts;
        if (recovered.cost !== null) {
          result.usage.cost = recovered.cost;
          result.usage.cost_details = recovered.cost_details;
        }
      } else {
        result.cost_recovery_attempts = 0;
      }

      if (result.usage.cost === null) {
        this.missingCostSuccesses++;
        result.billing_status = 'estimated';
        result.estimated_cost_usd = estimateObservedCostV3(spec.model, result.usage, spec.fallbackEstimate, serviceTier);
        result.missing_cost = true;
      } else {
        this.missingCostSuccesses = 0;
        result.billing_status = 'confirmed';
        result.estimated_cost_usd = null;
        result.missing_cost = false;
      }

      if (technicalError) {
        const error = new OpenRouterError(`${technicalError}; technical/transport error`, {
          code: finishCode(technicalError),
          billingStatus: result.billing_status,
          httpStatus: response.status,
          result,
          latencyMs,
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
    const { response, payload } = await fetchJsonWithTimeout(KEY_USAGE_URL, { key, timeoutMs: Math.min(this.timeoutMs, 20000) });
    if (!response.ok) {
      throw new OpenRouterError(safeMessage(payload?.error?.message ?? `key usage HTTP ${response.status}`, key), {
        code: `http_${response.status}`,
        httpStatus: response.status,
        billingStatus: 'not_billed',
      });
    }
    const data = payload?.data ?? {};
    const output = {};
    for (const field of ['usage', 'usage_daily', 'usage_weekly', 'usage_monthly', 'limit', 'limit_remaining']) {
      if (typeof data[field] === 'number' && Number.isFinite(data[field])) output[field] = data[field];
    }
    return output;
  }
}

export { OpenRouterError, REQUEST_SEED, serializedRequestBytes };
