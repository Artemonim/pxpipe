import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { GlobalFonts, createCanvas } from '@napi-rs/canvas';
import {
  ATLAS_CONFIGS,
  CODEPOINT_RANGES,
  CRITICAL_PAIRS,
  FONT_PATH,
  PATHS,
  PROBE_CHARACTERS,
  REQUIRED_CODEPOINTS,
  REQUIRED_NONSPACE_CODEPOINTS,
  ROOT,
  STOCK_COMPARISON_CODEPOINTS,
  codepointLabel,
  formatCodepoint,
} from './config.mjs';
import { TrueTypeFont } from './ttf-provenance.mjs';

const GENERATOR_CONFIG = Object.freeze({
  fontPath: FONT_PATH,
  outputDirectory: PATHS.atlases,
  atlasConfigs: ATLAS_CONFIGS,
  ranges: CODEPOINT_RANGES,
  probeCharacters: PROBE_CHARACTERS,
  advanceTolerancePx: 0.051,
  proofMarginPx: 8,
});

function fail(message) {
  throw new Error(`[gen-eval-atlases] ${message}`);
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function sameBytes(a, b) {
  if (a === null || b === null || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function nonzeroCount(bytes) {
  let count = 0;
  for (const value of bytes) if (value !== 0) count++;
  return count;
}

function encodeU32(values) {
  const bytes = new Uint8Array(values.length * 4);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < values.length; i++) view.setUint32(i * 4, values[i], true);
  return Buffer.from(bytes).toString('base64');
}

function coverageFromAtlas(atlas, cp) {
  const rank = atlas.atlasGrayRank(cp);
  if (rank < 0) return null;
  const width = atlas.ATLAS_GRAY_WIDE_FLAGS[rank] === 1
    ? atlas.ATLAS_GRAY_CELL_W * 2
    : atlas.ATLAS_GRAY_CELL_W;
  const offset = atlas.ATLAS_GRAY_OFFSETS[rank];
  const length = width * atlas.ATLAS_GRAY_CELL_H;
  return atlas.ATLAS_GRAY_PIXELS.slice(offset, offset + length);
}

function enumerateCoverage(font) {
  const selected = new Map();
  const ranges = [];
  for (const range of CODEPOINT_RANGES) {
    const report = {
      name: range.name,
      first: formatCodepoint(range.lo),
      last: formatCodepoint(range.hi),
      requested: range.hi - range.lo + 1,
      covered: 0,
      blank: 0,
      notMapped: [],
      noContours: [],
      defaultIgnorable: [],
    };
    for (let cp = range.lo; cp <= range.hi; cp++) {
      const glyphId = font.glyphId(cp);
      if (glyphId === 0) {
        report.notMapped.push(formatCodepoint(cp));
        continue;
      }
      const outline = font.glyphInfo(glyphId);
      const ch = String.fromCodePoint(cp);
      if (/^\p{Default_Ignorable_Code_Point}$/u.test(ch)) {
        report.defaultIgnorable.push(formatCodepoint(cp));
        continue;
      }
      if (outline.contourCount === 0 && !/^\s$/u.test(ch)) {
        report.noContours.push(formatCodepoint(cp));
        continue;
      }
      if (outline.contourCount === 0) report.blank++;
      selected.set(cp, { cp, glyphId, outline });
      report.covered++;
    }
    ranges.push(report);
  }

  const missing = [];
  const empty = [];
  for (const cp of REQUIRED_NONSPACE_CODEPOINTS) {
    const glyphId = font.glyphId(cp);
    if (glyphId <= 0 || !selected.has(cp)) {
      missing.push(codepointLabel(cp));
      continue;
    }
    const outline = font.glyphInfo(glyphId);
    if (outline.contourCount <= 0) empty.push(codepointLabel(cp));
  }
  if (missing.length > 0 || empty.length > 0) {
    fail(`primary font provenance failed; missing=${missing.join(', ') || 'none'}; empty=${empty.join(', ') || 'none'}`);
  }
  return { selected, ranges };
}

function registerPrimaryFont(fontBytes, digest) {
  const family = `PxpipeEvalJBM_${digest.slice(0, 24)}`;
  if (GlobalFonts.has(family)) fail(`synthetic font family collision: ${family}`);
  const key = GlobalFonts.register(fontBytes, family);
  if (key === null || !GlobalFonts.has(family)) fail(`could not register ${FONT_PATH} as ${family}`);
  return { family, typefaceId: key.typefaceId };
}

function contextFor(fontPx, family, width = 64, height = 64) {
  const context = createCanvas(width, height).getContext('2d');
  context.font = `${fontPx}px "${family}"`;
  context.textBaseline = 'alphabetic';
  context.textAlign = 'left';
  context.fillStyle = '#fff';
  return context;
}

function measureGeometry(font, fontPx, family, selected) {
  const probe = contextFor(fontPx, family);
  const probeCharacters = Object.freeze(Array.from(new Set([
    ...PROBE_CHARACTERS,
    ...[...selected.values()]
      .filter((entry) => entry.outline.contourCount > 0)
      .map((entry) => String.fromCodePoint(entry.cp)),
  ])));
  let baseW = 0;
  let maxAscent = 0;
  let maxDescent = 0;
  let maxAscentCharacter = '';
  let maxDescentCharacter = '';
  const measurements = [];
  for (const ch of probeCharacters) {
    const cp = ch.codePointAt(0);
    const gid = font.glyphId(cp);
    if (gid <= 0 || font.glyphInfo(gid).contourCount <= 0) fail(`probe ${codepointLabel(cp)} is not a nonempty primary glyph`);
    const metric = probe.measureText(ch);
    const values = [metric.width, metric.actualBoundingBoxAscent, metric.actualBoundingBoxDescent];
    if (values.some((value) => !Number.isFinite(value))) fail(`non-finite canvas measurement for ${codepointLabel(cp)}`);
    baseW = Math.max(baseW, metric.width);
    if (metric.actualBoundingBoxAscent > maxAscent) {
      maxAscent = metric.actualBoundingBoxAscent;
      maxAscentCharacter = ch;
    }
    if (metric.actualBoundingBoxDescent > maxDescent) {
      maxDescent = metric.actualBoundingBoxDescent;
      maxDescentCharacter = ch;
    }
    measurements.push({ cp, width: metric.width });
  }
  let cellW = Math.ceil(baseW);
  let ascent = Math.ceil(maxAscent);
  let descent = Math.ceil(maxDescent);
  let cellH = ascent + descent;
  let drawX = 0;
  if (cellW <= 0 || ascent <= 0 || cellH <= ascent) fail(`invalid initial geometry ${cellW}×${cellH}, ascent=${ascent}, descent=${descent}`);

  const margin = GENERATOR_CONFIG.proofMarginPx;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const ch of probeCharacters) {
    const canvas = createCanvas(cellW + margin * 2, cellH + margin * 2);
    const ctx = contextFor(fontPx, family, cellW + margin * 2, cellH + margin * 2);
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#fff';
    ctx.fillText(ch, margin, margin + ascent);
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let found = false;
    for (let p = 0; p < canvas.width * canvas.height; p++) {
      if (data[p * 4] === 0) continue;
      found = true;
      const x = (p % canvas.width) - margin;
      const y = Math.floor(p / canvas.width) - margin;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
    if (!found) fail(`empty proof raster for probe ${codepointLabel(ch.codePointAt(0))}`);
  }

  const proofInkBoundsBeforeAdjustment = { minX, maxX, minY, maxY };
  if (minX < 0) {
    drawX = -minX;
    cellW += drawX;
  }
  if (maxX + drawX >= cellW) cellW = maxX + drawX + 1;
  if (minY <= 0) {
    const extra = 1 - minY;
    ascent += extra;
    cellH += extra;
    maxY += extra;
  }
  if (maxY >= cellH - 1) {
    const extra = maxY - (cellH - 1) + 1;
    descent += extra;
    cellH += extra;
  }
  if (![cellW, cellH, ascent, descent, drawX].every(Number.isInteger)) fail('non-integer final cell geometry');
  return {
    cellW,
    cellH,
    ascent,
    descent,
    drawX,
    probe: {
      characters: probeCharacters.join(''),
      characterCount: probeCharacters.length,
      includesEveryExportedOutline: true,
      measuredMaxAdvancePx: baseW,
      measuredMaxAscentPx: maxAscent,
      measuredMaxAscentCharacter: maxAscentCharacter,
      measuredMaxDescentPx: maxDescent,
      measuredMaxDescentCharacter: maxDescentCharacter,
      proofInkBoundsBeforeAdjustment,
    },
    measurements,
  };
}

function rasterizeGlyph(ch, fontPx, family, geometry) {
  const canvas = createCanvas(geometry.cellW, geometry.cellH);
  const ctx = contextFor(fontPx, family, geometry.cellW, geometry.cellH);
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, geometry.cellW, geometry.cellH);
  ctx.fillStyle = '#fff';
  ctx.fillText(ch, geometry.drawX, geometry.ascent);
  const image = ctx.getImageData(0, 0, geometry.cellW, geometry.cellH).data;
  const coverage = new Uint8Array(geometry.cellW * geometry.cellH);
  for (let p = 0; p < coverage.length; p++) coverage[p] = image[p * 4];
  return coverage;
}

function assertMetricsFit(ctx, font, entry, fontPx, geometry) {
  const { cp, glyphId } = entry;
  const metric = ctx.measureText(String.fromCodePoint(cp));
  const expectedAdvance = font.advanceWidth(glyphId) * fontPx / font.unitsPerEm;
  if (Math.abs(metric.width - expectedAdvance) > GENERATOR_CONFIG.advanceTolerancePx) {
    fail(`${codepointLabel(cp)} advance ${metric.width} does not match primary TTF ${expectedAdvance}; possible font fallback`);
  }
  const left = geometry.drawX - metric.actualBoundingBoxLeft;
  const right = geometry.drawX + metric.actualBoundingBoxRight;
  const top = geometry.ascent - metric.actualBoundingBoxAscent;
  const bottom = geometry.ascent + metric.actualBoundingBoxDescent;
  if (left < -0.01 || right > geometry.cellW + 0.01 || top < -0.01 || bottom > geometry.cellH + 0.01) {
    fail(`${codepointLabel(cp)} does not fit ${geometry.cellW}×${geometry.cellH}; ink box left=${left}, right=${right}, top=${top}, bottom=${bottom}`);
  }
  return { expectedAdvancePx: expectedAdvance, measuredAdvancePx: metric.width };
}

function assertVerticalBoundaryClear(cp, coverage, geometry, id) {
  const top = nonzeroCount(coverage.subarray(0, geometry.cellW));
  const bottom = nonzeroCount(coverage.subarray((geometry.cellH - 1) * geometry.cellW));
  if (top !== 0 || bottom !== 0) {
    fail(`${id} ${codepointLabel(cp)} has ink on a vertical boundary (top=${top}, bottom=${bottom}); cell=${geometry.cellW}×${geometry.cellH}, baseline=${geometry.ascent}`);
  }
}

function assertProofMatchesCell(ch, fontPx, family, geometry, cell) {
  const margin = GENERATOR_CONFIG.proofMarginPx;
  const width = geometry.cellW + margin * 2;
  const height = geometry.cellH + margin * 2;
  const canvas = createCanvas(width, height);
  const ctx = contextFor(fontPx, family, width, height);
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#fff';
  ctx.fillText(ch, margin + geometry.drawX, margin + geometry.ascent);
  const image = ctx.getImageData(0, 0, width, height).data;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const value = image[(y * width + x) * 4];
      const cellX = x - margin;
      const cellY = y - margin;
      if (cellX < 0 || cellX >= geometry.cellW || cellY < 0 || cellY >= geometry.cellH) {
        if (value !== 0) fail(`proof raster outside cell for ${codepointLabel(ch.codePointAt(0))} at ${cellX},${cellY}`);
      } else if (cell[cellY * geometry.cellW + cellX] !== value) {
        fail(`proof/cell raster mismatch for ${codepointLabel(ch.codePointAt(0))} at ${cellX},${cellY}`);
      }
    }
  }
}

