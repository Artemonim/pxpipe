/**
 * @fileoverview Direct Google Batch API client and a 10-task v5 probe.
 * Interactive flex is rate-limited, so this module talks to Batch instead.
 * The body is the v4 inline envelope, which the Batch REST reference still documents:
 * POST `models/{model}:batchGenerateContent` with
 * `{batch:{display_name, input_config:{requests:{requests:[{request, metadata}]}}}}`.
 * A bare `{requests:[]}` body is not the shape v4 sent.
 * Inner `generationConfig` stays camelCase, matching the v4 request that reached SUCCEEDED.
 * Poll is GET `v1beta/{name}` for `batches/{id}`. File output is recorded and not downloaded.
 * Cost is `estimateDirectCostUsd` with `batchDiscount: true` and tier `default` (Standard x0.5).
 * The probe output cap is `DEFAULT_MAX_TOKENS`. `DailyBudgetGuard` checks the per-task cap before submit and does not record that ceiling.
 * Result rows use `makeResultRecord` and book the usage estimate once. The summary total is not a second spend field.
 * Thoughts are billed as output, the same way `dispatchDirectGoogle` prices a direct call.
 */

import { randomBytes } from 'node:crypto';
import { readdirSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DEFAULT_MAX_TOKENS, DailyBudgetGuard, estimateDirectCostUsd } from './budget-v5.mjs';
import { googleImagePart, loadResearchEnv } from './client-v5.mjs';
import { buildSyntheticAuditRecord, extractErrorDiagnostics, redactSecrets } from './diagnostics.mjs';
import { assertBudget, createJournal, loadBudgetFromJournals, makeResultRecord } from './journal-v5.mjs';
import { parseModelJson } from './json-parse.mjs';

/** @type {string} Gemini Batch REST origin. No API key is placed in the URL. */
const GOOGLE_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/';

/** @type {string} Bare model id. The rate card id is `google/` plus this name. */
const DEFAULT_MODEL = 'gemini-4-hydrogen';

/** @type {RegExp} Operation name accepted for a follow-up GET. */
const BATCH_NAME_PATTERN = /^batches\/[A-Za-z0-9_-]{1,128}$/u;

/** @type {number} Architect cap for one probe wait. */
const DEFAULT_WAIT_TIMEOUT_MS = 25 * 60 * 1000;

/** @type {number} Pause between status reads. */
const DEFAULT_POLL_INTERVAL_MS = 20 * 1000;

/** @type {number} One HTTP attempt. Matches the v5 direct-call ceiling. */
const REQUEST_TIMEOUT_MS = 180_000;

/** @type {number} Probe output cap, including reasoning. Same ceiling as {@link DEFAULT_MAX_TOKENS}. */
const PROBE_MAX_OUTPUT_TOKENS = DEFAULT_MAX_TOKENS;

/** @type {'V5-BATCH'} Wave id stored on probe result rows. */
const BATCH_WAVE = 'V5-BATCH';

/** @type {string} One arm for every probe task. The carrier stays on the row. */
const BATCH_ARM = 'probe';

/**
 * Russian characters per billed token in the pre-dispatch estimate.
 * This is the v5 research preflight factor, not a second price card and not a micro-budget.
 * @type {number}
 */
const CHARS_PER_TOKEN = 2.86;

const TERMINAL_STATES = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED', 'EXPIRED']);

/** @type {ReadonlySet<number>} Submit statuses that stop the probe without another POST. */
const STOP_SUBMIT_STATUSES = new Set([400, 403]);

const JOURNAL_PATH = new URL('./raw-batch-probe.jsonl', import.meta.url);

const COMPARISON_NOTE = 'batch price = 0.5x Standard (google/gemini-4-hydrogen Standard input $1.50/M and output $7.50/M; batchDiscount bills input $0.75/M and output $3.75/M; tier omitted). Thoughts are billed as output. This route is Batch API, not google-ai-studio/flex.';

/**
 * JSON shape the probe asks every task to return.
 * `additionalProperties` is omitted because the Gemini schema subset rejects it.
 * @type {Readonly<object>}
 */
const PRICE_RESPONSE_SCHEMA = Object.freeze({
  type: 'object',
  required: Object.freeze(['price_rub']),
  properties: Object.freeze({
    price_rub: Object.freeze({ type: 'integer' }),
  }),
});

/** @type {Readonly<object>} */
const PROBE_GENERATION_CONFIG = Object.freeze({
  temperature: 0,
  maxOutputTokens: PROBE_MAX_OUTPUT_TOKENS,
  thinkingConfig: Object.freeze({ thinkingLevel: 'LOW' }),
  responseMimeType: 'application/json',
  responseSchema: PRICE_RESPONSE_SCHEMA,
});

/**
 * Nine text recalls plus one image. w1-cascade is not imported: `renderCard` is private,
 * and loading that module also loads canvas, the journal, and the OpenRouter client.
 * @type {readonly (readonly [string, number])[]}
 */
const TEXT_TASKS = Object.freeze([
  Object.freeze(['A-17', 45100]),
  Object.freeze(['B-04', 12850]),
  Object.freeze(['C-22', 9900]),
  Object.freeze(['D-08', 67320]),
  Object.freeze(['E-11', 3050]),
  Object.freeze(['F-03', 81440]),
  Object.freeze(['G-19', 25000]),
  Object.freeze(['H-06', 14775]),
  Object.freeze(['I-30', 56010]),
]);

/** @type {number} Gold ruble amount drawn on the single VP8L card. The prompt text does not repeat it. */
const IMAGE_GOLD = 62840;

/** @type {string} Glyphs are in the G4T atlas: Russian plus printable ASCII. */
const IMAGE_LINE = `Заказ IMG-1 цена ${IMAGE_GOLD} руб`;

const IMAGE_PROMPT = [
  'Синтетический вопрос. Это не реальный заказ и не персональные данные.',
  'На изображении одна строка с ценой заказа в рублях.',
  'Прочитай цену с изображения.',
  'Верни только JSON-объект {"price_rub": <целое число рублей>} без пояснений и без markdown.',
].join('\n');

/**
 * @typedef {object} BatchInlineRequest
 * @property {string} key
 * @property {object[]} contents
 * @property {object} [generationConfig]
 */

/**
 * @typedef {object} NormalizedUsage
 * @property {number|null} prompt_tokens
 * @property {number|null} completion_tokens
 * @property {number|null} reasoning_tokens
 * @property {number|null} cached_tokens
 * @property {number|null} cache_write_tokens
 * @property {number|null} image_tokens
 * @property {number|null} video_tokens
 * @property {number|null} text_tokens
 */

