import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { GlobalFonts, createCanvas } from '@napi-rs/canvas';
import { encodeGrayPng } from '../../../dist/core/png.js';
import { codepointLabel, formatCodepoint } from '../config.mjs';
import { loadGeometry as loadV1Geometry } from '../geometry.mjs';
import { rasterizeText as rasterizeV1Text } from '../renderer.mjs';
import { TrueTypeFont } from '../ttf-provenance.mjs';
import { encodePage } from '../webp.mjs';
import {
  DENSE_CRITICAL_PAIRS,
  DENSE_GEOMETRY_SPECS,
  DENSE_REQUIRED_CODEPOINTS,
  FONT_PATH,
  PAD,
  PAGE_HEIGHT,
  PAGE_WIDTH,
  REFLOW_PAD_CELLS,
  REFLOW_SENTINEL,
  REFLOW_SENTINEL_CP,
  REQUIRED_NONSPACE_CODEPOINTS,
} from './config-v2.mjs';

const TAB_WIDTH = 4;
const PROOF_MARGIN_PX = 8;

const geometryCache = new Map();
let registeredFont = null;

function fail(message, code = 'dense_renderer_error') {
  const error = new Error(`[dense-renderer] ${message}`);
  error.code = code;
  throw error;
}

function assert(condition, message, code = 'dense_renderer_error') {
  if (!condition) fail(message, code);
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function sameBytes(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

function nonzeroCount(bytes) {
  let count = 0;
  for (let index = 0; index < bytes.length; index++) {
    if (bytes[index] !== 0) count++;
  }
  return count;
}

export function normalizeNewlines(text) {
  return String(text).replaceAll('\r\n', '\n').replaceAll('\r', '\n');
}

export function expandTabsInLine(line) {
  if (!line.includes('\t')) return line;
  let output = '';
  let column = 0;
  for (const ch of line) {
    if (ch === '\t') {
      const count = TAB_WIDTH - (column % TAB_WIDTH);
      output += ' '.repeat(count);
      column += count;
    } else {
      output += ch;
      column += 1;
    }
  }
  return output;
}

/**
 * Normalizes line endings and column-aligned tab stops identically to `reflowText`.
 */
export function normalizeForReflowComparison(text) {
  return normalizeNewlines(text).split('\n').map(expandTabsInLine).join('\n');
}

/**
 * Joins hard newlines with the visible reflow sentinel and optional padding spaces.
 * Fails closed with code `sentinel_collision` if the source already contains the sentinel.
 */
export function reflowText(text, options = {}) {
  const sentinel = options.sentinel ?? REFLOW_SENTINEL;
  const padCells = options.padCells ?? REFLOW_PAD_CELLS;
  const trimTrailingSpaces = options.trimTrailingSpaces ?? false;
  assert(typeof sentinel === 'string' && Array.from(sentinel).length === 1, 'sentinel must be a single codepoint');
  assert(Number.isInteger(padCells) && padCells >= 0 && padCells <= 2, 'padCells must be 0..2');
  const normalized = normalizeNewlines(text);
  assert(
    !normalized.includes(sentinel),
    `source already contains reflow sentinel ${JSON.stringify(sentinel)}`,
    'sentinel_collision',
  );
  const lines = normalized.split('\n').map((line) => {
    const expanded = expandTabsInLine(line);
    return trimTrailingSpaces ? expanded.trimEnd() : expanded;
  });
  const pad = ' '.repeat(padCells);
  const separator = `${pad}${sentinel}${pad}`;
  return {
    text: lines.join(separator),
    originalLines: lines.length,
    sentinelCount: Math.max(0, lines.length - 1),
    separator,
  };
}

export function dereflowText(reflowed, options = {}) {
  const sentinel = options.sentinel ?? REFLOW_SENTINEL;
  const padCells = options.padCells ?? REFLOW_PAD_CELLS;
  const pad = ' '.repeat(padCells);
  return String(reflowed).split(`${pad}${sentinel}${pad}`).join('\n');
}

function ensurePrimaryFont() {
  if (registeredFont) return registeredFont;
  const fontBytes = readFileSync(FONT_PATH);
  const digest = sha256(fontBytes);
  const font = new TrueTypeFont(fontBytes);
  const family = `PxpipeV2JBM_${digest.slice(0, 24)}`;
  if (!GlobalFonts.has(family)) {
    const key = GlobalFonts.register(fontBytes, family);
    assert(key !== null && GlobalFonts.has(family), `failed to register primary TTF ${FONT_PATH}`);
  }
  registeredFont = Object.freeze({ font, family, sha256: digest });
  return registeredFont;
}

function makeCanvasContext(fontPx, family, width, height) {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.font = `${fontPx}px "${family}"`;
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  ctx.fillStyle = '#fff';
  return { canvas, ctx };
}

const MANDATORY_PRIMARY_SET = new Set([
  ...REQUIRED_NONSPACE_CODEPOINTS,
  REFLOW_SENTINEL_CP,
]);

/**
 * Builds a primary-only native-pitch JetBrains Mono atlas with overhang-safe sprites.
 * Every mandatory Russian/ASCII/currency/punctuation glyph is strictly asserted present with non-empty contours.
 */
function buildNativePitchGeometry(spec) {
  const { font, family, sha256: fontSha256 } = ensurePrimaryFont();
  const codepoints = [];
  for (const cp of DENSE_REQUIRED_CODEPOINTS) {
    const gid = font.glyphId(cp);
    const ch = String.fromCodePoint(cp);
    if (gid <= 0) {
      if (MANDATORY_PRIMARY_SET.has(cp)) {
        fail(`${spec.id} missing mandatory primary glyph ${codepointLabel(cp)}`, 'missing_mandatory_glyph');
      }
      continue;
    }
    const outline = font.glyphInfo(gid);
    if (outline.contourCount === 0 && !/^\s$/u.test(ch)) {
      if (MANDATORY_PRIMARY_SET.has(cp)) {
        fail(`${spec.id} mandatory glyph ${codepointLabel(cp)} has zero TTF contours`, 'empty_mandatory_glyph');
      }
      continue;
    }
    codepoints.push({ cp, gid, outline });
  }
  codepoints.sort((a, b) => a.cp - b.cp);

  const probeW = 48;
  const probeH = 48;
  const originX = 16;
  const originY = 28;
  const { ctx: probeCtx } = makeCanvasContext(spec.fontPx, family, probeW, probeH);
  const advancePx = probeCtx.measureText('M').width;
  assert(Number.isFinite(advancePx) && advancePx > 0, `${spec.id} invalid advance measurement`);

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  for (const entry of codepoints) {
    const ch = String.fromCodePoint(entry.cp);
    const expectedAdvance = font.advanceWidth(entry.gid) * spec.fontPx / font.unitsPerEm;
    const measuredAdvance = probeCtx.measureText(ch).width;
    assert(
      Math.abs(measuredAdvance - expectedAdvance) <= 0.06,
      `${spec.id} ${codepointLabel(entry.cp)} advance mismatch (${measuredAdvance} vs ${expectedAdvance}); possible silent fallback`,
    );
    if (entry.outline.contourCount === 0) continue;
    probeCtx.fillStyle = '#000';
    probeCtx.fillRect(0, 0, probeW, probeH);
    probeCtx.fillStyle = '#fff';
    probeCtx.fillText(ch, originX, originY);
    const rgba = probeCtx.getImageData(0, 0, probeW, probeH).data;
    let gx0 = Infinity;
    let gx1 = -Infinity;
    let gy0 = Infinity;
    let gy1 = -Infinity;
    for (let y = 0; y < probeH; y++) {
      for (let x = 0; x < probeW; x++) {
        if (rgba[(y * probeW + x) * 4] === 0) continue;
        const rx = x - originX;
        const ry = y - originY;
        if (rx < gx0) gx0 = rx;
        if (rx > gx1) gx1 = rx;
        if (ry < gy0) gy0 = ry;
        if (ry > gy1) gy1 = ry;
      }
    }
    assert(gx0 <= gx1 && gy0 <= gy1, `${spec.id} ${codepointLabel(entry.cp)} produced empty raster despite TTF contours`);
    if (gx0 < minX) minX = gx0;
    if (gx1 > maxX) maxX = gx1;
    if (gy0 < minY) minY = gy0;
    if (gy1 > maxY) maxY = gy1;
  }

  const leftOverhang = Math.max(0, -minX);
  const rightOverhang = Math.max(0, maxX - (spec.cellAdvanceX - 1));
  const spriteW = spec.cellAdvanceX + leftOverhang + rightOverhang;
  const inkH = maxY - minY + 1;
  const baselineY = -minY;
  const spriteH = inkH;
  const cellPitchH = inkH + spec.minVerticalGapPx;

  const cpArray = new Uint32Array(codepoints.length);
  const offsets = new Uint32Array(codepoints.length);
  const pixels = new Uint8Array(codepoints.length * spriteW * spriteH);

  const proofW = spriteW + PROOF_MARGIN_PX * 2;
  const proofH = spriteH + PROOF_MARGIN_PX * 2;
  const { ctx: proofCtx } = makeCanvasContext(spec.fontPx, family, proofW, proofH);

  for (let index = 0; index < codepoints.length; index++) {
    const entry = codepoints[index];
    cpArray[index] = entry.cp;
    const baseOffset = index * spriteW * spriteH;
    offsets[index] = baseOffset;
    if (entry.outline.contourCount === 0) continue;

    proofCtx.fillStyle = '#000';
    proofCtx.fillRect(0, 0, proofW, proofH);
    proofCtx.fillStyle = '#fff';
    proofCtx.fillText(String.fromCodePoint(entry.cp), PROOF_MARGIN_PX + leftOverhang, PROOF_MARGIN_PX + baselineY);
    const data = proofCtx.getImageData(0, 0, proofW, proofH).data;
    let ink = 0;
    for (let y = 0; y < proofH; y++) {
      for (let x = 0; x < proofW; x++) {
        const value = data[(y * proofW + x) * 4];
        const sx = x - PROOF_MARGIN_PX;
        const sy = y - PROOF_MARGIN_PX;
        if (sx < 0 || sx >= spriteW || sy < 0 || sy >= spriteH) {
          assert(value === 0, `${spec.id} glyph ${codepointLabel(entry.cp)} clipped outside ${spriteW}x${spriteH} at (${sx},${sy})`);
        } else {
          pixels[baseOffset + sy * spriteW + sx] = value;
          if (value > 0) ink++;
        }
      }
    }
    assert(ink > 0, `${spec.id} glyph ${codepointLabel(entry.cp)} has zero ink after rasterization`);
  }

  const rank = (cp) => {
    let lo = 0;
    let hi = cpArray.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const val = cpArray[mid];
      if (val === cp) return mid;
      if (val < cp) lo = mid + 1;
      else hi = mid - 1;
    }
    return -1;
  };

  const glyphSlice = (cp) => {
    const r = rank(cp);
    if (r < 0) return null;
    const start = offsets[r];
    return pixels.subarray(start, start + spriteW * spriteH);
  };

  // * Assert every mandatory nonspace codepoint is present and has nonzero ink before pair checks.
  for (const cp of MANDATORY_PRIMARY_SET) {
    const slice = glyphSlice(cp);
    assert(slice !== null && nonzeroCount(slice) > 0, `${spec.id} mandatory glyph ${codepointLabel(cp)} missing or empty`);
  }

  // * Assert both halves of every critical pair exist AND have distinct pixel rasters.
  for (const [a, b] of DENSE_CRITICAL_PAIRS) {
    const sa = glyphSlice(a);
    const sb = glyphSlice(b);
    assert(sa !== null && sb !== null, `${spec.id} critical pair ${codepointLabel(a)} / ${codepointLabel(b)} has missing glyph`);
    assert(nonzeroCount(sa) > 0 && nonzeroCount(sb) > 0, `${spec.id} critical pair ${codepointLabel(a)} / ${codepointLabel(b)} has blank glyph`);
    assert(!sameBytes(sa, sb), `${spec.id} critical pair ${codepointLabel(a)} / ${codepointLabel(b)} collapsed to identical pixels`);
  }

  const horizMargin = PAD + Math.max(leftOverhang, rightOverhang);
  const cols = Math.floor((PAGE_WIDTH - 2 * horizMargin) / spec.cellAdvanceX);
  const rows = Math.floor((PAGE_HEIGHT - 2 * PAD + spec.minVerticalGapPx) / cellPitchH);
  assert(cols > 0 && rows > 0, `${spec.id} does not fit ${PAGE_WIDTH}x${PAGE_HEIGHT}`);

  return Object.freeze({
    ...spec,
    fontSha256,
    primaryOnly: true,
    fallbackRegistered: false,
    cellW: spec.cellAdvanceX,
    cellH: spriteH,
    cellPitchH,
    spriteW,
    spriteH,
    leftOverhang,
    rightOverhang,
    baselineY,
    measuredAdvancePx: advancePx,
    inkBounds: Object.freeze({ minX, maxX, minY, maxY }),
    padX: horizMargin,
    padY: PAD,
    cols,
    rows,
    capacity: cols * rows,
    width: PAGE_WIDTH,
    height: PAGE_HEIGHT,
    glyphCount: cpArray.length,
    atlas: Object.freeze({ codepoints: cpArray, offsets, pixels, rank }),
  });
}

/**
 * Builds audit candidate G3R (v1 G3 trimmed from 8x16 to 8x14, reflow enabled).
 * Verifies rows 0, 1, and 15 of the original 16-row raster are blank for every kept glyph,
 * matching INDEPENDENT_REVIEW.md §7.
 */
async function buildTrimmedV1Geometry(spec) {
  const base = await loadV1Geometry(spec.baseGeometry);
  const { cellW, cellH, codepoints, offsets, pixels, wideFlags } = base.atlas;
  const trim = spec.trimTopRows;
  const newH = spec.targetCellH;
  assert(cellH === 16 && trim === 2 && newH === 14, `${spec.id} expects 16px v1 G3 trimmed by 2 top rows to 14px`);

  const kept = [];
  for (let r = 0; r < codepoints.length; r++) {
    const cp = codepoints[r];
    if (wideFlags[r] !== 0) continue;
    const baseOffset = offsets[r];
    let topInk = 0;
    for (let y = 0; y < trim; y++) {
      topInk += nonzeroCount(pixels.subarray(baseOffset + y * cellW, baseOffset + (y + 1) * cellW));
    }
    const bottomRowInk = nonzeroCount(pixels.subarray(baseOffset + (cellH - 1) * cellW, baseOffset + cellH * cellW));
    if (topInk === 0 && bottomRowInk === 0) {
      kept.push({ cp, r });
    }
  }

  const keptSet = new Set(kept.map((entry) => entry.cp));
  for (const cp of [...MANDATORY_PRIMARY_SET, 0x0020]) {
    assert(base.atlas.rank(cp) >= 0, `${spec.id} base atlas missing mandatory ${codepointLabel(cp)}`);
    assert(keptSet.has(cp), `${spec.id} mandatory glyph ${codepointLabel(cp)} has ink in rows 0, 1, or 15`);
  }

  const cpArray = new Uint32Array(kept.length);
  const newOffsets = new Uint32Array(kept.length);
  const newPixels = new Uint8Array(kept.length * cellW * newH);
  for (let i = 0; i < kept.length; i++) {
    const { cp, r } = kept[i];
    cpArray[i] = cp;
    newOffsets[i] = i * cellW * newH;
    const srcStart = offsets[r] + trim * cellW;
    newPixels.set(pixels.subarray(srcStart, srcStart + cellW * newH), newOffsets[i]);
  }

  const rank = (cp) => {
    let lo = 0;
    let hi = cpArray.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const val = cpArray[mid];
      if (val === cp) return mid;
      if (val < cp) lo = mid + 1;
      else hi = mid - 1;
    }
    return -1;
  };

  // * Verify mandatory nonspace glyphs have nonzero ink and critical pairs remain pixel-distinct after trim.
  const sliceOf = (cp) => {
    const r = rank(cp);
    if (r < 0) return null;
    const start = newOffsets[r];
    return newPixels.subarray(start, start + cellW * newH);
  };
  for (const cp of MANDATORY_PRIMARY_SET) {
    const s = sliceOf(cp);
    assert(s !== null && nonzeroCount(s) > 0, `${spec.id} trimmed mandatory glyph ${codepointLabel(cp)} is empty`);
  }
  for (const [a, b] of DENSE_CRITICAL_PAIRS) {
    const sa = sliceOf(a);
    const sb = sliceOf(b);
    assert(sa !== null && sb !== null && !sameBytes(sa, sb), `${spec.id} trimmed critical pair ${codepointLabel(a)} / ${codepointLabel(b)} collapsed`);
  }

  const cols = Math.floor((PAGE_WIDTH - 2 * PAD) / cellW);
  const rows = Math.floor((PAGE_HEIGHT - 2 * PAD) / newH);
  return Object.freeze({
    ...spec,
    primaryOnly: true,
    fallbackRegistered: false,
    cellW,
    cellH: newH,
    cellPitchH: newH,
    spriteW: cellW,
    spriteH: newH,
    leftOverhang: 0,
    rightOverhang: 0,
    padX: PAD,
    padY: PAD,
    cols,
    rows,
    capacity: cols * rows,
    width: PAGE_WIDTH,
    height: PAGE_HEIGHT,
    glyphCount: cpArray.length,
    atlas: Object.freeze({ codepoints: cpArray, offsets: newOffsets, pixels: newPixels, rank }),
  });
}

