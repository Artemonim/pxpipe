/**
 * @fileoverview Neutral one-page PDFs for the Direct track.
 * The native file draws black text. The raster file has the same words as an image and no text operators.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import { freightRegister } from './w2a-direct-fixtures.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

/** @type {string} Cyrillic face already in the research tree. */
export const FONT_PATH = join(HERE, '..', 'v4', 'w4-optics-families-assets', 'Roboto.ttf');

const FONT_FAMILY = 'W2ARoboto';
const PAGE_WIDTH = 595;
const PAGE_HEIGHT = 842;
const MARGIN = 28;
const FONT_SIZE = 9;
const LEADING = 15;
const RASTER_SCALE = 2;
let fontReady = false;
/** @type {ReturnType<typeof loadFont>|null} */
let fontCache = null;

/**
 * Four matched Russian pages. The answer is not in the question.
 * @type {readonly { id: string, question: string, answer: string, lines: readonly string[] }[]}
 */
export const PDF_CASES = Object.freeze(Array.from({ length: 4 }, (_, index) => {
  const { question, answer, pages } = freightRegister(20 + index, 1, 48, 0);
  return Object.freeze({ id: `d${index + 1}`, question, answer, lines: Object.freeze(pages[0]) });
}));

/** @type {readonly string[]} */
export const PDF_ARMS = Object.freeze([
  'pdf_native_low',
  'pdf_native_medium',
  'pdf_raster_low',
  'pdf_raster_medium',
  'text',
]);

/**
 * @param {string} arm
 * @returns {string|null}
 */
export function pdfResolution(arm) {
  if (arm.endsWith('_low')) return 'MEDIA_RESOLUTION_LOW';
  if (arm.endsWith('_medium')) return 'MEDIA_RESOLUTION_MEDIUM';
  return null;
}

/**
 * @param {Buffer} font
 * @param {string} tag
 * @returns {Buffer}
 */
function table(font, tag) {
  const count = font.readUInt16BE(4);
  for (let index = 0; index < count; index += 1) {
    const at = 12 + index * 16;
    if (font.toString('latin1', at, at + 4) !== tag) continue;
    const offset = font.readUInt32BE(at + 8);
    const length = font.readUInt32BE(at + 12);
    return font.subarray(offset, offset + length);
  }
  throw new Error(`font is missing the ${tag} table`);
}

/**
 * @param {Buffer} font
 * @returns {{ glyphId: (codePoint: number) => number, unitsPerEm: number, advance: (glyphId: number) => number }}
 */
function loadFont(font) {
  const head = table(font, 'head');
  const hhea = table(font, 'hhea');
  const hmtx = table(font, 'hmtx');
  const cmap = table(font, 'cmap');
  const unitsPerEm = head.readUInt16BE(18);
  const metrics = hhea.readUInt16BE(34);
  const encodings = [];
  const encodingCount = cmap.readUInt16BE(2);
  for (let index = 0; index < encodingCount; index += 1) {
    const platform = cmap.readUInt16BE(4 + index * 8);
    const encoding = cmap.readUInt16BE(6 + index * 8);
    const offset = cmap.readUInt32BE(8 + index * 8);
    const format = cmap.readUInt16BE(offset);
    if (format !== 4 && format !== 12) continue;
    const score = (format === 12 ? 4 : 0) + (platform === 3 && encoding === 1 ? 2 : 0) + (platform === 0 ? 1 : 0);
    encodings.push({ format, offset, score });
  }
  encodings.sort((left, right) => right.score - left.score);
  if (encodings.length === 0) throw new Error('font cmap has no Unicode table');
  const chosen = encodings[0];

  /**
   * @param {number} codePoint
   * @returns {number}
   */
  function glyphId(codePoint) {
    if (chosen.format === 12) {
      const groups = cmap.readUInt32BE(chosen.offset + 12);
      for (let index = 0; index < groups; index += 1) {
        const at = chosen.offset + 16 + index * 12;
        const start = cmap.readUInt32BE(at);
        const end = cmap.readUInt32BE(at + 4);
        const glyph = cmap.readUInt32BE(at + 8);
        if (codePoint < start || codePoint > end) continue;
        return glyph + (codePoint - start);
      }
      return 0;
    }
    const segCount = cmap.readUInt16BE(chosen.offset + 6) / 2;
    const endBase = chosen.offset + 14;
    const startBase = endBase + 2 + segCount * 2;
    const deltaBase = startBase + segCount * 2;
    const rangeBase = deltaBase + segCount * 2;
    for (let index = 0; index < segCount; index += 1) {
      const end = cmap.readUInt16BE(endBase + index * 2);
      const start = cmap.readUInt16BE(startBase + index * 2);
      if (codePoint < start || codePoint > end) continue;
      const delta = cmap.readInt16BE(deltaBase + index * 2);
      const range = cmap.readUInt16BE(rangeBase + index * 2);
      if (range === 0) return (codePoint + delta) & 0xffff;
      const glyphAt = rangeBase + index * 2 + range + (codePoint - start) * 2;
      const glyph = cmap.readUInt16BE(glyphAt);
      if (glyph === 0) return 0;
      return (glyph + delta) & 0xffff;
    }
    return 0;
  }

  return {
    glyphId,
    unitsPerEm,
    /**
     * @param {number} glyph
     * @returns {number}
     */
    advance(glyph) {
      const index = glyph < metrics ? glyph : metrics - 1;
      return hmtx.readUInt16BE(index * 4);
    },
  };
}

