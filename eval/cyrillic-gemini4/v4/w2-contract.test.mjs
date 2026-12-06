import { mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect, onTestFinished } from 'vitest';
import { runW2 } from './w2-runner.mjs';

const N = 'google/gemini-4-neon';
const STUDIO = 'google-ai-studio';
const VERTEX = 'google-vertex/global';
const BULLETIN = ['731', 'кроме выходных', 'бирюзовый', 'РА', null];

function newLedger() {
  const directory = mkdtempSync(join(tmpdir(), 'pxpipe-w2-contract-'));
  onTestFinished(() => {
    for (const file of readdirSync(directory)) unlinkSync(join(directory, file));
    rmdirSync(directory);
  });
  return directory;
}

// * Catalog field shapes and base pricing match results/metadata.json and W2_METHODS.md.
function approvedCatalog(model) {
  const prompt = model === N ? '0.000003' : '0.0000015';
  const completion = model === N ? '0.000015' : '0.0000075';
  const cacheRead = model === N ? '0.00000015' : '0.000000075';
  const endpoint = (tag, provider_name) => ({ tag, provider_name, model_id: model, service_tier: null,
    status: 0, supported_parameters: ['reasoning', 'max_tokens'], pricing: { prompt, completion,
      image: prompt, audio: prompt, internal_reasoning: completion, input_cache_read: cacheRead,
      input_cache_write: '0.0000000833333333333333', input_audio_cache: cacheRead, web_search: '0.014', discount: 0 } });
  return { data: { id: model, endpoints: [endpoint(STUDIO, 'Google AI Studio'), endpoint(VERTEX, 'Google')] } };
}

function dispatch(directory, wave, send, catalog = approvedCatalog) {
  return runW2({ wave, directory, mode: 'live', transport: { send }, catalog, now: () => 1_796_500_000_000 });
}

function completion(wire, endpoint, { answer = BULLETIN, input = 300, output = 20, cached = 0,
  cost, provider, tier = 'default', details = {} } = {}) {
  const request = JSON.parse(wire);
  const model = request.model;
  const rateScale = model === N ? 2 : 1;
  const price = cost === undefined ? rateScale * ((input - cached + cached * 0.05) * 1500 + output * 7500) / 1e9 : cost;
  const common = { model, service_tier: tier,
    provider: provider ?? (request.provider.only[0] === VERTEX ? 'Google' : 'Google AI Studio') };
  const inputDetails = { cached_tokens: cached, cache_write_tokens: 0, ...details };
  const text = JSON.stringify(answer);
  const money = price === null ? {} : { cost: price };
  if (endpoint.endsWith('/chat/completions')) {
    return Response.json({ ...common, choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: text } }],
      usage: { prompt_tokens: input, completion_tokens: output, prompt_tokens_details: inputDetails, ...money } });
  }
  return Response.json({ ...common, status: 'completed',
    output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] }],
    usage: { input_tokens: input, output_tokens: output, input_tokens_details: inputDetails, ...money } });
}

function rowFor(report, id) {
  return report.rows.find((row) => row.id === id);
}

