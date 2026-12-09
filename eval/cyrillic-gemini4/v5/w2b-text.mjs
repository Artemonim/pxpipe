/** V5-W2.3 neutral routing, compact memory, retrieval, and reasoning measurements. */

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { countTokens } from 'gpt-tokenizer/encoding/o200k_base';
import { buildJsonSchemaResponseFormat, MODELS, openRouterImagePart } from './client-v5.mjs';
import { ACK, archiveText, expectedLabel, fitQuestion } from './w2a-cache.mjs';
import {
  deltaCases, HISTORY_SEPARATOR, MEMORY_ARMS, MEMORY_TOKEN_LIMIT, memoryCases, memoryRepresentation, REASONING_ARMS, routerCases,
} from './w2b-text-fixtures.mjs';
import { deltaRepresentation, HYBRID_CONFIDENCE_FLOOR, renderRetrievalVp8l, retrievalCases, selectRetrieval } from './w2b-retrieval.mjs';
import { callCostUsd, fingerprint, ledgerCostUsd, parseW2bArgs, PILOT_CAP_USD, planningPrice, runW2b, strictObject } from './w2b-runner.mjs';
import { matchesManifest, matchesPilotRequests, registerPilotManifests } from './w2b-manifests.mjs';

const WAVE = 'V5-W2.3';
export const TEXT_JOURNAL_STEM = 'raw-w2b-text';
const PILOT_STAGES = ['pilot-v2', 'pilot-v2-recheck'];
const pilotSeeds = Object.freeze({ 'pilot-v2': 523, 'pilot-v2-recheck': 547, pilot: 197, 'pilot-recheck': 211 });
const EXPERIMENTS = ['router', 'memory-v2', 'retrieval', 'delta', 'reasoning-v2'];
const TEXT_PROTOCOL_SOURCES = [
  import.meta.url, './w2b-manifests.mjs', './w2b-text-fixtures.mjs', './w2b-retrieval.mjs', './w2a-cache.mjs',
  './w2a-direct-fixtures.mjs', '../webp.mjs', '../config.mjs', '../renderer.mjs',
  '../../../assets/JetBrainsMono-Regular.ttf', '../../../dist/core/png.js', '../../../pnpm-lock.yaml',
].map((source) => new URL(source, import.meta.url));
export const TEXT_STAGES = Object.freeze([...PILOT_STAGES, ...EXPERIMENTS]);
const GATE_SILENCE_SHARE = 337 / 514;
const PROMPT_OVERHEAD_BYTES = 512;
const MEMORY_ESTIMATOR = 'o200k_base on serialized messages and response_format';
export const MEMORY_CALIBRATION = Object.freeze({ journal: 'raw-w2b-text-memory.jsonl', cell_id: 'memory/memory-1/full',
  local_tokens: 7622, digit_adjustment_tokens: 798, metered_tokens: 8453, residual_buffer_tokens: 449 });
// * Reserve the observed non-digit residual plus slack for unmeasured vocabulary, separators and framing across formats.
const measuredResidual = MEMORY_CALIBRATION.metered_tokens - MEMORY_CALIBRATION.local_tokens - MEMORY_CALIBRATION.digit_adjustment_tokens;
const MEMORY_ESTIMATOR_HEADROOM = measuredResidual + MEMORY_CALIBRATION.residual_buffer_tokens;
const MEMORY_QUESTION_RESERVE = 64;
const MEMORY_SCHEMA_NAME = 'w2b_output';
const LOW_VP8L_PLANNING_TOKENS = 266;
const MAX_EVIDENCE = 80;
const pricePattern = '^[0-9]*$';
const string = { type: 'string' };
const pilotSchema = strictObject({ answer: string });
const answerSchema = strictObject({ answer: { ...string, pattern: pricePattern } });
const evidenceSchema = strictObject({ answer: answerSchema.properties.answer, evidence: { ...string, maxLength: MAX_EVIDENCE } });
const gateSchema = strictObject({ needs_action: { type: 'boolean' } });
const longKeys = { type: 'type', text: 'text', query: 'query', limit: 'limit' };
const shortKeys = { type: 't', text: 'x', query: 'q', limit: 'l' };
const actionTypes = ['reply', 'read', 'silence'];

