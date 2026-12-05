import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { PATHS, SAMPLE_TEXT } from './config.mjs';
import { FIXTURE_DIR } from './fixtures.mjs';
import { loadAllGeometries, loadGeometry, samplePath } from './geometry.mjs';
import { rasterizeText } from './renderer.mjs';
import { atomicJson } from './budget.mjs';
import { buildCompletionBody, imagePart, serializedRequestBytes } from './openrouter-client.mjs';
import {
  CODECS, CODEC_REGISTRY, MAX_SERIALIZED_REQUEST_BYTES, decodeImagePixels, encodePage,
} from './webp.mjs';

const OUTPUT = join(PATHS.root, 'webp-preflight.json');
const WEBP_CODECS = CODECS.filter((codec) => codec !== 'png');
const SAMPLE_COMPARE_FIELDS = ['width', 'height', 'bytes', 'sha256', 'png_bytes', 'byte_ratio_vs_png', 'base64_chars', 'request_body_estimate_bytes', 'pixel_mismatch_count', 'pixel_mismatch_ratio', 'max_channel_error', 'pixel_equal', 'compact', 'droppedChars'];

function fail(message) {
  throw new Error(`[webp-preflight] ${message}`);
}
function assert(condition, message) {
  if (!condition) fail(message);
}
function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}
function rounded(value) {
  return Math.round(value * 1000) / 1000;
}
function readFixture(name) {
  return JSON.parse(readFileSync(join(FIXTURE_DIR, name), 'utf8'));
}

function comparePixels(page, decoded) {
  assert(decoded.width === page.width && decoded.height === page.height, `decoded dimensions ${decoded.width}×${decoded.height} differ from ${page.width}×${page.height}`);
  let mismatch = 0;
  let maxError = 0;
  for (let index = 0; index < page.pixels.length; index++) {
    const gray = page.pixels[index];
    let different = decoded.rgba[index * 4 + 3] !== 255;
    for (let channel = 0; channel < 3; channel++) {
      const error = Math.abs(decoded.rgba[index * 4 + channel] - gray);
      if (error !== 0) different = true;
      if (error > maxError) maxError = error;
    }
    if (different) mismatch++;
  }
  return { mismatch, ratio: mismatch / page.pixels.length, maxError, equal: mismatch === 0 };
}

function requestBody(encodedPages, question) {
  const content = [...encodedPages.map((page) => imagePart(page)), { type: 'text', text: question }];
  return buildCompletionBody({ model: 'google/gemini-4-hydrogen', messages: [{ role: 'user', content }], effort: 'low', maxTokens: 1024 });
}

async function encodePages(pages, codec) {
  const output = [];
  for (const page of pages) output.push(await encodePage(codec, page));
  return output;
}

async function measureSample(geometry, codec, page, pngBytes, preflightRecord) {
  const cpuStart = process.cpuUsage();
  const start = performance.now();
  const encoded = await encodePage(codec, page);
  const encodeMs = performance.now() - start;
  const cpu = process.cpuUsage(cpuStart);
  const decoded = await decodeImagePixels(encoded.bytes);
  const pixels = comparePixels(page, decoded);
  const requestBytes = serializedRequestBytes(requestBody([encoded], 'Контрольный вопрос'));
  const base64Chars = encoded.bytes.toString('base64').length;
  assert(requestBytes <= MAX_SERIALIZED_REQUEST_BYTES, `${geometry.id} ${codec} sample request exceeds request guard`);
  assert(page.droppedChars === preflightRecord.sample.droppedChars, `${geometry.id} ${codec} changed glyph drop count`);
  assert(page.rows === preflightRecord.sample.renderedRows, `${geometry.id} ${codec} changed rendered row count/clipping layout`);
  const suffix = codec === 'webplossless' ? 'lossless' : `q${CODEC_REGISTRY[codec].quality}`;
  const file = join(PATHS.samples, `sample_${geometry.id}_${suffix}.webp`);
  return {
    geometry: geometry.id, codec, mime: encoded.mime, quality: encoded.quality,
    lossy: encoded.lossy, lossless_claim: encoded.lossless_claim,
    file: relative(PATHS.root, file).replaceAll('\\', '/'),
    width: encoded.width, height: encoded.height, bytes: encoded.bytes.length, sha256: sha256(encoded.bytes),
    png_bytes: pngBytes.length, byte_ratio_vs_png: encoded.bytes.length / pngBytes.length,
    base64_chars: base64Chars, request_body_estimate_bytes: requestBytes,
    pixel_mismatch_count: pixels.mismatch, pixel_mismatch_ratio: pixels.ratio,
    max_channel_error: pixels.maxError, pixel_equal: pixels.equal,
    compact: encoded.bytes.length < pngBytes.length,
    droppedChars: page.droppedChars, renderedRows: page.rows,
    source_raster_sha256: sha256(page.pixels), png_sha256: sha256(pngBytes),
    encode_ms: rounded(encodeMs),
    encode_cpu_ms: { user: rounded(cpu.user / 1000), system: rounded(cpu.system / 1000) },
  };
}