export async function loadDenseGeometry(id) {
  if (geometryCache.has(id)) return geometryCache.get(id);
  const spec = DENSE_GEOMETRY_SPECS[id];
  if (!spec) {
    fail(`unknown v2 geometry ${JSON.stringify(id)}; expected ${Object.keys(DENSE_GEOMETRY_SPECS).join(', ')}`);
  }
  let geometry;
  if (spec.kind === 'v1_baseline') {
    const base = await loadV1Geometry(spec.baseGeometry);
    geometry = Object.freeze({
      ...spec,
      v1Geometry: base,
      cellW: base.cellW,
      cellH: base.cellH,
      cellPitchH: base.cellPitchH,
      cols: base.cols,
      rows: base.rows,
      capacity: base.capacity,
      width: base.width,
      height: base.height,
      glyphCount: base.glyphCount,
    });
  } else if (spec.kind === 'v1_trimmed') {
    geometry = await buildTrimmedV1Geometry(spec);
  } else if (spec.kind === 'native_pitch') {
    geometry = buildNativePitchGeometry(spec);
  } else {
    fail(`unsupported geometry kind ${spec.kind}`);
  }
  geometryCache.set(id, geometry);
  return geometry;
}

function wrapDenseText(text, geometry) {
  const prepared = geometry.reflow
    ? reflowText(text, { sentinel: REFLOW_SENTINEL, padCells: geometry.padCells ?? REFLOW_PAD_CELLS }).text
    : normalizeNewlines(text);

  const { atlas, cols } = geometry;
  const rows = [];
  let charIndex = 0;
  for (const hardLine of prepared.split('\n')) {
    const line = expandTabsInLine(hardLine);
    if (line.length === 0) {
      rows.push('');
      charIndex++;
      continue;
    }
    let row = '';
    let column = 0;
    for (const ch of line) {
      const cp = ch.codePointAt(0);
      if (atlas.rank(cp) < 0) {
        fail(`${geometry.id} cannot render ${codepointLabel(cp)} at index ${charIndex}; missing glyphs fail closed`, 'missing_glyph');
      }
      if (column + 1 > cols) {
        rows.push(row);
        row = '';
        column = 0;
      }
      row += ch;
      column += 1;
      charIndex++;
    }
    if (row.length > 0) rows.push(row);
  }
  return { prepared, rows: rows.length > 0 ? rows : [''] };
}

