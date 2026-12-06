import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { hash } from './w1-traffic.mjs';
import { loadFamily } from './w4-optics-families-render.mjs';
import { FIXTURES } from './w4-optics-natural-design.mjs';
import { glyphLookup, page } from './w4-optics-natural-render.mjs';
import { digest } from './w4-optics-plan.mjs';
import { ANCHOR, ASSETS, CARDS, COUNT, FONTS, PROBES, SPEC, filename, studyId }
  from './w4-optics-families-dash-design.mjs';
import { ROI, buildDashPlan, distance, historicalPages, rasterCheck } from './w4-optics-families-dash-plan.mjs';

const frozen = new URL('./w4-optics-families-dash-manifest.mjs', import.meta.url);

// * Reconstruct the isolated grayscale mask from the font probe to bound even anti-aliased overhang.
function verifyInk(ink, mask) {
  const expected = Buffer.alloc(mask.length, 255);
  const xs = [], ys = [];
  for (const [dx, dy, value] of ink) {
    const x = SPEC.pad + dx, y = SPEC.pad + SPEC.line + dy;
    if (x <= ROI.x || x >= ROI.x + ROI.width - 1 || y < ROI.y || y >= ROI.y + ROI.height) {
      throw new Error('Dash probe outside the isolated region.');
    }
    expected[(y - ROI.y) * ROI.width + x - ROI.x] = value;
    xs.push(x);
    ys.push(y);
  }
  if (!expected.equals(mask)) throw new Error('Decoded glyph differs from font probe.');
  return { pixels: ink.length, left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) };
}

// * Upper triangles cover both within-font and across-font pairs for every code point, including cross-code ties.
function compare(samples) {
  const masks = samples.map(({ mask }) => mask);
  const pairs = masks.map((a, i) => masks.slice(i + 1).map((b) => distance(a, b)));
  const groups = Map.groupBy(samples, (s) => s.sha256);
  return { labels: samples.map(({ mask, ...label }) => label),
    pixel_l1: pairs.map((row) => row.map((p) => p.l1)), changed_pixels: pairs.map((row) => row.map((p) => p.changed)),
    equivalent: [...groups.values()].filter((g) => g.length > 1).map((g) => g.map((s) => [s.font, s.code])) };
}

export function renderDash() {
  const { controls, fonts: prior } = historicalPages();
  const fonts = Object.fromEntries(FONTS.map((name) => [name, loadFamily(name)]));
  const lookup = glyphLookup(SPEC, fonts, (name) => name);
  const manifest = { version: 1, geometry: SPEC, roi: ROI, fonts: {}, pages: {}, probes: {} };
  for (const [name, { audit }] of Object.entries(fonts)) {
    if (Object.keys(audit).some((k) => audit[k] !== prior[name][k])) throw new Error('Font identity drift for ' + name);
    manifest.fonts[name] = audit;
  }
  const images = new Map();
  for (const key of CARDS) {
    const check = rasterCheck(key, controls.get(key).png);
    const samples = [];
    for (const font of FONTS) {
      for (const [code, ch] of Object.entries(PROBES)) {
        const ink = lookup(font, ch);
        const { audit, png } = page(FIXTURES.get(key), font, SPEC, (_, c) =>
          c === '—' ? ink : lookup(/\p{Script=Cyrillic}/u.test(c) ? ANCHOR.cyrillic : ANCHOR.latin, c));
        if (!png) throw new Error('Contact in dash probe for ' + key + '/' + font + '/' + code);
        const { mask, audit: raster } = check(png, font === ANCHOR.latin && ch === '—');
        samples.push({ font, code, sha256: raster.mask_sha256, ...verifyInk(ink, mask), mask });
        if (ch !== '—') continue;
        const name = filename(key, font);
        manifest.pages[name] = { ...audit, sha256: hash(png), raster };
        images.set(name, png);
      }
    }
    manifest.probes[key] = compare(samples);
  }
  return { images, manifest, controls };
}

async function freeze({ images, manifest, controls }) {
  const nonces = existsSync(frozen) ? (await import(frozen.href)).NONCES
    : Array.from({ length: COUNT }, () => randomBytes(16).toString('hex'));
  const { signatures } = buildDashPlan(images, nonces, controls);
  const fingerprint = digest(manifest);
  const id = studyId(fingerprint, nonces, signatures);
  const array = (name, values) => ['export const ' + name + ' = Object.freeze([',
    ...values.map((v) => "  '" + v + "',"), ']);'];
  const source = [
    '// * Immutable session IDs and ordered reservation fingerprints for the dash series.',
    "export const PLAN_ID = '" + id + "';",
    "export const MANIFEST = '" + fingerprint + "';",
    ...array('NONCES', nonces), ...array('SIGNATURES', signatures), '',
  ].join('\n');
  const save = (file, data) => {
    try { writeFileSync(file, data, { flag: 'wx' }); }
    catch (error) {
      if (error.code !== 'EEXIST' || !readFileSync(file).equals(Buffer.from(data))) throw error;
    }
  };
  mkdirSync(ASSETS, { recursive: true });
  for (const [name, png] of images) save(new URL(name, ASSETS), png);
  save(new URL('manifest.json', ASSETS), JSON.stringify(manifest, null, 2) + '\n');
  save(frozen, source);
  return { plan_sha256: id, manifest_sha256: fingerprint, cards: images.size, slots: signatures.length };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { freeze: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
  if (values.help) console.log('Usage: node w4-optics-families-dash-render.mjs [--freeze]  Audit or freeze cards and sessions.');
  else {
    const rendered = renderDash();
    console.log(JSON.stringify(values.freeze ? await freeze(rendered) : rendered.manifest, null, 2));
  }
}
