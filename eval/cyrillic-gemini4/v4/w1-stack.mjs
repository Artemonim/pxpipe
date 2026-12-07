import { countTokens } from 'gpt-tokenizer/encoding/o200k_base';
import { canonicalJson, validateActionsPayloadSafe } from '../v2/score-v2.mjs';
import { buildStrictActionsJsonSchema } from '../v3/fixtures-v3.mjs';
import { textPartV3 } from '../v3/openrouter-v3.mjs';
import { hash, prepareRequest } from './w1-traffic.mjs';
import { ROUTER_REGISTER, ROUTER_RULES, STACK_CAPABILITIES, STACK_ITEMS, STACK_KB } from './w1-stack-fixtures.mjs';
import { stackStatistics } from './w1-stack-results.mjs';

export const STACK_WAVE = 'w1.3';
export const STACK_ARMS = {
  s1: ['Text-full', 'Dynamic-TopK', 'Text-full+schema', 'Dynamic-TopK+schema'],
  s2: ['Text-BM25-top3', 'Text-C2-anchor'],
  memory: ['Text-full', 'BM25-top3'],
  stack: ['Old-full', 'Step1-stack'],
};
const ACTION_SCHEMA = buildStrictActionsJsonSchema();
const NUMBER_SCHEMA = { type: 'json_schema', json_schema: { name: 'price_answer', strict: true, schema: {
  type: 'object', required: ['answer'], additionalProperties: false, properties: { answer: { type: ['integer', 'null'] } },
} } };
const KB_RULE = 'Учебная справочная служба. Используй только переданный SECTION_KB. Верни ровно {"answer":целое число} в рублях или {"answer":null}, если значение для указанного вида груза не установлено. Не переноси правила на иной вид груза. При противоречии числу из вопроса верни действующее число из справочника. Для итоговой суммы учти все названные условия.';
const ANCHOR = [{ role: 'user', content: 'Context anchor' }, { role: 'assistant', content: 'Ready' }];
const byFixture = new Map(STACK_ITEMS.map((item) => [item.id, item]));
const cellById = new Map();
const groupOrders = [];
const indexedTokens = new Map();
function referenceTokens(s) {
  if (!indexedTokens.has(s)) indexedTokens.set(s, countTokens(s));
  return indexedTokens.get(s);
}

// * Rotate formulations over three passes. Space paraphrases apart and insert one independent multi-hop per nine direct questions.
function orderedKbItems(items) {
  const direct = [...Map.groupBy(items.filter((r) => r.stratum !== 'multihop'), (r) => r.cluster).values()];
  const hops = items.filter((r) => r.stratum === 'multihop');
  const result = [];
  for (let pass = 0; pass < 3; pass++) {
    for (const [i, forms] of direct.entries()) {
      result.push(forms[(pass + i) % forms.length]);
      if ((i + 1) % 9 === 0) result.push(hops[pass * 2 + Math.floor(i / 9)]);
    }
  }
  return result;
}

// * Rotate which arm appears first within each fixture.
for (const [group, arms] of Object.entries(STACK_ARMS)) {
  const orderInGroup = [];
  const groupItems = STACK_ITEMS.filter((item) => item.group === group);
  const items = group === 's2' ? orderedKbItems(groupItems) : groupItems;
  for (const [index, item] of items.entries()) {
    for (let offset = 0; offset < arms.length; offset++) {
      const arm = arms[(index + offset) % arms.length];
      const cell = { id: `${group}/${item.id}/${arm}`, group, arm, fixture: item.id, cluster: item.cluster,
        stratum: item.stratum, arm_sequence: index + 1, answerable: item.gold !== null };
      cellById.set(cell.id, cell);
      orderInGroup.push(cell);
    }
  }
  groupOrders.push(orderInGroup);
}
// * Twelve balanced blocks expose all four products of the pilot if the running budget binds early.
const sequence = Array.from({ length: 12 }, (_, block) => groupOrders.flatMap((order) => {
  const size = order.length / 12;
  return order.slice(block * size, (block + 1) * size);
})).flat();
export const stackCells = () => sequence.map((cell) => ({ ...cell }));