/**
 * @typedef {object} NormalizedBatchResult
 * @property {string} key
 * @property {boolean} ok
 * @property {string} content
 * @property {import('./json-parse.mjs').ModelJsonResult} parsed
 * @property {NormalizedUsage} usage
 * @property {number|null} estimated_usd
 * @property {string|null} error_message
 * @property {string|null} service_tier
 * @property {string|null} model_version
 * @property {string|null} finish_reason
 * @property {unknown} prompt_block_reason
 * @property {'metadata'|'index'|'missing'} binding
 * @property {string|null} inline_source
 * @property {string|null} cost_error
 * @property {boolean} thoughts_assumed_zero
 */

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function plainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {string} text
 * @returns {void}
 */
function logLine(text) {
  writeSync(1, `${text}\n`);
}

/**
 * @param {string} text
 * @returns {void}
 */
function logError(text) {
  writeSync(2, `${text}\n`);
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * @param {unknown} model
 * @returns {string}
 */
function bareModel(model) {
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
  const bare = bareModel(model);
  if (bare === 'gemini-4-hydrogen' || bare === 'gemini-4-neon') return `google/${bare}`;
  throw new Error(`Unknown model: ${bare}`);
}

/**
 * @param {string} model
 * @returns {string}
 */
function batchPostUrl(model) {
  return `${GOOGLE_API_BASE}models/${encodeURIComponent(bareModel(model))}:batchGenerateContent`;
}

/**
 * @param {string} name
 * @returns {string}
 */
function batchGetUrl(name) {
  if (typeof name !== 'string' || !BATCH_NAME_PATTERN.test(name)) {
    throw new Error('Invalid batch handle.');
  }
  return GOOGLE_API_BASE + name;
}

/**
 * @param {unknown} value
 * @returns {number|null}
 */
function finiteCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Sums one modality from a Google `promptTokensDetails` array.
 * A missing modality is null. An explicit zero stays zero.
 * @param {unknown} details
 * @param {'IMAGE'|'VIDEO'|'TEXT'} modality
 * @returns {number|null}
 */
function tokensByModality(details, modality) {
  if (!Array.isArray(details)) return null;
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
  };
}

/**
 * Maps a GenerateContent `usageMetadata` object onto the v5 usage record.
 * @param {unknown} metadata
 * @returns {NormalizedUsage}
 */
function usageFromGoogle(metadata) {
  if (!plainObject(metadata)) return emptyUsage();
  const source = /** @type {{ promptTokenCount?: unknown, candidatesTokenCount?: unknown, thoughtsTokenCount?: unknown, cachedContentTokenCount?: unknown, promptTokensDetails?: unknown, serviceTier?: unknown }} */ (metadata);
  return {
    prompt_tokens: finiteCount(source.promptTokenCount),
    completion_tokens: finiteCount(source.candidatesTokenCount),
    reasoning_tokens: finiteCount(source.thoughtsTokenCount),
    cached_tokens: finiteCount(source.cachedContentTokenCount),
    cache_write_tokens: null,
    image_tokens: tokensByModality(source.promptTokensDetails, 'IMAGE'),
    video_tokens: tokensByModality(source.promptTokensDetails, 'VIDEO'),
    text_tokens: tokensByModality(source.promptTokensDetails, 'TEXT'),
  };
}

/**
 * @param {string} model
 * @param {NormalizedUsage} usage
 * @returns {{ usd: number|null, error: string|null, thoughtsAssumedZero: boolean }}
 */
function estimateBatchUsd(model, usage) {
  const thoughtsAssumedZero = usage.reasoning_tokens == null && usage.completion_tokens != null;
  if (usage.prompt_tokens == null || usage.completion_tokens == null) {
    return { usd: null, error: null, thoughtsAssumedZero };
  }
  try {
    // * Omitted tier selects Standard. batchDiscount then halves that card and does not stack on flex.
    const usd = estimateDirectCostUsd({
      model: rateCardModel(model),
      promptTokens: usage.prompt_tokens,
      cachedTokens: usage.cached_tokens ?? 0,
      outputTokens: usage.completion_tokens + (usage.reasoning_tokens ?? 0),
      batchDiscount: true,
    });
    return { usd, error: null, thoughtsAssumedZero };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { usd: null, error: message, thoughtsAssumedZero };
  }
}

/**
 * @param {unknown} payload
 * @returns {{ content: string, finish_reason: string|null }}
 */
function googleAnswer(payload) {
  const candidate = plainObject(payload) && Array.isArray(payload.candidates)
    ? payload.candidates[0]
    : null;
  const finish = plainObject(candidate) && typeof candidate.finishReason === 'string'
    ? candidate.finishReason
    : null;
  const parts = plainObject(candidate?.content) && Array.isArray(candidate.content.parts)
    ? candidate.content.parts
    : null;
  if (!parts) return { content: '', finish_reason: finish };
  const answer = [];
  for (const part of parts) {
    if (!plainObject(part) || typeof part.text !== 'string') continue;
    if (part.thought === true) continue;
    answer.push(part.text);
  }
  return { content: answer.join(''), finish_reason: finish };
}

/**
 * @param {unknown} payload
 * @returns {string|null}
 */
function operationName(payload) {
  if (!plainObject(payload) || typeof payload.name !== 'string' || payload.name.length === 0) return null;
  return payload.name;
}

/**
 * @param {unknown} payload
 * @returns {string|null}
 */
function operationState(payload) {
  if (!plainObject(payload)) return null;
  const metadata = plainObject(payload.metadata) ? payload.metadata : null;
  const raw = typeof metadata?.state === 'string'
    ? metadata.state
    : typeof payload.state === 'string'
      ? payload.state
      : null;
  if (raw == null) return null;
  return raw.replace(/^(?:BATCH_STATE_|JOB_STATE_)/u, '');
}

/**
 * @param {unknown} value
 * @returns {object[]|null}
 */
function asInlineList(value) {
  if (Array.isArray(value)) return value;
  if (plainObject(value) && Array.isArray(value.inlinedResponses)) return value.inlinedResponses;
  return null;
}

/**
 * Reads every inline list the REST surface has used: operation response, metadata output, and dest.
 * @param {unknown} operation
 * @returns {{ source: string, items: object[] }[]}
 */
function extractInlineLists(operation) {
  if (!plainObject(operation)) return [];
  const metadata = plainObject(operation.metadata) ? operation.metadata : null;
  const response = plainObject(operation.response) ? operation.response : null;
  const containers = [
    ['response', response],
    ['response.output', plainObject(response?.output) ? response.output : null],
    ['response.dest', plainObject(response?.dest) ? response.dest : null],
    ['metadata.output', plainObject(metadata?.output) ? metadata.output : null],
    ['metadata.dest', plainObject(metadata?.dest) ? metadata.dest : null],
  ];
  /** @type {{ source: string, items: object[] }[]} */
  const found = [];
  for (const [source, container] of containers) {
    if (!plainObject(container)) continue;
    const list = asInlineList(container.inlinedResponses);
    if (list) found.push({ source, items: list });
  }
  return found;
}