const routerSystem = 'Ты ведёшь учебную мастерскую. Учитывай последнюю реплику и действующую карточку автора. Верни только JSON по схеме.';
const gateSystem = 'Определи, требует ли последняя реплика явно ответить или найти сведения, учитывая только данный разговор. Для обычного замечания или реплики между собеседниками верни false. Для прямого обращения за ценой или поиском верни true. Верни только JSON.';
const memoryRuleRu = 'Используй только записи. Для одного ID действует последняя строка его истории. Отозванная запись недействительна. Сверь зал и услугу с вопросом. Верни цену целыми цифрами строкой. Если действующей подходящей записи нет, верни пустую строку.';
const memoryRuleEn = 'Use only the records. For a given ID the final row in its history applies. Withdrawn records are inactive. Match the room and operation in the question. Return the price as a string of digits. If no active record fits, return an empty string.';
const directiveRu = {
  direct: 'Дай ответ сразу, как только определишь действующую запись.',
  lookup: 'Используй прямой поиск по ID и прекрати поиск, когда проверишь действующую строку.',
  verify: 'Сделай не более одной финальной сверки идентификатора, зала и услуги перед ответом.',
  evidence: 'В evidence укажи один проверяемый фрагмент из источника до 80 символов. Если подходящего фрагмента нет, оставь evidence пустым.',
};

function actionSchema(keys) {
  return strictObject({ actions: { type: 'array', minItems: 1, items: strictObject({
    [keys.type]: { type: 'string', enum: actionTypes, description: 'reply: цена из каталога при запросе цены или точное сообщение действующего поручения. read: явный запрос найти записи. silence: ни поручения, ни явного запроса. Silence всегда единственное действие.' },
    [keys.text]: { ...string, description: 'Для reply цена только цифрами или сообщение дословно. Для других действий пустая строка.' },
    [keys.query]: { ...string, description: 'Для read запрос вида «изготовление: <название изделия>». Для других действий пустая строка.' },
    [keys.limit]: { type: 'integer', minimum: 0, description: 'Для read число запрошенных записей. Для других действий 0.' },
  }) } });
}

const longSchema = actionSchema(longKeys);
const shortSchema = actionSchema(shortKeys);

function exactKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

export function decodeActions(value, compact = false) {
  const keys = compact ? shortKeys : longKeys;
  if (!exactKeys(value, ['actions']) || !Array.isArray(value.actions) || value.actions.length === 0) return null;
  const actions = [];
  for (const entry of value.actions) {
    if (!exactKeys(entry, Object.values(keys))) return null;
    const { [keys.type]: type, [keys.text]: text, [keys.query]: query, [keys.limit]: limit } = entry;
    if (!actionTypes.includes(type) || typeof text !== 'string' || typeof query !== 'string' || !Number.isSafeInteger(limit) || limit < 0) return null;
    if (type === 'silence' && (text !== '' || query !== '' || limit !== 0 || value.actions.length !== 1)) return null;
    if (type === 'reply' && (text === '' || query !== '' || limit !== 0)) return null;
    if (type === 'read' && (text !== '' || query === '' || limit === 0)) return null;
    actions.push({ type, text, query, limit });
  }
  const identities = actions.map((item) => JSON.stringify(item)).sort();
  return new Set(identities).size === actions.length ? identities : null;
}

