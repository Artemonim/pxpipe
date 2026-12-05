import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  BENCHMARK_ALPHABET,
  CRITICAL_PAIRS,
  FONT_PATH,
  PAGE_HEIGHT,
  PAGE_WIDTH,
  PAD,
  PATHS,
  REQUIRED_NONSPACE_CODEPOINTS,
  SAMPLE_TEXT,
  STOCK_COMPARISON_CODEPOINTS,
  STOCK_REQUIRED_CODEPOINTS,
  STOCK_RUBLE_CP,
  codepointLabel,
  formatCodepoint,
} from './config.mjs';
import { GEOMETRY_CONFIGS, loadAllGeometries, samplePath } from './geometry.mjs';
import { encodeRasterPage, rasterizeText, renderText } from './renderer.mjs';

const PREFLIGHT_CONFIG = Object.freeze({
  canvas: Object.freeze({ width: PAGE_WIDTH, height: PAGE_HEIGHT, pad: PAD, shrink: false, aa: 'atlas only' }),
  benchmarkPageCounts: Object.freeze([1, 3, 10]),
  tabWidth: 4,
});

function fail(message) {
  throw new Error(`[preflight] ${message}`);
}

function assert(condition, message) {
  if (!condition) fail(message);
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function rounded(ms) {
  return Math.round(ms * 1000) / 1000;
}

function cpuMilliseconds(start) {
  const delta = process.cpuUsage(start);
  return { userMs: rounded(delta.user / 1000), systemMs: rounded(delta.system / 1000) };
}

function cellFor(geometry, cp) {
  const rank = geometry.atlas.rank(cp);
  if (rank < 0) return null;
  const srcW = geometry.atlas.wideFlags[rank] === 1 ? geometry.atlas.cellW * 2 : geometry.atlas.cellW;
  const offset = geometry.atlas.offsets[rank];
  return geometry.atlas.pixels.subarray(offset, offset + srcW * geometry.atlas.cellH);
}

function inkPixels(cell) {
  let count = 0;
  for (const value of cell) if (value !== 0) count++;
  return count;
}

function sameBytes(a, b) {
  if (a === null || b === null || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function readManifest() {
  if (!existsSync(PATHS.atlasManifest)) fail(`missing ${PATHS.atlasManifest}; run node eval/cyrillic-gemini4/gen-eval-atlases.mjs`);
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(PATHS.atlasManifest, 'utf8'));
  } catch (error) {
    throw new Error(`[preflight] cannot parse ${PATHS.atlasManifest}`, { cause: error });
  }
  assert(manifest.schemaVersion === 1, 'unsupported atlas manifest schema');
  assert(manifest.font?.primaryOnly === true && manifest.font?.fallbackRegistered === false, 'manifest does not prove primary-only font registration');
  assert(typeof manifest.font?.syntheticFamily === 'string' && manifest.font.syntheticFamily.startsWith('PxpipeEvalJBM_'), 'synthetic font family is missing');
  assert(manifest.font?.sha256 === sha256(readFileSync(FONT_PATH)), 'JetBrainsMono-Regular.ttf SHA256 differs from the rasterization manifest');
  assert(manifest.stockRublePresent === false, 'manifest does not record the stock ₽ defect');
  return manifest;
}

function requiredProvenance(geometry, manifest, manifestAtlas) {
  const required = geometry.kind === 'stock' ? STOCK_REQUIRED_CODEPOINTS : REQUIRED_NONSPACE_CODEPOINTS;
  return required.map((cp) => {
    const rank = geometry.atlas.rank(cp);
    assert(rank >= 0, `${geometry.id} required glyph ${codepointLabel(cp)} is absent`);
    const cell = cellFor(geometry, cp);
    const ink = inkPixels(cell);
    assert(ink > 0, `${geometry.id} required glyph ${codepointLabel(cp)} has an empty raster`);
    const base = {
      codepoint: formatCodepoint(cp),
      character: String.fromCodePoint(cp),
      atlasRank: rank,
      byteOffset: geometry.atlas.offsets[rank],
      inkPixels: ink,
      source: geometry.kind === 'stock'
        ? cp >= 0x20 && cp <= 0x7e
          ? 'stock primary: assets/Spleen-5x8.otb @ 8px'
          : 'stock fallback: assets/Unifont-16.0.04.otf @ 8px'
        : geometry.source,
    };
    if (geometry.kind === 'eval') {
      const primary = manifest.requiredGlyphs.find((entry) => entry.codepoint === formatCodepoint(cp));
      assert(primary && primary.glyphId > 0 && primary.contourCount > 0, `${geometry.id} lacks cmap/loca/glyf provenance for ${codepointLabel(cp)}`);
      base.glyphId = primary.glyphId;
      base.outlineKind = primary.kind;
      base.contourCount = primary.contourCount;
      base.componentGlyphIds = primary.componentGlyphIds;
      base.advanceUnits = primary.advanceUnits;
      base.fontSha256 = manifest.font.sha256;
      base.cmapFormat = manifest.font.cmap.selectedFormat;
      const raster = manifestAtlas.requiredRaster.find((entry) => entry.codepoint === formatCodepoint(cp));
      assert(raster && raster.inkPixels === ink, `${geometry.id} manifest/current ink mismatch for ${codepointLabel(cp)}`);
      base.expectedAdvancePx = raster.expectedAdvancePx;
      base.measuredAdvancePx = raster.measuredAdvancePx;
    }
    return base;
  });
}

function inspectEvalGlyphs(geometry, manifest, manifestAtlas, stockGeometry) {
  assert(manifestAtlas, `${geometry.id} is absent from atlas manifest`);
  assert(manifestAtlas.fontSha256 === manifest.font.sha256, `${geometry.id} font digest differs from manifest`);
  const modulePath = join(PATHS.atlases, manifestAtlas.file.replace(/^atlases\//, ''));
  assert(existsSync(modulePath), `${geometry.id} module is missing: ${modulePath}`);
  assert(sha256(readFileSync(modulePath)) === manifestAtlas.moduleSha256, `${geometry.id} module hash differs from manifest`);
  assert(geometry.cellW === manifestAtlas.cellW && geometry.cellH === manifestAtlas.cellH, `${geometry.id} geometry differs from manifest`);
  assert(geometry.ascent === manifestAtlas.ascent && geometry.descent === manifestAtlas.descent, `${geometry.id} baseline geometry differs from manifest`);

  for (let rank = 0; rank < geometry.glyphCount; rank++) {
    const cp = geometry.atlas.codepoints[rank];
    const ch = String.fromCodePoint(cp);
    if (/^\s$/u.test(ch)) continue;
    const cell = cellFor(geometry, cp);
    assert(inkPixels(cell) > 0, `${geometry.id} exported outline ${codepointLabel(cp)} is empty`);
    const top = inkPixels(cell.subarray(0, geometry.atlas.cellW));
    const bottom = inkPixels(cell.subarray((geometry.atlas.cellH - 1) * geometry.atlas.cellW));
    assert(top === 0 && bottom === 0, `${geometry.id} ${codepointLabel(cp)} touches a vertical boundary (top=${top}, bottom=${bottom}); possible clipping`);
  }

  const criticalPairs = CRITICAL_PAIRS.map(([a, b]) => {
    const different = !sameBytes(cellFor(geometry, a), cellFor(geometry, b));
    assert(different, `${geometry.id} critical pair ${codepointLabel(a)} / ${codepointLabel(b)} is pixel-identical`);
    return { pair: [formatCodepoint(a), formatCodepoint(b)], different };
  });
  const stockComparisons = STOCK_COMPARISON_CODEPOINTS.map((cp) => {
    const stockCell = cellFor(stockGeometry, cp);
    const different = !sameBytes(cellFor(geometry, cp), stockCell);
    assert(different, `${geometry.id} representative ${codepointLabel(cp)} is pixel-identical to stock`);
    return { codepoint: formatCodepoint(cp), stockPresent: stockCell !== null, different };
  });
  return { criticalPairs, stockComparisons };
}

function inspectGeometry(geometry, manifest, stockGeometry) {
  const expectedCols = Math.floor((PAGE_WIDTH - 2 * PAD) / geometry.cellW);
  const expectedRows = Math.floor((PAGE_HEIGHT - 2 * PAD) / (geometry.cellH + geometry.cellHBonus));
  assert(geometry.cols === expectedCols && geometry.rows === expectedRows, `${geometry.id} has wrong page geometry`);
  assert(geometry.width === PAGE_WIDTH && geometry.height === PAGE_HEIGHT && geometry.pad === PAD, `${geometry.id} canvas is not fixed ${PAGE_WIDTH}×${PAGE_HEIGHT}, PAD=${PAD}`);
  assert(geometry.capacity === geometry.cols * geometry.rows, `${geometry.id} capacity mismatch`);
  if (geometry.kind === 'stock') {
    assert(geometry.atlas.rank(STOCK_RUBLE_CP) < 0, `${geometry.id} stock atlas no longer lacks ₽`);
    assert(geometry.expectedDroppedCodepoints.length === 1 && geometry.expectedDroppedCodepoints[0] === STOCK_RUBLE_CP, `${geometry.id} drop exception must contain only U+20BD`);
  } else {
    assert(geometry.expectedDroppedCodepoints.length === 0, `${geometry.id} eval atlas may not drop any codepoint`);
  }
  const manifestAtlas = geometry.kind === 'eval'
    ? manifest.atlases.find((entry) => entry.id === geometry.id)
    : null;
  const evalChecks = geometry.kind === 'eval'
    ? inspectEvalGlyphs(geometry, manifest, manifestAtlas, stockGeometry)
    : { criticalPairs: [], stockComparisons: [] };
  const glyphProvenance = requiredProvenance(geometry, manifest, manifestAtlas);
  return {
    id: geometry.id,
    kind: geometry.kind,
    source: geometry.source,
    fontPx: geometry.fontPx ?? null,
    cellW: geometry.cellW,
    cellH: geometry.cellH,
    cellHBonus: geometry.cellHBonus,
    cellPitchH: geometry.cellPitchH,
    ascent: geometry.ascent,
    descent: geometry.descent,
    cols: geometry.cols,
    rows: geometry.rows,
    capacity: geometry.capacity,
    width: geometry.width,
    height: geometry.height,
    glyphCount: geometry.glyphCount,
    stockRubleAbsent: geometry.kind === 'stock' ? true : null,
    expectedDroppedCodepoints: geometry.expectedDroppedCodepoints.map(formatCodepoint),
    glyphProvenance,
    ...evalChecks,
  };
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function pngCrc(bytes, start, end) {
  let crc = 0xffffffff;
  for (let i = start; i < end; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function inspectPng(bytes, id) {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  assert(bytes.length > 8 && signature.every((value, i) => bytes[i] === value), `${id} sample has an invalid PNG signature`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let index = 0;
  let ihdr = null;
  let idatBytes = 0;
  let ended = false;
  while (offset < bytes.length) {
    assert(offset + 12 <= bytes.length, `${id} PNG chunk header is truncated`);
    const length = view.getUint32(offset, false);
    const typeAt = offset + 4;
    const dataAt = offset + 8;
    const next = dataAt + length + 4;
    assert(next <= bytes.length, `${id} PNG chunk ${index} is truncated`);
    const type = String.fromCharCode(bytes[typeAt], bytes[typeAt + 1], bytes[typeAt + 2], bytes[typeAt + 3]);
    assert(view.getUint32(dataAt + length, false) === pngCrc(bytes, typeAt, dataAt + length), `${id} PNG ${type} CRC mismatch`);
    if (index === 0) assert(type === 'IHDR' && length === 13, `${id} PNG does not start with IHDR`);
    if (type === 'IHDR') {
      assert(ihdr === null, `${id} PNG has duplicate IHDR`);
      ihdr = {
        width: view.getUint32(dataAt, false),
        height: view.getUint32(dataAt + 4, false),
        bitDepth: bytes[dataAt + 8],
        colorType: bytes[dataAt + 9],
        compression: bytes[dataAt + 10],
        filter: bytes[dataAt + 11],
        interlace: bytes[dataAt + 12],
      };
    } else if (type === 'IDAT') idatBytes += length;
    if (type === 'IEND') {
      assert(length === 0 && next === bytes.length, `${id} PNG IEND is invalid or followed by data`);
      ended = true;
    } else assert(!ended, `${id} PNG has a chunk after IEND`);
    offset = next;
    index++;
  }
  assert(ended && ihdr && idatBytes > 0, `${id} PNG lacks IHDR, IDAT, or IEND`);
  assert(ihdr.width === PAGE_WIDTH && ihdr.height === PAGE_HEIGHT, `${id} PNG is ${ihdr.width}×${ihdr.height}, expected ${PAGE_WIDTH}×${PAGE_HEIGHT}`);
  assert([1, 2, 4, 8].includes(ihdr.bitDepth) && (ihdr.colorType === 0 || ihdr.colorType === 3), `${id} PNG is not a supported grayscale/indexed-gray image`);
  assert(ihdr.compression === 0 && ihdr.filter === 0 && ihdr.interlace === 0, `${id} PNG has unsupported encoding flags`);
  return { ...ihdr, byteLength: bytes.length, sha256: sha256(bytes) };
}

function expectedRubleDrops() {
  return Array.from(SAMPLE_TEXT).filter((ch) => ch.codePointAt(0) === STOCK_RUBLE_CP).length;
}

function assertSampleDrops(page, geometry) {
  const rubles = expectedRubleDrops();
  if (geometry.kind === 'stock') {
    assert(page.droppedChars === rubles, `${geometry.id} sample dropped ${page.droppedChars} chars; expected exactly ${rubles} occurrences of U+20BD`);
    assert(page.droppedCodepoints.size === 1 && page.droppedCodepoints.get(STOCK_RUBLE_CP) === rubles, `${geometry.id} sample drop histogram must contain only U+20BD`);
    assert(page.expectedDroppedCodepoints.length === 1 && page.expectedDroppedCodepoints[0] === STOCK_RUBLE_CP, `${geometry.id} expected drop telemetry is wrong`);
  } else {
    assert(page.droppedChars === 0 && page.droppedCodepoints.size === 0, `${geometry.id} eval sample has dropped glyphs: ${[...page.droppedCodepoints.keys()].map(formatCodepoint).join(', ')}`);
  }
}

async function renderSample(geometry) {
  const pages = await renderText(SAMPLE_TEXT, geometry);
  assert(pages.length === 1, `${geometry.id} sample produced ${pages.length} pages; the control sample must be one identical-source page`);
  const page = pages[0];
  assert(page.width === PAGE_WIDTH && page.height === PAGE_HEIGHT, `${geometry.id} renderer shrank or resized the sample`);
  assertSampleDrops(page, geometry);
  return page;
}

async function createSample(geometry) {
  const page = await renderSample(geometry);
  const png = inspectPng(page.png, geometry.id);
  const path = samplePath(geometry.id);
  writeFileSync(path, page.png);
  return {
    file: relative(PATHS.root, path).replaceAll('\\', '/'),
    ...png,
    sourceSha256: sha256(Buffer.from(SAMPLE_TEXT)),
    sourceCodepoints: Array.from(SAMPLE_TEXT).length,
    renderedRows: page.rows,
    droppedChars: page.droppedChars,
    droppedCodepoints: Object.fromEntries([...page.droppedCodepoints].map(([cp, count]) => [formatCodepoint(cp), count])),
    expectedDroppedCodepoints: page.expectedDroppedCodepoints.map(formatCodepoint),
  };
}

function fullPageText(geometry, pageCount) {
  const alphabet = BENCHMARK_ALPHABET.filter((ch) => {
    const rank = geometry.atlas.rank(ch.codePointAt(0));
    return rank >= 0 && geometry.atlas.wideFlags[rank] === 0;
  });
  assert(alphabet.length >= 16, `${geometry.id} benchmark alphabet is too small`);
  const pages = [];
  let cursor = 0;
  for (let page = 0; page < pageCount; page++) {
    const rows = [];
    for (let row = 0; row < geometry.rows; row++) {
      let line = '';
      for (let col = 0; col < geometry.cols; col++) {
        line += alphabet[cursor % alphabet.length];
        cursor++;
      }
      rows.push(line);
    }
    pages.push(rows.join('\n'));
  }
  return pages.join('\n');
}

async function measure(geometry, pageCount) {
  const text = fullPageText(geometry, pageCount);
  const cpuStart = process.cpuUsage();
  const renderStart = performance.now();
  const rasterPages = rasterizeText(text, geometry);
  const renderMs = performance.now() - renderStart;
  const rasterCpu = cpuMilliseconds(cpuStart);
  assert(rasterPages.length === pageCount, `${geometry.id} benchmark requested ${pageCount} pages but laid out ${rasterPages.length}`);
  let charsRendered = 0;
  let droppedChars = 0;
  for (const page of rasterPages) {
    assert(page.rows === geometry.rows, `${geometry.id} benchmark page is not full: ${page.rows}/${geometry.rows} rows`);
    assert(page.width === PAGE_WIDTH && page.height === PAGE_HEIGHT, `${geometry.id} benchmark page geometry changed`);
    charsRendered += page.charsRendered;
    droppedChars += page.droppedChars;
  }
  assert(charsRendered === geometry.capacity * pageCount, `${geometry.id} benchmark did not fill every cell: ${charsRendered}/${geometry.capacity * pageCount}`);
  assert(droppedChars === 0, `${geometry.id} benchmark alphabet contains dropped glyphs`);

  const pngCpuStart = process.cpuUsage();
  const encodeStart = performance.now();
  let pngBytes = 0;
  for (const page of rasterPages) {
    const encoded = await encodeRasterPage(page);
    const png = inspectPng(encoded.png, `${geometry.id} benchmark`);
    pngBytes += png.byteLength;
  }
  const pngEncodeMs = performance.now() - encodeStart;
  const pngCpu = cpuMilliseconds(pngCpuStart);
  return {
    pages: pageCount,
    fullPages: true,
    charsRendered,
    droppedChars,
    renderMs: rounded(renderMs),
    renderCpu: rasterCpu,
    pngEncodeMs: rounded(pngEncodeMs),
    pngCpu,
    totalMs: rounded(renderMs + pngEncodeMs),
    pngBytes,
    averagePageMs: rounded((renderMs + pngEncodeMs) / pageCount),
  };
}

function validateTimings(record) {
  assert(record.timings?.runs?.length === PREFLIGHT_CONFIG.benchmarkPageCounts.length, `${record.id} preflight has no complete 1/3/10-page timings`);
  for (let i = 0; i < PREFLIGHT_CONFIG.benchmarkPageCounts.length; i++) {
    const timing = record.timings.runs[i];
    const pages = PREFLIGHT_CONFIG.benchmarkPageCounts[i];
    assert(timing.pages === pages && timing.fullPages === true, `${record.id} timing ${i} has wrong page count`);
    assert(timing.charsRendered === record.capacity * pages && timing.droppedChars === 0, `${record.id} timing ${pages} was not a full-page run`);
    for (const field of ['renderMs', 'pngEncodeMs', 'totalMs', 'averagePageMs']) {
      assert(Number.isFinite(timing[field]) && timing[field] >= 0, `${record.id} timing ${pages} has invalid ${field}`);
    }
    assert(Number.isInteger(timing.pngBytes) && timing.pngBytes > 0, `${record.id} timing ${pages} has invalid PNG byte count`);
  }
}

function validateRecordedGeometry(record, geometry) {
  for (const field of ['cellW', 'cellH', 'cellHBonus', 'cellPitchH', 'cols', 'rows', 'capacity', 'glyphCount']) {
    assert(record[field] === geometry[field], `${geometry.id} preflight ${field}=${record[field]} differs from current ${geometry[field]}`);
  }
  validateTimings(record);
}

async function validateSample(record, geometry) {
  const path = samplePath(geometry.id);
  assert(existsSync(path), `${geometry.id} sample is missing: ${path}`);
  const bytes = readFileSync(path);
  const png = inspectPng(bytes, geometry.id);
  assert(record.sample?.sha256 === png.sha256, `${geometry.id} sample hash differs from preflight.json`);
  const rendered = await renderSample(geometry);
  const renderedPng = inspectPng(rendered.png, `${geometry.id} in-memory validation`);
  assert(renderedPng.sha256 === png.sha256, `${geometry.id} stored sample is not byte-identical to a fresh deterministic render`);
  assert(record.sample.droppedChars === rendered.droppedChars, `${geometry.id} recorded sample drop count differs from a fresh render`);
  return rendered;
}

function printTable(records) {
  console.log('id  font       cell    bonus  cols  rows  capacity  glyphs  sampleDrop  render 1/3/10 ms       PNG 1/3/10 ms');
  for (const record of records) {
    const renders = record.timings.runs.map((run) => run.renderMs.toFixed(1)).join('/');
    const encodes = record.timings.runs.map((run) => run.pngEncodeMs.toFixed(1)).join('/');
    console.log([
      record.id.padEnd(3),
      String(record.fontPx ?? 'stock').padEnd(9),
      `${record.cellW}×${record.cellH}`.padEnd(7),
      String(record.cellHBonus).padEnd(6),
      String(record.cols).padStart(4),
      String(record.rows).padStart(5),
      String(record.capacity).padStart(9),
      String(record.glyphCount).padStart(7),
      String(record.sample.droppedChars).padStart(10),
      renders.padEnd(22),
      encodes,
    ].join(' '));
  }
}

async function generatePreflight() {
  mkdirSync(PATHS.samples, { recursive: true });
  const manifest = readManifest();
  const geometries = await loadAllGeometries();
  const stockGeometry = geometries[0];
  const records = [];
  for (const geometry of geometries) {
    const record = inspectGeometry(geometry, manifest, stockGeometry);
    record.sample = await createSample(geometry);
    const runs = [];
    for (const pages of PREFLIGHT_CONFIG.benchmarkPageCounts) runs.push(await measure(geometry, pages));
    record.timings = { pageCounts: [...PREFLIGHT_CONFIG.benchmarkPageCounts], runs };
    records.push(record);
    const provenance = geometry.kind === 'stock'
      ? 'stock atlas; required non-₽ glyphs nonempty; U+20BD absence confirmed'
      : `JetBrains Mono ${geometry.fontPx}px; SHA256 ${manifest.font.sha256.slice(0, 12)}…; cmap ${manifest.font.cmap.selectedFormat}; primary-only; required glyphs nonempty`;
    console.log(`${geometry.id} provenance: ${provenance}`);
    if (geometry.kind === 'stock') console.log(`${geometry.id} expected sample drop: U+20BD ×${record.sample.droppedChars}; no replacement glyph emitted`);
  }
  const output = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    config: PREFLIGHT_CONFIG,
    sampleSource: {
      sha256: sha256(Buffer.from(SAMPLE_TEXT)),
      codepoints: Array.from(SAMPLE_TEXT).length,
      rubleOccurrences: expectedRubleDrops(),
      identicalForAllGeometries: true,
    },
    font: manifest.font,
    coverageRanges: manifest.ranges,
    geometries: records,
  };
  writeFileSync(PATHS.preflight, `${JSON.stringify(output, null, 2)}\n`);
  printTable(records);
  console.log(`Wrote ${PATHS.preflight} and six fixed-canvas samples.`);
}

function readExistingPreflight() {
  if (!existsSync(PATHS.preflight)) fail(`missing ${PATHS.preflight}; run the default preflight mode first`);
  const output = JSON.parse(readFileSync(PATHS.preflight, 'utf8'));
  assert(output.schemaVersion === 1 && output.geometries?.length === GEOMETRY_CONFIGS.length, 'preflight.json has wrong schema or geometry count');
  assert(output.sampleSource?.sha256 === sha256(Buffer.from(SAMPLE_TEXT)), 'sample source differs from preflight.json');
  assert(output.sampleSource?.identicalForAllGeometries === true, 'preflight does not prove an identical sample source');
  return output;
}

async function validatePreflight() {
  const output = readExistingPreflight();
  const manifest = readManifest();
  assert(output.font?.sha256 === manifest.font.sha256, 'preflight font digest differs from atlas manifest');
  const geometries = await loadAllGeometries();
  const stockGeometry = geometries[0];
  const records = [];
  for (const geometry of geometries) {
    const previous = output.geometries.find((record) => record.id === geometry.id);
    assert(previous, `preflight.json lacks ${geometry.id}`);
    const current = inspectGeometry(geometry, manifest, stockGeometry);
    validateRecordedGeometry(previous, geometry);
    await validateSample(previous, geometry);
    records.push({ ...current, sample: previous.sample, timings: previous.timings });
  }
  printTable(records);
  console.log('Validation passed: six 1568×728 PNGs, deterministic sample renders, primary provenance, required glyphs, critical pairs, stock ₽ policy, clipping checks, geometry, and recorded timings.');
}

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log('Usage: node eval/cyrillic-gemini4/preflight.mjs [generate|validate]\n\ngenerate (default): check atlases, write six sample PNGs, benchmark 1/3/10 full pages, and write preflight.json.\nvalidate: read-only; never invokes the atlas generator or writes artifacts.');
} else if (args.length > 1 || !['generate', 'validate'].includes(args[0] ?? 'generate')) {
  fail(`unknown arguments: ${args.join(' ')}; use --help`);
} else if ((args[0] ?? 'generate') === 'validate') {
  await validatePreflight();
} else {
  await generatePreflight();
}
