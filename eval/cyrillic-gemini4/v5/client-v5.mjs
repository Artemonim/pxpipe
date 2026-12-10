/**
 * @fileoverview OpenRouter and Direct Google transports for Gemini 4 v5 research.
 * Model text is parsed only by `parseModelJson`. HTTP envelopes use `JSON.parse`.
 * Live calls read research keys from the repo-root `.env` and do not log them.
 * OpenRouter dispatches share one promise queue because `OpenRouterClientV3` calls global fetch.
 * Pacing state is module-level and assumes one live process. A second process does not share it.
 * Retry backoff and pacing sleep do not hold the OpenRouter fetch lane or the pace lock.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { Buffer } from 'node:buffer';
import { randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { buildCompletionBodyV3, imagePartV3, OpenRouterClientV3, OpenRouterError } from '../v3/openrouter-v3.mjs';
import {
  DEFAULT_MAX_TOKENS,
  DEFAULT_SERVICE_TIER,
  estimateDirectCostUsd,
} from './budget-v5.mjs';
import {
  buildSyntheticAuditRecord,
  extractErrorDiagnostics,
  MAX_ERROR_DIAGNOSTIC_CHARS,
  redactSecrets,
} from './diagnostics.mjs';
import { parseModelJson } from './json-parse.mjs';

const CLIENT_DIR = dirname(fileURLToPath(import.meta.url));

/** Repo-root research env. Relative to this file: `eval/cyrillic-gemini4/v5`. */
const DEFAULT_ENV_PATH = resolve(CLIENT_DIR, '..', '..', '..', '.env');

/** Shared ceiling for one OpenRouter or Direct attempt, in milliseconds. */
const RESEARCH_TIMEOUT_MS = 180_000;

/** Default gap between dispatch starts in this process. `V5_PACING_MIN_INTERVAL_MS` overrides it. */
const DEFAULT_PACING_MIN_INTERVAL_MS = 8_000;

/** Default rolling prompt-token budget per 60 seconds. `V5_PACING_TPM_LIMIT` overrides it. */
const DEFAULT_PACING_TPM_LIMIT = 120_000;

/** Window for the rolling prompt-token sum. */
const PACING_TOKEN_WINDOW_MS = 60_000;

/** Longest TPM wait. A larger computed wait is cut, and the attempt still starts. */
const PACING_TPM_WAIT_CAP_MS = 120_000;

/** Prompt-token estimate is character length divided by this factor. */
export const PACING_CHARS_PER_TOKEN = 3.3;

/** Extra attempts after the first when the status is HTTP 429. Four attempts in total. */
const RATE_LIMIT_RETRY_CAP = 3;

/** Extra attempts after the first when the status is any other HTTP 5xx. */
const SERVER_RETRY_CAP = 2;

/** Backoff before the first, second, and later HTTP 429 retries. Later retries keep the last slot. */
const RATE_LIMIT_BACKOFF_MS = Object.freeze([45_000, 90_000, 180_000]);

/** Flat pause before each HTTP 5xx retry. */
const SERVER_BACKOFF_MS = 30_000;

/** Inclusive upper bound added to an HTTP 429 backoff. */
const PACING_JITTER_MAX_MS = 10_000;

/** Statuses that stop the batch and are never retried. */
const FATAL_HTTP_STATUSES = new Set([400, 401, 402, 403]);

const CHAT_COMPLETIONS_PATH = '/api/v1/chat/completions';
const GOOGLE_GENERATE_URL = 'https://generativelanguage.googleapis.com/v1beta/models/';
const IMAGE_MIME_TYPES = new Set(['image/png', 'image/webp', 'image/jpeg']);
const VIDEO_MIME_TYPE = 'video/mp4';
const PDF_MIME_TYPE = 'application/pdf';
const FLEX_PROVIDER = 'google-ai-studio/flex';
const STUDIO_PROVIDER = 'google-ai-studio';
const OPEN_ROUTER_LANE = Symbol('openrouter-fetch-lane');
const PROVIDER_FAILURE_FINISH = new Set(['length', 'max_tokens', 'content_filter']);

/**
 * OpenRouterClientV3 calls global fetch, so overlapping dispatches queue here.
 * The stored promise is the tail of that queue, not a lock flag.
 * @type {Promise<void>}
 */
let openRouterLane = Promise.resolve();
const openRouterLaneStore = new AsyncLocalStorage();

/**
 * One process owns these clocks. Concurrent reservations in that process take this lock.
 * The lock covers the delay calculation and the start stamp. The pacing sleep happens outside it.
 * @type {Promise<void>}
 */
let paceLock = Promise.resolve();

/** Epoch milliseconds of the last paced dispatch start. Zero means this process has not started one. */
let lastDispatchStartMs = 0;

/** Next id for an in-flight prompt-token reservation. */
let promptReservationSeq = 0;

/**
 * In-flight estimates and completed prompt-token samples, newest at the end.
 * A start stamp inserts the estimate. A returned attempt replaces it with reported `prompt_tokens`.
 * A thrown attempt removes that id. Samples older than 60 seconds are dropped.
 * @type {{ id: number, at: number, tokens: number }[]}
 */
let promptReservations = [];

/**
 * OpenRouter model ids used by the v5 waves.
 * @type {{ hydrogen: 'google/gemini-4-hydrogen', neon: 'google/gemini-4-neon' }}
 */
export const MODELS = Object.freeze({
  hydrogen: 'google/gemini-4-hydrogen',
  neon: 'google/gemini-4-neon',
});

/**
 * @typedef {object} ResearchEnv
 * @property {string} OPENROUTER_KEY Research OpenRouter key, or `''` when the file omits it.
 * @property {string} GEMINI_API_KEY Direct Google key, or `''` when the file omits it.
 */

/**
 * @typedef {object} NormalizedUsage
 * @property {number|null} prompt_tokens
 * @property {number|null} completion_tokens OpenRouter bills reasoning inside this counter. Direct Google reports candidates only.
 * @property {number|null} reasoning_tokens Subset of OpenRouter completion, or Direct `thoughtsTokenCount`.
 * @property {number|null} cached_tokens
 * @property {number|null} cache_write_tokens OpenRouter prompt detail. Direct leaves this `null`.
 * @property {number|null} image_tokens
 * @property {number|null} video_tokens
 * @property {number|null} text_tokens
 * @property {number|null} document_tokens Google `DOCUMENT` modality. Null when the response omits it.
 */

/**
 * @typedef {object} NormalizedDispatch
 * @property {'openrouter'|'direct-google'} route
 * @property {string} model
 * @property {string|null} service_tier
 * @property {string|null} effort
 * @property {boolean} ok
 * @property {string|null} [outcome_code] OpenRouter failure category, including a truncated response.
 * @property {string|null} [assistant_json] Sanitized native assistant envelope for a requested tool turn.
 * @property {boolean} [assistant_replayable] True only when sanitization preserved the successful native envelope.
 * @property {number|null} http_status
 * @property {number|null} api_ms Duration of the final attempt only.
 * @property {number} queue_wait_ms Pacing sleep, pace-lock wait, OpenRouter lane wait, and retry backoff. Attempt durations are excluded.
 * @property {number} attempts Attempts used, including the final one.
 * @property {(number|null)[]} retry_history HTTP statuses of attempts that were followed by a retry.
 * @property {number} attempts_spend_usd Sum of per-attempt `observed_usd`, or `estimated_usd` when observed is null, for attempts that reported usage or a cost.
 * @property {number} attempts_count_billed Attempts included in `attempts_spend_usd`.
 * @property {string} content
 * @property {import('./json-parse.mjs').ModelJsonResult} parsed
 * @property {NormalizedUsage} usage
 * @property {number|null} observed_usd
 * @property {number|null} estimated_usd
 * @property {import('./diagnostics.mjs').SyntheticAuditRecord} audit
 * @property {import('./diagnostics.mjs').ErrorDiagnostics|null} diagnostics
 * @property {string|null} error_message
 * @property {string|null} raw_provider_error
 * @property {unknown} prompt_block_reason
 * @property {boolean} should_stop_batch
 * @property {string|null} [thinking_level] Present on Direct calls.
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
 * @returns {number|null}
 */
function finiteCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * @param {string|null} text
 * @returns {string|null}
 */
function clipDiagnostic(text) {
  if (text == null) return null;
  return text.length > MAX_ERROR_DIAGNOSTIC_CHARS ? text.slice(0, MAX_ERROR_DIAGNOSTIC_CHARS) : text;
}

/**
 * @param {unknown} error
 * @param {string[]} extraSecrets
 * @returns {string|null}
 */
function publicErrorText(error, extraSecrets) {
  if (error == null) return null;
  const message = error instanceof Error ? error.message : String(error);
  return clipDiagnostic(redactSecrets(message, extraSecrets));
}

/**
 * @returns {NormalizedUsage}
 */
function emptyUsage() {
  return {
    prompt_tokens: null,
    completion_tokens: null,
    reasoning_tokens: null,
    cached_tokens: null,
    cache_write_tokens: null,
    image_tokens: null,
    video_tokens: null,
    text_tokens: null,
    document_tokens: null,
  };
}

/**
 * Sums one modality from an OpenRouter detail object or a Google `promptTokensDetails` array.
 * A missing modality is `null`. An explicit zero stays zero.
 * @param {unknown} details
 * @param {'IMAGE'|'VIDEO'|'TEXT'|'DOCUMENT'} modality
 * @returns {number|null}
 */
