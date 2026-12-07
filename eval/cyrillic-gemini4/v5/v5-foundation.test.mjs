import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { parseModelJson, stripMarkdownFences } from './json-parse.mjs';
import {
  MAX_ERROR_DIAGNOSTIC_CHARS,
  buildSyntheticAuditRecord,
  extractErrorDiagnostics,
  redactSecrets,
} from './diagnostics.mjs';
import {
  DAILY_SOFT_STOP_USD,
  DEFAULT_CODEC,
  DEFAULT_MAX_TOKENS,
  DEFAULT_SERVICE_TIER,
  DailyBudgetGuard,
  GEMINI4_DEFAULT_RATES_PER_M,
  GEMINI4_FLEX_RATES_PER_M,
  W64_RESERVED_USD,
  estimateDirectCostUsd,
  utcDayKey,
} from './budget-v5.mjs';

const REDACTED = '[REDACTED_SECRET]';
const HYDROGEN = 'google/gemini-4-hydrogen';
const NEON = 'google/gemini-4-neon';
const NOW_MS = Date.parse('2026-12-07T12:00:00Z');
const OPENROUTER_SECRET = 'sk-or-v1-0123456789abcdef';
const GOOGLE_SECRET = 'AIza01234567890123456789';

describe('1. json-parse strict bare and fenced separation', () => {
  it('parses BOM-plus-whitespace bare JSON without classifying it as fenced', () => {
    expect(parseModelJson('\uFEFF  {"ok":true,"n":0}  ')).toEqual({
      ok: true,
      strictBare: true,
      fenced: false,
      hadSurroundingProse: false,
      value: { ok: true, n: 0 },
      extracted: '{"ok":true,"n":0}',
      error: null,
    });
  });

  it('keeps fence text inside a valid bare JSON string on the strictBare path', () => {
    const value = '```json\n{"a":1}\n```';
    const result = parseModelJson(JSON.stringify(value));

    expect(result).toEqual({
      ok: true,
      strictBare: true,
      fenced: false,
      hadSurroundingProse: false,
      value,
      extracted: JSON.stringify(value),
      error: null,
    });
  });

  it.each([
    { name: 'lower-case json tag', raw: '```json\n{"a":1}\n```', value: { a: 1 } },
    { name: 'upper-case tag and CRLF', raw: '```JSON\r\n{"a":1}\r\n```', value: { a: 1 } },
    { name: 'untagged array', raw: '```\n[1,2]\n```', value: [1, 2] },
  ])('accepts a pure fence with $name', ({ raw, value }) => {
    expect(parseModelJson(raw)).toMatchObject({
      ok: true,
      strictBare: false,
      fenced: true,
      hadSurroundingProse: false,
      value,
      error: null,
    });
  });

  it('marks Russian prose around one valid fence without losing its value', () => {
    const result = parseModelJson('Вот результат:\n```json\n{"ответ":1}\n```\nПроверь, пожалуйста.');

    expect(result).toMatchObject({
      ok: true,
      strictBare: false,
      fenced: true,
      hadSurroundingProse: true,
      value: { ответ: 1 },
      extracted: '{"ответ":1}',
      error: null,
    });
  });
});