/**
 * @returns {ReturnType<typeof loadFont>}
 */
function fontOf() {
  if (!fontCache) fontCache = loadFont(readFileSync(FONT_PATH));
  return fontCache;
}

/**
 * @param {string} text
 * @returns {{ hex: string, width: number }}
 */
function encodeRun(text) {
  const face = fontOf();
  let hex = '';
  let width = 0;
  for (const symbol of text) {
    const codePoint = symbol.codePointAt(0);
    const glyph = face.glyphId(codePoint);
    if (!glyph) throw new Error(`font has no glyph for U+${codePoint.toString(16)}`);
    hex += glyph.toString(16).padStart(4, '0');
    width += Math.round((face.advance(glyph) * 1000) / face.unitsPerEm);
  }
  return { hex, width };
}

/**
 * @param {readonly string[]} lines
 * @returns {string[]}
 */
function layoutLines(lines) {
  const wrapped = [];
  const maxWidth = (PAGE_WIDTH - 2 * MARGIN) * 1000 / FONT_SIZE;
  const space = encodeRun(' ').width;
  for (const line of lines) {
    let current = '';
    let width = 0;
    for (const word of line.split(' ')) {
      const wordWidth = encodeRun(word).width;
      if (wordWidth > maxWidth) throw new Error('PDF word exceeds the A4 text area');
      if (current && width + space + wordWidth > maxWidth) {
        wrapped.push(current);
        current = '';
        width = 0;
      }
      width += (current ? space : 0) + wordWidth;
      current = current ? `${current} ${word}` : word;
    }
    wrapped.push(current);
  }
  if (2 * MARGIN + FONT_SIZE + (wrapped.length - 1) * LEADING > PAGE_HEIGHT) throw new Error('PDF rows exceed one A4 page');
  return wrapped;
}

/**
 * @param {Map<number, number>} glyphs
 * @returns {string}
 */
function toUnicode(glyphs) {
  const rows = [...glyphs.entries()].sort((left, right) => left[0] - right[0]);
  const chunks = [];
  for (let index = 0; index < rows.length; index += 100) {
    const slice = rows.slice(index, index + 100);
    chunks.push(`${slice.length} beginbfchar`);
    for (const [glyph, codePoint] of slice) {
      chunks.push(`<${glyph.toString(16).padStart(4, '0')}> <${codePoint.toString(16).padStart(4, '0')}>`);
    }
    chunks.push('endbfchar');
  }
  return [
    '/CIDInit /ProcSet findresource begin',
    '12 dict begin',
    'begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '/CMapName /Adobe-Identity-UCS def',
    '/CMapType 2 def',
    '1 begincodespacerange',
    '<0000> <FFFF>',
    'endcodespacerange',
    ...chunks,
    'endcmap',
    'CMapName currentdict /CMap defineresource pop',
    'end',
    'end',
  ].join('\n');
}

/**
 * @param {Buffer[]} objects
 * @returns {Buffer}
 */
