/** Query-only retrieval, lossless text rendering, and Delta-fresh representations. */

import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import { FONT_PATH } from '../config.mjs';
import { encodePage } from '../webp.mjs';
import { STACK_ITEMS, STACK_KB } from '../v4/w1-stack-fixtures.mjs';
import { textChats } from '../v4/w4-fixtures.mjs';
import { DEFAULT_CODEC } from './budget-v5.mjs';
import { positiveBm25 } from './w2a-direct-fixtures.mjs';

export const RETRIEVAL_TOP_K = 3;
export const RETRIEVAL_FONT_PX = 14;
export const HYBRID_CONFIDENCE_FLOOR = 0.18;
const width = 720;
const margin = 12;
const lineHeight = 19;
const fontFamily = 'W2B Cyrillic';
let fontRegistered = false;

export function retrievalCases() {
  const chunks = STACK_KB.full.split('\n\n').map((chunk) => chunk.replace(/^K\d+ \| /u, ''));
  if (chunks.length !== STACK_KB.ids.length) throw new Error('S2 card boundaries do not match the data export');
  const conversational = STACK_ITEMS.filter((item) => item.group === 's2' && item.stratum === 'conversational')
    .map(({ cluster, user, kbRefs, gold }) => ({
      id: `s2-${cluster}`, cluster: `s2-${cluster}`, stratum: 'conversational', chunks, question: user,
      expected: [gold === null ? '' : String(gold)], targets: gold === null ? [] : kbRefs.map((key) => STACK_KB.ids.indexOf(key)),
    }));
  // * Use alternating source chats, fixed before ranking or grading, and keep the original compound questions intact.
  const compound = textChats().filter((_, index) => index % 2 === 0).map(({ chat, cards, tasks }) => {
    const task = tasks.find(({ kind }) => kind === 'compound');
    return { id: `w4-${chat}`, cluster: `w4-${chat}`, stratum: 'compound', chunks: cards,
      question: task.question, expected: task.gold.map(String), targets: task.targets };
  });
  return [...conversational, ...compound];
}

const suffix = /(?:иями|ями|ами|ого|ему|ому|ыми|ими|ую|юю|ая|яя|ое|ее|ие|ые|ий|ый|ой|ом|ем|ам|ям|ах|ях|ов|ев|ей|ия|и|ы|а|я|у|ю|е|о|ь)$/u;
function termCounts(text) {
  const counts = new Map();
  const add = (term) => counts.set(term, (counts.get(term) ?? 0) + 1);
  for (const word of text.normalize('NFKC').toLowerCase().replaceAll('ё', 'е').match(/[\p{L}\p{N}]+/gu) ?? []) {
    const stem = word.length >= 5 ? word.replace(suffix, '') : word;
    add(`word:${stem}`);
    for (let i = 0; i + 3 <= stem.length; i += 1) add(stem.slice(i, i + 3));
  }
  return counts;
}

/** Ranks by BM25 and subword TF-IDF cosine with one confidence floor across corpora. */
export function hybridRank(chunks, query, k = RETRIEVAL_TOP_K) {
  if (!chunks.length || !Number.isSafeInteger(k) || k < 1) return [];
  const documents = chunks.map(termCounts);
  const df = new Map();
  for (const document of documents) {
    for (const term of document.keys()) df.set(term, (df.get(term) ?? 0) + 1);
  }
  const idf = new Map([...df].map(([term, count]) => [term, Math.log((chunks.length + 1) / (count + 0.5))]));
  const weight = (term, count) => (1 + Math.log(count)) * idf.get(term);
  const queryVector = new Map();
  let querySquaredNorm = 0;
  for (const [term, count] of termCounts(query)) {
    if (!idf.has(term)) continue;
    const value = weight(term, count);
    queryVector.set(term, value);
    querySquaredNorm += value * value;
  }
  const queryNorm = Math.sqrt(querySquaredNorm);
  if (!queryNorm) return [];
  const ranked = positiveBm25(chunks, query, chunks.length);
  const lexical = new Map(ranked.map(({ index, score }) => [index, score / ranked[0].score]));
  return documents.map((document, index) => {
    let dot = 0;
    let squaredNorm = 0;
    for (const [term, count] of document) {
      const value = weight(term, count);
      dot += value * (queryVector.get(term) ?? 0);
      squaredNorm += value * value;
    }
    const cosine = squaredNorm ? dot / (queryNorm * Math.sqrt(squaredNorm)) : 0;
    const score = (cosine + (lexical.get(index) ?? 0)) / 2;
    return { index, score, cosine };
  }).filter(({ cosine }) => cosine >= HYBRID_CONFIDENCE_FLOOR)
    .sort((left, right) => right.score - left.score || left.index - right.index).slice(0, k);
}