describe('2. json-parse multiple fences, nested backticks, and inline scalars', () => {
  it.each([
    { name: 'null', source: 'null', value: null },
    { name: 'false', source: 'false', value: false },
    { name: 'zero', source: '0', value: 0 },
    { name: 'object', source: '{"a":1}', value: { a: 1 } },
  ])('selects strictly the first valid $name fence', ({ source, value }) => {
    const raw = `\`\`\`json\n${source}\n\`\`\`\nмежду блоками\n\`\`\`json\n{"b":2}\n\`\`\``;
    const result = parseModelJson(raw);

    expect(result).toEqual({
      ok: true,
      strictBare: false,
      fenced: true,
      hadSurroundingProse: true,
      value,
      extracted: source,
      error: null,
    });
  });

  it('rejects multiple fences when the first is invalid instead of falling back to the second', () => {
    const raw = '```js\nconst answer = 1;\n```\n```json\n{"b":2}\n```';

    expect(parseModelJson(raw)).toEqual({
      ok: false,
      strictBare: false,
      fenced: false,
      hadSurroundingProse: false,
      value: null,
      extracted: null,
      error: 'json_parse_failed',
    });
  });

  it('preserves nested backticks and escaped newlines in a single-line JSON string', () => {
    const result = parseModelJson('```json {"snippet":"```js\\n1```"}```');

    expect(result).toMatchObject({
      ok: true,
      strictBare: false,
      fenced: true,
      value: { snippet: '```js\n1```' },
      extracted: '{"snippet":"```js\\n1```"}',
      error: null,
    });
  });

  it('preserves nested backticks and escaped newlines in a multiline fence', () => {
    const result = parseModelJson('```json\n{"patch":"```diff\\n+1\\n```"}\n```');

    expect(result).toMatchObject({
      ok: true,
      strictBare: false,
      fenced: true,
      hadSurroundingProse: false,
      value: { patch: '```diff\n+1\n```' },
      extracted: '{"patch":"```diff\\n+1\\n```"}',
      error: null,
    });
  });

  // * F2: an untagged inline scalar must not be consumed as a fence language tag.
  it.each([
    { source: 'true', value: true },
    { source: 'false', value: false },
    { source: 'null', value: null },
    { source: '42', value: 42 },
    { source: '-1', value: -1 },
    { source: '3.14', value: 3.14 },
  ])('[TDD F2] parses untagged inline scalar $source', ({ source, value }) => {
    expect(parseModelJson(`\`\`\`${source}\`\`\``)).toEqual({
      ok: true,
      strictBare: false,
      fenced: true,
      hadSurroundingProse: false,
      value,
      extracted: source,
      error: null,
    });
  });

  it('Probing Zone 1: parses the first closed fence when a later fence is unclosed', () => {
    const raw = '```json\n{"first":true}\n```\n```json\n{"unclosed":true}';
    const result = parseModelJson(raw);

    expect(result).toEqual({
      ok: true,
      strictBare: false,
      fenced: true,
      hadSurroundingProse: true,
      value: { first: true },
      extracted: '{"first":true}',
      error: null,
    });
  });

  it('Probing Zone 1: rejects ambiguous single-line double fences instead of returning the second value', () => {
    const result = parseModelJson('```json {"a":1}``` / ```json {"b":2}```');

    expect(result).toMatchObject({
      ok: false,
      strictBare: false,
      value: null,
      extracted: null,
      error: 'json_parse_failed',
    });
    expect(result.value).not.toEqual({ b: 2 });
  });

  it('Probing Zone 1: does not recursively parse a json marker inside a markdown fence', () => {
    const raw = '```markdown\n```json\n{"a":1}\n```\n```';
    const result = parseModelJson(raw);

    expect(result).toMatchObject({
      ok: false,
      strictBare: false,
      value: null,
      extracted: null,
      error: 'json_parse_failed',
    });
  });

  it('Probing Zone 1: normalizes whitespace-then-BOM before strict bare parsing', () => {
    expect(parseModelJson(' \t\uFEFF {"ok":true} \n')).toEqual({
      ok: true,
      strictBare: true,
      fenced: false,
      hadSurroundingProse: false,
      value: { ok: true },
      extracted: '{"ok":true}',
      error: null,
    });
  });
});

describe('3. json-parse invalid and empty inputs', () => {
  it.each([
    { name: 'null', raw: null },
    { name: 'undefined', raw: undefined },
    { name: 'number', raw: 123 },
    { name: 'object', raw: {} },
    { name: 'empty string', raw: '' },
    { name: 'whitespace', raw: '   \n\t ' },
    { name: 'BOM-only', raw: '\uFEFF\uFEFF  ' },
  ])('returns empty_or_non_string for $name', ({ raw }) => {
    expect(parseModelJson(raw)).toEqual({
      ok: false,
      strictBare: false,
      fenced: false,
      hadSurroundingProse: false,
      value: null,
      extracted: null,
      error: 'empty_or_non_string',
    });
  });

  it('retains fence and prose classification for invalid fenced JSON', () => {
    const raw = 'Ответ:\n```json\n{"a":\n```\nКонец';

    expect(parseModelJson(raw)).toEqual({
      ok: false,
      strictBare: false,
      fenced: true,
      hadSurroundingProse: true,
      value: null,
      extracted: null,
      error: 'json_parse_failed',
    });
  });

  it.each([123, null])('stripMarkdownFences rejects non-string input %s with TypeError', (raw) => {
    expect(() => stripMarkdownFences(raw)).toThrow(TypeError);
  });
});