function assemblePdf(objects) {
  const header = Buffer.from('%PDF-1.4\n%\xFF\xFF\xFF\xFF\n');
  /** @type {Buffer[]} */
  const chunks = [header];
  /** @type {number[]} */
  const offsets = [0];
  let cursor = header.length;
  for (const object of objects) {
    offsets.push(cursor);
    chunks.push(object);
    cursor += object.length;
  }
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let index = 1; index <= objects.length; index += 1) {
    xref += `${String(offsets[index]).padStart(10, '0')} 00000 n \n`;
  }
  chunks.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${cursor}\n%%EOF\n`));
  return Buffer.concat(chunks);
}

/**
 * @param {number} id
 * @param {string} body
 * @returns {Buffer}
 */
function plainObject(id, body) {
  return Buffer.from(`${id} 0 obj\n${body}\nendobj\n`);
}

/**
 * @param {number} id
 * @param {string} dict
 * @param {Buffer|string} data
 * @returns {Buffer}
 */
function streamObject(id, dict, data) {
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(data);
  return Buffer.concat([
    Buffer.from(`${id} 0 obj\n<< ${dict} /Length ${payload.length} >>\nstream\n`),
    payload,
    Buffer.from('\nendstream\nendobj\n'),
  ]);
}

/**
 * @param {readonly string[]} lines
 * @returns {{ bytes: Buffer, text: string, textSha256: string }}
 */
export function buildNativeTextPdf(lines) {
  const faceBytes = readFileSync(FONT_PATH);
  const wrapped = layoutLines(lines);
  const commands = ['BT', `/F1 ${FONT_SIZE} Tf`, '0 Tr', '0 0 0 rg',
    `${MARGIN} ${PAGE_HEIGHT - MARGIN - FONT_SIZE} Td`, `${LEADING} TL`,
    ...wrapped.flatMap((line) => [`<${encodeRun(line).hex}> Tj`, 'T*']), 'ET'].join('\n');
  /** @type {Map<number, number>} */
  const glyphs = new Map();
  for (const symbol of new Set(wrapped.join(''))) {
    const codePoint = symbol.codePointAt(0);
    const glyph = fontOf().glyphId(codePoint);
    if (glyphs.has(glyph)) throw new Error('Ambiguous Unicode mapping in the PDF font');
    glyphs.set(glyph, codePoint);
  }
  const widths = [...glyphs.keys()].sort((left, right) => left - right).flatMap((glyph) => {
    const width = Math.round((fontOf().advance(glyph) * 1000) / fontOf().unitsPerEm);
    return [glyph, `[${width}]`];
  });
  const bytes = assemblePdf([
    plainObject(1, '<< /Type /Catalog /Pages 2 0 R >>'),
    plainObject(2, '<< /Type /Pages /Count 1 /Kids [3 0 R] >>'),
    plainObject(3, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>`),
    streamObject(4, '', commands),
    plainObject(5, '<< /Type /Font /Subtype /Type0 /BaseFont /Roboto /Encoding /Identity-H /DescendantFonts [6 0 R] /ToUnicode 9 0 R >>'),
    plainObject(6, `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Roboto /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor 7 0 R /CIDToGIDMap /Identity /DW 500 /W [${widths.join(' ')}] >>`),
    plainObject(7, '<< /Type /FontDescriptor /FontName /Roboto /Flags 32 /FontBBox [-200 -300 1400 1100] /ItalicAngle 0 /Ascent 928 /Descent -244 /CapHeight 700 /StemV 80 /FontFile2 8 0 R >>'),
    streamObject(8, `/Length1 ${faceBytes.length}`, faceBytes),
    streamObject(9, '', toUnicode(glyphs)),
  ]);
  const audit = auditPdf(bytes);
  if (audit.header !== '%PDF-' || audit.textOperators < 1 || audit.hasImage || audit.invisible) {
    throw new Error('native PDF failed the visible-text audit');
  }
  return { bytes, text: lines.join('\n'), textSha256: sha256(lines.join('\n')) };
}

/**
 * @param {readonly string[]} lines
 * @returns {{ bytes: Buffer, text: string, textSha256: string, ink: number, width: number, height: number }}
 */
