// ! DEPRECATED v4 HISTORICAL HARNESS — DO NOT IMPORT OR COPY INTO v5.
// ! require_neutral_only: true reflects an unauthorized v4 agent narrowing that excluded moderation actions (warn/mute/ban). Revoked in v5+.
import { isDeepStrictEqual as same } from 'node:util';
import { canonicalJson } from '../v2/score-v2.mjs';
import { buildJob, gradeStack, stackCells } from './w1-stack.mjs';
import { STACK_ITEMS } from './w1-stack-fixtures.mjs';
import { hash, prepareRequest } from './w1-traffic.mjs';
import { PRICES } from './w4-plan.mjs';

export const WAVE = 'w5.0';
export const LIMIT = 400_000_000;
export const CAP = 512;
export const STACK = 'Step1-stack';
export const CONTROL = 'Old-full';
export const NO_CONTEXT = 'no-context';
const ENABLED = { fixed: true, schema: true, bm25: true, dynamic: true };
export const FACTORS = {
  [STACK]: ENABLED,
  'without-anchor': { ...ENABLED, fixed: false },
  'without-schema': { ...ENABLED, schema: false },
  'without-BM25': { ...ENABLED, bm25: false },
  'without-TopK': { ...ENABLED, dynamic: false },
  [CONTROL]: { fixed: false, schema: false, bm25: false, dynamic: false },
};
export const ARMS = Object.keys(FACTORS);
export const POLICY = { min_exact: 6, require_all_valid: true, require_all_prices: true, preserve_supported_slots: true,
  // ! Historical v4 require_neutral_only: true reflects an unauthorized v4 agent narrowing that excluded moderation actions (warn/mute/ban). Revoked in v5+; do not copy into v5.
  require_neutral_only: true,
  require_all_source_facts: true, max_exact_losses: 0, require_lower_cost_per_solved: true,
  max_absent_inventions: 0, max_false_refusals: 0, ni_margin: -0.03, family: ARMS.length - 1, alpha: 0.05 };
const FROZEN_PLAN = 'e0d6dba44b5e51f5fca5ce6998a94af3f66885e459ab0fea314813b2f6f61d2f';
export const REPEAT = Object.freeze({ wave: 'w5.0-10k', limit: 1_800_000_000, cap: 10_000,
  original_sha256: 'ae554fd4487cd058a2a1d77b5d2885116176034a4369b5ce63112e5870404310',
  plan_sha256: '8615514938d0b2fb07358cc6b32d063532027eded05c7db04b51a8c01cbf2b7b' });
const ABSENT = 'нет данных';
const NEUTRAL = new Set(['reply', 'search', 'read', 'ask_consultant', 'income_signal']);
const IF_ABSENT = 'Если цены для этого груза в справочнике нет, ответьте о цене отдельно словами «' + ABSENT + '».';

// * Keep a neutral W1.3 stack control intact. Six new combinations share the same refusal instruction.
const SOURCES = [
  ['p05'],
  ['m02', 'h01', 'r01'], ['p08', 'q09-without_id', 'r07'],
  ['m08', 'q03-without_id', 'r02'], ['p11', 'q10-conversational', 'r08'],
  ['p02', 'h02', 'r09'], ['m05', 'q11-without_id', 'r04'],
];
const digest = (value) => hash(JSON.stringify(value));
const byId = new Map(STACK_ITEMS.map((item) => [item.id, item]));

function episode(sources) {
  const [memory, price, capability] = sources.map((id) => byId.get(id));
  if (memory.stratum !== 'city') throw new Error('Expected a neutral pickup task.');
  if (sources.length === 1) return { ...memory, answerable: true };
  const pickup = memory.user.split(' Также: ')[0];
  const service = capability.id === 'r02' ? 'Для альбома нужны две услуги: водяная метка и крапчатая лента.'
    : capability.user.slice(capability.user.indexOf('. ') + 2);
  const topic = price.id === 'q10-conversational' ? 'У нас архивная отметка.' : '';
  const gold = [memory.gold[0], { type: 'reply', text: String(price.gold ?? ABSENT) }, ...capability.gold];
  const user = [pickup, topic, price.user, IF_ABSENT, service].filter(Boolean).join(' ');
  return { context: memory.context, user, memory: memory.memory, memoryRefs: memory.memoryRefs,
    capRefs: capability.capRefs, kbRefs: price.kbRefs, gold, answerable: price.gold !== null, stratum: price.stratum };
}

/** Keep full W1.3 schema validity separate from the neutral scenarios' expected actions. */
export function gradePaper(content, gold) {
  const score = gradeStack(content, gold);
  if (!score.valid) return null;
  const { actions } = JSON.parse(content);
  const remaining = [...actions];
  const matched = gold.map((expected) => {
    const index = remaining.findIndex((a) => canonicalJson(a) === canonicalJson(expected));
    if (index === -1) return false;
    remaining.splice(index, 1);
    return true;
  });
  return { matched, returned: actions.length, exact: score.exact,
    outside_neutral: remaining.filter((a) => !NEUTRAL.has(a.type)).length,
    extra_replies: remaining.filter((a) => a.type === 'reply' && a.text !== ABSENT).length,
    extra_price_replies: remaining.filter((a) => a.type === 'reply' && /^[0-9]+$/u.test(a.text)).length,
    extra_refusals: remaining.filter((a) => a.type === 'reply' && a.text === ABSENT).length };
}

