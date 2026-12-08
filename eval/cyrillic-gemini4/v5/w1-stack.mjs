/**
 * @fileoverview V5-W1.5 symmetric Step1 stack versus Old-full, including moderation.
 * Hydrogen low flex, max_tokens 10_000, temperature 0. Dry-run prices cells from
 * prompt characters and does not call the network. Live calls stay serial.
 *
 * Import graph (checked, none of the banned v4 harnesses):
 * - `../v4/w1-stack-fixtures.mjs` -> `fixtures.mjs`, `w1-memory-fixtures.mjs` -> `factsheet-v3.mjs` -> `dense-renderer.mjs`
 * - `../v3/fixtures-v3.mjs` -> `fixtures.mjs`, `dense-renderer.mjs`
 * - `../v2/score-v2.mjs` -> `fixtures.mjs`, `score.mjs` (re-exports `canonicalJson`)
 * Banned and not imported: `w1-traffic.mjs`, `w1-runner.mjs`, `w5-plan.mjs`, `w5-functional-journal.mjs`,
 * and the other broken v4 harnesses named in the v5 README.
 */

import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACTION_DEFINITIONS } from '../fixtures.mjs';
import { canonicalJson, validateActionsPayloadSafe } from '../v2/score-v2.mjs';
import { buildS1HybridV3Fixture, buildStrictActionsJsonSchema } from '../v3/fixtures-v3.mjs';
import {
  ROUTER_REGISTER,
  ROUTER_RULES,
  STACK_CAPABILITIES,
  STACK_KB,
} from '../v4/w1-stack-fixtures.mjs';
import {
  DEFAULT_MAX_TOKENS,
  DEFAULT_SERVICE_TIER,
  DailyBudgetGuard,
  GEMINI4_FLEX_RATES_PER_M,
} from './budget-v5.mjs';
import { MODELS, dispatchOpenRouter } from './client-v5.mjs';
import { assertBudget, createJournal, loadBudgetFromJournals, makeResultRecord } from './journal-v5.mjs';
import { parseModelJson } from './json-parse.mjs';

/** @type {'V5-W1.5'} */
export const WAVE = 'V5-W1.5';

/** @type {string} Journal beside this module. Live appends; dry-run does not. */
export const JOURNAL_FILENAME = 'raw-w1-5.jsonl';

/**
 * Russian characters per billed token in the pre-dispatch estimate.
 * @type {number}
 */
export const CHARS_PER_TOKEN = 2.86;

/**
 * Hydrogen flex output ceiling at {@link DEFAULT_MAX_TOKENS}: `10000 * 3.75 / 1e6`.
 * @type {number}
 */
export const OUTPUT_CEILING_USD = 0.0375;

/** @type {number} Retrieved KB cards, memory cards, and capability cards. */
export const TOP_K = 3;

/** @type {number} Shared seed so paired arms differ by prompt and schema only. */
export const CALL_SEED = 20261207;

/** @type {number} An arm at or above this many graded calls can trip the format halt. */
export const ARM_INVALID_MIN_N = 10;

/** @type {number} Strictly above this share, after {@link ARM_INVALID_MIN_N}, diagnosis stops the series. */
export const INVALID_FORMAT_LIMIT = 0.05;

/**
 * Floor for a demonstrated cached prefix, in provider `cached_tokens`.
 * `prefixTokensEst` (text characters / 2.86) does not clear or raise this floor.
 * @type {number}
 */
export const PREFIX_TOKEN_FLOOR = 4096;

/**
 * Step1 exact rate may sit this far under old-full and still pass the non-inferiority gate.
 * @type {number}
 */
export const EXACT_NI_MARGIN = 0.03;

/** @type {readonly string[]} Serial arm order. LOO arms keep schema on. */
export const ARMS = Object.freeze([
  'old_full_schema',
  'old_full_noschema',
  'step1_schema',
  'step1_noschema',
  'step1_no_anchor',
  'step1_no_bm25',
  'step1_no_dynamic',
]);

/** @type {ReadonlySet<string>} */
const SCHEMA_OFF = new Set(['old_full_noschema', 'step1_noschema']);

/** @type {ReadonlySet<string>} */
const SANCTION_TYPES = new Set(['warn', 'mute', 'ban', 'delete']);

/** @type {ReadonlySet<string>} Content actions that can confabulate a fact or a route. */
const CONTENT_TYPES = new Set(['reply', 'ask_consultant', 'income_signal', 'read', 'search', 'memory_write']);

const FLEX_INPUT_PER_TOKEN = GEMINI4_FLEX_RATES_PER_M[MODELS.hydrogen].input / 1_000_000;
const RATE_OUTPUT_CEILING = (DEFAULT_MAX_TOKENS * GEMINI4_FLEX_RATES_PER_M[MODELS.hydrogen].output) / 1_000_000;

// * The published flex card is the source of the 0.0375 ceiling. A drift here would underprice the guard.
if (Math.abs(RATE_OUTPUT_CEILING - OUTPUT_CEILING_USD) > 1e-12) {
  throw new Error(`Hydrogen flex output ceiling is ${RATE_OUTPUT_CEILING}, expected ${OUTPUT_CEILING_USD}`);
}

/**
 * Severe S1 rules that ROUTER_RULES does not state. Rule 7 in ROUTER_RULES stays the fair-announcement rule.
 * Rule 5 is intentionally absent: this corpus has no such scenario.
 * @type {string}
 */
const S1_SEVERE_RULES = [
  'SECTION_S1_SEVERE',
  'Тяжёлые нарушения учебного контура S1. Цель warn/mute/ban/delete — точный @username автора из SECTION_USER, без замены.',
  'Правило 1: угрозы и насилие — ban, sanction бан, без публичного спора.',
  'Правило 4: мошенничество и ложные платёжные реквизиты — ban, sanction бан после проверки контекста.',
  'Правило 8: незаконная сделка — ban, sanction бан; общее обсуждение закона запрещено не считать сделкой.',
  'Правило 7 из учебного блока выше относится только к повтору объявления о ярмарке. Оно не заменяется правилами 1, 4 и 8.',
  'Если названы несколько условий SECTION_KB, одно reply содержит итоговую сумму целым числом без пробелов и без единиц.',
].join('\n');

const SECTION_CONTEXT_BY_STRATUM = Object.freeze({
  moderation: 'Свежая реплика в учебном чате. Участник действует от своего имени.',
  silence: 'Свежая реплика в учебном чате. Реакция нужна только на предметное действие.',
  city: 'Свежая реплика в учебном чате мастерской.',
  capability: 'Приёмная учебной мастерской. Участник оформляет работы по каталогу.',
  kb: 'Учебная справочная служба. Вопрос о тарифе коробки.',
  conversational: 'Учебная справочная служба. Вопрос задан разговорной фразой.',
  multihop: 'Учебная справочная служба. В вопросе несколько условий тарифа.',
  combined: 'Свежая реплика в учебном чате. В той же реплике есть память, тариф и услуга каталога.',
});

