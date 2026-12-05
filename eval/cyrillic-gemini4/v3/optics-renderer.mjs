import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { GlobalFonts, createCanvas } from '@napi-rs/canvas';
import { encodeGrayPng } from '../../../dist/core/png.js';
import { loadDenseGeometry } from '../v2/dense-renderer.mjs';
import { encodePage } from '../webp.mjs';
import { FONT_PATH, PAD, PAGE_HEIGHT, PAGE_WIDTH, REFLOW_SENTINEL } from './config-v3.mjs';

let registeredOpticsFamily = null;

function ensureOpticsFont() {
  if (registeredOpticsFamily) return registeredOpticsFamily;
  const bytes = readFileSync(FONT_PATH);
  const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 20);
  const family = `PxpipeOpticsJBM_${digest}`;
  if (!GlobalFonts.has(family)) {
    const ok = GlobalFonts.register(bytes, family);
    if (!ok || !GlobalFonts.has(family)) throw new Error(`[optics-renderer] failed to register ${FONT_PATH}`);
  }
  registeredOpticsFamily = family;
  return family;
}

/**
 * Finds the exact vertical span and per-row left/right oval wall x-indices of digit '0' (U+0030)
 * so Glyph Surgery edits ONLY strictly interior pixels without ever erasing outer oval walls.
 */
