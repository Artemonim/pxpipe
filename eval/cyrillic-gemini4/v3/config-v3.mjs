import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DENSE_CRITICAL_PAIRS,
  DENSE_GEOMETRY_IDS,
  DENSE_GEOMETRY_SPECS,
  DENSE_REQUIRED_CODEPOINTS,
  FONT_PATH,
  PAD,
  PAGE_HEIGHT,
  PAGE_WIDTH,
  REFLOW_NOTE_RU,
  REFLOW_PAD_CELLS,
  REFLOW_SENTINEL,
  REFLOW_SENTINEL_CP,
  REQUIRED_NONSPACE_CODEPOINTS,
  RUSSIAN_CODEPOINTS,
  SAMPLE_TEXT,
  SYSTEM_POINTER_PRODUCTION,
  SYSTEM_POINTER_RU,
  V2_MODELS,
  V2_PATHS,
} from '../v2/config-v2.mjs';

// * User-configurable experiment constants for Cyrillic x Gemini 4 v3 research.
export const V3_HERE = dirname(fileURLToPath(import.meta.url));
export const EVAL_ROOT = resolve(V3_HERE, '..');
export const REPO_ROOT = resolve(EVAL_ROOT, '../..');

// * Combined v2 + v3 continuation budget cap authorized by Architect ($30 hard / $29 soft).
export const V3_COMBINED_HARD_MAX_USD = 30.0;
export const V3_COMBINED_SOFT_STOP_USD = 29.0;

// * Conservative reservation bounds (large canvases scale above 1120 in budget-v3.mjs).
export const V3_BASE_VISION_TOKENS_PER_PAGE = 1120;
export const V3_TEXT_TOKEN_CHAR_MULTIPLIER = 0.85;
export const V3_PER_MESSAGE_TOKEN_OVERHEAD = 256;

// * Stage envelopes for v3 sum to $22.00; combined with v2 ($6.811) <= $28.811 < $29.00 soft stop.
export const V3_STAGE_ENVELOPES = Object.freeze({
  p1_diagnostics: 2.9,
  p2_s2_memory: 4.5,
  p3_s1_hybrid: 3.0,
  p4_techlead_neon: 6.8,
  p5_fonts_optics: 1.0,
  p6_modalities_ops: 1.8,
  p7_confirm: 2.0,
});

// * Tier rate table (USD per 1M tokens) for Gemini 4 models on Google AI Studio via OpenRouter.
export const V3_MODEL_RATES = Object.freeze({
  flex: Object.freeze({
    'google/gemini-4-hydrogen': Object.freeze({
      input: 0.75,
      output: 3.75,
      cacheRead: 0.0375,
      cacheWriteJan2027: 0.9375,
    }),
    'google/gemini-4-neon': Object.freeze({
      input: 1.5,
      output: 7.5,
      cacheRead: 0.075,
      cacheWriteJan2027: 1.875,
    }),
  }),
  standard: Object.freeze({
    'google/gemini-4-hydrogen': Object.freeze({
      input: 1.5,
      output: 7.5,
      cacheRead: 0.075,
      cacheWriteJan2027: 1.875,
    }),
    'google/gemini-4-neon': Object.freeze({
      input: 3.0,
      output: 15.0,
      cacheRead: 0.15,
      cacheWriteJan2027: 3.75,
    }),
  }),
});

export const V3_MODELS = V2_MODELS;

export const V3_PATHS = Object.freeze({
  root: V3_HERE,
  evalRoot: EVAL_ROOT,
  repoRoot: REPO_ROOT,
  fixtures: join(V3_HERE, 'fixtures'),
  samples: join(V3_HERE, 'samples'),
  resultsDir: join(EVAL_ROOT, 'results'),
  v1Ledger: join(EVAL_ROOT, 'results', 'raw.jsonl'),
  v2Ledger: V2_PATHS.ledger,
  v2ResultsJson: V2_PATHS.resultsJson,
  ledger: join(EVAL_ROOT, 'results', 'raw-v3.jsonl'),
  ledgerLock: join(EVAL_ROOT, 'results', 'raw-v3.jsonl.lock'),
  checkpoints: join(EVAL_ROOT, 'results', 'checkpoints-v3'),
  p0Json: join(V3_HERE, 'p0-audit.json'),
  p0Md: join(V3_HERE, 'P0_AUDIT_REPORT.md'),
  p1Json: join(V3_HERE, 'p1-results.json'),
  p1Md: join(V3_HERE, 'P1_DIAGNOSTICS_REPORT.md'),
});

// * Default production log override comes strictly from CLI or environment, never hardcoded user paths.
export const PROD_LOG_ENV_VAR = 'PXPIPE_PROD_LOG_PATH';

export {
  DENSE_CRITICAL_PAIRS,
  DENSE_GEOMETRY_IDS,
  DENSE_GEOMETRY_SPECS,
  DENSE_REQUIRED_CODEPOINTS,
  FONT_PATH,
  PAD,
  PAGE_HEIGHT,
  PAGE_WIDTH,
  REFLOW_NOTE_RU,
  REFLOW_PAD_CELLS,
  REFLOW_SENTINEL,
  REFLOW_SENTINEL_CP,
  REQUIRED_NONSPACE_CODEPOINTS,
  RUSSIAN_CODEPOINTS,
  SAMPLE_TEXT,
  SYSTEM_POINTER_PRODUCTION,
  SYSTEM_POINTER_RU,
};
