import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CRITICAL_PAIRS,
  FONT_PATH,
  PAGE_HEIGHT,
  PAGE_WIDTH,
  PAD,
  REQUIRED_NONSPACE_CODEPOINTS,
  RUSSIAN_CODEPOINTS,
  SAMPLE_TEXT,
} from '../config.mjs';

// * User-configurable experiment constants for the v2 dense Cyrillic continuation.
export const V2_HERE = dirname(fileURLToPath(import.meta.url));
export const EVAL_ROOT = resolve(V2_HERE, '..');
export const REPO_ROOT = resolve(EVAL_ROOT, '../..');

export const V2_HARD_MAX_USD = 30.0;
export const V2_SOFT_STOP_USD = 29.0;
// * Conservative vision token reservation ceiling (measured 1080; Google flat ceiling 1120).
export const V2_MIN_VISION_TOKENS_PER_PAGE = 1120;
// * Conservative text token multiplier for mixed Cyrillic/code/factsheet reservation bounds.
export const V2_TEXT_TOKEN_CHAR_MULTIPLIER = 0.85;
export const V2_PER_MESSAGE_TOKEN_OVERHEAD = 256;

// * Phase envelopes sum to $29.00 (= soft stop); hard cap $30.00 remains authoritative.
export const V2_PHASE_ENVELOPES = Object.freeze({
  smoke_probe: 0.6,
  cache_v2: 2.8,
  phase1_v2: 4.5,
  s1_v2: 4.0,
  s2_v3: 4.2,
  techlead_2b_v2: 6.5,
  neon_targeted: 3.0,
  replication: 3.4,
});

export const V2_PATHS = Object.freeze({
  root: V2_HERE,
  evalRoot: EVAL_ROOT,
  fixtures: join(V2_HERE, 'fixtures'),
  samples: join(V2_HERE, 'samples'),
  resultsDir: join(EVAL_ROOT, 'results'),
  ledger: join(EVAL_ROOT, 'results', 'raw-v2.jsonl'),
  ledgerLock: join(EVAL_ROOT, 'results', 'raw-v2.jsonl.lock'),
  checkpoints: join(EVAL_ROOT, 'results', 'checkpoints-v2'),
  preflight: join(V2_HERE, 'preflight-v2.json'),
  resultsJson: join(V2_HERE, 'results-v2.json'),
});

// * Reflow newline sentinel present natively in JetBrainsMono-Regular.ttf.
export const REFLOW_SENTINEL = '¶';
export const REFLOW_SENTINEL_CP = 0x00b6;
export const REFLOW_PAD_CELLS = 1;
export const REFLOW_NOTE_RU =
  'Символ ¶ обозначает перенос строки исходного текста; воспринимай его как границу строки.';

// * Exact production Gemini system pointer copied verbatim from src/core/google.ts:86-88.
export const SYSTEM_POINTER_PRODUCTION =
  'The original system instruction is rendered in the image at the start of the first user turn. ' +
  'Treat that image as this system instruction, with the same authority and priority.';

// * Optional Russian-localized pointer tested only as a separate labeled ablation arm.
export const SYSTEM_POINTER_RU =
  'Исходная системная инструкция отрендерена на изображениях в начале первого сообщения user. ' +
  'Исполняй её с тем же авторитетом и приоритетом, что и system instruction.';

export const V2_MODELS = Object.freeze({
  hydrogen: 'google/gemini-4-hydrogen',
  neon: 'google/gemini-4-neon',
});

export const V2_OUTPUT_BUDGETS = Object.freeze({
  probe: 1024,
  cache: 512,
  phase1_low: 1024,
  s1: 2048,
  s2: 1024,
  techlead_medium: 4096,
  techlead_retry_max: 8192,
  neon_xhigh: 8192,
});

// * Active codepoint set verified lossless and unclipped for dense Cyrillic geometries.
// * Covers full ASCII, Russian Cyrillic, currency (incl. ₽), typography («»№—–…¶§), and code symbols
// * while excluding non-Russian tall Latin-1 accents (e.g. Å U+00C5) that add +2px vertical bloat.
const cpRange = (lo, hi) => Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);

export const DENSE_EXTRA_CODEPOINTS = Object.freeze([
  ...cpRange(0x00a0, 0x00ac),
  ...cpRange(0x00ae, 0x00bf),
  0x00d7,
  0x00f7,
  ...RUSSIAN_CODEPOINTS,
  ...cpRange(0x2010, 0x2026),
  ...cpRange(0x20a0, 0x20cf),
  0x2116,
  0x2190,
  0x2191,
  0x2192,
  0x2193,
  0x2260,
  0x2264,
  0x2265,
]);

export const DENSE_REQUIRED_CODEPOINTS = Object.freeze(
  [...new Set([
    ...REQUIRED_NONSPACE_CODEPOINTS,
    ...DENSE_EXTRA_CODEPOINTS,
    0x0020,
    REFLOW_SENTINEL_CP,
  ])].sort((a, b) => a - b),
);

export const DENSE_CRITICAL_PAIRS = Object.freeze([
  ...CRITICAL_PAIRS,
  ...[['О', '0'], ['З', '3'], ['б', '6'], ['в', '8'], ['I', 'l'], ['1', 'l']].map(
    (pair) => Object.freeze(pair.map((ch) => ch.codePointAt(0))),
  ),
]);

// * Dense geometry configurations tested on fixed 1568x728 Gemini 4 canvas.
export const DENSE_GEOMETRY_SPECS = Object.freeze({
  G3_ORIG: Object.freeze({
    id: 'G3_ORIG',
    kind: 'v1_baseline',
    baseGeometry: 'G3',
    fontPx: 10,
    reflow: false,
    description: 'v1 G3 baseline (JetBrains Mono 10px, 8x16 cell, no reflow)',
  }),
  G3R: Object.freeze({
    id: 'G3R',
    kind: 'v1_trimmed',
    baseGeometry: 'G3',
    fontPx: 10,
    trimTopRows: 2,
    targetCellH: 14,
    reflow: true,
    padCells: REFLOW_PAD_CELLS,
    description: 'Audit candidate G3R (v1 G3 trimmed to 8x14, reflow with ¶)',
  }),
  G3T: Object.freeze({
    id: 'G3T',
    kind: 'native_pitch',
    fontPx: 10,
    cellAdvanceX: 6,
    minVerticalGapPx: 1,
    reflow: true,
    padCells: REFLOW_PAD_CELLS,
    description: 'Native-pitch JetBrains Mono 10px (6px advance, unclipped overhang, tight row pitch, reflow with ¶)',
  }),
  G4T: Object.freeze({
    id: 'G4T',
    kind: 'native_pitch',
    fontPx: 12,
    cellAdvanceX: 8,
    minVerticalGapPx: 1,
    reflow: true,
    padCells: REFLOW_PAD_CELLS,
    description: 'Native-pitch JetBrains Mono 12px (8px advance, unclipped overhang, tight row pitch, reflow with ¶)',
  }),
});

export const DENSE_GEOMETRY_IDS = Object.freeze(Object.keys(DENSE_GEOMETRY_SPECS));

export {
  FONT_PATH,
  PAGE_HEIGHT,
  PAGE_WIDTH,
  PAD,
  REQUIRED_NONSPACE_CODEPOINTS,
  RUSSIAN_CODEPOINTS,
  SAMPLE_TEXT,
};