/**
 * @param {unknown} operation
 * @returns {string|null}
 */
function responsesFile(operation) {
  if (!plainObject(operation)) return null;
  const metadata = plainObject(operation.metadata) ? operation.metadata : null;
  const response = plainObject(operation.response) ? operation.response : null;
  const candidates = [
    response?.responsesFile,
    plainObject(response?.output) ? response.output.responsesFile : null,
    plainObject(metadata?.output) ? metadata.output.responsesFile : null,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }
  return null;
}

/**
 * @param {unknown} operation
 * @returns {boolean}
 */
function isTerminalObservation(operation) {
  const state = operationState(operation);
  const terminal = state != null && TERMINAL_STATES.has(state);
  const doneFlag = plainObject(operation) ? operation.done : undefined;
  if (doneFlag === true || terminal) return true;
  return false;
}

/**
 * @param {unknown} error
 * @returns {string|null}
 */
function statusMessage(error) {
  if (error == null) return null;
  if (typeof error === 'string' && error.length > 0) return error;
  if (plainObject(error) && typeof error.message === 'string' && error.message.length > 0) return error.message;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

/**
 * @param {unknown} value
 * @param {string[]} secrets
 * @param {number} [maxChars]
 * @returns {string}
 */
function publicJson(value, secrets, maxChars = 8000) {
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    text = String(value);
  }
  const redacted = redactSecrets(text ?? '', secrets);
  return redacted.length > maxChars ? redacted.slice(0, maxChars) : redacted;
}

/**
 * @param {unknown} error
 * @param {string[]} secrets
 * @returns {string}
 */
function publicError(error, secrets) {
  const message = error instanceof Error ? error.message : String(error);
  return redactSecrets(message, secrets);
}

/**
 * @param {string[]} secrets
 * @returns {string[]}
 */
function secretList(secrets) {
  return secrets.filter((secret) => typeof secret === 'string' && secret.length >= 6);
}

/**
 * @param {object} record
 * @param {string[]} secrets
 * @returns {object}
 */
function sanitizeRecord(record, secrets) {
  const line = JSON.stringify(record);
  if (!secrets.some((secret) => secret.length >= 6 && line.includes(secret))) return record;
  try {
    const parsed = JSON.parse(redactSecrets(line, secrets));
    if (plainObject(parsed)) return parsed;
  } catch {
    // * A broken redaction falls through to a content-free record.
  }
  return {
    event: record.event ?? 'result',
    route: 'direct-batch',
    key: typeof record.key === 'string' ? record.key : null,
    error_message: 'journal record redacted because it contained a secret',
    at: typeof record.at === 'number' ? record.at : Date.now(),
    observed_usd: typeof record.observed_usd === 'number' ? record.observed_usd : null,
    estimated_usd: typeof record.estimated_usd === 'number' ? record.estimated_usd : null,
    held_usd: typeof record.held_usd === 'number' ? record.held_usd : null,
  };
}

/**
 * @param {unknown} contents
 * @param {number} index
 * @returns {void}
 */
function assertContents(contents, index) {
  if (!Array.isArray(contents) || contents.length === 0) {
    throw new TypeError(`requests[${index}].contents must be a nonempty array`);
  }
  for (const content of contents) {
    if (!plainObject(content) || !Array.isArray(content.parts) || content.parts.length === 0) {
      throw new TypeError(`requests[${index}] content requires parts`);
    }
  }
}

/**
 * @param {unknown} requests
 * @returns {BatchInlineRequest[]}
 */
function normalizeRequests(requests) {
  if (!Array.isArray(requests) || requests.length === 0) {
    throw new TypeError('requests must be a nonempty array');
  }
  const seen = new Set();
  return requests.map((item, index) => {
    if (!plainObject(item)) throw new TypeError(`requests[${index}] must be an object`);
    const key = item.key;
    if (typeof key !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(key)) {
      throw new TypeError(`requests[${index}].key must be a short token`);
    }
    if (seen.has(key)) throw new TypeError(`duplicate request key ${key}`);
    seen.add(key);
    assertContents(item.contents, index);
    const generationConfig = item.generationConfig == null
      ? {
        temperature: 0,
        maxOutputTokens: DEFAULT_MAX_TOKENS,
        thinkingConfig: { thinkingLevel: 'LOW' },
      }
      : item.generationConfig;
    if (!plainObject(generationConfig)) throw new TypeError(`requests[${index}].generationConfig must be an object`);
    return {
      key,
      contents: /** @type {object[]} */ (item.contents),
      generationConfig,
    };
  });
}

/**
 * v4 wire shape. `display_name` is the batch label. Each item carries its own `metadata.key`.
 * @param {string} displayName
 * @param {BatchInlineRequest[]} requests
 * @returns {object}
 */
function buildEnvelope(displayName, requests) {
  return {
    batch: {
      display_name: displayName,
      input_config: {
        requests: {
          requests: requests.map((item) => ({
            request: {
              contents: item.contents,
              generationConfig: item.generationConfig,
            },
            metadata: { key: item.key },
          })),
        },
      },
    },
  };
}

/**
 * @param {unknown} apiKey
 * @returns {string}
 */
function assertApiKey(apiKey) {
  if (typeof apiKey !== 'string' || apiKey.length === 0) {
    throw new TypeError('apiKey must be a non-empty string');
  }
  if (/[\r\n]/u.test(apiKey)) throw new TypeError('apiKey contains a line break');
  return apiKey;
}

/**
 * @param {{ apiKey: string, url: string, method: 'GET'|'POST', body?: object|null, secrets?: string[], timeoutMs?: number, fetchImpl?: typeof fetch }} spec
 * @returns {Promise<{ http_status: number|null, payload: object|null, invalid_json: boolean, transport_message: string|null, diagnostics: import('./diagnostics.mjs').ErrorDiagnostics, response_ok: boolean }>}
 */
