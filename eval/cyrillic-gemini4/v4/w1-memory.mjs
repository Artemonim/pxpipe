import { performance } from 'node:perf_hooks';
import { encodePagesParallel, layoutDenseText, loadDenseGeometry, rasterizeDenseText } from '../v2/dense-renderer.mjs';
import { imagePartV3, textPartV3 } from '../v3/openrouter-v3.mjs';
import { renderBlankPng } from '../v3/p1-renderers.mjs';
import { digest, indexArchive, memoryFixtures } from './w1-memory-fixtures.mjs';
import { memoryStatistics } from './w1-pairs.mjs';

const MODEL = 'google/gemini-4-hydrogen';
export const MEMORY_ARMS = ['text', 'text_fs', 'bm25', 'compact', 'fs', 'blank_fs', 'wrong_fs',
  'g4t_fs', 'g4t_minus', 'g4t', 'g3r_fs', 'no_context'];
const RULES = 'Работай с переданной записью. Верни только JSON вида {"answer":"краткий ответ"} или {"answer":null}, если запись не устанавливает запрошенный факт. Для названия, фамилии или условия достаточно краткой цитаты. Для суммы верни цифры без единиц.';
const RESPONSE = { type: 'json_schema', json_schema: { name: 'archive_answer', strict: true, schema: {
  type: 'object', properties: { answer: { type: ['string', 'null'] } }, required: ['answer'], additionalProperties: false,
} } };
const ABSTENTIONS = new Set(['неизвестно', 'нет данных', 'не указано', 'не установлено', 'в записи не указано']);
let archivesByFixture;
const corpus = () => (archivesByFixture ??= memoryFixtures());
const sharedArchiveCluster = (f) => f.family === 'relation' ? f.cluster : [f.id, f.wrong].sort().join('/');

export function memoryCells() {
  return corpus().flatMap((f) => MEMORY_ARMS.map((arm) => ({
    id: `${f.id}/${arm}`, fixture: f.id, cluster: f.cluster, shared_archive_cluster: sharedArchiveCluster(f), family: f.family, stress: f.stress,
    answerable: f.expected !== null, arm, tier: 'flex',
  })));
}

function normalize(answer) {
  return answer.normalize('NFKC').toLowerCase().replaceAll('ё', 'е').trim()
    .replace(/^[«"“]+|[»"”.!]+$/gu, '').replace(/\s+/gu, ' ').trim();
}

export function gradeMemory(content, expected) {
  let data;
  try { data = JSON.parse(content); } catch { /* * Malformed completions remain incorrect in ITT. */ }
  const valid = Boolean(data && typeof data === 'object' && !Array.isArray(data) && Object.keys(data).length === 1
    && Object.hasOwn(data, 'answer') && (data.answer === null || (typeof data.answer === 'string' && data.answer.trim().length > 0)));
  const refused = valid && (data.answer === null || ABSTENTIONS.has(normalize(data.answer)));
  let exact = valid && refused && expected === null;
  if (valid && !refused && expected !== null) {
    const gold = normalize(expected);
    let observed = normalize(data.answer);
    if (/^\d+$/u.test(gold)) observed = observed.replace(/\s*(?:₽|руб(?:ля|лей|ль)?\.?)$/u, '').replace(/\s/gu, '');
    exact = observed === gold;
  }
  return { valid, refused, exact, confabulation: valid && !refused && expected === null,
    false_refusal: refused && expected !== null };
}

export function validMemoryScore(row, reserve) {
  const score = row.score;
  const imageTokens = row.usage?.image_tokens;
  if (imageTokens !== null && !(Number.isSafeInteger(imageTokens) && imageTokens >= 0)) return false;
  if (!['completed', 'unverified'].includes(row.status)) return score === null;
  if (!score || typeof reserve.answerable !== 'boolean'
      || Object.keys(score).length !== 5 || !['valid', 'refused', 'exact', 'confabulation', 'false_refusal'].every((k) => typeof score[k] === 'boolean')) return false;
  return (!score.refused || score.valid) && (!score.exact || score.valid)
    && (reserve.answerable ? (!score.exact || !score.refused) : score.exact === score.refused)
    && score.false_refusal === (reserve.answerable && score.refused)
    && score.confabulation === (!reserve.answerable && score.valid && !score.refused);
}