describe('4. diagnostics targeted secret redaction', () => {
  it.each([
    {
      name: 'PEM private key',
      secret: '-----BEGIN PRIVATE KEY-----\nsynthetic-private-key-material\n-----END PRIVATE KEY-----',
    },
    { name: 'Authorization Bearer', secret: 'Authorization: Bearer synthetic-authorization-token' },
    { name: 'bare Bearer token', secret: 'Bearer abcdef123456' },
    { name: 'x-goog-api-key colon', secret: 'x-goog-api-key: synthetic-google-key' },
    { name: 'x-goog-api-key equals', secret: 'x-goog-api-key=synthetic-google-key' },
    { name: 'OpenRouter key', secret: OPENROUTER_SECRET },
    { name: 'generic sk key', secret: 'sk-01234567890123456789' },
    { name: 'Google API key', secret: GOOGLE_SECRET },
    { name: 'GitHub personal access token', secret: 'ghp_01234567890123456789' },
    { name: 'fine-grained GitHub token', secret: 'github_pat_01234567890123456789' },
    { name: 'AWS access key', secret: 'AKIA0123456789ABCDEF' },
  ])('redacts $name without retaining credential text', ({ secret }) => {
    expect(redactSecrets(secret)).toBe(REDACTED);
  });

  it.each([
    {
      name: 'key with following parameter',
      input: `https://example.test/v1/generate?key=${GOOGLE_SECRET}&alt=sse`,
      expected: `https://example.test/v1/generate?key=${REDACTED}&alt=sse`,
    },
    {
      name: 'api_key with fragment',
      input: 'https://example.test/path?alt=sse&api_key=secret-value#frag',
      expected: `https://example.test/path?alt=sse&api_key=${REDACTED}#frag`,
    },
    {
      name: 'token between ordinary parameters',
      input: 'https://example.test/path?x=1&token=secret-token&alt=sse',
      expected: `https://example.test/path?x=1&token=${REDACTED}&alt=sse`,
    },
    {
      name: 'access_token with fragment',
      input: 'https://example.test/path?x=1&access_token=secret-token#section',
      expected: `https://example.test/path?x=1&access_token=${REDACTED}#section`,
    },
  ])('redacts only the URL credential value for $name', ({ input, expected }) => {
    expect(redactSecrets(input)).toBe(expected);
  });

  it.each([
    'eval/cyrillic-gemini4/v5/diagnostics.mjs',
    'https://github.com/org/pxpipe/blob/main/src/core/proxy.ts',
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    'Ответ Сани: 42 рубля, сумма 1 234,56 ₽; текст остаётся без изменений.',
  ])('keeps a non-secret repository or Russian string byte-identical: %s', (input) => {
    expect(redactSecrets(input)).toBe(input);
  });

  it('redacts overlapping extraSecrets longest-first without leaking a suffix', () => {
    const result = redactSecrets('secret123456', ['secret12', 'secret123456']);

    expect(result).toBe(REDACTED);
    expect(result).not.toContain('3456');
  });

  it('treats regex metacharacters in extraSecrets literally', () => {
    expect(redactSecrets('before sec$1+a.*(b)[c] after', ['sec$1+a.*(b)[c]']))
      .toBe(`before ${REDACTED} after`);
  });

  it('ignores exact extraSecrets shorter than six characters', () => {
    expect(redactSecrets('12345', ['12345'])).toBe('12345');
  });

  it.each([null, undefined])('maps nullish redaction input %s to null', (input) => {
    expect(redactSecrets(input)).toBeNull();
  });
});