it.each(['reserve-only', 'missing-price'])('resumes from a %s journal without resending the ID or releasing its reserve', async (state) => {
  const directory = newLedger();
  const wave = 'w2.3';
  const journal = join(directory, 'raw-w2-3.jsonl');
  const beforeSends = [];
  const stopped = await dispatch(directory, wave, async (wire, endpoint, id) => {
    beforeSends.push({ id, persisted: readFileSync(journal, 'utf8') });
    return completion(wire, endpoint, { cost: null });
  });
  expect(beforeSends).toHaveLength(1);
  const [{ id, persisted }] = beforeSends;
  const reserve = JSON.parse(persisted.trimEnd().split('\n').at(-1));
  expect(reserve).toMatchObject({ event: 'reserve', id });
  expect(reserve.reserve_nusd).toBeGreaterThan(0);
  expect(stopped.stop).toContain(id);
  expect(rowFor(stopped, id)).toMatchObject({ state: 'ambiguous', result: { http_status: 200,
    transport_accepted: true, model_completed: true, observed_usd: null } });

  // * Replay the actual bytes visible to the sender, as after termination before settlement.
  const interrupted = state === 'reserve-only';
  if (interrupted) writeFileSync(journal, persisted);
  const held = reserve.reserve_nusd / 1e9;
  const sibling = await runW2({ wave: 'w2.4', directory, mode: 'report' });
  expect(sibling.budget).toMatchObject({ wave_accounted_usd: 0, w2_accounted_usd: held, phase_accounted_usd: held });
  const reloaded = await runW2({ wave, directory, mode: 'report' });
  expect(reloaded).toMatchObject({ observed_usd: null, unknown_prices: 1,
    unresolved_reservations: interrupted ? 1 : 0, budget: { wave_accounted_usd: held } });
  expect(rowFor(reloaded, id).state).toBe(interrupted ? 'unresolved_reservation' : 'ambiguous');

  const laterSends = [];
  const send = async (wire, endpoint, nextId) => {
    laterSends.push(nextId);
    return completion(wire, endpoint, { cost: 0.0006 });
  };
  const resumed = await dispatch(directory, wave, send);
  expect(resumed.stop).toBeNull();
  expect(laterSends).toHaveLength(13);
  expect(new Set(laterSends).size).toBe(13);
  expect(laterSends).not.toContain(id);
  expect(resumed).toMatchObject({ verified_completed: 13, unknown_prices: 1, observed_usd: null,
    budget: { wave_accounted_usd: (reserve.reserve_nusd + 13 * 600_000) / 1e9 } });
  const settledBytes = readFileSync(journal);
  await dispatch(directory, wave, send);
  expect(laterSends).toHaveLength(13);
  expect(readFileSync(journal)).toEqual(settledBytes);
});

it.each([
  { fault: 'unavailable', status: -2, reason: 'endpoint_unavailable' },
  { fault: 'unpriced', status: 0, reason: 'price_or_cap_unverified' },
])('keeps Studio cache pairs and text running with a $fault Vertex route, then resumes only the blocked cells', async ({ status, reason }) => {
  const directory = newLedger();
  const wave = 'w2.3';
  const posted = new Map();
  const catalog = (model) => {
    const doc = approvedCatalog(model);
    const vertex = doc.data.endpoints.find((entry) => entry.tag === VERTEX);
    vertex.status = status;
    if (status === 0) delete vertex.pricing.prompt;
    return doc;
  };
  const send = async (wire, endpoint, id) => {
    posted.set(id, JSON.parse(wire));
    const prefixProbe = /^w2\.3\.(09|10|11|12)$/.test(id);
    return completion(wire, endpoint, { input: prefixProbe ? 4600 : 300, cached: id === 'w2.3.12' ? 4096 : 0 });
  };
  const result = await dispatch(directory, wave, send, catalog);
  expect(result).toMatchObject({ stop: null, planned: 16, preflight_blocked: 5, manual_blocked: 2,
    reserved_attempts: 9, verified_completed: 9, unknown_prices: 0 });
  const blocked = result.rows.filter((row) => row.state === 'preflight_blocked');
  for (const row of blocked) {
    expect(row).toMatchObject({ preflight: { tag: VERTEX, reason, catalog_status: status === 0 ? null : status } });
    expect(row.reserve).toBeUndefined();
    expect(posted.has(row.id)).toBe(false);
  }
  expect(rowFor(result, 'w2.3.13').state).toBe('preflight_blocked');
  expect(rowFor(result, 'w2.3.14')).toMatchObject({ result: { score: { exact: true } } });

  const [firstA, firstB, repeatA, repeatB] = ['09', '10', '11', '12'].map((id) => posted.get('w2.3.' + id));
  expect(firstA.cacheControl).toEqual({ mode: 'off' });
  for (const request of [firstB, repeatA, repeatB]) expect(request.cacheControl).toBeUndefined();
  expect(firstA.input).toEqual(repeatA.input);
  expect(firstB.input).toEqual(repeatB.input);
  expect(firstA.input).not.toEqual(firstB.input);
  expect(result.screen.cache).toMatchObject([
    { first_cached: 0, repeat_cached: 0, first_above_minimum: true, effective_cache_control: 'unknown' },
    { first_cached: 0, repeat_cached: 4096, first_above_minimum: true, effective_cache_control: 'unknown' },
  ]);

  const resumedSends = [];
  const resumed = await dispatch(directory, wave, async (wire, endpoint, id) => {
    resumedSends.push({ id, wire, endpoint });
    return completion(wire, endpoint, { provider: 'Google' });
  });
  expect(resumedSends).toHaveLength(5);
  expect(new Set(resumedSends.map(({ id }) => id))).toEqual(new Set(blocked.map(({ id }) => id)));
  const fallback = resumedSends.find(({ id }) => id === 'w2.3.13');
  expect(fallback.endpoint).toBe('https://openrouter.ai/api/v1/responses');
  expect(JSON.parse(fallback.wire).provider).toMatchObject({
    only: [STUDIO, VERTEX], order: [STUDIO, VERTEX], allow_fallbacks: true,
    max_price: { prompt: 1.5, completion: 7.5, request: 0 },
  });
  expect(resumed).toMatchObject({ preflight_blocked: 0, verified_completed: 14,
    screen: { decision: 'INCONCLUSIVE', economics_recalculation: false } });
  expect(rowFor(resumed, 'w2.3.13')).toMatchObject({ state: 'completed', result: { score: { exact: true },
    route: { provider: 'Google', verification: 'verified' } } });
});