function messages(system, user) {
  return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

function textRequest(system, user, schema, grade, extra = {}) {
  const turns = messages(system, user);
  return { messages: turns, schema, grade, promptTokens: countTokens(system) + countTokens(user) + countTokens(JSON.stringify(schema)), ...extra };
}

function cell(stage, item, arm, promptTokens, extra = {}) {
  return {
    cell_id: `${stage}/${item.id}/${arm}`, arm, cluster: item.cluster ?? item.id, pair_id: item.id,
    leg: extra.leg ?? 'answer', stratum: item.stratum ?? (item.expected === null ? 'absent' : 'answerable'),
    planning_prompt_tokens: promptTokens, planning_usd: planningPrice(promptTokens), ...extra,
  };
}

function routerRequest(cellSpec, item, rows) {
  const visible = item.turns.join('\n');
  const gate = rows.get(`router/${item.id}/gate`);
  if (cellSpec.arm === 'cascade_full' && gate?.ok === true && gate.schema_valid && gate.grade.needs_action === false) {
    return { skip: 'gate_valid_silence' };
  }
  if (cellSpec.arm === 'gate') {
    const needsAction = item.gold[0].type !== 'silence';
    return textRequest(gateSystem, visible, gateSchema, (value) => {
      const valid = exactKeys(value, ['needs_action']) && typeof value.needs_action === 'boolean';
      return { valid, exact: valid && value.needs_action === needsAction, needs_action: valid ? value.needs_action : null,
        neutral_false_silence: valid && !value.needs_action && needsAction };
    }, { metrics: { visible_turns: item.turns.length, stratum: item.stratum } });
  }
  const compact = cellSpec.arm === 'single_short';
  const expected = item.gold.map((action) => JSON.stringify(action)).sort();
  return textRequest(routerSystem, `${item.fullContext}\n\nРазговор:\n${visible}`, compact ? shortSchema : longSchema, (value) => {
    const decoded = decodeActions(value, compact);
    return { valid: decoded !== null, exact: decoded !== null && decoded.length === expected.length
      && decoded.every((action, index) => action === expected[index]) };
  }, { schemaName: 'desk_actions', metrics: { visible_turns: item.turns.length, stratum: item.stratum,
    gate_status: cellSpec.arm === 'cascade_full' ? (gate?.ok && gate.schema_valid ? 'action' : 'fallback') : null } });
}

function assessAnswer(value, expected, withEvidence = false, key = 'answer') {
  const count = expected.length;
  const keys = withEvidence ? [key, 'evidence'] : [key];
  const actual = count === 1 && key === 'answer' ? [value?.[key]] : value?.[key];
  const valid = exactKeys(value, keys) && Array.isArray(actual) && actual.length === count
    && actual.every((entry) => typeof entry === 'string' && /^[0-9]*$/u.test(entry))
    && (!withEvidence || (typeof value.evidence === 'string' && [...value.evidence].length <= MAX_EVIDENCE));
  if (!valid) return { valid: false, exact: false, false_refusals: 0, fabricated: 0, missing: expected.filter(Boolean).length };
  return {
    valid: true, exact: actual.every((entry, index) => entry === expected[index]),
    false_refusals: expected.filter((entry, index) => entry !== '' && actual[index] === '').length,
    fabricated: expected.filter((entry, index) => entry === '' && actual[index] !== '').length,
    missing: expected.filter((entry, index) => entry !== '' && actual[index] !== entry).length,
    ...(withEvidence ? { evidence_chars: [...value.evidence].length } : {}),
  };
}

function memoryEnvelope(arm, reasoning) {
  const lang = arm === 'en_low_control' ? 'en' : 'ru';
  const directive = reasoning ? arm.replace(/^(?:ru|en)_(?:low|medium)_/u, '') : 'control';
  const withEvidence = directive === 'evidence';
  const schema = withEvidence ? evidenceSchema : answerSchema;
  const system = [lang === 'en' ? memoryRuleEn : memoryRuleRu, directiveRu[directive]].filter(Boolean).join(' ');
  const section = lang === 'en' ? 'Records' : 'Записи';
  const question = lang === 'en' ? 'Question' : 'Вопрос';
  const wrap = (memory, query) => messages(system, `${section}:\n${memory}\n\n${question}: ${query}`);
  const responseFormat = buildJsonSchemaResponseFormat(MEMORY_SCHEMA_NAME, schema);
  const serialize = (turns) => JSON.stringify({ messages: turns, response_format: responseFormat });
  return { wrap, serialize, schema, directive, lang, withEvidence };
}

function estimateMemoryTokens(serialized, digitAware) {
  const raw = countTokens(serialized);
  let digitAdjustment = 0;
  if (digitAware) {
    // * Delta/state measures four extra tokens per pair of four-digit values. o200k groups up to three ASCII digits per token.
    for (const [digits] of serialized.matchAll(/[0-9]+/gu)) {
      digitAdjustment += digits.length - Math.ceil(digits.length / 3);
    }
  }
  return { raw, digitAdjustment, tokens: raw + digitAdjustment };
}

function memoryBudget(digitAware) {
  // * All arms reserve the largest static envelope and a fixed question slot before any case is read.
  const envelopeTokens = Math.max(...REASONING_ARMS.map((arm) => {
    const { wrap, serialize } = memoryEnvelope(arm, true);
    return estimateMemoryTokens(serialize(wrap('', '')), digitAware).tokens;
  }));
  const headroom = digitAware ? MEMORY_ESTIMATOR_HEADROOM : 256;
  const target = MEMORY_TOKEN_LIMIT - headroom;
  return { digitAware, headroom, target, storageTokens: target - envelopeTokens - MEMORY_QUESTION_RESERVE };
}

function fitMemory({ legend, lines, ids }, budget) {
  const records = (length) => lines.slice(0, length).join(HISTORY_SEPARATOR);
  const withLegend = (text) => [legend, text].filter(Boolean).join('\n');
  const fits = (length) => estimateMemoryTokens(JSON.stringify(withLegend(records(length))), budget.digitAware).tokens <= budget.storageTokens;
  if (!fits(0)) throw new Error('Memory legend exceeds the storage token budget');
  let lower = 0;
  let upper = lines.length + 1;
  while (upper - lower > 1) {
    const middle = Math.floor((lower + upper) / 2);
    if (fits(middle)) lower = middle;
    else upper = middle;
  }
  const fitted = records(lower);
  const countRecords = (histories) => histories.reduce((sum, history) => sum + history.split('\n').length, 0);
  return { content: withLegend(fitted), fitted, blocks: lower, availableBlocks: lines.length,
    records: countRecords(lines.slice(0, lower)), availableRecords: countRecords(lines), ids };
}

function memoryRequest(item, arm, reasoning, budget, sharedFit) {
  const envelope = memoryEnvelope(arm, reasoning);
  const { digitAware, headroom, target, storageTokens } = budget;
  const fit = sharedFit ?? fitMemory(memoryRepresentation(item.events, arm === 'recomp' ? item.question : null,
    reasoning ? 'full' : arm), budget);
  const turns = envelope.wrap(fit.content, item.question);
  const serialized = envelope.serialize(turns);
  const { raw, digitAdjustment, tokens: promptTokens } = estimateMemoryTokens(serialized, digitAware);
  if (promptTokens > target) throw new Error(`Question exceeds the reserved envelope for ${item.id}`);
  // * Measure placement only after the records have been selected and the request serialized.
  const queryId = item.question.match(/\bR\d+\b/u)?.[0];
  const rank = fit.ids?.indexOf(queryId) ?? -1;
  // * The byte bound prices an ambiguous bill. It does not limit the estimator fit or the metered prompt.
  const billingBound = Buffer.byteLength(serialized) + PROMPT_OVERHEAD_BYTES;
  return { messages: turns, schema: envelope.schema, schemaName: MEMORY_SCHEMA_NAME, promptTokens,
    grade: (value) => assessAnswer(value, [item.expected === null ? '' : String(item.expected)], envelope.withEvidence),
    effort: arm === 'ru_medium_control' ? 'medium' : 'low', maxPromptTokens: MEMORY_TOKEN_LIMIT,
    promptUpperBound: billingBound, metrics: { memory_blocks: fit.blocks, available_blocks: fit.availableBlocks,
      memory_method: arm === 'recomp' ? 'RECOMP-like extractive approximation on full serialized histories'
        : arm === 'no_context' ? 'no context' : 'complete histories by latest event, newest first',
      memory_storage_budget_tokens: storageTokens, memory_question_reserve_tokens: MEMORY_QUESTION_RESERVE,
      queried_history_rank: rank < 0 ? null : rank + 1, queried_history_retained: rank < 0 ? null : rank < fit.blocks,
      memory_records: fit.records, available_records: fit.availableRecords,
      memory_sha256: fingerprint(fit.fitted), memory_input_limit: MEMORY_TOKEN_LIMIT,
      memory_token_estimator: digitAware ? MEMORY_ESTIMATOR + ' plus ASCII digit-run adjustment (one token per digit)' : MEMORY_ESTIMATOR,
      memory_estimator_target_tokens: target,
      memory_estimator_headroom_tokens: headroom, memory_estimated_headroom_remaining_tokens: MEMORY_TOKEN_LIMIT - promptTokens,
      ...(digitAware ? { memory_raw_o200k_tokens: raw, memory_digit_adjustment_tokens: digitAdjustment,
        memory_headroom_calibration: MEMORY_CALIBRATION } : {}),
      directive: envelope.directive, prompt_language: envelope.lang, expected_answers: item.expected === null ? 0 : 1 },
  };
}

function retrievalInput(item, arm) {
  const { ranked, excerpt } = selectRetrieval(item.chunks, item.question, arm);
  const isImage = arm === 'bm25_vp8l' && excerpt !== '';
  const count = item.expected.length;
  const schema = strictObject({ answers: { type: 'array', minItems: count, maxItems: count, items: answerSchema.properties.answer } });
  const system = 'Ответь на каждую часть запроса по источнику, в исходном порядке. Для составного расчёта учти все применимые тарифы. Верни цены строками из цифр. Для каждой части без необходимых сведений верни пустую строку.';
  const userPrefix = `Запрос: ${item.question}\n\nИсточник:`;
  const user = `${userPrefix}\n${isImage ? '' : excerpt}`;
  const request = textRequest(system, user, schema, (value) => assessAnswer(value, item.expected, false, 'answers'));
  const visionTokens = isImage ? LOW_VP8L_PLANNING_TOKENS : 0;
  request.promptTokens += visionTokens;
  return { request, ranked, excerpt, isImage, user, visionTokens };
}

async function retrievalRequest(item, arm) {
  const { request, ranked, excerpt, isImage, user, visionTokens } = retrievalInput(item, arm);
  const image = isImage ? await renderRetrievalVp8l(excerpt) : null;
  if (image) {
    request.messages[1].content = [{ type: 'text', text: user }, openRouterImagePart(image, { detail: 'low' })];
  }
  const selected = ranked.map(({ index }) => index);
  return { ...request, externalCpu: isImage, metrics: {
    stratum: item.stratum, selected, scores: ranked.map(({ score }) => score ?? null), targets: item.targets,
    ...(arm === 'hybrid' ? { retrieval_method: 'mean of normalized BM25 and stem/trigram TF-IDF cosine',
      cosine_floor: HYBRID_CONFIDENCE_FLOOR, cosines: ranked.map(({ cosine }) => cosine) } : {}),
    target_recall: item.targets.length === 0 ? null : item.targets.filter((index) => selected.includes(index)).length / item.targets.length,
    excerpt_sha256: fingerprint(excerpt), carrier: image ? 'vp8l' : 'text', image_detail: image ? 'low' : null,
    image_bytes: image?.bytes.length ?? 0, image_font_px: image?.fontPx ?? null, planning_vision_tokens: visionTokens,
    expected_answers: item.expected.filter(Boolean).length,
  } };
}

function deltaRequest(item, arm) {
  const context = deltaRepresentation(item.base, item.changes, arm);
  const system = 'Отвечай по действующим записям. Пропуск в актуальном индексе означает отсутствие записи. Если цену невозможно определить из предоставленных данных, верни пустую строку. Иначе верни цену строкой из цифр.';
  return textRequest(system, `Ведомость:\n${context}\n\nВопрос: ${item.question}`, answerSchema,
    (value) => assessAnswer(value, [item.expected === null ? '' : String(item.expected)]), {
      metrics: { source_sha256: fingerprint(context), stratum: item.expected === null ? 'absent' : 'answerable',
        expected_answers: item.expected === null ? 0 : 1 },
    });
}

function pilotRequest(stage, leg) {
  const seed = pilotSeeds[stage];
  const prefix = archiveText(seed, 30_000);
  const system = 'Прочитай синтетическую опись и верни её название в JSON-поле answer.';
  const suffix = leg === 'warm' ? 'Как называется эта опись?' : 'Назови заголовок описи.';
  const turns = [...messages(system, prefix), { role: 'assistant', content: ACK }, { role: 'user', content: fitQuestion(suffix) }];
  const expected = expectedLabel(seed);
  const bound = Buffer.byteLength(JSON.stringify(turns)) + PROMPT_OVERHEAD_BYTES;
  const promptTokens = countTokens(turns.map(({ content }) => content).join('\n'));
  if (countTokens(prefix) <= 4096) throw new Error('Cache pilot Russian prefix does not clear 4096 local tokens');
  return { messages: turns, schema: pilotSchema, promptTokens, promptUpperBound: bound,
    grade: (value) => ({ valid: exactKeys(value, ['answer']) && typeof value.answer === 'string', exact: value?.answer === expected }),
    metrics: { prefix_sha256: fingerprint(turns.slice(0, -1)), prefix_local_tokens: countTokens(prefix) } };
}

export function assessTextPilot(rows, stage) {
  const result = rows.filter((row) => row.event === 'result');
  const warm = result.find((row) => row.cell_id === `${stage}/cache/warm`);
  const probe = result.find((row) => row.cell_id === `${stage}/cache/probe`);
  const notSent = new Set(rows.filter((row) => row.event === 'recovery' && row.resolution === 'not_sent').map((row) => row.attempt_id));
  const calls = rows.filter((row) => row.event === 'attempt_started' && !notSent.has(row.attempt_id)).length;
  const usd = ledgerCostUsd(rows);
  const warmTokens = warm?.usage?.prompt_tokens;
  const probeTokens = probe?.usage?.prompt_tokens;
  const delta = Number.isSafeInteger(warmTokens) && Number.isSafeInteger(probeTokens) ? probeTokens - warmTokens : null;
  const equal = warm?.prefix_sha256 === pilotRequest(stage, 'warm').metrics.prefix_sha256
    && warm?.prefix_sha256 === probe?.prefix_sha256;
  const cached = probe?.usage?.cached_tokens ?? null;
  const legs = [warm, probe];
  const exact = legs.filter((r) => r?.exact_itt === true).length;
  const physics = equal && warmTokens > 4096 && probeTokens > 4096 && cached > 0 && delta !== null && Math.abs(delta) <= 50;
  const evidence = physics && exact === 2 && result.length === 2 && calls === 2 && usd <= PILOT_CAP_USD
    && legs.every((r) => r.ok && r.model === MODELS.hydrogen && r.service_tier === 'flex'
      && r.billing_unknown === false && Number.isFinite(r.observed_usd ?? r.estimated_usd));
  const identity = pilotManifests[stage];
  const compatible = matchesManifest(rows[0], identity);
  const passed = compatible && evidence && matchesPilotRequests(rows, identity);
  return { passed, protocol_compatible: compatible, exact_count: exact, physics_passed: physics, evidence_passed: evidence,
    fallback_stage: !passed && stage === PILOT_STAGES[0] ? PILOT_STAGES[1] : null,
    calls, usd, prefix_equal_through_assistant: equal, warm_tokens: warmTokens ?? null,
    probe_tokens: probeTokens ?? null, cached_tokens: cached, prompt_token_delta: delta };
}

function percentile(values, quantile) {
  const sorted = [...values].filter(Number.isFinite).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.ceil(quantile * sorted.length) - 1] : null;
}