async function googleJson(spec) {
  const apiKey = assertApiKey(spec.apiKey);
  const secrets = secretList(spec.secrets ?? [apiKey]);
  const fetchImpl = spec.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
  const timeoutMs = spec.timeoutMs ?? REQUEST_TIMEOUT_MS;
  /** @type {Response|null} */
  let response = null;
  /** @type {object|null} */
  let payload = null;
  let invalidJson = false;
  /** @type {unknown} */
  let transportError = null;
  try {
    /** @type {RequestInit} */
    const init = {
      method: spec.method,
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (spec.body != null) init.body = JSON.stringify(spec.body);
    response = await fetchImpl(spec.url, init);
    const text = await response.text();
    if (text.length > 0) {
      try {
        const parsed = JSON.parse(text);
        if (plainObject(parsed)) payload = parsed;
        else invalidJson = true;
      } catch {
        invalidJson = true;
      }
    }
  } catch (error) {
    transportError = error;
  }
  const httpStatus = Number.isInteger(response?.status) ? response.status : null;
  const transportMessage = transportError == null
    ? null
    : (/** @type {{ name?: string }} */ (transportError).name === 'AbortError'
      || /** @type {{ name?: string }} */ (transportError).name === 'TimeoutError')
      ? `timeout after ${timeoutMs}ms`
      : publicError(transportError, secrets);
  const diagnostics = extractErrorDiagnostics(
    response ? { status: response.status, headers: response.headers } : null,
    payload ?? (invalidJson
      ? { error: { message: 'upstream returned invalid JSON' } }
      : transportMessage
        ? { error: { message: transportMessage } }
        : null),
    { extraSecrets: secrets },
  );
  return {
    http_status: httpStatus,
    payload,
    invalid_json: invalidJson,
    transport_message: transportMessage,
    diagnostics,
    response_ok: response?.ok === true,
  };
}

/**
 * Creates one inline batch.
 * @param {{ apiKey: string, model?: string, requests: BatchInlineRequest[], displayName?: string, fetchImpl?: typeof fetch, extraSecrets?: string[] }} spec
 * @returns {Promise<{ ok: boolean, http_status: number|null, name: string|null, state: string|null, done: boolean, url: string, display_name: string, raw: object|null, error_message: string|null, diagnostics: import('./diagnostics.mjs').ErrorDiagnostics, invalid_json: boolean }>}
 */
export async function submitBatch(spec) {
  if (!plainObject(spec)) throw new TypeError('submitBatch expects an object');
  const model = spec.model === undefined ? DEFAULT_MODEL : spec.model;
  const requests = normalizeRequests(spec.requests);
  const displayName = spec.displayName === undefined
    ? `pxpipe-v5-${randomBytes(8).toString('hex')}`
    : spec.displayName;
  if (typeof displayName !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(displayName)) {
    throw new TypeError('displayName must be a short token');
  }
  const url = batchPostUrl(String(model));
  const secrets = secretList([spec.apiKey, ...(spec.extraSecrets ?? [])]);
  const call = await googleJson({
    apiKey: spec.apiKey,
    url,
    method: 'POST',
    body: buildEnvelope(displayName, requests),
    secrets,
    fetchImpl: spec.fetchImpl,
  });
  const name = operationName(call.payload);
  const state = operationState(call.payload);
  const done = isTerminalObservation(call.payload);
  const accepted = call.response_ok && name != null && !call.invalid_json && !(plainObject(call.payload) && call.payload.error != null && name == null);
  const errorMessage = accepted
    ? null
    : call.diagnostics.error_message
      ?? call.transport_message
      ?? (call.invalid_json ? 'upstream returned invalid JSON' : null)
      ?? (name == null && call.response_ok ? 'batch response did not include a name' : null)
      ?? (call.http_status != null ? `HTTP ${call.http_status}` : 'batch submit failed');
  return {
    ok: accepted,
    http_status: call.http_status,
    name,
    state,
    done,
    url,
    display_name: displayName,
    raw: call.payload,
    error_message: errorMessage,
    diagnostics: call.diagnostics,
    invalid_json: call.invalid_json,
  };
}

/**
 * Reads one batch operation.
 * @param {{ apiKey: string, name: string, fetchImpl?: typeof fetch, extraSecrets?: string[] }} spec
 * @returns {Promise<{ ok: boolean, http_status: number|null, name: string, state: string|null, done: boolean, raw: object|null, error_message: string|null, diagnostics: import('./diagnostics.mjs').ErrorDiagnostics, invalid_json: boolean }>}
 */
export async function pollBatch(spec) {
  if (!plainObject(spec)) throw new TypeError('pollBatch expects an object');
  const name = spec.name;
  const url = batchGetUrl(name);
  const secrets = secretList([spec.apiKey, ...(spec.extraSecrets ?? [])]);
  const call = await googleJson({
    apiKey: spec.apiKey,
    url,
    method: 'GET',
    secrets,
    fetchImpl: spec.fetchImpl,
  });
  const state = operationState(call.payload);
  const done = call.response_ok && isTerminalObservation(call.payload);
  const errorMessage = call.response_ok && !call.invalid_json
    ? null
    : call.diagnostics.error_message
      ?? call.transport_message
      ?? (call.invalid_json ? 'upstream returned invalid JSON' : null)
      ?? (call.http_status != null ? `HTTP ${call.http_status}` : 'batch poll failed');
  return {
    ok: call.response_ok && !call.invalid_json,
    http_status: call.http_status,
    name,
    state,
    done,
    raw: call.payload,
    error_message: errorMessage,
    diagnostics: call.diagnostics,
    invalid_json: call.invalid_json,
  };
}

/**
 * Polls until the operation is done or a terminal state is visible, or the timeout elapses.
 * HTTP 400, 401, 402, and 403 stop the loop. Other poll failures stay in the history and the wait continues.
 * @param {{ apiKey: string, name: string, timeoutMs?: number, intervalMs?: number, startedAt?: number, fetchImpl?: typeof fetch, extraSecrets?: string[], onPoll?: (row: object) => void }} spec
 * @returns {Promise<{ name: string, state: string|null, done: boolean, timed_out: boolean, stopped_http: number|null, turnaround_ms: number, history: object[], raw: object|null, http_status: number|null, error_message: string|null }>}
 */
export async function waitForBatch(spec) {
  if (!plainObject(spec)) throw new TypeError('waitForBatch expects an object');
  const timeoutMs = spec.timeoutMs === undefined ? DEFAULT_WAIT_TIMEOUT_MS : spec.timeoutMs;
  const intervalMs = spec.intervalMs === undefined ? DEFAULT_POLL_INTERVAL_MS : spec.intervalMs;
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1000) {
    throw new TypeError('intervalMs must be an integer of at least 1000');
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < intervalMs) {
    throw new TypeError('timeoutMs must be an integer >= intervalMs');
  }
  const startedAt = spec.startedAt === undefined ? Date.now() : spec.startedAt;
  if (!Number.isFinite(startedAt)) throw new TypeError('startedAt must be a finite timestamp');
  /** @type {object[]} */
  const history = [];
  while (true) {
    const polled = await pollBatch(spec);
    const row = {
      at: Date.now(),
      http_status: polled.http_status,
      state: polled.state,
      done: polled.done,
      error_message: polled.error_message,
    };
    history.push(row);
    if (typeof spec.onPoll === 'function') spec.onPoll(row);
    const stopStatus = polled.http_status != null && [400, 401, 402, 403].includes(polled.http_status);
    if (polled.done || stopStatus) {
      return {
        name: spec.name,
        state: polled.state,
        done: polled.done,
        timed_out: false,
        stopped_http: stopStatus ? polled.http_status : null,
        turnaround_ms: Date.now() - startedAt,
        history,
        raw: polled.raw,
        http_status: polled.http_status,
        error_message: polled.error_message,
      };
    }
    const elapsed = Date.now() - startedAt;
    if (elapsed >= timeoutMs) {
      return {
        name: spec.name,
        state: polled.state,
        done: false,
        timed_out: true,
        stopped_http: null,
        turnaround_ms: Date.now() - startedAt,
        history,
        raw: polled.raw,
        http_status: polled.http_status,
        error_message: polled.error_message ?? `batch not terminal within ${timeoutMs}ms`,
      };
    }
    await sleep(Math.min(intervalMs, timeoutMs - elapsed));
  }
}

