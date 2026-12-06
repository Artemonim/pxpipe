import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { GlobalFonts } from '@napi-rs/canvas';
import { FONT_PATH } from '../config.mjs';
import { TrueTypeFont } from '../ttf-provenance.mjs';
import { hash } from './w1-traffic.mjs';
import { ARMS, ASSETS, GEOMETRIES, KEYS, LATIN, STRICT, studyId } from './w4-optics-families-design.mjs';
import { buildFamiliesPlan, samples } from './w4-optics-families-plan.mjs';
import { FIXTURES } from './w4-optics-natural-design.mjs';
import { glyphLookup, page } from './w4-optics-natural-render.mjs';
import { digest, PAIRS } from './w4-optics-plan.mjs';
import { FONTS, LATIN as ABC, RUSSIAN } from './w4-optics-render.mjs';

const system = (file) => join('C:/Windows/Fonts', file);
const sources = {
  'JetBrains Mono': [FONT_PATH, FONTS.mono],
  Arial: [system('arial.ttf'), '5f9f2d8104ad5e69e1be8107224063dc8c36f9e24680b2f9be324244c0b424a1'],
  Georgia: [system('georgia.ttf'), '38dffcaf1fac89492f7c56c600a14daf36ae42f7c21985cd4134ae113124a58f'],
  Consolas: [system('consola.ttf'), 'cf00b507b3286870cc5064ebd0633c303f70b491a4af25eec2d32df413db0179'],
  'PT Serif Caption': [new URL('./w4-optics-assets/PT_Serif-Caption-Web-Regular.ttf', import.meta.url), FONTS.serif],
  'Times New Roman': [system('times.ttf'), 'fbb57cdb0079137adc0e478913ca134dfee02aa2ef443738ec5e839bf97a1f7f'],
  Roboto: [new URL('Roboto.ttf', ASSETS), 'd7598e12c5dbef095ff8272cfc55da0250bd07fbdecbac8a530b9b277872a134'],
  'Segoe UI': [system('segoeui.ttf'), '8134dbcd09e7b123c9a7f229d49cffbcb01352cc72ea5e1076b65d0dca9f73cd'],
};
const license = '061402327a96aadb0bfb694a960ed289ecd38d383e396243831ab81feb109c41';
const alphabet = [ABC, ABC.toLowerCase(), RUSSIAN, RUSSIAN.toLowerCase()]
  .flatMap((s, i) => [...(i === 2 ? [''] : []), ...s.match(/.{1,11}/gu)]);
const byArm = new Map(ARMS.map((a) => [a.arm, a]));
function fontFor(arm, ch) {
  if (/\p{Script=Latin}/u.test(ch)) return byArm.get(arm).latin;
  if (/\p{Script=Cyrillic}/u.test(ch)) return byArm.get(arm).cyrillic;
  return LATIN[0];
}

function nameOf(font, id) {
  const { offset } = font.table('name');
  const storage = offset + font.u16(offset + 4);
  for (let i = 0; i < font.u16(offset + 2); i++) {
    const at = offset + 6 + i * 12;
    if (font.u16(at) !== 3 || font.u16(at + 4) !== 0x409 || font.u16(at + 6) !== id) continue;
    const start = storage + font.u16(at + 10);
    return new TextDecoder('utf-16be', { fatal: true }).decode(font.bytes.subarray(start, start + font.u16(at + 8)));
  }
  throw new Error('Missing English TTF name record ' + id);
}

export function loadFamily(name) {
  const [file, sha256] = sources[name];
  const bytes = readFileSync(file);
  if (hash(bytes) !== sha256) throw new Error('Missing pinned revision of ' + name);
  const font = new TrueTypeFont(bytes);
  const family = 'PxFamily_' + sha256.slice(0, 20);
  if (!GlobalFonts.has(family) && (!GlobalFonts.register(bytes, family) || !GlobalFonts.has(family))) {
    throw new Error('Cannot register ' + name);
  }
  const tableHash = (tag) => {
    const { offset, length } = font.table(tag);
    return hash(bytes.subarray(offset, offset + length));
  };
  const audit = { family: nameOf(font, 1), full_name: nameOf(font, 4), version: nameOf(font, 5), sha256,
    cmap_format: font.cmap.format, cmap_size: font.cmap.map.size, cmap_sha256: tableHash('cmap'),
    glyf_sha256: tableHash('glyf') };
  return { font, family, audit };
}