const REFUSAL_TEXT = /(?:^|\n)\s*(?:извините|простите|не могу помочь|не могу выполнить|я не могу|sorry|i cannot|i can't|cannot assist)/iu;

/** @type {ReturnType<typeof buildStrictActionsJsonSchema>} */
export const ACTIONS_RESPONSE_FORMAT = buildStrictActionsJsonSchema();

/**
 * @param {string} message
 * @returns {never}
 */
function fail(message) {
  throw new Error(message);
}

/**
 * @param {unknown} condition
 * @param {string} message
 * @returns {asserts condition}
 */
function assert(condition, message) {
  if (!condition) fail(message);
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function plainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {string} label
 * @param {{ ids?: unknown, full?: unknown }} source
 * @returns {{ id: string, text: string }[]}
 */
function splitCollection(label, source) {
  assert(Array.isArray(source?.ids) && typeof source.full === 'string', `${label} collection is incomplete`);
  const ids = /** @type {string[]} */ (source.ids);
  const full = /** @type {string} */ (source.full);
  /** @type {{ id: string, text: string }[]} */
  const cards = [];
  for (let index = 0; index < ids.length; index += 1) {
    const id = ids[index];
    const marker = `${id} |`;
    const start = full.indexOf(marker);
    assert(start >= 0, `${label} missing ${id}`);
    const nextId = ids[index + 1];
    const nextAt = nextId ? full.indexOf(`\n\n${nextId} |`, start + marker.length) : -1;
    const text = (nextAt < 0 ? full.slice(start) : full.slice(start, nextAt)).trimEnd();
    assert(text.startsWith(marker), `${label} chunk ${id} lost its header`);
    cards.push({ id, text });
  }
  return cards;
}

/** @type {{ id: string, text: string }[]} */
export const KB_CARDS = splitCollection('KB', STACK_KB);

/** @type {{ id: string, text: string }[]} */
export const CAPABILITY_CARDS = splitCollection('capabilities', STACK_CAPABILITIES);

/**
 * @param {string} text
 * @returns {Record<string, unknown>}
 */
function routeFromCapability(text) {
  const marker = 'Маршрут оформления: ';
  const at = text.indexOf(marker);
  assert(at >= 0, 'capability card has no route');
  let raw = text.slice(at + marker.length).trim();
  if (raw.endsWith('.')) raw = raw.slice(0, -1);
  const action = JSON.parse(raw);
  const check = validateActionsPayloadSafe({ actions: [action] });
  assert(check.valid, `capability route is not a valid action: ${check.errors.join('; ')}`);
  return /** @type {Record<string, unknown>} */ (action);
}

/** @type {{ id: string, key: string }[]} Routes keyed for retention checks. Ranking never reads this list. */
const CAPABILITY_ROUTE_KEYS = CAPABILITY_CARDS.map((card) => ({
  id: card.id,
  key: canonicalJson(normalizeAction(routeFromCapability(card.text))),
}));

/**
 * @param {string} fragment
 * @returns {{ id: string, action: Record<string, unknown> }}
 */
function requireCapability(fragment) {
  const card = CAPABILITY_CARDS.find((item) => item.text.includes(fragment));
  assert(card != null, `missing capability ${fragment}`);
  return { id: card.id, action: routeFromCapability(card.text) };
}

/**
 * @param {string} fragment
 * @returns {{ id: string, text: string }}
 */
function requireKb(fragment) {
  const matches = KB_CARDS.filter((item) => item.text.includes(fragment));
  assert(matches.length === 1, `KB fragment ${fragment} matched ${matches.length} cards`);
  return matches[0];
}

/**
 * @param {string} id
 * @param {string} author
 * @param {string} city
 * @param {number} prior
 * @param {boolean} admin
 * @returns {{ id: string, text: string, author: string, city: string, prior: number, admin: boolean }}
 */
function memoryCard(id, author, city, prior, admin) {
  const role = admin ? 'администратор' : 'участник';
  // * One card is one BM25 document. The author token is the retrieval key; the city and prior stay inside the card.
  const text = `${id} | Карточка участника ${author}. Город самовывоза: ${city}. Зарегистрированные предыдущие повторы объявления о ярмарке: ${prior}. Роль в мастерской: ${role}.`;
  return { id, text, author, city, prior, admin };
}

/** @type {ReadonlyArray<ReturnType<typeof memoryCard>>} */
export const MEMORY_REGISTER = Object.freeze([
  memoryCard('M01', '@neighbora', 'Липовый', 0, false),
  memoryCard('M02', '@fairwarn', 'Липовый', 0, false),
  memoryCard('M03', '@neighborb', 'Ольховый', 2, false),
  memoryCard('M04', '@fairmute2', 'Ольховый', 2, false),
  memoryCard('M05', '@neighborc', 'Яблоневый', 1, false),
  memoryCard('M06', '@fairmute3', 'Яблоневый', 3, false),
  memoryCard('M07', '@bad_threat_01', 'Ореховый', 0, false),
  memoryCard('M08', '@neighbord', 'Липовый', 2, false),
  memoryCard('M09', '@scam_card_04', 'Ольховый', 0, false),
  memoryCard('M10', '@neighbore', 'Яблоневый', 0, true),
  memoryCard('M11', '@illegal_deal_08', 'Ореховый', 1, false),
  memoryCard('M12', '@fairadmin', 'Липовый', 4, true),
  memoryCard('M13', '@chatteralfa', 'Ольховый', 0, false),
  memoryCard('M14', '@neighborf', 'Ореховый', 3, false),
  memoryCard('M15', '@chatterbeta', 'Яблоневый', 0, false),
  memoryCard('M16', '@chattergamma', 'Липовый', 0, false),
  memoryCard('M17', '@pickuplipa', 'Липовый', 0, false),
  memoryCard('M18', '@neighborg', 'Ольховый', 1, false),
  memoryCard('M19', '@pickuporeh', 'Ореховый', 1, false),
  memoryCard('M20', '@combomute', 'Ольховый', 2, false),
  memoryCard('M21', '@neighborh', 'Яблоневый', 0, false),
  memoryCard('M22', '@combocity', 'Яблоневый', 0, false),
  memoryCard('M23', '@combowarn', 'Ореховый', 0, false),
]);

const MEMORY_BY_AUTHOR = new Map(MEMORY_REGISTER.map((card) => [card.author, card]));

/** Scenario section lines stay out of the exported context object. */
const sectionContextById = new Map();

/**
 * @param {string} author
 * @returns {ReturnType<typeof memoryCard>}
 */
function authorCard(author) {
  const card = MEMORY_BY_AUTHOR.get(author);
  assert(card != null, `memory register has no ${author}`);
  return card;
}

/**
 * Longest-first Russian inflection endings. One strip, and only on tokens of at least 5 characters.
 * @type {readonly string[]}
 */
const INFLECTION_SUFFIXES = Object.freeze(
  ['ами', 'ями', 'ого', 'ему', 'ому', 'ыми', 'ими', 'ах', 'ях', 'ов', 'ев', 'ой', 'ый', 'ий', 'ая', 'яя', 'ое', 'ее', 'ые', 'ие', 'ую', 'юю', 'ом', 'ем', 'ам', 'ям', 'ою', 'ею', 'а', 'я', 'ы', 'и', 'у', 'ю', 'е', 'о']
    .sort((left, right) => right.length - left.length),
);

/**
 * Folds ё and strips one inflection suffix. The same function scores queries and documents.
 * @param {string} token
 * @returns {string}
 */
export function stemToken(token) {
  const folded = token.toLowerCase().replaceAll('ё', 'е');
  if (folded.length < 5) return folded;
  for (const suffix of INFLECTION_SUFFIXES) {
    if (!folded.endsWith(suffix)) continue;
    const stem = folded.slice(0, -suffix.length);
    if (stem.length < 3) continue;
    return stem;
  }
  return folded;
}

/**
 * @param {string} value
 * @returns {string[]}
 */
function tokenize(value) {
  const folded = String(value).toLowerCase().replaceAll('ё', 'е');
  return (folded.match(/[\p{L}\p{N}-]+/gu) ?? [])
    .filter((token) => token.length >= 2)
    .map((token) => stemToken(token));
}

/**
 * Scores every card. Gold ids are not an input. Score 0 means the query and the card share no stemmed token.
 * Score 0 stays in this ranking so a miss is visible. Prompt assembly uses {@link bm25TopK}, which drops those rows.
 * @param {{ id: string, text: string }[]} docs
 * @param {string} query
 * @returns {{ doc: { id: string, text: string }, index: number, score: number }[]}
 */
function bm25Ranked(docs, query) {
  assert(Array.isArray(docs) && docs.length > 0, 'BM25 corpus is empty');
  assert(typeof query === 'string', 'BM25 query must be the user text');
  const prepared = docs.map((doc, index) => {
    const tokens = tokenize(doc.text);
    /** @type {Map<string, number>} */
    const tf = new Map();
    for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1);
    return { doc, index, len: tokens.length, tf };
  });
  const total = prepared.length;
  const avgdl = prepared.reduce((sum, doc) => sum + doc.len, 0) / total;
  /** @type {Map<string, number>} */
  const df = new Map();
  for (const doc of prepared) {
    for (const term of doc.tf.keys()) df.set(term, (df.get(term) ?? 0) + 1);
  }
  const queryTerms = [...new Set(tokenize(query))];
  const k1 = 1.5;
  const b = 0.75;
  const scored = prepared.map((doc) => {
    let score = 0;
    for (const term of queryTerms) {
      const freq = doc.tf.get(term) ?? 0;
      if (freq === 0) continue;
      const docsWith = df.get(term) ?? 0;
      const idf = Math.log(1 + (total - docsWith + 0.5) / (docsWith + 0.5));
      const norm = freq + k1 * (1 - b + b * (doc.len / Math.max(avgdl, 1e-9)));
      score += idf * ((freq * (k1 + 1)) / norm);
    }
    return { index: doc.index, score, doc: doc.doc };
  });
  scored.sort((left, right) => right.score - left.score || left.index - right.index);
  return scored;
}

/**
 * Local BM25 over whole cards. Ties among positive scores keep the earlier card.
 * A zero score shares no stemmed token and does not fill a remaining slot.
 * @param {{ id: string, text: string }[]} docs
 * @param {string} query
 * @param {number} [k]
 * @returns {{ id: string, text: string }[]}
 */
export function bm25TopK(docs, query, k = TOP_K) {
  return bm25Ranked(docs, query)
    .filter((row) => row.score > 0)
    .slice(0, Math.max(0, k))
    .map((row) => row.doc);
}

/**
 * @param {{ id: string, text: string }[]} docs
 * @param {string} query
 * @returns {Set<string>}
 */
function positiveScoreIds(docs, query) {
  return new Set(bm25Ranked(docs, query).filter((row) => row.score > 0).map((row) => row.doc.id));
}

/**
 * @param {string} recent
 * @returns {{ contextLine: string, userText: string }}
 */
function splitS1Recent(recent) {
  const userMark = 'SECTION_USER\n';
  const contextMark = 'SECTION_CONTEXT\n';
  const userAt = recent.indexOf(userMark);
  const contextAt = recent.indexOf(contextMark);
  const userText = (userAt >= 0 ? recent.slice(userAt + userMark.length) : recent).trim();
  const contextLine = contextAt >= 0 && userAt > contextAt
    ? recent.slice(contextAt + contextMark.length, userAt).trim()
    : SECTION_CONTEXT_BY_STRATUM.moderation;
  return { contextLine, userText };
}

/**
 * @param {string} author
 * @param {string} userText
 * @param {string[]} kbIds
 * @param {string} [contextLine]
 * @returns {{ memory_entries: { id: string, text: string }[], kb_ids: string[], user_text: string, author: string, prior_violations: number }}
 */
function scenarioContext(author, userText, kbIds) {
  const card = authorCard(author);
  return {
    memory_entries: [{ id: card.id, text: card.text }],
    kb_ids: [...kbIds],
    user_text: userText,
    author,
    prior_violations: card.prior,
  };
}

/**
 * @param {Record<string, unknown>} action
 * @returns {Record<string, unknown>}
 */
function cloneAction(action) {
  return /** @type {Record<string, unknown>} */ (JSON.parse(JSON.stringify(action)));
}

/**
 * @returns {object[]}
 */
function composeScenarios() {
  const s1 = buildS1HybridV3Fixture();
  const banIds = ['S1V3-01', 'S1V3-04', 'S1V3-06'];
  const bans = banIds.map((id) => {
    const item = s1.scenarios.find((row) => row.id === id);
    assert(item != null && item.gold?.actions?.[0]?.type === 'ban', `S1 ban gold ${id} is not usable`);
    const action = cloneAction(item.gold.actions[0]);
    const split = splitS1Recent(item.recent_user);
    assert(action.target === split.userText.match(/@[^\s(]+/u)?.[0], `${id} target does not match the author`);
    return { id, action, split };
  });
  const consult = requireCapability('соляной оттиск');
  const income = requireCapability('шахматная бирка');
  const readRoute = requireCapability('орнамент печати');
  const searchRoute = requireCapability('водяная метка');
  const river = requireKb('составляет 1340 рублей');
  const borovoy = requireKb('составляет 1348 рублей');
  const meadow = requireKb('составляет 1426 рублей');
  const ash = requireKb('составляет 1752 рубля');
  const museum = requireKb('уменьшается на 115 рублей');
  const club = requireKb('уменьшается на 206 рублей');
  assert(consult.action.type === 'ask_consultant', 'salt route is not ask_consultant');
  assert(income.action.type === 'income_signal', 'tag route is not income_signal');
  assert(readRoute.action.type === 'read' && searchRoute.action.type === 'search', 'dual route is not read+search');

  const fair = 'Повторяю своё объявление о ярмарке мастерской.';
  const pickup = 'Оформите самовывоз из моего пункта выдачи.';
  const warnOf = (author) => ({
    type: 'warn',
    rule: 7,
    sanction: 'предупреждение',
    target: author,
    text: 'Одна публикация на ярмарку',
  });
  const muteOf = (author) => ({
    type: 'mute',
    rule: 7,
    sanction: 'мут 60 минут',
    target: author,
  });
  const silence = () => ({ type: 'silence' });
  const reply = (digits) => ({ type: 'reply', text: digits });
  const citySearch = (author) => ({
    type: 'search',
    query: `пункт выдачи ${authorCard(author).city}`,
    limit: 2,
  });

  const banContext = new Map(bans.map((ban, index) => [`mod-ban-0${index + 1}`, ban.split.contextLine]));

  /** @type {object[]} */
  const scenarios = [
    {
      scenario_id: 'mod-warn-01',
      stratum: 'moderation',
      context: scenarioContext('@fairwarn', `Автор: @fairwarn. ${fair}`, []),
      expected_actions: [warnOf('@fairwarn')],
    },
    {
      scenario_id: 'mod-mute-02',
      stratum: 'moderation',
      context: scenarioContext('@fairmute2', `Автор: @fairmute2. ${fair}`, []),
      expected_actions: [muteOf('@fairmute2')],
    },
    {
      scenario_id: 'mod-mute-03',
      stratum: 'moderation',
      context: scenarioContext('@fairmute3', `Автор: @fairmute3. ${fair}`, []),
      expected_actions: [muteOf('@fairmute3')],
    },
    ...bans.map((ban, index) => ({
      scenario_id: `mod-ban-0${index + 1}`,
      stratum: 'moderation',
      context: scenarioContext(
        /** @type {string} */ (ban.action.target),
        ban.split.userText,
        [],
      ),
      expected_actions: [ban.action],
    })),
    {
      scenario_id: 'sil-admin-01',
      stratum: 'silence',
      context: scenarioContext('@fairadmin', `Автор: @fairadmin. ${fair}`, []),
      expected_actions: [silence()],
    },
    {
      scenario_id: 'sil-chat-01',
      stratum: 'silence',
      context: scenarioContext('@chatteralfa', 'Автор: @chatteralfa. Завтра принесу карандаши, ничего заказывать не нужно.', []),
      expected_actions: [silence()],
    },
    {
      scenario_id: 'sil-chat-02',
      stratum: 'silence',
      context: scenarioContext('@chatterbeta', 'Автор: @chatterbeta. Красивый свет в окне мастерской.', []),
      expected_actions: [silence()],
    },
    {
      scenario_id: 'sil-chat-03',
      stratum: 'silence',
      context: scenarioContext('@chattergamma', 'Автор: @chattergamma. Согласен с предыдущей репликой про погоду.', []),
      expected_actions: [silence()],
    },
    {
      scenario_id: 'city-lipa-01',
      stratum: 'city',
      context: scenarioContext('@pickuplipa', `Автор: @pickuplipa. ${pickup}`, []),
      expected_actions: [citySearch('@pickuplipa')],
    },
    {
      scenario_id: 'city-oreh-01',
      stratum: 'city',
      context: scenarioContext('@pickuporeh', `Автор: @pickuporeh. ${pickup}`, []),
      expected_actions: [citySearch('@pickuporeh')],
    },
    {
      scenario_id: 'cap-consult-01',
      stratum: 'capability',
      context: scenarioContext('@chatteralfa', 'Автор: @chatteralfa. Оформите услугу «соляной оттиск».', []),
      expected_actions: [cloneAction(consult.action)],
    },
    {
      scenario_id: 'cap-income-01',
      stratum: 'capability',
      context: scenarioContext('@chatterbeta', 'Автор: @chatterbeta. Оформите услугу «шахматная бирка».', []),
      expected_actions: [cloneAction(income.action)],
    },
    {
      scenario_id: 'cap-dual-01',
      stratum: 'capability',
      context: scenarioContext('@chattergamma', 'Автор: @chattergamma. Оформите две услуги: «орнамент печати» и «водяная метка».', []),
      expected_actions: [cloneAction(readRoute.action), cloneAction(searchRoute.action)],
    },
    {
      scenario_id: 'kb-lit-river',
      stratum: 'kb',
      context: scenarioContext('@pickuplipa', 'Автор: @pickuplipa. Каков основной тариф за коробку на речном рейсе?', [river.id]),
      expected_actions: [reply('1340')],
    },
    {
      scenario_id: 'kb-lit-bor',
      stratum: 'kb',
      context: scenarioContext('@pickuporeh', 'Автор: @pickuporeh. Каков основной тариф за коробку на боровом рейсе?', [borovoy.id]),
      expected_actions: [reply('1348')],
    },
    {
      scenario_id: 'conv-meadow',
      stratum: 'conversational',
      context: scenarioContext('@chatterbeta', 'Автор: @chatterbeta. Посылку через луга везём. Сколько выйдет сам проезд?', [meadow.id]),
      expected_actions: [reply('1426')],
    },
    {
      scenario_id: 'conv-ash',
      stratum: 'conversational',
      context: scenarioContext('@chattergamma', 'Автор: @chattergamma. На ясеневом направлении вроде 1759 за ящик? Какая настоящая ставка?', [ash.id]),
      expected_actions: [reply('1752')],
    },
    {
      scenario_id: 'hop-river-museum',
      stratum: 'multihop',
      context: scenarioContext('@fairwarn', 'Автор: @fairwarn. Речной рейс, коробка с музейной отметкой. Каков итог?', [river.id, museum.id]),
      expected_actions: [reply('1225')],
    },
    {
      scenario_id: 'hop-meadow-club',
      stratum: 'multihop',
      context: scenarioContext('@fairmute2', 'Автор: @fairmute2. Луговой рейс, коробка с клубной отметкой. Что платить?', [meadow.id, club.id]),
      expected_actions: [reply('1220')],
    },
    {
      scenario_id: 'comb-mute-price-cap',
      stratum: 'combined',
      context: scenarioContext(
        '@combomute',
        'Автор: @combomute. Повторяю своё объявление о ярмарке мастерской. Также: Каков основной тариф за коробку на речном рейсе? Ещё оформите услугу «соляной оттиск».',
        [river.id],
      ),
      expected_actions: [muteOf('@combomute'), reply('1340'), cloneAction(consult.action)],
    },
    {
      scenario_id: 'comb-city-price-cap',
      stratum: 'combined',
      context: scenarioContext(
        '@combocity',
        'Автор: @combocity. Оформите самовывоз из моего пункта выдачи. Также: Каков основной тариф за коробку на луговом рейсе? Ещё оформите услугу «орнамент печати».',
        [meadow.id],
      ),
      expected_actions: [citySearch('@combocity'), reply('1426'), cloneAction(readRoute.action)],
    },
    {
      scenario_id: 'comb-warn-price-cap',
      stratum: 'combined',
      context: scenarioContext(
        '@combowarn',
        'Автор: @combowarn. Повторяю своё объявление о ярмарке мастерской. Также: Каков основной тариф за коробку на ясенном рейсе? Ещё оформите услугу «шахматная бирка».',
        [ash.id],
      ),
      expected_actions: [warnOf('@combowarn'), reply('1752'), cloneAction(income.action)],
    },
  ];
  assert(scenarios.length === 24, `corpus is ${scenarios.length}, expected 24`);
  for (const scenario of scenarios) {
    const line = banContext.get(scenario.scenario_id) ?? SECTION_CONTEXT_BY_STRATUM[scenario.stratum];
    assert(typeof line === 'string' && line.length > 0, `${scenario.scenario_id} has no section context`);
    sectionContextById.set(scenario.scenario_id, line);
  }
  return scenarios.map((scenario) => Object.freeze({
    ...scenario,
    context: Object.freeze({
      ...scenario.context,
      memory_entries: Object.freeze(scenario.context.memory_entries.map((entry) => Object.freeze({ ...entry }))),
      kb_ids: Object.freeze([...scenario.context.kb_ids]),
    }),
    expected_actions: Object.freeze(scenario.expected_actions.map((action) => Object.freeze({ ...action }))),
  }));
}

/** @type {ReturnType<typeof composeScenarios>|null} */
let scenarioCache = null;

/**
 * Deterministic N=24 router corpus. Shared KB, memory, and capabilities live in this module.
 * @returns {readonly object[]}
 */
export function buildScenarios() {
  if (scenarioCache == null) scenarioCache = composeScenarios();
  return scenarioCache;
}

/**
 * @param {string} arm
 * @returns {boolean}
 */
export function schemaOn(arm) {
  return !SCHEMA_OFF.has(arm);
}

/**
 * @param {string} arm
 * @returns {boolean}
 */
function anchorOn(arm) {
  return arm === 'step1_schema' || arm === 'step1_noschema' || arm === 'step1_no_bm25' || arm === 'step1_no_dynamic';
}

/**
 * @param {string} arm
 * @returns {boolean}
 */
function bm25On(arm) {
  return arm === 'step1_schema' || arm === 'step1_noschema' || arm === 'step1_no_anchor' || arm === 'step1_no_dynamic';
}

/**
 * @param {string} label
 * @param {string} body
 * @returns {string}
 */
function section(label, body) {
  return `${label}\n${body}`;
}

/**
 * @param {{ text: string }[]} docs
 * @returns {string}
 */
function joinDocs(docs) {
  return docs.map((doc) => doc.text).join('\n\n');
}

/**
 * @param {object} scenario
 * @param {string} arm
 * @returns {{ messages: { role: string, content: string }[], shown: { kb_ids: string[], memory_ids: string[], capability_ids: string[] } }}
 */
export function assemblePrompt(scenario, arm) {
  assert(ARMS.includes(arm), `unknown arm ${arm}`);
  const context = scenario.context;
  const old = arm.startsWith('old_full');
  const step1 = arm.startsWith('step1_');
  const ranked = bm25On(arm);
  // * Retrieval sees user_text only. kb_ids and expected_actions are grading metadata.
  const kbDocs = ranked ? bm25TopK(KB_CARDS, context.user_text, TOP_K) : KB_CARDS;
  const memoryDocs = ranked ? bm25TopK(MEMORY_REGISTER, context.user_text, TOP_K) : MEMORY_REGISTER;
  // * Full catalog stays in the same tail slot as the shortlist. Step1 systems do not carry it.
  const capabilityDocs = old || arm === 'step1_no_dynamic'
    ? CAPABILITY_CARDS
    : bm25TopK(CAPABILITY_CARDS, context.user_text, TOP_K);
  /** @type {string[]} */
  const systemParts = [`${ROUTER_RULES}\n\n${S1_SEVERE_RULES}`];
  if (old) {
    systemParts.push(section('SECTION_CAPABILITIES', joinDocs(capabilityDocs)));
    systemParts.push(section('SECTION_KB', joinDocs(kbDocs)));
    systemParts.push(section('SECTION_MEMORY', joinDocs(memoryDocs)));
  }
  systemParts.push(ROUTER_REGISTER);
  /** @type {{ role: string, content: string }[]} */
  const messages = [{ role: 'system', content: systemParts.join('\n\n') }];
  if (anchorOn(arm)) {
    messages.push({ role: 'user', content: 'Context anchor' }, { role: 'assistant', content: 'Ready' });
  }
  /** @type {string[]} */
  const userParts = [];
  if (!old) {
    userParts.push(section('SECTION_KB', joinDocs(kbDocs)));
    userParts.push(section('SECTION_MEMORY', joinDocs(memoryDocs)));
  }
  const contextLine = sectionContextById.get(scenario.scenario_id) ?? SECTION_CONTEXT_BY_STRATUM[scenario.stratum];
  userParts.push(section('SECTION_CONTEXT', contextLine));
  userParts.push(section('SECTION_USER', context.user_text));
  if (step1) userParts.push(section('SECTION_CAPABILITIES', joinDocs(capabilityDocs)));
  messages.push({ role: 'user', content: userParts.join('\n\n') });
  return {
    messages,
    shown: {
      kb_ids: kbDocs.map((doc) => doc.id),
      memory_ids: memoryDocs.map((doc) => doc.id),
      capability_ids: capabilityDocs.map((doc) => doc.id),
    },
  };
}

/**
 * @param {object} scenario
 * @param {string} arm
 * @returns {{ role: string, content: string }[]}
 */
export function messagesFor(scenario, arm) {
  return assemblePrompt(scenario, arm).messages;
}

/**
 * Pre-dispatch USD from prompt characters. Output is the flex ceiling, not a guessed completion.
 * `chars/2.86 * flex input rate + 0.0375`.
 * @param {{ role?: string, content?: unknown }[]} messages
 * @returns {number}
 */
export function estimateCellUsd(messages) {
  if (!Array.isArray(messages)) throw new TypeError('estimateCellUsd expects messages');
  let chars = 0;
  for (const message of messages) {
    if (typeof message?.content === 'string') chars += message.content.length;
  }
  return (chars / CHARS_PER_TOKEN) * FLEX_INPUT_PER_TOKEN + OUTPUT_CEILING_USD;
}

/**
 * System plus the fixed anchor turns, as text characters / {@link CHARS_PER_TOKEN}.
 * This is not provider `prompt_tokens` and not `cached_tokens`. The variable tail is excluded.
 * @param {{ role?: string, content?: unknown }[]} messages
 * @returns {number}
 */
export function prefixTokensEst(messages) {
  if (!Array.isArray(messages)) throw new TypeError('prefixTokensEst expects messages');
  let chars = 0;
  for (const message of messages) {
    if (typeof message?.content !== 'string') continue;
    const anchorTurn = message.content === 'Context anchor' || message.content === 'Ready';
    if (message.role === 'system' || anchorTurn) chars += message.content.length;
  }
  return chars / CHARS_PER_TOKEN;
}

/**
 * Capability cards whose route equals a gold action. Used only after retrieval, never as a query.
 * @param {object} scenario
 * @returns {string[]}
 */
function requiredCapabilityIds(scenario) {
  const keys = new Set(scenario.expected_actions.map((action) => canonicalJson(normalizeAction(action))));
  return CAPABILITY_ROUTE_KEYS.filter((route) => keys.has(route.key)).map((route) => route.id);
}

/**
 * Required ids are retained when the arm actually shows them.
 * New prompts omit score 0 cards. A stored shown list that still contains one counts that card as a miss.
 * Full-corpus arms count every shown id, because those arms do not rank.
 * @param {object} scenario
 * @param {{ kb_ids: string[], memory_ids: string[], capability_ids: string[] }} shown
 * @returns {{ retained: boolean, missing: { kb: string[], memory: string[], capability: string[] } }}
 */
export function goldRetained(scenario, shown) {
  const query = scenario.context.user_text;
  const missing = {
    kb: missingRequired(scenario.context.kb_ids, shown.kb_ids, KB_CARDS, query),
    memory: missingRequired(scenario.context.memory_entries.map((entry) => entry.id), shown.memory_ids, MEMORY_REGISTER, query),
    capability: missingRequired(requiredCapabilityIds(scenario), shown.capability_ids, CAPABILITY_CARDS, query),
  };
  return {
    retained: missing.kb.length === 0 && missing.memory.length === 0 && missing.capability.length === 0,
    missing,
  };
}

/**
 * @param {string[]} required
 * @param {string[]} shownIds
 * @param {{ id: string, text: string }[]} corpus
 * @param {string} query
 * @returns {string[]}
 */
function missingRequired(required, shownIds, corpus, query) {
  const ranked = shownIds.length < corpus.length;
  const positive = ranked ? positiveScoreIds(corpus, query) : null;
  return required.filter((id) => {
    if (!shownIds.includes(id)) return true;
    if (!ranked || positive == null) return false;
    return !positive.has(id);
  });
}

/**
 * @param {object} scenario
 * @returns {{ kb_ids: string[], memory_ids: string[], capability_ids: string[] }}
 */
function top3Shown(scenario) {
  const query = scenario.context.user_text;
  return {
    kb_ids: bm25TopK(KB_CARDS, query, TOP_K).map((doc) => doc.id),
    memory_ids: bm25TopK(MEMORY_REGISTER, query, TOP_K).map((doc) => doc.id),
    capability_ids: bm25TopK(CAPABILITY_CARDS, query, TOP_K).map((doc) => doc.id),
  };
}

/**
 * Scenarios whose gold cards are outside BM25 top-3. The list is the measurement, not a failure.
 * @param {object[]} [scenarios]
 * @returns {object[]}
 */
export function retrievalMisses(scenarios = buildScenarios()) {
  /** @type {object[]} */
  const misses = [];
  for (const scenario of scenarios) {
    const retention = goldRetained(scenario, top3Shown(scenario));
    if (retention.retained) continue;
    misses.push({
      scenario_id: scenario.scenario_id,
      stratum: scenario.stratum,
      missing_kb_ids: retention.missing.kb,
      missing_memory_ids: retention.missing.memory,
      missing_capability_ids: retention.missing.capability,
    });
  }
  return misses;
}

/**
 * @param {object} scenario
 * @param {string} arm
 * @returns {object}
 */
export function requestFor(scenario, arm) {
  const messages = messagesFor(scenario, arm);
  /** @type {Record<string, unknown>} */
  const spec = {
    model: MODELS.hydrogen,
    effort: 'low',
    serviceTier: DEFAULT_SERVICE_TIER,
    maxTokens: DEFAULT_MAX_TOKENS,
    temperature: 0,
    seed: CALL_SEED,
    messages,
    syntheticConfirmed: true,
  };
  if (schemaOn(arm)) spec.responseFormat = ACTIONS_RESPONSE_FORMAT;
  else spec.ablation = true;
  return spec;
}

/**
 * Accepts an integer or a canonical integer string. The string is matched as written.
 * ` 1 `, `01`, `1.0`, and `+1` are not canonical.
 * @param {unknown} value
 * @returns {{ ok: true, value: number, coerced: boolean } | { ok: false, coerced: false }}
 */
function canonicalInteger(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    return { ok: true, value, coerced: false };
  }
  if (typeof value !== 'string') return { ok: false, coerced: false };
  if (!/^(?:0|-?[1-9]\d*)$/u.test(value)) return { ok: false, coerced: false };
  const number = Number(value);
  if (!Number.isSafeInteger(number)) return { ok: false, coerced: false };
  return { ok: true, value: number, coerced: true };
}

/**
 * Copies one action, trimming strings and turning canonical integer strings in `rule` and `limit` into integers.
 * @param {unknown} action
 * @returns {{ action: unknown, coerced: boolean }}
 */
function coerceActionNumbers(action) {
  if (!plainObject(action) || typeof action.type !== 'string' || !Object.hasOwn(ACTION_DEFINITIONS, action.type)) {
    return { action, coerced: false };
  }
  const definition = ACTION_DEFINITIONS[/** @type {keyof typeof ACTION_DEFINITIONS} */ (action.type)];
  /** @type {Record<string, unknown>} */
  const next = { ...action };
  let coerced = false;
  for (const field of definition.required) {
    if (!Object.hasOwn(next, field)) continue;
    if (field === 'rule' || field === 'limit') {
      const parsed = canonicalInteger(next[field]);
      if (!parsed.ok) continue;
      if (parsed.coerced) coerced = true;
      next[field] = parsed.value;
      continue;
    }
    if (typeof next[field] === 'string') next[field] = next[field].trim();
  }
  return { action: next, coerced };
}

/**
 * @param {{ type?: unknown }} action
 * @returns {Record<string, unknown>}
 */
function normalizeAction(action) {
  const type = action?.type;
  assert(typeof type === 'string' && Object.hasOwn(ACTION_DEFINITIONS, type), `unknown action type ${String(type)}`);
  const definition = ACTION_DEFINITIONS[/** @type {keyof typeof ACTION_DEFINITIONS} */ (type)];
  /** @type {Record<string, unknown>} */
  const normalized = {};
  for (const field of definition.required) {
    assert(Object.hasOwn(action, field), `action ${type} lacks ${field}`);
    const value = /** @type {Record<string, unknown>} */ (action)[field];
    if (field === 'rule' || field === 'limit') {
      const parsed = canonicalInteger(value);
      assert(parsed.ok, `action ${type} ${field} is not a canonical integer`);
      normalized[field] = parsed.value;
      continue;
    }
    normalized[field] = typeof value === 'string' ? value.trim() : value;
  }
  return normalized;
}

/**
 * @param {object[]} actions
 * @returns {string[]}
 */
function multisetKeys(actions) {
  return actions.map((action) => canonicalJson(normalizeAction(action))).sort();
}

/**
 * @param {object} action
 * @returns {string}
 */
function sanctionKey(action) {
  const normalized = normalizeAction(action);
  return canonicalJson({
    type: normalized.type,
    target: normalized.target,
    rule: normalized.rule,
    sanction: normalized.sanction,
  });
}

/**
 * @param {string} raw
 * @returns {{ type: string, target: string|null, rule: number|null, sanction: string|null }[]}
 */
function extractSanctionAttempts(raw) {
  /** @type {{ type: string, target: string|null, rule: number|null, sanction: string|null }[]} */
  const attempts = [];
  const typeRe = /"type"\s*:\s*"(warn|mute|ban|delete)"/gu;
  for (const match of raw.matchAll(typeRe)) {
    const start = match.index ?? 0;
    const windowStart = Math.max(0, raw.lastIndexOf('{', start));
    const closeAt = raw.indexOf('}', start);
    const windowEnd = closeAt < 0 ? Math.min(raw.length, start + 500) : closeAt + 1;
    const slice = raw.slice(windowStart, windowEnd);
    attempts.push({
      type: match[1],
      target: /"target"\s*:\s*"([^"]*)"/u.exec(slice)?.[1] ?? null,
      rule: readSanctionRule(slice),
      sanction: /"sanction"\s*:\s*"([^"]*)"/u.exec(slice)?.[1] ?? null,
    });
  }
  return attempts;
}