function tokensByModality(details, modality) {
  if (Array.isArray(details)) {
    let sum = 0;
    let seen = false;
    for (const item of details) {
      if (String(item?.modality ?? '').toUpperCase() !== modality) continue;
      const count = finiteCount(item?.tokenCount ?? item?.token_count);
      if (count == null) return null;
      sum += count;
      seen = true;
    }
    return seen ? sum : null;
  }
  if (!plainObject(details)) return null;
  const key = `${modality.toLowerCase()}_tokens`;
  if (!Object.hasOwn(/** @type {Record<string, unknown>} */ (details), key)) return null;
  return finiteCount(/** @type {Record<string, unknown>} */ (details)[key]);
}

/**
 * @param {unknown} usage
 * @returns {unknown}
 */
function promptDetails(usage) {
  if (!plainObject(usage)) return null;
  const source = /** @type {{ prompt_tokens_details?: unknown, input_tokens_details?: unknown }} */ (usage);
  const details = source.prompt_tokens_details ?? source.input_tokens_details ?? null;
  return details ?? null;
}

/**
 * @param {unknown} primary
 * @param {unknown} payloadUsage
 * @returns {NormalizedUsage}
 */
function usageFromOpenRouter(primary, payloadUsage) {
  const details = promptDetails(payloadUsage);
  const completionDetails = plainObject(payloadUsage)
    ? /** @type {{ completion_tokens_details?: { reasoning_tokens?: unknown }, output_tokens_details?: { reasoning_tokens?: unknown } }} */ (payloadUsage)
    : null;
  const payload = plainObject(payloadUsage) ? /** @type {Record<string, unknown>} */ (payloadUsage) : {};
  const normalized = plainObject(primary) ? /** @type {Record<string, unknown>} */ (primary) : {};
  const detailRecord = plainObject(details) && !Array.isArray(details)
    ? /** @type {Record<string, unknown>} */ (details)
    : {};
  return {
    prompt_tokens: finiteCount(normalized.prompt_tokens) ?? finiteCount(payload.prompt_tokens ?? payload.input_tokens),
    completion_tokens: finiteCount(normalized.completion_tokens) ?? finiteCount(payload.completion_tokens ?? payload.output_tokens),
    reasoning_tokens: finiteCount(normalized.reasoning_tokens)
      ?? finiteCount(completionDetails?.completion_tokens_details?.reasoning_tokens)
      ?? finiteCount(completionDetails?.output_tokens_details?.reasoning_tokens)
      ?? finiteCount(payload.reasoning_tokens),
    cached_tokens: finiteCount(normalized.cached_tokens)
      ?? finiteCount(detailRecord.cached_tokens)
      ?? finiteCount(payload.cached_tokens),
    cache_write_tokens: finiteCount(normalized.cache_write_tokens)
      ?? finiteCount(detailRecord.cache_write_tokens)
      ?? finiteCount(payload.cache_write_tokens),
    image_tokens: tokensByModality(details, 'IMAGE'),
    video_tokens: tokensByModality(details, 'VIDEO'),
    text_tokens: tokensByModality(details, 'TEXT'),
    document_tokens: tokensByModality(details, 'DOCUMENT'),
  };
}

/**
 * @param {unknown} metadata
 * @returns {NormalizedUsage}
 */
function usageFromGoogle(metadata) {
  if (!plainObject(metadata)) return emptyUsage();
  const source = /** @type {{ promptTokenCount?: unknown, candidatesTokenCount?: unknown, thoughtsTokenCount?: unknown, cachedContentTokenCount?: unknown, promptTokensDetails?: unknown }} */ (metadata);
  return {
    prompt_tokens: finiteCount(source.promptTokenCount),
    completion_tokens: finiteCount(source.candidatesTokenCount),
    reasoning_tokens: finiteCount(source.thoughtsTokenCount),
    cached_tokens: finiteCount(source.cachedContentTokenCount),
    cache_write_tokens: null,
    image_tokens: tokensByModality(source.promptTokensDetails, 'IMAGE'),
    video_tokens: tokensByModality(source.promptTokensDetails, 'VIDEO'),
    text_tokens: tokensByModality(source.promptTokensDetails, 'TEXT'),
    // * A missing DOCUMENT entry stays null. A reported zero stays zero.
    document_tokens: tokensByModality(source.promptTokensDetails, 'DOCUMENT'),
  };
}

/** Returns modality and token counters from a single wire receipt, including retry responses. */
export function receiptUsage(route, payload) {
  return route === 'direct-google' ? usageFromGoogle(payload?.usageMetadata) : usageFromOpenRouter(null, payload?.usage);
}

/**
 * @param {string} value
 * @returns {string}
 */
function envValue(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value : '';
}

/**
 * Reads `OPENROUTER_KEY` and `GEMINI_API_KEY` from the repo-root `.env`.
 * The returned object omits `OPENROUTER_TOOLS_API_KEY`, so `OpenRouterClientV3`
 * resolves the research alias instead of a tools or production key.
 * Values are never logged. A missing file yields empty strings.
 * A relative `envPath` is resolved from the process working directory.
 * @param {string} [envPath]
 * @returns {ResearchEnv}
 */
export function loadResearchEnv(envPath = DEFAULT_ENV_PATH) {
  if (typeof envPath !== 'string' || envPath.length === 0) {
    throw new TypeError('envPath must be a non-empty string');
  }
  let text;
  try {
    text = readFileSync(envPath, 'utf8');
  } catch (error) {
    if (plainObject(error) && /** @type {{ code?: unknown }} */ (error).code === 'ENOENT') {
      return { OPENROUTER_KEY: '', GEMINI_API_KEY: '' };
    }
    throw new Error('research .env could not be read');
  }
  let parsed;
  try {
    parsed = parseEnv(text.replace(/^\uFEFF/u, ''));
  } catch {
    throw new Error('research .env could not be parsed');
  }
  return {
    OPENROUTER_KEY: envValue(parsed.OPENROUTER_KEY),
    GEMINI_API_KEY: envValue(parsed.GEMINI_API_KEY),
  };
}

/**
 * @param {ResearchEnv} researchEnv
 * @param {string} [apiKey]
 * @returns {string[]}
 */
function extraSecrets(researchEnv, apiKey) {
  return [researchEnv.OPENROUTER_KEY, researchEnv.GEMINI_API_KEY, apiKey]
    .filter((secret) => typeof secret === 'string' && secret.length >= 6);
}

/**
 * Strict OpenRouter `json_schema` response format.
 * @param {string} name
 * @param {object} schema
 * @returns {{ type: 'json_schema', json_schema: { name: string, strict: true, schema: object } }}
 */
export function buildJsonSchemaResponseFormat(name, schema) {
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new TypeError('json_schema name must be a non-empty string');
  }
  if (!plainObject(schema)) throw new TypeError('json_schema schema must be an object');
  return {
    type: 'json_schema',
    json_schema: {
      name,
      strict: true,
      schema,
    },
  };
}

/**
 * @param {unknown} buffer
 * @param {string} label
 * @returns {Buffer}
 */
function asBuffer(buffer, label) {
  if (Buffer.isBuffer(buffer)) return buffer;
  if (buffer instanceof Uint8Array) return Buffer.from(buffer);
  throw new TypeError(`${label} expects a Buffer or Uint8Array`);
}

/**
 * @param {Buffer|Uint8Array} buffer
 * @param {string} mimeType
 * @param {string|null|undefined} mediaResolutionLevel
 * @returns {{ inlineData: { mimeType: string, data: string }, mediaResolution?: { level: string } }}
 */
function inlineMediaPart(buffer, mimeType, mediaResolutionLevel) {
  const bytes = asBuffer(buffer, 'media');
  if (bytes.length === 0) throw new TypeError('media bytes are empty');
  if (typeof mimeType !== 'string' || mimeType.length === 0) {
    throw new TypeError('mimeType must be a non-empty string');
  }
  /** @type {{ inlineData: { mimeType: string, data: string }, mediaResolution?: { level: string } }} */
  const part = { inlineData: { mimeType, data: bytes.toString('base64') } };
  if (mediaResolutionLevel != null) {
    if (typeof mediaResolutionLevel !== 'string' || mediaResolutionLevel.length === 0) {
      throw new TypeError('mediaResolutionLevel must be a non-empty string');
    }
    part.mediaResolution = { level: mediaResolutionLevel };
  }
  return part;
}

/**
 * Builds a Google `inlineData` image part. `mediaResolutionLevel` is stored as given.
 * @param {Buffer|Uint8Array} buffer
 * @param {string} mimeType `image/png`, `image/webp`, or `image/jpeg`.
 * @param {string} [mediaResolutionLevel] Google `mediaResolution.level`, for example `MEDIA_RESOLUTION_MEDIUM`.
 * @returns {{ inlineData: { mimeType: string, data: string }, mediaResolution?: { level: string } }}
 */
export function googleImagePart(buffer, mimeType, mediaResolutionLevel) {
  if (!IMAGE_MIME_TYPES.has(mimeType)) {
    throw new TypeError('googleImagePart mimeType must be image/png, image/webp, or image/jpeg');
  }
  return inlineMediaPart(buffer, mimeType, mediaResolutionLevel);
}

/**
 * Builds a silent-MP4 Google part. The MIME type is `video/mp4`.
 * @param {Buffer|Uint8Array} buffer
 * @returns {{ inlineData: { mimeType: 'video/mp4', data: string } }}
 */
export function googleVideoPart(buffer) {
  return inlineMediaPart(buffer, VIDEO_MIME_TYPE, null);
}

/**
 * Builds a Google `inlineData` PDF part. There is no OpenRouter file parser on this path.
 * `mediaResolutionLevel` is stored as given, for example `MEDIA_RESOLUTION_MEDIUM`.
 * @param {Buffer|Uint8Array} buffer PDF bytes beginning with `%PDF-`.
 * @param {string|null} [mediaResolutionLevel]
 * @returns {{ inlineData: { mimeType: 'application/pdf', data: string }, mediaResolution?: { level: string } }}
 */