async function buildSampleRecords() {
  assert(existsSync(PATHS.preflight), `missing ${PATHS.preflight}`);
  const preflight = JSON.parse(readFileSync(PATHS.preflight, 'utf8'));
  const geometries = await loadAllGeometries();
  const records = [];
  for (const geometry of geometries) {
    const previous = preflight.geometries.find((entry) => entry.id === geometry.id);
    assert(previous, `missing base preflight for ${geometry.id}`);
    const pages = rasterizeText(SAMPLE_TEXT, geometry);
    assert(pages.length === 1, `${geometry.id} sample must remain one page`);
    const page = pages[0];
    const pngBytes = readFileSync(samplePath(geometry.id));
    const encodedPng = await encodePage('png', page);
    assert(Buffer.from(encodedPng.bytes).equals(pngBytes), `${geometry.id} codec registry PNG is not byte-identical to existing sample`);
    for (const codec of WEBP_CODECS) records.push(await measureSample(geometry, codec, page, pngBytes, previous));
  }
  return records;
}

function corpusCases() {
  const suite1a = readFixture('suite-1a.json');
  const suiteS2 = readFixture('suite-s2.json');
  const techlead = readFixture('suite-2b.json');
  const cache = readFixture('cache.json');
  const cases = [
    { id: '1A-G2', corpus: '1A', geometry: 'G2', source: suite1a.corpus, question: suite1a.questions[0].question },
    { id: '1A-G3', corpus: '1A', geometry: 'G3', source: suite1a.corpus, question: suite1a.questions[0].question },
    { id: '1A-G4', corpus: '1A', geometry: 'G4', source: suite1a.corpus, question: suite1a.questions[0].question },
    { id: 'S2-G2', corpus: 'S2', geometry: 'G2', source: suiteS2.corpus, question: suiteS2.questions[0].question },
    { id: 'S2-G4', corpus: 'S2', geometry: 'G4', source: suiteS2.corpus, question: suiteS2.questions[0].question },
  ];
  for (const [language, index] of [['ts', 0], ['rust', 1], ['python', 2]]) {
    for (const geometry of ['G2', 'G4']) {
      const item = techlead.items[index];
      cases.push({ id: `2B-${language}-${geometry}`, corpus: `2B-${language}`, geometry, source: item.source, question: item.question });
    }
  }
  for (const geometry of ['G2', 'G4']) {
    cases.push({
      id: `cache-C3-${geometry}`, corpus: 'cache-C3', geometry,
      source: `RUN_NONCE=webp-preflight-v1\n${cache.prefix}`, question: cache.questions[0].question,
    });
  }
  if (existsSync(join(FIXTURE_DIR, 'real-scale-v1.json'))) {
    const realScale = readFixture('real-scale-v1.json');
    cases.push({
      id: 'real-scale-G3', corpus: 'real-scale', geometry: 'G3',
      source: realScale.static_context, question: 'Ответь ровно REAL_SCALE_OK.',
    });
  }
  return cases;
}

