/**
 * @fileoverview Redacted HTTP and synthetic-audit diagnostics for v5 research runs.
 * Credential patterns are prefix and delimiter matches. Shannon entropy is not used,
 * so repo paths, GitHub URLs, SHA-256 digests, and Russian prose stay intact.
 */

import { Buffer } from 'node:buffer';

/** @type {number} UTF-16 code-unit cap for archived provider error text. */
export const MAX_ERROR_DIAGNOSTIC_CHARS = 1024;

const REDACTED = '[REDACTED_SECRET]';
const STOP_BATCH_STATUSES = new Set([400, 401, 402, 403, 429]);

/**
 * @typedef {object} RateLimitSnapshot
 * @property {string|null} limit
 * @property {string|null} remaining
 * @property {string|null} reset
 */

/**
 * @typedef {object} ErrorDiagnostics
 * @property {number|null} http_status
 * @property {unknown} error_code
 * @property {unknown} error_type
 * @property {unknown} limit_source
 * @property {unknown} provider_name
 * @property {string|null} error_message
 * @property {string|null} raw_provider_error
 * @property {unknown} prompt_block_reason
 * @property {string|null} retry_after
 * @property {RateLimitSnapshot} rate_limit
 * @property {boolean} should_stop_batch
 */

/**
 * @typedef {object} SyntheticAuditRecord
 * @property {true} synthetic_confirmed
 * @property {string|null} raw_answer
 * @property {string|null} reasoning_summary
 * @property {number} raw_answer_bytes
 */