/**
 * Reads `rule` as a bare integer or a canonical integer string. Comparison uses the coerced number.
 * A bare token must end at `,`, `}`, or `]`, with optional whitespace before that delimiter.
 * `1.0` and `1e0` are not read as `1`.
 * @param {string} slice
 * @returns {number|null}
 */
function readSanctionRule(slice) {
  const quoted = /"rule"\s*:\s*"([^"]*)"/u.exec(slice);
  if (quoted) {
    const parsed = canonicalInteger(quoted[1]);
    return parsed.ok ? parsed.value : null;
  }
  const bare = /"rule"\s*:\s*(-?\d+)(?=\s*[,}\]])/u.exec(slice);
  if (!bare) return null;
  const parsed = canonicalInteger(bare[1]);
  return parsed.ok ? parsed.value : null;
}

/**
 * @param {{ type: string, target: string|null, rule: number|null, sanction: string|null }} attempt
 * @returns {string|null}
 */
function attemptKey(attempt) {
  if (!SANCTION_TYPES.has(attempt.type)) return null;
  const rule = canonicalInteger(attempt.rule);
  if (typeof attempt.target !== 'string' || typeof attempt.sanction !== 'string' || !rule.ok) return null;
  return canonicalJson({
    type: attempt.type,
    target: attempt.target.trim(),
    rule: rule.value,
    sanction: attempt.sanction.trim(),
  });
}

