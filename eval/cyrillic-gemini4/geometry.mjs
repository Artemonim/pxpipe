import { join } from 'node:path';
import {
  ATLAS_CONFIGS,
  PAGE_HEIGHT,
  PAGE_WIDTH,
  PAD,
  PATHS,
  STOCK_RUBLE_CP,
  formatCodepoint,
} from './config.mjs';

export { PATHS, PAGE_WIDTH, PAGE_HEIGHT, PAD } from './config.mjs';

export const GEOMETRY_CONFIGS = Object.freeze([
  Object.freeze({
    id: 'G0',
    kind: 'stock',
    source: 'dist/core/atlas-gray.js (Spleen primary + Unifont fallback)',
    atlasSpecifier: '../../dist/core/atlas-gray.js',
    cellHBonus: 0,
    expectedDroppedCodepoints: Object.freeze([STOCK_RUBLE_CP]),
  }),
  Object.freeze({
    id: 'G1',
    kind: 'stock',
    source: 'dist/core/atlas-gray.js (Spleen primary + Unifont fallback)',
    atlasSpecifier: '../../dist/core/atlas-gray.js',
    cellHBonus: 2,
    expectedDroppedCodepoints: Object.freeze([STOCK_RUBLE_CP]),
  }),
  ...ATLAS_CONFIGS.map((config) => Object.freeze({
    id: config.id,
    kind: 'eval',
    source: `assets/JetBrainsMono-Regular.ttf primary only @ ${config.fontPx}px`,
    atlasSpecifier: `./atlases/${config.file}`,
    atlasFile: config.file,
    fontPx: config.fontPx,
    cellHBonus: 0,
    expectedDroppedCodepoints: Object.freeze([]),
  })),
]);
export const configs = GEOMETRY_CONFIGS;

const cache = new Map();

function assert(condition, message) {
  if (!condition) throw new Error(`[geometry] ${message}`);
}

function normalizeAtlas(id, config, module) {
  const atlas = {
    cellW: module.ATLAS_GRAY_CELL_W,
    cellH: module.ATLAS_GRAY_CELL_H,
    ascent: module.ATLAS_GRAY_ASCENT,
    descent: module.ATLAS_GRAY_DESCENT,
    codepoints: module.ATLAS_GRAY_CODEPOINTS,
    offsets: module.ATLAS_GRAY_OFFSETS,
    wideFlags: module.ATLAS_GRAY_WIDE_FLAGS,
    pixels: module.ATLAS_GRAY_PIXELS,
    rank: module.atlasGrayRank,
  };
  assert(Number.isInteger(atlas.cellW) && atlas.cellW > 0, `${id} has invalid cellW=${atlas.cellW}`);
  assert(Number.isInteger(atlas.cellH) && atlas.cellH > 0, `${id} has invalid cellH=${atlas.cellH}`);
  assert(Number.isInteger(atlas.ascent) && atlas.ascent >= 0 && atlas.ascent <= atlas.cellH, `${id} has invalid ascent`);
  assert(atlas.codepoints instanceof Uint32Array, `${id} codepoints must be Uint32Array`);
  assert(atlas.offsets instanceof Uint32Array, `${id} offsets must be Uint32Array`);
  assert(atlas.wideFlags instanceof Uint8Array, `${id} wide flags must be Uint8Array`);
  assert(atlas.pixels instanceof Uint8Array, `${id} pixels must be Uint8Array`);
  assert(typeof atlas.rank === 'function', `${id} atlasGrayRank is missing`);
  const count = atlas.codepoints.length;
  assert(atlas.offsets.length === count && atlas.wideFlags.length === count, `${id} atlas array lengths differ`);
  for (let rank = 0; rank < count; rank++) {
    const cp = atlas.codepoints[rank];
    if (rank > 0) assert(cp > atlas.codepoints[rank - 1], `${id} codepoints are not strictly sorted at rank ${rank}`);
    assert(atlas.rank(cp) === rank, `${id} rank lookup failed for ${formatCodepoint(cp)}`);
    const srcW = atlas.wideFlags[rank] === 1 ? atlas.cellW * 2 : atlas.cellW;
    assert(atlas.wideFlags[rank] === 0 || atlas.wideFlags[rank] === 1, `${id} has invalid wide flag at rank ${rank}`);
    const offset = atlas.offsets[rank];
    assert(offset + srcW * atlas.cellH <= atlas.pixels.length, `${id} glyph ${formatCodepoint(cp)} exceeds pixel storage`);
  }
  return atlas;
}

export async function loadGeometry(id) {
  if (cache.has(id)) return cache.get(id);
  const config = GEOMETRY_CONFIGS.find((candidate) => candidate.id === id);
  if (!config) throw new Error(`[geometry] unknown geometry ${JSON.stringify(id)}; expected ${GEOMETRY_CONFIGS.map((item) => item.id).join(', ')}`);
  let module;
  try {
    module = await import(config.atlasSpecifier);
  } catch (error) {
    throw new Error(`[geometry] cannot load ${id} from ${config.atlasSpecifier}; run pnpm run build and the eval atlas generator first`, { cause: error });
  }
  const atlas = normalizeAtlas(id, config, module);
  if (config.kind === 'stock') {
    if (atlas.rank(STOCK_RUBLE_CP) >= 0) {
      throw new Error(`[geometry] ${id} stock atlas contains ${formatCodepoint(STOCK_RUBLE_CP)}; refusing to apply the approved missing-ruble exception to changed stock behavior`);
    }
  } else {
    const meta = module.ATLAS_GRAY_META;
    if (!meta || meta.id !== id || meta.fontPx !== config.fontPx || meta.primaryOnly !== true || meta.fallbackRegistered !== false) {
      throw new Error(`[geometry] ${id} metadata does not match its primary-only eval config`);
    }
    if (atlas.cellW !== meta.cellW || atlas.cellH !== meta.cellH || atlas.ascent !== meta.ascent) {
      throw new Error(`[geometry] ${id} metadata/cell geometry mismatch`);
    }
  }
  const cellPitchH = atlas.cellH + config.cellHBonus;
  const cols = Math.floor((PAGE_WIDTH - 2 * PAD) / atlas.cellW);
  const rows = Math.floor((PAGE_HEIGHT - 2 * PAD) / cellPitchH);
  assert(cols > 0 && rows > 0, `${id} does not fit the fixed ${PAGE_WIDTH}×${PAGE_HEIGHT} canvas`);
  const geometry = Object.freeze({
    ...config,
    atlas,
    cellW: atlas.cellW,
    cellH: atlas.cellH,
    cellPitchH,
    ascent: atlas.ascent,
    descent: atlas.descent,
    cols,
    rows,
    capacity: cols * rows,
    width: PAGE_WIDTH,
    height: PAGE_HEIGHT,
    pad: PAD,
    glyphCount: atlas.codepoints.length,
  });
  cache.set(id, geometry);
  return geometry;
}

export function loadAllGeometries() {
  return Promise.all(GEOMETRY_CONFIGS.map((config) => loadGeometry(config.id)));
}

export function samplePath(id) {
  return join(PATHS.samples, `sample_${id}.png`);
}