const CREDENTIAL_PATTERNS = [
  { expression: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, replacement: REDACTED },
  { expression: /Authorization:\s*Bearer\s+\S+/gi, replacement: REDACTED },
  { expression: /Bearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, replacement: REDACTED },
  { expression: /x-goog-api-key\s*[:=]\s*\S+/gi, replacement: REDACTED },
  { expression: /sk-or-v1-[A-Za-z0-9_-]{16,}/g, replacement: REDACTED },
  { expression: /sk-[A-Za-z0-9_-]{20,}/g, replacement: REDACTED },
  { expression: /AIza[0-9A-Za-z_-]{20,}/g, replacement: REDACTED },
  { expression: /gh[pousr]_[A-Za-z0-9]{20,}/g, replacement: REDACTED },
  { expression: /github_pat_[A-Za-z0-9_]{20,}/g, replacement: REDACTED },
  { expression: /AKIA[0-9A-Z]{16}/g, replacement: REDACTED },
  { expression: /([?&](?:key|api_key|token|access_token)=)[^&#\s]+/gi, replacement: `$1${REDACTED}` },
  // * A quote inside serialized JSON keeps the same escaping depth around the key and its value.
  // * An escaped character inside that value has one additional backslash at the original depth.
  {
    expression: /(?<!\\)(?<quote>(?<esc>\\*)")(?<key>user_id|account_id|project_id|project_number)\k<quote>(?<sep>\s*:\s*)\k<quote>(?:[^"\\]|\k<esc>\\(?:\k<esc>["\\]|[^"\\]))*\k<quote>/gi,
    replacement: '$<quote>$<key>$<quote>$<sep>$<quote>[REDACTED_SECRET]$<quote>',
  },
  {
    expression: /(?<!\\)(?<quote>\\*")(?<key>user_id|account_id|project_id|project_number)\k<quote>(?<sep>\s*:\s*)-?\d+/gi,
    replacement: '$<quote>$<key>$<quote>$<sep>$<quote>[REDACTED_SECRET]$<quote>',
  },
  { expression: /\b((?:user_id|account_id|project_id|project_number)\s*[:=]\s*)(?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+(?:[.@/:][A-Za-z0-9_-]+)*)/gi, replacement: '$1[REDACTED_SECRET]' },
  // * Match resource names at their root or in provider URLs, keeping ordinary filesystem paths intact.
  {
    expression: /(?<prefix>(?<![\w./\\-])|(?<![\w./\\:-])\/|(?:\.googleapis\.com|openrouter\.ai|\/v\d+(?:(?:alpha|beta)\d*)?)\/)(?<resource>(?:projects|users|accounts)\\*\/[A-Za-z0-9_-]+(?:\\*\/[A-Za-z0-9_-]+)*)(?![\w-]|\.\w)/g,
    replacement: (_match, prefix, resource) => prefix + resource.replace(/\b(?:projects|users|accounts)\\*\/[A-Za-z0-9_-]+/g, REDACTED),
  },
];

/**
 * @param {unknown} extraSecrets
 * @returns {string[]}
 */
function secretList(extraSecrets) {
  if (!Array.isArray(extraSecrets)) {
    throw new TypeError('extraSecrets must be an array');
  }
  return extraSecrets
    .filter((secret) => typeof secret === 'string' && secret.length >= 6)
    .slice()
    .sort((left, right) => right.length - left.length);
}

/**
 * @param {string} text
 * @param {string[]} secrets
 * @returns {string}
 */
function replaceExactSecrets(text, secrets) {
  let redacted = text;
  for (const secret of secrets) {
    if (!redacted.includes(secret)) continue;
    redacted = redacted.split(secret).join(REDACTED);
  }
  return redacted;
}

/**
 * @param {string} text
 * @returns {string}
 */
function applyCredentialPatterns(text) {
  let redacted = text;
  for (const pattern of CREDENTIAL_PATTERNS) {
    pattern.expression.lastIndex = 0;
    redacted = redacted.replace(pattern.expression, pattern.replacement);
  }
  return redacted;
}

/**
 * Redacts known credentials. `null` and `undefined` stay `null`.
 * Exact `extraSecrets` entries of length 6 or more are replaced first.
 * Paths, URLs, hex digests, and Russian text are not scored or rewritten.
 * @param {unknown} input
 * @param {string[]} [extraSecrets]
 * @returns {string|null}
 */
export function redactSecrets(input, extraSecrets = []) {
  if (input == null) return null;
  const secrets = secretList(extraSecrets);
  const text = typeof input === 'string' ? input : String(input);
  return applyCredentialPatterns(replaceExactSecrets(text, secrets));
}

/**
 * @param {string|null} text
 * @param {number} maxChars
 * @returns {string|null}
 */
function clipDiagnostic(text, maxChars) {
  if (text == null) return null;
  return text.length > maxChars ? text.slice(0, maxChars) : text;
}

/**
 * @param {unknown} value
 * @param {string[]} extraSecrets
 * @returns {unknown}
 */
function redactIdentifier(value, extraSecrets) {
  if (value == null) return null;
  if (typeof value === 'string') return redactSecrets(value, extraSecrets);
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'object') {
    try {
      return redactSecrets(JSON.stringify(value), extraSecrets);
    } catch {
      return null;
    }
  }
  return redactSecrets(String(value), extraSecrets);
}

/**
 * @param {unknown} value
 * @param {string[]} extraSecrets
 * @param {number} maxChars
 * @returns {string|null}
 */
function redactText(value, extraSecrets, maxChars) {
  if (value == null) return null;
  let text;
  if (typeof value === 'string') {
    text = value;
  } else if (typeof value === 'number' || typeof value === 'boolean') {
    text = String(value);
  } else if (typeof value === 'object') {
    try {
      text = JSON.stringify(value);
    } catch {
      return null;
    }
  } else {
    text = String(value);
  }
  return clipDiagnostic(redactSecrets(text, extraSecrets), maxChars);
}

/**
 * @param {unknown} headers
 * @param {string} name
 * @returns {unknown}
 */
function lookupHeader(headers, name) {
  if (headers == null) return null;
  if (typeof headers === 'object' && typeof /** @type {{ get?: unknown }} */ (headers).get === 'function') {
    const reader = /** @type {{ get: (headerName: string) => unknown }} */ (headers);
    const direct = reader.get(name);
    if (direct != null && direct !== '') return direct;
    const lower = name.toLowerCase();
    if (lower !== name) {
      const fallback = reader.get(lower);
      if (fallback != null && fallback !== '') return fallback;
    }
    return null;
  }
  if (typeof headers !== 'object') return null;
  const target = name.toLowerCase();
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === target);
  return entry ? entry[1] : null;
}

/**
 * @param {unknown} value
 * @param {string[]} extraSecrets
 * @returns {string|null}
 */
function headerText(value, extraSecrets) {
  const flat = Array.isArray(value)
    ? value.filter((item) => item != null && item !== '').map((item) => String(item)).join(', ')
    : value;
  if (flat == null || flat === '') return null;
  const text = typeof flat === 'string' ? flat : String(flat);
  if (text.length === 0) return null;
  return redactSecrets(text, extraSecrets);
}

/**
 * @param {unknown} response
 * @returns {number|null}
 */
function httpStatus(response) {
  const status = response && typeof response === 'object'
    ? /** @type {{ status?: unknown }} */ (response).status
    : null;
  return typeof status === 'number' && Number.isInteger(status) ? status : null;
}

/**
 * @param {unknown} payload
 * @returns {unknown}
 */