/**
 * @param {object} item
 * @returns {{ key: string|null, response: object|null, error: unknown }}
 */
function readInlineItem(item) {
  if (!plainObject(item)) return { key: null, response: null, error: null };
  const metadata = plainObject(item.metadata) ? item.metadata : null;
  const key = typeof metadata?.key === 'string' && metadata.key.length > 0 ? metadata.key : null;
  return {
    key,
    response: plainObject(item.response) ? item.response : null,
    error: item.error ?? null,
  };
}

/**
 * @param {{ source: string, items: object[] }[]} lists
 * @param {number} requestCount
 * @returns {{ list: { source: string, items: object[] }|null, conflict: boolean }}
 */
function chooseInlineList(lists, requestCount) {
  if (lists.length === 0) return { list: null, conflict: false };
  const matching = lists.filter((list) => list.items.length === requestCount);
  const pool = matching.length > 0 ? matching : lists;
  const preferred = pool.find((list) => list.source === 'metadata.output')
    ?? pool.find((list) => list.source === 'response')
    ?? pool[0];
  const conflict = lists.some((list) => list.items.length !== preferred.items.length);
  return { list: preferred, conflict };
}

/**
 * Normalizes one inline GenerateContent response into the v5 result fields.
 * @param {string} key
 * @param {string} model
 * @param {{ key: string|null, response: object|null, error: unknown }} item
 * @param {'metadata'|'index'|'missing'} binding
 * @param {string|null} inlineSource
 * @param {string|null} batchError
 * @returns {NormalizedBatchResult}
 */
function normalizeInline(key, model, item, binding, inlineSource, batchError) {
  const response = item.response;
  const answer = googleAnswer(response);
  const usage = usageFromGoogle(plainObject(response) ? response.usageMetadata : null);
  const priced = response == null ? { usd: null, error: null, thoughtsAssumedZero: false } : estimateBatchUsd(model, usage);
  const block = plainObject(response) ? response.promptFeedback?.blockReason ?? null : null;
  const itemError = statusMessage(item.error);
  const empty = answer.content.length === 0;
  // * An operation-level error explains a missing row. A row that already has answer text stays ok.
  const ok = binding !== 'missing' && item.error == null && block == null && !empty;
  let errorMessage = null;
  if (!ok) {
    errorMessage = itemError
      ?? (block == null ? null : String(block))
      ?? (binding === 'missing' ? batchError ?? 'missing inlined response' : null)
      ?? (empty ? 'empty completion content' : null);
  }
  return {
    key,
    ok,
    content: answer.content,
    parsed: parseModelJson(answer.content),
    usage,
    estimated_usd: priced.usd,
    error_message: errorMessage,
    service_tier: plainObject(response?.usageMetadata) && typeof response.usageMetadata.serviceTier === 'string'
      ? response.usageMetadata.serviceTier
      : null,
    model_version: plainObject(response) && typeof response.modelVersion === 'string' ? response.modelVersion : null,
    finish_reason: answer.finish_reason,
    prompt_block_reason: block,
    binding,
    inline_source: inlineSource,
    cost_error: priced.error,
    thoughts_assumed_zero: priced.thoughtsAssumedZero,
  };
}

/**
 * Pulls per-request answers out of a completed batch operation.
 * Results stay in request order. A metadata key wins over position. Index is the fallback when no item has a key.
 * @param {unknown} operation
 * @param {{ key: string }[]} requests
 * @param {{ model?: string }} [options]
 * @returns {{ results: NormalizedBatchResult[], inline_source: string|null, inline_conflict: boolean, responses_file: string|null }}
 */
export function collectBatchResults(operation, requests, options = {}) {
  if (!Array.isArray(requests) || requests.length === 0) {
    throw new TypeError('collectBatchResults expects a nonempty request list');
  }
  const model = options.model === undefined ? DEFAULT_MODEL : options.model;
  const keys = requests.map((item, index) => {
    if (!plainObject(item) || typeof item.key !== 'string' || item.key.length === 0) {
      throw new TypeError(`requests[${index}].key must be a string`);
    }
    return item.key;
  });
  const lists = extractInlineLists(operation);
  const chosen = chooseInlineList(lists, keys.length);
  const file = responsesFile(operation);
  const batchError = plainObject(operation) && plainObject(operation.error)
    ? statusMessage(operation.error)
    : file != null && chosen.list == null
      ? `batch returned responsesFile ${file}; inline results were absent`
      : null;
  /** @type {Map<string, { key: string|null, response: object|null, error: unknown }>} */
  const byKey = new Map();
  const items = chosen.list == null ? [] : chosen.list.items.map(readInlineItem);
  const keyed = items.some((item) => item.key != null);
  for (const item of items) {
    if (item.key != null && !byKey.has(item.key)) byKey.set(item.key, item);
  }
  const source = chosen.list?.source ?? null;
  const results = keys.map((key, index) => {
    if (byKey.has(key)) {
      return normalizeInline(key, model, byKey.get(key), 'metadata', source, batchError);
    }
    if (!keyed && index < items.length) {
      return normalizeInline(key, model, items[index], 'index', source, batchError);
    }
    return normalizeInline(key, model, { key: null, response: null, error: null }, 'missing', source, batchError);
  });
  return {
    results,
    inline_source: source,
    inline_conflict: chosen.conflict,
    responses_file: file,
  };
}

/**
 * @param {unknown} value
 * @returns {unknown}
 */
function redactInlineData(value) {
  if (Array.isArray(value)) return value.map(redactInlineData);
  if (!plainObject(value)) return value;
  /** @type {Record<string, unknown>} */
  const copy = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === 'data' && typeof item === 'string' && typeof value.mimeType === 'string') {
      copy[key] = `<base64 chars=${item.length}>`;
    } else {
      copy[key] = redactInlineData(item);
    }
  }
  return copy;
}

/**
 * @param {unknown} value
 * @param {number} [depth]
 * @returns {unknown}
 */