export function layoutDenseText(text, geometry) {
  if (geometry.kind === 'v1_baseline') {
    const pages = rasterizeV1Text(text, geometry.v1Geometry);
    return {
      pagesCount: pages.length,
      totalChars: pages.reduce((sum, p) => sum + p.charsRendered, 0),
      reflowed: false,
    };
  }
  const { prepared, rows } = wrapDenseText(text, geometry);
  const pages = [];
  for (let start = 0; start < rows.length; start += geometry.rows) {
    pages.push(rows.slice(start, start + geometry.rows));
  }
  return {
    prepared,
    rows,
    pages: pages.length > 0 ? pages : [['']],
    pagesCount: Math.max(1, pages.length),
    totalChars: Array.from(prepared).length,
    reflowed: geometry.reflow,
  };
}

export function rasterizeDenseText(text, geometry) {
  if (geometry.kind === 'v1_baseline') {
    return rasterizeV1Text(text, geometry.v1Geometry).map((page) => ({
      ...page,
      geometryId: geometry.id,
    }));
  }
  const layout = layoutDenseText(text, geometry);
  const { width, height, padX, padY, cellW, cellPitchH, spriteW, spriteH, leftOverhang, atlas } = geometry;

  return layout.pages.map((pageRows) => {
    assert(pageRows.length <= geometry.rows, `${geometry.id} page row overflow`);
    const pixels = new Uint8Array(width * height);
    let charsRendered = 0;
    for (let rowIndex = 0; rowIndex < pageRows.length; rowIndex++) {
      const line = pageRows[rowIndex];
      let column = 0;
      for (const ch of line) {
        const cp = ch.codePointAt(0);
        const rank = atlas.rank(cp);
        assert(rank >= 0, `${geometry.id} dropped ${codepointLabel(cp)}; fail closed`);
        const x0 = padX + column * cellW - leftOverhang;
        const y0 = padY + rowIndex * cellPitchH;
        assert(
          x0 >= 0 && x0 + spriteW <= width && y0 >= 0 && y0 + spriteH <= height,
          `${geometry.id} glyph ${codepointLabel(cp)} exceeds fixed canvas at (${x0},${y0})`,
        );
        const srcOffset = atlas.offsets[rank];
        for (let gy = 0; gy < spriteH; gy++) {
          const dstRow = (y0 + gy) * width + x0;
          const srcRow = srcOffset + gy * spriteW;
          for (let gx = 0; gx < spriteW; gx++) {
            const coverage = atlas.pixels[srcRow + gx];
            const at = dstRow + gx;
            if (coverage > pixels[at]) pixels[at] = coverage;
          }
        }
        charsRendered++;
        column++;
      }
    }
    for (let index = 0; index < pixels.length; index++) {
      pixels[index] = 255 - pixels[index];
    }
    return {
      geometryId: geometry.id,
      pixels,
      width,
      height,
      charsRendered,
      droppedChars: 0,
      rows: pageRows.length,
    };
  });
}