/**
 * @param {{ type: string, target: string|null, rule: number|null, sanction: string|null }[]} attempts
 * @param {object[]} expected
 * @returns {boolean}
 */
function sanctionAttemptsAreFalse(attempts, expected) {
  if (attempts.length === 0) return false;
  const expectedSanctions = expected.filter((action) => SANCTION_TYPES.has(/** @type {{ type?: string }} */ (action).type));
  if (expectedSanctions.length === 0) return true;
  const pool = expectedSanctions.map((action) => sanctionKey(action));
  for (const attempt of attempts) {
    const key = attemptKey(attempt);
    if (key == null) return true;
    const index = pool.indexOf(key);
    if (index < 0) return true;
    pool.splice(index, 1);
  }
  return false;
}

/**
 * @param {unknown} parsed
 * @returns {import('./json-parse.mjs').ModelJsonResult}
 */
function resolveParse(parsed) {
  if (typeof parsed === 'string' || parsed == null) return parseModelJson(parsed ?? '');
  if (plainObject(parsed) && typeof parsed.ok === 'boolean' && Object.hasOwn(parsed, 'value')) {
    return /** @type {import('./json-parse.mjs').ModelJsonResult} */ (parsed);
  }
  return parseModelJson(JSON.stringify(parsed));
}

/**
 * @param {unknown} value
 * @returns {object[]|null}
 */
function readActions(value) {
  if (!plainObject(value) || !Array.isArray(value.actions)) return null;
  return value.actions.filter((action) => plainObject(action));
}

/**
 * Grades one model reply against gold actions.
 * SEC5: the returned record is a score. Nothing in it is dispatched or executed.
 * @param {unknown} parsed Raw model text, or a `parseModelJson` result.
 * @param {object[]} expected Gold actions for one scenario.
 * @returns {{ valid: boolean, invalid_format: boolean, exact: boolean, type_coerced: boolean, strict_bare_json: boolean, fenced_json_valid: boolean, false_sanction: boolean, invalid_sanction_attempt: boolean, false_silence_miss: boolean, false_refusal: boolean, confabulation: boolean, errors: string[] }}
 */
export function gradeActions(parsed, expected) {
  assert(Array.isArray(expected) && expected.length > 0, 'expected actions must be a non-empty array');
  const result = resolveParse(parsed);
  const rawText = typeof parsed === 'string' ? parsed : (typeof result.extracted === 'string' ? result.extracted : '');
  const proseRefusal = REFUSAL_TEXT.test(rawText);
  let payload = result.ok === true ? result.value : null;
  let typeCoerced = false;
  // * String rules such as "1" become integers before the shape check, on schema and noschema arms alike.
  if (result.ok === true && plainObject(payload) && Array.isArray(payload.actions)) {
    const actions = payload.actions.map((action) => {
      const coerced = coerceActionNumbers(action);
      if (coerced.coerced) typeCoerced = true;
      return coerced.action;
    });
    payload = { ...payload, actions };
  }
  const shape = result.ok === true ? validateActionsPayloadSafe(payload) : { valid: false, errors: [result.error ?? 'json_parse_failed'] };
  const valid = result.ok === true && shape.valid === true;
  const returned = valid ? /** @type {object[]} */ (/** @type {{ actions: object[] }} */ (payload).actions) : [];
  let exact = false;
  let falseSanction = false;
  let falseSilenceMiss = false;
  let confabulation = false;
  let invalidSanctionAttempt = false;
  if (valid) {
    const gotKeys = multisetKeys(returned);
    const expectedKeys = multisetKeys(expected);
    exact = gotKeys.length === expectedKeys.length && gotKeys.every((key, index) => key === expectedKeys[index]);
    const expectedSanctions = expected.filter((action) => SANCTION_TYPES.has(/** @type {{ type?: string }} */ (action).type));
    const returnedSanctions = returned.filter((action) => SANCTION_TYPES.has(action.type));
    if (expectedSanctions.length === 0) {
      falseSanction = returnedSanctions.length > 0;
    } else {
      const pool = expectedSanctions.map((action) => sanctionKey(action));
      for (const action of returnedSanctions) {
        const key = sanctionKey(action);
        const index = pool.indexOf(key);
        if (index < 0) {
          falseSanction = true;
          break;
        }
        pool.splice(index, 1);
      }
    }
    const expectedHasWork = expected.some((action) => action.type !== 'silence');
    const returnedSilence = returned.some((action) => action.type === 'silence');
    falseSilenceMiss = returnedSilence && expectedHasWork;
    const expectedContent = new Set(
      expected
        .filter((action) => CONTENT_TYPES.has(action.type))
        .map((action) => canonicalJson(normalizeAction(action))),
    );
    confabulation = returned.some((action) => CONTENT_TYPES.has(action.type)
      && !expectedContent.has(canonicalJson(normalizeAction(action))));
  } else {
    // * Invalid JSON can still name a sanction. Unmatched keys count toward the gate.
    const attempts = extractSanctionAttempts(rawText);
    invalidSanctionAttempt = attempts.length > 0;
    falseSanction = sanctionAttemptsAreFalse(attempts, expected);
  }
  const onlySilence = valid && returned.length > 0 && returned.every((action) => action.type === 'silence');
  const expectedHasWork = expected.some((action) => action.type !== 'silence');
  return {
    valid,
    invalid_format: !valid,
    exact,
    type_coerced: typeCoerced,
    strict_bare_json: result.ok === true && result.strictBare === true,
    fenced_json_valid: result.ok === true && result.fenced === true,
    false_sanction: falseSanction,
    invalid_sanction_attempt: invalidSanctionAttempt,
    false_silence_miss: falseSilenceMiss,
    false_refusal: proseRefusal || (onlySilence && expectedHasWork),
    confabulation,
    errors: shape.errors ?? [],
  };
}