export function selectRetrieval(chunks, query, arm) {
  let ranked;
  if (arm === 'full') ranked = chunks.map((_, index) => ({ index }));
  else if (arm === 'no_context') ranked = [];
  else if (arm === 'hybrid') ranked = hybridRank(chunks, query);
  else if (arm === 'bm25_text' || arm === 'bm25_vp8l') ranked = positiveBm25(chunks, query, RETRIEVAL_TOP_K);
  else throw new RangeError(`unknown retrieval arm: ${arm}`);
  return { ranked, excerpt: ranked.map(({ index }) => chunks[index]).join('\n\n') };
}

/** Renders the exact BM25 excerpt at a fixed font size with no scaling or truncation. */
export async function renderRetrievalVp8l(excerpt) {
  if (excerpt.length === 0) return null;
  if (!fontRegistered) {
    if (!GlobalFonts.registerFromPath(FONT_PATH, fontFamily)) throw new Error('could not register the Cyrillic retrieval font');
    fontRegistered = true;
  }
  const font = `${RETRIEVAL_FONT_PX}px "${fontFamily}"`;
  const measure = createCanvas(width, 1).getContext('2d');
  measure.font = font;
  const lines = excerpt.split('\n').flatMap((paragraph) => {
    const wrapped = [''];
    for (const word of paragraph.split(/\s+/u).filter(Boolean)) {
      const last = wrapped.at(-1);
      const trial = last ? `${last} ${word}` : word;
      if (measure.measureText(word).width > width - 2 * margin) throw new Error('retrieval word exceeds the image width');
      if (measure.measureText(trial).width > width - 2 * margin) wrapped.push(word);
      else wrapped[wrapped.length - 1] = trial;
    }
    return wrapped;
  });
  const height = 2 * margin + lineHeight * lines.length;
  const ctx = createCanvas(width, height).getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#000';
  ctx.font = font;
  ctx.textBaseline = 'top';
  lines.forEach((line, i) => ctx.fillText(line, margin, margin + i * lineHeight));
  const rgba = ctx.getImageData(0, 0, width, height).data;
  const pixels = Uint8Array.from({ length: width * height }, (_, i) => rgba[i * 4]);
  const encoded = await encodePage(DEFAULT_CODEC, { width, height, pixels });
  if (encoded.bytes.toString('ascii', 12, 16) !== 'VP8L') throw new Error('expected a VP8L retrieval carrier');
  return { bytes: encoded.bytes, mime: encoded.mime, width, height, fontPx: RETRIEVAL_FONT_PX };
}

function applyDelta(events) {
  const state = new Map();
  for (const [op, id, value] of events) {
    if (op === 'set') state.set(id, value);
    else if (op === 'remove') state.delete(id);
    else if (op === 'rename') {
      if (!state.has(id) || state.has(value)) throw new Error(`invalid state rename: ${id} -> ${value}`);
      const price = state.get(id);
      state.delete(id);
      state.set(value, price);
    } else throw new RangeError(`unknown delta operation: ${op}`);
  }
  return [...state].sort(([left], [right]) => left.localeCompare(right, 'en'));
}

/** Materializes the current state before any query is supplied. */
export function encodeStateIndex(base, changes) {
  return applyDelta([...base, ...changes]).map(([id, price]) => `${id}=${price}`).join('\n');
}

export function deltaRepresentation(base, changes, arm) {
  if (arm === 'full') return applyDelta([...base, ...changes]).map(([id, price]) => `В действующей ведомости для талона ${id} записана ставка ${price} рублей.`).join('\n');
  const delta = changes.map(([op, id, value]) => [op, id, value].filter((part) => part !== undefined).join(' ')).join('\n');
  if (arm === 'raw_delta') return `Последние изменения (set назначает цену, remove удаляет, rename меняет номер и сохраняет цену):\n${delta}`;
  if (arm === 'delta_state') return `Последние изменения (для справки):\n${delta}\n\nПолный текущий индекс, номер=рубли. Изменения уже учтены:\n${encodeStateIndex(base, changes)}`;
  throw new RangeError(`unknown Delta-fresh arm: ${arm}`);
}
