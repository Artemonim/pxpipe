import { encodeGrayPng } from '../../dist/core/png.js';
import { STOCK_RUBLE_CP, codepointLabel } from './config.mjs';

const TAB_WIDTH = 4;

function fail(message) {
  throw new Error(`[renderer] ${message}`);
}

function isAllowedDrop(geometry, cp) {
  return geometry.kind === 'stock' && cp === STOCK_RUBLE_CP && geometry.atlas.rank(cp) < 0;
}

function glyphCells(geometry, cp) {
  const rank = geometry.atlas.rank(cp);
  return rank >= 0 && geometry.atlas.wideFlags[rank] === 1 ? 2 : 1;
}

function normalizeNewlines(text) {
  return String(text).replaceAll('\r\n', '\n').replaceAll('\r', '\n');
}

function assertSupportedText(text, geometry) {
  let index = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp !== 0x0a && cp !== 0x09 && geometry.atlas.rank(cp) < 0 && !isAllowedDrop(geometry, cp)) {
      fail(`${geometry.id} cannot render ${codepointLabel(cp)} at codepoint index ${index}; missing glyphs fail by default and are never escaped or replaced`);
    }
    index++;
  }
}

function expandTabs(line, geometry) {
  if (!line.includes('\t')) return line;
  let output = '';
  let column = 0;
  for (const ch of line) {
    const cp = ch.codePointAt(0);
    if (cp === 0x09) {
      const count = TAB_WIDTH - (column % TAB_WIDTH);
      output += ' '.repeat(count);
      column += count;
    } else {
      output += ch;
      column += glyphCells(geometry, cp);
    }
  }
  return output;
}

export function wrapCodepoints(text, geometry) {
  const normalized = normalizeNewlines(text);
  assertSupportedText(normalized, geometry);
  const rows = [];
  for (const hardLine of normalized.split('\n')) {
    const line = expandTabs(hardLine, geometry);
    if (line.length === 0) {
      rows.push('');
      continue;
    }
    let row = '';
    let column = 0;
    for (const ch of line) {
      const cp = ch.codePointAt(0);
      const width = glyphCells(geometry, cp);
      if (width > geometry.cols) fail(`${geometry.id} glyph ${codepointLabel(cp)} is wider than the ${geometry.cols}-column page`);
      if (column + width > geometry.cols) {
        rows.push(row);
        row = '';
        column = 0;
      }
      row += ch;
      column += width;
    }
    if (row.length > 0) rows.push(row);
  }
  return rows.length > 0 ? rows : [''];
}

export function paginateRows(rows, geometry) {
  const pages = [];
  for (let start = 0; start < rows.length; start += geometry.rows) {
    pages.push(rows.slice(start, start + geometry.rows));
  }
  return pages.length > 0 ? pages : [[]];
}

export function layoutText(text, geometry) {
  const normalized = normalizeNewlines(text);
  const rows = wrapCodepoints(normalized, geometry);
  return { text: normalized, rows, pages: paginateRows(rows, geometry) };
}

export function rasterizePage(rows, geometry) {
  if (!Array.isArray(rows) || rows.length > geometry.rows) {
    fail(`${geometry.id} page has ${rows?.length ?? 'non-array'} rows; maximum is ${geometry.rows}`);
  }
  const { width, height, pad, atlas, cellW, cellPitchH, cols } = geometry;
  const pixels = new Uint8Array(width * height);
  let charsRendered = 0;
  let droppedChars = 0;
  const droppedCodepoints = new Map();

  for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
    const line = rows[rowIndex];
    if (typeof line !== 'string') fail(`${geometry.id} row ${rowIndex} is not a string`);
    let column = 0;
    for (const ch of line) {
      const cp = ch.codePointAt(0);
      const rank = atlas.rank(cp);
      const wide = rank >= 0 && atlas.wideFlags[rank] === 1;
      const advance = wide ? 2 : 1;
      if (column + advance > cols) fail(`${geometry.id} row ${rowIndex} exceeds ${cols} columns; wrap before rasterization`);
      const x = pad + column * cellW;
      const y = pad + rowIndex * cellPitchH;
      charsRendered++;
      if (rank < 0) {
        if (!isAllowedDrop(geometry, cp)) {
          fail(`${geometry.id} dropped ${codepointLabel(cp)}; only the confirmed stock ₽ defect is allowed`);
        }
        droppedChars++;
        droppedCodepoints.set(cp, (droppedCodepoints.get(cp) ?? 0) + 1);
        column += 1;
        continue;
      }
      const srcW = wide ? atlas.cellW * 2 : atlas.cellW;
      const srcOffset = atlas.offsets[rank];
      if (x < pad || x + srcW > width - pad || y < pad || y + atlas.cellH > height - pad) {
        fail(`${geometry.id} glyph ${codepointLabel(cp)} exceeds the fixed page at x=${x}, y=${y}`);
      }
      for (let gy = 0; gy < atlas.cellH; gy++) {
        const destination = (y + gy) * width + x;
        const source = srcOffset + gy * srcW;
        for (let gx = 0; gx < srcW; gx++) {
          const coverage = atlas.pixels[source + gx];
          const at = destination + gx;
          if (coverage > pixels[at]) pixels[at] = coverage;
        }
      }
      column += advance;
    }
  }

  for (let i = 0; i < pixels.length; i++) pixels[i] = 255 - pixels[i];
  return {
    geometryId: geometry.id,
    pixels,
    width,
    height,
    charsRendered,
    droppedChars,
    droppedCodepoints,
    expectedDroppedCodepoints: [...geometry.expectedDroppedCodepoints],
    rows: rows.length,
  };
}

export function rasterizeText(text, geometry) {
  const layout = layoutText(text, geometry);
  return layout.pages.map((rows) => rasterizePage(rows, geometry));
}

export async function encodeRasterPage(page) {
  if (!page || !(page.pixels instanceof Uint8Array)) fail('encodeRasterPage expects a rasterized page');
  const png = await encodeGrayPng(page.pixels, page.width, page.height);
  return { ...page, png };
}

export async function renderText(text, geometry) {
  const pages = rasterizeText(text, geometry);
  const encoded = [];
  for (const page of pages) encoded.push(await encodeRasterPage(page));
  return encoded;
}