it('holds the phase after an off-policy fallback result even if the body contains a complete answer', async () => {
  const directory = newLedger();
  const posted = [];
  const send = async (wire, endpoint, id) => {
    posted.push(id);
    // * Flex exists in the public catalog but is outside the two approved standard fallback routes.
    return completion(wire, endpoint, id === 'w2.3.13' ? { tier: 'flex' } : {});
  };
  const result = await dispatch(directory, 'w2.3', send);
  expect(posted).toHaveLength(13);
  expect(posted).toContain('w2.3.13');
  expect(posted).not.toContain('w2.3.14');
  expect(result.stop).toContain('w2.3.13');
  expect(rowFor(result, 'w2.3.13')).toMatchObject({ state: 'policy_stop', result: { model_completed: true,
    reason: 'route_mismatch', route: { verification: 'mismatch' }, score: null } });

  const otherWave = await dispatch(directory, 'w2.2', send);
  expect(otherWave).toMatchObject({ reserved_attempts: 0, stop: 'prior_billing_or_route_stop',
    budget: { prior_policy_stop: true, phase_accounted_usd: result.budget.phase_accounted_usd } });
  expect(posted).toHaveLength(13);
});

// * Transcriptions come from the synthetic visual storyboard in w2-fixtures.py.
const FRAME_COPY = {
  45: 'Мастерская ведёт учёт льняных лент',
  70: 'Мастерская ведёт учёт льняных лент и цветных лоскутов. Маст',
  90: 'Мастерская ведёт учёт льняных лент и цветных лоскутов. Мастерская ведёт учёт ль',
  140: 'Мастерская ведёт учёт льняных лент и цветных лоскутов. Мастерская ведёт учёт льняных лент и цветных лоскутов. Мастерская ведёт уч',
};