function keySkeleton(value, depth = 0) {
  if (depth > 5) return typeof value;
  if (typeof value === 'string') return value.length > 64 ? `string:${value.length}` : value;
  if (typeof value === 'number' || typeof value === 'boolean' || value == null) return value;
  if (Array.isArray(value)) {
    return {
      type: 'array',
      length: value.length,
      first: value.length > 0 ? keySkeleton(value[0], depth + 1) : null,
    };
  }
  if (!plainObject(value)) return typeof value;
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === 'data' || key === 'inlineData') {
      out[key] = '<omitted>';
      continue;
    }
    out[key] = keySkeleton(item, depth + 1);
  }
  return out;
}

/**
 * @param {string} order
 * @param {number} price
 * @returns {string}
 */
function textPrompt(order, price) {
  return [
    'Синтетический вопрос. Это не реальный заказ и не персональные данные.',
    'Верни только JSON-объект {"price_rub": <целое число рублей>} без пояснений и без markdown.',
    `Цена заказа ${order} равна ${price} рублей.`,
    `Какая цена у заказа ${order}?`,
  ].join('\n');
}

/**
 * Renders one dense VP8L card. The price digits live only in the image.
 * @returns {Promise<{ part: object, bytes: number, width: number, height: number, geometry_id: string }>}
 */
async function renderPriceCard() {
  const { loadDenseGeometry, rasterizeDenseText, encodePagesParallel } = await import('../v2/dense-renderer.mjs');
  const geometryId = 'G4T';
  const geometry = await loadDenseGeometry(geometryId);
  const pages = rasterizeDenseText(IMAGE_LINE, geometry);
  if (!Array.isArray(pages) || pages.length !== 1) {
    throw new Error(`dense render produced ${Array.isArray(pages) ? pages.length : 0} pages`);
  }
  const encoded = await encodePagesParallel('webplossless', pages);
  const page = encoded[0];
  if (!page || page.mime !== 'image/webp' || !Buffer.isBuffer(page.bytes) || page.bytes.length === 0) {
    throw new Error('dense VP8L encode did not return image/webp bytes');
  }
  return {
    part: googleImagePart(page.bytes, 'image/webp'),
    bytes: page.bytes.length,
    width: page.width,
    height: page.height,
    geometry_id: geometryId,
  };
}

/**
 * @returns {Promise<object[]>}
 */
async function buildProbeTasks() {
  const tasks = TEXT_TASKS.map(([order, gold], index) => {
    const key = `pxpipe-v5-t${String(index + 1).padStart(2, '0')}`;
    return {
      key,
      carrier: 'text',
      order,
      gold,
      image_bytes: null,
      geometry_id: null,
      contents: [{ role: 'user', parts: [{ text: textPrompt(order, gold) }] }],
      generationConfig: PROBE_GENERATION_CONFIG,
    };
  });
  const card = await renderPriceCard();
  tasks.push({
    key: 'pxpipe-v5-t10',
    carrier: 'image',
    order: 'IMG-1',
    gold: IMAGE_GOLD,
    image_bytes: card.bytes,
    image_width: card.width,
    image_height: card.height,
    geometry_id: card.geometry_id,
    image_line: IMAGE_LINE,
    contents: [{ role: 'user', parts: [{ text: IMAGE_PROMPT }, card.part] }],
    generationConfig: PROBE_GENERATION_CONFIG,
  });
  if (tasks.length !== 10) throw new Error(`probe built ${tasks.length} tasks`);
  return tasks;
}

/**
 * Exact gold match on `price_rub`. A digit string of the same integer also matches.
 * @param {import('./json-parse.mjs').ModelJsonResult} parsed
 * @param {number} gold
 * @returns {boolean}
 */
function gradeExact(parsed, gold) {
  if (!parsed || parsed.ok !== true || !Number.isInteger(gold)) return false;
  const value = parsed.value;
  const raw = plainObject(value) && Object.hasOwn(value, 'price_rub') ? value.price_rub : value;
  if (typeof raw === 'number') return Number.isInteger(raw) && raw === gold;
  if (typeof raw === 'string' && /^-?\d+$/u.test(raw.trim())) {
    const parsedNumber = Number(raw.trim());
    return Number.isSafeInteger(parsedNumber) && parsedNumber === gold;
  }
  return false;
}

/**
 * @param {number[]} values
 * @returns {number}
 */
function sumUsd(values) {
  const total = values.reduce((sum, value) => sum + value, 0);
  return Math.round(total * 1e9) / 1e9;
}

/**
 * @param {string} text
 * @param {number} [max]
 * @returns {string}
 */