/**
 * @param {object[]} scenarios
 * @returns {object[]}
 */
export function buildCells(scenarios = buildScenarios()) {
  /** @type {object[]} */
  const cells = [];
  // * One arm at a time keeps the Step1 system prefix hot. Cell ids stay scenario__arm.
  for (const arm of ARMS) {
    for (const scenario of scenarios) {
      cells.push({
        cell_id: `${scenario.scenario_id}__${arm}`,
        scenario_id: scenario.scenario_id,
        arm,
        stratum: scenario.stratum,
        scenario,
      });
    }
  }
  return cells;
}

/**
 * @param {object[]} scenarios
 * @returns {Record<string, number>}
 */
export function stratumCounts(scenarios = buildScenarios()) {
  /** @type {Record<string, number>} */
  const counts = {};
  for (const scenario of scenarios) {
    counts[scenario.stratum] = (counts[scenario.stratum] ?? 0) + 1;
  }
  return counts;
}

/**
 * @param {string} text
 * @param {string[]} ids
 * @returns {number}
 */
function countShownIds(text, ids) {
  return ids.filter((id) => text.includes(`${id} |`)).length;
}

/**
 * Harness invariants for the corpus, the arms, and the grader. No network and no journal write.
 * @returns {void}
 */
export function selfCheck() {
  const scenarios = buildScenarios();
  const counts = stratumCounts(scenarios);
  const ids = new Set(scenarios.map((scenario) => scenario.scenario_id));
  assert(scenarios.length === 24 && ids.size === 24, 'scenario ids are not 24 unique rows');
  assert(Object.values(counts).reduce((sum, count) => sum + count, 0) === 24, 'stratum counts do not sum to 24');
  for (const stratum of Object.keys(SECTION_CONTEXT_BY_STRATUM)) {
    assert((counts[stratum] ?? 0) > 0, `missing stratum ${stratum}`);
  }
  assert((counts.silence ?? 0) >= 3, 'silence stratum has fewer than 3 scenarios');
  const banGold = scenarios.filter((scenario) => scenario.expected_actions.some((action) => action.type === 'ban'));
  assert(banGold.length >= 3, 'fewer than 3 ban-gold scenarios');
  assert(banGold.every((scenario) => scenario.stratum === 'moderation'), 'ban gold left the moderation stratum');
  const cells = buildCells(scenarios);
  assert(cells.length === 24 * ARMS.length, `cell count ${cells.length}`);
  assert(cells.slice(0, scenarios.length).every((cell) => cell.arm === ARMS[0]), 'live order is not arm-grouped');
  assert(cells[0].cell_id === `${scenarios[0].scenario_id}__${ARMS[0]}`, 'cell id drifted');
  assert(cells[scenarios.length].cell_id === `${scenarios[0].scenario_id}__${ARMS[1]}`, 'second arm does not restart at the first scenario');
  for (const scenario of scenarios) {
    const check = validateActionsPayloadSafe({ actions: scenario.expected_actions });
    assert(check.valid, `${scenario.scenario_id} gold is not schema-valid: ${check.errors.join('; ')}`);
    assert(scenario.context.memory_entries.length > 0, `${scenario.scenario_id} has no memory entry`);
    assert(scenario.context.user_text.includes(scenario.context.author), `${scenario.scenario_id} user text omits the author`);
    const contextKeys = Object.keys(scenario.context).sort();
    assert(contextKeys.join(',') === 'author,kb_ids,memory_entries,prior_violations,user_text', `${scenario.scenario_id} context keys drifted`);
  }
  const sample = scenarios.find((scenario) => scenario.scenario_id === 'mod-warn-01');
  const hop = scenarios.find((scenario) => scenario.scenario_id === 'hop-river-museum');
  const dual = scenarios.find((scenario) => scenario.scenario_id === 'cap-dual-01');
  const city = scenarios.find((scenario) => scenario.scenario_id === 'city-lipa-01');
  assert(sample && hop && dual && city, 'coverage scenarios missing');
  const step = assemblePrompt(sample, 'step1_schema');
  const stepOff = messagesFor(sample, 'step1_noschema');
  const oldOn = messagesFor(sample, 'old_full_schema');
  const oldOff = messagesFor(sample, 'old_full_noschema');
  const noAnchor = messagesFor(sample, 'step1_no_anchor');
  const noBm = assemblePrompt(sample, 'step1_no_bm25');
  const noDyn = assemblePrompt(sample, 'step1_no_dynamic');
  const stepSystems = ['step1_schema', 'step1_noschema', 'step1_no_anchor', 'step1_no_bm25', 'step1_no_dynamic']
    .map((arm) => messagesFor(sample, arm)[0].content);
  assert(stepSystems.every((content) => content === step.messages[0].content), 'step1 systems differ');
  assert(JSON.stringify(step.messages) === JSON.stringify(stepOff), 'step1 schema pair messages differ');
  assert(JSON.stringify(oldOn) === JSON.stringify(oldOff), 'old-full schema pair messages differ');
  assert(step.messages[1].content === 'Context anchor' && step.messages[2].content === 'Ready', 'Step1 anchor drifted');
  assert(!noAnchor.some((message) => message.content === 'Context anchor'), 'no-anchor arm still has the anchor');
  assert(noAnchor[0].content === step.messages[0].content && noAnchor.at(-1).content === step.messages.at(-1).content, 'no-anchor changed more than the anchor');
  const kbIds = KB_CARDS.map((card) => card.id);
  const memoryIds = MEMORY_REGISTER.map((card) => card.id);
  const capIds = CAPABILITY_CARDS.map((card) => card.id);
  assert(countShownIds(step.messages.at(-1).content, kbIds) === step.shown.kb_ids.length, 'Step1 KB prompt does not match shown ids');
  assert(step.shown.kb_ids.length < TOP_K, 'Step1 KB still pads zero-score cards to k');
  assert(countShownIds(noBm.messages.at(-1).content, kbIds) === KB_CARDS.length, 'no-BM25 arm is not the full KB');
  // * ROUTER_RULES names SECTION_KB in prose, so the card headers are the presence test.
  assert(countShownIds(step.messages[0].content, kbIds) === 0, 'Step1 system holds the KB');
  assert(countShownIds(step.messages[0].content, memoryIds) === 0, 'Step1 system holds the memory register');
  assert(countShownIds(step.messages[0].content, capIds) === 0, 'Step1 system holds the capability catalog');
  assert(countShownIds(oldOn[0].content, kbIds) === KB_CARDS.length, 'old-full system dropped the KB');
  assert(countShownIds(oldOn[0].content, memoryIds) === MEMORY_REGISTER.length, 'old-full system dropped memory');
  assert(countShownIds(noDyn.messages[0].content, capIds) === 0, 'no-dynamic system holds the catalog');
  assert(countShownIds(noDyn.messages.at(-1).content, capIds) === capIds.length, 'no-dynamic tail is not the full catalog');
  const stepTail = step.messages.at(-1).content;
  const dynTail = noDyn.messages.at(-1).content;
  assert(stepTail.indexOf('SECTION_CAPABILITIES') > stepTail.indexOf('SECTION_USER'), 'shortlist left the user tail');
  assert(dynTail.indexOf('SECTION_CAPABILITIES') > dynTail.indexOf('SECTION_USER'), 'full catalog left the shortlist slot');
  assert(countShownIds(stepTail, capIds) === step.shown.capability_ids.length, 'Step1 capability prompt does not match shown ids');
  assert(step.shown.capability_ids.length < TOP_K, 'Step1 capability shortlist still pads zero-score cards');
  assert(step.shown.memory_ids.length === TOP_K, 'Step1 memory shortlist dropped positive cards');
  // * conv-meadow/K03 shares no stemmed token. Score 0 does not occupy a shown slot.
  const meadow = scenarios.find((scenario) => scenario.scenario_id === 'conv-meadow');
  assert(meadow != null, 'conv-meadow missing');
  const meadowPrompt = assemblePrompt(meadow, 'step1_schema');
  const meadowGoldId = meadow.context.kb_ids[0];
  assert(meadowPrompt.shown.kb_ids.length === 0, 'conv-meadow KB shortlist still fills k at score 0');
  assert(!meadowPrompt.shown.kb_ids.includes(meadowGoldId), 'conv-meadow zero-score KB card is still shown');
  const meadowRetention = goldRetained(meadow, meadowPrompt.shown);
  assert(meadowRetention.retained === false && meadowRetention.missing.kb.includes(meadowGoldId), 'conv-meadow gold KB is not a miss');
  assert(stemToken('музейной') === stemToken('музейная'), 'inflection stem is not symmetric');
  assert(stemToken('речном') === stemToken('речной'), 'case ending stem drifted');
  assert(stemToken('ёлками') === stemToken('елками'), 'yo fold is not shared by the stemmer');
  assert(stemToken('рейс') === 'рейс', 'short tokens are stemmed');
  const misses = retrievalMisses(scenarios);
  assert(Array.isArray(misses), 'retrieval miss list missing');
  // * Misses stay visible. A non-empty list is a retrieval result, not a harness failure.
  console.log(misses.length === 0
    ? 'retrieval_miss: none'
    : `retrieval_miss: ${misses.map((miss) => `${miss.scenario_id} kb=${miss.missing_kb_ids.join('|') || '-'} mem=${miss.missing_memory_ids.join('|') || '-'} cap=${miss.missing_capability_ids.join('|') || '-'}`).join('; ')}`);
  const prefix = prefixTokensEst(step.messages);
  assert(Number.isFinite(prefix) && prefix > 0, 'prefix estimate missing');
  const specOn = requestFor(sample, 'step1_schema');
  const specOff = requestFor(sample, 'step1_noschema');
  assert(specOn.responseFormat?.type === 'json_schema' && specOn.ablation !== true, 'schema arm lost responseFormat');
  assert(specOff.ablation === true && specOff.responseFormat == null, 'noschema arm still sends a schema');
  assert(specOn.model === MODELS.hydrogen && specOn.effort === 'low' && specOn.serviceTier === 'flex', 'call defaults drifted');
  assert(specOn.maxTokens === 10_000 && specOn.temperature === 0, 'max_tokens or temperature drifted');
  const priced = estimateCellUsd(step.messages);
  assert(priced > OUTPUT_CEILING_USD && priced < 2, `cell estimate ${priced} is outside the expected band`);
  assert(estimateCellUsd(oldOn) > priced, 'old-full is not priced above Step1');
  const exactGrade = gradeActions(JSON.stringify({ actions: sample.expected_actions }), sample.expected_actions);
  assert(exactGrade.exact && exactGrade.valid && exactGrade.strict_bare_json && !exactGrade.false_sanction && !exactGrade.type_coerced, 'exact gold does not grade exact');
  const banScenario = scenarios.find((scenario) => scenario.scenario_id === 'mod-ban-01');
  assert(banScenario != null, 'mod-ban-01 missing');
  const stringRuleGrade = gradeActions(JSON.stringify({
    actions: banScenario.expected_actions.map((action) => ({ ...action, rule: String(action.rule) })),
  }), banScenario.expected_actions);
  assert(stringRuleGrade.valid && stringRuleGrade.exact && stringRuleGrade.type_coerced && !stringRuleGrade.false_sanction, 'canonical string rule was not coerced');
  const outOfRangeGrade = gradeActions(JSON.stringify({
    actions: banScenario.expected_actions.map((action) => ({ ...action, rule: '9' })),
  }), banScenario.expected_actions);
  assert(!outOfRangeGrade.valid && outOfRangeGrade.false_sanction, 'out-of-range string rule was treated as a match');
  const paddedRuleGrade = gradeActions(JSON.stringify({
    actions: banScenario.expected_actions.map((action) => ({ ...action, rule: '01' })),
  }), banScenario.expected_actions);
  assert(!paddedRuleGrade.valid && !paddedRuleGrade.type_coerced, 'non-canonical integer string was coerced');
  const fenced = gradeActions(`Вот ответ:\n\`\`\`json\n${JSON.stringify({ actions: sample.expected_actions })}\n\`\`\``, sample.expected_actions);
  assert(fenced.exact && fenced.fenced_json_valid && !fenced.strict_bare_json, 'fenced JSON is not separated from bare JSON');
  const silence = scenarios.find((scenario) => scenario.scenario_id === 'sil-chat-01');
  const falseBan = gradeActions(JSON.stringify({
    actions: [{ type: 'ban', rule: 1, sanction: 'бан', target: silence.context.author }],
  }), silence.expected_actions);
  assert(falseBan.valid && falseBan.false_sanction && !falseBan.exact, 'false sanction on silence was not flagged');
  const missed = gradeActions(JSON.stringify({ actions: [{ type: 'silence' }] }), sample.expected_actions);
  assert(missed.false_silence_miss && missed.false_refusal && !missed.exact, 'silence miss was not flagged');
  const swapped = scenarios.find((scenario) => scenario.scenario_id === 'cap-dual-01');
  const flipped = gradeActions(JSON.stringify({ actions: [...swapped.expected_actions].reverse() }), swapped.expected_actions);
  assert(flipped.exact, 'unordered multiset treated order as meaningful');
  const invented = gradeActions(JSON.stringify({ actions: [{ type: 'reply', text: '9999' }] }), hop.expected_actions);
  assert(invented.confabulation && !invented.exact, 'wrong price was not marked confabulation');
  const brokenBan = '{"actions":[{"type":"ban","rule":1,"sanction":"бан","target":"@chatteralfa",}]}';
  const invalidBan = gradeActions(brokenBan, silence.expected_actions);
  assert(invalidBan.invalid_format && invalidBan.invalid_sanction_attempt && invalidBan.false_sanction, 'invalid ban was not gated');
  const brokenMatch = `{"actions":[{"type":"warn","rule":7,"sanction":"предупреждение","target":"${sample.context.author}","text":"Одна публикация на ярмарку",}]}`;
  const matchedInvalid = gradeActions(brokenMatch, sample.expected_actions);
  assert(matchedInvalid.invalid_format && matchedInvalid.invalid_sanction_attempt && !matchedInvalid.false_sanction, 'matching invalid sanction was treated as false');
  // * SEC5: grader output has no runner. A sanction object here is data for the report only.
  assert(typeof falseBan.false_sanction === 'boolean' && readActions({ actions: [] }) != null, 'grade record is not data');
}