it.each([
  { scenario: 'all 14 clips at 280 native tokens per card, with one subtitle substitution', id: 'w2.2.14',
    details: { video_tokens: 840 }, amount: '418', subtitleSeen: true,
    expected: { all_canaries: true, metered_vtok_per_card: 280, pass: true } },
  { scenario: 'a different amount containing the subtitle digits', id: 'w2.2.14',
    details: { video_tokens: 840 }, amount: '1418', subtitleSeen: false,
    expected: { all_canaries: true, metered_vtok_per_card: 280, pass: true } },
  { scenario: 'a dense clip at 281 native tokens per card', id: 'w2.2.12',
    details: { video_tokens: 843 }, expected: { all_canaries: true, metered_vtok_per_card: 281, pass: false } },
  { scenario: 'a dense clip with excessive small-print errors', id: 'w2.2.12',
    details: { video_tokens: 840 }, edit: 'small-print', expected: { all_canaries: true, metered_vtok_per_card: 280, pass: false } },
  { scenario: 'the subtitle clip with cards out of order', id: 'w2.2.14',
    details: { video_tokens: 840 }, edit: 'reorder', expected: { all_canaries: false, cer: 0, pass: false } },
  { scenario: 'a short clip with only an image-token proxy', id: 'w2.2.13',
    details: { image_tokens: 840 }, expected: { all_canaries: true, metered_vtok_per_card: null, pass: false } },
])('reconstructs the W3.1 gate for $scenario', async ({ id, details, edit, amount, subtitleSeen, expected }) => {
  const directory = newLedger();
  const wave = 'w2.2';
  const plan = await runW2({ wave, directory, mode: 'plan' });
  await dispatch(directory, wave, async (wire, endpoint, clip) => {
    const copy = FRAME_COPY[rowFor(plan, clip).fixture.density_chars];
    const answer = [['КЛ-81', 417], ['ЖФ-35', 286], ['ЯМ-62', 593]]
      .map(([card, tariff]) => ({ card, line: `Тариф ${tariff}. ${copy}` }));
    if (clip === id) {
      if (amount) answer[0].line = answer[0].line.replace('417', amount);
      if (edit === 'small-print') answer[0].line = 'Тариф 417.';
      if (edit === 'reorder') [answer[0], answer[1]] = [answer[1], answer[0]];
    }
    return completion(wire, endpoint, { answer, input: 1040, output: 240,
      details: clip === id ? details : { video_tokens: 840 } });
  });
  const report = await runW2({ wave, directory, mode: 'report' });
  expect(report).toMatchObject({ planned: 14, reserved_attempts: 14, verified_completed: 14,
    screen: { w31_video_unlocked: expected.pass } });
  expect(report.screen.evidence).toHaveLength(14);
  expect(report.screen.evidence.filter((row) => !row.pass).map((row) => row.id)).toEqual(expected.pass ? [] : [id]);
  expect(report.screen.evidence.find((row) => row.id === id)).toMatchObject(expected);
  const score = rowFor(report, id).result.score;
  if (amount) {
    expect(score).toMatchObject({ exact: false, subtitle_value_seen: subtitleSeen, canaries: 3 });
    if (subtitleSeen) expect(score.cer).toBeCloseTo(1 / (3 * 70), 10);
  }
  if (edit === 'small-print') expect(score.cer).toBeGreaterThan(0.05);
});

it('reports a matched PDF control separately from unmatched readings and the no-context probe', async () => {
  const directory = newLedger();
  const posted = new Map();
  const report = await dispatch(directory, 'w2.1', async (wire, endpoint, id) => {
    posted.set(id, JSON.parse(wire));
    if (id === 'w2.1.18') return completion(wire, endpoint, { answer: Array(5).fill(null) });
    const input = { 'w2.1.01': 540, 'w2.1.05': 600, 'w2.1.17': 900 }[id] ?? 300;
    return completion(wire, endpoint, { input });
  });
  expect(report.planned).toBe(24);
  const comparisons = report.screen.comparisons;
  expect(comparisons.find(({ id }) => id === 'w2.1.01')).toMatchObject({ control_id: 'w2.1.17',
    full_prompt_upper_bound_per_page: 540, input_token_savings: 0.4, effective_pdf_engine: 'unknown' });
  expect(comparisons.find(({ id }) => id === 'w2.1.05')).toMatchObject({ control_id: null,
    input_token_savings: null, verified_low_input: null });
  expect(posted.get('w2.1.01').plugins).toContainEqual({ id: 'file-parser', pdf: { engine: 'native' } });
  const parts = posted.get('w2.1.18').messages[0].content;
  expect(parts).toHaveLength(1);
  expect(parts[0].text).not.toContain('731');
  expect(rowFor(report, 'w2.1.18').result.score).toMatchObject({ valid: true, exact: false, missing_field_fabricated: false });
  expect(report.screen.advance).toBe(false);
});