/** Verifies descriptive fields used by the report also when a different wave opens this sibling ledger. */
export function validMemoryReservation(row) {
  const f = corpus().find((item) => item.id === row.fixture);
  if (!f || !MEMORY_ARMS.includes(row.arm) || row.id !== `${f.id}/${row.arm}` || row.answerable !== (f.expected !== null)
      || row.cluster !== f.cluster || row.shared_archive_cluster !== sharedArchiveCluster(f)
      || row.family !== f.family || row.stress !== f.stress || row.model !== MODEL || row.tier !== 'flex'
      || row.source_sha256 !== digest(f.source) || row.source_bytes !== Buffer.byteLength(f.source)
      || !Number.isSafeInteger(row.g4t_pages) || row.g4t_pages < 3 || !Number.isSafeInteger(row.target_page)
      || row.target_page < 1 || row.target_page > row.g4t_pages || row.target_chunk_index !== f.marks.get('target')
      || row.preprocess_api_usd !== 0) return false;
  const expectedFs = ['text_fs', 'fs', 'blank_fs', 'wrong_fs', 'g4t_fs', 'g3r_fs'].includes(row.arm) ? f.fs : (row.arm === 'g4t_minus' ? f.fsMinus : null);
  const expectedSource = row.arm === 'wrong_fs' ? f.wrong : (['blank_fs', 'fs', 'no_context'].includes(row.arm) ? null : f.id);
  if (row.source_fixture_shown !== expectedSource || row.fs_sha256 !== (expectedFs === null ? null : digest(expectedFs))) return false;
  const visual = ['blank_fs', 'wrong_fs', 'g4t_fs', 'g4t_minus', 'g4t'].includes(row.arm);
  if (row.arm === 'g3r_fs' ? row.image_count < 1 : row.image_count !== (visual ? row.g4t_pages : 0)) return false;
  const glyphs = row.offline_glyph_calibration;
  if (row.arm === 'no_context' && ['p1', 'p2', 'p3'].includes(f.id)) {
    if (!glyphs || Object.keys(glyphs).length !== 5
      || !['glyphs_shuffled', 'changed_positions', 'changed_pixels'].every((key) => Number.isSafeInteger(glyphs[key]) && glyphs[key] > 0)
      || glyphs.changed_positions > glyphs.glyphs_shuffled
      || !['reference_pixel_sha256', 'scrambled_pixel_sha256'].every((key) => typeof glyphs[key] === 'string' && /^[0-9a-f]{64}$/u.test(glyphs[key]))) return false;
  } else if (glyphs !== undefined) return false;
  const indices = row.bm25_chunk_indices;
  if (row.arm === 'bm25' ? (!Array.isArray(indices) || indices.length !== 3 || new Set(indices).size !== 3
    || !indices.every((i) => Number.isSafeInteger(i) && i >= 0 && i < f.chunks.length)) : indices !== null) return false;
  return ['preprocess_ms', 'preprocess_cpu_ms', 'index_build_ms', 'index_build_cpu_ms'].every((field) =>
    ['bm25', 'compact'].includes(row.arm) ? Number.isFinite(row[field]) && row[field] >= 0 : row[field] === null);
}

async function render(item, geometry, codec, detail) {
  const pages = await encodePagesParallel(codec, rasterizeDenseText(item.source, geometry));
  return pages.map((p) => {
    if (codec === 'webplossless' && (p.mime !== 'image/webp' || p.bytes.toString('ascii', 12, 16) !== 'VP8L')) throw new Error('Expected lossless G3R.');
    return imagePartV3(p, { detail });
  });
}

function prepareArchive(item, geom) {
  const beforeIndex = performance.now();
  const indexCPU = process.cpuUsage();
  const index = indexArchive(item.chunks);
  const begin = performance.now();
  const cpuMs = (from) => { const { user, system } = process.cpuUsage(from); return (user + system) / 1000; };
  const indexCpuMs = cpuMs(indexCPU);
  const selected = index.top3(item.question);
  const retrieved = performance.now();
  const compact = index.compact();
  const compacted = performance.now();
  // * Averaging process CPU over repeated local lookups reduces Windows CPU-timer quantization. Wall time is single-shot.
  const benchmark = (fn, repeats) => {
    const from = process.cpuUsage();
    for (let i = 0; i < repeats; i++) fn();
    return cpuMs(from) / repeats;
  };
  const bm25CpuMs = benchmark(() => index.top3(item.question), 512);
  const compactCpuMs = benchmark(() => index.compact(), 32);
  const target = item.marks.get('target');
  const layout = layoutDenseText(item.source, geom);
  // * Dense reflow joins every newline with an exact, three-cell sentinel. Locate the actual fact, even across rows.
  const position = layout.prepared.indexOf(item.targetText);
  if (position < 0 || layout.pagesCount < 3) throw new Error(`Physical layout missing target in ${item.id}`);
  const page = Math.floor(position / (geom.cols * geom.rows)) + 1;
  return { bm25: selected.map((i) => item.chunks[i]).join('\n\n'), compact, selected,
    compactMs: compacted - retrieved, bm25Ms: retrieved - begin, indexMs: begin - beforeIndex,
    indexCpuMs, bm25CpuMs, compactCpuMs, page, pages: layout.pagesCount, target };
}