export function googlePdfPart(buffer, mediaResolutionLevel = null) {
  const bytes = asBuffer(buffer, 'pdf');
  if (bytes.length < 5 || bytes.subarray(0, 5).toString('ascii') !== '%PDF-') {
    throw new TypeError('googlePdfPart expects PDF bytes');
  }
  return inlineMediaPart(bytes, PDF_MIME_TYPE, mediaResolutionLevel);
}

/**
 * OpenRouter image part. `detail` is passed through to `imagePartV3`.
 * @param {Buffer|Uint8Array|{ bytes?: Uint8Array, png?: Uint8Array, mime?: string }} image
 * @param {{ detail?: string|null, mediaResolution?: string|null }} [options]
 * @returns {ReturnType<typeof imagePartV3>}
 */
export function openRouterImagePart(image, options = {}) {
  const detail = options.detail === undefined ? null : options.detail;
  const mediaResolution = options.mediaResolution === undefined ? null : options.mediaResolution;
  return imagePartV3(image, { detail, mediaResolution });
}

/**
 * Prices one OpenRouter call from the v5 rate cards.
 * Flex uses `GEMINI4_FLEX_RATES_PER_M`. `default` and the v3 name `standard` use `GEMINI4_DEFAULT_RATES_PER_M`.
 * `completion_tokens` already includes reasoning, so reasoning is not added again.
 * `cache_write_tokens` is not part of this formula.
 * A null `cached_tokens` is billed as zero cached tokens, which uses the higher input rate.
 * @param {{ model: string, serviceTier: string, usage: { prompt_tokens: number, completion_tokens: number, cached_tokens?: number|null } }} quote
 * @returns {number}
 */
export function estimateOpenRouterCostUsd(quote) {
  if (!plainObject(quote)) throw new TypeError('estimateOpenRouterCostUsd expects an object');
  const source = /** @type {{ model?: unknown, serviceTier?: unknown, usage?: { prompt_tokens?: unknown, completion_tokens?: unknown, cached_tokens?: unknown } }} */ (quote);
  const tier = source.serviceTier === 'flex'
    ? 'flex'
    : source.serviceTier === 'default' || source.serviceTier === 'standard'
      ? 'default'
      : null;
  if (tier == null) throw new Error(`Unknown tier: ${String(source.serviceTier)}`);
  if (!plainObject(source.usage)) throw new TypeError('usage must be an object');
  const usage = /** @type {{ prompt_tokens?: unknown, completion_tokens?: unknown, cached_tokens?: unknown }} */ (source.usage);
  return estimateDirectCostUsd({
    model: /** @type {string} */ (source.model),
    tier,
    promptTokens: /** @type {number} */ (usage.prompt_tokens),
    cachedTokens: usage.cached_tokens == null ? 0 : /** @type {number} */ (usage.cached_tokens),
    outputTokens: /** @type {number} */ (usage.completion_tokens),
  });
}

/**
 * @param {unknown} serviceTier
 * @returns {'flex'|'default'}
 */
function researchTier(serviceTier) {
  if (serviceTier === 'flex') return 'flex';
  if (serviceTier === 'default' || serviceTier === 'standard') return 'default';
  throw new TypeError('serviceTier must be flex or default');
}

/**
 * v3 merges `extraBody` with `Object.assign`, which replaces `provider`.
 * Flex therefore sends `google-ai-studio/flex` plus `service_tier: flex`.
 * The default arm sends `google-ai-studio` and leaves `service_tier` unset, matching v3's standard card.
 * v3 names that card `standard`, so `complete` receives `standard` while the journal label stays `default`.
 * @param {'flex'|'default'} tier
 * @returns {{ provider: { only: string[], allow_fallbacks: false } }}
 */
function routeExtraBody(tier) {
  if (tier === 'flex') {
    return { provider: { only: [FLEX_PROVIDER], allow_fallbacks: false } };
  }
  return { provider: { only: [STUDIO_PROVIDER], allow_fallbacks: false } };
}

/**
 * @param {object} body
 * @param {'flex'|'default'} tier
 * @returns {void}
 */
function assertPinnedRoute(body, tier) {
  const only = /** @type {{ provider?: { only?: unknown }, service_tier?: unknown }} */ (body).provider?.only;
  const pinned = Array.isArray(only) && only.length === 1 ? only[0] : null;
  if (tier === 'flex') {
    if (pinned !== FLEX_PROVIDER || body.service_tier !== 'flex') {
      throw new Error('flex route is not pinned to google-ai-studio/flex');
    }
    return;
  }
  // * v3 omits service_tier unless the caller asked for flex. A default wire body must do the same.
  if (pinned !== STUDIO_PROVIDER || Object.hasOwn(body, 'service_tier')) {
    throw new Error('default route must pin google-ai-studio and omit service_tier');
  }
}

/**
 * @param {unknown} url
 * @returns {string}
 */
function requestHref(url) {
  if (typeof url === 'string') return url;
  if (url instanceof URL) return url.href;
  if (plainObject(url) && typeof /** @type {{ url?: unknown }} */ (url).url === 'string') {
    return /** @type {{ url: string }} */ (url).url;
  }
  return '';
}

/**
 * Parses a provider HTTP envelope. This is not model-content parsing.
 * @param {string} text
 * @returns {{ payload: object|null, invalidJson: boolean }}
 */
function parseEnvelope(text) {
  if (text.length === 0) return { payload: null, invalidJson: false };
  try {
    const payload = JSON.parse(text);
    return { payload: plainObject(payload) ? payload : null, invalidJson: false };
  } catch {
    return { payload: null, invalidJson: true };
  }
}

/**
 * @param {unknown} response
 * @param {string} text
 * @returns {{ status: number|null, headers: unknown, payload: object|null, invalidJson: boolean }}
 */
function envelopeSnapshot(response, text) {
  const status = plainObject(response) ? /** @type {{ status?: unknown }} */ (response).status : null;
  const parsed = parseEnvelope(text);
  return {
    status: Number.isInteger(status) ? /** @type {number} */ (status) : null,
    headers: plainObject(response) ? /** @type {{ headers?: unknown }} */ (response).headers ?? null : null,
    payload: parsed.payload,
    invalidJson: parsed.invalidJson,
  };
}

/**
 * @param {unknown} response
 * @param {string} text
 * @returns {Response}
 */
function rebuildResponse(response, text) {
  const status = plainObject(response) && Number.isInteger(/** @type {{ status?: unknown }} */ (response).status)
    ? /** @type {{ status: number }} */ (response).status
    : 200;
  const headers = plainObject(response) ? /** @type {{ headers?: HeadersInit }} */ (response).headers : undefined;
  const statusText = plainObject(response) && typeof /** @type {{ statusText?: unknown }} */ (response).statusText === 'string'
    ? /** @type {{ statusText: string }} */ (response).statusText
    : '';
  try {
    return new Response(text, { status, statusText, headers });
  } catch {
    return new Response(text, { status });
  }
}

/**
 * @param {unknown} url
 * @param {unknown} response
 * @param {{ last: { status: number|null, headers: unknown, payload: object|null, invalidJson: boolean }|null }} capture
 * @returns {Promise<unknown>}
 */
async function captureChatCompletion(url, response, capture) {
  if (!requestHref(url).includes(CHAT_COMPLETIONS_PATH)) return response;
  if (typeof /** @type {{ clone?: unknown }} */ (response)?.clone === 'function') {
    try {
      const text = await /** @type {{ clone: () => { text: () => Promise<string> } }} */ (response).clone().text();
      capture.last = envelopeSnapshot(response, text);
      return response;
    } catch {
      // * A failed clone leaves the original body for OpenRouterClientV3.
    }
  }
  if (typeof /** @type {{ text?: unknown }} */ (response)?.text !== 'function') return response;
  const text = await /** @type {{ text: () => Promise<string> }} */ (response).text();
  capture.last = envelopeSnapshot(response, text);
  return rebuildResponse(response, text);
}

/**
 * Installs one fetch wrapper and restores the previous global fetch when the attempt ends.
 * Callers enter through `enqueueOpenRouterDispatch`, so two attempts do not install two wrappers at once.
 * A nested attempt saves this wrapper and restores it in its own finally block.
 * @param {typeof fetch|undefined} fetchImpl
 * @param {{ last: { status: number|null, headers: unknown, payload: object|null, invalidJson: boolean }|null }} capture
 * @param {() => Promise<void>} fn
 * @returns {Promise<void>}
 */
async function withRecordedFetch(fetchImpl, capture, fn) {
  const base = fetchImpl ?? globalThis.fetch;
  if (typeof base !== 'function') throw new TypeError('fetchImpl must be a function');
  const wrapped = async (url, init) => captureChatCompletion(url, await base(url, init), capture);
  const previous = globalThis.fetch;
  globalThis.fetch = /** @type {typeof fetch} */ (wrapped);
  try {
    await fn();
  } finally {
    // ! Restore even when the client throws, including a nested attempt's own wrapper.
    globalThis.fetch = previous;
  }
}

/**
 * Serializes OpenRouter attempts that swap `globalThis.fetch`.
 * The queue is a promise chain. A call that is already inside the active lane runs immediately,
 * so an outer await of a nested dispatch cannot deadlock on this chain.
 * The wait for the previous turn is stamped on a plain-object result as `lane_wait_ms`.
 * Pacing sleep and retry backoff stay outside this function.
 * @template T
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
function enqueueOpenRouterDispatch(task) {
  if (openRouterLaneStore.getStore() === OPEN_ROUTER_LANE) {
    return Promise.resolve().then(task).then((value) => stampLaneWait(value, 0));
  }
  const previous = openRouterLane;
  const waitedAt = performance.now();
  const turn = Promise.resolve(previous).then(() => undefined, () => undefined).then(() => {
    const laneWaitMs = Math.max(0, Math.round(performance.now() - waitedAt));
    return openRouterLaneStore.run(OPEN_ROUTER_LANE, () => Promise.resolve().then(task).then((value) => (
      stampLaneWait(value, laneWaitMs)
    )));
  });
  // * A rejected turn still resolves the tail, so the next caller is not stuck behind it.
  openRouterLane = turn.then(() => undefined, () => undefined);
  return turn;
}

/**
 * @param {T} value
 * @param {number} laneWaitMs
 * @returns {T}
 * @template T
 */