async function measureCorpus(definition) {
  const geometry = await loadGeometry(definition.geometry);
  const pages = rasterizeText(definition.source, geometry);
  assert(pages.length > 0 && pages.every((page) => page.droppedChars === 0), `${definition.id} eval corpus has missing glyphs`);
  const pngPages = await encodePages(pages, 'png');
  const pngBytes = pngPages.reduce((sum, page) => sum + page.bytes.length, 0);
  const pngRequestBytes = serializedRequestBytes(requestBody(pngPages, definition.question));
  const output = [];
  for (const codec of WEBP_CODECS) {
    const cpuStart = process.cpuUsage();
    const start = performance.now();
    const encodedPages = await encodePages(pages, codec);
    const encodeMs = performance.now() - start;
    const cpu = process.cpuUsage(cpuStart);
    const pageRecords = [];
    let totalBytes = 0;
    let totalMismatch = 0;
    let totalPixels = 0;
    let maxError = 0;
    for (const [index, encoded] of encodedPages.entries()) {
      const pixels = comparePixels(pages[index], await decodeImagePixels(encoded.bytes));
      const base64Chars = encoded.bytes.toString('base64').length;
      const requestBytes = serializedRequestBytes(requestBody([encoded], definition.question));
      totalBytes += encoded.bytes.length;
      totalMismatch += pixels.mismatch;
      totalPixels += pages[index].pixels.length;
      if (pixels.maxError > maxError) maxError = pixels.maxError;
      pageRecords.push({
        page: index + 1, width: encoded.width, height: encoded.height,
        bytes: encoded.bytes.length, png_bytes: pngPages[index].bytes.length,
        byte_ratio_vs_png: encoded.bytes.length / pngPages[index].bytes.length,
        sha256: sha256(encoded.bytes), png_sha256: sha256(pngPages[index].bytes),
        base64_chars: base64Chars, request_json_bytes: requestBytes,
        within_30mb: requestBytes <= MAX_SERIALIZED_REQUEST_BYTES,
        pixel_mismatch_count: pixels.mismatch, pixel_mismatch_ratio: pixels.ratio,
        max_channel_error: pixels.maxError, pixel_equal: pixels.equal,
        compact: encoded.bytes.length < pngPages[index].bytes.length,
      });
    }
    const requestJsonBytes = serializedRequestBytes(requestBody(encodedPages, definition.question));
    const withinLimit = requestJsonBytes <= MAX_SERIALIZED_REQUEST_BYTES;
    output.push({
      id: definition.id, corpus: definition.corpus, geometry: definition.geometry, codec,
      mime: CODEC_REGISTRY[codec].mime, quality: CODEC_REGISTRY[codec].quality,
      lossy: CODEC_REGISTRY[codec].lossy, lossless_claim: CODEC_REGISTRY[codec].lossless_claim,
      source_sha256: sha256(definition.source), page_count: pages.length,
      bytes: totalBytes, png_bytes: pngBytes, byte_ratio_vs_png: totalBytes / pngBytes,
      pixel_mismatch_count: totalMismatch, pixel_mismatch_ratio: totalMismatch / totalPixels,
      max_channel_error: maxError, pixel_equal: totalMismatch === 0,
      compact: totalBytes < pngBytes, request_json_bytes: requestJsonBytes, png_request_json_bytes: pngRequestBytes,
      within_30mb: withinLimit, byte_eligible: totalBytes < pngBytes && withinLimit,
      eligibility_note: 'Byte eligibility only; no model-quality or live-delivery claim. No automatic codec skipping.',
      encode_ms: rounded(encodeMs),
      encode_cpu_ms: { user: rounded(cpu.user / 1000), system: rounded(cpu.system / 1000) },
      pages: pageRecords,
    });
  }
  return output;
}

async function buildCorpusRecords() {
  const records = [];
  for (const definition of corpusCases()) records.push(...await measureCorpus(definition));
  return records;
}

function printSamples(records) {
  console.log('SAMPLES geometry codec bytes PNG ratio mismatch% maxErr compact');
  for (const record of records) console.log(`${record.geometry} ${record.codec} ${record.bytes} ${record.png_bytes} ${record.byte_ratio_vs_png.toFixed(4)} ${(100 * record.pixel_mismatch_ratio).toFixed(3)} ${record.max_channel_error} ${record.compact}`);
}
function printCorpora(records) {
  console.log('CORPORA id codec pages bytes PNG ratio requestBytes mismatch% maxErr compact eligible');
  for (const record of records) console.log(`${record.id} ${record.codec} ${record.page_count} ${record.bytes} ${record.png_bytes} ${record.byte_ratio_vs_png.toFixed(4)} ${record.request_json_bytes} ${(100 * record.pixel_mismatch_ratio).toFixed(3)} ${record.max_channel_error} ${record.compact} ${record.byte_eligible}`);
}