describe('5. diagnostics provider error snapshots', () => {
  it('retains redacted OpenRouter 403 diagnostics with Fetch Headers', () => {
    const payload = {
      error: {
        code: 403,
        message: `provider-message-start ${OPENROUTER_SECRET} provider-message-end`,
        metadata: {
          error_type: 'upstream_error',
          limit_source: 'provider',
          provider_name: 'Synthetic Provider',
          raw: { detail: 'raw-detail-marker', credential: OPENROUTER_SECRET },
        },
      },
    };
    const response = {
      status: 403,
      headers: new Headers({
        'Retry-After': '10',
        'X-RateLimit-Limit': '100',
        'X-RateLimit-Remaining': '0',
        'X-RateLimit-Reset': '1700000000',
      }),
    };

    const result = extractErrorDiagnostics(response, payload);

    expect(result).toEqual({
      http_status: 403,
      error_code: 403,
      error_type: 'upstream_error',
      limit_source: 'provider',
      provider_name: 'Synthetic Provider',
      error_message: `provider-message-start ${REDACTED} provider-message-end`,
      raw_provider_error: `{"detail":"raw-detail-marker","credential":"${REDACTED}"}`,
      prompt_block_reason: null,
      retry_after: '10',
      rate_limit: { limit: '100', remaining: '0', reset: '1700000000' },
      should_stop_batch: true,
    });
  });

  it('reads mixed-case plain-object headers and normalizes header arrays on a 429', () => {
    const result = extractErrorDiagnostics(
      {
        status: 429,
        headers: {
          'rEtRy-AfTeR': ['10', '20'],
          'x-ratelimit-limit': '100',
          'x-ratelimit-remaining': ['', null],
          'X-RateLimit-Reset': 1700000000,
        },
      },
      {
        error: {
          code: 429,
          message: 'rate-limit-message-marker',
          metadata: {
            error_type: 'rate_limit',
            limit_source: 'account',
            provider_name: 'Synthetic Provider',
            raw: 'raw-rate-limit-marker',
          },
        },
      },
    );

    expect(result).toMatchObject({
      http_status: 429,
      error_code: 429,
      error_type: 'rate_limit',
      limit_source: 'account',
      provider_name: 'Synthetic Provider',
      error_message: 'rate-limit-message-marker',
      raw_provider_error: 'raw-rate-limit-marker',
      retry_after: '10, 20',
      rate_limit: { limit: '100', remaining: null, reset: '1700000000' },
      should_stop_batch: true,
    });
  });

  it('normalizes a numeric Retry-After header and an empty header array to their documented values', () => {
    const result = extractErrorDiagnostics(
      { status: 503, headers: { 'Retry-After': 120, 'X-RateLimit-Remaining': ['', null] } },
      null,
    );

    expect(result.retry_after).toBe('120');
    expect(result.rate_limit.remaining).toBeNull();
    expect(result.should_stop_batch).toBe(false);
  });

  it('uses choices[0].error and promptFeedback fallbacks', () => {
    const result = extractErrorDiagnostics(
      { status: 400 },
      {
        choices: [{ error: { code: 'choice-code-marker', message: 'choice-message-marker' } }],
        promptFeedback: { blockReason: 'SAFETY' },
      },
    );

    expect(result).toMatchObject({
      error_code: 'choice-code-marker',
      error_message: 'choice-message-marker',
      prompt_block_reason: 'SAFETY',
    });
  });

  it.each([
    { name: 'blank raw', raw: '  \n', details: { reason: 'details-marker' }, expected: '{"reason":"details-marker"}' },
    { name: 'missing raw', details: 'details-marker', expected: 'details-marker' },
  ])('uses error.details when metadata.raw is $name', ({ raw, details, expected }) => {
    const result = extractErrorDiagnostics(
      { status: 500 },
      { error: { details, metadata: { raw } } },
    );

    expect(result.raw_provider_error).toBe(expected);
  });

  it.each([
    { name: 'type before status', error: { type: 'type-marker', status: 'status-marker' }, expected: 'type-marker' },
    { name: 'status alone', error: { status: 'status-marker' }, expected: 'status-marker' },
  ])('derives error_type from error.$name', ({ error, expected }) => {
    expect(extractErrorDiagnostics({ status: 500 }, { error }).error_type).toBe(expected);
  });

  it('returns null for circular and BigInt-containing raw values and identifiers without throwing', () => {
    const circular = {};
    circular.self = circular;

    for (const value of [circular, { nested: 1n }]) {
      const rawResult = extractErrorDiagnostics(
        { status: 500 },
        { error: { metadata: { raw: value } } },
      );
      const codeResult = extractErrorDiagnostics({ status: 500 }, { error: { code: value } });

      expect(rawResult.raw_provider_error).toBeNull();
      expect(codeResult.error_code).toBeNull();
    }
  });

  it.each([400, 401, 402, 403, 429])('sets should_stop_batch for HTTP %s', (status) => {
    expect(extractErrorDiagnostics({ status }, null).should_stop_batch).toBe(true);
  });

  it.each([200, 404, 408, 500, 502, 503, null])('does not stop a batch for HTTP %s', (status) => {
    expect(extractErrorDiagnostics({ status }, null).should_stop_batch).toBe(false);
  });

  it.each([-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY])('rejects invalid maxChars %s with TypeError', (maxChars) => {
    expect(() => extractErrorDiagnostics(null, null, { maxChars })).toThrow(TypeError);
  });

  it.each([
    { name: 'Google credential', secret: GOOGLE_SECRET, extraSecrets: [] },
    { name: 'OpenRouter credential', secret: OPENROUTER_SECRET, extraSecrets: [] },
    { name: 'exact extra secret', secret: 'synthetic-extra-secret', extraSecrets: ['synthetic-extra-secret'] },
  ])('Probing Zone 2: redacts a $name crossing maxChars before clipping', ({ secret, extraSecrets }) => {
    const maxChars = 48;
    const prefix = 'p'.repeat(maxChars - 6);
    const text = `${prefix}${secret} trailing`;
    const result = extractErrorDiagnostics(
      { status: 500 },
      { error: { message: text, metadata: { raw: text } } },
      { extraSecrets, maxChars },
    );
    const expected = `${prefix}${REDACTED.slice(0, 6)}`;

    for (const field of [result.error_message, result.raw_provider_error]) {
      expect(field).toBe(expected);
      expect(field).not.toContain(secret);
      expect(field).not.toContain(secret.slice(0, 6));
    }
  });

  it('[TDD F4.2] validates extractErrorDiagnostics extraSecrets eagerly with a null payload', () => {
    expect(() => extractErrorDiagnostics(null, null, { extraSecrets: 'bad' })).toThrow(TypeError);
  });

  it('[TDD F4.2] validates synthetic-audit extraSecrets eagerly with a null rawAnswer', () => {
    expect(() => buildSyntheticAuditRecord({
      syntheticConfirmed: true,
      rawAnswer: null,
      extraSecrets: 'bad',
    })).toThrow(TypeError);
  });
});