function rasterizeAtlas(font, config, family, selected) {
  const geometry = measureGeometry(font, config.fontPx, family, selected);
  const measureCtx = contextFor(config.fontPx, family);
  const cells = new Map();
  const advances = new Map();
  for (const entry of selected.values()) {
    advances.set(entry.cp, assertMetricsFit(measureCtx, font, entry, config.fontPx, geometry));
    const cell = rasterizeGlyph(String.fromCodePoint(entry.cp), config.fontPx, family, geometry);
    if (entry.outline.contourCount > 0 && nonzeroCount(cell) === 0) {
      fail(`post-raster assert: ${codepointLabel(entry.cp)} has contours in the TTF but an empty cell`);
    }
    if (entry.outline.contourCount > 0) assertVerticalBoundaryClear(entry.cp, cell, geometry, config.id);
    cells.set(entry.cp, cell);
  }
  for (const cp of REQUIRED_NONSPACE_CODEPOINTS) {
    if (!cells.has(cp) || nonzeroCount(cells.get(cp)) === 0) fail(`post-raster required glyph is empty: ${codepointLabel(cp)}`);
  }
  for (const cp of new Set([...REQUIRED_NONSPACE_CODEPOINTS, ...PROBE_CHARACTERS.map((ch) => ch.codePointAt(0))])) {
    assertProofMatchesCell(String.fromCodePoint(cp), config.fontPx, family, geometry, cells.get(cp));
  }
  return { geometry, cells, advances };
}

