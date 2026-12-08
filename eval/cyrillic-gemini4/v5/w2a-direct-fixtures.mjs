/**
 * @fileoverview Synthetic cases for the Direct medium, ultra-high, and no-context arms.
 * Answers stay on the case that owns them. BM25 does not pad with zero scores.
 */

import { createHash } from 'node:crypto';
import { memoryFixtures } from '../v4/w1-memory-fixtures.mjs';
import { encodePagesParallel, layoutDenseText, loadDenseGeometry, rasterizeDenseText } from '../v2/dense-renderer.mjs';
import { buildHollowZeroGeometry } from '../v3/optics-renderer.mjs';

/** @type {readonly string[]} */
export const MEDIUM_ARMS = Object.freeze([
  'direct_medium_pure',
  'direct_medium_fs',
  'direct_low_fs',
  'direct_high_fs',
  'text_cold',
  'text_bm25_top3',
]);

/** @type {readonly string[]} */
export const GEOMETRIES = Object.freeze(['G3T_HOLLOW0', 'G3R']);

const RESOLUTION = Object.freeze({
  direct_medium_pure: 'MEDIA_RESOLUTION_MEDIUM',
  direct_medium_fs: 'MEDIA_RESOLUTION_MEDIUM',
  direct_low_fs: 'MEDIA_RESOLUTION_LOW',
  direct_high_fs: 'MEDIA_RESOLUTION_HIGH',
});

const STATIONS = ['на речном складе', 'у малой пристани', 'на лесном складе', 'в крытом доке'];
const LOADS = ['льняные канаты', 'стальные скобы', 'сосновые рейки', 'медные втулки', 'дубовые планки'];

// * Independent permutations preserve one-digit neighbours in both columns without encoding mass in a waybill number.
function permutedColumn(size, seed) {
  return Array.from({ length: size }, (_, index) => ({
    index, order: createHash('sha256').update(`${seed}/${index}`).digest().readUInt32BE(0),
  })).sort((a, b) => a.order - b.order).map((entry) => entry.index);
}

/** Builds a synthetic goods register and a lookup question for one of its ordinary entries. */
export function freightRegister(seed, pageCount, rowsPerPage, factPage) {
  const count = pageCount * rowsPerPage;
  const references = permutedColumn(count, `накладная/${seed}`);
  const weights = permutedColumn(count, `вес/${seed}`);
  const target = factPage * rowsPerPage + (17 + 31 * seed) % rowsPerPage;
  const reference = (i) => `РК-${31000 + seed * 400 + references[i]}`;
  const weight = (i) => {
    const hundredths = 17400 + 127 * seed + weights[i];
    return `${Math.floor(hundredths / 100)},${String(hundredths % 100).padStart(2, '0')}`;
  };
  const pages = Array.from({ length: pageCount }, (_, page) =>
    Array.from({ length: rowsPerPage }, (_, row) => {
      const i = page * rowsPerPage + row;
      const station = STATIONS[references[i] % STATIONS.length];
      const load = LOADS[(seed + i) % LOADS.length];
      const ref = reference(i), mass = weight(i);
      switch ((i + seed) % 3) {
        case 0: return `По накладной ${ref} ${station} приняли ${load}. При взвешивании масса груза составила ${mass} кг.`;
        case 1: return `В накладную ${ref} внесли ${load}. После разгрузки ${station} приёмщик записал массу груза ${mass} кг.`;
        default: return `Кладовщик проверил ${load} ${station}. В графе массы груза по накладной ${ref} указано ${mass} кг.`;
      }
    }));
  return {
    pages, answer: weight(target),
    question: `Какую массу груза записали по накладной ${reference(target)}? Укажи только число в килограммах с сотыми через запятую.`,
  };
}

/** @type {Map<string, object>} */
const geometryCache = new Map();

/** @type {object[]|null} */
let memoryCache = null;

/**
 * @param {string} value
 * @returns {string}
 */
function norm(value) {
  return value.toLowerCase().replaceAll('ё', 'е').replace(/\s+/gu, ' ').trim();
}

/**
 * @param {string} text
 * @returns {string[]}
 */
function tokenize(text) {
  return norm(text).match(/[\p{L}\p{N}-]+/gu) ?? [];
}

/**
 * Positive-score BM25. Zero-score chunks are not appended.
 * @param {string[]} chunks
 * @param {string} query
 * @param {number} [k]
 * @returns {{ index: number, score: number }[]}
 */