describe('6. diagnostics synthetic audit STOP_GUARD and UTF-8 accounting', () => {
  it('requires an explicit synthetic flag when options are omitted or null', () => {
    for (const attempt of [() => buildSyntheticAuditRecord(), () => buildSyntheticAuditRecord(null)]) {
      expect(attempt).toThrowError(Error);
      expect(attempt).toThrow(/STOP_GUARD/);
    }
  });

  it.each([null, false, 1, 'true', {}])('rejects syntheticConfirmed %s with STOP_GUARD', (syntheticConfirmed) => {
    const attempt = () => buildSyntheticAuditRecord({ syntheticConfirmed, rawAnswer: 'synthetic' });

    expect(attempt).toThrowError(Error);
    expect(attempt).toThrow(/STOP_GUARD/);
  });

  it('redacts Cyrillic synthetic answers while counting original UTF-8 bytes', () => {
    const rawAnswer = `Ответ Сани: ${OPENROUTER_SECRET}`;
    const reasoningSummary = `Резюме Сани: ${OPENROUTER_SECRET}`;
    const result = buildSyntheticAuditRecord({
      syntheticConfirmed: true,
      rawAnswer,
      reasoningSummary,
    });

    expect(result).toEqual({
      synthetic_confirmed: true,
      raw_answer: `Ответ Сани: ${REDACTED}`,
      reasoning_summary: `Резюме Сани: ${REDACTED}`,
      raw_answer_bytes: Buffer.byteLength(rawAnswer, 'utf8'),
    });
    expect(result.raw_answer_bytes).toBeGreaterThan(rawAnswer.length);
  });

  it('does not truncate a long synthetic raw answer at the diagnostic cap', () => {
    const rawAnswer = `Начало\n${'я'.repeat(MAX_ERROR_DIAGNOSTIC_CHARS + 1)}\nКонец`;
    const result = buildSyntheticAuditRecord({ syntheticConfirmed: true, rawAnswer });

    expect(rawAnswer.length).toBeGreaterThan(MAX_ERROR_DIAGNOSTIC_CHARS);
    expect(result.raw_answer).toBe(rawAnswer);
    expect(result.raw_answer_bytes).toBe(Buffer.byteLength(rawAnswer, 'utf8'));
  });
});

describe('7. budget constants and rate-card immutability', () => {
  it('exposes the Architect-approved daily valve and generation defaults', () => {
    expect({
      DAILY_SOFT_STOP_USD,
      W64_RESERVED_USD,
      DEFAULT_MAX_TOKENS,
      DEFAULT_SERVICE_TIER,
      DEFAULT_CODEC,
    }).toEqual({
      DAILY_SOFT_STOP_USD: 40,
      W64_RESERVED_USD: 0.3,
      DEFAULT_MAX_TOKENS: 10_000,
      DEFAULT_SERVICE_TIER: 'flex',
      DEFAULT_CODEC: 'webplossless',
    });
  });

  it('freezes both public rate tables and every nested model rate object', () => {
    for (const table of [GEMINI4_FLEX_RATES_PER_M, GEMINI4_DEFAULT_RATES_PER_M]) {
      expect(Object.isFrozen(table)).toBe(true);
      expect(Object.isFrozen(table[HYDROGEN])).toBe(true);
      expect(Object.isFrozen(table[NEON])).toBe(true);
      expect(() => {
        table[HYDROGEN] = null;
      }).toThrow(TypeError);
      expect(() => {
        table[HYDROGEN].input = 999;
      }).toThrow(TypeError);
    }
  });
});