// * Multiset matching treats independent actions as unordered while retaining repeated or extra entries as errors.
export function gradeStack(content, gold) {
  let payload;
  try { payload = JSON.parse(content); } catch { payload = undefined; }
  const actions = Array.isArray(gold);
  const valid = actions ? validateActionsPayloadSafe(payload).valid
    : Boolean(payload && !Array.isArray(payload) && Object.keys(payload).length === 1 && Object.hasOwn(payload, 'answer')
      && (payload.answer === null || Number.isSafeInteger(payload.answer)));
  const refused = !actions && valid && payload.answer === null;
  let matched = 0;
  if (actions && valid) {
    const remaining = payload.actions.map(canonicalJson);
    for (const action of gold) {
      const i = remaining.indexOf(canonicalJson(action));
      if (i >= 0) { remaining.splice(i, 1); matched++; }
    }
  }
  return { valid, exact: valid && (actions ? matched === gold.length && payload.actions.length === gold.length : payload.answer === gold),
    refused, false_refusal: refused && gold !== null, confabulation: gold === null && valid && !refused,
    expected_actions: actions ? gold.length : null, matched_actions: actions ? matched : null,
    returned_actions: actions && valid ? payload.actions.length : null };
}

const shown = (source, refs, query, rank) => {
  if (!source || !refs) return null;
  const selected = rank ? source.top3(query) : { ids: source.ids, text: source.full };
  return { ...selected, ranked: rank, required: refs, retained: refs.filter((id) => selected.ids.includes(id)).length,
    source_tokens: referenceTokens(source.full), shown_tokens: referenceTokens(selected.text) };
};
const section = (label, content) => label + '\n' + content;
const fixtureAt = (cell) => byFixture.get(cell.fixture);

/** Assemble the same ordered sections for the historical stack and its single-factor ablations. */
export function buildJob(cell, nonce, settings = {}) {
  const { group, arm } = cell;
  const fixture = settings.item ?? fixtureAt(cell);
  const item = settings.noContext ? { user: fixture.user, gold: fixture.gold } : fixture;
  const actions = group !== 's2';
  const modern = arm === 'Step1-stack';
  const dynamic = settings.dynamic ?? (arm.startsWith('Dynamic-TopK') || modern);
  const c2 = arm === 'Text-C2-anchor';
  const fixed = settings.fixed ?? (c2 || modern || group === 's1');
  const includeSchema = settings.schema ?? (!actions || arm.endsWith('+schema') || group === 'memory' || modern);
  const sessionId = settings.sessionId ?? `w13-${hash(`${nonce}/${group}/${arm}`).slice(0, 24)}`;
  const caps = shown(STACK_CAPABILITIES, item.capRefs, item.user, dynamic);
  const kb = shown(settings.kb ?? STACK_KB, item.kbRefs, item.user, settings.bm25 ?? (arm === 'Text-BM25-top3' || modern));
  const memory = shown(item.memory, item.memoryRefs, item.user, settings.bm25 ?? (arm === 'BM25-top3' || modern));
  const system = [sessionId, actions ? ROUTER_RULES : KB_RULE];
  if (!settings.noContext && (group === 's1' || group === 'stack')) system.push(ROUTER_REGISTER);
  if (caps && !dynamic) system.push(section('SECTION_CAPABILITIES', caps.text));
  if (kb && !kb.ranked) system.push(section('SECTION_KB', kb.text));
  const tail = [];
  if (kb?.ranked) tail.push(section('SECTION_KB', kb.text));
  if (memory && !settings.memoryParts) tail.push(section('SECTION_MEMORY', memory.text));
  if (item.context) tail.push(section('SECTION_CONTEXT', item.context));
  tail.push(section('SECTION_USER', item.user));
  if (caps && dynamic) tail.push(section('SECTION_CAPABILITIES', caps.text));
  const prefix = [{ role: 'system', content: system.join('\n\n') }, ...(fixed ? ANCHOR : [])];
  const content = settings.memoryParts
    ? [textPartV3('SECTION_MEMORY\n'), ...settings.memoryParts, textPartV3('\n\n' + tail.join('\n\n'))]
    : tail.join('\n\n');
  const spec = { model: 'google/gemini-4-hydrogen', effort: 'low', serviceTier: 'flex', sessionId,
    maxTokens: actions ? 512 : 288, messages: [...prefix, { role: 'user', content }],
    ...(includeSchema ? { responseFormat: actions ? ACTION_SCHEMA : NUMBER_SCHEMA } : {}) };
  const retrieval = Object.fromEntries(Object.entries({ capabilities: caps, kb, memory }).filter(([, v]) => v).map(([k, v]) => [k, {
    ranked: v.ranked, shown_ids: v.ids, required_ids: v.required, retained: v.retained,
    source_o200k: v.source_tokens, shown_o200k: v.shown_tokens,
  }]));
  // * Group keys remain stable across scenarios and distinct across arms. Report tokenizer estimates separately from metering.
  const prefixTokens = prefix.reduce((n, message) => n + referenceTokens(message.content), 0);
  if (fixed && !settings.noContext && prefixTokens < 4096) throw new Error(`Short W1.3 anchor in ${cell.id} (${prefixTokens} o200k tokens).`);
  const tailTokens = typeof content === 'string' ? referenceTokens(content)
    : content.reduce((n, part) => n + (part.type === 'text' ? referenceTokens(part.text) : 0), 0);
  return { ...cell, fixed_anchor: fixed, stable_schema: includeSchema, shared_prefix_sha256: hash(JSON.stringify(prefix)),
    prefix_o200k_reference: prefixTokens, prompt_content_o200k_reference: prefixTokens + tailTokens,
    retrieval, spec, grade: (content) => gradeStack(content, item.gold) };
}