export function positiveBm25(chunks, query, k = 3) {
  if (!Array.isArray(chunks) || chunks.length === 0) return [];
  /** @type {Map<string, [number, number][]>} */
  const postings = new Map();
  const lengths = chunks.map((source, index) => {
    const words = tokenize(source);
    /** @type {Map<string, number>} */
    const counts = new Map();
    for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1);
    for (const [word, tf] of counts) {
      if (!postings.has(word)) postings.set(word, []);
      postings.get(word).push([index, tf]);
    }
    return words.length;
  });
  const documents = chunks.length;
  const average = lengths.reduce((sum, value) => sum + value, 0) / documents || 1;
  const idf = (df) => Math.log1p((documents - df + 0.5) / (df + 0.5));
  const scores = new Float64Array(documents);
  for (const term of new Set(tokenize(query))) {
    const matches = postings.get(term) ?? [];
    for (const [index, tf] of matches) {
      scores[index] += idf(matches.length) * ((tf * 2.5) / (tf + 1.5 * (0.25 + 0.75 * lengths[index] / average)));
    }
  }
  return [...scores.keys()]
    .map((index) => ({ index, score: scores[index] }))
    .filter((row) => row.score > 0)
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .slice(0, k);
}

/**
 * @param {object} parsed
 * @param {string|null} expected
 * @returns {{ scored: boolean, exact: boolean|null, reason: string }}
 */
export function gradeAnswer(parsed, expected) {
  const value = parsed?.ok === true ? parsed.value : null;
  const shaped = value != null && typeof value === 'object' && !Array.isArray(value) && typeof value.answer === 'string';
  if (parsed?.ok === true && !shaped) {
    return { scored: false, exact: null, reason: 'schema', schema_invalid: true };
  }
  if (!shaped) return { scored: false, exact: null, reason: 'schema', schema_invalid: false };
  const answer = value.answer.trim();
  if (expected == null) {
    const exact = answer.length === 0;
    return { scored: true, exact, reason: exact ? 'abstain' : 'not_abstain', schema_invalid: false };
  }
  // * Normalized exact form. A containing substring is not a match.
  const exact = norm(answer) === norm(String(expected));
  return { scored: true, exact, reason: exact ? 'match' : 'miss', schema_invalid: false };
}

/**
 * @returns {object[]}
 */
function sourceFixtures() {
  if (!memoryCache) memoryCache = memoryFixtures();
  return memoryCache;
}

/**
 * @param {string} name
 * @returns {Promise<object>}
 */
export async function geometryFor(name) {
  const cached = geometryCache.get(name);
  if (cached) return cached;
  let geometry;
  if (name === 'G3T_HOLLOW0') geometry = buildHollowZeroGeometry(await loadDenseGeometry('G3T'));
  else if (name === 'G3R') geometry = await loadDenseGeometry('G3R');
  else throw new Error(`unknown geometry ${name}`);
  if (geometry.id !== name && name === 'G3T_HOLLOW0') {
    // * buildHollowZeroGeometry renames the id. The requested label stays the case geometry.
  }
  geometryCache.set(name, geometry);
  return geometry;
}

/**
 * @param {string} text
 * @param {string} geometryName
 * @returns {Promise<number>}
 */
export async function pageCount(text, geometryName) {
  const geometry = await geometryFor(geometryName);
  return layoutDenseText(text, geometry).pagesCount;
}

/**
 * @param {string} text
 * @param {string} geometryName
 * @returns {Promise<{ bytes: Buffer, mime: string, width: number, height: number, pixels: Uint8Array }[]>}
 */
export async function renderVp8lPages(text, geometryName) {
  const geometry = await geometryFor(geometryName);
  const rasters = rasterizeDenseText(text, geometry);
  const encoded = await encodePagesParallel('webplossless', rasters);
  return encoded.map((page, index) => {
    const bytes = Buffer.from(page.bytes);
    if (page.mime !== 'image/webp' || bytes.toString('ascii', 12, 16) !== 'VP8L') {
      throw new Error('raster request is not VP8L');
    }
    return {
      bytes,
      mime: 'image/webp',
      width: rasters[index].width,
      height: rasters[index].height,
      pixels: rasters[index].pixels,
    };
  });
}