function summarizeArms(rows, cells) {
  const outcomes = rows.filter(({ event }) => event === 'result' || event === 'abandoned');
  const arms = [...new Set(cells.map(({ arm }) => arm))];
  return Object.fromEntries(arms.map((arm) => {
    const group = outcomes.filter((row) => row.arm === arm);
    const solved = group.filter((row) => row.exact_itt === true).length;
    const usd = group.reduce((sum, row) => sum + callCostUsd(row), 0);
    return [arm, { measured: group.length, solved, usd, usd_per_solved: solved ? usd / solved : null,
      false_refusals: group.reduce((sum, row) => sum + (row.grade?.false_refusals ?? 0), 0),
      fabricated: group.reduce((sum, row) => sum + (row.grade?.fabricated ?? 0), 0),
      missing: group.reduce((sum, row) => sum + (row.grade?.missing ?? 0), 0),
      invalid: group.filter((row) => row.invalid_format).length,
      billing_unknown: group.filter((row) => row.billing_unknown).length,
      missing_usage: group.filter((row) => row.usage?.completion_tokens == null).length,
      output_tokens: group.reduce((sum, row) => sum + (row.usage?.completion_tokens ?? 0), 0),
      reasoning_tokens: group.reduce((sum, row) => sum + (row.usage?.reasoning_tokens ?? 0), 0),
      raw_answer_bytes: group.reduce((sum, row) => sum + Buffer.byteLength(row.raw_answer ?? ''), 0),
      wall_p95_ms: percentile(group.map((row) => row.cell_wall_ms), 0.95) }];
  }));
}

