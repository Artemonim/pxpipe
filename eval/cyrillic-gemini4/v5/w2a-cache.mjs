/**
 * @fileoverview Direct implicit-cache plan for V5-W2.1.
 * Prefixes are long synthetic Russian text. A probe never reuses another group's prefix.
 * Partial probes change only the user turn after the model ACK.
 */

import { createHash } from 'node:crypto';
import {
  CACHE_SAME_POOL_DELTA_MAX,
  evaluateCacheSentinel,
} from './cache-sentinel-v5.mjs';

/** @type {'V5-W2.1'} */
export const WAVE = 'V5-W2.1';

/** @type {'V5-W2.1-direct'} */
export const PROTOCOL = 'V5-W2.1-direct';

/** @type {string} Byte-identical model turn on every cache call. */
export const ACK = 'Принято.';

/** @type {string} Shared system text. It stays outside the mutated tail. */
export const SYSTEM = 'Ты читаешь один синтетический архив. Верни только JSON с полем answer. Если ответа нет в этом архиве, оставь answer пустой строкой.';

/** @type {number} Planning chars per token. Measured usage replaces this. */
export const CHARS_PER_TOKEN = 2.86;

/**
 * Long Russian prefix. At four chars per token this still sits above a 16_384-token block.
 * @type {number}
 */
export const PREFIX_CHARS = 72_000;

/** @type {number} Russian short control. A few hundred tokens, not an ASCII seed. */
export const SHORT_CHARS = 1_200;

/** @type {number} Symmetric prompt-token sentinel. */
export const TOKEN_DELTA_MAX = CACHE_SAME_POOL_DELTA_MAX;

/** @type {number} Prompt tokens below this stay a floor sentinel until a measured hit says otherwise. */
export const PLANNING_FLOOR = 4_096;

/** @type {number} A probe later than delay plus this grace is uncomparable, not a TTL miss. */
export const GAP_GRACE_MS = 45_000;

/** @type {number} Pilot gap. It is a short positive gap, not a TTL point. */
export const PILOT_DELAY_MS = 20_000;

/** @type {number} Shortest recheck gap. It matches the 8s dispatch floor and is not a TTL point. */
export const PILOT_RECHECK_DELAY_MS = 8_000;

/** @type {number} Partial calls are ordered after the warm. This is not a TTL point. */
export const PARTIAL_DELAY_MS = 50_000;

/** @type {number} Identical head of the post-ACK document. It is not a W1 cut length. */
export const PARTIAL_RETAINED_CHARS = 4_000;

/** @type {number} Replaced tail of the post-ACK document. Warm and probe share this size. */
export const PARTIAL_SUFFIX_CHARS = 800;

/** @type {number} Short VP8L activation pair. It is not a TTL point. */
export const CARRIER_CONTROL_DELAY_MS = 40_000;

/** @type {'MEDIA_RESOLUTION_HIGH'} Historical Direct VP8L detail. Medium stays on the OCR arm. */
export const VP8L_CACHE_RESOLUTION = 'MEDIA_RESOLUTION_HIGH';

/** @type {number} */
export const PILOT_CAP_USD = 0.2;

/** @type {readonly number[]} */
export const TTL_DELAYS_MIN = Object.freeze([1, 3, 5, 10, 30]);

/** @type {readonly ('text'|'vp8l')[]} */
export const CARRIERS = Object.freeze(['text', 'vp8l']);

/** @type {number} Expected text call, used only to place non-overlapping probe slots. */
export const TEXT_SLOT_MS = 12_000;

/** @type {number} Expected VP8L call, used only to place non-overlapping probe slots. */
export const VP8L_SLOT_MS = 25_000;

/** @type {number} */
export const QUESTION_WIDTH = 96;

const OPENERS = Object.freeze(['Вахта', 'Запись', 'Журнал', 'Раздел', 'Книга', 'Тетрадь', 'Опись', 'Сводка']);
const ONES = Object.freeze(['ноль', 'один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять']);
const TEENS = Object.freeze(['десять', 'одиннадцать', 'двенадцать', 'тринадцать', 'четырнадцать', 'пятнадцать', 'шестнадцать', 'семнадцать', 'восемнадцать', 'девятнадцать']);
const TENS = Object.freeze(['', '', 'двадцать', 'тридцать', 'сорок', 'пятьдесят', 'шестьдесят', 'семьдесят', 'восемьдесят', 'девяносто']);
const HUNDREDS = Object.freeze(['', 'сто', 'двести', 'триста', 'четыреста', 'пятьсот', 'шестьсот', 'семьсот', 'восемьсот', 'девятьсот']);
const LEADS = Object.freeze(['Перед рассветом', 'После отлива', 'В середине вахты', 'Когда спала вода', 'После короткого дождя', 'Перед вечерним обходом']);
const ACTORS = Object.freeze(['береговой смотритель', 'лестничный обходчик', 'ночной сторож', 'дворовый писарь', 'старший плотник', 'помощник лодочника']);
const VERBS = Object.freeze(['сверил', 'положил', 'записал', 'передал', 'осмотрел', 'закрепил']);
const THINGS = Object.freeze(['маршрутный журнал', 'глиняный свисток', 'сухую верёвку', 'обходную вешку', 'медный жетон', 'складной щит']);
const PLACES = Object.freeze(['у западной галереи', 'возле малой пристани', 'под навесом двора', 'перед северной аркой', 'за обозным сараем', 'около каменной чаши']);

const WARM_STEM = 'Назови имя этого раздела. Поле answer.';
const PROBE_STEM = 'Как называется этот раздел? Поле answer.';

/**
 * @param {string} text
 * @returns {string}
 */