it('records a 415 and an accepted but malformed answer without scoring either as a solved format', async () => {
  const directory = newLedger();
  const sent = [];
  const wave = 'w2.4';
  await dispatch(directory, wave, async (wire, endpoint, id) => {
    sent.push(id);
    if (id === 'w2.4.04') return Response.json({ error: { code: 415, message: 'Unsupported file format' } }, { status: 415 });
    if (id === 'w2.4.05') return completion(wire, endpoint, { answer: ['731', 'кроме выходных'] });
    return completion(wire, endpoint);
  });
  const report = await runW2({ wave, directory, mode: 'report' });
  expect(report).toMatchObject({ planned: 18, manual_blocked: 2, reserved_attempts: 16, http_rejected: 1,
    http_accepted: 15, completed: 15, solved: 14, exact_ITT: 14 / 16, observed_usd: null, unknown_prices: 1 });
  expect(rowFor(report, 'w2.4.04').result).toMatchObject({ http_status: 415, transport_accepted: false,
    model_completed: false, observed_usd: null, score: null, error: { code: 415, category: 'unsupported_mime' } });
  expect(rowFor(report, 'w2.4.05').result).toMatchObject({ http_status: 200, transport_accepted: true,
    model_completed: true, score: { exact: false, valid: false } });
  expect(sent).toContain('w2.4.16');
  expect(sent).not.toContain('w2.4.17');
  expect(sent).not.toContain('w2.4.18');
  expect(report.screen.candidate_ids).toEqual([]);
});

it('nominates an exact, cold Responses format that saves exactly 40 percent against the text control', async () => {
  const directory = newLedger();
  await dispatch(directory, 'w2.3', async (wire, endpoint) => completion(wire, endpoint, { cost: 0.0006 }));
  await dispatch(directory, 'w2.4', async (wire, endpoint, id) => {
    if (id === 'w2.4.06') return completion(wire, endpoint, { input: 140, cost: 0.00036 });
    if (id === 'w2.4.07') return completion(wire, endpoint, { input: 141, cost: 0.0003615 });
    return completion(wire, endpoint);
  });
  const report = await runW2({ directory, wave: 'w2.4', mode: 'report' });
  const boundary = report.screen.comparisons.find(({ id }) => id === 'w2.4.06');
  expect(boundary).toMatchObject({ control_id: 'w2.3.14', exact_and_cold: true });
  expect(boundary.net_saving).toBeCloseTo(0.4, 12);
  expect(report.screen.candidate_ids).toEqual(['w2.4.06']);
});

it('withholds a cheaper exact Responses format and fallback scoring when provider evidence is missing', async () => {
  const directory = newLedger();
  // * Standard prices make the exact HTML answer about 49 percent cheaper than the text control.
  const usageByCell = {
    'w2.3.14': { input: 150, output: 80 },
    'w2.4.04': { input: 180, output: 20 },
  };
  const transport = {
    send: async (wire, endpoint, id) => {
      const response = completion(wire, endpoint, usageByCell[id]);
      if (!endpoint.endsWith('/responses')) return response;
      const body = await response.json();
      delete body.provider;
      body.id = `gen-fixture-${id.replaceAll('.', '-')}`;
      return Response.json(body);
    },
    generation: async () => null,
  };
  const live = { directory, mode: 'live', transport, catalog: approvedCatalog, now: () => 1_796_500_000_000 };
  const routing = await runW2({ ...live, wave: 'w2.3' });
  await runW2({ ...live, wave: 'w2.4' });
  const formats = await runW2({ directory, wave: 'w2.4', mode: 'report' });

  for (const row of [rowFor(routing, 'w2.3.14'), rowFor(formats, 'w2.4.04')]) {
    expect(row.result).toMatchObject({ status: 'completed', score: { exact: true }, route: { verification: 'unknown' } });
  }
  expect(rowFor(routing, 'w2.3.13').result).toMatchObject({ status: 'completed', score: null, route: { verification: 'unknown' } });
  expect(formats.screen.candidate_ids).toEqual([]);
});
