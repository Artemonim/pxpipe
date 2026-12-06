import { createHash } from 'node:crypto';
import { countTokens } from 'gpt-tokenizer/encoding/o200k_base';
import { classifyCacheResult } from '../score.mjs';
import { encodePagesParallel, loadDenseGeometry, rasterizeDenseText } from '../v2/dense-renderer.mjs';
import { imagePartV3 } from '../v3/openrouter-v3.mjs';

const INTERVALS_MIN = [30, 10];
const MIN_PREFIX_TOKENS = 4096;
const MARKERS = 'ЖФЦЩШЮЯЪ';

/** Enumerates independent warm/exposure pairs. The same IDs survive process restarts. */
export function cacheCells() {
  const pairs = [];
  for (const minutes of INTERVALS_MIN) {
    for (const carrier of ['text', 'vp8l']) {
      for (const tier of ['flex', 'default']) {
        pairs.push({ pair: `ttl-${minutes}-${carrier}-${tier}`, kind: 'ttl', minutes, carrier, tier });
      }
    }
  }
  for (const variant of ['stable', 'capabilities', 'json_schema', 'tools']) {
    pairs.push({ pair: `topk-${variant}`, kind: 'topk', minutes: 0, carrier: 'text', tier: 'flex', variant });
  }
  return pairs.flatMap((pair) => ['warm', 'probe'].map((role) => ({
    ...pair, role, id: `${pair.pair}.${role}`, dependsOn: role === 'probe' ? `${pair.pair}.warm` : null,
    delayMs: role === 'probe' ? pair.minutes * 60_000 : 0,
  })));
}

function registryPages(seed) {
  // * Cyrillic letters alternate with digits to exercise a long prefix on both carriers.
  // * Every independently warmed pair has a different register from its very first line.
  return Array.from({ length: 4 }, (_, page) => {
    const lines = [`Синтетический регистр ${seed}, лист ${page + 1}`];
    for (let row = 0; row < 18; row++) {
      const digest = createHash('sha256').update(`${seed}/${page}/${row}`).digest();
      const cells = [...digest].map((byte) => `${MARKERS[byte % MARKERS.length]}${byte % 10}`);
      lines.push(cells.join(''));
    }
    return lines.join('\n');
  });
}

function registry(pair, nonce) {
  const seed = createHash('sha256').update(`${nonce}:${pair.pair}`).digest('hex').slice(0, 24);
  return { seed, pages: registryPages(seed) };
}

async function anchorFor(pair, nonce) {
  const { seed, pages } = registry(pair, nonce);
  let anchor = pages.join('\n');
  if (pair.carrier === 'vp8l') {
    const geometry = await loadDenseGeometry('G3T');
    const rasters = pages.flatMap((page) => rasterizeDenseText(page, geometry));
    if (rasters.length !== pages.length) throw new Error('Synthetic register overflows four VP8L pages.');
    const images = await encodePagesParallel('webplossless', rasters);
    anchor = images.map((image) => {
      if (image.bytes.toString('ascii', 12, 16) !== 'VP8L') throw new Error('Expected a lossless VP8L bitstream.');
      return imagePartV3(image, { detail: 'high' });
    });
  }
  return fixedAnchor(pair, seed, anchor);
}

function fixedAnchor(pair, seed, anchor) {
  const fixedMessages = [
    { role: 'user', content: anchor },
    { role: 'assistant', content: 'Регистр принят.' },
  ];
  return { fixedMessages, systemRules: `${seed}\nТы читаешь учебный регистр. Отвечай только JSON {"ok":true}. Вызовы функций не нужны.`,
    sha256: createHash('sha256').update(JSON.stringify(fixedMessages)).digest('hex'),
    referenceTokens: pair.carrier === 'text'
      ? fixedMessages.reduce((sum, message) => sum + countTokens(message.content), 0) : null };
}

function optionsFor(cell) {
  const changed = cell.role === 'probe';
  if (cell.variant === 'json_schema') {
    return { responseFormat: { type: 'json_schema', json_schema: {
      name: 'acknowledgement', strict: true, schema: {
        type: 'object', properties: { ok: { type: 'boolean', description: changed ? 'Проверка реестра' : 'Приём реестра' } },
        required: ['ok'], additionalProperties: false,
      },
    } } };
  }
  if (cell.variant === 'tools') {
    return { tools: [{ type: 'function', function: {
      name: changed ? 'read_catalog' : 'read_calendar', description: 'Учебная справка',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    } }] };
  }
  return {};
}