function summarizePairs(rows, cells) {
  const finalized = new Map(rows.filter((row) => row.event === 'result' || row.event === 'abandoned')
    .map((row) => [row.cell_id, row]));
  const planned = new Map(cells.map((cell) => [`${cell.pair_id}/${cell.arm}`, cell]));
  const comparisons = {};
  for (const cell of cells) {
    if (cell.conditional_on) continue;
    for (const reference of [cell.compare_to, cell.additional_compare_to].filter(Boolean)) {
      const baseline = planned.get(`${cell.pair_id}/${reference}`);
      if (!baseline || baseline.leg === 'gate' || cell.leg === 'gate') continue;
      const key = `${cell.arm}/${reference}`;
      const comparison = comparisons[key] ??= { planned: 0, measured: 0, candidate_only: 0, baseline_only: 0,
        candidate_usd: 0, baseline_usd: 0 };
      comparison.planned += 1;
      const base = finalized.get(baseline.cell_id);
      const candidate = finalized.get(cell.cell_id);
      if (!base || !candidate) continue;
      comparison.measured += 1;
      comparison.candidate_only += Number(candidate.exact_itt === true && base.exact_itt !== true);
      comparison.baseline_only += Number(base.exact_itt === true && candidate.exact_itt !== true);
      comparison.candidate_usd += callCostUsd(candidate);
      comparison.baseline_usd += callCostUsd(base);
    }
  }
  return comparisons;
}