function clip(text, max = 160) {
  const clean = text.replace(/\s+/gu, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}...` : clean;
}

/**
 * @param {object[]} tasks
 * @param {string} displayName
 * @param {boolean} keyPresent
 * @returns {void}
 */
function printDryRun(tasks, displayName, keyPresent) {
  const body = buildEnvelope(displayName, normalizeRequests(tasks));
  const preview = {
    method: 'POST',
    url: batchPostUrl(DEFAULT_MODEL),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'x-goog-api-key': '[REDACTED]',
    },
    key_present: keyPresent,
    shape: 'v4 inline batch: body.batch.input_config.requests.requests[]',
    task_count: tasks.length,
    carriers: {
      text: tasks.filter((task) => task.carrier === 'text').length,
      image: tasks.filter((task) => task.carrier === 'image').length,
    },
    max_output_tokens: PROBE_MAX_OUTPUT_TOKENS,
    preflight_usd_total: sumUsd(tasks.map((task) => estimateProbeTaskUsd(task))),
    body: redactInlineData(body),
  };
  logLine(JSON.stringify(preview, null, 2));
}

/**
 * @param {string[]} secrets
 * @param {object} record
 * @param {ReturnType<typeof createJournal>} journal
 * @returns {object}
 */
function writeJournal(journal, record, secrets) {
  return journal.append(sanitizeRecord(record, secrets));
}

/**
 * @returns {string[]}
 */
function v5JournalPaths() {
  const dir = dirname(fileURLToPath(import.meta.url));
  return readdirSync(dir)
    .filter((name) => name.startsWith('raw-') && name.endsWith('.jsonl'))
    .map((name) => join(dir, name))
    .sort();
}

/**
 * Upper bound for one probe task before the paid batch POST.
 * Prompt tokens follow the measured prompt text. Output is the full research cap.
 * Image tokens are not invented here; the result row prices provider usage after the batch.
 * @param {object} task
 * @returns {number}
 */
function estimateProbeTaskUsd(task) {
  let chars = 0;
  const contents = Array.isArray(task?.contents) ? task.contents : [];
  for (const turn of contents) {
    const parts = Array.isArray(turn?.parts) ? turn.parts : [];
    for (const part of parts) {
      if (typeof part?.text === 'string') chars += part.text.length;
    }
  }
  const promptTokens = Math.ceil(chars / CHARS_PER_TOKEN);
  // * tier default is Standard. batchDiscount halves that card and does not stack on flex.
  return estimateDirectCostUsd({
    model: rateCardModel(DEFAULT_MODEL),
    tier: 'default',
    promptTokens,
    cachedTokens: 0,
    outputTokens: PROBE_MAX_OUTPUT_TOKENS,
    batchDiscount: true,
  });
}

/**
 * @param {DailyBudgetGuard} guard
 * @param {object} record
 * @returns {void}
 */
function bookSpend(guard, record) {
  if (typeof record.observed_usd === 'number') {
    guard.recordSpend({ at: record.at, observedUsd: record.observed_usd });
    return;
  }
  if (typeof record.estimated_usd === 'number') {
    guard.recordSpend({ at: record.at, estimatedUsd: record.estimated_usd });
    return;
  }
  guard.recordSpend({ at: record.at, heldUsd: typeof record.held_usd === 'number' ? record.held_usd : 0 });
}

/**
 * One probe task in the common result row. Legacy batch fields stay beside it.
 * The booked amount is the usage estimate. A missing price becomes the common unknown hold, not a made-up charge.
 * @param {object|undefined} task
 * @param {NormalizedBatchResult} result
 * @param {{ name: string|null, state: string|null, turnaround_ms: number, http_status: number|null, model: string }} batch
 * @param {string[]} secrets
 * @param {boolean} exact
 * @returns {object}
 */
function journalProbeResult(task, result, batch, secrets, exact) {
  const errorMessage = result.error_message == null ? null : redactSecrets(result.error_message, secrets);
  const audit = buildSyntheticAuditRecord({
    rawAnswer: result.content,
    syntheticConfirmed: true,
    extraSecrets: secrets,
  });
  const diagnostics = errorMessage == null && result.prompt_block_reason == null
    ? null
    : {
      error_message: errorMessage,
      raw_provider_error: errorMessage,
      prompt_block_reason: result.prompt_block_reason,
      should_stop_batch: false,
    };
  const record = makeResultRecord({
    wave: BATCH_WAVE,
    cell_id: result.key,
    arm: BATCH_ARM,
    route: 'direct-batch',
    model: rateCardModel(batch.model),
    service_tier: result.service_tier,
    effort: 'low',
    ok: result.ok,
    http_status: batch.http_status,
    api_ms: null,
    usage: result.usage,
    observed_usd: null,
    estimated_usd: result.estimated_usd,
    parsed: result.parsed,
    audit,
    diagnostics,
    error_message: errorMessage,
    prompt_block_reason: result.prompt_block_reason,
    should_stop_batch: false,
  });
  return {
    ...record,
    key: result.key,
    batch_name: batch.name,
    batch_state: batch.state,
    turnaround_ms: batch.turnaround_ms,
    carrier: task?.carrier ?? null,
    gold: task?.gold ?? null,
    exact,
    content: audit.raw_answer,
    parsed: result.parsed,
    usage_present: result.usage.prompt_tokens != null,
    model_version: result.model_version,
    finish_reason: result.finish_reason,
    binding: result.binding,
    inline_source: result.inline_source,
    cost_error: result.cost_error,
    thoughts_assumed_zero: result.thoughts_assumed_zero,
    image_bytes: task?.image_bytes ?? null,
    geometry_id: task?.geometry_id ?? null,
    terminal_http_status: batch.http_status,
  };
}

/**
 * @returns {Promise<number>}
 */
async function runProbe() {
  const env = loadResearchEnv();
  const apiKey = env.GEMINI_API_KEY;
  if (apiKey.length === 0) {
    logError('STATUS: blocked: GEMINI_API_KEY is empty');
    return 2;
  }
  const secrets = secretList([apiKey, env.OPENROUTER_KEY]);
  logLine('rendering 9 text tasks and 1 G4T VP8L card');
  const tasks = await buildProbeTasks();
  const imageTask = tasks.find((task) => task.carrier === 'image');
  logLine(`image_bytes=${imageTask?.image_bytes ?? 0} geometry=${imageTask?.geometry_id ?? 'none'}`);
  const journal = createJournal(fileURLToPath(JOURNAL_PATH));
  const guard = new DailyBudgetGuard();
  loadBudgetFromJournals(guard, v5JournalPaths());
  const preflightUsd = sumUsd(tasks.map((task) => estimateProbeTaskUsd(task)));
  logLine(`preflight tasks=${tasks.length} max_output_tokens=${PROBE_MAX_OUTPUT_TOKENS} estimated_usd=${preflightUsd}`);
  try {
    // * The ceiling is a gate only. It is not journaled, so the later usage estimate is the only charge.
    assertBudget(guard, preflightUsd);
  } catch (error) {
    if (error instanceof Error && error.message === 'daily_soft_stop_reached') {
      logError('STOP daily_soft_stop_reached');
      logError('STATUS: blocked: daily_soft_stop_reached');
      return 2;
    }
    throw error;
  }
  const submitStarted = Date.now();
  const submitted = await submitBatch({
    apiKey,
    model: DEFAULT_MODEL,
    requests: tasks.map((task) => ({
      key: task.key,
      contents: task.contents,
      generationConfig: task.generationConfig,
    })),
    extraSecrets: secrets,
  });
  const submitMs = Date.now() - submitStarted;
  writeJournal(journal, {
    event: 'submit',
    route: 'direct-batch',
    accepted: submitted.ok,
    http_status: submitted.http_status,
    batch_name: submitted.name,
    display_name: submitted.display_name,
    state: submitted.state,
    url: submitted.url,
    submit_ms: submitMs,
    task_count: tasks.length,
    error_message: submitted.error_message,
    at: Date.now(),
  }, secrets);
  logLine(`submit http=${submitted.http_status ?? 'none'} accepted=${submitted.ok} name=${submitted.name ?? 'none'} state=${submitted.state ?? 'none'} submit_ms=${submitMs}`);
  if (!submitted.ok || submitted.name == null) {
    logError(`error_message=${submitted.diagnostics.error_message ?? submitted.error_message ?? 'none'}`);
    logError(`error_type=${String(submitted.diagnostics.error_type ?? 'none')} error_code=${String(submitted.diagnostics.error_code ?? 'none')}`);
    logError(`raw_provider_error=${submitted.diagnostics.raw_provider_error ?? 'none'}`);
    if (submitted.raw) logError(`error_body=${publicJson(submitted.raw, secrets)}`);
    if (submitted.http_status != null && STOP_SUBMIT_STATUSES.has(submitted.http_status)) {
      logError(`STATUS: blocked: HTTP ${submitted.http_status} ${submitted.diagnostics.error_message ?? submitted.error_message ?? ''}`.trim());
      return 2;
    }
    logError(`STATUS: blocked: submit failed http=${submitted.http_status ?? 'none'} ${submitted.error_message ?? ''}`.trim());
    return 2;
  }
  if (!BATCH_NAME_PATTERN.test(submitted.name)) {
    logError(`STATUS: blocked: unexpected batch name ${submitted.name}`);
    return 2;
  }
  const waited = await waitForBatch({
    apiKey,
    name: submitted.name,
    extraSecrets: secrets,
    startedAt: Date.now(),
    onPoll: (row) => {
      logLine(`poll at=${row.at} http=${row.http_status ?? 'none'} state=${row.state ?? 'none'} done=${row.done} error=${row.error_message ?? 'none'}`);
    },
  });
  const collected = collectBatchResults(waited.raw, tasks, { model: DEFAULT_MODEL });
  const taskByKey = new Map(tasks.map((task) => [task.key, task]));
  let okCount = 0;
  let exactCount = 0;
  let usageCount = 0;
  /** @type {number[]} */
  const priced = [];
  for (const result of collected.results) {
    const task = taskByKey.get(result.key);
    const exact = task ? gradeExact(result.parsed, task.gold) : false;
    if (result.ok) okCount += 1;
    if (exact) exactCount += 1;
    const usagePresent = result.usage.prompt_tokens != null;
    if (usagePresent) usageCount += 1;
    if (typeof result.estimated_usd === 'number') priced.push(result.estimated_usd);
    const record = journalProbeResult(task, result, {
      name: submitted.name,
      state: waited.state,
      turnaround_ms: waited.turnaround_ms,
      http_status: waited.http_status,
      model: DEFAULT_MODEL,
    }, secrets, exact);
    const written = writeJournal(journal, record, secrets);
    // * One charge per task. Poll rows and the summary total are not spend records.
    bookSpend(guard, written);
    const content = typeof written.content === 'string' ? written.content : '';
    logLine([
      result.key,
      `carrier=${task?.carrier ?? 'none'}`,
      `ok=${result.ok}`,
      `exact=${exact}`,
      `usage=${usagePresent}`,
      `prompt=${result.usage.prompt_tokens ?? 'null'}`,
      `candidates=${result.usage.completion_tokens ?? 'null'}`,
      `thoughts=${result.usage.reasoning_tokens ?? 'null'}`,
      `image=${result.usage.image_tokens ?? 'null'}`,
      `cached=${result.usage.cached_tokens ?? 'null'}`,
      `usd=${result.estimated_usd ?? 'null'}`,
      `tier=${result.service_tier ?? 'none'}`,
      `finish=${result.finish_reason ?? 'none'}`,
      `content=${clip(content)}`,
    ].join(' '));
  }
  const totalUsd = sumUsd(priced);
  // * total_estimated_usd is the printed sum. The name is not estimated_usd, so replay does not add it again.
  writeJournal(journal, {
    event: 'summary',
    route: 'direct-batch',
    batch_name: submitted.name,
    accepted: true,
    http_status: submitted.http_status,
    terminal_http_status: waited.http_status,
    final_state: waited.state,
    done: waited.done,
    timed_out: waited.timed_out,
    stopped_http: waited.stopped_http,
    turnaround_ms: waited.turnaround_ms,
    submit_ms: submitMs,
    state_history: waited.history,
    inline_source: collected.inline_source,
    inline_conflict: collected.inline_conflict,
    responses_file: collected.responses_file,
    operation_skeleton: keySkeleton(waited.raw),
    tasks: tasks.length,
    ok_count: okCount,
    exact_count: exactCount,
    usage_present_count: usageCount,
    total_estimated_usd: totalUsd,
    comparison_note: COMPARISON_NOTE,
    at: Date.now(),
  }, secrets);
  logLine(`accepted=true name=${submitted.name}`);
  logLine(`state_history=${waited.history.map((row) => `${row.state ?? 'none'}:${row.http_status ?? 'none'}:done=${row.done}`).join(' -> ')}`);
  logLine(`final_state=${waited.state ?? 'none'} done=${waited.done} timed_out=${waited.timed_out} turnaround_ms=${waited.turnaround_ms}`);
  logLine(`inline_source=${collected.inline_source ?? 'none'} inline_conflict=${collected.inline_conflict} responses_file=${collected.responses_file ?? 'none'}`);
  logLine(`ok=${okCount}/${tasks.length} exact=${exactCount}/${tasks.length} usage_present=${usageCount}/${tasks.length} total_estimated_usd=${totalUsd}`);
  logLine(`comparison: ${COMPARISON_NOTE}`);
  if (waited.timed_out) {
    logError(`STATUS: blocked: batch not terminal within ${DEFAULT_WAIT_TIMEOUT_MS}ms state=${waited.state ?? 'none'}`);
    return 2;
  }
  if (waited.stopped_http != null) {
    logError(`STATUS: blocked: poll HTTP ${waited.stopped_http} ${waited.error_message ?? ''}`.trim());
    return 2;
  }
  logLine('STATUS: complete');
  return 0;
}

/**
 * @param {string[]} argv
 * @returns {'help'|'dry-run'|'probe'}
 */
function parseArgs(argv) {
  /** @type {Set<string>} */
  const flags = new Set();
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') flags.add('help');
    else if (arg === '--dry-run') flags.add('dry-run');
    else if (arg === '--probe') flags.add('probe');
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (flags.has('help') && flags.size > 1) throw new Error('Use --help alone');
  if (flags.has('dry-run') && flags.has('probe')) throw new Error('Use either --dry-run or --probe');
  if (flags.has('help')) return 'help';
  if (flags.has('dry-run')) return 'dry-run';
  if (flags.has('probe')) return 'probe';
  throw new Error('Pass --dry-run, --probe, or --help');
}

/**
 * @returns {void}
 */
function printHelp() {
  logLine([
    'Usage: node batch-v5.mjs --dry-run|--probe|--help',
    '--dry-run  Print the v4 batch JSON. Inline image bytes are replaced with a length marker. No network call.',
    '--probe    Submit 10 synthetic tasks as one batch, wait up to 25 minutes, and append raw-batch-probe.jsonl. Output cap is 10000. The daily guard is checked before submit.',
  ].join('\n'));
}

/**
 * @returns {boolean}
 */
function invokedDirectly() {
  const entry = process.argv[1];
  if (typeof entry !== 'string' || entry.length === 0) return false;
  return import.meta.url === pathToFileURL(entry).href;
}

/**
 * @returns {Promise<number>}
 */
async function main() {
  const mode = parseArgs(process.argv.slice(2));
  if (mode === 'help') {
    printHelp();
    return 0;
  }
  if (mode === 'dry-run') {
    const env = loadResearchEnv();
    const tasks = await buildProbeTasks();
    printDryRun(tasks, 'pxpipe-v5-dry-run', env.GEMINI_API_KEY.length > 0);
    logLine('STATUS: complete');
    return 0;
  }
  return runProbe();
}

if (invokedDirectly()) {
  main().then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    logError(`STATUS: blocked: ${message}`);
    process.exitCode = 1;
  });
}