describe('8. budget independent Direct and Batch cost oracles', () => {
  it('uses published Hydrogen Standard pricing when tier is omitted and Flex only when explicit', () => {
    const quote = { model: HYDROGEN, promptTokens: 1_000_000, cachedTokens: 0, outputTokens: 0 };

    // * Published rates: 1M Standard inputs cost $1.50; 1M Flex inputs cost $0.75.
    expect(estimateDirectCostUsd(quote)).toBe(1.5);
    expect(estimateDirectCostUsd({ ...quote, tier: 'flex' })).toBe(0.75);
  });

  it('matches independent mixed-token Hydrogen Flex arithmetic', () => {
    // * 619 * $0.75/M + 4000 * $0.0375/M + 1000 * $3.75/M = $0.00436425.
    expect(estimateDirectCostUsd({
      model: HYDROGEN,
      tier: 'flex',
      promptTokens: 4619,
      cachedTokens: 4000,
      outputTokens: 1000,
    })).toBe(0.00436425);
  });

  it('matches independent mixed-token Neon Standard arithmetic', () => {
    // * 500000 * $3/M + 500000 * $0.15/M + 100000 * $15/M = $3.075.
    expect(estimateDirectCostUsd({
      model: NEON,
      tier: 'default',
      promptTokens: 1_000_000,
      cachedTokens: 500_000,
      outputTokens: 100_000,
    })).toBe(3.075);
  });

  it('applies exactly half the default card for Batch on either tier without stacking discounts', () => {
    const quote = {
      model: NEON,
      promptTokens: 1_000_000,
      cachedTokens: 500_000,
      outputTokens: 100_000,
      batchDiscount: true,
    };

    // * The independent $3.075 Standard estimate becomes $1.5375 at the published 50% Batch rate.
    expect(estimateDirectCostUsd({ ...quote, tier: 'default' })).toBe(1.5375);
    expect(estimateDirectCostUsd({ ...quote, tier: 'flex' })).toBe(1.5375);
  });

  it('prices one minimal Hydrogen Batch cached token from the published cache-read rate', () => {
    // * $0.075/M cache reads * 0.5 Batch / 1M = $0.0000000375.
    expect(estimateDirectCostUsd({
      model: HYDROGEN,
      promptTokens: 1,
      cachedTokens: 1,
      outputTokens: 0,
      batchDiscount: true,
    })).toBe(3.75e-8);
  });

  it.each([
    { name: 'legacy standard tier', quote: { tier: 'standard' } },
    { name: 'inherited toString model', quote: { model: 'toString' } },
    { name: 'prototype model', quote: { model: '__proto__' } },
  ])('rejects $name instead of selecting an inherited or legacy rate', ({ quote }) => {
    expect(() => estimateDirectCostUsd({
      model: HYDROGEN,
      promptTokens: 10,
      cachedTokens: 2,
      outputTokens: 3,
      ...quote,
    })).toThrow(Error);
  });

  it('rejects cachedTokens above promptTokens with RangeError', () => {
    expect(() => estimateDirectCostUsd({
      model: HYDROGEN,
      promptTokens: 10,
      cachedTokens: 11,
      outputTokens: 0,
    })).toThrow(RangeError);
  });

  it.each([
    ['promptTokens', -1],
    ['cachedTokens', -1],
    ['outputTokens', -1],
    ['promptTokens', 1.5],
    ['cachedTokens', 1.5],
    ['outputTokens', 1.5],
    ['promptTokens', Number.NaN],
    ['cachedTokens', Number.NaN],
    ['outputTokens', Number.NaN],
  ])('rejects invalid token count %s=%s with TypeError', (field, value) => {
    expect(() => estimateDirectCostUsd({
      model: HYDROGEN,
      promptTokens: 10,
      cachedTokens: 2,
      outputTokens: 3,
      [field]: value,
    })).toThrow(TypeError);
  });

  it.each(['true', 1, null])('rejects non-boolean batchDiscount %s with TypeError', (batchDiscount) => {
    expect(() => estimateDirectCostUsd({
      model: HYDROGEN,
      promptTokens: 10,
      cachedTokens: 2,
      outputTokens: 3,
      batchDiscount,
    })).toThrow(TypeError);
  });
});