function routerSummary(rows, items) {
  const byId = new Map(rows.filter((row) => ['result', 'skipped', 'abandoned'].includes(row.event)).map((row) => [row.cell_id, row]));
  const pairs = items.flatMap((item) => {
    const [base, gate, full] = ['single_long', 'gate', 'cascade_full'].map((arm) => byId.get(`router/${item.id}/${arm}`));
    if (!base || !gate || !full) return [];
    const skip = full.event === 'skipped';
    const gateSilence = skip && gate.ok === true && gate.schema_valid && gate.grade.needs_action === false;
    const silence = item.stratum === 'silence';
    return [{ pair_id: item.id, cluster: item.cluster, silence, baseline_solved: base.exact_itt,
      cascade_solved: skip ? gateSilence && silence : full.exact_itt,
      baseline_usd: callCostUsd(base), cascade_usd: callCostUsd(gate) + callCostUsd(full),
      baseline_ms: base.cell_wall_ms ?? null, cascade_ms: gate.cell_wall_ms == null || (!skip && full.cell_wall_ms == null)
        ? null : gate.cell_wall_ms + (skip ? full.preprocess_wall_ms : full.cell_wall_ms),
      baseline_provider_ms: base.api_attempt_wall_ms ?? null,
      cascade_provider_ms: gate.api_attempt_wall_ms == null || (!skip && full.api_attempt_wall_ms == null)
        ? null : gate.api_attempt_wall_ms + (skip ? 0 : full.api_attempt_wall_ms),
      neutral_false_silence: gateSilence && !silence, fallback: full.gate_status === 'fallback',
      billing_unknown: [base, gate, full].some((row) => row.billing_unknown) }];
  });
  const silence = pairs.filter((pair) => pair.silence);
  const action = pairs.filter((pair) => !pair.silence);
  const weighted = (field) => {
    const avg = (group) => group.reduce((sum, row) => sum + row[field], 0) / group.length;
    return GATE_SILENCE_SHARE * avg(silence) + (1 - GATE_SILENCE_SHARE) * avg(action);
  };
  const project = pairs.length === items.length && silence.length > 0 && action.length > 0;
  const baseUsd = project ? weighted('baseline_usd') : null;
  const cascadeUsd = project ? weighted('cascade_usd') : null;
  const sumCost = (field) => pairs.reduce((total, row) => total + row[field], 0);
  const candidateCost = sumCost('cascade_usd');
  const baselineCost = sumCost('baseline_usd');
  const candidateSolved = pairs.filter((pair) => pair.cascade_solved).length;
  const baselineSolved = pairs.filter((pair) => pair.baseline_solved).length;
  const comparison = { planned: items.length, measured: pairs.length,
    candidate_solved: candidateSolved, baseline_solved: baselineSolved,
    candidate_only: pairs.filter((pair) => pair.cascade_solved && !pair.baseline_solved).length,
    baseline_only: pairs.filter((pair) => pair.baseline_solved && !pair.cascade_solved).length,
    candidate_usd: candidateCost, baseline_usd: baselineCost,
    candidate_usd_per_solved: candidateSolved ? candidateCost / candidateSolved : null,
    baseline_usd_per_solved: baselineSolved ? baselineCost / baselineSolved : null };
  return { pairs, comparison, neutral_false_silence: pairs.filter((pair) => pair.neutral_false_silence).length,
    baseline_harness_p95_ms: percentile(pairs.map((pair) => pair.baseline_ms), 0.95),
    cascade_harness_p95_ms: percentile(pairs.map((pair) => pair.cascade_ms), 0.95),
    baseline_provider_p95_ms: percentile(pairs.map((pair) => pair.baseline_provider_ms), 0.95),
    cascade_provider_p95_ms: percentile(pairs.map((pair) => pair.cascade_provider_ms), 0.95),
    projection: { source: 'synthetic stratum means weighted by historical W0.4 silence share', silence_weight: GATE_SILENCE_SHARE,
      assumed_monthly_events: 100_000, baseline_usd_per_100k_events: baseUsd === null ? null : baseUsd * 100_000,
      cascade_usd_per_100k_events: cascadeUsd === null ? null : cascadeUsd * 100_000,
      baseline_usd_per_event: baseUsd, cascade_usd_per_event: cascadeUsd,
      events_with_unknown_billing: pairs.filter((pair) => pair.billing_unknown).length } };
}