function scrambledCalibration(item, geometry) {
  // * Shuffle Cyrillic glyph positions while holding every word length, space, punctuation mark and glyph count fixed.
  const text = item.targetText;
  const letters = [...text.matchAll(/[а-яё]/giu)].map((m) => m[0]);
  const permuted = letters.map((c, i) => ({ c, order: digest(`glyph-control/${i}`) }))
    .sort((a, b) => a.order.localeCompare(b.order)).map((entry) => entry.c);
  let offset = 0;
  const scrambled = text.replace(/[а-яё]/giu, () => permuted[offset++]);
  const original = rasterizeDenseText(text, geometry)[0].pixels;
  const altered = rasterizeDenseText(scrambled, geometry)[0].pixels;
  const changed = original.reduce((n, value, i) => n + Number(value !== altered[i]), 0);
  if (!changed) throw new Error('Scrambled glyph calibration produced the reference raster.');
  return { glyphs_shuffled: letters.length, changed_positions: letters.filter((c, i) => c !== permuted[i]).length,
    changed_pixels: changed, reference_pixel_sha256: digest(original), scrambled_pixel_sha256: digest(altered) };
}

/** Interleaves paired fixture blocks with seeded order; all carriers share the literal question and response contract. */
export async function buildMemoryJobs(nonce) {
  const g4t = await loadDenseGeometry('G4T');
  const g3r = await loadDenseGeometry('G3R');
  const blank = imagePartV3(await renderBlankPng(g4t.width, g4t.height), { detail: 'low' });
  const archives = new Map();
  for (const item of corpus()) {
    const data = prepareArchive(item, g4t);
    const low = await render(item, g4t, 'png', 'low');
    const high = await render(item, g3r, 'webplossless', 'high');
    archives.set(item.id, { ...data, item, low, high,
      glyphCalibration: ['p1', 'p2', 'p3'].includes(item.id) ? scrambledCalibration(item, g4t) : null });
  }
  const zones = new Set([...archives.values()].filter((a) => a.item.family === 'prose' && a.item.expected !== null).map((a) => a.page));
  if (![1, 2, 3].every((page) => zones.has(page))) throw new Error('Answerable prose facts do not cover pages 1 through 3.');
  const cells = memoryCells().map((cell) => ({ cell, block: digest(`w11-order/${cell.fixture}`), within: digest(`w11-order/${cell.id}`) }))
    .sort((a, b) => a.block.localeCompare(b.block) || a.within.localeCompare(b.within));
  return cells.map(({ cell }) => {
    const a = archives.get(cell.fixture);
    const f = a.item;
    const { arm } = cell;
    const wrong = archives.get(f.wrong);
    if (a.low.length !== wrong.low.length || f.source === wrong.item.source || f.expected === wrong.item.expected) throw new Error('Invalid wrong-document exposure.');
    const controls = {
      text: [f.source], text_fs: [f.source, f.fs], bm25: [a.bm25], compact: [a.compact],
      fs: [f.fs], blank_fs: [Array(a.low.length).fill(blank), f.fs], wrong_fs: [wrong.low, f.fs],
      g4t_fs: [a.low, f.fs], g4t_minus: [a.low, f.fsMinus], g4t: [a.low], g3r_fs: [a.high, f.fs], no_context: [],
    };
    const parts = controls[arm].flat().map((p) => typeof p === 'string' ? textPartV3(p) : p);
    const cold = digest(`${nonce}/cold/${cell.id}`);
    return { ...cell, source_sha256: digest(f.source), source_bytes: Buffer.byteLength(f.source), target_page: a.page,
      g4t_pages: a.pages, source_fixture_shown: arm === 'wrong_fs' ? f.wrong : (['blank_fs', 'fs', 'no_context'].includes(arm) ? null : f.id),
      fs_sha256: controls[arm].includes(f.fs) ? digest(f.fs) : (arm === 'g4t_minus' ? digest(f.fsMinus) : null),
      bm25_chunk_indices: arm === 'bm25' ? a.selected : null, target_chunk_index: a.target,
      ...(arm === 'no_context' && a.glyphCalibration ? { offline_glyph_calibration: a.glyphCalibration } : {}),
      preprocess_ms: arm === 'bm25' ? a.bm25Ms : (arm === 'compact' ? a.compactMs : null), preprocess_api_usd: 0,
      preprocess_cpu_ms: arm === 'bm25' ? a.bm25CpuMs : (arm === 'compact' ? a.compactCpuMs : null),
      index_build_ms: ['bm25', 'compact'].includes(arm) ? a.indexMs : null,
      index_build_cpu_ms: ['bm25', 'compact'].includes(arm) ? a.indexCpuMs : null,
      grade: (content) => gradeMemory(content, f.expected),
      spec: { model: MODEL, effort: 'low', maxTokens: 768, serviceTier: 'flex', responseFormat: RESPONSE,
        messages: [{ role: 'system', content: `${cold}\n${RULES}` }, { role: 'user', content: [...parts, textPartV3(f.question)] }] } };
  });
}

export function summarizeMemory(records) {
  return memoryStatistics(records, memoryCells(), MEMORY_ARMS);
}