describe('9. DailyBudgetGuard priority, soft-stop boundary, and UTC days', () => {
  it.each([
    {
      name: 'observed wins over estimate and hold',
      entry: { observedUsd: 1.25, estimatedUsd: 2, heldUsd: 5 },
      expected: { confirmed_openrouter_usd: 1.25, estimated_direct_usd: 0, held_unknown_usd: 0, total_spent_usd: 1.25 },
    },
    {
      name: 'zero observed still wins',
      entry: { observedUsd: 0, estimatedUsd: 2 },
      expected: { confirmed_openrouter_usd: 0, estimated_direct_usd: 0, held_unknown_usd: 0, total_spent_usd: 0 },
    },
    {
      name: 'estimate wins over hold when observed is null',
      entry: { observedUsd: null, estimatedUsd: 0.75, heldUsd: 5 },
      expected: { confirmed_openrouter_usd: 0, estimated_direct_usd: 0.75, held_unknown_usd: 0, total_spent_usd: 0.75 },
    },
    {
      name: 'hold is used only without observed or estimate',
      entry: { heldUsd: 0.5 },
      expected: { confirmed_openrouter_usd: 0, estimated_direct_usd: 0, held_unknown_usd: 0.5, total_spent_usd: 0.5 },
    },
  ])('records spend priority: $name', ({ entry, expected }) => {
    const guard = new DailyBudgetGuard({ now: () => NOW_MS });

    guard.recordSpend({ at: NOW_MS, ...entry });

    expect(guard.summary()).toMatchObject({ ...expected, calls: 1 });
  });

  // * F1: empty, snake-case-only, and all-null spend must be rejected before ledger mutation.
  it.each([
    { name: 'empty entry', entry: {} },
    { name: 'snake-case-only observed amount', entry: { observed_usd: 15 } },
    { name: 'null observed and estimated amounts', entry: { observedUsd: null, estimatedUsd: null } },
  ])('[TDD F1] rejects $name with TypeError and no ledger mutation', ({ entry }) => {
    const guard = new DailyBudgetGuard({ now: () => NOW_MS });
    const before = guard.summary();
    let thrown = null;

    try {
      guard.recordSpend(entry);
    } catch (error) {
      thrown = error;
    }

    expect({ threwTypeError: thrown instanceof TypeError, summary: guard.summary() }).toEqual({
      threwTypeError: true,
      summary: before,
    });
  });

  it('[TDD F1] treats an explicitly undefined at as omitted and uses now()', () => {
    const guard = new DailyBudgetGuard({ now: () => NOW_MS });

    guard.recordSpend({ at: undefined, observedUsd: 0.1 });

    expect(guard.summary()).toMatchObject({
      utc_day: '2026-12-07',
      confirmed_openrouter_usd: 0.1,
      total_spent_usd: 0.1,
      calls: 1,
    });
  });

  it('rejects a null at timestamp with TypeError', () => {
    const guard = new DailyBudgetGuard({ now: () => NOW_MS });

    expect(() => guard.recordSpend({ at: null, observedUsd: 0.1 })).toThrow(TypeError);
  });

  it('handles the exact $40 boundary, positive dispatch refusal, and overshoot without IEEE-754 drift', () => {
    const guard = new DailyBudgetGuard({ now: () => NOW_MS });

    for (let index = 0; index < 400; index += 1) {
      guard.recordSpend({ at: NOW_MS, observedUsd: 0.1 });
    }

    expect(guard.summary()).toMatchObject({
      confirmed_openrouter_usd: 40,
      total_spent_usd: 40,
      remaining_usd: 0,
      calls: 400,
      tripped: false,
    });
    expect(guard.canDispatch({ estimatedNextCallUsd: 0 })).toMatchObject({
      allowed: true,
      reason: null,
      tripped: false,
    });
    expect(guard.canDispatch({ estimatedNextCallUsd: 0.0001 })).toMatchObject({
      allowed: false,
      reason: 'daily_soft_stop_reached',
      tripped: false,
    });

    expect(() => guard.recordSpend({ at: NOW_MS, observedUsd: 0.05 })).not.toThrow();
    expect(guard.summary()).toMatchObject({
      total_spent_usd: 40.05,
      remaining_usd: -0.05,
      calls: 401,
      tripped: true,
    });
    expect(guard.canDispatch({ estimatedNextCallUsd: 0 })).toMatchObject({
      allowed: false,
      reason: 'daily_soft_stop_reached',
      tripped: true,
    });
  });

  it('does not reserve or subtract W64_RESERVED_USD from a fresh day', () => {
    const guard = new DailyBudgetGuard({ now: () => NOW_MS });

    expect(guard.summary()).toMatchObject({
      daily_soft_stop_usd: 40,
      total_spent_usd: 0,
      remaining_usd: 40,
      tripped: false,
    });
  });

  it('rolls over by UTC day across a timezone offset without erasing the prior bucket', () => {
    const guard = new DailyBudgetGuard({ now: () => NOW_MS });

    guard.recordSpend({ at: '2026-12-08T01:00:00+03:00', observedUsd: 1 });
    guard.recordSpend({ at: '2026-12-08T00:00:00.000Z', observedUsd: 2 });

    expect(guard.summary(Date.parse('2026-12-07T23:59:59Z'))).toMatchObject({
      utc_day: '2026-12-07',
      confirmed_openrouter_usd: 1,
      total_spent_usd: 1,
      calls: 1,
    });
    expect(guard.summary(Date.parse('2026-12-08T00:00:00Z'))).toMatchObject({
      utc_day: '2026-12-08',
      confirmed_openrouter_usd: 2,
      total_spent_usd: 2,
      calls: 1,
    });
  });

  it('Probing Zone 3: accepts the maximum Date timestamp and rejects the next millisecond', () => {
    expect(() => utcDayKey(8.64e15)).not.toThrow();
    expect(() => utcDayKey(8.64e15 + 1)).toThrow(RangeError);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])('Probing Zone 3: rejects non-finite utcDayKey input %s with TypeError', (value) => {
    expect(() => utcDayKey(value)).toThrow(TypeError);
  });

  it.each([0, -1])('Probing Zone 3: rejects non-positive dailySoftStopUsd %s with TypeError', (dailySoftStopUsd) => {
    expect(() => new DailyBudgetGuard({ dailySoftStopUsd })).toThrow(TypeError);
  });

  it('Probing Zone 3: rejects a negative next-call estimate with TypeError', () => {
    const guard = new DailyBudgetGuard({ now: () => NOW_MS });

    expect(() => guard.canDispatch({ estimatedNextCallUsd: -0.01 })).toThrow(TypeError);
  });
});