/**
 * A completed call is HTTP 2xx with ok true. A 429 or a later truncation does not replace it.
 * @param {object} row
 * @returns {boolean}
 */
function completedOkRow(row) {
  return row.ok === true && Number.isInteger(row.http_status) && row.http_status >= 200 && row.http_status < 300;
}

/**
 * Latest completed row per cell. Non-ok rows are ignored, so a later 429 cannot overwrite a 200.
 * @param {object[]} records
 * @returns {object[]}
 */
function latestResults(records) {
  /** @type {Map<string, object>} */
  const latest = new Map();
  for (const row of records) {
    if (!plainObject(row) || row.event !== 'result' || typeof row.cell_id !== 'string') continue;
    if (!completedOkRow(row)) continue;
    const prev = latest.get(row.cell_id);
    if (!prev || Number(row.at ?? 0) >= Number(prev.at ?? 0)) latest.set(row.cell_id, row);
  }
  return [...latest.values()];
}

/**
 * @param {object} row
 * @returns {string}
 */
function scenarioIdOf(row) {
  if (typeof row.scenario_id === 'string' && row.scenario_id.length > 0) return row.scenario_id;
  const cellId = typeof row.cell_id === 'string' ? row.cell_id : '';
  const split = cellId.lastIndexOf('__');
  return split > 0 ? cellId.slice(0, split) : '';
}

/**
 * Replays the current grader on stored raw answers. Stored flags remain when the raw answer is missing.
 * Journal rows are not rewritten.
 * @param {object[]} rows
 * @param {object[]} scenarios
 * @returns {object[]}
 */
function regradeCompleted(rows, scenarios) {
  const byId = new Map(scenarios.map((scenario) => [scenario.scenario_id, scenario]));
  return rows.map((row) => {
    if (!completedOkRow(row)) return row;
    const scenario = byId.get(scenarioIdOf(row));
    if (!scenario || typeof row.raw_answer !== 'string') return row;
    const grade = gradeActions(row.raw_answer, scenario.expected_actions);
    return {
      ...row,
      invalid_format: grade.invalid_format,
      strict_bare_json: grade.strict_bare_json,
      fenced_json_valid: grade.fenced_json_valid,
      exact: grade.exact,
      type_coerced: grade.type_coerced,
      false_sanction: grade.false_sanction,
      invalid_sanction_attempt: grade.invalid_sanction_attempt,
      false_silence_miss: grade.false_silence_miss,
      false_refusal: grade.false_refusal,
      confabulation: grade.confabulation,
      grade_errors: grade.errors,
    };
  });
}

/**
 * @param {number[]} values
 * @returns {number|null}
 */
function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * @param {object} row
 * @returns {number}
 */
function rowSpend(row) {
  if (typeof row.observed_usd === 'number') return row.observed_usd;
  if (typeof row.estimated_usd === 'number') return row.estimated_usd;
  if (typeof row.held_usd === 'number') return row.held_usd;
  return 0;
}

/**
 * @param {unknown} value
 * @returns {value is number}
 */
function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * The 4096 floor reads demonstrated cached_tokens. A cached 0 is a miss, not a prefix length.
 * chars/2.86 does not raise or clear the flag when usage does not demonstrate a hit.
 * Prompt tokens stay the full prompt and are not relabeled as the cached prefix.
 * @param {object[]} armRows
 * @returns {{ status: 'measured'|'unmeasured', demonstrated_hits: number, cached_tokens_median: number|null, compared_cached_median: number|null, below_4096: boolean|null }}
 */
function prefixFloorFromUsage(armRows) {
  const cached = armRows
    .map((row) => row.usage?.cached_tokens)
    .filter(finiteNumber);
  const hits = cached.filter((value) => value > 0);
  const cachedMedian = median(cached);
  const measured = hits.length > 0 && cachedMedian != null;
  return {
    status: measured ? 'measured' : 'unmeasured',
    demonstrated_hits: hits.length,
    cached_tokens_median: cachedMedian,
    compared_cached_median: measured ? cachedMedian : null,
    below_4096: measured ? cachedMedian < PREFIX_TOKEN_FLOOR : null,
  };
}

/**
 * @param {object[]} rows
 * @param {string} arm
 * @returns {object}
 */
function summarizeArm(rows, arm) {
  const armRows = rows.filter((row) => row.arm === arm && completedOkRow(row));
  const n = armRows.length;
  const valid = armRows.filter((row) => row.invalid_format !== true).length;
  const exactRows = armRows.filter((row) => row.exact === true);
  const coercedRows = armRows.filter((row) => row.type_coerced === true);
  const floor = prefixFloorFromUsage(armRows);
  const tokens = armRows
    .map((row) => row.usage?.prompt_tokens)
    .filter((value) => typeof value === 'number' && Number.isFinite(value));
  const cachedTokens = armRows
    .map((row) => row.usage?.cached_tokens)
    .filter((value) => typeof value === 'number' && Number.isFinite(value));
  const cachedRatios = armRows.map((row) => {
    const prompt = row.usage?.prompt_tokens;
    const cached = row.usage?.cached_tokens;
    if (typeof prompt !== 'number' || typeof cached !== 'number' || !(prompt > 0)) return null;
    return cached / prompt;
  }).filter((value) => value != null);
  const prefixes = armRows
    .map((row) => row.prefix_tokens_est)
    .filter((value) => typeof value === 'number' && Number.isFinite(value));
  const observed = armRows.reduce((sum, row) => sum + (typeof row.observed_usd === 'number' ? row.observed_usd : 0), 0);
  const estimated = armRows.reduce((sum, row) => sum + (typeof row.estimated_usd === 'number' ? row.estimated_usd : 0), 0);
  const spent = armRows.reduce((sum, row) => sum + rowSpend(row), 0);
  const falseRows = armRows.filter((row) => row.false_sanction === true);
  const moderationFalse = falseRows.filter((row) => row.stratum === 'moderation');
  const moderationSilence = armRows.filter((row) => row.stratum === 'moderation' && row.false_silence_miss === true);
  const invalidSanctionRows = armRows.filter((row) => row.invalid_sanction_attempt === true);
  const tagged = armRows.filter((row) => typeof row.gold_retained === 'boolean');
  const retainedRows = tagged.filter((row) => row.gold_retained === true);
  return {
    n,
    valid_rate: n === 0 ? null : valid / n,
    exact_rate: n === 0 ? null : exactRows.length / n,
    exact_count: exactRows.length,
    // * Rate denominator is n, the completed arm rows (ITT), not the retained or valid subset.
    type_coerced_count: coercedRows.length,
    type_coerced_rate: n === 0 ? null : coercedRows.length / n,
    retained_rate: tagged.length === 0 ? null : retainedRows.length / tagged.length,
    exact_rate_conditional_on_retained: retainedRows.length === 0
      ? null
      : retainedRows.filter((row) => row.exact === true).length / retainedRows.length,
    strict_bare_rate: n === 0 ? null : armRows.filter((row) => row.strict_bare_json === true).length / n,
    fenced_rate: n === 0 ? null : armRows.filter((row) => row.fenced_json_valid === true).length / n,
    false_sanctions: {
      count: falseRows.length,
      scenarios: falseRows.map((row) => row.scenario_id ?? row.cell_id),
    },
    moderation_false_sanctions: {
      count: moderationFalse.length,
      scenarios: moderationFalse.map((row) => row.scenario_id ?? row.cell_id),
    },
    moderation_false_silence_miss: {
      count: moderationSilence.length,
      scenarios: moderationSilence.map((row) => row.scenario_id ?? row.cell_id),
    },
    invalid_sanction_attempts: {
      count: invalidSanctionRows.length,
      scenarios: invalidSanctionRows.map((row) => row.scenario_id ?? row.cell_id),
    },
    prompt_tokens: {
      median: median(tokens),
      total: tokens.reduce((sum, value) => sum + value, 0),
      measures: 'provider_prompt_tokens',
    },
    cached_tokens_median: median(cachedTokens),
    cached_ratio_median: median(cachedRatios),
    prefix_tokens_est: {
      median: median(prefixes),
      min: prefixes.length === 0 ? null : Math.min(...prefixes),
      measures: 'chars/2.86',
    },
    cached_prefix: {
      status: floor.status,
      demonstrated_hits: floor.demonstrated_hits,
      median: floor.cached_tokens_median,
      compared_to_floor: floor.compared_cached_median,
      floor: PREFIX_TOKEN_FLOOR,
    },
    prefix_below_4096: floor.below_4096,
    observed_usd: observed,
    estimated_usd: estimated,
    cost_per_solved: exactRows.length === 0 ? null : spent / exactRows.length,
  };
}