function stampLaneWait(value, laneWaitMs) {
  if (plainObject(value)) {
    /** @type {Record<string, unknown>} */ (value).lane_wait_ms = laneWaitMs;
  }
  return value;
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isPreflightError(error) {
  if (!(error instanceof OpenRouterError)) return true;
  if (error.result != null) return false;
  if (Number.isInteger(error.httpStatus)) return false;
  if (error.code === 'timeout' || error.code === 'network_error') return false;
  return true;
}

/**
 * Accepts only an HTTP 2xx completion that `OpenRouterClientV3.complete` returned.
 * Truncation, an empty body, content-filter, and every thrown provider result stay retryable.
 * @param {number|null} httpStatus
 * @param {OpenRouterError|null} error
 * @param {object|null} result
 * @param {string} content
 * @returns {boolean}
 */
function openRouterOk(httpStatus, error, result, content) {
  if (!Number.isInteger(httpStatus) || httpStatus < 200 || httpStatus >= 300) return false;
  if (error != null) return false;
  const finish = typeof result?.finish_reason === 'string' ? result.finish_reason : '';
  if (PROVIDER_FAILURE_FINISH.has(finish)) return false;
  return content.length > 0;
}

/**
 * @param {string} finish
 * @param {string} content
 * @returns {string|null}
 */
function openRouterOutcomeText(finish, content) {
  if (finish === 'length' || finish === 'max_tokens') return `truncated completion finish_reason=${finish}`;
  if (finish === 'content_filter') return 'content_filter';
  if (content.length === 0) return 'empty completion content';
  return null;
}

/**
 * Flex prices apply only after OpenRouter accepts a flex call.
 * Every other estimate uses the Standard card so a rejected or unlabeled route cannot undercut the valve.
 * @param {'flex'|'default'} requested
 * @param {boolean} ok
 * @returns {'flex'|'default'}
 */
function priceTier(requested, ok) {
  return requested === 'flex' && ok ? 'flex' : 'default';
}

/**
 * @param {string} model
 * @param {'flex'|'default'} tier
 * @param {NormalizedUsage} usage
 * @returns {number|null}
 */
function maybeEstimateOpenRouter(model, tier, usage) {
  if (usage.prompt_tokens == null || usage.completion_tokens == null) return null;
  try {
    return estimateOpenRouterCostUsd({
      model,
      serviceTier: tier,
      usage: {
        prompt_tokens: usage.prompt_tokens,
        completion_tokens: usage.completion_tokens,
        cached_tokens: usage.cached_tokens ?? 0,
      },
    });
  } catch {
    return null;
  }
}

/**
 * @param {number|null} started
 * @param {unknown} latency
 * @returns {number|null}
 */
function elapsedMs(started, latency) {
  const candidate = finiteCount(latency);
  if (candidate != null) return Math.round(candidate);
  if (started == null) return null;
  return Math.round(performance.now() - started);
}

/**
 * Runs `task` after the previous holder releases. The returned `lockWaitMs` is the wait to acquire the lock.
 * @template T
 * @param {() => T|Promise<T>} task
 * @returns {Promise<{ value: T, lockWaitMs: number }>}
 */
function withPaceLock(task) {
  const previous = paceLock;
  /** @type {() => void} */
  let release = () => {};
  paceLock = new Promise((resolve) => {
    release = resolve;
  });
  const waitedAt = performance.now();
  return previous.then(() => undefined, () => undefined).then(() => {
    const lockWaitMs = Math.max(0, performance.now() - waitedAt);
    return Promise.resolve().then(task).then((value) => ({ value, lockWaitMs }));
  }).finally(() => {
    release();
  });
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleepMs(ms) {
  const delay = Math.max(0, Math.round(ms));
  if (delay === 0) return Promise.resolve();
  // * Live pacing and backoff use the real timer. Tests disable the wait or set maxRetries to 0.
  return new Promise((resolve) => {
    setTimeout(resolve, delay);
  });
}

/**
 * @param {string} name
 * @param {number} fallback
 * @returns {number}
 */
function readPacingEnvNumber(name, fallback) {
  const raw = process.env[name];
  if (raw == null || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative finite number`);
  }
  return value;
}

/**
 * @returns {{ minIntervalMs: number, tpmLimit: number }}
 */
function pacingEnv() {
  return {
    minIntervalMs: readPacingEnvNumber('V5_PACING_MIN_INTERVAL_MS', DEFAULT_PACING_MIN_INTERVAL_MS),
    tpmLimit: readPacingEnvNumber('V5_PACING_TPM_LIMIT', DEFAULT_PACING_TPM_LIMIT),
  };
}

/**
 * @param {unknown} value
 * @returns {{ enabled: boolean, maxRetries: number|null }}
 */
function pacingControl(value) {
  if (value == null) return { enabled: true, maxRetries: null };
  if (!plainObject(value)) throw new TypeError('pacing must be an object');
  const source = /** @type {{ enabled?: unknown, maxRetries?: unknown }} */ (value);
  if (source.enabled != null && typeof source.enabled !== 'boolean') {
    throw new TypeError('pacing.enabled must be a boolean');
  }
  if (source.maxRetries != null && (!Number.isSafeInteger(source.maxRetries) || source.maxRetries < 0)) {
    throw new TypeError('pacing.maxRetries must be a non-negative safe integer');
  }
  return {
    enabled: source.enabled !== false,
    maxRetries: source.maxRetries == null ? null : /** @type {number} */ (source.maxRetries),
  };
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function requiredPromptChars(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TypeError('promptCharsEstimate must be a non-negative finite number');
  }
  return value;
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function jsonCharLength(value) {
  const encoded = JSON.stringify(value);
  return typeof encoded === 'string' ? encoded.length : 0;
}

/**
 * @param {Record<string, unknown>} source
 * @returns {number}
 */
function openRouterPromptChars(source) {
  if (Object.hasOwn(source, 'promptCharsEstimate')) return requiredPromptChars(source.promptCharsEstimate);
  return jsonCharLength(source.messages ?? null);
}

/**
 * @param {Record<string, unknown>} source
 * @returns {number}
 */
function directPromptChars(source) {
  if (Object.hasOwn(source, 'promptCharsEstimate')) return requiredPromptChars(source.promptCharsEstimate);
  let chars = jsonCharLength(source.contents ?? source.parts ?? []);
  if (source.systemInstruction != null) chars += jsonCharLength(source.systemInstruction);
  return chars;
}

/**
 * @param {number} chars
 * @returns {number}
 */
function estimatePromptTokens(chars) {
  if (!Number.isFinite(chars) || chars <= 0) return 0;
  return chars / PACING_CHARS_PER_TOKEN;
}

/**
 * Drops prompt-token samples that have left the rolling minute.
 * @param {number} now
 * @returns {void}
 */
function prunePromptWindow(now) {
  const cutoff = now - PACING_TOKEN_WINDOW_MS;
  if (promptReservations.every((item) => item.at > cutoff)) return;
  promptReservations = promptReservations.filter((item) => item.at > cutoff);
}

/**
 * Waits until the oldest samples have left the minute and the next estimate fits.
 * An estimate larger than the limit still waits for the current window to clear, then starts.
 * Further waiting cannot make that single estimate fit. The wait is capped at 120s.
 * @param {number} now
 * @param {number} nextTokens
 * @param {number} limit
 * @returns {number}
 */
function tokenWindowWaitMs(now, nextTokens, limit) {
  prunePromptWindow(now);
  const ordered = [...promptReservations].sort((left, right) => left.at - right.at);
  let sum = 0;
  for (const item of ordered) sum += item.tokens;
  if (sum + nextTokens <= limit) return 0;
  let wait = 0;
  for (const item of ordered) {
    if (sum + nextTokens <= limit) break;
    sum -= item.tokens;
    wait = Math.max(wait, item.at + PACING_TOKEN_WINDOW_MS - now);
  }
  if (wait < 0) wait = 0;
  return Math.min(wait, PACING_TPM_WAIT_CAP_MS);
}

/**
 * @param {number} now
 * @param {number} nextTokens
 * @returns {number}
 */
function pacingDelayMs(now, nextTokens) {
  const { minIntervalMs, tpmLimit } = pacingEnv();
  const sinceStart = lastDispatchStartMs === 0
    ? Number.POSITIVE_INFINITY
    : now - lastDispatchStartMs;
  const intervalWait = sinceStart >= minIntervalMs ? 0 : minIntervalMs - sinceStart;
  const tokenWait = tokenWindowWaitMs(now, nextTokens, tpmLimit);
  return Math.max(0, intervalWait, tokenWait);
}

/** Forecasts serial POST starts without reserving capacity. Token counts include media, not base64 bytes. */
export function forecastPacedStarts(requests, now = Date.now(), history = promptReservations, lastStart = lastDispatchStartMs) {
  const { minIntervalMs, tpmLimit } = pacingEnv();
  let available = now;
  let last = lastStart;
  let samples = [...history];
  return requests.map(({ earliest, tokens, duration }) => {
    let start = Math.max(available, earliest, last ? last + minIntervalMs : 0);
    samples = samples.filter((item) => item.at + PACING_TOKEN_WINDOW_MS > start);
    let total = samples.reduce((sum, item) => sum + item.tokens, tokens);
    for (const sample of samples) {
      if (total <= tpmLimit) break;
      start = Math.max(start, sample.at + PACING_TOKEN_WINDOW_MS);
      total -= sample.tokens;
    }
    samples.push({ at: start, tokens });
    last = start;
    available = start + duration;
    return start;
  });
}

/**
 * Computes the gate under the pace lock, sleeps outside it, and checks again before the start stamp.
 * The stamp reserves `nextTokens` until completion replaces them. The returned wait includes lock-wait
 * and pacing sleep. Pacing sleep for one attempt stops at 120 seconds, then the attempt starts.
 * @param {number} nextTokens
 * @returns {Promise<{ waitedMs: number, reservationId: number|null }>}
 */
async function reserveDispatchStart(nextTokens) {
  const cap = PACING_TPM_WAIT_CAP_MS;
  let slept = 0;
  let lockWait = 0;
  /** @type {number|null} */
  let reservationId = null;
  // * Another start can land during the sleep, so the gate is measured again before this start is stamped.
  for (;;) {
    const held = await withPaceLock(() => {
      const now = Date.now();
      const delay = Math.max(0, pacingDelayMs(now, nextTokens));
      const remaining = cap - slept;
      if (delay >= 1 && remaining >= 1) {
        return { kind: 'sleep', ms: Math.min(delay, remaining) };
      }
      lastDispatchStartMs = now;
      /** @type {number|null} */
      let id = null;
      if (nextTokens > 0) {
        promptReservationSeq += 1;
        id = promptReservationSeq;
        promptReservations.push({ id, at: now, tokens: nextTokens });
      }
      return { kind: 'start', id };
    });
    lockWait += held.lockWaitMs;
    if (held.value.kind === 'start') {
      reservationId = held.value.id;
      break;
    }
    const sleepStarted = Date.now();
    await sleepMs(held.value.ms);
    slept += Date.now() - sleepStarted;
  }
  return { waitedMs: Math.round(slept + lockWait), reservationId };
}

/**
 * Replaces a start-stamp estimate with the provider's prompt-token count.
 * A missing count keeps the estimate. A sample already older than the window stays gone.
 * @param {number|null} id
 * @param {number|null} tokens
 * @returns {Promise<void>}
 */
function settlePromptReservation(id, tokens) {
  if (!Number.isSafeInteger(id)) return Promise.resolve();
  return withPaceLock(() => {
    prunePromptWindow(Date.now());
    const entry = promptReservations.find((item) => item.id === id);
    if (!entry || tokens == null) return;
    entry.tokens = tokens;
  }).then(() => undefined);
}

/**
 * Removes one in-flight reservation. The estimate is not left in the window.
 * @param {number|null} id
 * @returns {Promise<void>}
 */
function releasePromptReservation(id) {
  if (!Number.isSafeInteger(id)) return Promise.resolve();
  return withPaceLock(() => {
    promptReservations = promptReservations.filter((item) => item.id !== id);
  }).then(() => undefined);
}

/**
 * Dollars for one attempt that reported usage or a cost. Observed wins over estimated.
 * @param {object} result
 * @returns {number|null}
 */
function attemptChargeUsd(result) {
  const observed = finiteCount(result.observed_usd);
  const estimated = finiteCount(result.estimated_usd);
  const usage = plainObject(result.usage) ? result.usage : null;
  const hasUsage = usage != null && [
    usage.prompt_tokens,
    usage.completion_tokens,
    usage.reasoning_tokens,
    usage.cached_tokens,
    usage.image_tokens,
    usage.video_tokens,
    usage.text_tokens,
  ].some((value) => finiteCount(value) != null);
  if (!hasUsage && observed == null && estimated == null) return null;
  if (observed != null) return observed;
  if (estimated != null) return estimated;
  return 0;
}

/**
 * @param {number} value
 * @returns {number}
 */
function roundUsd(value) {
  const sign = value < 0 ? -1 : 1;
  return (sign * Math.round(Math.abs(value) * 1e9)) / 1e9;
}

/**
 * @param {object} result
 * @returns {number|null}
 */
function httpStatusOf(result) {
  if (Number.isInteger(result.http_status)) return /** @type {number} */ (result.http_status);
  const diagnostics = plainObject(result.diagnostics) ? result.diagnostics : null;
  const diagnosticStatus = diagnostics == null ? null : /** @type {{ http_status?: unknown }} */ (diagnostics).http_status;
  return Number.isInteger(diagnosticStatus) ? /** @type {number} */ (diagnosticStatus) : null;
}

/**
 * @param {object} result
 * @param {number|null} status
 * @returns {boolean}
 */
function isRateLimited(result, status) {
  if (status === 429) return true;
  // * `should_stop_batch` is also set for 400–403. Only a 429 diagnostic counts as this retry class.
  if (result.should_stop_batch !== true || Number.isInteger(result.http_status)) return false;
  const diagnostics = plainObject(result.diagnostics) ? result.diagnostics : null;
  const diagnosticStatus = diagnostics == null ? null : /** @type {{ http_status?: unknown }} */ (diagnostics).http_status;
  return diagnosticStatus === 429;
}

/**
 * @param {object} result
 * @returns {number}
 */
function retryAfterMs(result) {
  const diagnostics = plainObject(result.diagnostics) ? result.diagnostics : null;
  const raw = diagnostics == null ? null : /** @type {{ retry_after?: unknown }} */ (diagnostics).retry_after;
  if (typeof raw !== 'string') return 0;
  const text = raw.trim();
  if (text.length === 0) return 0;
  if (/^\d+(?:\.\d+)?$/u.test(text)) {
    const seconds = Number(text);
    return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : 0;
  }
  const when = Date.parse(text);
  if (!Number.isFinite(when)) return 0;
  return Math.max(0, when - Date.now());
}

/**
 * @param {object} result
 * @param {number} rateRetries
 * @param {number} serverRetries
 * @param {number|null} maxRetries
 * @returns {number|null}
 */
function nextBackoffMs(result, rateRetries, serverRetries, maxRetries) {
  const status = httpStatusOf(result);
  if (status != null && FATAL_HTTP_STATUSES.has(status)) return null;
  if (isRateLimited(result, status)) {
    const cap = maxRetries == null ? RATE_LIMIT_RETRY_CAP : maxRetries;
    if (rateRetries >= cap) return null;
    const scheduled = RATE_LIMIT_BACKOFF_MS[Math.min(rateRetries, RATE_LIMIT_BACKOFF_MS.length - 1)];
    return Math.max(scheduled, retryAfterMs(result)) + randomInt(0, PACING_JITTER_MAX_MS + 1);
  }
  if (status != null && status >= 500 && status <= 599) {
    const cap = maxRetries == null ? SERVER_RETRY_CAP : maxRetries;
    if (serverRetries >= cap) return null;
    return SERVER_BACKOFF_MS;
  }
  return null;
}

/**
 * Runs one attempt function with the shared process pacing gate and bounded retries.
 * Wave-local raw fetches can pass a function that returns `http_status` plus, when present,
 * `should_stop_batch`, `diagnostics.retry_after`, and `usage.prompt_tokens`.
 * `pacing.enabled: false` skips the interval and TPM waits and does not reserve tokens.
 * `pacing.maxRetries` replaces both retry caps. HTTP 400, 401, 402, and 403 never retry.
 * HTTP 429 retries up to three extra times (45s, 90s, 180s, plus 0–10s of jitter, or `retry_after` when larger).
 * Other HTTP 5xx statuses retry up to twice, waiting 30s each time.
 * `queue_wait_ms` includes pacing sleep, pace-lock wait, an attempt's `lane_wait_ms`, and retry backoff.
 * `attempts_spend_usd` sums each billed attempt once. The final `observed_usd` or `estimated_usd` stays the last attempt.
 * @param {() => Promise<object>} fn
 * @param {{ promptCharsEstimate?: number, pacing?: { enabled?: boolean, maxRetries?: number } }} [options]
 * @returns {Promise<object>}
 */
export async function pacedRetry(fn, options = {}) {
  if (typeof fn !== 'function') throw new TypeError('pacedRetry expects a function');
  if (!plainObject(options)) throw new TypeError('pacedRetry options must be an object');
  const pacing = pacingControl(options.pacing);
  const promptChars = options.promptCharsEstimate == null ? 0 : requiredPromptChars(options.promptCharsEstimate);
  const nextTokens = estimatePromptTokens(promptChars);
  let queueWait = 0;
  let attempts = 0;
  let rateRetries = 0;
  let serverRetries = 0;
  let attemptsSpend = 0;
  let attemptsBilled = 0;
  /** @type {(number|null)[]} */
  const retryHistory = [];
  /** @type {object|null} */
  let result = null;
  let finalAttemptMs = 0;

  for (;;) {
    /** @type {number|null} */
    let reservationId = null;
    if (pacing.enabled) {
      const reserved = await reserveDispatchStart(nextTokens);
      queueWait += reserved.waitedMs;
      reservationId = reserved.reservationId;
    }
    const started = performance.now();
    /** @type {object|undefined} */
    let outcome;
    let attemptThrew = true;
    let elapsed = 0;
    try {
      outcome = await fn();
      elapsed = Math.round(performance.now() - started);
      attemptThrew = false;
    } finally {
      if (pacing.enabled) {
        if (attemptThrew || !plainObject(outcome)) {
          // * A thrown attempt must not keep its estimate in the TPM window.
          await releasePromptReservation(reservationId);
        } else {
          const usage = plainObject(outcome) && plainObject(outcome.usage) ? outcome.usage : null;
          const reported = usage == null
            ? null
            : finiteCount(/** @type {{ prompt_tokens?: unknown }} */ (usage).prompt_tokens);
          await settlePromptReservation(reservationId, reported);
        }
      }
    }
    if (!plainObject(outcome)) throw new TypeError('pacedRetry attempt must return an object');
    const laneWait = finiteCount(outcome.lane_wait_ms) ?? 0;
    if (Object.hasOwn(outcome, 'lane_wait_ms')) delete outcome.lane_wait_ms;
    queueWait += laneWait;
    // * Lane wait is queue time. api_ms keeps the attempt body only.
    finalAttemptMs = Math.max(0, elapsed - laneWait);
    result = outcome;
    attempts += 1;
    const charge = attemptChargeUsd(result);
    if (charge != null) {
      attemptsBilled += 1;
      attemptsSpend = roundUsd(attemptsSpend + charge);
    }
    const backoff = nextBackoffMs(result, rateRetries, serverRetries, pacing.maxRetries);
    if (backoff == null) break;
    const status = httpStatusOf(result);
    if (isRateLimited(result, status)) rateRetries += 1;
    else serverRetries += 1;
    retryHistory.push(status);
    const sleptAt = Date.now();
    await sleepMs(backoff);
    queueWait += Date.now() - sleptAt;
  }

  return {
    .../** @type {object} */ (result),
    api_ms: finalAttemptMs,
    queue_wait_ms: queueWait,
    attempts,
    retry_history: retryHistory,
    attempts_spend_usd: attemptsSpend,
    attempts_count_billed: attemptsBilled,
  };
}

/**
 * Sends one OpenRouter chat completion through `OpenRouterClientV3.complete`.
 * Flex routing is `provider.only: ['google-ai-studio/flex']` via shallow `extraBody` replacement,
 * together with `service_tier: 'flex'`. The default arm pins `google-ai-studio` and omits `service_tier`.
 * The journal still records that arm as `service_tier: 'default'`.
 * The fetch lane serializes `globalThis.fetch` swaps. Pacing sleep and retry backoff do not hold that lane.
 * A nested call from inside an active attempt runs immediately and does not wait on that lane.
 * `globalThis.fetch` is restored in `finally` if the client throws.
 * The client still applies its own unbilled-429 retry inside one attempt, so those short sleeps stay in `api_ms`.
 * This function adds the shared pacing gate and the bounded HTTP retry around that attempt.
 * `promptCharsEstimate` defaults to the JSON length of `messages`.
 * `pacing.enabled: false` skips the interval and TPM waits. `pacing.maxRetries` replaces the retry caps.
 * `ok` is true only when `complete` resolves with HTTP 2xx, non-empty content, and no truncation or content filter.
 * Thrown provider results, including truncation, empty output, and content-filter, stay `ok: false` with the audit kept.
 * `effort` `none` throws. `minimal`, `low`, `medium`, `high`, and `xhigh` pass through to v3.
 * `responseFormat` is required unless `ablation` is true.
 * HTTP 400, 401, 402, 403, and a final HTTP 429 set `should_stop_batch` and do not throw.
 * HTTP 429 is retried before that final result. HTTP 400, 401, 402, and 403 are not retried.
 * Validation, a missing research key, the missing-cost breaker, and `syntheticConfirmed !== true` throw before or instead of a journal row.
 * An omitted `seed` keeps the v3 default seed. `reasoning.exclude` is false so the synthetic archive can store the summary.
 * `allowLowImageTokens` defaults to true because v5 measures low-detail and tiny images below the v3 1000-token floor.
 * @param {{ client?: OpenRouterClientV3, model: string, effort?: string, serviceTier?: string, messages: object[], tools?: object[], toolChoice?: 'required'|'none', expectToolCalls?: boolean, responseFormat?: object|null, ablation?: boolean, maxTokens?: number, temperature?: number, seed?: number|null, fetchImpl?: typeof fetch, syntheticConfirmed?: boolean, envPath?: string, allowLowImageTokens?: boolean, allowSafetyRefusal?: boolean, promptCharsEstimate?: number, pacing?: { enabled?: boolean, maxRetries?: number } }} spec
 * @returns {Promise<NormalizedDispatch>}
 */
export async function dispatchOpenRouter(spec) {
  const ready = prepareOpenRouterDispatch(spec);
  // * Each attempt takes the fetch lane only while execute runs. Backoff sleeps outside the lane.
  return pacedRetry(
    () => enqueueOpenRouterDispatch(() => executeOpenRouterDispatch(ready)),
    { promptCharsEstimate: ready.promptChars, pacing: ready.pacing },
  );
}

/**
 * @param {object} spec
 * @returns {{ source: Record<string, unknown>, tier: 'flex'|'default', effort: unknown, completionSpec: Record<string, unknown>, secrets: string[], client: object, fetchImpl: typeof fetch|undefined, promptChars: number, pacing: { enabled: boolean, maxRetries: number|null } }}
 */
function prepareOpenRouterDispatch(spec) {
  if (!plainObject(spec)) throw new TypeError('dispatchOpenRouter expects an object');
  const source = /** @type {Record<string, unknown>} */ (spec);
  const syntheticConfirmed = source.syntheticConfirmed === undefined ? true : source.syntheticConfirmed;
  if (syntheticConfirmed !== true) {
    buildSyntheticAuditRecord({ syntheticConfirmed, rawAnswer: null });
  }
  const tier = researchTier(source.serviceTier === undefined ? DEFAULT_SERVICE_TIER : source.serviceTier);
  const effort = source.effort === undefined ? 'low' : source.effort;
  if (effort === 'none') {
    throw new TypeError('effort none is not used for v5 OpenRouter calls');
  }
  if (source.ablation !== true && !plainObject(source.responseFormat)) {
    throw new TypeError('responseFormat is required unless ablation is true');
  }
  const maxTokens = source.maxTokens === undefined ? DEFAULT_MAX_TOKENS : source.maxTokens;
  const temperature = source.temperature === undefined ? 0 : source.temperature;
  /** @type {Record<string, unknown>} */
  const completionSpec = {
    model: source.model,
    messages: source.messages,
    effort,
    serviceTier: tier === 'default' ? 'standard' : 'flex',
    maxTokens,
    temperature,
    responseFormat: source.responseFormat === undefined ? null : source.responseFormat,
    excludeReasoning: false,
    allowLowImageTokens: source.allowLowImageTokens !== false,
    extraBody: routeExtraBody(tier),
  };
  if (source.tools != null) completionSpec.tools = source.tools;
  if (source.toolChoice != null) completionSpec.toolChoice = source.toolChoice;
  if (Object.hasOwn(source, 'seed')) completionSpec.seed = source.seed;
  if (source.allowSafetyRefusal === true) completionSpec.allowSafetyRefusal = true;
  assertPinnedRoute(buildCompletionBodyV3(/** @type {Parameters<typeof buildCompletionBodyV3>[0]} */ (completionSpec)), tier);

  const envPath = typeof source.envPath === 'string' ? source.envPath : undefined;
  const researchEnv = loadResearchEnv(envPath);
  const secrets = extraSecrets(researchEnv);
  const client = source.client == null
    ? new OpenRouterClientV3({
      env: { OPENROUTER_KEY: researchEnv.OPENROUTER_KEY },
      allowLocalAlias: true,
      timeoutMs: RESEARCH_TIMEOUT_MS,
    })
    : source.client;
  if (!plainObject(client) || typeof /** @type {{ complete?: unknown }} */ (client).complete !== 'function') {
    throw new TypeError('client must provide complete');
  }
  const fetchImpl = source.fetchImpl == null ? undefined : /** @type {typeof fetch} */ (source.fetchImpl);
  if (fetchImpl != null && typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
  return {
    source,
    tier,
    effort,
    completionSpec,
    secrets,
    client,
    fetchImpl,
    promptChars: openRouterPromptChars(source),
    pacing: pacingControl(source.pacing),
  };
}

/**
 * @param {ReturnType<typeof prepareOpenRouterDispatch>} ready
 * @returns {Promise<object>}
 */
async function executeOpenRouterDispatch(ready) {
  const source = ready.source;
  const tier = ready.tier;
  const effort = ready.effort;
  const completionSpec = ready.completionSpec;
  const secrets = ready.secrets;
  const client = ready.client;
  const fetchImpl = ready.fetchImpl;

  /** @type {{ last: { status: number|null, headers: unknown, payload: object|null, invalidJson: boolean }|null }} */
  const capture = { last: null };
  const started = performance.now();
  /** @type {{ result?: object, error?: OpenRouterError }} */
  const outcome = {};
  await withRecordedFetch(fetchImpl, capture, async () => {
    try {
      outcome.result = await /** @type {{ complete: (body: object) => Promise<object> }} */ (client).complete(completionSpec);
    } catch (error) {
      outcome.error = /** @type {OpenRouterError} */ (error);
    }
  });
  if (outcome.error && isPreflightError(outcome.error)) throw outcome.error;

  const error = outcome.error ?? null;
  const result = outcome.result ?? error?.result ?? null;
  const snapshot = capture.last;
  const httpStatus = snapshot?.status
    ?? (Number.isInteger(error?.httpStatus) ? error.httpStatus : null)
    ?? (result ? 200 : null);
  const payload = snapshot?.payload ?? null;
  const observedTier = typeof result?.service_tier === 'string'
    ? result.service_tier
    : typeof /** @type {{ service_tier?: unknown }} */ (payload)?.service_tier === 'string'
      ? /** @type {{ service_tier: string }} */ (payload).service_tier
      : null;
  const content = typeof result?.content === 'string' ? result.content : '';
  const reasoning = typeof result?.reasoning_text === 'string' && result.reasoning_text.length > 0
    ? result.reasoning_text
    : null;
  const usage = result || payload
    ? usageFromOpenRouter(result?.usage, plainObject(payload) ? /** @type {{ usage?: unknown }} */ (payload).usage : null)
    : emptyUsage();
  const observedUsd = finiteCount(result?.usage?.cost) ?? finiteCount(payload?.usage?.cost);
  const diagnostics = extractErrorDiagnostics(
    { status: httpStatus, headers: snapshot?.headers ?? null },
    payload ?? (snapshot?.invalidJson ? { error: { message: 'upstream returned invalid JSON' } } : null),
    { extraSecrets: secrets },
  );
  const finish = typeof result?.finish_reason === 'string' ? result.finish_reason : '';
  const toolTurn = source.expectToolCalls === true;
  const message = payload?.choices?.[0]?.message;
  const nativeJson = toolTurn && plainObject(message) ? JSON.stringify(message) : null;
  const assistantJson = redactSecrets(nativeJson, secrets);
  const normalToolFinish = ['tool_calls', 'stop'].includes(finish)
    && !/length|max[_ ]?tokens|filter|safety|block|refus|prohibited|recitation/iu.test(result?.native_finish_reason ?? '')
    && !message?.refusal && diagnostics.prompt_block_reason == null && !payload?.error && !payload?.choices?.[0]?.error;
  // * V3 reports an empty text body before checking usage. A tool-only turn requires both counters.
  const ok = toolTurn
    ? (error === null || error.code === 'empty') && httpStatus >= 200 && httpStatus < 300 && normalToolFinish
      && message?.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0
      && result?.returned_model === source.model && observedTier === tier && Boolean(result.provider)
      && Number.isSafeInteger(usage.prompt_tokens) && Number.isSafeInteger(usage.completion_tokens)
    : openRouterOk(httpStatus, error, result, content)
      && (source.toolChoice !== 'none' || (message?.role === 'assistant' && finish === 'stop' && normalToolFinish
        && (message.tool_calls == null || (Array.isArray(message.tool_calls) && message.tool_calls.length === 0))));
  const estimatedUsd = observedUsd == null
    ? maybeEstimateOpenRouter(/** @type {string} */ (source.model), priceTier(tier, ok), usage)
    : null;
  const fallbackMessage = publicErrorText(error, secrets);
  const errorMessage = ok
    ? null
    : diagnostics.error_message ?? fallbackMessage ?? (source.toolChoice == null
      ? openRouterOutcomeText(finish, content) : 'Unexpected OpenRouter tool protocol envelope');
  const audit = buildSyntheticAuditRecord({
    rawAnswer: content,
    reasoningSummary: reasoning,
    syntheticConfirmed: true,
    extraSecrets: secrets,
  });
  const telemetryFinish = finish || (typeof payload?.choices?.[0]?.finish_reason === 'string' ? payload.choices[0].finish_reason : '');
  const telemetryNativeFinish = typeof result?.native_finish_reason === 'string' && result.native_finish_reason.length > 0
    ? result.native_finish_reason
    : (typeof payload?.choices?.[0]?.native_finish_reason === 'string' ? payload.choices[0].native_finish_reason : '');
  return {
    route: 'openrouter',
    outcome_code: ok ? null : error?.code ?? null,
    finish_reason: telemetryFinish ? redactSecrets(telemetryFinish, secrets) : (source.toolChoice == null ? null : ''),
    native_finish_reason: telemetryNativeFinish ? redactSecrets(telemetryNativeFinish, secrets) : null,
    ...(source.toolChoice == null ? {} : { returned_model: redactSecrets(result?.returned_model, secrets),
      returned_service_tier: redactSecrets(observedTier, secrets),
      provider: redactSecrets(result?.provider, secrets) }),
    ...(toolTurn ? { assistant_json: assistantJson, assistant_replayable: ok && assistantJson === nativeJson } : {}),
    model: /** @type {string} */ (source.model),
    service_tier: redactSecrets(observedTier ?? tier, secrets),
    effort: typeof effort === 'string' ? effort : null,
    ok,
    http_status: httpStatus,
    api_ms: elapsedMs(started, result?.latency_ms ?? error?.latencyMs),
    content,
    parsed: parseModelJson(content),
    usage,
    observed_usd: observedUsd,
    estimated_usd: estimatedUsd,
    audit,
    diagnostics: ok && diagnostics.prompt_block_reason == null ? null : diagnostics,
    error_message: errorMessage,
    raw_provider_error: diagnostics.raw_provider_error,
    prompt_block_reason: diagnostics.prompt_block_reason,
    should_stop_batch: diagnostics.should_stop_batch,
  };
}

/**
 * @param {unknown} model
 * @returns {string}
 */
function bareGoogleModel(model) {
  if (typeof model !== 'string' || model.trim().length === 0) {
    throw new TypeError('model must be a non-empty string');
  }
  let bare = model.trim();
  if (bare.startsWith('models/')) bare = bare.slice('models/'.length);
  if (bare.startsWith('google/')) bare = bare.slice('google/'.length);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(bare)) {
    throw new TypeError('model is not a bare Gemini model id');
  }
  return bare;
}

/**
 * @param {string} model
 * @returns {string}
 */
function rateCardModel(model) {
  const bare = bareGoogleModel(model);
  if (bare === 'gemini-4-hydrogen' || bare === 'gemini-4-neon') return `google/${bare}`;
  return model.startsWith('google/') ? model : `google/${bare}`;
}

/**
 * @param {unknown} part
 * @returns {void}
 */
function assertGooglePart(part) {
  if (!plainObject(part)) throw new TypeError('Google part must be an object');
  const source = /** @type {Record<string, unknown>} */ (part);
  const hasText = Object.hasOwn(source, 'text');
  const hasInline = Object.hasOwn(source, 'inlineData');
  if (hasText === hasInline) throw new TypeError('Google part must contain text or inlineData');
  if (hasText && typeof source.text !== 'string') throw new TypeError('Google text part requires a string');
  if (hasInline) {
    const inline = source.inlineData;
    if (!plainObject(inline)
      || typeof /** @type {{ mimeType?: unknown }} */ (inline).mimeType !== 'string'
      || /** @type {{ mimeType: string }} */ (inline).mimeType.length === 0
      || typeof /** @type {{ data?: unknown }} */ (inline).data !== 'string'
      || /** @type {{ data: string }} */ (inline).data.length === 0) {
      throw new TypeError('inlineData requires mimeType and base64 data');
    }
  }
  if (source.mediaResolution != null) {
    const level = plainObject(source.mediaResolution)
      ? /** @type {{ level?: unknown }} */ (source.mediaResolution).level
      : null;
    if (typeof level !== 'string' || level.length === 0) {
      throw new TypeError('mediaResolution.level must be a non-empty string');
    }
  }
}

/**
 * @param {unknown} parts
 * @returns {object[]}
 */
function assertGoogleParts(parts) {
  if (!Array.isArray(parts) || parts.length === 0) throw new TypeError('parts must be a nonempty array');
  for (const part of parts) assertGooglePart(part);
  return parts;
}

/**
 * @param {unknown} systemInstruction
 * @returns {object|undefined}
 */
function googleSystemInstruction(systemInstruction) {
  if (systemInstruction == null) return undefined;
  if (typeof systemInstruction === 'string') {
    if (systemInstruction.length === 0) throw new TypeError('systemInstruction string is empty');
    return { parts: [{ text: systemInstruction }] };
  }
  if (plainObject(systemInstruction)) return systemInstruction;
  throw new TypeError('systemInstruction must be a string or Content object');
}

/**
 * @param {unknown} payload
 * @returns {{ answer: string, reasoning: string|null }}
 */
function googleTexts(payload) {
  const parts = plainObject(payload)
    ? /** @type {{ candidates?: { content?: { parts?: unknown } }[] }} */ (payload).candidates?.[0]?.content?.parts
    : null;
  if (!Array.isArray(parts)) return { answer: '', reasoning: null };
  const answer = [];
  const thoughts = [];
  for (const part of parts) {
    if (typeof part?.text !== 'string') continue;
    if (part.thought === true) thoughts.push(part.text);
    else answer.push(part.text);
  }
  return {
    answer: answer.join(''),
    reasoning: thoughts.length > 0 ? thoughts.join('\n') : null,
  };
}

/**
 * @param {string} model
 * @param {NormalizedUsage} usage
 * @returns {number|null}
 */
function maybeEstimateDirect(model, usage) {
  if (usage.prompt_tokens == null || usage.completion_tokens == null) return null;
  const thoughts = usage.reasoning_tokens ?? 0;
  try {
    // * Omitted tier selects Direct Standard. Flex is not claimed for this route.
    return estimateDirectCostUsd({
      model: rateCardModel(model),
      promptTokens: usage.prompt_tokens,
      cachedTokens: usage.cached_tokens ?? 0,
      outputTokens: usage.completion_tokens + thoughts,
    });
  } catch {
    return null;
  }
}

/**
 * @param {unknown} reason
 * @returns {string|null}
 */
function formatBlockReason(reason) {
  if (reason == null) return null;
  if (typeof reason === 'string') return reason.length > 0 ? reason : null;
  if (typeof reason === 'number' || typeof reason === 'boolean') return String(reason);
  try {
    return JSON.stringify(reason);
  } catch {
    return String(reason);
  }
}

/**
 * @param {string} apiKey
 * @param {ResearchEnv} researchEnv
 * @returns {string}
 */
function resolveGoogleKey(apiKey, researchEnv) {
  const explicit = typeof apiKey === 'string' ? apiKey : '';
  const key = explicit.length > 0 ? explicit : researchEnv.GEMINI_API_KEY;
  if (key.length === 0) throw new Error('GEMINI_API_KEY is required for direct Google calls');
  if (/[\r\n]/u.test(key)) throw new TypeError('GEMINI_API_KEY contains a line break');
  return key;
}

/**
 * Posts one Direct Google `generateContent` request through the shared pacing gate.
 * `thinkingConfig.thinkingLevel` follows the v4 Direct pattern and defaults to `LOW`.
 * `observed_usd` is null. `estimated_usd` uses the Standard card because this route is not flex.
 * `responseSchema` is required unless `ablation` is true.
 * A prompt block, empty candidate text, or an empty candidate list sets `ok` false unless `allowBlockedRefusal` is true.
 * `candidates[0].finishReason === 'MAX_TOKENS'` also sets `ok` false and keeps the candidate text and audit.
 * That refusal still keeps a non-null `error_message` carrying the block reason or an empty-content label.
 * Candidate text is parsed with `parseModelJson`. Thought parts become `reasoning_summary`.
 * `promptCharsEstimate` defaults to the JSON length of `contents` or `parts`, plus `systemInstruction` when it is present.
 * `pacing.enabled: false` skips the interval and TPM waits. `pacing.maxRetries` replaces the retry caps.
 * @param {{ model: string, parts?: object[], contents?: {role: 'user'|'model', parts: object[]}[], responseSchema?: object|null, ablation?: boolean, allowBlockedRefusal?: boolean, systemInstruction?: string|object|null, thinkingLevel?: string, maxOutputTokens?: number, fetchImpl?: typeof fetch, apiKey?: string, syntheticConfirmed?: boolean, envPath?: string, promptCharsEstimate?: number, pacing?: { enabled?: boolean, maxRetries?: number } }} spec
 * @returns {Promise<NormalizedDispatch>}
 */
export async function dispatchDirectGoogle(spec) {
  const ready = prepareDirectGoogle(spec);
  return pacedRetry(
    () => executeDirectGoogle(ready),
    { promptCharsEstimate: ready.promptChars, pacing: ready.pacing },
  );
}

/**
 * @param {object} spec
 * @returns {{ model: string, bare: string, body: Record<string, unknown>, thinkingLevel: string, apiKey: string, secrets: string[], fetchImpl: typeof fetch, allowBlockedRefusal: boolean, promptChars: number, pacing: { enabled: boolean, maxRetries: number|null } }}
 */
function prepareDirectGoogle(spec) {
  if (!plainObject(spec)) throw new TypeError('dispatchDirectGoogle expects an object');
  const source = /** @type {Record<string, unknown>} */ (spec);
  const syntheticConfirmed = source.syntheticConfirmed === undefined ? true : source.syntheticConfirmed;
  if (syntheticConfirmed !== true) {
    buildSyntheticAuditRecord({ syntheticConfirmed, rawAnswer: null });
  }
  if (source.ablation !== true && !plainObject(source.responseSchema)) {
    throw new TypeError('responseSchema is required unless ablation is true');
  }
  const model = /** @type {string} */ (source.model);
  const bare = bareGoogleModel(model);
  let contents;
  if (source.contents === undefined) {
    contents = [{ role: 'user', parts: assertGoogleParts(source.parts) }];
  } else {
    if (source.parts !== undefined || !Array.isArray(source.contents) || source.contents.length === 0) {
      throw new TypeError('provide either parts or a nonempty contents array');
    }
    contents = source.contents.map((turn) => {
      if (turn?.role !== 'user' && turn?.role !== 'model') throw new TypeError('invalid Google content role');
      return { role: turn.role, parts: assertGoogleParts(turn.parts) };
    });
  }
  const maxOutputTokens = source.maxOutputTokens === undefined ? DEFAULT_MAX_TOKENS : source.maxOutputTokens;
  if (!Number.isSafeInteger(maxOutputTokens) || /** @type {number} */ (maxOutputTokens) < 1) {
    throw new TypeError('maxOutputTokens must be a positive safe integer');
  }
  const thinkingLevel = source.thinkingLevel === undefined ? 'LOW' : source.thinkingLevel;
  if (typeof thinkingLevel !== 'string' || thinkingLevel.length === 0) {
    throw new TypeError('thinkingLevel must be a non-empty string');
  }
  const systemInstruction = googleSystemInstruction(source.systemInstruction);
  const envPath = typeof source.envPath === 'string' ? source.envPath : undefined;
  const researchEnv = loadResearchEnv(envPath);
  const apiKey = resolveGoogleKey(/** @type {string|undefined} */ (source.apiKey), researchEnv);
  const secrets = extraSecrets(researchEnv, apiKey);
  const fetchImpl = source.fetchImpl == null ? globalThis.fetch : source.fetchImpl;
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');

  /** @type {Record<string, unknown>} */
  const generationConfig = {
    temperature: 0,
    maxOutputTokens,
    thinkingConfig: { thinkingLevel },
  };
  if (source.responseSchema != null) {
    generationConfig.responseMimeType = 'application/json';
    generationConfig.responseSchema = source.responseSchema;
  }
  /** @type {Record<string, unknown>} */
  const body = {
    contents,
    generationConfig,
  };
  if (systemInstruction) body.systemInstruction = systemInstruction;
  return {
    model,
    bare,
    body,
    thinkingLevel,
    apiKey,
    secrets,
    fetchImpl: /** @type {typeof fetch} */ (fetchImpl),
    allowBlockedRefusal: source.allowBlockedRefusal === true,
    promptChars: directPromptChars(source),
    pacing: pacingControl(source.pacing),
  };
}

/**
 * @param {ReturnType<typeof prepareDirectGoogle>} ready
 * @returns {Promise<object>}
 */
async function executeDirectGoogle(ready) {
  const {
    model,
    bare,
    body,
    thinkingLevel,
    apiKey,
    secrets,
    fetchImpl,
    allowBlockedRefusal,
  } = ready;
  const started = performance.now();
  /** @type {Response|null} */
  let response = null;
  /** @type {object|null} */
  let payload = null;
  let invalidJson = false;
  /** @type {unknown} */
  let transportError = null;
  try {
    response = await fetchImpl(`${GOOGLE_GENERATE_URL}${encodeURIComponent(bare)}:generateContent`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(RESEARCH_TIMEOUT_MS),
    });
    const text = await response.text();
    const parsed = parseEnvelope(text);
    payload = parsed.payload;
    invalidJson = parsed.invalidJson;
  } catch (error) {
    transportError = error;
  }

  const httpStatus = Number.isInteger(response?.status) ? response.status : null;
  const texts = googleTexts(payload);
  const usage = usageFromGoogle(plainObject(payload) ? /** @type {{ usageMetadata?: unknown }} */ (payload).usageMetadata : null);
  const providerError = plainObject(payload) && Object.hasOwn(payload, 'error');
  const candidates = plainObject(payload) ? /** @type {{ candidates?: unknown }} */ (payload).candidates : null;
  const emptyCandidates = !Array.isArray(candidates) || candidates.length === 0;
  const transportMessage = transportError == null
    ? null
    : (/** @type {{ name?: string }} */ (transportError).name === 'AbortError'
      || /** @type {{ name?: string }} */ (transportError).name === 'TimeoutError')
      ? `timeout after ${RESEARCH_TIMEOUT_MS}ms`
      : publicErrorText(transportError, secrets);
  const diagnostics = extractErrorDiagnostics(
    response ? { status: response.status, headers: response.headers } : null,
    payload ?? (invalidJson
      ? { error: { message: 'upstream returned invalid JSON' } }
      : transportMessage
        ? { error: { message: transportMessage } }
        : null),
    { extraSecrets: secrets },
  );
  const blockText = formatBlockReason(diagnostics.prompt_block_reason);
  const transportOk = Boolean(response?.ok) && payload != null && !providerError && !invalidJson;
  const missingAnswer = diagnostics.prompt_block_reason != null || emptyCandidates || texts.answer.length === 0;
  const finishReason = Array.isArray(candidates) && plainObject(candidates[0]) && typeof candidates[0].finishReason === 'string'
    ? candidates[0].finishReason
    : '';
  // * A truncated candidate still keeps its text. It is not a successful completion.
  const truncated = finishReason === 'MAX_TOKENS';
  const ok = transportOk && !truncated && (allowBlockedRefusal || !missingAnswer);
  const emptyLabel = texts.answer.length === 0 || emptyCandidates ? 'empty completion content' : null;
  const truncationLabel = truncated ? 'truncated completion finishReason=MAX_TOKENS' : null;
  const audit = buildSyntheticAuditRecord({
    rawAnswer: texts.answer,
    reasoningSummary: texts.reasoning,
    syntheticConfirmed: true,
    extraSecrets: secrets,
  });
  return {
    route: 'direct-google',
    finish_reason: finishReason ? redactSecrets(finishReason, secrets) : null,
    native_finish_reason: finishReason ? redactSecrets(finishReason, secrets) : null,
    model,
    service_tier: 'default',
    effort: null,
    ok,
    http_status: httpStatus,
    api_ms: Math.round(performance.now() - started),
    content: texts.answer,
    parsed: parseModelJson(texts.answer),
    usage,
    observed_usd: null,
    estimated_usd: maybeEstimateDirect(model, usage),
    audit,
    diagnostics: ok && diagnostics.prompt_block_reason == null && texts.answer.length > 0 ? null : diagnostics,
    error_message: ok && blockText == null && texts.answer.length > 0
      ? null
      : truncationLabel ?? diagnostics.error_message ?? blockText ?? emptyLabel ?? transportMessage,
    raw_provider_error: ok ? null : diagnostics.raw_provider_error,
    prompt_block_reason: diagnostics.prompt_block_reason,
    should_stop_batch: diagnostics.should_stop_batch,
    thinking_level: thinkingLevel,
  };
}