describe('10. DailyBudgetGuard journal replay and atomic rollback', () => {
  it('replays mixed JSONL losslessly and replaces rather than doubles on a repeated load', () => {
    const guard = new DailyBudgetGuard({ now: () => NOW_MS });
    guard.recordSpend({ at: NOW_MS, heldUsd: 9 });
    const rows = [
      JSON.stringify({ at: '2026-12-07T01:00:00Z', observed_usd: 1.25 }),
      '',
      JSON.stringify({ at: '2026-12-07T02:00:00Z', estimatedUsd: 0.75 }),
      JSON.stringify({ event: 'progress', note: 'ignored' }),
      JSON.stringify('note'),
      'null',
      '[1,2]',
      JSON.stringify({ at: '2026-12-07T03:00:00Z', observedUsd: 1, observed_usd: 1 }),
      JSON.stringify({ at: '2026-12-08T00:00:00Z', held_usd: 0.5 }),
    ];
    const journal = `\uFEFF${rows.join('\r\n')}`;

    guard.loadFromJournalLines(journal);

    const expectedPreviousDay = {
      utc_day: '2026-12-07',
      confirmed_openrouter_usd: 2.25,
      estimated_direct_usd: 0.75,
      held_unknown_usd: 0,
      total_spent_usd: 3,
      calls: 3,
    };
    const expectedNextDay = {
      utc_day: '2026-12-08',
      confirmed_openrouter_usd: 0,
      estimated_direct_usd: 0,
      held_unknown_usd: 0.5,
      total_spent_usd: 0.5,
      calls: 1,
    };
    expect(guard.summary(Date.parse('2026-12-07T12:00:00Z'))).toMatchObject(expectedPreviousDay);
    expect(guard.summary(Date.parse('2026-12-08T12:00:00Z'))).toMatchObject(expectedNextDay);

    const firstReplay = [
      guard.summary(Date.parse('2026-12-07T12:00:00Z')),
      guard.summary(Date.parse('2026-12-08T12:00:00Z')),
    ];
    guard.loadFromJournalLines(journal);
    expect([
      guard.summary(Date.parse('2026-12-07T12:00:00Z')),
      guard.summary(Date.parse('2026-12-08T12:00:00Z')),
    ]).toEqual(firstReplay);
  });

  it('[TDD F4.1] ignores a null-only spend journal row without at as non-spend metadata', () => {
    const guard = new DailyBudgetGuard({ now: () => NOW_MS });

    guard.loadFromJournalLines([
      JSON.stringify({ at: '2026-12-07T01:00:00Z', observed_usd: 1 }),
      JSON.stringify({ event: 'dry_run', observed_usd: null }),
    ]);

    expect(guard.summary()).toMatchObject({
      confirmed_openrouter_usd: 1,
      total_spent_usd: 1,
      calls: 1,
    });
  });

  const validFirstRow = JSON.stringify({ at: '2026-12-07T01:00:00Z', observed_usd: 1 });
  it.each([
    {
      name: 'malformed JSON',
      defectiveRow: '{"at":',
      errorType: SyntaxError,
    },
    {
      name: 'negative amount',
      defectiveRow: JSON.stringify({ at: '2026-12-07T02:00:00Z', observed_usd: -1 }),
      errorType: TypeError,
    },
    {
      name: 'numeric spend missing at',
      defectiveRow: JSON.stringify({ observed_usd: 2 }),
      errorType: TypeError,
    },
    {
      name: 'conflicting camelCase and snake_case amounts',
      defectiveRow: JSON.stringify({ at: '2026-12-07T02:00:00Z', observedUsd: 1, observed_usd: 2 }),
      errorType: TypeError,
    },
  ])('rolls back the complete prior summary after $name in row two', ({ defectiveRow, errorType }) => {
    const guard = new DailyBudgetGuard({ now: () => NOW_MS });
    guard.recordSpend({ at: NOW_MS, observedUsd: 3.5 });
    const before = guard.summary();

    expect(() => guard.loadFromJournalLines([validFirstRow, defectiveRow])).toThrow(errorType);
    expect(guard.summary()).toEqual(before);
  });
});