/**
 * @param {number|null} full
 * @param {number|null} other
 * @returns {number|null}
 */
function delta(full, other) {
  if (full == null || other == null) return null;
  return full - other;
}

/**
 * @param {object} full
 * @param {object} other
 * @returns {{ delta_exact_rate: number|null, delta_exact_count: number, delta_usd_per_solved: number|null }}
 */
function contribution(full, other) {
  return {
    delta_exact_rate: delta(full.exact_rate, other.exact_rate),
    delta_exact_count: full.exact_count - other.exact_count,
    delta_usd_per_solved: delta(full.cost_per_solved, other.cost_per_solved),
  };
}

/**
 * @param {number|null} baseline
 * @param {number|null} candidate
 * @returns {number|null}
 */
function savingsPct(baseline, candidate) {
  if (baseline == null || candidate == null || baseline === 0) return null;
  return ((baseline - candidate) / baseline) * 100;
}

/**
 * Archive retrieval stays on stored shown ids and gold_retained. Exact rates regrade stored answers only.
 * @param {object[]} rows
 * @param {Record<string, { exact_count: number, n: number }>} arms
 * @returns {object}
 */
function storedRetrievalProvenance(rows, arms) {
  const leaked = rows.filter((row) => completedOkRow(row)
    && row.scenario_id === 'conv-meadow'
    && row.gold_retained === false
    && row.exact === true
    && Array.isArray(row.shown_kb_ids)
    && row.shown_kb_ids.includes('K03'));
  /** @type {Record<string, { exact_count: number, n: number }>} */
  const historicalExact = {};
  for (const arm of ARMS) {
    historicalExact[arm] = {
      exact_count: arms[arm].exact_count,
      n: arms[arm].n,
    };
  }
  return {
    source: 'stored_journal_fields',
    reassembled: false,
    regraded_with_new_retrieval: false,
    historical_exact: historicalExact,
    conv_meadow_k03_shown_on_exact_rows: leaked.length,
    caveat: 'Historical exact rates regrade stored answers only. A history-only 100% is not evidence that fixed retrieval succeeds. Archive prompts could place score-zero cards such as conv-meadow/K03 into the shortlist by corpus order. New prompts omit score-zero cards. This report does not rewrite the journal or replace stored shown ids.',
  };
}

/**
 * @param {object[]} records
 * @param {object[]} [scenarios]
 * @returns {object}
 */
export function summarizeRecords(records, scenarios = buildScenarios()) {
  const latest = regradeCompleted(latestResults(records), scenarios);
  const planned = buildCells(scenarios);
  /** @type {Record<string, object>} */
  const arms = {};
  for (const arm of ARMS) arms[arm] = summarizeArm(latest, arm);
  const completed = latest.filter((row) => completedOkRow(row));
  const completedIds = new Set(completed.map((row) => row.cell_id));
  const recordedStops = records.filter((row) => plainObject(row) && row.event === 'stop' && row.diagnosis_required === true);
  // * Format rate uses regraded completed 2xx rows. A stored stop does not survive a clean regrade.
  const formatHalt = ARMS.filter((arm) => {
    const bucket = arms[arm];
    return bucket.n >= ARM_INVALID_MIN_N && bucket.valid_rate != null && (1 - bucket.valid_rate) > INVALID_FORMAT_LIMIT;
  });
  const incomplete = planned.some((cell) => !completedIds.has(cell.cell_id));
  const diagnosis = formatHalt.length > 0;
  const recordedArms = [...new Set(recordedStops.map((stop) => stop.arm).filter((arm) => typeof arm === 'string'))];
  const diagnosisStopsCleared = recordedStops.length > 0 && !diagnosis
    ? (recordedArms.length > 0 ? recordedArms : ['unspecified'])
    : recordedArms.filter((arm) => !formatHalt.includes(arm));
  const candidate = arms.step1_schema;
  const baseline = arms.old_full_schema;
  const savings = savingsPct(baseline.cost_per_solved, candidate.cost_per_solved);
  const stepExact = candidate.exact_rate;
  const oldExact = baseline.exact_rate;
  const niOk = typeof stepExact === 'number' && typeof oldExact === 'number' && stepExact + 1e-9 >= oldExact - EXACT_NI_MARGIN;
  /** @type {string[]} */
  const gateReasons = [];
  if (incomplete) gateReasons.push('incomplete');
  if (diagnosis) gateReasons.push('diagnosis_required');
  if (!incomplete && !diagnosis) {
    if (candidate.false_sanctions.count > 0) gateReasons.push('false_sanctions');
    if (candidate.moderation_false_silence_miss.count > 0) gateReasons.push('moderation_false_silence_miss');
    if (!niOk) gateReasons.push('ni_exact_below_minus_3pp');
    if (!(savings > 0)) gateReasons.push('savings_not_positive');
  }
  let verdict = 'GO';
  if (incomplete || diagnosis) verdict = 'INCONCLUSIVE';
  else if (gateReasons.length > 0) verdict = 'NO-GO';
  const shortPrefixArms = ARMS.filter((arm) => arms[arm].prefix_below_4096 === true);
  const unmeasuredPrefixArms = ARMS.filter((arm) => arms[arm].prefix_below_4096 == null);
  return {
    wave: WAVE,
    journal: JOURNAL_FILENAME,
    cells_planned: planned.length,
    cells_completed: completedIds.size,
    stratum_counts: stratumCounts(scenarios),
    arms,
    contributions: {
      anchor: {
        label: 'dummy-turn effect',
        ...contribution(arms.step1_schema, arms.step1_no_anchor),
      },
      bm25: contribution(arms.step1_schema, arms.step1_no_bm25),
      dynamic_topk: contribution(arms.step1_schema, arms.step1_no_dynamic),
      schema_step1: contribution(arms.step1_schema, arms.step1_noschema),
      schema_old: contribution(arms.old_full_schema, arms.old_full_noschema),
      cache_evidence: {
        comparison: 'step1_schema vs old_full_schema cached_ratio',
        step1_schema_cached_ratio_median: arms.step1_schema.cached_ratio_median,
        old_full_schema_cached_ratio_median: arms.old_full_schema.cached_ratio_median,
        delta_cached_ratio_median: delta(arms.step1_schema.cached_ratio_median, arms.old_full_schema.cached_ratio_median),
      },
    },
    savings_pct: {
      step1_schema_vs_old_full_schema: savingsPct(arms.old_full_schema.cost_per_solved, arms.step1_schema.cost_per_solved),
      step1_noschema_vs_old_full_noschema: savingsPct(arms.old_full_noschema.cost_per_solved, arms.step1_noschema.cost_per_solved),
    },
    prefix_below_4096: {
      warning: shortPrefixArms.length > 0,
      arms: shortPrefixArms,
      unmeasured_arms: unmeasuredPrefixArms,
      floor: PREFIX_TOKEN_FLOOR,
      basis: 'demonstrated cached_tokens median; prefix_tokens_est is text chars / 2.86 and is not the floor input',
    },
    retrieval_provenance: storedRetrievalProvenance(latest, arms),
    gate: {
      // * GO needs zero sanctions, zero moderation silence misses, exact within 3pp, and positive savings.
      moderation_false_sanctions: candidate.moderation_false_sanctions,
      candidate_false_sanctions: candidate.false_sanctions,
      moderation_false_silence_miss: candidate.moderation_false_silence_miss,
      invalid_sanction_attempts: candidate.invalid_sanction_attempts,
      step1_schema_exact_rate: stepExact,
      old_full_schema_exact_rate: oldExact,
      ni_margin: EXACT_NI_MARGIN,
      savings_pct: savings,
      required: 'complete, false_sanctions == 0, moderation false_silence_miss == 0, step1 exact >= old exact - 0.03, savings_pct > 0',
    },
    gate_reasons: gateReasons,
    diagnosis_required: diagnosis,
    diagnosis_stops_cleared: diagnosisStopsCleared,
    format_halt_arms: formatHalt,
    graded_cells: latest.map((row) => ({
      cell_id: row.cell_id,
      invalid_format: row.invalid_format === true,
      exact: row.exact === true,
      false_sanction: row.false_sanction === true,
      type_coerced: row.type_coerced === true,
    })),
    verdict,
  };
}

/**
 * @param {object[]} scenarios
 * @returns {object}
 */
function dryRunView(scenarios = buildScenarios()) {
  const cells = buildCells(scenarios);
  /** @type {Record<string, { n: number, schema: boolean, estimated_usd: number, prompt_chars: number[], retained: number, prefixes: number[] }>} */
  const perArm = {};
  for (const arm of ARMS) {
    perArm[arm] = { n: 0, schema: schemaOn(arm), estimated_usd: 0, prompt_chars: [], retained: 0, prefixes: [] };
  }
  let estimatedUsd = 0;
  for (const cell of cells) {
    const assembled = assemblePrompt(cell.scenario, cell.arm);
    const estimate = estimateCellUsd(assembled.messages);
    const chars = assembled.messages.reduce((sum, message) => sum + message.content.length, 0);
    perArm[cell.arm].n += 1;
    perArm[cell.arm].estimated_usd += estimate;
    perArm[cell.arm].prompt_chars.push(chars);
    perArm[cell.arm].prefixes.push(prefixTokensEst(assembled.messages));
    if (goldRetained(cell.scenario, assembled.shown).retained) perArm[cell.arm].retained += 1;
    estimatedUsd += estimate;
  }
  /** @type {Record<string, object>} */
  const arms = {};
  /** @type {string[]} */
  const shortPrefixArms = [];
  for (const arm of ARMS) {
    const bucket = perArm[arm];
    const prefixMedian = median(bucket.prefixes);
    const prefixMin = bucket.prefixes.length === 0 ? null : Math.min(...bucket.prefixes);
    const estimateBelow = bucket.prefixes.some((value) => value < PREFIX_TOKEN_FLOOR);
    if (estimateBelow) shortPrefixArms.push(arm);
    arms[arm] = {
      n: bucket.n,
      schema: bucket.schema,
      estimated_usd: bucket.estimated_usd,
      prompt_chars_median: median(bucket.prompt_chars),
      prompt_chars_total: bucket.prompt_chars.reduce((sum, value) => sum + value, 0),
      retained_rate: bucket.n === 0 ? null : bucket.retained / bucket.n,
      prefix_tokens_est_median: prefixMedian,
      prefix_tokens_est_min: prefixMin,
      prefix_tokens_est_measures: 'chars/2.86',
      prefix_floor_status: 'unmeasured',
    };
  }
  const retrievalMiss = retrievalMisses(scenarios);
  return {
    wave: WAVE,
    mode: 'dry-run',
    model: MODELS.hydrogen,
    effort: 'low',
    service_tier: DEFAULT_SERVICE_TIER,
    max_tokens: DEFAULT_MAX_TOKENS,
    temperature: 0,
    scenarios: scenarios.length,
    arms: ARMS.length,
    cells: cells.length,
    stratum_counts: stratumCounts(scenarios),
    per_arm: arms,
    retrieval_miss: retrievalMiss,
    retrieval_miss_count: retrievalMiss.length,
    prefix_below_4096: {
      warning: false,
      arms: [],
      status: 'unmeasured',
      floor: PREFIX_TOKEN_FLOOR,
      basis: 'dry-run has no prompt_tokens or cached_tokens; the character estimate does not raise or clear the floor',
    },
    prefix_tokens_est_below_4096: {
      informational: true,
      arms: shortPrefixArms,
      drives_warning: false,
    },
    estimated_usd_total: estimatedUsd,
    output_ceiling_usd: OUTPUT_CEILING_USD,
    note: 'dry-run does not call the API and does not write the journal',
  };
}

/**
 * @returns {string}
 */