export function buildRasterPdf(lines) {
  if (!fontReady) {
    if (!GlobalFonts.registerFromPath(FONT_PATH, FONT_FAMILY)) throw new Error('Cannot load Roboto for the raster PDF');
    fontReady = true;
  }
  const width = PAGE_WIDTH * RASTER_SCALE;
  const height = PAGE_HEIGHT * RASTER_SCALE;
  const canvas = createCanvas(width, height);
  const context = canvas.getContext('2d');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, width, height);
  context.fillStyle = '#000000';
  context.scale(RASTER_SCALE, RASTER_SCALE);
  context.font = `${FONT_SIZE}px ${FONT_FAMILY}`;
  layoutLines(lines).forEach((line, index) => {
    context.fillText(line, MARGIN, MARGIN + FONT_SIZE + index * LEADING);
  });
  const pixels = new Uint8Array(width * height);
  const rgba = context.getImageData(0, 0, width, height).data;
  let ink = 0;
  for (let index = 0; index < pixels.length; index += 1) {
    const gray = rgba[index * 4];
    pixels[index] = gray;
    if (gray < 250) ink += 1;
  }
  if (ink < 40) throw new Error('raster PDF drew no visible ink');
  const compressed = deflateSync(pixels);
  const commands = `q\n${PAGE_WIDTH} 0 0 ${PAGE_HEIGHT} 0 0 cm\n/Im0 Do\nQ`;
  const bytes = assemblePdf([
    plainObject(1, '<< /Type /Catalog /Pages 2 0 R >>'),
    plainObject(2, '<< /Type /Pages /Count 1 /Kids [3 0 R] >>'),
    plainObject(3, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] /Contents 4 0 R /Resources << /XObject << /Im0 5 0 R >> >> >>`),
    streamObject(4, '', commands),
    streamObject(5, `/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode`, compressed),
  ]);
  const audit = auditPdf(bytes);
  if (audit.header !== '%PDF-' || audit.textOperators !== 0 || !audit.hasImage || audit.invisible) {
    throw new Error('raster PDF failed the image-only audit');
  }
  return {
    bytes, text: lines.join('\n'), textSha256: sha256(lines.join('\n')), ink, width, height,
  };
}

/**
 * @param {string} text
 * @returns {string}
 */
function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * @param {Buffer} bytes
 * @returns {{ header: string, textOperators: number, hasImage: boolean, invisible: boolean }}
 */
export function auditPdf(bytes) {
  const latin = bytes.toString('latin1');
  // * This producer emits a single page with an uncompressed, length-delimited content stream.
  const id = /\/Type\s+\/Page\b[^>]*\/Contents\s+(\d+)\s+0\s+R/u.exec(latin)?.[1];
  const stream = id && new RegExp('^' + id + ' 0 obj\\s*<<\\s*/Length (\\d+)\\s*>>\\s*stream\\r?\\n', 'm').exec(latin);
  if (!stream) throw new Error('Missing generated PDF page content stream');
  const start = stream.index + stream[0].length;
  const content = latin.slice(start, start + Number(stream[1])).replace(/%[^\r\n]*/gu, '');
  const blocks = [...content.matchAll(/\bBT\b([\s\S]*?)\bET\b/gu)];
  const textOperators = blocks.reduce((total, block) => total + (block[1].match(/\b(?:Tj|TJ)\b/gu)?.length ?? 0), 0);
  const hasImage = /\/Im0\s+Do\b/u.test(content);
  return {
    header: bytes.subarray(0, 5).toString('ascii'),
    textOperators,
    hasImage,
    invisible: /\b3\s+Tr\b|\b1\s+1\s+1\s+rg\b/u.test(content) || (hasImage && blocks.length > 0),
  };
}

/**
 * @param {{ bytes: Buffer, textSha256: string }} native
 * @param {{ bytes: Buffer, textSha256: string, ink: number }} raster
 * @param {readonly string[]} lines
 * @returns {void}
 */
export function assertMatchedPdf(native, raster, lines) {
  const text = lines.join('\n');
  if (native.textSha256 !== raster.textSha256 || native.textSha256 !== sha256(text)) {
    throw new Error('PDF pair does not share the visible text');
  }
  const nativeAudit = auditPdf(native.bytes);
  const rasterAudit = auditPdf(raster.bytes);
  if (nativeAudit.textOperators < 1 || nativeAudit.hasImage || nativeAudit.invisible) {
    throw new Error('native PDF is not a visible text layer');
  }
  if (rasterAudit.textOperators !== 0 || !rasterAudit.hasImage || rasterAudit.invisible || raster.ink < 40) {
    throw new Error('raster PDF is not an image-only visible control');
  }
}
