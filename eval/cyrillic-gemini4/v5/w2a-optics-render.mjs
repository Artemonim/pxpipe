import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas, GlobalFonts, loadImage } from '@napi-rs/canvas';
import { loadDenseGeometry, layoutDenseText, rasterizeDenseText, encodePagesParallel } from '../v2/dense-renderer.mjs';
import { buildHollowZeroGeometry, renderDetailLowWedgePng } from '../v3/optics-renderer.mjs';
import { renderResolutionWedgePng } from '../v3/p1-renderers.mjs';
import { extractRussianFactsheetV3 } from '../v3/factsheet-v3.mjs';
import { googleImagePart, googleVideoPart } from './client-v5.mjs';
import { digest, fontText, range } from './w2a-optics-fixtures.mjs';

const W = 1568, H = 728;
const MONO = 'JetBrains Mono', SERIF = 'PT Serif Caption';
const asset = (name) => fileURLToPath(new URL(name, import.meta.url));
const systemFace = (file) => join(process.env.SystemRoot ?? 'C:/Windows', 'Fonts', file);
// * Regular face revisions match W4 families. The footer uses the separate Windows bold face.
const FACES = {
  [MONO]: [asset('../../../assets/JetBrainsMono-Regular.ttf'), 'a0bf60ef0f83c5ed4d7a75d45838548b1f6873372dfac88f71804491898d138f'],
  [SERIF]: [asset('../v4/w4-optics-assets/PT_Serif-Caption-Web-Regular.ttf'), 'd17d47f44e840eee017f839b27dff3c94c7afe7743eff308d4bd11f7018b69af'],
  Arial: [systemFace('arial.ttf'), '5f9f2d8104ad5e69e1be8107224063dc8c36f9e24680b2f9be324244c0b424a1'],
  Georgia: [systemFace('georgia.ttf'), '38dffcaf1fac89492f7c56c600a14daf36ae42f7c21985cd4134ae113124a58f'],
  'Times New Roman': [systemFace('times.ttf'), 'fbb57cdb0079137adc0e478913ca134dfee02aa2ef443738ec5e839bf97a1f7f'],
  'Segoe UI': [systemFace('segoeui.ttf'), '8134dbcd09e7b123c9a7f229d49cffbcb01352cc72ea5e1076b65d0dca9f73cd'],
  'Arial Bold': [systemFace('arialbd.ttf'), '3680a1bbffab914f36b27d5fd97b193de5bccfab882c41b41b5f8f99457b4820'],
};
const registered = new Map();
let baseGeometry;
export async function geometry() {
  baseGeometry ??= loadDenseGeometry('G3T').then((g) => ({ ...g, reflow: false }));
  return baseGeometry;
}

function font(family) {
  if (registered.has(family)) return registered.get(family);
  const [path, expected] = FACES[family];
  const hint = family + ' at ' + path + ' (required SHA-256 ' + expected + ')';
  let bytes;
  try { bytes = readFileSync(path); }
  catch (cause) { throw new Error('Cannot read pinned optical face ' + hint, { cause }); }
  const sha = digest(bytes);
  if (sha !== expected) throw new Error('Optical font revision mismatch for ' + hint + ', found ' + sha);
  const alias = 'W2A_' + sha;
  if (!GlobalFonts.register(bytes, alias) || !GlobalFonts.has(alias)) throw new Error('Cannot register optical face ' + hint);
  registered.set(family, alias);
  return alias;
}

export const HYBRID_TAIL_LIMIT = 0.6;

export function denseLayout(fixture, g) {
  const layout = layoutDenseText(fixture.pages[0], g);
  const pages = layout.pages.map((lines) => lines.join('\n'));
  if (pages.join('\n') !== fixture.pages[0] || pages.length !== fixture.dense_pages) throw new Error('Dense pagination changed the source layout');
  return { pages, tail_fill: layout.pages.at(-1).length / g.rows };
}

function surface(w, h, bg = '#fff') {
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = '#111';
  ctx.textBaseline = 'top';
  return ctx;
}

function pixels(ctx) {
  const { width, height } = ctx.canvas;
  const rgba = ctx.getImageData(0, 0, width, height).data;
  return { width, height, pixels: Uint8Array.from({ length: width * height }, (_, i) => rgba[4 * i]) };
}

// * The same measured advances drive line breaking and drawing, including the explicit dash face.
function typeset(ctx, text, { px, family, dash = family, bold = false, top = 8, bottom = ctx.canvas.height - 6 }) {
  const margin = 8, limit = ctx.canvas.width - margin;
  const pitch = Math.ceil(px * 1.22);
  let x = margin, y = top;
  const setFont = (s) => { ctx.font = (bold ? 'bold ' : '') + px + 'px "' + font(s) + '"'; };
  for (const line of text.split('\n')) {
    x = margin;
    for (const token of line.match(/—|[^\s—]+|[^\S\n]+/gu) ?? []) {
      setFont(token === '—' ? dash : family);
      const advance = ctx.measureText(token).width;
      if (advance > limit - margin) throw new Error('Unbreakable optical token exceeds width');
      if (x + advance > limit) { y += pitch; x = margin; }
      if (y + pitch > bottom) throw new Error('Optical page overflow at row ' + y);
      ctx.fillText(token, x, y);
      x += advance;
    }
    y += pitch;
  }
  return y;
}