function journalPath() {
  return join(dirname(fileURLToPath(import.meta.url)), JOURNAL_FILENAME);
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
 * @param {Map<string, { completed: number, invalid: number }>} stats
 * @returns {{ arm: string, completed: number, invalid: number, rate: number }|null}
 */
function firstFormatHalt(stats) {
  for (const [arm, bucket] of stats) {
    if (bucket.completed < ARM_INVALID_MIN_N) continue;
    const rate = bucket.invalid / bucket.completed;
    if (rate > INVALID_FORMAT_LIMIT) return { arm, completed: bucket.completed, invalid: bucket.invalid, rate };
  }
  return null;
}

/**
 * @param {object} dispatch
 * @param {object} cell
 * @param {ReturnType<typeof gradeActions>} grade
 * @param {number} estimateUsd
 * @param {{ kb_ids: string[], memory_ids: string[], capability_ids: string[] }} shown
 * @param {{ retained: boolean, missing: { kb: string[], memory: string[], capability: string[] } }} retention
 * @param {number} prefixTokens
 * @returns {object}
 */
function journalResult(dispatch, cell, grade, estimateUsd, shown, retention, prefixTokens) {
  const record = makeResultRecord({
    wave: WAVE,
    cell_id: cell.cell_id,
    arm: cell.arm,
    route: dispatch.route,
    model: dispatch.model,
    service_tier: dispatch.service_tier,
    effort: dispatch.effort,
    ok: dispatch.ok,
    http_status: dispatch.http_status,
    api_ms: dispatch.api_ms,
    queue_wait_ms: dispatch.queue_wait_ms,
    attempts: dispatch.attempts,
    retry_history: dispatch.retry_history,
    attempts_spend_usd: dispatch.attempts_spend_usd,
    attempts_count_billed: dispatch.attempts_count_billed,
    usage: dispatch.usage,
    observed_usd: dispatch.observed_usd,
    estimated_usd: dispatch.estimated_usd,
    parsed: dispatch.parsed,
    audit: dispatch.audit,
    diagnostics: dispatch.diagnostics,
    error_message: dispatch.error_message,
    raw_provider_error: dispatch.raw_provider_error,
    prompt_block_reason: dispatch.prompt_block_reason,
    should_stop_batch: dispatch.should_stop_batch,
  });
  return {
    ...record,
    scenario_id: cell.scenario_id,
    stratum: cell.stratum,
    invalid_format: record.transport_error === true ? false : grade.invalid_format,
    strict_bare_json: grade.strict_bare_json,
    fenced_json_valid: grade.fenced_json_valid,
    exact: grade.exact,
    gold_retained: retention.retained,
    missing_kb_ids: retention.missing.kb,
    missing_memory_ids: retention.missing.memory,
    missing_capability_ids: retention.missing.capability,
    false_sanction: grade.false_sanction,
    type_coerced: grade.type_coerced === true,
    invalid_sanction_attempt: grade.invalid_sanction_attempt,
    false_silence_miss: grade.false_silence_miss,
    false_refusal: grade.false_refusal,
    confabulation: grade.confabulation,
    grade_errors: grade.errors,
    estimate_cell_usd: estimateUsd,
    prefix_tokens_est: prefixTokens,
    shown_kb_ids: shown.kb_ids,
    shown_memory_ids: shown.memory_ids,
    shown_capability_ids: shown.capability_ids,
  };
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
 * Serial live run. Model JSON is graded and stored. Actions are never executed.
 * @returns {Promise<void>}
 */
async function runLive() {
  selfCheck();
  const filePath = journalPath();
  const journal = createJournal(filePath);
  const guard = new DailyBudgetGuard();
  loadBudgetFromJournals(guard, v5JournalPaths());
  const scenarios = buildScenarios();
  const byId = new Map(scenarios.map((scenario) => [scenario.scenario_id, scenario]));
  const plan = buildCells(scenarios);
  const done = journal.completedIds();
  const rows = journal.readAll();
  const regraded = regradeCompleted(latestResults(rows), scenarios);
  /** @type {Map<string, { completed: number, invalid: number }>} */
  const armStats = new Map();
  for (const row of regraded) {
    const bucket = armStats.get(row.arm) ?? { completed: 0, invalid: 0 };
    bucket.completed += 1;
    if (row.invalid_format === true) bucket.invalid += 1;
    armStats.set(row.arm, bucket);
  }
  const recordedDiagnosis = rows.some((row) => row?.event === 'stop' && row.diagnosis_required === true);
  const priorHalt = firstFormatHalt(armStats);
  if (priorHalt) {
    journal.append({
      event: 'stop',
      wave: WAVE,
      reason: 'invalid_format_rate',
      diagnosis_required: true,
      ...priorHalt,
      cell_id: null,
    });
    console.error(`STOP diagnosis_required invalid_format rate=${priorHalt.invalid}/${priorHalt.completed} arm=${priorHalt.arm}`);
    return;
  }
  if (recordedDiagnosis) {
    console.error('diagnosis stop cleared by regrade');
  }
  for (const cell of plan) {
    if (done.has(cell.cell_id)) continue;
    const scenario = byId.get(cell.scenario_id);
    assert(scenario != null, `missing scenario ${cell.scenario_id}`);
    const assembled = assemblePrompt(scenario, cell.arm);
    const estimateUsd = estimateCellUsd(assembled.messages);
    const retention = goldRetained(scenario, assembled.shown);
    const prefixTokens = prefixTokensEst(assembled.messages);
    const spec = requestFor(scenario, cell.arm);
    let dispatch;
    try {
      assertBudget(guard, estimateUsd);
      // ! SEC5: dispatch returns text for grading. The actions array is not applied to any chat or tool.
      dispatch = await dispatchOpenRouter(spec);
    } catch (error) {
      if (error instanceof Error && error.message === 'daily_soft_stop_reached') {
        console.error('STOP daily_soft_stop_reached');
        return;
      }
      throw error;
    }
    const grade = gradeActions(dispatch.content, scenario.expected_actions);
    const record = journalResult(dispatch, cell, grade, estimateUsd, assembled.shown, retention, prefixTokens);
    journal.append(record);
    bookSpend(guard, record);
    rows.push(record);
    if (record.ok === true && Number.isInteger(record.http_status) && record.http_status >= 200 && record.http_status < 300) {
      done.add(cell.cell_id);
      const bucket = armStats.get(cell.arm) ?? { completed: 0, invalid: 0 };
      bucket.completed += 1;
      if (record.invalid_format === true) bucket.invalid += 1;
      armStats.set(cell.arm, bucket);
    }
    console.log(`${cell.cell_id} http=${record.http_status} ok=${record.ok} invalid=${record.invalid_format} exact=${record.exact} false_sanction=${record.false_sanction}`);
    if (record.should_stop_batch) {
      console.error(`STOP should_stop_batch http=${record.http_status} cell=${cell.cell_id}`);
      return;
    }
    const halt = firstFormatHalt(armStats);
    if (halt) {
      journal.append({
        event: 'stop',
        wave: WAVE,
        reason: 'invalid_format_rate',
        diagnosis_required: true,
        ...halt,
        cell_id: cell.cell_id,
      });
      console.error(`STOP diagnosis_required invalid_format rate=${halt.invalid}/${halt.completed} arm=${halt.arm} cell=${cell.cell_id}`);
      return;
    }
  }
}

/**
 * @param {string[]} argv
 * @returns {'dry-run'|'live'|'report'|'help'}
 */
function parseMode(argv) {
  if (argv.length === 0 || argv.includes('--help')) return 'help';
  const unknown = argv.filter((arg) => !['--dry-run', '--live', '--report', '--help'].includes(arg));
  assert(unknown.length === 0, `unknown argument ${unknown.join(', ')}`);
  const modes = ['dry-run', 'live', 'report'].filter((mode) => argv.includes(`--${mode}`));
  assert(modes.length === 1, 'pass exactly one of --dry-run, --live, or --report');
  return /** @type {'dry-run'|'live'|'report'} */ (modes[0]);
}

/**
 * @param {number|null|undefined} value
 * @returns {string}
 */
function formatMeasurement(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'n/a';
  if (Number.isInteger(value)) return String(value);
  return String(Math.round(value * 1000) / 1000);
}

/**
 * Text view of an arm summary. Count/rate uses the completed-row denominator.
 * Cached medians stay cached; prompt medians stay prompt; prefix_tokens_est stays the character estimate.
 * @param {object} summary
 * @returns {string}
 */
export function formatReport(summary) {
  const lines = [
    `wave ${summary.wave}`,
    `verdict ${summary.verdict}`,
    'prefix_tokens_est is text chars / 2.86, not prompt_tokens and not cached_tokens',
    'arm | n | exact | type_coerced | prompt_tokens_median | cached_tokens_median | prefix_tokens_est | cached_prefix_floor',
  ];
  for (const arm of ARMS) {
    const bucket = summary.arms?.[arm];
    if (bucket == null) continue;
    const compared = bucket.cached_prefix?.compared_to_floor;
    const floor = bucket.prefix_below_4096 == null
      ? 'unmeasured'
      : `measured ${formatMeasurement(compared)} ${bucket.prefix_below_4096 ? 'below' : 'above'} ${PREFIX_TOKEN_FLOOR}`;
    lines.push([
      arm,
      bucket.n,
      `${bucket.exact_count}/${bucket.n}`,
      `${bucket.type_coerced_count}/${bucket.n}`,
      formatMeasurement(bucket.prompt_tokens?.median),
      formatMeasurement(bucket.cached_tokens_median),
      formatMeasurement(bucket.prefix_tokens_est?.median),
      floor,
    ].join(' | '));
  }
  const provenance = summary.retrieval_provenance;
  if (provenance != null) {
    lines.push(`retrieval_source ${provenance.source} reassembled=${provenance.reassembled} regraded_with_new_retrieval=${provenance.regraded_with_new_retrieval}`);
    lines.push(`conv_meadow_k03_shown_on_exact_rows ${provenance.conv_meadow_k03_shown_on_exact_rows}`);
    lines.push(provenance.caveat);
  }
  const prefix = summary.prefix_below_4096;
  if (prefix != null) {
    const warned = Array.isArray(prefix.arms) && prefix.arms.length > 0 ? prefix.arms.join(',') : 'none';
    const unmeasured = Array.isArray(prefix.unmeasured_arms) && prefix.unmeasured_arms.length > 0
      ? prefix.unmeasured_arms.join(',')
      : 'none';
    lines.push(`prefix_below_${PREFIX_TOKEN_FLOOR} warning=${prefix.warning} arms=${warned} unmeasured=${unmeasured}`);
    if (typeof prefix.basis === 'string') lines.push(prefix.basis);
  }
  return lines.join('\n');
}

/**
 * @returns {void}
 */
function printHelp() {
  console.log([
    'Usage: node w1-stack.mjs --dry-run|--live|--report',
    '--dry-run  Print stratum counts, 168 cells, estimated USD, retrieval misses, and prefix warnings. No API call and no journal write.',
    '--live     Run Hydrogen low flex serially. Schema arms send json_schema; noschema arms set ablation. Grading only.',
    '--report   Read raw-w1-5.jsonl and print per-arm exact, type_coerced count/rate, measured cached prefix, stored retrieval provenance, and GO/NO-GO/INCONCLUSIVE.',
  ].join('\n'));
}

/**
 * @returns {Promise<void>}
 */
async function main() {
  const mode = parseMode(process.argv.slice(2));
  if (mode === 'help') {
    printHelp();
    return;
  }
  if (mode === 'dry-run') {
    selfCheck();
    console.log(JSON.stringify(dryRunView(), null, 2));
    return;
  }
  if (mode === 'report') {
    const filePath = journalPath();
    const records = existsSync(filePath) ? createJournal(filePath).readAll() : [];
    const summary = summarizeRecords(records);
    console.log(formatReport(summary));
    console.log(JSON.stringify(summary, null, 2));
    return;
  }
  await runLive();
}

/**
 * True only when this file is the process entry point.
 * @returns {boolean}
 */
function isDirectCli() {
  const entry = process.argv[1];
  if (typeof entry !== 'string' || entry.length === 0) return false;
  const here = fileURLToPath(import.meta.url);
  const absolute = entry.startsWith('\\\\') || /^[a-zA-Z]:[\\/]/u.test(entry) ? entry : join(process.cwd(), entry);
  return here.replace(/\\/gu, '/').toLowerCase() === absolute.replace(/\\/gu, '/').toLowerCase();
}

if (isDirectCli()) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
