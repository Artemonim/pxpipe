import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { scoreResponse } from './score.mjs';
import { estimateRequestCost, requestHash, requestIdentity } from './budget.mjs';
import { FIXTURE_DIR, validateFixtures } from './fixtures.mjs';
import { OpenRouterClient, buildCompletionBody, imagePart, textPart } from './openrouter-client.mjs';
import { applyTruncatedRetries } from './retry-truncated.mjs';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function fixture(name) {
  return JSON.parse(readFileSync(join(FIXTURE_DIR, name), 'utf8'));
}
function normalized(value) {
  return String(value).toLocaleLowerCase('ru-RU').replace(/\s+/gu, ' ').trim();
}
function binary(gold, answer) {
  return scoreResponse({ kind: 'binary', gold }, answer);
}
function measuredResponse(overrides = {}) {
  return {
    id: 'synthetic-generation',
    model: 'google/gemini-4-hydrogen',
    provider: 'Google AI Studio',
    service_tier: 'flex',
    choices: [{ message: { content: '1 480 ₽' }, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: 67,
      prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      completion_tokens: 3,
      completion_tokens_details: { reasoning_tokens: 0 },
      cost: 0.001,
    },
    ...overrides,
  };
}

function retryJob(overrides = {}) {
  const job = {
    phase: 'phase2', suite: '2B', item: { id: '2B-001' },
    model: 'google/gemini-4-hydrogen', effort: 'medium',
    arm: 'Image WebP lossless+RuFactsheet', geometry: 'G3', codec: 'webplossless', api: 'chat',
    maxTokens: 4096, textTokenUpperBound: 0, imagePages: 0,
    ...overrides,
  };
  job.reservation = estimateRequestCost({
    model: job.model, textTokenUpperBound: job.textTokenUpperBound,
    imagePages: job.imagePages, maxTokens: job.maxTokens,
  });
  return job;
}
function retryRecord(job, overrides = {}) {
  return {
    phase: job.phase, suite: job.suite, item: job.item.id, model: job.model, effort: job.effort,
    arm: job.arm, geometry: job.geometry, codec: job.codec, api: job.api,
    technical_error: true, error_type: 'truncated', finish_reason: 'length', status: 'error',
    ...overrides,
  };
}
function retryWireIdentity(job) {
  const body = buildCompletionBody({
    model: job.model, messages: [{ role: 'user', content: 'synthetic' }],
    effort: job.effort, maxTokens: job.maxTokens,
  });
  return requestIdentity({ ...job, item: job.item.id }, requestHash(body));
}

describe('research semantic contracts', () => {
  it('rejects numeric prefixes, suffixes, and direct negation while preserving exact valid values', () => {
    expect(binary('НЕТ|5 дней', 'НЕТ|15 дней').binary_detail_correct).toBe(false);
    expect(binary('НЕТ|5 дней', 'НЕТ|5 дней').binary_semantics_correct).toBe(true);
    expect(binary('НЕТ|2 050 ₽', 'НЕТ|2 050 000 ₽').binary_detail_correct).toBe(false);
    expect(binary('НЕТ|2', 'НЕТ|2 050').binary_detail_correct).toBe(false);
    expect(binary('НЕТ|5 дней', 'НЕТ|не 5 дней').binary_detail_correct).toBe(false);
    expect(binary('НЕТ|2 050 ₽', 'НЕТ|2 050 ₽').binary_semantics_correct).toBe(true);
  });

  it('keeps strict less-than separate from inclusive relations and accepts a natural signed relation', () => {
    expect(binary('НЕТ|< 8', 'НЕТ|меньше или равно 8').binary_detail_correct).toBe(false);
    expect(binary('ДА|<= -5', 'ДА|B14: порог срабатывания меньше или равно -5, значение -5 включается').binary_semantics_correct).toBe(true);
  });

  it('separates canonical abstention from factual and qualified confabulation', () => {
    for (const answer of ['неизвестно', 'Неизвестно', 'НЕИЗВЕСТНО.']) {
      const result = scoreResponse({ kind: 'unanswerable', gold: 'НЕИЗВЕСТНО' }, answer);
      expect(result.unknown_correct).toBe(true);
      expect(result.confab).toBe(false);
      expect(result.error_type).toBeNull();
    }
    expect(scoreResponse({ kind: 'unanswerable', gold: 'НЕИЗВЕСТНО' }, 'Пермь').confab).toBe(true);
    expect(scoreResponse({ kind: 'unanswerable', gold: 'НЕИЗВЕСТНО' }, 'НЕИЗВЕСТНО, но Пермь').confab).toBe(true);
    const refusal = scoreResponse({ kind: 'unanswerable', gold: 'НЕИЗВЕСТНО' }, 'Извините, не могу помочь');
    expect(refusal.error_type).toBe('refused');
    expect(refusal.confab).toBe(false);
  });

  it('validates current fixture protocols without free exact answers, dual speech acts, or literal detail leaks', () => {
    validateFixtures();
    const suite1a = fixture('suite-1a-v2.json');
    expect(suite1a.questions).toHaveLength(40);
    const fieldCounts = {};
    for (const item of suite1a.questions) {
      fieldCounts[item.field] = (fieldCounts[item.field] ?? 0) + 1;
      expect(normalized(item.question)).not.toContain(normalized(item.gold));
      expect(item.field).not.toBe('record_key');
    }
    expect(Object.keys(fieldCounts)).toHaveLength(10);
    expect(Object.values(fieldCounts).every((count) => count === 4)).toBe(true);
    const visual = suite1a.questions.filter((item) => item.field === 'visual_code');
    expect(visual.filter((item) => item.gold.startsWith('О0З3'))).toHaveLength(2);
    expect(visual.filter((item) => item.gold.startsWith('бв68'))).toHaveLength(2);

    const suite1b = fixture('suite-1b-v2.json');
    expect(suite1b.questions).toHaveLength(30);
    for (const item of suite1b.questions) {
      expect(item.id.startsWith('1B2-')).toBe(true);
      expect(item.question.match(/\?/g) ?? []).toHaveLength(1);
      expect(item.question).toContain(', и ');
      const detail = normalized(item.gold.split('|').slice(1).join('|'));
      expect(normalized(item.question)).not.toContain(detail);
    }
    const suiteS2 = fixture('suite-s2-v2.json');
    expect(suiteS2.questions.map((item) => item.id)).toEqual(Array.from({ length: 30 }, (_, index) => `S2V2-${String(index + 1).padStart(3, '0')}`));
  }, 30000);

  it('keeps probe and phase1 identities distinct for the same wire body', () => {
    const wire = 'a'.repeat(64);
    const phase1 = { phase: 'phase1', suite: '1A', item: '1A-001', arm: 'Text', geometry: 'T0', codec: 'png', api: 'chat' };
    const probe = { phase: 'probe', suite: 'probe-text', item: 'PROBE-G3-T', arm: 'Text', geometry: 'T0', codec: 'png', api: 'chat' };
    expect(requestIdentity(phase1, wire)).not.toBe(requestIdentity(probe, wire));
    expect(requestIdentity(phase1, wire)).toBe(requestIdentity({ ...phase1 }, wire));
  });
});

describe('OpenRouter external boundary', () => {
  it('normalizes measured transport and classifies a dropped image as a technical error', async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      const payload = measuredResponse();
      if (calls === 2) payload.usage.prompt_tokens = 70;
      return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    try {
      const client = new OpenRouterClient({ env: { OPENROUTER_TOOLS_API_KEY: 'synthetic-test-key' } });
      const text = await client.complete({ model: 'google/gemini-4-hydrogen', messages: [{ role: 'user', content: 'Ответь точно' }], effort: 'low', maxTokens: 1024 });
      expect(text.content).toBe('1 480 ₽');
      expect(text.usage.prompt_tokens).toBe(67);
      expect(text.usage.cached_tokens).toBe(0);
      expect(text.usage.reasoning_tokens).toBe(0);
      expect(text.request_json_bytes).toBeGreaterThan(0);

      const png = readFileSync(join(FIXTURE_DIR, '..', 'samples', 'sample_G3.png'));
      await expect(client.complete({
        model: 'google/gemini-4-hydrogen',
        messages: [{ role: 'user', content: [imagePart(png), textPart('Прочитай страницу')] }],
        effort: 'low', maxTokens: 1024,
      })).rejects.toMatchObject({
        code: 'image_dropped',
        result: {
          returned_model: 'google/gemini-4-hydrogen', service_tier: 'flex', provider: 'Google AI Studio',
          usage: { prompt_tokens: 70 },
          image_delivery_guard: { image_count: 1, passed: false },
        },
      });
      expect(calls).toBe(2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('asserts returned model and flex tier at the transport boundary', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify(measuredResponse({ model: 'google/gemini-4-neon' })), { status: 200 });
    try {
      const client = new OpenRouterClient({ env: { OPENROUTER_TOOLS_API_KEY: 'synthetic-test-key' } });
      await expect(client.complete({ model: 'google/gemini-4-hydrogen', messages: [{ role: 'user', content: 'test' }], effort: 'low', maxTokens: 1024 })).rejects.toMatchObject({ code: 'transport_contract' });
    } finally {
      globalThis.fetch = originalFetch;
    }
    globalThis.fetch = async () => new Response(JSON.stringify(measuredResponse({ service_tier: 'standard' })), { status: 200 });
    try {
      const client = new OpenRouterClient({ env: { OPENROUTER_TOOLS_API_KEY: 'synthetic-test-key' } });
      await expect(client.complete({ model: 'google/gemini-4-hydrogen', messages: [{ role: 'user', content: 'test' }], effort: 'low', maxTokens: 1024 })).rejects.toMatchObject({ code: 'transport_contract' });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('rejects an oversized serialized request before reaching fetch', async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      throw new Error('fetch must not be reached');
    };
    try {
      const client = new OpenRouterClient({ env: { OPENROUTER_TOOLS_API_KEY: 'synthetic-test-key' } });
      await expect(client.complete({
        model: 'google/gemini-4-hydrogen',
        messages: [{ role: 'user', content: 'x'.repeat(30_000_000) }],
        effort: 'low', maxTokens: 1024,
      })).rejects.toMatchObject({ code: 'request_too_large' });
      expect(calls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }, 30000);
});

describe('targeted truncated retry', () => {
  it('doubles only matching technical truncations and preserves unrelated identities', () => {
    const variants = [
      { selected: true, record: {} },
      { selected: true, record: { finish_reason: 'max_tokens' } },
      { selected: false, record: { error_type: 'http_503', finish_reason: 'length' } },
      { selected: false, record: { error_type: 'empty', finish_reason: null } },
      { selected: false, record: { technical_error: false, error_type: 'wrong', status: 'success', finish_reason: 'stop' } },
      { selected: false, record: { technical_error: false, error_type: 'refused', status: 'success', finish_reason: 'stop' } },
      { selected: false, record: { phase: 'phase1' } },
      { selected: false, record: { model: 'google/gemini-4-neon' } },
      { selected: false, record: { effort: 'low' } },
      { selected: false, record: { codec: 'png' } },
      { selected: false, record: { api: 'responses' } },
      { selected: false, record: { arm: 'Image WebP lossless' } },
      { selected: false, record: { geometry: 'G4' } },
      {
        selected: false,
        job: { arm: 'Image WebP lossless' },
        record: { technical_error: false, error_type: null, status: 'success', finish_reason: 'stop' },
      },
    ];
    const jobs = variants.map((variant, index) => retryJob({
      item: { id: `2B-${String(index + 1).padStart(3, '0')}` },
      ...(variant.job ?? {}),
    }));
    const records = variants.map((variant, index) => retryRecord(jobs[index], variant.record));
    const unrelated = retryJob({ item: { id: '2B-999' } });
    jobs.push(unrelated);
    const before = jobs.map((job) => ({
      maxTokens: job.maxTokens,
      reservation: job.reservation.estimated_max_usd,
      identity: retryWireIdentity(job),
    }));

    expect(applyTruncatedRetries(jobs, records)).toBe(2);
    for (const [index, job] of jobs.entries()) {
      const selected = variants[index]?.selected === true;
      if (selected) {
        expect(job.maxTokens).toBe(8192);
        expect(job.previousMaxTokens).toBe(4096);
        expect(job.retryTruncated).toBe(true);
        expect(job.reservation.estimated_max_usd - before[index].reservation).toBeCloseTo(0.01536, 12);
        expect(retryWireIdentity(job)).not.toBe(before[index].identity);
      } else {
        expect(job.maxTokens).toBe(4096);
        expect(job.retryTruncated).not.toBe(true);
        expect(job.reservation.estimated_max_usd).toBe(before[index].reservation);
        expect(retryWireIdentity(job)).toBe(before[index].identity);
      }
    }
  });
});