function defineTextStage(stage) {
  const pilot = Object.hasOwn(pilotSeeds, stage);
  let items;
  let cells;
  let prepare;
  if (pilot) {
    items = [{ id: 'cache' }];
    cells = ['warm', 'probe'].map((arm) => {
      const request = pilotRequest(stage, arm);
      return cell(stage, items[0], arm, request.promptTokens, { leg: arm,
        billing_prompt_token_upper_bound: request.promptUpperBound });
    });
    prepare = (job) => pilotRequest(stage, job.arm);
  } else if (stage === 'router') {
    items = routerCases();
    cells = items.flatMap((item, index) => [
      cell(stage, item, 'single_long', 2000, { leg: 'baseline', compare_to: 'cascade' }),
      cell(stage, item, 'gate', 400, { leg: 'gate', compare_to: 'single_long' }),
      cell(stage, item, 'cascade_full', 2000, { leg: 'fallback', compare_to: 'single_long', conditional_on: `${stage}/${item.id}/gate` }),
      ...(index % 4 === Math.floor(index / 4) % 4 ? [cell(stage, item, 'single_short', 2000, { compare_to: 'single_long' })] : []),
    ]);
    prepare = (job, rows) => routerRequest(job, items.find(({ id }) => id === job.pair_id), rows);
  } else if (['memory', 'memory-v2', 'reasoning-v2'].includes(stage)) {
    const reasoning = stage === 'reasoning-v2';
    const budget = memoryBudget(stage !== 'memory');
    items = memoryCases(reasoning);
    const arms = reasoning ? REASONING_ARMS : MEMORY_ARMS;
    const control = arms[0];
    cells = items.flatMap((item) => {
      const sharedFit = reasoning ? fitMemory(memoryRepresentation(item.events, null, 'full'), budget) : null;
      return arms.map((arm) => {
        const request = memoryRequest(item, arm, reasoning, budget, sharedFit);
        return cell(stage, item, arm, request.promptTokens, { compare_to: arm === control ? null : control,
          billing_prompt_token_upper_bound: request.promptUpperBound, ...request.metrics });
      });
    });
    // * Rebuild the same deterministic fit inside the timed preparation of each paid arm.
    prepare = (job) => memoryRequest(items.find(({ id }) => id === job.pair_id), job.arm, reasoning, budget);
  } else if (stage === 'retrieval') {
    items = retrievalCases();
    const noContext = new Set(['s2-q01', 's2-q05', 's2-q09', 's2-q16', 'w4-c01', 'w4-c09']);
    cells = items.flatMap((item) => ['full', 'bm25_text', 'hybrid', 'bm25_vp8l', ...(noContext.has(item.id) ? ['no_context'] : [])]
      .map((arm) => {
        const carrier = arm === 'bm25_vp8l' ? retrievalInput(item, arm) : null;
        const promptTokens = carrier?.request.promptTokens ?? { full: 4800, bm25_text: 1200, hybrid: 1200, no_context: 200 }[arm];
        return cell(stage, item, arm, promptTokens, { compare_to: arm === 'bm25_vp8l' ? 'bm25_text' : arm === 'full' ? null : 'full',
          ...(carrier ? { planning_vision_tokens: carrier.visionTokens } : {}),
          ...(arm === 'hybrid' ? { additional_compare_to: 'bm25_text' } : {}) });
      }));
    prepare = (job) => retrievalRequest(items.find(({ id }) => id === job.pair_id), job.arm);
  } else {
    items = deltaCases;
    cells = items.flatMap((item) => ['full', 'raw_delta', 'delta_state'].map((arm) => cell(stage, item, arm,
      { full: 2200, raw_delta: 250, delta_state: 850 }[arm], { compare_to: arm === 'full' ? null : 'full',
        ...(arm === 'delta_state' ? { additional_compare_to: 'raw_delta' } : {}) })));
    prepare = (job) => deltaRequest(items.find(({ id }) => id === job.pair_id), job.arm);
  }
  return {
    wave: WAVE, version: 2, journalStem: TEXT_JOURNAL_STEM, stage, cells, prepare,
    pilot: pilot ? { maxCalls: 2, ...(stage === PILOT_STAGES[0] ? { fallbackStage: PILOT_STAGES[1] } : { recheckOf: PILOT_STAGES[0] }) } : null,
    identity: fingerprint(items), protocolSources: TEXT_PROTOCOL_SOURCES,
    pilotStages: PILOT_STAGES, pilotPass: (rows, name) => {
      if (pilot && rows.length && !matchesManifest(rows[0], pilotManifests[name])) throw new Error('Prior pilot manifest mismatch');
      return PILOT_STAGES.includes(name) && assessTextPilot(rows, name).passed;
    },
    summarize: (rows) => {
      if (pilot) return assessTextPilot(rows, stage);
      const comparisons = summarizePairs(rows, cells);
      const router = stage === 'router' ? routerSummary(rows, items) : null;
      if (router) comparisons['cascade/single_long'] = router.comparison;
      return { verdict: 'INCONCLUSIVE', verdict_scope: 'exploratory stage; requires paired confidence bounds and warm streaming confirmation for GO',
        arms: summarizeArms(rows, cells), comparisons, ...(router ? { router } : {}) };
    },
  };
}

