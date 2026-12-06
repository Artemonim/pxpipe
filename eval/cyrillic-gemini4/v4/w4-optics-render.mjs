import { readFileSync, writeFileSync } from 'node:fs';
import { GlobalFonts, createCanvas } from '@napi-rs/canvas';
import { FONT_PATH } from '../config.mjs';
import { TrueTypeFont } from '../ttf-provenance.mjs';
import { DENSE_GEOMETRY_SPECS } from '../v2/config-v2.mjs';
import { encodeGrayPngCustom } from '../v3/p1-renderers.mjs';
import { hash } from './w1-traffic.mjs';
import { PAIRS } from './w4-optics-plan.mjs';

const ASSETS = new URL('./w4-optics-assets/', import.meta.url);
export const FONTS = {
  mono: 'a0bf60ef0f83c5ed4d7a75d45838548b1f6873372dfac88f71804491898d138f',
  serif: 'd17d47f44e840eee017f839b27dff3c94c7afe7743eff308d4bd11f7018b69af',
};
export const LATIN = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
export const RUSSIAN = 'АБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯ';
const ALPHABETS = [LATIN, LATIN.toLowerCase(), RUSSIAN, RUSSIAN.toLowerCase()];
const GLYPHS = ALPHABETS.join('') + '0123456789.-:/';
export const LIVE = { fontPx: 24, width: 32, height: 36, baseline: 26 };
const Z3 = JSON.parse(readFileSync(new URL('../v3/p0-audit.json', import.meta.url), 'utf8'))
  .z3_render_and_unicode.homoglyph_and_confusable_pixel_audit;
const arms = ['shared', 'split'];

function register(kind, path) {
  const bytes = readFileSync(path);
  if (hash(bytes) !== FONTS[kind]) throw new Error('Optics font digest mismatch.');
  const family = 'PxOptics_' + FONTS[kind].slice(0, 20);
  if (!GlobalFonts.has(family) && (!GlobalFonts.register(bytes, family) || !GlobalFonts.has(family))) {
    throw new Error('Cannot register optics font.');
  }
  return { font: new TrueTypeFont(bytes), family };
}

/** Probe beyond all four cell boundaries before copying the glyph into a fixed-pitch atlas. */
function sprite(ctx, { font, family }, ch, { fontPx, width, height, baseline }) {
  const gid = font.glyphId(ch.codePointAt(0));
  if (!gid || !font.glyphInfo(gid).contourCount) throw new Error('Missing optics glyph ' + ch);
  ctx.font = fontPx + 'px "' + family + '"';
  const advance = font.advanceWidth(gid) * fontPx / font.unitsPerEm;
  if (!(Math.abs(ctx.measureText(ch).width - advance) <= 0.06)) throw new Error('Possible font fallback for ' + ch);
  const pad = 16;
  const w = width + 2 * pad, h = height + 2 * pad;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = '#000';
  ctx.fillText(ch, pad + width / 2, pad + baseline);
  const data = ctx.getImageData(0, 0, w, h).data;
  const pixels = new Uint8Array(width * height).fill(255);
  let left = width, right = -1;
  for (let i = 0; i < w * h; i++) {
    const value = data[4 * i];
    if (value === 255) continue;
    const x = i % w - pad, y = Math.floor(i / w) - pad;
    if (x < 0 || x >= width || y < 0 || y >= height) throw new Error('Clipped optics glyph ' + ch);
    pixels[y * width + x] = value;
    left = Math.min(left, x);
    right = Math.max(right, x);
  }
  if (right < left) throw new Error('Blank optics glyph ' + ch);
  return { pixels, left, right };
}

function atlas(geometry) {
  const mono = register('mono', FONT_PATH);
  const serif = register('serif', new URL('PT_Serif-Caption-Web-Regular.ttf', ASSETS));
  const ctx = createCanvas(geometry.width + 32, geometry.height + 32).getContext('2d');
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  const shared = new Map(), split = new Map();
  for (const ch of GLYPHS) {
    shared.set(ch, sprite(ctx, mono, ch, geometry));
    split.set(ch, /\p{Script=Cyrillic}/u.test(ch) ? sprite(ctx, serif, ch, geometry) : shared.get(ch));
  }
  return { shared, split };
}