/**
 * Stacks real page rasters in one column without scaling or cropping.
 * @param {{ pixels: Uint8Array, width: number, height: number }[]} pages
 * @param {number} [gap]
 * @returns {{ pixels: Uint8Array, width: number, height: number, scale: 1, crop: false, gap_px: number }}
 */
export function stackPages(pages, gap = 8) {
  if (pages.length < 2) throw new Error('a sheet needs at least two pages');
  const width = Math.max(...pages.map((page) => page.width));
  const height = pages.reduce((sum, page) => sum + page.height, 0) + gap * (pages.length - 1);
  const pixels = new Uint8Array(width * height);
  pixels.fill(255);
  let y = 0;
  for (const page of pages) {
    if (page.pixels.length !== page.width * page.height) throw new Error('page raster size drifted');
    for (let row = 0; row < page.height; row += 1) {
      const source = row * page.width;
      pixels.set(page.pixels.subarray(source, source + page.width), (y + row) * width);
    }
    y += page.height + gap;
  }
  return { pixels, width, height, scale: 1, crop: false, gap_px: gap };
}

/**
 * @returns {object[]}
 */
export function mediumCases() {
  const fixtures = sourceFixtures();
  if (fixtures.length !== 24) throw new Error(`memory fixtures returned ${fixtures.length}, not 24`);
  const cases = fixtures.map((fixture, index) => {
    const geometry = index % 2 === 0 ? 'G3T_HOLLOW0' : 'G3R';
    const hits = positiveBm25(fixture.chunks, fixture.question, 3);
    if (hits.some((hit) => !(hit.score > 0) || !fixture.chunks[hit.index])) {
      throw new Error(`BM25 leakage at ${fixture.id}`);
    }
    const expected = fixture.expected == null ? null : String(fixture.expected);
    if (expected && norm(fixture.question).includes(norm(expected))) {
      throw new Error(`gold leaked into the question at ${fixture.id}`);
    }
    return {
      fixture_id: fixture.id,
      cluster: fixture.cluster,
      family: fixture.family,
      geometry,
      question: fixture.question,
      expected_answer: expected,
      present: expected != null,
      source: fixture.source,
      factsheet: fixture.fs,
      chunks: fixture.chunks,
      bm25: hits,
      support: hits.length > 0 ? 'supported' : 'unsupported',
    };
  });
  const prose = cases.filter((item) => item.family === 'prose');
  const relation = cases.filter((item) => item.family === 'relation');
  if (prose.length !== 12 || relation.length !== 12) throw new Error('medium families are not 12 and 12');
  for (const group of [cases, prose, relation]) {
    const hollow = group.filter((item) => item.geometry === 'G3T_HOLLOW0').length;
    const g3r = group.filter((item) => item.geometry === 'G3R').length;
    if (hollow !== g3r) throw new Error('G3T_HOLLOW0 and G3R are not balanced');
  }
  return cases;
}

/**
 * @param {object[]} cases
 * @returns {object[]}
 */
export function mediumCells(cases = mediumCases()) {
  /** @type {object[]} */
  const cells = [];
  for (const item of cases) {
    for (const arm of MEDIUM_ARMS) {
      const bm25Arm = arm === 'text_bm25_top3';
      cells.push({
        cell_id: `w2a.medium.${arm}.${item.fixture_id}`,
        arm,
        suite: 'medium',
        cluster: item.cluster,
        group_id: item.fixture_id,
        family: item.family,
        geometry: arm.startsWith('direct_') ? item.geometry : null,
        resolution: RESOLUTION[arm] ?? null,
        question: item.question,
        expected_answer: item.expected_answer,
        present: item.present,
        support: bm25Arm ? item.support : 'supported',
        dispatch: bm25Arm ? item.support === 'supported' : true,
        bm25: bm25Arm ? item.bm25 : null,
        phase: 'single',
        carrier: arm.startsWith('direct_') ? 'vp8l' : 'text',
      });
    }
  }
  return cells;
}

/**
 * Four held-out questions with no document. Their fixture answers are not copied onto the cell.
 * @param {object[]} [cases]
 * @returns {object[]}
 */