function withoutTimings(value) {
  if (Array.isArray(value)) return value.map(withoutTimings);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([key]) => !['encode_ms', 'encode_cpu_ms'].includes(key)).map(([key, entry]) => [key, withoutTimings(entry)]));
  }
  return value;
}

async function generate() {
  mkdirSync(PATHS.samples, { recursive: true });
  const records = await buildSampleRecords();
  for (const record of records) {
    const geometry = await loadGeometry(record.geometry);
    const page = rasterizeText(SAMPLE_TEXT, geometry)[0];
    writeFileSync(join(PATHS.root, record.file), (await encodePage(record.codec, page)).bytes);
  }
  const corpora = await buildCorpusRecords();
  const output = {
    schemaVersion: 2,
    generatedAt: new Date().toISOString(),
    source: 'Identical SAMPLE_TEXT plus deterministic full 1A/S2/2B/cache corpora. q90/q100 use direct raster; VP8L uses in-memory production PNG via ffmpeg pipes only.',
    maxSerializedRequestBytes: MAX_SERIALIZED_REQUEST_BYTES,
    codecs: CODECS.map((id) => CODEC_REGISTRY[id]),
    records,
    corpora,
  };
  atomicJson(OUTPUT, output);
  printSamples(records);
  printCorpora(corpora);
  console.log(`Wrote ${records.length} WebP samples, ${corpora.length} full-corpus codec records and ${OUTPUT}.`);
}

async function validate() {
  assert(existsSync(OUTPUT), `missing ${OUTPUT}; run the generator first`);
  const previous = JSON.parse(readFileSync(OUTPUT, 'utf8'));
  assert(previous.schemaVersion === 2 && previous.maxSerializedRequestBytes === MAX_SERIALIZED_REQUEST_BYTES, 'schema/request guard mismatch');
  const current = await buildSampleRecords();
  assert(previous.records.length === current.length && current.length === 18, 'expected 18 WebP sample records');
  for (const record of current) {
    const old = previous.records.find((entry) => entry.geometry === record.geometry && entry.codec === record.codec);
    assert(old, `missing previous ${record.geometry}/${record.codec}`);
    for (const field of SAMPLE_COMPARE_FIELDS) assert(JSON.stringify(old[field]) === JSON.stringify(record[field]), `${record.geometry}/${record.codec} deterministic field ${field} differs`);
    const stored = readFileSync(join(PATHS.root, record.file));
    assert(stored.length === record.bytes && sha256(stored) === record.sha256, `${record.file} stored bytes/hash differ`);
    const geometry = await loadGeometry(record.geometry);
    const page = rasterizeText(SAMPLE_TEXT, geometry)[0];
    assert(Buffer.from((await encodePage(record.codec, page)).bytes).equals(stored), `${record.file} is not byte-identical to regeneration`);
  }
  const corpora = await buildCorpusRecords();
  assert(JSON.stringify(withoutTimings(previous.corpora)) === JSON.stringify(withoutTimings(corpora)), 'full-corpus deterministic bytes/pixel/request stats differ');
  printSamples(current);
  printCorpora(corpora);
  console.log('WebP validation passed: deterministic sample/full-corpus bytes, dimensions, pixels, PNG identity, glyph policy, and multi-page request sizes.');
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: node eval/cyrillic-gemini4/webp-preflight.mjs [generate|validate]\n\ngenerate (default): G0-G5 samples plus full 1A/S2/2B/cache corpus comparison for q90/q100/VP8L.\nvalidate: read-only deterministic byte/pixel/stat validation. No network, credentials, or temporary image files.');
    return;
  }
  if (args.length > 1 || !['generate', 'validate'].includes(args[0] ?? 'generate')) fail(`unknown arguments: ${args.join(' ')}`);
  if ((args[0] ?? 'generate') === 'validate') await validate();
  else await generate();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