// * Average disjoint 2x2 pixel squares in grayscale. This is a sensitivity model, not a provider resize claim.
function half(pixels, width) {
  const output = new Uint8Array(pixels.length / 4);
  for (let i = 0; i < output.length; i++) {
    const j = 2 * (i % (width / 2)) + 2 * width * Math.floor(i / (width / 2));
    output[i] = Math.round((pixels[j] + pixels[j + 1] + pixels[j + width] + pixels[j + width + 1]) / 4);
  }
  return output;
}

function compare(table, geometry, pitch) {
  const overhang = [...table].filter(([, s]) => s.left < (geometry.width - pitch) / 2
    || s.right >= (geometry.width + pitch) / 2).map(([ch]) => ch).join('');
  const comparisons = PAIRS.map(([a, b]) => {
    const x = table.get(a).pixels, y = table.get(b).pixels;
    const l1 = (u, v) => u.reduce((sum, value, i) => sum + Math.abs(value - v[i]), 0);
    return { pair: a + '/' + b, native_l1: l1(x, y), half_l1: l1(half(x, geometry.width), half(y, geometry.width)) };
  });
  return { checked: table.size, clipped: 0, outside_nominal_pitch: overhang,
    native_identical: comparisons.filter((p) => !p.native_l1).length,
    half_identical: comparisons.filter((p) => !p.half_l1).length, comparisons };
}

export function auditPixels() {
  const result = {};
  for (const id of ['G3T', 'G3R', 'G4T', 'live']) {
    const spec = DENSE_GEOMETRY_SPECS[id];
    const geometry = spec ? { fontPx: spec.fontPx, width: 16, height: 20, baseline: 14 } : LIVE;
    const pitch = spec ? spec.cellAdvanceX ?? 8 : LIVE.width;
    const original = Z3[id];
    if (spec && (original.homoglyph_byte_identical_count !== 18 || original.homoglyph_total !== 18
        || !PAIRS.every((pair, i) => original.homoglyph_identical_pairs[i] === pair.join('/')))) {
      throw new Error('Historical Z3 matrix drift.');
    }
    const tables = atlas(geometry);
    result[id] = { geometry, nominal_pitch: pitch, historical_sprite: original?.sprite_dims ?? null,
      historical_identical: original?.homoglyph_byte_identical_count ?? null,
      ...Object.fromEntries(arms.map((arm) => [arm, compare(tables[arm], geometry, pitch)])) };
  }
  return result;
}

function page(table, rows, columns) {
  const { width: w, height: h } = LIVE;
  const width = columns * w + 32, height = rows.length * h + 32;
  const pixels = new Uint8Array(width * height).fill(255);
  for (const [row, line] of rows.entries()) {
    if (line.length > columns) throw new Error('Oversized optics row.');
    for (const [col, ch] of [...line].entries()) {
      const glyph = table.get(ch).pixels;
      for (let y = 0; y < h; y++) {
        pixels.set(glyph.subarray(y * w, (y + 1) * w), (16 + row * h + y) * width + 16 + col * w);
      }
    }
  }
  return encodeGrayPngCustom(pixels, width, height);
}

/** The exact encoded buffers are reused across disclosures and tiers. */
export function renderFixtures(fixtures) {
  const tables = atlas(LIVE);
  const alphabet = ALPHABETS.flatMap((line, i) => [...(i === 2 ? [''] : []), ...line.match(/.{1,11}/gu)]);
  return Object.fromEntries(arms.map((arm) => [arm, {
    alphabet: page(tables[arm], alphabet, 11),
    targets: fixtures.map((rows) => page(tables[arm], rows, 9)),
  }]));
}

export function saveSamples(images) {
  for (const arm of arms) {
    const { alphabet, targets } = images[arm];
    for (const [kind, bytes] of [['alphabet', alphabet], ['target', targets[0]]]) {
      const path = new URL(arm + '-' + kind + '.png', ASSETS);
      try { writeFileSync(path, bytes, { flag: 'wx' }); }
      catch (error) {
        if (error.code !== 'EEXIST' || !readFileSync(path).equals(bytes)) throw error;
      }
    }
  }
}