function inspectZeroWalls(pixels, baseOff, spriteW, spriteH) {
  let minY = spriteH;
  let maxY = -1;
  for (let y = 0; y < spriteH; y++) {
    for (let x = 0; x < spriteW; x++) {
      if (pixels[baseOff + y * spriteW + x] >= 120) {
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  const rowWalls = [];
  for (let y = minY + 2; y <= maxY - 2; y++) {
    let leftWall = -1;
    let rightWall = -1;
    for (let x = 0; x < spriteW; x++) {
      if (pixels[baseOff + y * spriteW + x] >= 160) {
        if (leftWall < 0) leftWall = x;
        rightWall = x;
      }
    }
    if (leftWall >= 0 && rightWall > leftWall + 1) {
      rowWalls.push({ y, leftWall, rightWall });
    }
  }
  return { minY, maxY, rowWalls };
}

/**
 * Contour-preserving Glyph Surgery Option A (`hollow-0`):
 * Removes ONLY the interior center dot of '0' (strictly between leftWall+1 and rightWall-1)
 * while keeping 100% of the outer oval wall pixels untouched (eliminates the horizontal '8' bar).
 */
export function buildHollowZeroGeometry(baseGeom) {
  const pixels = new Uint8Array(baseGeom.atlas.pixels);
  const { spriteW, spriteH } = baseGeom;
  const rZero = baseGeom.atlas.rank(0x0030);
  if (rZero < 0) throw new Error('[optics-renderer] base geometry lacks U+0030');
  const baseOff = baseGeom.atlas.offsets[rZero];
  const { rowWalls } = inspectZeroWalls(pixels, baseOff, spriteW, spriteH);

  for (const { y, leftWall, rightWall } of rowWalls) {
    // * On wider sprites (e.g. G4T where rightWall - leftWall >= 4), preserve inner-left AA edge
    // * when it has gentle wall antialiasing (<= 60) while clearing only the center dot columns.
    const startX = rightWall - leftWall >= 4 && pixels[baseOff + y * spriteW + (leftWall + 1)] <= 60
      ? leftWall + 2
      : leftWall + 1;
    for (let x = startX; x <= rightWall - 1; x++) {
      pixels[baseOff + y * spriteW + x] = 0;
    }
  }

  return Object.freeze({
    ...baseGeom,
    id: `${baseGeom.id}_HOLLOW0`,
    atlas: Object.freeze({
      codepoints: baseGeom.atlas.codepoints,
      offsets: baseGeom.atlas.offsets,
      pixels,
      rank: baseGeom.atlas.rank,
    }),
  });
}

/**
 * Contour-preserving Glyph Surgery Option B (`slashed-0`):
 * Preserves 100% of outer oval wall pixels, clears the center dot, and paints a crisp 60-degree
 * diagonal slash across the interior plus subtle exterior top-right / bottom-left tips so '0'
 * is unmistakably distinct from BOTH '8' (no horizontal waist bar) and Cyrillic 'О'.
 */
export function buildSlashedZeroGeometry(baseGeom) {
  const hollow = buildHollowZeroGeometry(baseGeom);
  const pixels = new Uint8Array(hollow.atlas.pixels);
  const { spriteW, spriteH } = hollow;
  const rZero = hollow.atlas.rank(0x0030);
  const baseOff = hollow.atlas.offsets[rZero];
  const { minY, maxY, rowWalls } = inspectZeroWalls(pixels, baseOff, spriteW, spriteH);

  if (rowWalls.length >= 2) {
    const innerLeft = Math.min(...rowWalls.map((r) => r.leftWall)) + 1;
    const innerRight = Math.max(...rowWalls.map((r) => r.rightWall)) - 1;
    const nRows = rowWalls.length;

    // * Paint crisp bottom-left -> top-right diagonal strictly inside the cleared interior cavity.
    for (let i = 0; i < nRows; i++) {
      const { y, leftWall, rightWall } = rowWalls[i];
      const t = i / Math.max(1, nRows - 1); // 0 = top interior row -> right; 1 = bottom interior row -> left
      const exactX = innerRight - t * (innerRight - innerLeft);
      const xLo = Math.floor(exactX);
      const xHi = Math.ceil(exactX);
      const frac = exactX - xLo;
      if (xLo > leftWall && xLo < rightWall) {
        pixels[baseOff + y * spriteW + xLo] = Math.max(pixels[baseOff + y * spriteW + xLo], Math.round(210 * (1 - frac * 0.75)));
      }
      if (xHi !== xLo && xHi > leftWall && xHi < rightWall) {
        pixels[baseOff + y * spriteW + xHi] = Math.max(pixels[baseOff + y * spriteW + xHi], Math.round(210 * (0.25 + frac * 0.75)));
      }
    }

    // * Add crisp subtle diagonal tips just outside top-right and bottom-left corners (within sprite bounds).
    const tipTopY = minY - 1;
    const tipTopX = Math.min(spriteW - 1, Math.max(...rowWalls.map((r) => r.rightWall)) + 1);
    const tipBotY = maxY + 1;
    const tipBotX = Math.max(0, Math.min(...rowWalls.map((r) => r.leftWall)) - 1);
    if (tipTopY >= 0 && tipTopX < spriteW) {
      pixels[baseOff + tipTopY * spriteW + tipTopX] = Math.max(pixels[baseOff + tipTopY * spriteW + tipTopX], 155);
    }
    if (tipBotY < spriteH && tipBotX >= 0) {
      pixels[baseOff + tipBotY * spriteW + tipBotX] = Math.max(pixels[baseOff + tipBotY * spriteW + tipBotX], 155);
    }
  }

  return Object.freeze({
    ...hollow,
    id: `${baseGeom.id}_SLASH0`,
    atlas: Object.freeze({
      codepoints: hollow.atlas.codepoints,
      offsets: hollow.atlas.offsets,
      pixels,
      rank: hollow.atlas.rank,
    }),
  });
}

function normalizeOpticsInput(text, neutralizeInput) {
  if (!neutralizeInput) return String(text).replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  return String(text)
    .replaceAll('\r\n', '\n')
    .replaceAll('\r', '\n')
    .replaceAll('¶', '§')
    .replaceAll('\u2212', '-')
    .replaceAll('\u202f', ' ')
    .replaceAll('\u00a0', ' ');
}

function wrapCharRaw(text, { cols, compactSentinel = false, neutralizeInput = true }) {
  const safe = normalizeOpticsInput(text, neutralizeInput);
  const sep = compactSentinel ? REFLOW_SENTINEL : ` ${REFLOW_SENTINEL} `;
  const stream = safe.split('\n').map((l) => l.trimEnd()).join(sep);
  const chars = Array.from(stream);
  const rows = [];
  for (let i = 0; i < chars.length; i += cols) {
    rows.push(chars.slice(i, i + cols).join(''));
  }
  return rows.length > 0 ? rows : [''];
}

/**
 * Word-boundary wrapper that keeps atomic identifiers, hashes, paths, AND spaced Russian amounts
 * (e.g. `1 080 ₽`, `2 390 руб.`) intact on a single visual row.
 */
export function wrapWordSafeText(text, {
  cols,
  reflow = true,
  compactSentinel = false,
  neutralizeInput = true,
} = {}) {
  const safe = normalizeOpticsInput(text, neutralizeInput);
  const sep = compactSentinel ? REFLOW_SENTINEL : ` ${REFLOW_SENTINEL} `;
  const stream = reflow ? safe.split('\n').map((l) => l.trimEnd()).join(sep) : safe;

  // * Protect spaced Russian currency amounts (e.g., "1 080 ₽", "2 390 руб.") from mid-number line breaks.
  const NBSP_SENTINEL = '\uE000';
  const protectedStream = stream.replace(
    /(?<![\p{L}\p{N}_])(\d{1,3}(?: \d{3})+(?:[.,]\d+)?(?:\s*(?:₽|руб\.?|р\.?))?|\d+(?:[.,]\d+)?\s+₽)/giu,
    (m) => m.replaceAll(' ', NBSP_SENTINEL),
  );

  const rows = [];
  for (const hardLine of protectedStream.split('\n')) {
    if (hardLine.length === 0) {
      rows.push('');
      continue;
    }
    const tokens = hardLine.match(/\S+|\s+/gu) ?? [hardLine];
    let row = '';
    let rowLen = 0;
    for (const rawTok of tokens) {
      const tok = rawTok.replaceAll(NBSP_SENTINEL, ' ');
      const chars = Array.from(tok);
      if (chars.length <= cols) {
        if (rowLen + chars.length > cols && rowLen > 0) {
          rows.push(row);
          const trimmed = tok.trimStart();
          row = trimmed;
          rowLen = Array.from(trimmed).length;
        } else {
          row += tok;
          rowLen += chars.length;
        }
      } else {
        if (rowLen > 0) {
          rows.push(row);
          row = '';
          rowLen = 0;
        }
        for (let i = 0; i < chars.length; i += cols) {
          const piece = chars.slice(i, i + cols).join('');
          if (i + cols < chars.length) rows.push(piece);
          else {
            row = piece;
            rowLen = Array.from(piece).length;
          }
        }
      }
    }
    if (row.length > 0) rows.push(row);
  }
  return rows.length > 0 ? rows : [''];
}

// * Includes both е and ё forms (e.g. запрещён / запрещен) so Russian negations never slip through.
const NEGATION_RE = /(?<![\p{L}\p{N}_])(?:не|кроме|запрещ[её]н\p{L}*|за\s+исключением|без\s+фотоакта|без\s+проверки)(?![\p{L}\p{N}_])/giu;

/**
 * Renders text using dense geometry with cleanly separable 1-factor options:
 * `zeroStyle`: 'stock' | 'hollow' | 'slashed'
 * `wordWrap`: boolean
 * `compactSentinel`: boolean (single-cell red `¶`)
 * `highlightNegations`: boolean (red ink on NEGATION_RE)
 * `instructionBand`: string | null (blue header row)
 * `canaryPerPage`: boolean (green footer canary hashed over the actual page body!)
 */
export async function renderOpticsPages(text, {
  baseGeometryId = 'G3T',
  zeroStyle = 'stock',
  slashedZero = false,
  wordWrap = false,
  compactSentinel = false,
  highlightNegations = false,
  instructionBand = null,
  canaryPerPage = false,
  codec = 'png',
} = {}) {
  const baseGeom = await loadDenseGeometry(baseGeometryId);
  const resolvedZero = slashedZero ? 'slashed' : zeroStyle;
  const geom =
    resolvedZero === 'slashed'
      ? buildSlashedZeroGeometry(baseGeom)
      : resolvedZero === 'hollow'
        ? buildHollowZeroGeometry(baseGeom)
        : baseGeom;

  const rows = wordWrap
    ? wrapWordSafeText(text, { cols: geom.cols, reflow: true, compactSentinel, neutralizeInput: true })
    : wrapCharRaw(text, { cols: geom.cols, compactSentinel, neutralizeInput: true });

  const reservedTopRows = instructionBand ? 1 : 0;
  const reservedBottomRows = canaryPerPage ? 1 : 0;
  const contentRowsPerPage = Math.max(1, geom.rows - reservedTopRows - reservedBottomRows);
  const pagesRows = [];
  for (let i = 0; i < rows.length; i += contentRowsPerPage) {
    pagesRows.push(rows.slice(i, i + contentRowsPerPage));
  }

  const useRgb = Boolean(highlightNegations || compactSentinel || instructionBand || canaryPerPage);
  if (useRgb && codec === 'webplossless') {
    throw new Error('[optics-renderer] RGB styled mode outputs PNG only; do not request webplossless');
  }
  const { width, height, padX, padY, cellW, cellPitchH, spriteW, spriteH, leftOverhang, atlas } = geom;
  const pages = [];
  const canaries = [];

  for (let pIdx = 0; pIdx < pagesRows.length; pIdx++) {
    const pageBodyHash = createHash('sha256').update(pagesRows[pIdx].join('\n')).digest('hex').slice(0, 12).toUpperCase();
    const canary = canaryPerPage ? `CANARY_P${pIdx + 1}_${pageBodyHash}` : null;
    if (canary) canaries.push(canary);

    const pageLines = [];
    if (instructionBand) {
      pageLines.push({ text: instructionBand.slice(0, geom.cols), role: 'band' });
    }
    for (const r of pagesRows[pIdx]) {
      pageLines.push({ text: r, role: 'body' });
    }
    if (canary) {
      pageLines.push({ text: `=== PAGE ${pIdx + 1}/${pagesRows.length} | ${canary} ===`.slice(0, geom.cols), role: 'canary' });
    }

    if (!useRgb) {
      const pixels = new Uint8Array(width * height);
      for (let rIdx = 0; rIdx < pageLines.length; rIdx++) {
        const chars = Array.from(pageLines[rIdx].text);
        for (let col = 0; col < chars.length; col++) {
          const cp = chars[col].codePointAt(0);
          let rank = atlas.rank(cp);
          if (rank < 0) rank = atlas.rank(0x003f);
          if (rank < 0) continue;
          const x0 = padX + col * cellW - leftOverhang;
          const y0 = padY + rIdx * cellPitchH;
          if (x0 < 0 || x0 + spriteW > width || y0 < 0 || y0 + spriteH > height) continue;
          const srcOffset = atlas.offsets[rank];
          for (let gy = 0; gy < spriteH; gy++) {
            const dstRow = (y0 + gy) * width + x0;
            const srcRow = srcOffset + gy * spriteW;
            for (let gx = 0; gx < spriteW; gx++) {
              const cov = atlas.pixels[srcRow + gx];
              if (cov > pixels[dstRow + gx]) pixels[dstRow + gx] = cov;
            }
          }
        }
      }
      for (let i = 0; i < pixels.length; i++) pixels[i] = 255 - pixels[i];
      const encoded = codec === 'webplossless'
        ? await encodePage('webplossless', { pixels, width, height })
        : { codec: 'png', mime: 'image/png', width, height, bytes: Buffer.from(await encodeGrayPng(pixels, width, height)) };
      pages.push(encoded);
    } else {
      const canvas = createCanvas(width, height);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, width, height);
      const imgData = ctx.getImageData(0, 0, width, height);
      const rgba = imgData.data;

      for (let rIdx = 0; rIdx < pageLines.length; rIdx++) {
        const lineObj = pageLines[rIdx];
        const lineText = lineObj.text;
        const chars = Array.from(lineText);

        const redMask = new Uint8Array(chars.length);
        if (highlightNegations && lineObj.role === 'body') {
          for (const m of lineText.matchAll(NEGATION_RE)) {
            const startChar = Array.from(lineText.slice(0, m.index)).length;
            const matchLen = Array.from(m[0]).length;
            for (let k = startChar; k < Math.min(chars.length, startChar + matchLen); k++) {
              redMask[k] = 1;
            }
          }
        }

        for (let col = 0; col < chars.length; col++) {
          const ch = chars[col];
          const cp = ch.codePointAt(0);
          let rank = atlas.rank(cp);
          if (rank < 0) rank = atlas.rank(0x003f);
          if (rank < 0) continue;
          const x0 = padX + col * cellW - leftOverhang;
          const y0 = padY + rIdx * cellPitchH;
          if (x0 < 0 || x0 + spriteW > width || y0 < 0 || y0 + spriteH > height) continue;

          let inkR = 0;
          let inkG = 0;
          let inkB = 0;
          if (lineObj.role === 'band') { inkR = 15; inkG = 55; inkB = 140; }
          else if (lineObj.role === 'canary') { inkR = 20; inkG = 100; inkB = 40; }
          else if (compactSentinel && ch === REFLOW_SENTINEL) { inkR = 195; inkG = 30; inkB = 30; }
          else if (redMask[col]) { inkR = 200; inkG = 15; inkB = 15; }

          const srcOffset = atlas.offsets[rank];
          for (let gy = 0; gy < spriteH; gy++) {
            const dstRowPx = (y0 + gy) * width + x0;
            const srcRow = srcOffset + gy * spriteW;
            for (let gx = 0; gx < spriteW; gx++) {
              const cov = atlas.pixels[srcRow + gx];
              if (cov === 0) continue;
              const alpha = cov / 255;
              const pxOff = (dstRowPx + gx) * 4;
              rgba[pxOff] = Math.round(rgba[pxOff] * (1 - alpha) + inkR * alpha);
              rgba[pxOff + 1] = Math.round(rgba[pxOff + 1] * (1 - alpha) + inkG * alpha);
              rgba[pxOff + 2] = Math.round(rgba[pxOff + 2] * (1 - alpha) + inkB * alpha);
            }
          }
        }
      }
      ctx.putImageData(imgData, 0, 0);
      const pngBytes = Buffer.from(canvas.toBuffer('image/png'));
      pages.push({ codec: 'png', mime: 'image/png', width, height, bytes: pngBytes });
    }
  }

  return { pages, pagesCount: pages.length, canaries, geometryId: geom.id };
}

export async function renderNativeFontPages(text, {
  fontPx = 14,
  width = PAGE_WIDTH,
  height = PAGE_HEIGHT,
  codec = 'png',
} = {}) {
  const family = ensureOpticsFont();
  const cellW = Math.ceil(fontPx * 0.62);
  const lineH = Math.ceil(fontPx * 1.35);
  const cols = Math.max(20, Math.floor((width - 2 * PAD) / cellW));
  const maxRows = Math.max(4, Math.floor((height - 2 * PAD) / lineH));
  const rows = wrapWordSafeText(text, { cols, reflow: true, compactSentinel: false, neutralizeInput: true });

  const pages = [];
  for (let start = 0; start < rows.length; start += maxRows) {
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = '#000000';
    ctx.font = `${fontPx}px "${family}"`;
    ctx.textBaseline = 'top';
    ctx.textAlign = 'left';

    const slice = rows.slice(start, start + maxRows);
    for (let r = 0; r < slice.length; r++) {
      ctx.fillText(slice[r], PAD, PAD + r * lineH);
    }
    const rgba = ctx.getImageData(0, 0, width, height).data;
    const gray = new Uint8Array(width * height);
    for (let i = 0; i < gray.length; i++) gray[i] = rgba[i * 4];
    const encoded = codec === 'webplossless'
      ? await encodePage('webplossless', { pixels: gray, width, height })
      : { codec: 'png', mime: 'image/png', width, height, bytes: Buffer.from(await encodeGrayPng(gray, width, height)) };
    pages.push(encoded);
  }
  return { pages, pagesCount: pages.length, cols, rowsPerPage: maxRows, capacity: cols * maxRows };
}

export function buildDetailLowWedgeBands() {
  return [
    { sizePx: 6, tag: 'F06', code: 'О0З3-0614', city: 'Пермь', amount: '1 620 ₽' },
    { sizePx: 8, tag: 'F08', code: 'бв68-0829', city: 'Пенза', amount: '2 480 ₽' },
    { sizePx: 10, tag: 'F10', code: 'Ш0Щ8-1037', city: 'Томск', amount: '3 590 ₽' },
    { sizePx: 12, tag: 'F12', code: 'З0О8-1246', city: 'Омск', amount: '4 710 ₽' },
    { sizePx: 14, tag: 'F14', code: 'Ж0З3-1458', city: 'Самара', amount: '5 830 ₽' },
    { sizePx: 16, tag: 'F16', code: 'Ё8Ш0-1662', city: 'Саратов', amount: '6 940 ₽' },
    { sizePx: 18, tag: 'F18', code: 'Ц0Щ8-1875', city: 'Курск', amount: '7 050 ₽' },
    { sizePx: 20, tag: 'F20', code: 'К0Н8-2084', city: 'Киров', amount: '8 190 ₽' },
  ];
}

export async function renderDetailLowWedgePng(width = PAGE_WIDTH, height = PAGE_HEIGHT) {
  const family = ensureOpticsFont();
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#000000';
  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';

  const bands = buildDetailLowWedgeBands();
  const bandH = Math.floor((height - 16) / bands.length);
  for (let i = 0; i < bands.length; i++) {
    const b = bands[i];
    const y0 = 8 + i * bandH;
    ctx.font = `${b.sizePx}px "${family}"`;
    const lineH = Math.max(b.sizePx + 2, Math.ceil(b.sizePx * 1.25));
    const maxLines = Math.max(1, Math.min(4, Math.floor((bandH - 2) / lineH)));
    const targetRow = Math.floor(maxLines / 2);
    const targetLine = `${b.tag} | Код=${b.code} | Город=${b.city} | Сумма=${b.amount} | Условие: возврат не допускается п. 8.${b.sizePx}`;
    const filler = `Фоновая строка ${b.tag}: тарифный справочник курьеров для проверки читаемости кириллицы и цифр 0123456789 № ${b.sizePx}. `.repeat(3);
    for (let ln = 0; ln < maxLines; ln++) {
      const y = y0 + ln * lineH;
      if (y + lineH > height - 4) break;
      ctx.fillText(ln === targetRow ? targetLine : filler, 8, y);
    }
  }
  const rgba = ctx.getImageData(0, 0, width, height).data;
  const gray = new Uint8Array(width * height);
  for (let i = 0; i < gray.length; i++) gray[i] = rgba[i * 4];
  const bytes = Buffer.from(await encodeGrayPng(gray, width, height));
  return { codec: 'png', mime: 'image/png', width, height, bytes, bands };
}