export function sha256Text(text) {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * @param {number} n
 * @returns {string}
 */
export function spellRu(n) {
  if (!Number.isInteger(n) || n < 0 || n > 9999) throw new Error('spellRu expects an integer from 0 to 9999');
  if (n >= 1000) {
    const thousands = Math.floor(n / 1000);
    const rest = n % 1000;
    const head = thousands === 1 ? 'тысяча' : `${spellRu(thousands)} тысяч`;
    return rest === 0 ? head : `${head} ${spellRu(rest)}`;
  }
  if (n >= 100) {
    const rest = n % 100;
    const head = HUNDREDS[Math.floor(n / 100)];
    return rest === 0 ? head : `${head} ${spellRu(rest)}`;
  }
  if (n >= 20) {
    const rest = n % 10;
    const head = TENS[Math.floor(n / 10)];
    return rest === 0 ? head : `${head} ${ONES[rest]}`;
  }
  if (n >= 10) return TEENS[n - 10];
  return ONES[n];
}

/**
 * @param {number} seed
 * @returns {string}
 */
export function expectedLabel(seed) {
  return `${OPENERS[seed % OPENERS.length]} ${spellRu(seed)}`;
}

/**
 * @param {number} n
 * @returns {string}
 */
function sentence(n) {
  const lead = LEADS[n % LEADS.length];
  const actor = ACTORS[Math.floor(n / 6) % ACTORS.length];
  const verb = VERBS[Math.floor(n / 36) % VERBS.length];
  const thing = THINGS[Math.floor(n / 216) % THINGS.length];
  const place = PLACES[Math.floor(n / 1296) % PLACES.length];
  return `${lead} ${actor} ${verb} ${thing} ${place}.`;
}

/**
 * Builds one Russian prefix. The first words differ across seeds.
 * @param {number} seed
 * @param {number} chars
 * @returns {string}
 */
export function archiveText(seed, chars) {
  if (!Number.isInteger(seed) || seed < 0) throw new Error('archive seed must be a non-negative integer');
  if (!Number.isInteger(chars) || chars < 400) throw new Error('archive length must be at least 400 characters');
  const label = expectedLabel(seed);
  let text = `${label} хранит отдельный синтетический архив и не повторяет соседний текст.`;
  let cursor = seed * 17 + 3;
  while (text.length < chars) {
    text += ` ${sentence(cursor)}`;
    cursor += 1;
    if (cursor > seed * 17 + chars) throw new Error('archive filler stalled');
  }
  return text.slice(0, chars);
}

/**
 * @param {string} stem
 * @param {number} width
 * @returns {string}
 */
export function fitQuestion(stem, width = QUESTION_WIDTH) {
  if (stem.length > width) throw new Error('question stem is longer than the shared width');
  const pad = ' далее';
  let out = stem;
  while (out.length + pad.length <= width) out += pad;
  while (out.length < width) out += 'а';
  return out;
}

/**
 * @returns {{ warm: string, probe: string }}
 */
export function pairedQuestions() {
  const warm = fitQuestion(WARM_STEM);
  const probe = fitQuestion(PROBE_STEM);
  if (warm.length !== probe.length || warm === probe) throw new Error('cache questions must differ and share a length');
  return { warm, probe };
}

/**
 * @param {'text'|'vp8l'} carrier
 * @returns {number}
 */
export function slotMs(carrier) {
  return carrier === 'vp8l' ? VP8L_SLOT_MS : TEXT_SLOT_MS;
}

/**
 * Splits one post-ACK document into a shared head and two equal tails.
 * @param {number} seed
 * @returns {{ retained: string, original: string, replacement: string }}
 */
export function partialDocument(seed) {
  const full = archiveText(seed, PARTIAL_RETAINED_CHARS + PARTIAL_SUFFIX_CHARS);
  const retained = full.slice(0, PARTIAL_RETAINED_CHARS);
  const original = full.slice(PARTIAL_RETAINED_CHARS);
  let replacement = archiveText(seed + 900, PARTIAL_SUFFIX_CHARS);
  if (replacement === original) replacement = `${replacement.slice(0, -1)}я`;
  if (retained.length !== PARTIAL_RETAINED_CHARS || original.length !== PARTIAL_SUFFIX_CHARS
    || replacement.length !== original.length) {
    throw new Error('partial document boundaries drifted');
  }
  return { retained, original, replacement };
}

/**
 * @param {object} job
 * @returns {string}
 */
export function postAckUserText(job) {
  if (typeof job.post_ack_retained !== 'string') return job.question;
  return `${job.post_ack_retained}${job.post_ack_suffix}\n${job.question}`;
}

/**
 * Deterministic journal identity. It is metadata only and is never added to a prompt.
 * @param {string} groupId
 * @returns {{ group_nonce: string, group_salt: string }}
 */
export function cacheGroupIdentity(groupId) {
  const digest = sha256Text(`V5-W3-Tail/cache-group/v1\0${groupId}`);
  return { group_nonce: digest.slice(0, 32), group_salt: digest.slice(32) };
}

/**
 * @param {object} spec
 * @returns {object}
 */
function job(spec) {
  return Object.freeze({
    route: 'direct-google',
    model: 'google/gemini-4-hydrogen',
    thinking_level: 'LOW',
    max_output_tokens: 10_000,
    resolution: spec.carrier === 'vp8l' ? VP8L_CACHE_RESOLUTION : null,
    geometry: spec.carrier === 'vp8l' ? 'G3T_HOLLOW0' : null,
    mutation_locus: null,
    canonical: true,
    group_generation: 0,
    origin_group_id: spec.group_id,
    replacement_of: null,
    ...cacheGroupIdentity(spec.group_id),
    ...spec,
  });
}

/**
 * @param {number} reps
 * @returns {object[]}
 */
export function buildPilotJobs() {
  const questions = pairedQuestions();
  const warm = job({
    cell_id: 'w2a.pilot.warm',
    probe_cell_id: 'w2a.pilot.probe',
    warm_cell_id: null,
    phase: 'warm',
    series: 'pilot',
    arm: 'pilot',
    suite: 'pilot',
    cluster: 'text',
    carrier: 'text',
    group_id: 'w2a.pilot',
    delay_ms: PILOT_DELAY_MS,
    prefix_seed: 11,
    prefix_chars: PREFIX_CHARS,
    question: questions.warm,
    expected_answer: expectedLabel(11),
  });
  const probe = job({
    cell_id: 'w2a.pilot.probe',
    probe_cell_id: null,
    warm_cell_id: warm.cell_id,
    phase: 'probe',
    series: 'pilot',
    arm: 'pilot',
    suite: 'pilot',
    cluster: 'text',
    carrier: 'text',
    group_id: warm.group_id,
    delay_ms: PILOT_DELAY_MS,
    prefix_seed: 11,
    prefix_chars: PREFIX_CHARS,
    question: questions.probe,
    expected_answer: expectedLabel(11),
  });
  const cold = job({
    cell_id: 'w2a.pilot.cold',
    probe_cell_id: null,
    warm_cell_id: null,
    phase: 'control',
    series: 'cold_control',
    arm: 'cold_control',
    suite: 'pilot',
    cluster: 'text',
    carrier: 'text',
    group_id: 'w2a.pilot.cold',
    delay_ms: 0,
    prefix_seed: 12,
    prefix_chars: PREFIX_CHARS,
    question: questions.warm,
    expected_answer: expectedLabel(12),
  });
  const jobs = [warm, probe, cold];
  assertCacheJobs(jobs);
  return jobs;
}

/**
 * Three fresh calls. They do not reuse the canonical pilot seeds or journal.
 * @returns {object[]}
 */
export function buildPilotRecheckJobs() {
  const warmQuestion = 'Какое имя у нашего раздела?';
  const probeQuestion = 'Как называется этот раздел?';
  const warm = job({
    cell_id: 'w2a.pilot-recheck.warm',
    probe_cell_id: 'w2a.pilot-recheck.probe',
    warm_cell_id: null,
    phase: 'warm',
    series: 'pilot',
    arm: 'pilot',
    suite: 'pilot',
    cluster: 'text',
    carrier: 'text',
    group_id: 'w2a.pilot-recheck',
    delay_ms: PILOT_RECHECK_DELAY_MS,
    prefix_seed: 21,
    prefix_chars: PREFIX_CHARS,
    question: warmQuestion,
    question_sha256: sha256Text(warmQuestion),
    question_set: 'recheck',
    schedule_ms: 2_000,
    expected_answer: expectedLabel(21),
  });
  const probe = job({
    cell_id: 'w2a.pilot-recheck.probe',
    probe_cell_id: null,
    warm_cell_id: warm.cell_id,
    phase: 'probe',
    series: 'pilot',
    arm: 'pilot',
    suite: 'pilot',
    cluster: 'text',
    carrier: 'text',
    group_id: warm.group_id,
    delay_ms: PILOT_RECHECK_DELAY_MS,
    prefix_seed: 21,
    prefix_chars: PREFIX_CHARS,
    question: probeQuestion,
    question_sha256: sha256Text(probeQuestion),
    question_set: 'recheck',
    schedule_ms: 2_000,
    expected_answer: expectedLabel(21),
  });
  const cold = job({
    cell_id: 'w2a.pilot-recheck.cold',
    probe_cell_id: null,
    warm_cell_id: null,
    phase: 'control',
    series: 'cold_control',
    arm: 'cold_control',
    suite: 'pilot',
    cluster: 'text',
    carrier: 'text',
    group_id: 'w2a.pilot-recheck.cold',
    delay_ms: 0,
    prefix_seed: 22,
    prefix_chars: PREFIX_CHARS,
    question: warmQuestion,
    question_sha256: sha256Text(warmQuestion),
    question_set: 'recheck',
    schedule_ms: 2_000,
    defer_until_probes: true,
    expected_answer: expectedLabel(22),
  });
  const jobs = [warm, probe, cold];
  assertCacheJobs(jobs);
  return jobs;
}

/**
 * Fresh V5-W3-Tail admission pilot. Its seeds, cell ids and journal are disjoint
 * from both historical pilots; passing either historical journal never admits cache.
 * @returns {object[]}
 */
export function buildTailCachePilotJobs() {
  const questions = pairedQuestions();
  const groupId = 'w3-tail.cache-pilot';
  const warm = job({
    cell_id: `${groupId}.warm`,
    probe_cell_id: `${groupId}.probe`,
    warm_cell_id: null,
    phase: 'warm',
    series: 'pilot',
    arm: 'tail_cache_pilot',
    suite: 'pilot',
    cluster: 'text',
    carrier: 'text',
    group_id: groupId,
    delay_ms: PILOT_DELAY_MS,
    prefix_seed: 31,
    prefix_chars: PREFIX_CHARS,
    question: questions.warm,
    expected_answer: expectedLabel(31),
  });
  const probe = job({
    ...warm,
    cell_id: `${groupId}.probe`,
    probe_cell_id: null,
    warm_cell_id: warm.cell_id,
    phase: 'probe',
    question: questions.probe,
  });
  const coldGroup = 'w3-tail.cache-pilot.cold';
  const cold = job({
    ...warm,
    cell_id: `${coldGroup}.control`,
    probe_cell_id: null,
    phase: 'control',
    series: 'cold_control',
    arm: 'tail_cache_pilot_cold_control',
    group_id: coldGroup,
    ...cacheGroupIdentity(coldGroup),
    origin_group_id: coldGroup,
    delay_ms: 0,
    prefix_seed: 32,
    question: questions.warm,
    expected_answer: expectedLabel(32),
  });
  const jobs = [warm, probe, cold];
  assertCacheJobs(jobs);
  return jobs;
}

/**
 * Reads route-specific cache telemetry without rewriting the raw counter.
 * Omitted or null on a successful Direct row with prompt tokens means no reported hit.
 * @param {object|null|undefined} row
 * @returns {{ kind: 'unmetered'|'no_reported_hit'|'reported_zero'|'hit', cached: number|null }}
 */
export function directCacheReading(row) {
  const unmetered = { kind: 'unmetered', cached: null };
  if (!row || !['direct-google', 'openrouter'].includes(row.route) || row.ok !== true || row.transport_error === true
    || !Number.isInteger(row.http_status) || row.http_status < 200 || row.http_status >= 300) return unmetered;
  const prompt = row.usage?.prompt_tokens;
  const cached = row.usage?.cached_tokens;
  if (!Number.isSafeInteger(prompt) || prompt <= 0) return unmetered;
  if (cached == null) return row.route === 'direct-google' ? { kind: 'no_reported_hit', cached: null } : unmetered;
  if (!Number.isSafeInteger(cached) || cached < 0 || cached > prompt) return unmetered;
  return { kind: cached > 0 ? 'hit' : 'reported_zero', cached };
}

/**
 * @param {number} [reps]
 * @returns {object[]}
 */
export function buildCacheJobs(reps = 3) {
  if (reps !== 2 && reps !== 3) throw new Error('TTL reps must be 2 or 3');
  const questions = pairedQuestions();
  /** @type {object[]} */
  const jobs = [];
  TTL_DELAYS_MIN.forEach((minutes, delayIndex) => {
    for (let rep = 0; rep < reps; rep += 1) {
      CARRIERS.forEach((carrier, carrierIndex) => {
        const seed = 100 + delayIndex * 20 + rep * 2 + carrierIndex;
        const groupId = `w2a.ttl.${carrier}.d${String(minutes).padStart(2, '0')}.r${rep}`;
        const warmId = `${groupId}.warm`;
        const probeId = `${groupId}.probe`;
        const delayMs = minutes * 60_000;
        jobs.push(job({
          cell_id: warmId,
          probe_cell_id: probeId,
          warm_cell_id: null,
          phase: 'warm',
          series: 'ttl',
          arm: 'ttl',
          suite: 'ttl',
          cluster: carrier,
          carrier,
          group_id: groupId,
          delay_ms: delayMs,
          delay_min: minutes,
          rep,
          prefix_seed: seed,
          prefix_chars: PREFIX_CHARS,
          question: questions.warm,
          expected_answer: expectedLabel(seed),
        }));
        jobs.push(job({
          cell_id: probeId,
          probe_cell_id: null,
          warm_cell_id: warmId,
          phase: 'probe',
          series: 'ttl',
          arm: 'ttl',
          suite: 'ttl',
          cluster: carrier,
          carrier,
          group_id: groupId,
          delay_ms: delayMs,
          delay_min: minutes,
          rep,
          prefix_seed: seed,
          prefix_chars: PREFIX_CHARS,
          question: questions.probe,
          expected_answer: expectedLabel(seed),
        }));
      });
    }
  });
  CARRIERS.forEach((carrier, carrierIndex) => {
    const seed = 301 + carrierIndex;
    const groupId = `w2a.partial.${carrier}`;
    const parts = partialDocument(seed);
    const shared = {
      series: 'partial',
      arm: 'partial',
      suite: 'partial',
      cluster: carrier,
      carrier,
      group_id: groupId,
      delay_ms: PARTIAL_DELAY_MS,
      prefix_seed: seed,
      prefix_chars: PREFIX_CHARS,
      question: questions.warm,
      expected_answer: expectedLabel(seed),
      post_ack_retained: parts.retained,
      retained_chars: parts.retained.length,
      retained_sha256: sha256Text(parts.retained),
    };
    jobs.push(job({
      ...shared,
      cell_id: `${groupId}.warm`,
      probe_cell_id: `${groupId}.probe`,
      warm_cell_id: null,
      phase: 'warm',
      post_ack_suffix: parts.original,
      suffix_chars: parts.original.length,
      suffix_sha256: sha256Text(parts.original),
      suffix_role: 'original',
    }));
    jobs.push(job({
      ...shared,
      cell_id: `${groupId}.probe`,
      probe_cell_id: null,
      warm_cell_id: `${groupId}.warm`,
      phase: 'probe',
      post_ack_suffix: parts.replacement,
      suffix_chars: parts.replacement.length,
      suffix_sha256: sha256Text(parts.replacement),
      suffix_role: 'replacement',
      mutation_locus: 'post_ack',
    }));
    const controlSeed = 311 + carrierIndex;
    const controlParts = partialDocument(controlSeed);
    jobs.push(job({
      cell_id: `${groupId}.length-control`,
      probe_cell_id: null,
      warm_cell_id: null,
      phase: 'control',
      series: 'partial_control',
      arm: 'partial_length_control',
      suite: 'partial',
      cluster: carrier,
      carrier,
      group_id: `${groupId}.length-control`,
      delay_ms: 0,
      prefix_seed: controlSeed,
      prefix_chars: PREFIX_CHARS,
      question: questions.warm,
      expected_answer: expectedLabel(controlSeed),
      post_ack_retained: controlParts.retained,
      post_ack_suffix: controlParts.original,
      retained_chars: controlParts.retained.length,
      retained_sha256: sha256Text(controlParts.retained),
      suffix_chars: controlParts.original.length,
      suffix_sha256: sha256Text(controlParts.original),
      suffix_role: 'control',
    }));
    const coldSeed = 401 + carrierIndex;
    jobs.push(job({
      cell_id: `w2a.cold.${carrier}`,
      probe_cell_id: null,
      warm_cell_id: null,
      phase: 'control',
      series: 'cold_control',
      arm: 'cold_control',
      suite: 'cold_control',
      cluster: carrier,
      carrier,
      group_id: `w2a.cold.${carrier}`,
      delay_ms: 0,
      prefix_seed: coldSeed,
      prefix_chars: PREFIX_CHARS,
      question: questions.warm,
      expected_answer: expectedLabel(coldSeed),
    }));
    const shortSeed = 501 + carrierIndex;
    jobs.push(job({
      cell_id: `w2a.short.${carrier}`,
      probe_cell_id: null,
      warm_cell_id: null,
      phase: 'control',
      series: 'short_control',
      arm: 'short_control',
      suite: 'short_control',
      cluster: carrier,
      carrier,
      group_id: `w2a.short.${carrier}`,
      delay_ms: 0,
      prefix_seed: shortSeed,
      prefix_chars: SHORT_CHARS,
      question: questions.warm,
      expected_answer: expectedLabel(shortSeed),
    }));
  });
  const carrierSeed = 601;
  const carrierGroup = 'w2a.carrier.vp8l';
  jobs.push(job({
    cell_id: `${carrierGroup}.warm`,
    probe_cell_id: `${carrierGroup}.probe`,
    warm_cell_id: null,
    phase: 'warm',
    series: 'carrier_control',
    arm: 'carrier_control',
    suite: 'carrier_control',
    cluster: 'vp8l',
    carrier: 'vp8l',
    group_id: carrierGroup,
    delay_ms: CARRIER_CONTROL_DELAY_MS,
    prefix_seed: carrierSeed,
    prefix_chars: PREFIX_CHARS,
    question: questions.warm,
    expected_answer: expectedLabel(carrierSeed),
  }));
  jobs.push(job({
    cell_id: `${carrierGroup}.probe`,
    probe_cell_id: null,
    warm_cell_id: `${carrierGroup}.warm`,
    phase: 'probe',
    series: 'carrier_control',
    arm: 'carrier_control',
    suite: 'carrier_control',
    cluster: 'vp8l',
    carrier: 'vp8l',
    group_id: carrierGroup,
    delay_ms: CARRIER_CONTROL_DELAY_MS,
    prefix_seed: carrierSeed,
    prefix_chars: PREFIX_CHARS,
    question: questions.probe,
    expected_answer: expectedLabel(carrierSeed),
  }));
  assertCacheJobs(jobs);
  return jobs;
}

/**
 * @param {string} groupId
 * @returns {string}
 */
function originalGroupId(groupId) {
  return String(groupId ?? '').replace(/\.x\d+$/u, '');
}

/**
 * @param {object[]} baseJobs
 * @param {string} origin
 * @param {number} generation
 * @param {number} seed
 * @returns {object[]}
 */
function replacementPair(baseJobs, origin, generation, seed) {
  const groupId = `${origin}.x${generation}`;
  const previous = generation === 1 ? origin : `${origin}.x${generation - 1}`;
  const pair = baseJobs.filter((item) => item.group_id === origin && item.series === 'ttl');
  if (pair.length !== 2) throw new Error(`TTL replacement origin is not a pair: ${origin}`);
  const jobs = pair.map((item) => job({
    ...item,
    cell_id: item.cell_id.replace(`${origin}.`, `${groupId}.`),
    probe_cell_id: item.probe_cell_id?.replace(`${origin}.`, `${groupId}.`) ?? null,
    warm_cell_id: item.warm_cell_id?.replace(`${origin}.`, `${groupId}.`) ?? null,
    group_id: groupId,
    ...cacheGroupIdentity(groupId),
    origin_group_id: origin,
    replacement_of: previous,
    group_generation: generation,
    canonical: false,
    prefix_seed: seed,
    expected_answer: expectedLabel(seed),
  }));
  assertCacheJobs(jobs);
  return jobs;
}

/**
 * Restores replacement generations from journal metadata, never from wall-clock/RNG state.
 * An interrupted original stays excluded even when a valid replacement is resumed.
 * @param {object[]} baseJobs
 * @param {object[]} records
 * @param {{ replaceInterruptedGroups?: boolean }} [options]
 */
export function cacheJobsWithReplacements(baseJobs, records, options = {}) {
  const ttlOrigins = new Set(baseJobs.filter((item) => item.series === 'ttl').map((item) => item.group_id));
  const invalidEvents = records.filter((row) => ['interrupted', 'interrupted_group', 'interrupted_ttl_expired', 'window_missed']
    .includes(row.event) && typeof row.group_id === 'string');
  const invalidGroups = new Set(invalidEvents.map((row) => row.group_id));
  const invalidOrigins = new Set([...invalidGroups].map(originalGroupId)
    .filter((groupId) => baseJobs.some((item) => item.group_id === groupId)));
  const unreplaceable = [...invalidOrigins].filter((groupId) => !ttlOrigins.has(groupId)).sort();
  const usedSeeds = new Set(baseJobs.map((item) => item.prefix_seed));
  for (const row of records) if (Number.isInteger(row.prefix_seed)) usedSeeds.add(row.prefix_seed);
  const jobs = baseJobs.filter((item) => !invalidOrigins.has(item.group_id));
  const required = [];
  const replacements = [];

  for (const origin of [...invalidOrigins].sort()) {
    if (!ttlOrigins.has(origin)) continue;
    let latest = 0;
    for (const row of records) {
      if (originalGroupId(row.origin_group_id ?? row.group_id) !== origin) continue;
      const match = /\.x(\d+)$/u.exec(row.group_id ?? '');
      if (match) latest = Math.max(latest, Number(match[1]));
    }
    const latestId = `${origin}.x${latest}`;
    const canResumeLatest = latest > 0 && !invalidGroups.has(latestId)
      && records.some((row) => row.group_id === latestId && ['group_started', 'attempt_started', 'result'].includes(row.event));
    const create = !canResumeLatest;
    if (create && options.replaceInterruptedGroups !== true) {
      required.push(origin);
      continue;
    }
    const generation = canResumeLatest ? latest : latest + 1;
    const originSeed = baseJobs.find((item) => item.group_id === origin).prefix_seed;
    const recordedSeed = canResumeLatest ? records.find((row) => row.group_id === latestId && Number.isInteger(row.prefix_seed))?.prefix_seed : null;
    if (canResumeLatest && !Number.isInteger(recordedSeed)) throw new Error(`replacement prefix seed is missing from journal: ${latestId}`);
    let seed = recordedSeed ?? 6_000 + ((originSeed * 17 + generation * 101) % 3_000);
    if (!canResumeLatest) {
      for (let probe = 0; usedSeeds.has(seed) && probe < 3_000; probe += 1) {
        seed = 6_000 + ((seed - 5_999) % 3_000);
      }
      if (usedSeeds.has(seed)) throw new Error('no deterministic unused prefix seed remains for TTL replacement');
    }
    usedSeeds.add(seed);
    const pair = replacementPair(baseJobs, origin, generation, seed);
    jobs.push(...pair);
    replacements.push({ origin_group_id: origin, group_id: `${origin}.x${generation}`, prefix_seed: seed, resumed: !create });
  }
  assertCacheJobs(jobs);
  return { jobs, required_replacements: required, unreplaceable, replacements };
}

/**
 * Optional OpenRouter 2/3-minute text probe. It is not part of the Direct program.
 * Seeds stay disjoint from every Direct prefix.
 * @returns {object[]}
 */
export function buildOpenRouterJobs() {
  const questions = pairedQuestions();
  /** @type {object[]} */
  const jobs = [];
  [2, 3].forEach((minutes, index) => {
    const seed = 801 + index;
    const groupId = `w2a.or.d${String(minutes).padStart(2, '0')}`;
    const delayMs = minutes * 60_000;
    jobs.push(job({
      cell_id: `${groupId}.warm`,
      probe_cell_id: `${groupId}.probe`,
      warm_cell_id: null,
      phase: 'warm',
      series: 'or_ttl',
      arm: 'or_ttl',
      suite: 'or_probe',
      cluster: 'text',
      carrier: 'text',
      route: 'openrouter',
      group_id: groupId,
      delay_ms: delayMs,
      delay_min: minutes,
      prefix_seed: seed,
      prefix_chars: PREFIX_CHARS,
      question: questions.warm,
      expected_answer: expectedLabel(seed),
    }));
    jobs.push(job({
      cell_id: `${groupId}.probe`,
      probe_cell_id: null,
      warm_cell_id: `${groupId}.warm`,
      phase: 'probe',
      series: 'or_ttl',
      arm: 'or_ttl',
      suite: 'or_probe',
      cluster: 'text',
      carrier: 'text',
      route: 'openrouter',
      group_id: groupId,
      delay_ms: delayMs,
      delay_min: minutes,
      prefix_seed: seed,
      prefix_chars: PREFIX_CHARS,
      question: questions.probe,
      expected_answer: expectedLabel(seed),
    }));
  });
  jobs.push(job({
    cell_id: 'w2a.or.cold',
    probe_cell_id: null,
    warm_cell_id: null,
    phase: 'control',
    series: 'cold_control',
    arm: 'cold_control',
    suite: 'or_probe',
    cluster: 'text',
    carrier: 'text',
    route: 'openrouter',
    group_id: 'w2a.or.cold',
    delay_ms: 0,
    prefix_seed: 811,
    prefix_chars: PREFIX_CHARS,
    question: questions.warm,
    expected_answer: expectedLabel(811),
  }));
  jobs.push(job({
    cell_id: 'w2a.or.short',
    probe_cell_id: null,
    warm_cell_id: null,
    phase: 'control',
    series: 'short_control',
    arm: 'short_control',
    suite: 'or_probe',
    cluster: 'text',
    carrier: 'text',
    route: 'openrouter',
    group_id: 'w2a.or.short',
    delay_ms: 0,
    prefix_seed: 812,
    prefix_chars: SHORT_CHARS,
    question: questions.warm,
    expected_answer: expectedLabel(812),
  }));
  assertCacheJobs(jobs);
  return jobs;
}

/**
 * @param {object[]} jobs
 * @returns {void}
 */
export function assertCacheJobs(jobs) {
  const ids = new Set();
  const seeds = new Set();
  const heads = new Set();
  const groups = new Map();
  const questions = pairedQuestions();
  for (const item of jobs) {
    if (ids.has(item.cell_id)) throw new Error(`duplicate cache cell ${item.cell_id}`);
    ids.add(item.cell_id);
    if (seeds.has(item.prefix_seed) && item.phase === 'warm') {
      throw new Error(`warm prefixes share seed ${item.prefix_seed}`);
    }
    if (item.phase !== 'probe') seeds.add(item.prefix_seed);
    const text = archiveText(item.prefix_seed, item.prefix_chars);
    if (text.length !== item.prefix_chars) throw new Error(`prefix length drifted for ${item.cell_id}`);
    const head = text.slice(0, 80);
    if (item.phase !== 'probe') {
      if (heads.has(head)) throw new Error(`prefix heads collide at ${item.cell_id}`);
      heads.add(head);
    }
    const cyrillic = text.slice(0, 180).match(/\p{Script=Cyrillic}/gu)?.length ?? 0;
    if (cyrillic < 80) throw new Error(`prefix head is not Russian text at ${item.cell_id}`);
    if (!text.startsWith(expectedLabel(item.prefix_seed))) throw new Error(`prefix label drifted at ${item.cell_id}`);
    const haystack = `${item.question}`.toLowerCase().replaceAll('ё', 'е');
    const needle = expectedLabel(item.prefix_seed).toLowerCase().replaceAll('ё', 'е');
    if (haystack.includes(needle)) throw new Error(`gold leaked into the cache question at ${item.cell_id}`);
    if (item.question_set !== 'recheck' && ![questions.warm, questions.probe].includes(item.question)) {
      throw new Error(`unexpected question at ${item.cell_id}`);
    }
    const identity = cacheGroupIdentity(item.group_id);
    if (item.group_nonce !== identity.group_nonce || item.group_salt !== identity.group_salt) {
      throw new Error(`group identity drifted at ${item.cell_id}`);
    }
    const bucket = groups.get(item.group_id) ?? [];
    bucket.push(item);
    groups.set(item.group_id, bucket);
  }
  for (const [groupId, members] of groups) {
    const phases = members.map((item) => item.phase).sort();
    if (members.some((item) => item.series === 'ttl' || item.series === 'partial' || item.series === 'pilot'
      || item.series === 'or_ttl' || item.series === 'carrier_control')) {
      if (members.length !== 2 || phases.join(',') !== 'probe,warm') {
        throw new Error(`pair ${groupId} is not exactly one warm and one probe`);
      }
      const warm = members.find((item) => item.phase === 'warm');
      const probe = members.find((item) => item.phase === 'probe');
      if (warm.prefix_seed !== probe.prefix_seed || warm.prefix_chars !== probe.prefix_chars) {
        throw new Error(`pair ${groupId} does not share a prefix`);
      }
      if (probe.series === 'partial') {
        if (warm.question !== probe.question) throw new Error(`partial ${groupId} question is part of the diff`);
        if (warm.post_ack_retained !== probe.post_ack_retained || warm.retained_sha256 !== probe.retained_sha256) {
          throw new Error(`partial ${groupId} retained head is not identical`);
        }
        if (warm.post_ack_suffix === probe.post_ack_suffix || warm.suffix_chars !== probe.suffix_chars) {
          throw new Error(`partial ${groupId} suffix is not an equal-size replacement`);
        }
        if (warm.retained_chars < 1_000 || warm.suffix_chars < 100) throw new Error(`partial ${groupId} is not substantive`);
        if (probe.mutation_locus !== 'post_ack') throw new Error(`partial ${groupId} is not marked post-ACK`);
      } else if (warm.question === probe.question || warm.question.length !== probe.question.length) {
        throw new Error(`pair ${groupId} tail is not a same-length change`);
      }
    } else if (members.length !== 1 || members[0].phase !== 'control') {
      throw new Error(`control ${groupId} is not a single call`);
    }
  }
  const simulated = simulateSchedule(jobs, (item) => item.schedule_ms ?? slotMs(item.carrier));
  if (simulated.misses.length > 0) {
    throw new Error(`cache schedule misses ${simulated.misses.map((item) => item.cell_id).join(', ')}`);
  }
  for (const item of jobs) {
    if (item.phase !== 'probe') continue;
    const gap = simulated.starts.get(item.cell_id) - simulated.starts.get(item.warm_cell_id);
    if (gap !== item.delay_ms) throw new Error(`planned gap for ${item.cell_id} is ${gap}, not ${item.delay_ms}`);
  }
}

/**
 * @param {number} start
 * @param {number} end
 * @param {{ start: number, end: number }[]} intervals
 * @returns {boolean}
 */
function overlaps(start, end, intervals) {
  return intervals.some((interval) => start < interval.end && interval.start < end);
}

/**
 * Picks the next serialized cache call.
 * Probe slots are reserved when a warm is chosen so two probes never share a window.
 * A probe past its grace is never dispatched. Anchors and expiry are journal-derived;
 * an in-memory fresh-group marker cannot turn an expired window into valid evidence.
 * @param {{ pending: object[], anchors: Map<string, number>, now: number, lastStart: number, committed: { start: number, end: number }[], durationOf: (job: object) => number, graceMs?: number, paceMs?: number, byId: Map<string, object> }} state
 * @returns {{ type: 'dispatch', job: object, late?: boolean } | { type: 'wait', ms: number } | { type: 'miss', job: object, reason: string }}
 */
export function chooseNext(state) {
  const graceMs = state.graceMs ?? GAP_GRACE_MS;
  const paceMs = state.paceMs ?? 8_000;
  const start = Math.max(state.now, state.lastStart + paceMs);
  /** @type {{ job: object, due: number, late: boolean }[]} */
  const runnable = [];
  for (const item of state.pending) {
    if (item.phase !== 'probe') continue;
    const anchor = state.anchors.get(item.group_id);
    if (anchor == null) continue;
    const due = anchor + item.delay_ms;
    const late = state.now > due + graceMs;
    if (late) return { type: 'miss', job: item, reason: 'stale_resume' };
    if (due <= state.now || late) runnable.push({ job: item, due, late });
  }
  if (runnable.length > 0) {
    runnable.sort((left, right) => left.due - right.due || left.job.cell_id.localeCompare(right.job.cell_id));
    const chosen = runnable[0];
    if (!chosen.late && start > chosen.due + graceMs) {
      return { type: 'miss', job: chosen.job, reason: 'stale_resume' };
    }
    if (start > state.now) return { type: 'wait', ms: start - state.now };
    return { type: 'dispatch', job: chosen.job, late: chosen.late };
  }
  let nextDue = Infinity;
  for (const item of state.pending) {
    if (item.phase !== 'probe') continue;
    const anchor = state.anchors.get(item.group_id);
    if (anchor == null) continue;
    nextDue = Math.min(nextDue, anchor + item.delay_ms);
  }
  /** @type {object[]} */
  const ready = [];
  for (const item of state.pending) {
    if (item.phase === 'probe') continue;
    const end = start + state.durationOf(item);
    if (item.phase === 'warm') {
      const due = start + item.delay_ms;
      const probe = state.byId.get(item.probe_cell_id);
      if (!probe || end > due) continue;
      const probeEnd = due + state.durationOf(probe);
      if (overlaps(start, end, state.committed) || overlaps(due, probeEnd, state.committed)) continue;
    } else if (item.defer_until_probes === true && state.pending.some((pending) => pending.phase === 'probe')) {
      continue;
    } else if (overlaps(start, end, state.committed)) {
      continue;
    }
    ready.push(item);
  }
  const warms = ready.filter((item) => item.phase === 'warm');
  const pool = warms.length > 0 ? warms : ready;
  if (pool.length === 0) {
    if (nextDue !== Infinity && nextDue > state.now) return { type: 'wait', ms: nextDue - state.now };
    return { type: 'wait', ms: 1_000 };
  }
  pool.sort((left, right) => (right.delay_ms - left.delay_ms) || left.cell_id.localeCompare(right.cell_id));
  if (start > state.now) return { type: 'wait', ms: start - state.now };
  return { type: 'dispatch', job: pool[0] };
}

/**
 * @param {object[]} jobs
 * @param {(job: object) => number} [durationOf]
 * @returns {{ starts: Map<string, number>, misses: object[], wall_ms: number, order: string[] }}
 */
export function simulateSchedule(jobs, durationOf = (item) => slotMs(item.carrier)) {
  const pending = [...jobs];
  const byId = new Map(jobs.map((item) => [item.cell_id, item]));
  /** @type {Map<string, number>} */
  const anchors = new Map();
  /** @type {Map<string, number>} */
  const starts = new Map();
  /** @type {{ start: number, end: number }[]} */
  const committed = [];
  /** @type {object[]} */
  const misses = [];
  /** @type {string[]} */
  const order = [];
  let now = 0;
  let lastStart = -8_000;
  for (let step = 0; step < 200_000 && pending.length > 0; step += 1) {
    const decision = chooseNext({
      pending, anchors, now, lastStart, committed, durationOf, byId,
    });
    if (decision.type === 'wait') {
      now += Math.max(1, decision.ms);
      continue;
    }
    if (decision.type === 'miss') {
      misses.push(decision.job);
      const index = pending.findIndex((item) => item.cell_id === decision.job.cell_id);
      pending.splice(index, 1);
      continue;
    }
    const item = decision.job;
    const duration = durationOf(item);
    starts.set(item.cell_id, now);
    order.push(item.cell_id);
    if (item.phase === 'warm') {
      anchors.set(item.group_id, now);
      const probe = byId.get(item.probe_cell_id);
      committed.push({ start: now + item.delay_ms, end: now + item.delay_ms + durationOf(probe) });
    }
    lastStart = now;
    now += duration;
    pending.splice(pending.findIndex((entry) => entry.cell_id === item.cell_id), 1);
  }
  if (pending.length > 0) throw new Error(`cache schedule stalled with ${pending.length} calls left`);
  return { starts, misses, wall_ms: now, order };
}

/**
 * @param {object} probe
 * @param {object|null|undefined} warm
 * @param {object|null|undefined} row
 * @param {{ routeCanCache?: boolean, floor?: number }} [context]
 * @returns {{ comparable: boolean, reasons: string[], cache_outcome: string, planned_gap_ms: number, actual_gap_ms: number|null, delta_prompt_tokens: number|null }}
 */
export function classifyPair(probe, warm, row, context = {}) {
  const reasons = [];
  if (!warm) reasons.push('missing_warm');
  if (!row) reasons.push('missing_probe');
  if (warm?.transport_error === true || row?.transport_error === true) reasons.push('transport');
  if (warm?.invalid_format === true || row?.invalid_format === true) reasons.push('invalid');
  if ((warm && warm.ok !== true) || (row && row.ok !== true)) reasons.push('incomplete');
  const warmPrompt = warm?.usage?.prompt_tokens;
  const probePrompt = row?.usage?.prompt_tokens;
  const warmCache = directCacheReading(warm);
  const probeCache = directCacheReading(row);
  const cached = probeCache.kind === 'hit' || probeCache.kind === 'reported_zero' ? probeCache.cached : null;
  if (row && warm && (warmCache.kind === 'unmetered' || probeCache.kind === 'unmetered')) reasons.push('unmetered');
  const sentinel = evaluateCacheSentinel(warm, row);
  const delta = sentinel.delta_pt;
  if (delta != null && !sentinel.delta_pt_valid) reasons.push('token_drift');
  const warmStamp = warm?.successful_request_started_at;
  const probeStamp = row?.successful_request_started_at;
  const actual = Number.isFinite(warmStamp) && Number.isFinite(probeStamp) ? probeStamp - warmStamp : null;
  const timed = probe.series === 'ttl' || probe.series === 'pilot' || probe.series === 'carrier_control' || probe.series === 'or_ttl';
  if (timed && actual == null) reasons.push('missing_gap');
  else if (timed && actual < probe.delay_ms) reasons.push('early_probe');
  else if (timed && actual > probe.delay_ms + GAP_GRACE_MS) reasons.push('late_attempt');
  if (warm && row && (warm.logical_prefix_sha256 == null || warm.logical_prefix_sha256 !== row.logical_prefix_sha256)) {
    reasons.push('prefix_mismatch');
  }
  if (probe.series === 'partial') {
    if (row && row.equal_prefix !== true) reasons.push('prefix_mismatch');
    if (row?.mutation_locus !== 'post_ack') reasons.push('pre_ack_mutation');
    if (warm && row && row.question_sha256 !== warm.question_sha256) reasons.push('question_diff');
    if (warm && row && (row.suffix_sha256 == null || row.suffix_sha256 === warm.suffix_sha256)) reasons.push('suffix_not_replaced');
    if (warm && row && row.retained_sha256 !== warm.retained_sha256) reasons.push('retained_mismatch');
    if (warm && row && row.suffix_chars !== warm.suffix_chars) reasons.push('suffix_size_mismatch');
  }
  const comparable = reasons.length === 0;
  const floor = context.floor ?? PLANNING_FLOOR;
  let cacheOutcome = 'uncomparable';
  if (reasons.includes('late_attempt')) cacheOutcome = 'late_attempt';
  else if (comparable) {
    if (probeCache.kind === 'hit') cacheOutcome = 'hit';
    else if (probePrompt < floor) cacheOutcome = 'below_floor_sentinel';
    else if (probe.series === 'or_ttl' && probeCache.kind === 'reported_zero') cacheOutcome = 'ttl_miss';
    else if (probe.series === 'ttl') cacheOutcome = context.routeCanCache === true ? 'ttl_miss' : 'INCONCLUSIVE';
    else if (probe.series === 'carrier_control') cacheOutcome = 'carrier_no_hit';
    else cacheOutcome = probeCache.kind === 'no_reported_hit' ? 'no_reported_hit' : 'no_hit';
  }
  return {
    comparable,
    reasons,
    cache_outcome: cacheOutcome,
    planned_gap_ms: probe.delay_ms,
    actual_gap_ms: actual,
    delta_prompt_tokens: delta,
    pool_shift: sentinel.pool_shift,
    health_cached_tokens: reasons.includes('late_attempt') ? cached ?? null : null,
  };
}

/**
 * @param {object} jobSpec
 * @param {object|null|undefined} row
 * @param {number} [floor]
 * @returns {string}
 */
export function classifyControl(jobSpec, row, floor = PLANNING_FLOOR) {
  if (!row) return 'missing';
  if (row.transport_error === true) return 'transport';
  if (row.invalid_format === true) return 'invalid';
  const prompt = row.usage?.prompt_tokens;
  const reading = directCacheReading(row);
  if (reading.kind === 'unmetered' || prompt == null) return 'unmetered';
  if (reading.kind === 'hit') return 'unexpected_hit';
  if (jobSpec.series === 'short_control') return prompt < floor ? 'below_floor_sentinel' : 'short_above_floor';
  if (prompt < floor) return 'below_floor_sentinel';
  return 'cold_no_hit';
}

/**
 * @param {object[]} records
 * @returns {{ pass: boolean, reasons: string[] }}
 */
export function pilotGate(records, jobs = buildPilotJobs()) {
  const reasons = [];
  const warmJob = jobs.find((item) => item.phase === 'warm');
  const probeJob = jobs.find((item) => item.phase === 'probe');
  const coldJob = jobs.find((item) => item.phase === 'control');
  const rows = records.filter((row) => row?.event === 'result');
  const warm = rows.find((row) => row.cell_id === warmJob.cell_id);
  const probe = rows.find((row) => row.cell_id === probeJob.cell_id);
  const cold = rows.find((row) => row.cell_id === coldJob.cell_id);
  if (!warm) reasons.push('missing_warm');
  if (!cold) reasons.push('missing_cold');
  if (!probe) reasons.push('probe_unattempted');
  const pair = classifyPair(probeJob, warm, probe, { routeCanCache: true, floor: PLANNING_FLOOR });
  // * An exact answer does not waive token drift, timing, or a missing positive cache counter.
  if (probe && pair.reasons.includes('late_attempt')) reasons.push('pilot_uncomparable_late');
  else if (probe && pair.reasons.includes('incomplete')) reasons.push('pilot_incomplete');
  else if (probe && !pair.comparable) reasons.push(`pilot_uncomparable:${pair.reasons.join('+')}`);
  else if (probe && pair.cache_outcome !== 'hit') reasons.push(`pilot_not_hit:${pair.cache_outcome}`);
  if (pair.actual_gap_ms != null && pair.actual_gap_ms > 120_000) reasons.push('pilot_gap_not_short');
  const coldClass = classifyControl(coldJob, cold);
  if (coldClass !== 'cold_no_hit') reasons.push(`pilot_cold_${coldClass}`);
  if (warm && cold && warm.logical_prefix_sha256 === cold.logical_prefix_sha256) reasons.push('pilot_cold_reused_prefix');
  const warmPrompt = warm?.usage?.prompt_tokens;
  const probePrompt = probe?.usage?.prompt_tokens;
  const coldPrompt = cold?.usage?.prompt_tokens;
  const coldScaleDelta = Number.isFinite(warmPrompt) && Number.isFinite(coldPrompt)
    ? Math.abs(warmPrompt - coldPrompt) : null;
  const coldScaleValid = coldScaleDelta != null
    && (coldScaleDelta <= TOKEN_DELTA_MAX || (coldScaleDelta >= 630 && coldScaleDelta <= 770));
  if (warmPrompt == null || warmPrompt < PLANNING_FLOOR || probePrompt == null || probePrompt < PLANNING_FLOOR
    || coldPrompt == null || coldPrompt < PLANNING_FLOOR || !coldScaleValid) {
    reasons.push('control_prefix_not_above_floor');
  }
  if (rows.some((row) => row.billing_unknown || !Number.isFinite(row.observed_usd ?? row.estimated_usd))) {
    reasons.push('pilot_billing_unknown');
  }
  const spent = rows.reduce((sum, row) => {
    const amount = row.observed_usd ?? row.estimated_usd ?? row.held_usd ?? 0;
    return sum + (typeof amount === 'number' ? amount : 0);
  }, 0);
  if (spent > PILOT_CAP_USD + 1e-9) reasons.push('pilot_cap_exceeded');
  return { pass: reasons.length === 0, reasons, spent_usd: Math.round(spent * 1e9) / 1e9, pair, cold: coldClass };
}

/**
 * Latest passing pilot. A failed or unread journal is never selected.
 * @param {{ stage: string, at: number, gate: { pass: boolean } }[]} candidates
 * @returns {{ stage: string, at: number, gate: { pass: boolean } }|null}
 */
export function choosePilotGate(candidates) {
  return candidates
    .filter((item) => item?.gate?.pass === true && Number.isFinite(item.at))
    .sort((left, right) => right.at - left.at)[0] ?? null;
}
