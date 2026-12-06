import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { GlobalFonts, createCanvas } from '@napi-rs/canvas';
import { FONT_PATH } from '../config.mjs';
import { TrueTypeFont } from '../ttf-provenance.mjs';
import { DENSE_GEOMETRY_SPECS } from '../v2/config-v2.mjs';
import { encodeGrayPngCustom } from '../v3/p1-renderers.mjs';
import { hash } from './w1-traffic.mjs';
import { ARMS } from './w4-optics-plan.mjs';
import { FONTS } from './w4-optics-render.mjs';
import { DENSE, EPISODES, GEOMETRY } from './w4-optics-natural-design.mjs';

function load(kind, path) {
  const bytes = readFileSync(path);
  if (hash(bytes) !== FONTS[kind]) throw new Error('Font digest mismatch.');
  const family = 'PxOptics_' + FONTS[kind].slice(0, 20);
  if (!GlobalFonts.has(family) && (!GlobalFonts.register(bytes, family) || !GlobalFonts.has(family))) {
    throw new Error('Cannot register optics font.');
  }
  return { font: new TrueTypeFont(bytes), family };
}

// * Probe a padded surface. Keep all gray fringes, including overhang beyond the nominal pitch.
function glyphs(spec) {
  const fonts = { mono: load('mono', FONT_PATH),
    serif: load('serif', new URL('./w4-optics-assets/PT_Serif-Caption-Web-Regular.ttf', import.meta.url)) };
  return glyphLookup(spec, fonts, (arm, ch) => arm === 'split' && /\p{Script=Cyrillic}/u.test(ch) ? 'serif' : 'mono');
}

export function glyphLookup({ fontPx, pitch, baseline, line }, fonts, fontFor) {
  const cache = new Map();
  const pad = 24, width = pitch + 2 * pad, height = line + 2 * pad;
  const ctx = createCanvas(width, height).getContext('2d');
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  return (arm, ch) => {
    const kind = fontFor(arm, ch);
    const key = kind + ch;
    if (cache.has(key)) return cache.get(key);
    const { font, family } = fonts[kind];
    const id = font.glyphId(ch.codePointAt(0));
    ctx.font = fontPx + 'px "' + family + '"';
    if (!id || !font.glyphInfo(id).contourCount
        || !(Math.abs(ctx.measureText(ch).width - font.advanceWidth(id) * fontPx / font.unitsPerEm) <= 0.06)) {
      throw new Error('Missing glyph or fallback for ' + key);
    }
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = '#000';
    ctx.fillText(ch, pad + pitch / 2, pad + baseline);
    const data = ctx.getImageData(0, 0, width, height).data;
    const ink = [];
    for (let i = 0; i < width * height; i++) {
      const x = i % width, y = Math.floor(i / width), value = data[4 * i];
      if (value === 255) continue;
      if (!x || !y || x === width - 1 || y === height - 1) throw new Error('Clipped probe.');
      ink.push([x - pad, y - pad, value]);
    }
    if (!ink.length) throw new Error('Empty glyph.');
    cache.set(key, ink);
    return ink;
  };
}

// * The occupancy check compares different glyphs only. No sample may be overwritten or touch a dark neighbor.
export function page({ key, rows }, arm, spec, lookup) {
  const { pitch, line, pad } = spec;
  const width = Math.max(...rows.map((s) => [...s].length)) * pitch + 2 * pad;
  const height = rows.length * line + 2 * pad;
  const pixels = new Uint8Array(width * height).fill(255);
  const bounds = { left: width, top: height, right: -1, bottom: -1 };
  const contacts = new Set();
  let overhang = 0, glyphs = 0, overlaps = 0, touching = 0;
  for (const [row, text] of rows.entries()) {
    for (const [col, ch] of [...text].entries()) {
      if (ch === ' ') continue;
      const ink = lookup(arm, ch);
      glyphs++;
      if (ink.some(([x]) => x < 0 || x >= pitch)) overhang++;
      const origin = (pad + row * line) * width + pad + col * pitch;
      for (const [dx, dy, value] of ink) {
        const x = pad + col * pitch + dx, y = pad + row * line + dy;
        if (x < 1 || y < 1 || x >= width - 1 || y >= height - 1 || dy < 0 || dy >= line) {
          throw new Error('Glyph outside image or line ' + key + '/' + ch);
        }
        bounds.left = Math.min(bounds.left, x);
        bounds.top = Math.min(bounds.top, y);
        bounds.right = Math.max(bounds.right, x);
        bounds.bottom = Math.max(bounds.bottom, y);
        const k = origin + dy * width + dx;
        if (pixels[k] < 255) { overlaps++; contacts.add(text.slice(col - 1, col + 1)); }
        if (value < 128) {
          for (const d of [-width, 0, width]) {
            if (pixels[k + d - 1] < 128 || pixels[k + d] < 128 || pixels[k + d + 1] < 128) {
              touching++; contacts.add(text.slice(col - 1, col + 1)); break;
            }
          }
        }
      }
      for (const [x, y, value] of ink) pixels[origin + y * width + x] = value;
    }
  }
  const audit = { key, arm, width, height, glyphs, overhang, bounds, overlaps, touching, contacts: [...contacts] };
  return { audit, png: overlaps || touching ? null : encodeGrayPngCustom(pixels, width, height) };
}

export function renderNatural() {
  const dense = DENSE_GEOMETRY_SPECS.G3R;
  if (GEOMETRY.dense.fontPx !== dense.fontPx || GEOMETRY.dense.line !== dense.targetCellH
      || GEOMETRY.dense.pitch !== 8) throw new Error('G3R geometry drift.');
  const pages = new Map(), pixels = [];
  for (const [layer, spec] of Object.entries(GEOMETRY)) {
    const lookup = glyphs(spec);
    for (const entry of EPISODES) {
      if (layer === 'dense' && !DENSE.includes(entry.key)) continue;
      for (const arm of ARMS) {
        const { audit, png } = page(entry, arm, spec, lookup);
        pixels.push({ layer, ...audit });
        pages.set([layer, entry.key, arm].join('/'), png);
      }
    }
  }
  const invalid = pixels.filter((r) => r.overlaps || r.touching);
  if (invalid.length) throw new Error('Glyph contacts: ' + JSON.stringify(invalid));
  return { pages, pixels };
}

export function saveNaturalSamples(pages) {
  const folder = new URL('./w4-optics-natural-assets/', import.meta.url);
  mkdirSync(folder, { recursive: true });
  for (const [key, bytes] of pages) {
    if (!key.includes('-1/')) continue;
    const path = new URL(key.replaceAll('/', '-') + '.png', folder);
    try { writeFileSync(path, bytes, { flag: 'wx' }); }
    catch (error) {
      if (error.code !== 'EEXIST' || !readFileSync(path).equals(bytes)) throw error;
    }
  }
}

if (import.meta.main) {
  const { pixels } = renderNatural();
  console.log(JSON.stringify({ geometry: GEOMETRY, pixels }));
}