function makeAtlasModule(config, fontDigest, family, font, geometry, cells) {
  const codepoints = [...cells.keys()];
  const offsets = new Uint32Array(codepoints.length);
  const wideFlags = new Uint8Array(codepoints.length);
  const chunks = [];
  let total = 0;
  for (let i = 0; i < codepoints.length; i++) {
    offsets[i] = total;
    const cell = cells.get(codepoints[i]);
    chunks.push(cell);
    total += cell.length;
  }
  const pixels = new Uint8Array(total);
  let offset = 0;
  for (const cell of chunks) {
    pixels.set(cell, offset);
    offset += cell.length;
  }
  const metadata = {
    id: config.id,
    fontPx: config.fontPx,
    fontPath: relative(ROOT, FONT_PATH).replaceAll('\\', '/'),
    fontSha256: fontDigest,
    syntheticFamily: family,
    unitsPerEm: font.unitsPerEm,
    cmapFormat: font.cmap.format,
    primaryOnly: true,
    fallbackRegistered: false,
    cellW: geometry.cellW,
    cellH: geometry.cellH,
    ascent: geometry.ascent,
    descent: geometry.descent,
    drawX: geometry.drawX,
    glyphCount: codepoints.length,
  };
  const source = `// AUTO-GENERATED by eval/cyrillic-gemini4/gen-eval-atlases.mjs — DO NOT EDIT.
// Primary-only JetBrains Mono grayscale eval atlas ${config.id}; no fallback font.

export const ATLAS_GRAY_CELL_W = ${geometry.cellW};
export const ATLAS_GRAY_CELL_H = ${geometry.cellH};
export const ATLAS_GRAY_ASCENT = ${geometry.ascent};
export const ATLAS_GRAY_DESCENT = ${geometry.descent};
export const ATLAS_GRAY_DRAW_X = ${geometry.drawX};
export const ATLAS_GRAY_FONT_PX = ${config.fontPx};
export const ATLAS_GRAY_META = Object.freeze(${JSON.stringify(metadata, null, 2)});

const CODEPOINTS_B64 = ${JSON.stringify(encodeU32(codepoints))};
const OFFSETS_B64 = ${JSON.stringify(encodeU32(offsets))};
const WIDE_FLAGS_B64 = ${JSON.stringify(Buffer.from(wideFlags).toString('base64'))};
const PIXELS_B64 = ${JSON.stringify(Buffer.from(pixels).toString('base64'))};

function decodeB64(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function decodeU32(value) {
  const bytes = decodeB64(value);
  const view = new DataView(bytes.buffer);
  const out = new Uint32Array(bytes.byteLength / 4);
  for (let i = 0; i < out.length; i++) out[i] = view.getUint32(i * 4, true);
  return out;
}

export const ATLAS_GRAY_CODEPOINTS = decodeU32(CODEPOINTS_B64);
export const ATLAS_GRAY_OFFSETS = decodeU32(OFFSETS_B64);
export const ATLAS_GRAY_WIDE_FLAGS = decodeB64(WIDE_FLAGS_B64);
export const ATLAS_GRAY_PIXELS = decodeB64(PIXELS_B64);
export const ATLAS_GRAY_NUM_GLYPHS = ATLAS_GRAY_CODEPOINTS.length;

export function atlasGrayRank(codepoint) {
  let lo = 0;
  let hi = ATLAS_GRAY_CODEPOINTS.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const value = ATLAS_GRAY_CODEPOINTS[mid];
    if (value === codepoint) return mid;
    if (value < codepoint) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}
`;
  return { source, metadata, pixels };
}