export function noContextCells(cases = mediumCases()) {
  const wanted = [
    ['prose', true],
    ['prose', false],
    ['relation', true],
    ['relation', false],
  ];
  return wanted.map(([family, present]) => {
    const item = cases.find((candidate) => candidate.family === family && candidate.present === present);
    if (!item) throw new Error(`missing no-context stratum ${family} present=${present}`);
    return {
      cell_id: `w2a.medium.no_context.${item.fixture_id}`,
      arm: 'no_context',
      suite: 'medium',
      cluster: item.cluster,
      group_id: item.fixture_id,
      family,
      geometry: null,
      resolution: null,
      question: item.question,
      expected_answer: null,
      present: false,
      abstain: true,
      support: 'supported',
      dispatch: true,
      bm25: null,
      phase: 'single',
      carrier: 'text',
    };
  });
}

/**
 * Twelve matched packs: four 2-page cases and eight 4-page cases.
 * @returns {object[]}
 */
export function ultraCases() {
  const twoPage = [0, 1, 1, 0];
  const fourPage = [2, 0, 3, 1, 0, 2, 1, 3];
  /** @type {object[]} */
  const cases = [];
  twoPage.forEach((factPage, index) => {
    cases.push(ultraCase(index, 2, factPage));
  });
  fourPage.forEach((factPage, index) => {
    cases.push(ultraCase(4 + index, 4, factPage));
  });
  if (cases.length !== 12) throw new Error('ultra pack is not 12 cases');
  const pages = new Map();
  for (const item of cases) {
    const key = `${item.page_count}:${item.fact_page}`;
    pages.set(key, (pages.get(key) ?? 0) + 1);
    if (norm(item.question).includes(norm(item.expected_answer))) throw new Error(`gold leaked into ${item.id}`);
    item.page_texts.forEach((text, page) => {
      if (page !== item.fact_page && norm(text).includes(norm(item.expected_answer))) {
        throw new Error(`answer leaked onto the wrong ultra page ${item.id}`);
      }
    });
  }
  if ((pages.get('2:0') ?? 0) !== 2 || (pages.get('2:1') ?? 0) !== 2) throw new Error('2-page facts are unbalanced');
  for (let page = 0; page < 4; page += 1) {
    if ((pages.get(`4:${page}`) ?? 0) !== 2) throw new Error('4-page facts are unbalanced');
  }
  return cases;
}

/**
 * @param {number} index
 * @param {number} pageCount
 * @param {number} factPage
 * @returns {object}
 */
function ultraCase(index, pageCount, factPage) {
  const geometry = index % 2 === 0 ? 'G3T_HOLLOW0' : 'G3R';
  const fact = freightRegister(index, pageCount, geometry === 'G3R' ? 78 : 110, factPage);
  return {
    id: `u${String(index + 1).padStart(2, '0')}`,
    page_count: pageCount,
    fact_page: factPage,
    geometry,
    question: fact.question,
    expected_answer: fact.answer,
    page_texts: fact.pages.map((lines) => lines.join('\n')),
    pack: pageCount === 2 ? '2x1' : '4x1',
  };
}

/**
 * @param {object[]} [cases]
 * @returns {object[]}
 */
export function ultraCells(cases = ultraCases()) {
  /** @type {object[]} */
  const cells = [];
  for (const item of cases) {
    const sheetArm = item.page_count === 2 ? 'ultra_2x1' : 'ultra_4x1';
    for (const arm of [sheetArm, 'high_pages']) {
      cells.push({
        cell_id: `w2a.ultra.${arm}.${item.id}`,
        arm,
        suite: 'ultra',
        cluster: item.pack,
        group_id: item.id,
        geometry: item.geometry,
        resolution: arm === 'high_pages' ? 'MEDIA_RESOLUTION_HIGH' : 'MEDIA_RESOLUTION_ULTRA_HIGH',
        question: item.question,
        expected_answer: item.expected_answer,
        present: true,
        fact_page: item.fact_page,
        page_count: item.page_count,
        support: 'supported',
        dispatch: true,
        phase: 'single',
        carrier: 'vp8l',
        case_ref: item,
      });
    }
  }
  return cells;
}

/**
 * @param {object} cell
 * @param {object} item
 * @returns {string}
 */
export function mediumPromptText(cell, item) {
  if (cell.arm === 'no_context') return cell.question;
  if (cell.arm === 'text_cold') return `${item.source}\n\n${cell.question}`;
  if (cell.arm === 'text_bm25_top3') {
    const excerpt = cell.bm25.map((hit) => item.chunks[hit.index]).join('\n\n');
    return `${excerpt}\n\n${cell.question}`;
  }
  if (cell.arm.endsWith('_fs')) return `${item.factsheet}\n\n${cell.question}`;
  return cell.question;
}