async function chart(f) {
  const ctx = surface(f.width, f.height);
  if (f.kind !== 'mira') {
    const render = f.kind === 'v1' ? renderResolutionWedgePng : renderDetailLowWedgePng;
    ctx.drawImage(await loadImage((await render(f.width, f.height)).bytes), 0, 0);
  } else {
    ctx.font = '12px "' + font(MONO) + '"';
    f.bands.forEach((b, i) => {
      const top = 6 + Math.floor(i * (f.height - 12) / f.bands.length);
      ctx.fillStyle = '#000';
      ctx.fillText(b.tag, 4, top);
      [...b.code].forEach((symbol, j) => {
        const start = 38 + j * Math.floor((f.width - 40) / 5);
        for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) {
          const dx = Math.floor(x / b.sizePx), dy = Math.floor(y / b.sizePx);
          if ((symbol === 'H' ? dy : symbol === 'V' ? dx : dx + dy) % 2 === 0) ctx.fillRect(start + x, top + y, 1, 1);
        }
      });
    });
  }
  return pixels(ctx);
}

function receipt(frame, index) {
  const ctx = surface(288, 180, '#373737');
  ctx.fillStyle = '#b3b3b3';
  ctx.fillRect(6, 4, 276, 172);
  ctx.fillStyle = '#454545';
  ctx.font = frame.px + 'px "' + font(MONO) + '"';
  frame.lines.forEach((line, j) => ctx.fillText(line, 11, 8 + j * (frame.px + 3)));
  ctx.fillText('Лист ' + (index + 1), 214, 153);
  const page = pixels(ctx);
  let noise = frame.noise;
  for (let i = 0; i < page.pixels.length; i++) {
    noise = (Math.imul(noise, 1664525) + 1013904223) >>> 0;
    page.pixels[i] += (noise >>> 27) - 16 + Math.round(9 * Math.sin(Math.floor(i / 288) * .38));
  }
  return page;
}

function sheet(frames) {
  const cols = Math.ceil(Math.sqrt(frames.length)), rows = Math.ceil(frames.length / cols);
  const { width, height } = frames[0];
  const w = cols * width, h = rows * height;
  const data = new Uint8Array(w * h).fill(55);
  frames.forEach((frame, i) => {
    for (let j = 0; j < height; j++) data.set(frame.pixels.subarray(j * width, (j + 1) * width),
      (Math.floor(i / cols) * height + j) * w + (i % cols) * width);
  });
  return { width: w, height: h, pixels: data };
}