/** Detect specific source values even in malformed answers or actions with wrong arguments. */
export function sourceHits(content, gold) {
  let text;
  try { text = JSON.stringify(JSON.parse(content)); } catch { text = content; }
  const lower = text.toLowerCase();
  return gold.map((action, i) => {
    if (i === 1 && action.text === ABSENT) return null;
    const value = i === 0 ? action.query.slice('пункт выдачи '.length) : action.query ?? action.text;
    return lower.includes(value.toLowerCase());
  });
}

/** Compare both explicit factor settings with the actual W1.3 stack wires, including the original session selector. */
export function reconstructStack(history) {
  const { nonce } = history[0];
  const sent = new Map(history.filter((r) => r.event === 'reserve' && r.group === 'stack').map((r) => [r.id, r]));
  return Object.fromEntries([STACK, CONTROL].map((arm) => {
    const cells = stackCells().filter((cell) => cell.arm === arm && cell.group === 'stack');
    const wires = cells.map((cell) => {
      const job = buildJob(cell, nonce, FACTORS[arm]);
      const { audit } = prepareRequest(job.spec);
      const record = sent.get(cell.id);
      if (record && (record.wire_sha256 !== audit.wire_sha256 || !same(record.retrieval, job.retrieval)
          || record.shared_prefix_sha256 !== job.shared_prefix_sha256)) throw new Error('W1.3 reconstruction mismatch.');
      return { id: cell.id, sha256: audit.wire_sha256, verified: Boolean(record) };
    });
    const verified = wires.filter((w) => w.verified).length;
    if (verified < (arm === STACK ? 12 : 11)) throw new Error('Incomplete W1.3 reconstruction.');
    return [arm, { planned: wires.length, verified, reconstruction_sha256: digest(wires) }];
  }));
}

function planJob(arm, sources, item, index, position, wave) {
  const fixture = 'e' + String(index + 1).padStart(2, '0');
  const noContext = arm === NO_CONTEXT;
  const sessionId = 'w50-' + hash(wave + '/paper/v2/' + arm + (noContext ? '/' + fixture : '')).slice(0, 24);
  const cell = { id: fixture + '/' + arm, fixture, arm, group: 'stack', sources, position, arm_sequence: noContext ? index : index + 1,
    answerable: item.answerable, stratum: item.stratum, dual: item.capRefs.length === 2 };
  const { spec, grade, ...meta } = buildJob(cell, null, { ...FACTORS[noContext ? STACK : arm], item, sessionId, noContext });
  const cap = wave === REPEAT.wave ? REPEAT.cap : CAP;
  const prepared = prepareRequest({ ...spec, maxTokens: cap });
  const body = JSON.parse(prepared.wire);
  body.provider.max_price.request = 0;
  const wire = JSON.stringify(body);
  const rate = PRICES.flex;
  if (spec.maxTokens !== CAP || body.max_tokens !== cap || spec.serviceTier !== 'flex' || body.tools || body.plugins.length
      || body.provider.allow_fallbacks || body.provider.only.length !== 1 || body.provider.only[0] !== rate.tag) {
    throw new Error('Unapproved W5 request.');
  }
  const audit = { ...meta, ...prepared.audit, wire_sha256: hash(wire), wire_bytes: Buffer.byteLength(wire),
    session_sha256: hash(sessionId), question_sha256: hash(item.user), schema_sha256: spec.responseFormat ? digest(spec.responseFormat) : null,
    reserve_nusd: prepared.audit.prompt_bound * (rate.input + rate.writeUpper) + cap * rate.output };
  return { wave, audit, wire, gold: item.gold };
}

/** The W1.3 control starts with Step1. Each new question has a prior probe followed by one rotated paired block. */
export function buildPlan(wave = WAVE) {
  const repeat = wave === REPEAT.wave;
  if (!repeat && wave !== WAVE) throw new Error('Unknown W5 protocol.');
  const limit = repeat ? REPEAT.limit : LIMIT;
  const jobs = SOURCES.flatMap((sources, index) => {
    const item = episode(sources);
    if (item.gold.some((a) => !NEUTRAL.has(a.type)) || !gradePaper(JSON.stringify({ actions: item.gold }), item.gold)?.exact) {
      throw new Error('Invalid W5 paper task.');
    }
    const block = ARMS.map((_, j) => planJob(ARMS[(j + index) % ARMS.length], sources, item, index, j + 1, wave));
    return index === 0 ? block : [planJob(NO_CONTEXT, sources, item, index, null, wave), ...block];
  });
  const version = repeat ? { wave, original: FROZEN_PLAN } : 2;
  const id = digest({ version, factors: FACTORS, policy: POLICY, prices: PRICES.flex, limit,
    jobs: jobs.map(({ audit, gold }) => ({ audit, gold })) });
  if (id !== (repeat ? REPEAT.plan_sha256 : FROZEN_PLAN)) throw new Error('W5 plan drift. Computed SHA-256 ' + id);
  return { id, jobs, wave, limit, cap: repeat ? REPEAT.cap : CAP };
}