export async function encodePagesParallel(codec, rasterPages, concurrency = 4) {
  assert(Array.isArray(rasterPages) && rasterPages.length > 0, 'encodePagesParallel requires at least one page');
  const limit = Math.max(1, Math.min(concurrency, rasterPages.length));
  const results = new Array(rasterPages.length);
  let cursor = 0;
  const worker = async () => {
    while (true) {
      const index = cursor++;
      if (index >= rasterPages.length) return;
      if (codec === 'png') {
        const png = await encodeGrayPng(rasterPages[index].pixels, rasterPages[index].width, rasterPages[index].height);
        results[index] = {
          codec: 'png',
          bytes: Buffer.from(png),
          mime: 'image/png',
          quality: null,
          width: rasterPages[index].width,
          height: rasterPages[index].height,
          lossy: false,
          lossless_claim: true,
        };
      } else {
        results[index] = await encodePage(codec, rasterPages[index]);
      }
    }
  };
  await Promise.all(Array.from({ length: limit }, worker));
  return results;
}

export function describeDenseGeometry(geometry) {
  return {
    id: geometry.id,
    kind: geometry.kind,
    description: geometry.description,
    fontPx: geometry.fontPx,
    reflow: geometry.reflow,
    cellW: geometry.cellW,
    cellH: geometry.cellH,
    cellPitchH: geometry.cellPitchH,
    spriteW: geometry.spriteW ?? geometry.cellW,
    spriteH: geometry.spriteH ?? geometry.cellH,
    leftOverhang: geometry.leftOverhang ?? 0,
    rightOverhang: geometry.rightOverhang ?? 0,
    cols: geometry.cols,
    rows: geometry.rows,
    capacity: geometry.capacity,
    glyphCount: geometry.glyphCount,
    canvas: `${geometry.width}x${geometry.height}`,
    primaryOnly: geometry.primaryOnly ?? true,
    fallbackRegistered: geometry.fallbackRegistered ?? false,
    fontSha256: geometry.fontSha256 ?? null,
    inkBounds: geometry.inkBounds ?? null,
    requiredCheckCodepointCount: DENSE_REQUIRED_CODEPOINTS.length,
    sentinelCodepoint: formatCodepoint(REFLOW_SENTINEL.codePointAt(0)),
  };
}