function video(frames, executable = 'ffmpeg') {
  const { width, height } = frames[0];
  const proc = spawnSync(executable, ['-hide_banner', '-loglevel', 'error', '-f', 'rawvideo', '-pixel_format', 'gray',
    '-video_size', width + 'x' + height, '-framerate', '1', '-i', 'pipe:0', '-map_metadata', '-1', '-an',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '18', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1'],
  { input: Buffer.concat(frames.map((p) => p.pixels)), windowsHide: true, maxBuffer: 30_000_000 });
  if (proc.error) throw proc.error;
  if (proc.status !== 0) throw new Error('Receipt video encoding failed: ' + proc.stderr.toString().slice(-500));
  return proc.stdout;
}

const textPart = (text) => ({ text });
const labeled = (pages, ids) => ids.map((id) => '[Лист ' + id + ']\n' + pages[id - 1]).join('\n\n');

/** Prepares exactly the substrate sent on one physical leg; IDs always refer to original pages. */
export async function prepareSubstrate(job, arm = job.arm, selected = null, options = {}) {
  const f = job.fixture;
  const g = await geometry();
  const layout = f.kind === 'dense' ? denseLayout(f, g) : null;
  const pages = layout?.pages ?? f.pages;
  let factsheet;
  const ids = selected ?? range(pages.length).map((i) => i + 1);
  const parts = [], media = [];
  const meta = { pages: pages.length, page_ids: ids, source_sha256: digest(JSON.stringify(f.bands ?? f.pages)),
    tail_fill: layout?.tail_fill ?? null };
  if (f.kind === 'fonts' && arm !== 'no_context') meta.normalized = ['g3t', 'hollow0', 'pt_normalized_arial'].includes(arm);
  async function images(rasters, levels, labels = []) {
    const encoded = await encodePagesParallel('webplossless', rasters);
    encoded.forEach(({ bytes, width, height }, j) => {
      if (labels[j]) parts.push(textPart('[Лист ' + labels[j] + ']'));
      parts.push(googleImagePart(bytes, 'image/webp', 'MEDIA_RESOLUTION_' + levels[j].toUpperCase()));
      media.push({ width, height, level: levels[j], bytes: bytes.length, sha256: digest(bytes) });
    });
  }
  if (arm === 'text') parts.push(textPart(labeled(pages, ids)));
  else if (arm === 'no_context') meta.page_ids = [];
  else if (f.bands) {
    meta.pages = 1; meta.page_ids = [1];
    await images([await chart(f)], [arm]);
  } else if (f.kind === 'receipts') {
    const frames = ids.map((p) => receipt(f.frames[p - 1], p - 1));
    meta.frame_sha256 = frames.map((p) => digest(p.pixels));
    if (arm === 'mp4_1fps') {
      const bytes = video(frames, options.ffmpeg);
      parts.push(googleVideoPart(bytes));
      media.push({ mime: 'video/mp4', width: frames[0].width, height: frames[0].height, frames: ids.length,
        fps: 1, bytes: bytes.length, sha256: digest(bytes) });
    } else if (arm.startsWith('contact_sheet_')) await images([sheet(frames)], [arm.endsWith('medium') ? 'medium' : 'high']);
    else await images(frames, ids.map(() => arm === 'reload_high' ? 'high' : 'low'), ids);
    meta.font_px = ids.map((id) => f.frames[id - 1].px);
  } else if (f.kind === 'dense') {
    const rasters = rasterizeDenseText(f.pages[0], g);
    if (arm === 'hybrid' && meta.tail_fill < HYBRID_TAIL_LIMIT) {
      const tail = pages.length;
      await images(rasters.slice(0, -1), ids.slice(1).map(() => 'low'), ids.slice(0, -1));
      parts.push(textPart(labeled(pages, [tail])));
      meta.tail_text_chars = pages.at(-1).length;
      meta.tail_sha256 = digest(pages.at(-1));
    } else if (arm === 'tile_2low') {
      const cut = g.padY + Math.ceil(g.rows / 2) * g.cellPitchH;
      const tiles = rasters.flatMap(({ width, height, pixels: data }) => [[0, cut], [cut, height]].map(([y, end]) => ({
        width, height: end - y, pixels: data.subarray(width * y, width * end) })));
      await images(tiles, tiles.map(() => 'low'), ids.flatMap((id) => [id, id]));
    } else {
      const density = pages.map((page) => (page.match(/\d/gu) ?? []).length / page.length);
      if (arm === 'mixed') meta.digit_fractions = density;
      const levels = rasters.map((_, j) => arm === 'mixed' ? (j === density.indexOf(Math.max(...density)) ? 'high' : 'low')
        : arm === 'high' ? 'high' : 'low');
      await images(rasters, levels, ids);
    }
  } else if (f.kind === 'fonts' && ['g3t', 'hollow0'].includes(arm)) {
    const geo = arm === 'hollow0' ? buildHollowZeroGeometry(g) : g;
    const source = fontText(pages[0], meta.normalized);
    await images(rasterizeDenseText(source, geo), ['low'], [1]);
    meta.typeface = MONO; meta.font_id = geo.fontSha256;
  } else {
    const portrait = arm.startsWith('portrait_');
    const width = portrait ? H : W, height = portrait ? W : H;
    const levels = ids.map(() => arm.endsWith('medium') ? 'medium' : 'low');
    const rasters = ids.map((id) => {
      const ctx = surface(width, height);
      let src = pages[id - 1];
      const spec = { px: 10, family: MONO };
      if (f.kind === 'portrait') spec.px = 12;
      if (f.kind === 'fonts') {
        spec.family = arm.startsWith('pt_') ? SERIF : arm.startsWith('georgia') ? 'Georgia' : 'Times New Roman';
        spec.dash = arm.endsWith('segoe') ? 'Segoe UI' : 'Arial';
        src = fontText(src, meta.normalized);
        meta.typeface = spec.family; meta.dash_face = spec.dash;
        meta.font_id = font(spec.family); meta.dash_font_id = font(spec.dash);
      }
      const end = typeset(ctx, src, spec);
      if (f.kind === 'footer') {
        factsheet = extractRussianFactsheetV3(src, { maxChars: 980 }).text;
        meta.fs_sha256 = digest(factsheet); meta.fs_chars = factsheet.length;
        if (arm.startsWith('footer_')) {
          const top = Math.max(end + 6, 380);
          typeset(ctx, factsheet.replaceAll('\n', '   '), { top, family: 'Arial Bold', px: 22, bold: true });
          meta.footer_font_id = font('Arial Bold');
          meta.footer_px = 22;
        }
      }
      return pixels(ctx);
    });
    await images(rasters, levels, ids);
    if (arm.startsWith('external_fs_')) parts.push(textPart(factsheet));
  }
  return { parts, pages, meta: { ...meta, media } };
}