// * Collect only aggregate fingerprints and distances. The pack contains complete pages, never per-glyph bitmaps.
export function renderFamilies() {
  if (hash(readFileSync(new URL('OFL.txt', ASSETS))) !== license) throw new Error('Roboto license drift.');
  const fonts = Object.fromEntries(Object.keys(sources).map((name) => [name, loadFamily(name)]));
  const lookups = Object.fromEntries(Object.entries(GEOMETRIES).map(([k, v]) => [k, glyphLookup(v, fonts, fontFor)]));
  const distance = (arm, [a, b]) => {
    const delta = new Map();
    for (const ch of [a, b]) {
      for (const [x, y, value] of lookups.strict(arm, ch)) {
        const pos = x + y * 32;
        delta.set(pos, (delta.get(pos) ?? 0) + (ch === a ? 1 : -1) * (255 - value));
      }
    }
    return [...delta.values()].reduce((n, x) => n + Math.abs(x), 0);
  };
  const manifest = { version: 1, license_sha256: license, fonts: {}, pair_order: PAIRS,
    pair_pixel_l1: {}, pages: [] };
  const images = new Map();
  let offset = 0;
  for (const { arm } of ARMS) {
    for (const key of [...KEYS, STRICT, 'alphabet']) {
      const layer = KEYS.includes(key) ? 'main' : 'strict';
      const fixture = key === 'alphabet' ? { key, rows: alphabet } : FIXTURES.get(key);
      const { audit, png } = page(fixture, arm, GEOMETRIES[layer], lookups[layer]);
      if (!png || (layer === 'strict' && audit.overhang)) throw new Error('Unsafe geometry ' + JSON.stringify(audit));
      images.set(key + '/' + arm, png);
      manifest.pages.push({ ...audit, offset, bytes: png.length, sha256: hash(png) });
      offset += png.length;
    }
    manifest.pair_pixel_l1[arm] = PAIRS.map((p) => distance(arm, p));
  }
  for (const [name, { audit }] of Object.entries(fonts)) {
    const latin = LATIN.includes(name);
    const arm = ARMS.find((pair) => (latin ? pair.latin : pair.cyrillic) === name).arm;
    const letters = latin ? ABC : RUSSIAN;
    const samples = [...letters, ...letters.toLowerCase()].map((ch) => lookups.strict(arm, ch));
    manifest.fonts[name] = { ...audit, alphabet_size: samples.length, alphabet_pixels_sha256: digest(samples) };
  }
  if (new Set(Object.values(manifest.fonts).map((a) => a.alphabet_pixels_sha256)).size !== 8
      || new Set(manifest.pages.map((p) => p.sha256)).size !== images.size || images.size !== 128) {
    throw new Error('Indistinguishable families or missing pages.');
  }
  const pack = Buffer.concat([...images.values()]);
  manifest.pack_sha256 = hash(pack);
  return { images, pack, manifest };
}

function freeze({ images, pack, manifest }) {
  const { signatures } = buildFamiliesPlan(images);
  const fingerprint = digest(manifest);
  const id = studyId(fingerprint, signatures);
  const source = [
    '// * Frozen before dispatch. Each digest authenticates an entire ordered reservation audit.',
    "export const PLAN_ID = '" + id + "';",
    "export const MANIFEST = '" + fingerprint + "';",
    'export const SIGNATURES = Object.freeze([',
    ...signatures.map((s) => "  '" + s + "',"),
    ']);', '',
  ].join('\n');
  const save = (file, data) => {
    try { writeFileSync(file, data, { flag: 'wx' }); }
    catch (error) {
      if (error.code !== 'EEXIST' || !readFileSync(file).equals(Buffer.from(data))) throw error;
    }
  };
  save(new URL('cards.pack', ASSETS), pack);
  save(new URL('manifest.json', ASSETS), JSON.stringify(manifest, null, 2) + '\n');
  for (const [name, key] of Object.entries(samples)) save(new URL(name, ASSETS), images.get(key));
  save(new URL('./w4-optics-families-manifest.mjs', import.meta.url), source);
  return { plan_sha256: id, manifest_sha256: fingerprint, pack_sha256: manifest.pack_sha256, slots: signatures.length };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { freeze: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
  if (values.help) console.log('Usage: node w4-optics-families-render.mjs [--freeze]  Print audit or create immutable pack and signatures.');
  else {
    const rendered = renderFamilies();
    console.log(JSON.stringify(values.freeze ? freeze(rendered) : rendered.manifest, null, 2));
  }
}