function cacheJob(cell, anchor) {
  const capability = cell.variant === 'capabilities' && cell.role === 'probe' ? 'каталог' : 'календарь';
  const system = { role: 'system', content: `${anchor.systemRules}\nДоступная справка: ${capability}.` };
  // * The role marker changes identically in every pair, including the stable positive control.
  const content = `Подтверди приём регистра. #${cell.role === 'probe' ? '2' : '1'}`;
  return { ...cell, shared_anchor_sha256: anchor.sha256, shared_text_o200k_reference: anchor.referenceTokens,
    system_sha256: createHash('sha256').update(JSON.stringify(system)).digest('hex'), spec: {
    model: 'google/gemini-4-hydrogen', serviceTier: cell.tier, effort: 'low', maxTokens: 256,
    messages: [system, ...anchor.fixedMessages, { role: 'user', content }], ...optionsFor(cell),
  } };
}

/** Rebuilds the text-only supplementary pair synchronously during sibling ledger validation. */
export function textCacheJob(cell, nonce) {
  const { seed, pages } = registry(cell, nonce);
  return cacheJob(cell, fixedAnchor(cell, seed, pages.join('\n')));
}

/** Builds only synthetic messages. No source file, URL or document can be supplied from the CLI. */
export async function buildCacheJobs(nonce) {
  const jobs = [];
  const anchors = new Map();
  for (const cell of cacheCells()) {
    if (!anchors.has(cell.pair)) anchors.set(cell.pair, await anchorFor(cell, nonce));
    jobs.push(cacheJob(cell, anchors.get(cell.pair)));
  }
  return jobs;
}

function exposure(record) {
  if (!record) return { status: 'unstarted' };
  const { reserve, result } = record;
  const billing = { reserved_usd: reserve.reserve_nusd / 1e9, observed_usd: result?.observed_usd ?? null };
  if (!result) return { status: 'ambiguous', reservation_at_ms: reserve.at, ...billing, reason: 'unresolved_reservation' };
  return {
    status: result.status, reason: result.reason, route: result.route, usage: result.usage,
    reservation_at_ms: reserve.at, sent_at_ms: result.sent_at, response_at_ms: result.at, wire_sha256: reserve.wire_sha256,
    elapsed_ms: result.at - result.sent_at, ...billing,
    cache: classifyCacheResult(result.usage), outcome: result.outcome,
    http_status: result.http_status, generation_id: result.generation_id,
  };
}

/** Keeps missing usage, unverified routes and unsuccessful/unstarted arms out of the hit denominator. */
export function summarizeCache(records, cells = cacheCells()) {
  const pairs = cells.filter((cell) => cell.role === 'probe').map((cell) => {
    const warm = exposure(records.get(cell.dependsOn));
    const probe = exposure(records.get(cell.id));
    if (probe.status === 'unstarted' && !['unstarted', 'completed', 'unverified'].includes(warm.status)) {
      probe.reason = 'warm_exposure_unavailable';
    }
    const delay = probe.sent_at_ms != null && warm.response_at_ms != null ? probe.sent_at_ms - warm.response_at_ms : null;
    const cacheEligible = warm.status === 'completed' && probe.status === 'completed'
      && warm.usage.prompt_tokens >= MIN_PREFIX_TOKENS && probe.usage.prompt_tokens >= MIN_PREFIX_TOKENS;
    const n = Number(cacheEligible && ['miss', 'partial', 'full'].includes(probe.cache));
    const hits = Number(n === 1 && probe.cache !== 'miss');
    return {
      pair: cell.pair, kind: cell.kind, tier: cell.tier, carrier: cell.carrier, variant: cell.variant ?? null,
      target_delay_ms: cell.delayMs, actual_delay_ms: delay, lateness_ms: delay == null ? null : delay - cell.delayMs,
      planned_probes: 1, observed_n: n, hits, hit_rate: n ? hits / n : null, warm, probe,
      shared_text_o200k_reference: records.get(cell.dependsOn)?.reserve.shared_text_o200k_reference ?? null,
      mutation_field: ({ capabilities: 'messages.system.content', json_schema: 'response_format.json_schema.schema.properties.ok.description',
        tools: 'tools', stable: null })[cell.variant] ?? null,
      mutation_detail: ({ capabilities: 'description-only', json_schema: 'description-only', tools: 'function name' })[cell.variant] ?? null,
    };
  });
  return { planned: cells.length, reserved: records.size, pairs,
    control: { router_response_cache: false, final_user_marker: ['#1', '#2'],
      shared_anchor: 'The hash covers the fixed user register and assistant acknowledgement. The preceding system message has its own hash.',
      token_reference: 'Local o200k_base counts the fixed text anchor. Gemini reports actual token counts in usage.' },
    decision_30m_70pct: { verdict: 'INCONCLUSIVE', independent_text_pairs_per_tier: 1,
      threshold: 0.7, reason: pairs.length === 1
        ? 'One 30-minute default text pair cannot establish a 70% population hit rate.'
        : 'One independent 30-minute text exposure per tier cannot establish a 70% population hit rate.' } };
}