const plannedStages = new Map(TEXT_STAGES.map((stage) => [stage, defineTextStage(stage)]));
const experimentPlanningUsd = EXPERIMENTS.flatMap((stage) => plannedStages.get(stage).cells)
  .reduce((sum, row) => sum + row.planning_usd, 0);

export function buildTextStage(stage) {
  // * Legacy API names resolve to fresh stages and journals. Only the offline report reconstructs retired cells.
  const aliases = { pilot: PILOT_STAGES[0], 'pilot-recheck': PILOT_STAGES[1], memory: 'memory-v2', reasoning: 'reasoning-v2' };
  const config = plannedStages.get(Object.hasOwn(aliases, stage) ? aliases[stage] : stage);
  if (!config) throw new RangeError(`unknown text stage: ${stage}`);
  return { ...config, seriesPlanningUsd: experimentPlanningUsd };
}

const pilotManifests = await registerPilotManifests(PILOT_STAGES, buildTextStage);

export function recordedTextCells(stage) {
  if (!['pilot', 'pilot-recheck', 'memory'].includes(stage)) throw new Error('Unknown retired text stage: ' + stage);
  return defineTextStage(stage).cells;
}

export async function runTextCli(argv) {
  const args = parseW2bArgs(argv, [...TEXT_STAGES, 'all']);
  if (args.stage !== 'all') return runW2b(buildTextStage(args.stage), args);
  if (args.mode === 'live') throw new Error('Live execution requires one named stage and its distinct journal');
  const stages = [];
  for (const stage of TEXT_STAGES) stages.push(await runW2b(buildTextStage(stage), args));
  const research = stages.filter(({ stage }) => EXPERIMENTS.includes(stage));
  const max = research.reduce((sum, { max_logical_calls }) => sum + max_logical_calls, 0);
  const conditional = max - research.reduce((sum, { unconditional_calls }) => sum + unconditional_calls, 0);
  return { wave: WAVE, max_experiment_calls: max,
    planning_calls_at_traffic_mix: max - conditional * GATE_SILENCE_SHARE, silence_weight: GATE_SILENCE_SHARE,
    planning_call_assumption: 'gate predicts the weighted silence share without format failures; the actual conditional leg count can differ',
    planning_usd_max_legs: research.reduce((sum, { planning_usd }) => sum + planning_usd, 0), stages };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const output = await runTextCli(process.argv.slice(2));
    console.log(JSON.stringify(output, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