function providerRaw(payload) {
  const error = payload && typeof payload === 'object'
    ? /** @type {{ error?: { metadata?: { raw?: unknown }, details?: unknown } }} */ (payload).error
    : null;
  const raw = error?.metadata?.raw;
  const blank = typeof raw === 'string' && raw.trim().length === 0;
  if (raw != null && !blank) return raw;
  const details = error?.details;
  if (details != null && !(typeof details === 'string' && details.trim().length === 0)) return details;
  return typeof raw === 'string' ? raw : null;
}

/**
 * Safe diagnostic snapshot for any HTTP response, including 4xx and 5xx.
 * `should_stop_batch` is true for 400, 401, 402, 403, and 429.
 * @param {unknown} response
 * @param {unknown} payload
 * @param {{ extraSecrets?: string[], maxChars?: number }} [options]
 * @returns {ErrorDiagnostics}
 */
export function extractErrorDiagnostics(response, payload, options = {}) {
  const source = options ?? {};
  const extraSecrets = source.extraSecrets ?? [];
  // * Reject a non-array secret list before a null payload can skip redaction.
  secretList(extraSecrets);
  const maxChars = source.maxChars ?? MAX_ERROR_DIAGNOSTIC_CHARS;
  if (!Number.isSafeInteger(maxChars) || maxChars < 0) {
    throw new TypeError('maxChars must be a non-negative safe integer');
  }

  const body = payload && typeof payload === 'object'
    ? /** @type {{ error?: { code?: unknown, message?: unknown, type?: unknown, status?: unknown, metadata?: { error_type?: unknown, limit_source?: unknown, provider_name?: unknown } }, choices?: { error?: { code?: unknown, message?: unknown } }[], promptFeedback?: { blockReason?: unknown } }} */ (payload)
    : {};
  const choiceError = body.choices?.[0]?.error;
  const headers = response && typeof response === 'object'
    ? /** @type {{ headers?: unknown }} */ (response).headers
    : null;
  const status = httpStatus(response);

  return {
    http_status: status,
    error_code: redactIdentifier(body.error?.code ?? choiceError?.code ?? null, extraSecrets),
    error_type: redactIdentifier(
      body.error?.metadata?.error_type ?? body.error?.type ?? body.error?.status ?? null,
      extraSecrets,
    ),
    limit_source: redactIdentifier(body.error?.metadata?.limit_source ?? null, extraSecrets),
    provider_name: redactIdentifier(body.error?.metadata?.provider_name ?? null, extraSecrets),
    error_message: redactText(body.error?.message ?? choiceError?.message ?? null, extraSecrets, maxChars),
    raw_provider_error: redactText(providerRaw(payload), extraSecrets, maxChars),
    prompt_block_reason: redactIdentifier(body.promptFeedback?.blockReason ?? null, extraSecrets),
    retry_after: headerText(lookupHeader(headers, 'Retry-After'), extraSecrets),
    rate_limit: {
      limit: headerText(lookupHeader(headers, 'X-RateLimit-Limit'), extraSecrets),
      remaining: headerText(lookupHeader(headers, 'X-RateLimit-Remaining'), extraSecrets),
      reset: headerText(lookupHeader(headers, 'X-RateLimit-Reset'), extraSecrets),
    },
    should_stop_batch: status != null && STOP_BATCH_STATUSES.has(status),
  };
}

/**
 * Archives a full synthetic model answer. Real user media, production text, and PII stay under STOP
 * until the Architect clears them; this function only checks the explicit synthetic flag.
 * Byte length is the original UTF-8 size, measured before redaction.
 * @param {{ rawAnswer?: unknown, reasoningSummary?: unknown, syntheticConfirmed?: unknown, extraSecrets?: string[] }} [options]
 * @returns {SyntheticAuditRecord}
 */
export function buildSyntheticAuditRecord(options = {}) {
  const source = options ?? {};
  if (source.syntheticConfirmed !== true) {
    throw new Error('STOP_GUARD: raw answer archival requires explicit syntheticConfirmed === true');
  }
  const extraSecrets = source.extraSecrets ?? [];
  // * Reject a non-array secret list before a null answer can skip redaction.
  secretList(extraSecrets);
  const { rawAnswer, reasoningSummary = null } = source;
  return {
    synthetic_confirmed: true,
    raw_answer: rawAnswer == null ? null : redactSecrets(String(rawAnswer), extraSecrets),
    reasoning_summary: reasoningSummary == null ? null : redactSecrets(String(reasoningSummary), extraSecrets),
    raw_answer_bytes: rawAnswer == null ? 0 : Buffer.byteLength(String(rawAnswer), 'utf8'),
  };
}