export const buildStackJobs = (nonce) => sequence.map((cell) => buildJob(cell, nonce));

// * Rebuild metadata from the same synthetic sources on journal reads (also for sibling waves).
let auditNonce;
const expectedRows = new Map();
export function validStackReservation(row, nonce, completionBound) {
  const cell = cellById.get(row.id);
  if (!cell || !Object.entries(cell).every(([key, value]) => row[key] === value)) return false;
  const key = JSON.stringify([nonce, completionBound]);
  if (key !== auditNonce) { expectedRows.clear(); auditNonce = key; }
  if (!expectedRows.has(row.id)) {
    const { spec, grade, ...meta } = buildJob(cell, nonce);
    if (completionBound !== undefined) spec.maxTokens = completionBound;
    expectedRows.set(row.id, { ...meta, ...prepareRequest(spec).audit });
  }
  return Object.entries(expectedRows.get(row.id)).every(([k, v]) => canonicalJson(row[k]) === canonicalJson(v));
}

export function validStackScore(row, reserve) {
  if (!Number.isFinite(row.api_ms) || row.api_ms < 0) return false;
  const score = row.score;
  if (!['completed', 'unverified'].includes(row.status)) return score === null;
  if (!score || Object.keys(score).length !== 8
      || !['exact', 'valid', 'refused', 'false_refusal', 'confabulation'].every((k) => typeof score[k] === 'boolean')) return false;
  const gold = byFixture.get(reserve.fixture)?.gold;
  if (Array.isArray(gold)) {
    return !score.refused && !score.false_refusal && !score.confabulation && score.expected_actions === gold.length
      && Number.isSafeInteger(score.matched_actions) && score.matched_actions >= 0 && score.matched_actions <= gold.length
      && (score.valid ? Number.isSafeInteger(score.returned_actions) && score.returned_actions >= 1 && score.returned_actions <= 5
        && score.matched_actions <= score.returned_actions : score.returned_actions === null && score.matched_actions === 0)
      && score.exact === (score.valid && score.matched_actions === gold.length && score.returned_actions === gold.length);
  }
  return score.expected_actions === null && score.returned_actions === null && score.matched_actions === null
    && (!score.refused || score.valid) && (!score.exact || score.valid)
    && (gold === null ? score.exact === score.refused : !score.exact || !score.refused)
    && score.false_refusal === (gold !== null && score.refused) && score.confabulation === (gold === null && score.valid && !score.refused);
}

export const summarizeStack = (records) => ({ ...stackStatistics(records, sequence, STACK_ARMS),
  kb_corpus: { sections: STACK_KB.ids.length, utf8_bytes: Buffer.byteLength(STACK_KB.full), o200k_reference: referenceTokens(STACK_KB.full) } });