async function main() {
  mkdirSync(PATHS.atlases, { recursive: true });
  const fontBytes = readFileSync(FONT_PATH);
  const fontDigest = sha256(fontBytes);
  const font = new TrueTypeFont(fontBytes);
  const { selected, ranges } = enumerateCoverage(font);
  const { family, typefaceId } = registerPrimaryFont(fontBytes, fontDigest);
  const stock = await import(pathToFileURL(join(ROOT, 'dist', 'core', 'atlas-gray.js')).href);
  if (stock.atlasGrayRank(0x20bd) >= 0) fail('stock atlas unexpectedly contains ₽; the approved G0/G1 missing-ruble exception no longer applies');

  const requiredProvenance = REQUIRED_NONSPACE_CODEPOINTS.map((cp) => {
    const glyphId = font.glyphId(cp);
    const outline = font.glyphInfo(glyphId);
    if (glyphId <= 0 || outline.contourCount <= 0) fail(`required primary provenance failed for ${codepointLabel(cp)}`);
    return {
      codepoint: formatCodepoint(cp),
      character: String.fromCodePoint(cp),
      glyphId,
      kind: outline.kind,
      contourCount: outline.contourCount,
      componentGlyphIds: outline.componentGlyphIds,
      advanceUnits: font.advanceWidth(glyphId),
      source: 'JetBrainsMono-Regular.ttf cmap/loca/glyf',
    };
  });

  const manifest = {
    schemaVersion: 1,
    generator: 'eval/cyrillic-gemini4/gen-eval-atlases.mjs',
    generatedAt: new Date().toISOString(),
    font: {
      path: relative(ROOT, FONT_PATH).replaceAll('\\', '/'),
      sha256: fontDigest,
      byteLength: fontBytes.length,
      unitsPerEm: font.unitsPerEm,
      numGlyphs: font.numGlyphs,
      cmap: {
        selectedFormat: font.cmap.format,
        formatsSeen: font.cmap.formatsSeen,
        platformId: font.cmap.platformId,
        encodingId: font.cmap.encodingId,
      },
      syntheticFamily: family,
      typefaceId,
      primaryOnly: true,
      fallbackRegistered: false,
    },
    ranges,
    requiredGlyphs: requiredProvenance,
    requiredRuble: formatCodepoint(0x20bd),
    stockRublePresent: false,
    atlases: [],
  };

  for (const config of ATLAS_CONFIGS) {
    const { geometry, cells, advances } = rasterizeAtlas(font, config, family, selected);
    const pairChecks = CRITICAL_PAIRS.map(([a, b]) => {
      const different = !sameBytes(cells.get(a), cells.get(b));
      if (!different) fail(`critical pair is pixel-identical at ${config.id}: ${codepointLabel(a)} / ${codepointLabel(b)}`);
      return { pair: [formatCodepoint(a), formatCodepoint(b)], different };
    });
    const stockComparisons = STOCK_COMPARISON_CODEPOINTS.map((cp) => {
      const stockCell = coverageFromAtlas(stock, cp);
      const different = !sameBytes(cells.get(cp), stockCell);
      if (!different) fail(`${config.id} ${codepointLabel(cp)} is pixel-identical to stock atlas-gray`);
      return {
        codepoint: formatCodepoint(cp),
        stockPresent: stockCell !== null,
        evalInkPixels: nonzeroCount(cells.get(cp)),
        stockInkPixels: stockCell === null ? 0 : nonzeroCount(stockCell),
        different,
      };
    });
    const { source, metadata, pixels } = makeAtlasModule(config, fontDigest, family, font, geometry, cells);
    const outputPath = join(PATHS.atlases, config.file);
    writeFileSync(outputPath, source);
    manifest.atlases.push({
      ...metadata,
      file: `atlases/${config.file}`,
      moduleSha256: sha256(Buffer.from(source)),
      coverageBytes: pixels.length,
      geometryProbe: geometry.probe,
      requiredRaster: REQUIRED_NONSPACE_CODEPOINTS.map((cp) => ({
        codepoint: formatCodepoint(cp),
        inkPixels: nonzeroCount(cells.get(cp)),
        ...advances.get(cp),
      })),
      criticalPairs: pairChecks,
      stockComparisons,
      postRaster: {
        requiredNonempty: true,
        allOutlineGlyphsNonempty: true,
        verticalBoundariesClear: true,
        requiredProofRastersUnclipped: true,
      },
    });
    console.log(`${config.id}: ${config.fontPx}px, cell=${geometry.cellW}×${geometry.cellH}, baseline=${geometry.ascent}, drawX=${geometry.drawX}, glyphs=${cells.size}, coverage=${pixels.length} bytes`);
  }

  writeFileSync(PATHS.atlasManifest, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`Wrote ${manifest.atlases.length} primary-only atlases and ${PATHS.atlasManifest}`);
}

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log('Usage: node eval/cyrillic-gemini4/gen-eval-atlases.mjs\n\nGenerates G2–G5 grayscale atlases from assets/JetBrainsMono-Regular.ttf.\nRun pnpm run build first so the stock atlas comparison is available.');
} else if (args.length > 0) {
  fail(`unknown arguments: ${args.join(' ')}`);
} else {
  await main();
}
