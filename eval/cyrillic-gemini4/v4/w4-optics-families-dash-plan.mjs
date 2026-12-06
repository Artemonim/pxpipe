import { readFileSync } from 'node:fs';
import { isDeepStrictEqual as same } from 'node:util';
import { crc32, inflateSync } from 'node:zlib';
import { hash } from './w1-traffic.mjs';
import { schedule as familySchedule } from './w4-optics-families-design.mjs';
import { MANIFEST as FAMILY_MANIFEST, SIGNATURES as FAMILY_SIGNATURES } from './w4-optics-families-manifest.mjs';
import { readPages, request } from './w4-optics-families-plan.mjs';
import { FIXTURES } from './w4-optics-natural-design.mjs';
import { digest } from './w4-optics-plan.mjs';
import { ANCHOR, ASSETS, CARDS, FONTS, SPEC, filename, schedule } from './w4-optics-families-dash-design.mjs';

// * Include the left margin and half the following blank cell. Wide em dashes may exceed the nominal pitch.
const { pad, line, pitch } = SPEC;
export const ROI = { x: 0, y: pad + line, width: pad + 1.5 * pitch, height: line };

// * Decode the frozen encoder's specific PNG subset independently of canvas and the glyph compositor.
function pixels(png, width, height) {
  const invalid = () => { throw new Error('Expected an unfiltered 8-bit grayscale card without extra chunks.'); };
  if (png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') invalid();
  let at = 8;
  const chunk = (name) => {
    const length = png.readUInt32BE(at);
    const end = at + 8 + length;
    if (png.toString('latin1', at + 4, at + 8) !== name || crc32(png.subarray(at + 4, end)) !== png.readUInt32BE(end)) invalid();
    const bytes = png.subarray(at + 8, end);
    at = end + 4;
    return bytes;
  };
  const header = chunk('IHDR');
  if (header.readUInt32BE() !== width || header.readUInt32BE(4) !== height
      || header.subarray(8).toString('hex') !== '0800000000') invalid();
  const size = (width + 1) * height;
  const scan = inflateSync(chunk('IDAT'), { maxOutputLength: size });
  if (chunk('IEND').length || at !== png.length || scan.length !== size) invalid();
  const decoded = Buffer.alloc(width * height);
  for (let y = 0; y < height; y++) {
    const start = y * (width + 1);
    if (scan[start] !== 0) invalid();
    scan.copy(decoded, y * width, start + 1, start + 1 + width);
  }
  return decoded;
}

export function distance(a, b) {
  let l1 = 0, changed = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) { changed++; l1 += Math.abs(a[i] - b[i]); }
  }
  return { changed, l1 };
}

// * Expand the packed upper triangle only for summaries, keeping ties in the full matrix.
export function probeSummary({ labels, pixel_l1, changed_pixels, equivalent }) {
  const pairs = pixel_l1.flatMap((row, i) => row.map((l1, k) => {
    const a = labels[i], b = labels[i + k + 1];
    return { a: [a.font, a.code], b: [b.font, b.code], l1, changed: changed_pixels[i][k] };
  }));
  const stats = (group) => ({ pairs: group.length, min_l1: Math.min(...group.map((p) => p.l1)),
    max_l1: Math.max(...group.map((p) => p.l1)), closest: group.toSorted((a, b) => a.l1 - b.l1)[0] });
  return { masks: labels.length, equivalent,
    within_font: stats(pairs.filter((p) => p.a[0] === p.b[0])),
    across_fonts: stats(pairs.filter((p) => p.a[0] !== p.b[0])),
    em_across_fonts: stats(pairs.filter((p) => p.a[1] === 'U+2014' && p.b[1] === 'U+2014')) };
}

export function rasterCheck(key, old) {
  const { rows } = FIXTURES.get(key);
  const width = Math.max(...rows.map((s) => [...s].length)) * pitch + 2 * pad;
  const height = rows.length * line + 2 * pad;
  const isolate = (png) => {
    const background = pixels(png, width, height);
    const mask = Buffer.alloc(ROI.width * ROI.height);
    for (let y = 0; y < ROI.height; y++) {
      const start = (ROI.y + y) * width + ROI.x;
      background.copy(mask, y * ROI.width, start, start + ROI.width);
      background.fill(255, start, start + ROI.width);
    }
    return { background, mask };
  };
  const reference = isolate(old);
  return (png, original = false) => {
    const { background, mask } = isolate(png);
    if (!background.equals(reference.background) || (original && !old.equals(png))) {
      throw new Error('Changes outside the dash or anchor drift for ' + key);
    }
    const audit = { mask_sha256: hash(mask), outside_changed: 0, vs_anchor: distance(reference.mask, mask) };
    return { mask, audit };
  };
}

export function historicalPages() {
  const { images, manifest } = readPages(FAMILY_MANIFEST);
  const prior = familySchedule();
  const controls = new Map();
  for (const key of CARDS) {
    const i = prior.findIndex((c) => c.key === key && c.arm === ANCHOR.arm && c.disclosure === 'none');
    const job = request(prior[i], images);
    if (digest(job.audit) !== FAMILY_SIGNATURES[i]) throw new Error('Prior no-hint request drift.');
    controls.set(key, { png: images.get(key + '/' + ANCHOR.arm), wire: job.wire });
  }
  return { controls, fonts: manifest.fonts };
}

export function buildDashPlan(images, nonces, controls) {
  const jobs = schedule(nonces).map((cell) => {
    const target = images.get(filename(cell.key, cell.dash));
    const job = request(cell, new Map([[cell.key + '/' + cell.arm, target]]), false, cell.nonce);
    const previous = JSON.parse(controls.get(cell.key).wire);
    previous.session_id = cell.nonce;
    previous.messages[0].content.at(-1).image_url.url = 'data:image/png;base64,' + target.toString('base64');
    if (JSON.stringify(previous) !== job.wire) throw new Error('Non-image request drift.');
    return job;
  });
  return { jobs, signatures: jobs.map(({ audit }) => digest(audit)) };
}

export function readDashPages(expected) {
  const manifest = JSON.parse(readFileSync(new URL('manifest.json', ASSETS), 'utf8'));
  if (digest(manifest) !== expected) throw new Error('Changed dash manifest.');
  const { controls } = historicalPages();
  const images = new Map();
  for (const key of CARDS) {
    const check = rasterCheck(key, controls.get(key).png);
    for (const font of FONTS) {
      const name = filename(key, font);
      const png = readFileSync(new URL(name, ASSETS));
      const page = manifest.pages[name];
      if (hash(png) !== page.sha256 || !same(check(png, font === ANCHOR.latin).audit, page.raster)) {
        throw new Error('Dash card drift for ' + name);
      }
      images.set(name, png);
    }
  }
  return { manifest, images, controls };
}
