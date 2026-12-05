import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createReadStream, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { isCompressionProfitable, isCompressionProfitableAmortized } from '../../../dist/core/transform.js';
import { atomicJson, readLedger } from '../budget.mjs';
import { FIXTURE_DIR } from '../fixtures.mjs';
import { TrueTypeFont } from '../ttf-provenance.mjs';
import { extractCompactRussianFactsheet } from '../v2/factsheet-v2.mjs';
import {
  encodePagesParallel,
  layoutDenseText,
  loadDenseGeometry,
  rasterizeDenseText,
  reflowText,
} from '../v2/dense-renderer.mjs';
import { loadFixtureV2 } from '../v2/fixtures-v2.mjs';
import { summarizeV2 } from '../v2/summarize-v2.mjs';
import {
  DENSE_REQUIRED_CODEPOINTS,
  FONT_PATH,
  PROD_LOG_ENV_VAR,
  V3_PATHS,
} from './config-v3.mjs';
import { buildPageIndex, extractRussianFactsheetV3 } from './factsheet-v3.mjs';

const BOOTSTRAP_RESAMPLES = 2000;
const BOOTSTRAP_SEED = 20261205;

function finite(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function round(v, digits = 6) {
  if (!finite(v)) return null;
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

function mean(arr) {
  const valid = arr.filter(finite);
  return valid.length > 0 ? valid.reduce((a, b) => a + b, 0) / valid.length : null;
}

function sum(arr) {
  return arr.filter(finite).reduce((a, b) => a + b, 0);
}

function stdev(arr) {
  const valid = arr.filter(finite);
  if (valid.length < 2) return 0;
  const m = mean(valid);
  const v = valid.reduce((acc, x) => acc + (x - m) ** 2, 0) / (valid.length - 1);
  return Math.sqrt(v);
}

export function percentile(values, p) {
  const valid = values.filter(finite).sort((a, b) => a - b);
  if (valid.length === 0) return null;
  const pos = (valid.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return valid[lo] + (valid[hi] - valid[lo]) * (pos - lo);
}

function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let v = state;
    v = Math.imul(v ^ (v >>> 15), v | 1);
    v ^= v + Math.imul(v ^ (v >>> 7), v | 61);
    return ((v ^ (v >>> 14)) >>> 0) / 4294967296;
  };
}

function logFactorial(n) {
  let acc = 0;
  for (let i = 2; i <= n; i++) acc += Math.log(i);
  return acc;
}

/**
 * Exact two-sided McNemar binomial p-value for paired binary outcomes.
 */
export function exactMcNemar(b, c) {
  const n = b + c;
  if (n === 0) return { b, c, n: 0, p_value: 1.0 };
  const k = Math.min(b, c);
  const logN = logFactorial(n);
  const logHalfN = n * Math.log(0.5);
  let tail = 0;
  for (let i = 0; i <= k; i++) {
    const logP = logN - logFactorial(i) - logFactorial(n - i) + logHalfN;
    tail += Math.exp(logP);
  }
  return { b, c, n, p_value: Math.min(1.0, round(2 * tail, 6)) };
}

/**
 * Deterministic paired bootstrap 95% confidence interval for mean difference (arm - base).
 */
export function pairedBootstrapMeanCi(deltas, { resamples = BOOTSTRAP_RESAMPLES, seed = BOOTSTRAP_SEED } = {}) {
  const valid = deltas.filter(finite);
  if (valid.length === 0) return null;
  const rng = makeRng(seed);
  const n = valid.length;
  const means = new Array(resamples);
  for (let r = 0; r < resamples; r++) {
    let s = 0;
    for (let i = 0; i < n; i++) {
      s += valid[Math.floor(rng() * n)];
    }
    means[r] = s / n;
  }
  means.sort((a, b) => a - b);
  return {
    n,
    mean: round(mean(valid), 6),
    ci95_low: round(percentile(means, 0.025), 6),
    ci95_high: round(percentile(means, 0.975), 6),
  };
}

/**
 * Ordinary Least Squares solver (X with leading 1 intercept) using Gaussian elimination with partial pivoting.
 */
export function solveOls(rows, featureNames, targetName) {
  const valid = rows.filter(
    (r) => finite(r[targetName]) && featureNames.every((f) => finite(r[f])),
  );
  const n = valid.length;
  const p = featureNames.length + 1;
  if (n <= p + 1) return { n, singular: true, reason: 'insufficient_rows' };

  const XtX = Array.from({ length: p }, () => new Array(p).fill(0));
  const Xty = new Array(p).fill(0);

  for (const row of valid) {
    const x = [1, ...featureNames.map((f) => row[f])];
    const y = row[targetName];
    for (let i = 0; i < p; i++) {
      Xty[i] += x[i] * y;
      for (let j = 0; j < p; j++) {
        XtX[i][j] += x[i] * x[j];
      }
    }
  }

  // * Augmented matrix [XtX | Xty] solved with partial pivoting.
  const A = XtX.map((r, i) => [...r, Xty[i]]);
  for (let col = 0; col < p; col++) {
    let pivotRow = col;
    let maxVal = Math.abs(A[col][col]);
    for (let r = col + 1; r < p; r++) {
      if (Math.abs(A[r][col]) > maxVal) {
        maxVal = Math.abs(A[r][col]);
        pivotRow = r;
      }
    }
    if (maxVal < 1e-12) {
      return { n, singular: true, reason: `collinear_feature_index_${col}` };
    }
    if (pivotRow !== col) {
      const tmp = A[col];
      A[col] = A[pivotRow];
      A[pivotRow] = tmp;
    }
    const diag = A[col][col];
    for (let j = col; j <= p; j++) A[col][j] /= diag;
    for (let r = 0; r < p; r++) {
      if (r === col) continue;
      const factor = A[r][col];
      for (let j = col; j <= p; j++) A[r][j] -= factor * A[col][j];
    }
  }

  const beta = A.map((r) => r[p]);
  const ys = valid.map((r) => r[targetName]);
  const yMean = mean(ys);
  const ySd = stdev(ys);
  let ssTot = 0;
  let ssRes = 0;
  for (const row of valid) {
    const x = [1, ...featureNames.map((f) => row[f])];
    const pred = x.reduce((acc, xi, idx) => acc + xi * beta[idx], 0);
    ssTot += (row[targetName] - yMean) ** 2;
    ssRes += (row[targetName] - pred) ** 2;
  }
  const r2 = ssTot > 0 ? 1 - ssRes / ssTot : 0;
  const adjR2 = n > p ? 1 - (1 - r2) * ((n - 1) / (n - p)) : r2;
  const rmse = Math.sqrt(ssRes / Math.max(1, n - p));

  const coefficients = { intercept: round(beta[0], 4) };
  const standardizedBetas = {};
  for (let i = 0; i < featureNames.length; i++) {
    const fname = featureNames[i];
    const xSd = stdev(valid.map((r) => r[fname]));
    coefficients[fname] = round(beta[i + 1], 6);
    standardizedBetas[fname] = ySd > 0 ? round(beta[i + 1] * (xSd / ySd), 4) : 0;
  }

  return {
    n,
    singular: false,
    r2: round(r2, 4),
    adj_r2: round(adjR2, 4),
    rmse: round(rmse, 2),
    coefficients,
    standardized_betas: standardizedBetas,
  };
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function readV1Fixture(file) {
  return JSON.parse(readFileSync(join(FIXTURE_DIR, file), 'utf8'));
}

/**
 * Z1: Reproduces the RuFactsheetV2 13-price / 25-hash cliff and verifies RuFactsheetV3 immunity.
 */
async function auditZ1FactsheetCliff() {
  const s2v3 = loadFixtureV2('suite-s2-v3.json');
  const baseV2 = extractCompactRussianFactsheet(s2v3.corpus, { fixtureId: 'suite-s2-v3' });
  const baseV3 = extractRussianFactsheetV3(s2v3.corpus, { fixtureId: 'suite-s2-v3' });

  // * Add enough unrelated unique ruble amounts to exceed v2 MAX_RUBLE_ITEMS = 12 (pushing to 15 unique).
  const extraPrices = Array.from({ length: 14 }, (_, i) => `Примечание цены ${i + 1}: сбор ${3100 + i * 17} ₽.`).join('\n');
  const cliffCorpus = `${s2v3.corpus}\n\n${extraPrices}`;
  const cliffV2 = extractCompactRussianFactsheet(cliffCorpus, { fixtureId: 's2-v3-plus-prices' });
  const cliffV3 = extractRussianFactsheetV3(cliffCorpus, { fixtureId: 's2-v3-plus-prices' });

  // * Move active price section to the end of a ~100KB corpus with 30 archive ruble amounts before it.
  const archivePrices = Array.from(
    { length: 30 },
    (_, i) => `Архивная редакция 2025 #${i + 1}: прежний сбор ${5000 + i * 23} ₽ отменён.`,
  ).join('\n');
  const hundredKb = [
    'АРХИВНЫЕ ПРИМЕЧАНИЯ ЧАСТЬ 1',
    archivePrices,
    s2v3.corpus,
    s2v3.corpus.replaceAll('K01', 'K21').replaceAll('1 620 ₽', '1 777 ₽'),
  ].join('\n\n');
  const kb100V2 = extractCompactRussianFactsheet(hundredKb, { fixtureId: 's2-100kb-cliff' });
  const kb100V3 = extractRussianFactsheetV3(hundredKb, { fixtureId: 's2-100kb-cliff', maxChars: 4800 });

  const g3t = await loadDenseGeometry('G3T');
  const pageIdx = buildPageIndex(s2v3.corpus, g3t);

  return {
    s2v3_baseline: {
      v2_ruble_count: baseV2.categories.rubles.length,
      v2_dropped_noise: baseV2.provenance.dropped_noise_categories,
      v2_chars: baseV2.chars,
      v3_ruble_count: baseV3.categories.rubles.length,
      v3_chars: baseV3.chars,
      v3_contains_1620: baseV3.text.includes('1 620 ₽'),
      v3_contains_2390: baseV3.text.includes('2 390 ₽'),
    },
    cliff_over_12_prices: {
      v2_ruble_count: cliffV2.categories.rubles.length,
      v2_dropped_noise: cliffV2.provenance.dropped_noise_categories,
      v2_wiped_all_rubles: cliffV2.categories.rubles.length === 0,
      v3_ruble_count: cliffV3.categories.rubles.length,
      v3_contains_1620: cliffV3.text.includes('1 620 ₽'),
      v3_contains_2390: cliffV3.text.includes('2 390 ₽'),
      v3_truncated: cliffV3.provenance.truncated,
    },
    hundred_kb_reordered_end_section: {
      corpus_utf8_bytes: Buffer.byteLength(hundredKb, 'utf8'),
      v2_ruble_count: kb100V2.categories.rubles.length,
      v2_wiped_all_rubles: kb100V2.categories.rubles.length === 0,
      v3_ruble_count: kb100V3.categories.rubles.length,
      v3_contains_1620: kb100V3.text.includes('1 620 ₽'),
      v3_contains_1777: kb100V3.text.includes('1 777 ₽'),
      v3_chars: kb100V3.chars,
    },
    page_index_s2v3_g3t: {
      pages: pageIdx.pagesCount,
      chars: pageIdx.chars,
      entries_count: pageIdx.entries.length,
      preview: pageIdx.text.trim(),
    },
  };
}

function loadV2SourcesMap() {
  const s1a = readV1Fixture('suite-1a-v2.json');
  const s1b = readV1Fixture('suite-1b-v2.json');
  const s1c = readV1Fixture('suite-1c.json');
  const s1 = readV1Fixture('suite-s1.json');
  const s2v3 = loadFixtureV2('suite-s2-v3.json');
  const tb2 = loadFixtureV2('suite-2b-v2.json');
  const cache2 = loadFixtureV2('cache-v2.json');

  const tb2ById = new Map(tb2.items.map((it) => [it.id, it]));
  return { s1a, s1b, s1c, s1, s2v3, tb2, tb2ById, cache2 };
}

function sourceForCompletionRecord(rec, sources) {
  if (rec.suite === '1A') return sources.s1a.corpus;
  if (rec.suite === '1B') return sources.s1b.corpus;
  if (rec.suite === '1C') return sources.s1c.corpus;
  if (rec.suite === 'S1') return sources.s1.static_context;
  if (rec.suite === 'S2-v3') return sources.s2v3.corpus;
  if (rec.suite === '2B-v2') return sources.tb2ById.get(rec.item)?.source ?? null;
  if (rec.suite === 'CACHE-v2') {
    const s = sources.cache2.series[String(rec.series ?? 1)];
    if (!s) return null;
    const nonce = `CACHE_V2_NONCE=${sha256(`${rec.run}:${rec.series ?? 1}:${rec.layout}`).slice(0, 32)}`;
    return `${nonce}\n${s.prefix}`;
  }
  return null;
}

function locateNeedleInLayout(needle, layout, geom, anchorHint = null) {
  if (!needle || !layout?.pages) return null;
  const flatRows = [];
  for (let p = 0; p < layout.pages.length; p++) {
    for (let r = 0; r < layout.pages[p].length; r++) {
      flatRows.push({ page: p + 1, row: r, text: layout.pages[p][r] });
    }
  }
  const fullStream = flatRows.map((x) => x.text).join('');
  let searchFrom = 0;
  if (anchorHint) {
    const anchorIdx = fullStream.indexOf(anchorHint);
    if (anchorIdx >= 0) searchFrom = anchorIdx;
  }
  let idx = fullStream.indexOf(needle, searchFrom);
  if (idx < 0 && searchFrom > 0) idx = fullStream.indexOf(needle);
  if (idx < 0) return { found: false };

  // * Map character span to per-row spans so wrapped tokens check horizontal & vertical seams accurately.
  let offset = 0;
  const endIdx = idx + needle.length - 1;
  const spans = [];
  for (const fr of flatRows) {
    const len = fr.text.length;
    const rowStart = offset;
    const rowEnd = offset + len - 1;
    if (len > 0 && rowEnd >= idx && rowStart <= endIdx) {
      const colStart = Math.max(0, idx - rowStart);
      const colEnd = Math.min(len - 1, endIdx - rowStart);
      spans.push({ page: fr.page, row: fr.row, colStart, colEnd });
    }
    offset += len;
    if (offset > endIdx) break;
  }
  if (spans.length === 0) return { found: false };

  const first = spans[0];
  const last = spans[spans.length - 1];
  const crossesMult = (a, b, step) => Math.floor(a / step) !== Math.floor(Math.max(a, b - 1) / step);

  let crosses256 = false;
  let crosses768 = false;
  for (const sp of spans) {
    const x0 = geom.padX + sp.colStart * geom.cellW;
    const x1 = geom.padX + (sp.colEnd + 1) * geom.cellW;
    const y0 = geom.padY + sp.row * geom.cellPitchH;
    const y1 = y0 + geom.cellH;
    if (crossesMult(x0, x1, 256) || crossesMult(y0, y1, 256)) crosses256 = true;
    if (crossesMult(x0, x1, 768) || crossesMult(y0, y1, 768)) crosses768 = true;
  }
  if (first.page === last.page && last.row > first.row) {
    const yFirst = geom.padY + first.row * geom.cellPitchH;
    const yLastEnd = geom.padY + last.row * geom.cellPitchH + geom.cellH;
    if (crossesMult(yFirst, yLastEnd, 256)) crosses256 = true;
    if (crossesMult(yFirst, yLastEnd, 768)) crosses768 = true;
  }

  const xStartPx = geom.padX + first.colStart * geom.cellW;
  const xEndPx = geom.padX + (last.colEnd + 1) * geom.cellW;
  const yStartPx = geom.padY + first.row * geom.cellPitchH;
  const yEndPx = geom.padY + last.row * geom.cellPitchH + geom.cellH;

  return {
    found: true,
    page: first.page,
    end_page: last.page,
    start_row: first.row,
    end_row: last.row,
    start_col: first.colStart,
    end_col: last.colEnd,
    wraps_across_row: first.page !== last.page || first.row !== last.row,
    x_px: [xStartPx, xEndPx],
    y_px: [yStartPx, yEndPx],
    crosses_256_seam: crosses256,
    crosses_768_seam: crosses768,
  };
}

/**
 * Z2: Comprehensive offline analysis of raw-v2.jsonl (no API calls).
 */
async function auditZ2RawV2() {
  const records = readLedger(V3_PATHS.v2Ledger);
  const completions = records.filter((r) => r.event === 'completion');
  const successes = completions.filter((r) => r.status === 'success' && r.technical_error !== true);
  const sources = loadV2SourcesMap();
  const g3t = await loadDenseGeometry('G3T');
  const g3r = await loadDenseGeometry('G3R');
  const g3Orig = await loadDenseGeometry('G3_ORIG');
  const g4t = await loadDenseGeometry('G4T');

  // * Z2.1: G3R vs G3T paired reasoning and total cost across identical suites/items.
  const g3Comparison = [];
  const suitesToCompare = [
    { suite: '1A', arm: 'Image' },
    { suite: '1A', arm: 'Image+RuFactsheetV2' },
    { suite: '1B', arm: 'Image' },
    { suite: '1C', arm: 'Image' },
    { suite: 'S2-v3', arm: null, pairArms: ['Image-G3T', 'Image-G3R'], series: 1 },
    { suite: '2B-v2', arm: 'Image-dense' },
    { suite: '2B-v2', arm: 'Image-dense+FS' },
  ];
  for (const spec of suitesToCompare) {
    let rRecs;
    let tRecs;
    if (spec.pairArms) {
      tRecs = successes.filter((r) => r.suite === spec.suite && r.arm === spec.pairArms[0] && (r.series ?? 1) === spec.series);
      rRecs = successes.filter((r) => r.suite === spec.suite && r.arm === spec.pairArms[1] && (r.series ?? 1) === spec.series);
    } else {
      tRecs = successes.filter((r) => r.suite === spec.suite && r.arm === spec.arm && r.geometry === 'G3T' && r.model === 'google/gemini-4-hydrogen');
      rRecs = successes.filter((r) => r.suite === spec.suite && r.arm === spec.arm && r.geometry === 'G3R' && r.model === 'google/gemini-4-hydrogen');
    }
    const itemKey = (r) => `${r.series ?? 1}|${r.item}`;
    const tByItem = new Map(tRecs.map((r) => [itemKey(r), r]));
    const rByItem = new Map(rRecs.map((r) => [itemKey(r), r]));
    const common = [...tByItem.keys()].filter((id) => rByItem.has(id));
    if (common.length === 0) continue;

    const reasonDeltas = common.map((id) => rByItem.get(id).usage.reasoning_tokens - tByItem.get(id).usage.reasoning_tokens);
    const costDeltas = common.map((id) => rByItem.get(id).cost.actual_usd - tByItem.get(id).cost.actual_usd);
    const apiDeltas = common.map((id) => rByItem.get(id).timings.api_ms - tByItem.get(id).timings.api_ms);
    let b = 0;
    let c = 0;
    for (const id of common) {
      const tOk = tByItem.get(id).exact_verdict === true;
      const rOk = rByItem.get(id).exact_verdict === true;
      if (tOk && !rOk) b++;
      if (!tOk && rOk) c++;
    }
    g3Comparison.push({
      suite: spec.suite,
      arm: spec.arm ?? `${spec.pairArms[0]}_vs_${spec.pairArms[1]}`,
      paired_n: common.length,
      g3t_exact_pct: round((common.filter((id) => tByItem.get(id).exact_verdict).length / common.length) * 100, 2),
      g3r_exact_pct: round((common.filter((id) => rByItem.get(id).exact_verdict).length / common.length) * 100, 2),
      mcnemar_g3t_vs_g3r: exactMcNemar(b, c),
      g3t_reasoning_mean: round(mean(common.map((id) => tByItem.get(id).usage.reasoning_tokens)), 2),
      g3r_reasoning_mean: round(mean(common.map((id) => rByItem.get(id).usage.reasoning_tokens)), 2),
      reasoning_delta_r_minus_t_ci95: pairedBootstrapMeanCi(reasonDeltas),
      g3t_cost_usd: round(sum(common.map((id) => tByItem.get(id).cost.actual_usd)), 6),
      g3r_cost_usd: round(sum(common.map((id) => rByItem.get(id).cost.actual_usd)), 6),
      cost_delta_r_minus_t_ci95: pairedBootstrapMeanCi(costDeltas),
      api_ms_delta_r_minus_t_ci95: pairedBootstrapMeanCi(apiDeltas),
      g3r_cheaper_than_g3t: sum(costDeltas) < 0,
    });
  }

  // * Z2.2: OLS regression decomposing api_ms across Hydrogen (all, images-only) and Neon.
  const toRegRow = (r) => {
    const comp = r.usage?.completion_tokens ?? 0;
    const reas = r.usage?.reasoning_tokens ?? 0;
    return {
      api_ms: r.timings?.api_ms,
      reasoning_tokens: reas,
      visible_output_tokens: Math.max(0, comp - reas),
      image_count: r.image_count ?? 0,
      image_bytes_kb: (r.image_bytes_total ?? 0) / 1024,
      prompt_tokens_k: (r.usage?.prompt_tokens ?? 0) / 1000,
      cached_tokens_k: (r.usage?.cached_tokens ?? 0) / 1000,
    };
  };
  const hAll = successes.filter((r) => r.model === 'google/gemini-4-hydrogen').map(toRegRow);
  const hImages = successes.filter((r) => r.model === 'google/gemini-4-hydrogen' && (r.image_count ?? 0) > 0).map(toRegRow);
  const neonAll = successes.filter((r) => r.model === 'google/gemini-4-neon').map(toRegRow);
  const apiMsRegression = {
    hydrogen_all: solveOls(hAll, ['reasoning_tokens', 'visible_output_tokens', 'image_count', 'image_bytes_kb', 'prompt_tokens_k', 'cached_tokens_k'], 'api_ms'),
    hydrogen_images_only: solveOls(hImages, ['reasoning_tokens', 'visible_output_tokens', 'image_count', 'image_bytes_kb', 'cached_tokens_k'], 'api_ms'),
    neon_all: solveOls(neonAll, ['reasoning_tokens', 'image_count', 'prompt_tokens_k'], 'api_ms'),
  };

  // * Z2.3: S1 target recipient audit (valid_json + rule_and_sanction_ok vs target match).
  const s1ByArm = new Map();
  for (const r of successes.filter((e) => e.suite === 'S1')) {
    if (!s1ByArm.has(r.arm)) s1ByArm.set(r.arm, []);
    s1ByArm.get(r.arm).push(r);
  }
  const s1TargetAudit = {};
  for (const [arm, list] of s1ByArm.entries()) {
    let validJson = 0;
    let moderationWithTarget = 0;
    let ruleSanctionOk = 0;
    let targetOk = 0;
    let ruleSanctionOkWrongTarget = [];
    for (const r of list) {
      const expectedTargets = (r.expected?.actions ?? [])
        .filter((a) => Object.hasOwn(a, 'target'))
        .map((a) => a.target);
      const isValid = r.score_details?.valid_json === true;
      if (isValid) validJson++;
      if (expectedTargets.length === 0) continue;
      moderationWithTarget++;
      const rsOk = r.score_details?.moderation_rule_and_sanction_correct === true;
      if (rsOk) ruleSanctionOk++;
      let actualTargets = [];
      if (isValid) {
        try {
          const parsed = JSON.parse(r.raw_answer);
          actualTargets = (parsed.actions ?? [])
            .filter((a) => Object.hasOwn(a, 'target'))
            .map((a) => a.target);
        } catch { /* handled by isValid */ }
      }
      const tOk = JSON.stringify(actualTargets) === JSON.stringify(expectedTargets);
      if (tOk) targetOk++;
      if (rsOk && !tOk) {
        ruleSanctionOkWrongTarget.push({
          item: r.item,
          expected_targets: expectedTargets,
          actual_targets: actualTargets,
        });
      }
    }
    s1TargetAudit[arm] = {
      total_n: list.length,
      valid_json_n: validJson,
      moderation_with_target_n: moderationWithTarget,
      rule_and_sanction_ok_n: ruleSanctionOk,
      target_ok_n: targetOk,
      rule_and_sanction_ok_but_wrong_target_n: ruleSanctionOkWrongTarget.length,
      wrong_target_cases: ruleSanctionOkWrongTarget,
    };
  }

  // * Z2.4: Cache-hit timeline for S2-v3 (21/30 pattern) and CACHE-v2 (2/5 vs 5/5).
  const buildTimeline = (subset) => {
    const ordered = [...subset].sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)));
    if (ordered.length === 0) return null;
    const t0 = Date.parse(ordered[0].timestamp);
    const hits = ordered.filter((r) => (r.usage?.cached_tokens ?? 0) > 0);
    const hitIdx = ordered.map((r, idx) => ((r.usage?.cached_tokens ?? 0) > 0 ? idx + 1 : null)).filter(Boolean);
    const missIdx = ordered.map((r, idx) => ((r.usage?.cached_tokens ?? 0) === 0 ? idx + 1 : null)).filter(Boolean);
    return {
      n: ordered.length,
      hits: hits.length,
      duration_sec: round((Date.parse(ordered[ordered.length - 1].timestamp) - t0) / 1000, 1),
      first_hit_position: hitIdx[0] ?? null,
      miss_positions: missIdx,
      cached_tokens_nonzero_mean: round(mean(hits.map((r) => r.usage.cached_tokens)), 1),
    };
  };
  const cacheTimelines = {
    s2v3_series1: Object.fromEntries(
      ['Text-C2', 'Text-U2-anchor', 'Image-G3T-anchor', 'Image-G3R'].map((arm) => [
        arm,
        buildTimeline(successes.filter((r) => r.suite === 'S2-v3' && (r.series ?? 1) === 1 && r.arm === arm)),
      ]),
    ),
    s2v3_series2: Object.fromEntries(
      ['Text-C2', 'Text-U2-anchor', 'Image-G3T-anchor', 'Image-G3T+FS'].map((arm) => [
        arm,
        buildTimeline(successes.filter((r) => r.suite === 'S2-v3' && (r.series ?? 1) === 2 && r.arm === arm)),
      ]),
    ),
    cache_v2_layouts_s1: Object.fromEntries(
      [...new Set(successes.filter((r) => r.suite === 'CACHE-v2' && (r.series ?? 1) === 1).map((r) => r.layout))].sort().map((layout) => [
        layout,
        buildTimeline(successes.filter((r) => r.suite === 'CACHE-v2' && (r.series ?? 1) === 1 && r.layout === layout)),
      ]),
    ),
  };

  // * Z2.5 & Z2.6: Line-wrap split + 2D coordinate map + $0 source-substring error detector.
  const layoutCache = new Map();
  const getLayout = (sourceText, geomId) => {
    const geom = geomId === 'G3T' ? g3t : geomId === 'G3R' ? g3r : geomId === 'G4T' ? g4t : null;
    if (!geom || !sourceText) return null;
    const key = `${geomId}:${sha256(sourceText)}`;
    if (!layoutCache.has(key)) {
      layoutCache.set(key, { geom, layout: layoutDenseText(sourceText, geom) });
    }
    return layoutCache.get(key);
  };

  const extractExactTokensFromAnswer = (text) => {
    const out = [];
    const patterns = [
      /(?<![\d-])-100\d{7,15}\b/g,
      /(?<![0-9a-f])(?:[0-9a-f]{40}|[0-9a-f]{64})(?![0-9a-f])/gi,
      /(?<![A-Za-z0-9_])(?:TS\d{4}|E\d{4})(?![A-Za-z0-9_])/g,
      /(?<![\p{L}\p{N}_-])(?=[А-Яа-яЁёA-Za-z0-9-]*[А-Яа-яЁё])(?=[А-Яа-яЁёA-Za-z0-9-]*\d)[А-Яа-яЁёA-Za-z0-9]{2,}(?:-[А-Яа-яЁёA-Za-z0-9]+)+(?![\p{L}\p{N}_-])/gu,
      /(?<![\w./\\-])(?=[\w./\\А-Яа-яЁё-]*[А-Яа-яЁё])[\w./\\А-Яа-яЁё-]+\.md\b/giu,
      /(?<![\w@])@[A-Za-z0-9_]{3,32}\b/g,
      /(?<![\p{L}\p{N}_])(?:\d{1,3}(?: \d{3})+|\d+)(?:[.,]\d+)?\s*(?:₽|руб\.?|р\.?)(?![\p{L}\p{N}_])/giu,
    ];
    for (const pat of patterns) {
      for (const m of String(text ?? '').matchAll(pat)) out.push(m[0]);
    }
    return [...new Set(out)];
  };

  const errorMap = [];
  const detectorBySuite = {};
  for (const r of successes) {
    if (!['1A', '1B', 'S2-v3', '2B-v2', 'CACHE-v2'].includes(r.suite)) continue;
    if ((r.image_count ?? 0) === 0) continue;
    if (r.exact_verdict === true) continue;

    const src = sourceForCompletionRecord(r, sources);
    if (!src) continue;
    const layEntry = getLayout(src, r.geometry);

    let needle = typeof r.expected === 'string' ? r.expected : null;
    let anchorHint = null;
    if ((r.suite === '1B' || r.suite === 'S2-v3') && needle?.includes('|')) {
      needle = needle.split('|')[1].trim();
    } else if (r.suite === '2B-v2' && needle?.includes('|')) {
      // * Pick first mismatched field in techlead5 (e.g. hash or error_code).
      const expParts = needle.split('|');
      const fm = r.score_details?.field_matches ?? {};
      const fieldIdx = ['symbol', 'line_number', 'hash', 'error_code', 'constraint'].findIndex((f) => fm[f] === false);
      needle = fieldIdx >= 0 ? expParts[fieldIdx] : expParts[2];
    }
    if (r.suite === '1A') {
      const qObj = sources.s1a.questions.find((q) => q.id === r.item);
      const keyMatch = qObj?.question?.match(/RU-\d{4}-\d{2}-\d{4}/);
      if (keyMatch) anchorHint = keyMatch[0];
    } else if (r.suite === 'S2-v3') {
      const qObj = sources.s2v3.questions.find((q) => q.id === r.item);
      const secMatch = qObj?.question?.match(/K\d{2}/);
      if (secMatch) anchorHint = secMatch[0];
    }

    const loc = layEntry ? locateNeedleInLayout(needle, layEntry.layout, layEntry.geom, anchorHint) : null;

    // * Zero-cost source substring check on model output.
    let catchable = false;
    let missingTokens = [];
    if (r.suite === '2B-v2') {
      const gotParts = String(r.raw_answer ?? '').trim().split('|').map((s) => s.trim());
      if (gotParts.length !== 5) {
        catchable = true;
        missingTokens = ['malformed_5_field_format'];
      } else {
        // * Check symbol (0), hash (2), error_code (3) verbatim in source.
        for (const idx of [0, 2, 3]) {
          if (gotParts[idx] && !src.includes(gotParts[idx])) {
            catchable = true;
            missingTokens.push(gotParts[idx]);
          }
        }
      }
    } else {
      const tokens = extractExactTokensFromAnswer(r.raw_answer);
      for (const tok of tokens) {
        if (!src.includes(tok)) {
          catchable = true;
          missingTokens.push(tok);
        }
      }
      if (!catchable && r.suite === '1A' && typeof r.raw_answer === 'string' && r.raw_answer.trim().length > 0 && !src.includes(r.raw_answer.trim())) {
        catchable = true;
        missingTokens.push(r.raw_answer.trim());
      }
    }

    if (!detectorBySuite[r.suite]) detectorBySuite[r.suite] = { total_wrong: 0, catchable_zero_cost: 0, uncatchable: 0, wrapped_across_row: 0, crosses_256_seam: 0, crosses_768_seam: 0 };
    detectorBySuite[r.suite].total_wrong++;
    if (catchable) detectorBySuite[r.suite].catchable_zero_cost++;
    else detectorBySuite[r.suite].uncatchable++;
    if (loc?.wraps_across_row) detectorBySuite[r.suite].wrapped_across_row++;
    if (loc?.crosses_256_seam) detectorBySuite[r.suite].crosses_256_seam++;
    if (loc?.crosses_768_seam) detectorBySuite[r.suite].crosses_768_seam++;

    errorMap.push({
      suite: r.suite,
      arm: r.arm,
      geometry: r.geometry,
      model: r.model,
      item: r.item,
      needle,
      got_preview: String(r.raw_answer ?? '').slice(0, 80),
      location: loc,
      catchable_zero_cost: catchable,
      missing_from_source: missingTokens,
    });
  }

  // * Z2.7: Max-cell-for-paid-page-count audit across all corpora.
  const pageCorpora = [
    { id: '1A-v2', text: sources.s1a.corpus },
    { id: '1B-v2', text: sources.s1b.corpus },
    { id: '1C-v1', text: sources.s1c.corpus },
    { id: 'S1-policy', text: sources.s1.static_context },
    { id: 'S2-v3', text: sources.s2v3.corpus },
    { id: '2B-v2-item1', text: sources.tb2.items[0].source },
    { id: 'CACHE-v2', text: sources.cache2.series['1'].prefix },
  ];
  const maxCellAudit = pageCorpora.map((c) => {
    const pG3T = layoutDenseText(c.text, g3t).pagesCount;
    const pG3R = layoutDenseText(c.text, g3r).pagesCount;
    const pG4T = layoutDenseText(c.text, g4t).pagesCount;
    const pOrig = layoutDenseText(c.text, g3Orig).pagesCount;
    const bestAtMinPages = pG4T === pG3T ? 'G4T' : pG3R === pG3T ? 'G3R' : 'G3T';
    return {
      corpus: c.id,
      chars: Array.from(c.text).length,
      pages_G3T: pG3T,
      pages_G3R: pG3R,
      pages_G4T: pG4T,
      pages_G3_ORIG: pOrig,
      g3r_same_pages_as_g3t: pG3R === pG3T,
      g4t_same_pages_as_g3t: pG4T === pG3T,
      recommended_max_cell_at_g3t_pages: bestAtMinPages,
    };
  });

  // * Z2.8: Neon xhigh output/reasoning cost share -> hard economic savings ceiling!
  const neonText = successes.filter((r) => r.model === 'google/gemini-4-neon' && (r.image_count ?? 0) === 0);
  const neonBySuite = {};
  for (const suite of [...new Set(neonText.map((r) => r.suite))]) {
    const list = neonText.filter((r) => r.suite === suite);
    const totalUsd = sum(list.map((r) => r.cost?.actual_usd));
    const inputUsd = sum(list.map((r) => r.usage?.cost_details?.upstream_inference_prompt_cost ?? (r.usage.prompt_tokens * 1.5 / 1e6)));
    const outputUsd = sum(list.map((r) => r.usage?.cost_details?.upstream_inference_completions_cost ?? (r.usage.completion_tokens * 7.5 / 1e6)));
    const outputShare = totalUsd > 0 ? outputUsd / totalUsd : null;
    neonBySuite[suite] = {
      n: list.length,
      prompt_tokens_mean: round(mean(list.map((r) => r.usage.prompt_tokens)), 1),
      reasoning_tokens_mean: round(mean(list.map((r) => r.usage.reasoning_tokens)), 1),
      input_usd: round(inputUsd, 6),
      output_usd: round(outputUsd, 6),
      total_usd: round(totalUsd, 6),
      output_cost_share_pct: outputShare !== null ? round(outputShare * 100, 2) : null,
      // * Even with ZERO input tokens and ZERO reasoning increase, savings cannot exceed 100% - output_share!
      theoretical_max_savings_pct_zero_input: outputShare !== null ? round((1 - outputShare) * 100, 2) : null,
      // * Realistic ceiling at 4x input compression and ZERO reasoning inflation:
      ceiling_at_4x_zero_delta_reasoning_pct: outputShare !== null ? round((1 - outputShare) * 0.75 * 100, 2) : null,
    };
  }

  // * Z2.9: 1B-v2 strict vs semantic breakdown + independent v2 summary cross-check.
  const s1bText = successes.filter((r) => r.suite === '1B' && r.arm === 'Text' && r.model === 'google/gemini-4-hydrogen');
  const s1bBreakdown = s1bText
    .filter((r) => r.score_details?.strict_exact === false)
    .map((r) => {
      const exp = String(r.expected ?? '');
      const got = String(r.raw_answer ?? '');
      let reason = 'wording_or_units';
      if (exp.replace(/ё/gi, 'е') === got.replace(/ё/gi, 'е')) reason = 'yo_vs_e';
      else if (got.replace(/\.$/, '') === exp) reason = 'trailing_period';
      else if (exp.replace(/[\u00a0\u202f\s]+/gu, '') === got.replace(/[\u00a0\u202f\s]+/gu, '')) reason = 'nbsp_or_spaced_numbers';
      else if (exp.replace(/[«»"'—–-]/gu, '') === got.replace(/[«»"'—–-]/gu, '')) reason = 'dash_or_quotes';
      else if (r.score_details?.semantic_correct === false && r.score_details?.semantic_inclusive_correct === true) reason = 'inclusive_pair_listing';
      else if (r.score_details?.semantic_inclusive_correct === false) reason = 'semantic_error';
      return {
        item: r.item,
        expected: exp,
        got,
        semantic_v2: r.score_details?.semantic_correct,
        semantic_inclusive: r.score_details?.semantic_inclusive_correct,
        category: reason,
      };
    });

  // * Independent cross-check of results-v2.json against freshly recomputed summarizeV2(records).
  const savedV2 = JSON.parse(readFileSync(V3_PATHS.v2ResultsJson, 'utf8'));
  const recomputedV2 = summarizeV2(records);
  const v2Reconciliation = {
    saved_total_usd: savedV2.spend_usd.conservative_total,
    recomputed_total_usd: recomputedV2.spend_usd.conservative_total,
    usd_diff: round(Math.abs(savedV2.spend_usd.conservative_total - recomputedV2.spend_usd.conservative_total), 9),
    attempts_match: savedV2.counts.attempts === recomputedV2.counts.attempts,
    successful_match: savedV2.counts.successful === recomputedV2.counts.successful,
    overruns_zero: recomputedV2.counts.reservation_overruns === 0,
    cache_series_count_match: savedV2.cache_v2.length === recomputedV2.cache_v2.length,
    quality_groups_match: savedV2.quality.length === recomputedV2.quality.length,
  };

  return {
    g3r_vs_g3t_paired: g3Comparison,
    api_ms_ols_regression: apiMsRegression,
    s1_target_recipient_audit: s1TargetAudit,
    cache_hit_timelines: cacheTimelines,
    error_location_and_zero_cost_detector: {
      summary_by_suite: detectorBySuite,
      total_image_wrong: errorMap.length,
      total_catchable_zero_cost: errorMap.filter((e) => e.catchable_zero_cost).length,
      total_wrapped_across_row: errorMap.filter((e) => e.location?.wraps_across_row).length,
      total_crosses_256_seam: errorMap.filter((e) => e.location?.crosses_256_seam).length,
      total_crosses_768_seam: errorMap.filter((e) => e.location?.crosses_768_seam).length,
      notable_cases: errorMap.filter(
        (e) =>
          e.suite === '2B-v2' ||
          e.suite === 'CACHE-v2' ||
          e.item === '1B2-009' ||
          e.location?.wraps_across_row,
      ),
    },
    max_cell_for_paid_pages: maxCellAudit,
    neon_xhigh_economic_ceiling: neonBySuite,
    suite_1b_strict_vs_semantic: {
      text_n: s1bText.length,
      strict_mismatch_n: s1bBreakdown.length,
      by_category: s1bBreakdown.reduce((acc, row) => {
        acc[row.category] = (acc[row.category] ?? 0) + 1;
        return acc;
      }, {}),
      cases: s1bBreakdown,
    },
    v2_independent_reconciliation: v2Reconciliation,
  };
}

/**
 * Z3: Offline homoglyph pixel collision matrix, Unicode/atlas coverage gaps, and byte-determinism.
 */
async function auditZ3RenderAndUnicode() {
  const homoglyphPairs = [
    ['A', 'А'], ['B', 'В'], ['C', 'С'], ['E', 'Е'], ['H', 'Н'], ['K', 'К'],
    ['M', 'М'], ['O', 'О'], ['P', 'Р'], ['T', 'Т'], ['X', 'Х'],
    ['a', 'а'], ['c', 'с'], ['e', 'е'], ['o', 'о'], ['p', 'р'], ['x', 'х'], ['y', 'у'],
  ];
  const confusablePairs = [
    ['0', 'О'], ['0', 'O'], ['0', '8'], ['3', 'З'], ['6', 'б'], ['8', 'в'],
    ['1', 'l'], ['I', 'l'], ['Р', '₽'], ['Ш', 'Щ'], ['И', 'Й'], ['Е', 'Ё'], ['е', 'ё'],
  ];

  const pixelDiffStats = (geom, chA, chB) => {
    const rA = geom.atlas.rank(chA.codePointAt(0));
    const rB = geom.atlas.rank(chB.codePointAt(0));
    if (rA < 0 || rB < 0) return { pair: `${chA}/${chB}`, missing: true };
    const size = geom.spriteW * geom.spriteH;
    const sA = geom.atlas.pixels.subarray(geom.atlas.offsets[rA], geom.atlas.offsets[rA] + size);
    const sB = geom.atlas.pixels.subarray(geom.atlas.offsets[rB], geom.atlas.offsets[rB] + size);
    let l1 = 0;
    let maxDiff = 0;
    let changed = 0;
    for (let i = 0; i < size; i++) {
      const d = Math.abs(sA[i] - sB[i]);
      l1 += d;
      if (d > maxDiff) maxDiff = d;
      if (d > 0) changed++;
    }
    return {
      pair: `${chA}/${chB}`,
      byte_identical: l1 === 0,
      l1_diff: l1,
      max_pixel_diff: maxDiff,
      changed_pixels: changed,
      sprite_pixels: size,
    };
  };

  const geometries = {};
  for (const id of ['G3T', 'G3R', 'G4T']) {
    const geom = await loadDenseGeometry(id);
    const homo = homoglyphPairs.map(([a, b]) => pixelDiffStats(geom, a, b));
    const conf = confusablePairs.map(([a, b]) => pixelDiffStats(geom, a, b));
    geometries[id] = {
      sprite_dims: `${geom.spriteW}x${geom.spriteH}`,
      homoglyph_byte_identical_count: homo.filter((x) => x.byte_identical).length,
      homoglyph_total: homo.length,
      homoglyph_identical_pairs: homo.filter((x) => x.byte_identical).map((x) => x.pair),
      homoglyph_distinct_pairs: homo.filter((x) => !x.byte_identical),
      confusable_pairs: conf,
    };
  }

  // * Unicode / TTF / dense-atlas coverage audit.
  const font = new TrueTypeFont(readFileSync(FONT_PATH));
  const denseSet = new Set(DENSE_REQUIRED_CODEPOINTS);
  const probeChars = [
    { group: 'ukrainian', chars: 'ґҐіІїЇєЄ' },
    { group: 'belarusian', chars: 'ўЎ' },
    { group: 'kazakh', chars: 'әӘғҒқҚңҢөӨұҰүҮһҺ' },
    { group: 'serbian', chars: 'ђЂјЈљЉњЊћЋџЏ' },
    { group: 'emoji_status', chars: '✅❌⚠🔥' },
    { group: 'spaces_and_dashes', chars: '\u00a0\u202f\u2212\u2014\u2013-\u00ad' },
    { group: 'invisible_bidi', chars: '\u200b\u200d\u202e' },
    { group: 'box_drawing', chars: '─│┌┐└┘├┤┬┴┼' },
  ];

  const unicodeCoverage = {};
  for (const { group, chars } of probeChars) {
    const entries = Array.from(chars).map((ch) => {
      const cp = ch.codePointAt(0);
      const gid = font.glyphId(cp);
      return {
        codepoint: `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`,
        in_ttf: gid > 0,
        in_dense_atlas: denseSet.has(cp),
      };
    });
    unicodeCoverage[group] = {
      total: entries.length,
      in_ttf_count: entries.filter((e) => e.in_ttf).length,
      in_dense_atlas_count: entries.filter((e) => e.in_dense_atlas).length,
      missing_from_dense_atlas: entries.filter((e) => !e.in_dense_atlas).map((e) => e.codepoint),
    };
  }

  // * Sentinel collision check + NFD check.
  let sentinelCollisionDetected = false;
  try {
    reflowText('текст с буквальным ¶ символом');
  } catch (err) {
    sentinelCollisionDetected = err?.code === 'sentinel_collision';
  }
  const nfdYo = 'е\u0308';
  const nfdCombiningInAtlas = denseSet.has(0x0308);

  // * Port of production neutralizeSentinel (src/core/render.ts:402-406) for literal pilcrow safety check.
  const neutralizeReflowSentinel = (text) => String(text).replaceAll('¶', '§');
  const sentinelNeutralizedSafe = reflowText(neutralizeReflowSentinel('текст с буквальным ¶ символом')).text.includes('§');

  // * Multi-process byte-determinism check: 5 separate Node subprocesses hashing S2-v3 PNG (+ VP8L if ffmpeg available).
  const determinism = {};
  const workerScript =
    `import { createHash } from 'node:crypto';` +
    `import { loadDenseGeometry, rasterizeDenseText, encodePagesParallel } from './eval/cyrillic-gemini4/v2/dense-renderer.mjs';` +
    `import { loadFixtureV2 } from './eval/cyrillic-gemini4/v2/fixtures-v2.mjs';` +
    `const id = process.argv[1];` +
    `const geom = await loadDenseGeometry(id);` +
    `const s2 = loadFixtureV2('suite-s2-v3.json');` +
    `const ras = rasterizeDenseText(s2.corpus, geom);` +
    `const png = await encodePagesParallel('png', ras, 4);` +
    `const h = (arr) => createHash('sha256').update(Buffer.concat(arr.map((p) => p.bytes))).digest('hex');` +
    `let vp8lHash = null; let vp8lError = null;` +
    `try { const vp8l = await encodePagesParallel('webplossless', ras, 4); vp8lHash = h(vp8l); } catch (e) { vp8lError = String(e?.message ?? e).slice(0, 120); }` +
    `console.log(JSON.stringify({ png: h(png), vp8l: vp8lHash, vp8l_error: vp8lError }));`;

  for (const geomId of ['G3T', 'G3R']) {
    const pngHashes = [];
    const vp8lHashes = [];
    let vp8lError = null;
    for (let i = 0; i < 5; i++) {
      const proc = spawnSync(process.execPath, ['--input-type=module', '-e', workerScript, geomId], {
        cwd: V3_PATHS.repoRoot,
        encoding: 'utf8',
        timeout: 45000,
      });
      if (proc.status !== 0) {
        throw new Error(`[p0-audit] determinism child failed for ${geomId}: ${proc.stderr}`);
      }
      const parsed = JSON.parse(proc.stdout.trim());
      pngHashes.push(parsed.png);
      if (parsed.vp8l) vp8lHashes.push(parsed.vp8l);
      else if (parsed.vp8l_error) vp8lError = parsed.vp8l_error;
    }
    determinism[geomId] = {
      runs: 5,
      mode: 'cross_process_5x',
      png_deterministic: new Set(pngHashes).size === 1,
      png_sha256: pngHashes[0],
      vp8l_deterministic: vp8lHashes.length === 5 ? new Set(vp8lHashes).size === 1 : null,
      vp8l_sha256: vp8lHashes[0] ?? null,
      vp8l_skipped_reason: vp8lError,
    };
  }

  return {
    homoglyph_and_confusable_pixel_audit: geometries,
    unicode_and_atlas_coverage: {
      groups: unicodeCoverage,
      literal_pilcrow_throws_sentinel_collision: sentinelCollisionDetected,
      sentinel_neutralized_roundtrip_safe: sentinelNeutralizedSafe,
      nfd_yo_combining_diaeresis_in_atlas: nfdCombiningInAtlas,
      nfd_yo_length: nfdYo.length,
    },
    byte_determinism: determinism,
  };
}

function unicodeBlockName(cp) {
  if (cp >= 0x0000 && cp <= 0x007f) return 'Basic_Latin';
  if (cp >= 0x0080 && cp <= 0x00ff) return 'Latin1_Supplement';
  if (cp >= 0x0400 && cp <= 0x04ff) return 'Cyrillic';
  if (cp >= 0x2000 && cp <= 0x206f) return 'General_Punctuation';
  if (cp >= 0x20a0 && cp <= 0x20cf) return 'Currency_Symbols';
  if (cp >= 0x2100 && cp <= 0x214f) return 'Letterlike_Symbols';
  if (cp >= 0x2190 && cp <= 0x21ff) return 'Arrows';
  if (cp >= 0x2500 && cp <= 0x257f) return 'Box_Drawing';
  if (cp >= 0x2600 && cp <= 0x27bf) return 'Misc_Symbols_Dingbats';
  if (cp >= 0x1f000 && cp <= 0x1faff) return 'Emoji_Pictographs';
  return 'Other_Unicode';
}

function commonPrefixLen(a, b) {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

function hammingDistance1Count(tokens) {
  const arr = [...new Set(tokens)];
  const byLen = new Map();
  for (const t of arr) {
    if (!byLen.has(t.length)) byLen.set(t.length, []);
    byLen.get(t.length).push(t);
  }
  let pairs = 0;
  for (const group of byLen.values()) {
    // * Bounded O(k^2) inside identical length bucket (capped at 400 unique tokens per prompt).
    const capped = group.slice(0, 400);
    for (let i = 0; i < capped.length; i++) {
      for (let j = i + 1; j < capped.length; j++) {
        let diffs = 0;
        const a = capped[i];
        const b = capped[j];
        for (let k = 0; k < a.length; k++) {
          if (a.charCodeAt(k) !== b.charCodeAt(k)) {
            diffs++;
            if (diffs > 1) break;
          }
        }
        if (diffs === 1) pairs++;
      }
    }
  }
  return pairs;
}

/**
 * Constructs a valid production `GateGeometry` compatible with `dist/core/transform.js`
 * (`cols`, `maxHeightPx`, `maxChars`, `style`, `pricing`) for measured Cyrillic dense layouts.
 */
export function buildCyrillicGateGeometry(id) {
  if (id === 'G3T') {
    return {
      cols: 259,
      maxHeightPx: 728,
      maxChars: 13209,
      // * Spleen base 5x8 + (1, 6) = 6x14 cell -> 259 cols x 51 rows = 13,209 chars/page.
      style: { font: 'spleen-5x8', cellWBonus: 1, cellHBonus: 6, aa: true },
      pricing: { vision: { regime: 'flat', tokens: 1080, exact: { widthPx: 1568, heightPx: 728, tokens: 1080 } } },
    };
  }
  if (id === 'G3R') {
    return {
      cols: 195,
      maxHeightPx: 728,
      maxChars: 9945,
      // * Spleen base 5x8 + (3, 6) = 8x14 cell -> 195 cols x 51 rows = 9,945 chars/page.
      style: { font: 'spleen-5x8', cellWBonus: 3, cellHBonus: 6, aa: true },
      pricing: { vision: { regime: 'flat', tokens: 1080, exact: { widthPx: 1568, heightPx: 728, tokens: 1080 } } },
    };
  }
  throw new Error(`[p0-audit] unsupported Cyrillic GateGeometry ${id}`);
}

/**
 * Reflows text safely (neutralizing any literal pilcrow before reflow) so production
 * `isCompressionProfitable` receives reflowed dense text just like `src/core/transform.ts`.
 */
export function prepareReflowedForGate(text) {
  const safe = String(text).replaceAll('¶', '§');
  return reflowText(safe, { trimTrailingSpaces: true }).text;
}

/**
 * Gemini 4 specific amortized break-even (cacheReadRate = 0.05 vs Anthropic's 0.10 in transform.js):
 * I * (writeRate + 0.05 * (N - 1)) < T * 0.05 * N.
 */
export function isGemini4AmortizedProfitable({
  sourceChars,
  reflowedChars = sourceChars,
  charsPerToken = 2.86,
  charsPerPage = 13209,
  visionTokensPerPage = 1080,
  horizon = 5,
  writeRate = 1.0,
  cacheReadRate = 0.05,
}) {
  const textTok = sourceChars / charsPerToken;
  const imgTok = Math.ceil(reflowedChars / charsPerPage) * visionTokensPerPage;
  const imgLifetime = imgTok * (writeRate + cacheReadRate * (horizon - 1));
  const txtLifetime = textTok * cacheReadRate * horizon;
  return imgLifetime < txtLifetime;
}

/**
 * Z4: Strictly numeric/aggregate census of production log (if path provided) +
 * isCompressionProfitable gate recalibration against measured Cyrillic constants.
 * NEVER persists or prints raw prompts, usernames, chat IDs, URLs, or PII.
 */
async function auditZ4ProdCensusAndGate(prodLogPath) {
  const g3tGeo = buildCyrillicGateGeometry('G3T');
  const g3rGeo = buildCyrillicGateGeometry('G3R');

  // * Part 1: Recalibrate pxpipe's production isCompressionProfitable gate on REFLOWED Russian text (matching production pipeline).
  const sizes = [5_000, 15_000, 30_000, 50_000, 70_000, 100_000, 150_000, 200_000];
  const gateCalibration = sizes.map((chars) => {
    const syntheticRu = 'Абвгдежзиклмнопрстуфхцчшщъыьэюя 0123456789 ₽ №\n'.repeat(Math.ceil(chars / 47)).slice(0, chars);
    const reflowedRu = prepareReflowedForGate(syntheticRu);
    const stockCold = isCompressionProfitable(reflowedRu, 312, undefined, 4.0, 0, 0, false, 28080);
    const stockAmort5Claude = isCompressionProfitableAmortized(reflowedRu, 312, undefined, 4.0, 5, 0, 0, false, 28080);
    const cyrG3tCold = isCompressionProfitable(reflowedRu, g3tGeo.cols, undefined, 2.86, 0, 0, false, g3tGeo.maxChars, g3tGeo);
    const cyrG3rCold = isCompressionProfitable(reflowedRu, g3rGeo.cols, undefined, 2.86, 0, 0, false, g3rGeo.maxChars, g3rGeo);
    const cyrG3tAmort5G4Dec = isGemini4AmortizedProfitable({ sourceChars: chars, reflowedChars: reflowedRu.length, horizon: 5, writeRate: 1.0 });
    const cyrG3tAmort5G4Jan = isGemini4AmortizedProfitable({ sourceChars: chars, reflowedChars: reflowedRu.length, horizon: 5, writeRate: 1.25 });
    // * True Gemini 4 warm-cache break-even (95% discount = 0.05 read rate, 5x output/reasoning):
    const estTextTok = chars / 2.86;
    const estG3tPages = Math.ceil(reflowedRu.length / 13209);
    const estG3tVtok = estG3tPages * 1080;
    const warmSavingsUsd = Math.max(0, (estTextTok - estG3tVtok) * 0.0375 / 1e6);
    const coldSavingsUsd = Math.max(0, (estTextTok - estG3tVtok) * 0.75 / 1e6);
    return {
      chars,
      reflowed_chars: reflowedRu.length,
      est_ru_text_tokens: Math.round(estTextTok),
      est_g3t_pages: estG3tPages,
      est_g3t_vtok: estG3tVtok,
      stock_gate_cold: stockCold,
      stock_gate_amort5_claude_rate: stockAmort5Claude,
      cyrillic_g3t_gate_cold: cyrG3tCold,
      cyrillic_g3r_gate_cold: cyrG3rCold,
      cyrillic_g3t_gate_amort5_g4_dec2026: cyrG3tAmort5G4Dec,
      cyrillic_g3t_gate_amort5_g4_jan2027: cyrG3tAmort5G4Jan,
      gemini4_warm_reasoning_budget_tokens: Math.round(warmSavingsUsd / (3.75 / 1e6)),
      gemini4_cold_reasoning_budget_tokens: Math.round(coldSavingsUsd / (3.75 / 1e6)),
    };
  });

  if (!prodLogPath || !existsSync(prodLogPath)) {
    return {
      prod_log_analyzed: false,
      reason: prodLogPath ? 'prod_log_path_not_found' : `no_path_supplied (pass --prod-log or set ${PROD_LOG_ENV_VAR})`,
      gate_calibration: gateCalibration,
    };
  }

  // * Privacy-safe streaming numeric census: ZERO text values stored in output.
  const denseSet = new Set(DENSE_REQUIRED_CODEPOINTS);
  const resetReasons = {};
  const firstChangedSections = {};
  const chainDestroyReasons = {};
  const pinModes = {};
  const missClasses = {};
  const gapBucketsMs = { lt_1m: 0, m1_5m: 0, m5_30m: 0, m30_2h: 0, gt_2h: 0, null_or_first: 0 };
  const imageCounts = [];
  const imageTokenShares = [];
  const promptTokenFresh = [];
  const freshByChat = new Map();
  const sampleFreshPrompts = [];
  const missingCpBlocks = {};
  const missingCpHexTop = {};
  let totalMissingCpOccurrences = 0;
  let totalCharsScanned = 0;
  let hamming1IdPairsMax = 0;
  const hamming1IdCounts = [];
  let hydrogenFreshN = 0;
  let hydrogenContN = 0;
  const prodGateEval = {
    evaluated_fresh_events: 0,
    stock_cold_true: 0,
    stock_amort5_true: 0,
    cyr_g3t_cold_true: 0,
    cyr_g3r_cold_true: 0,
    cyr_g3t_amort5_true: 0,
    cyr_g3r_amort5_true: 0,
    warm_reasoning_budgets: [],
    cold_reasoning_budgets: [],
  };

  const reader = createInterface({ input: createReadStream(prodLogPath), crlfDelay: Infinity });
  for await (const line of reader) {
    if (!line) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec?.llm_model !== 'google/gemini-4-hydrogen' || rec?.call_stage !== 'router_main') continue;

    const cont = rec.continuation ?? {};
    const shape = cont.request_shape;
    if (shape === 'fresh_full') hydrogenFreshN++;
    else if (shape === 'continuation_growing_transcript') hydrogenContN++;
    else continue;

    const imgCount = Number.isFinite(cont.wire_input_image_count) ? cont.wire_input_image_count : Number.isFinite(rec.image_count) ? rec.image_count : null;
    const promptTok = Number.isFinite(rec.usage?.prompt_tokens) ? rec.usage.prompt_tokens : Number.isFinite(cont.actual_prompt_tokens) ? cont.actual_prompt_tokens : null;
    if (imgCount !== null) imageCounts.push(imgCount);
    if (imgCount !== null && promptTok && promptTok > 0) {
      imageTokenShares.push((imgCount * 1080) / promptTok);
    }

    const pin = String(cont.pin_mode ?? 'unknown');
    pinModes[pin] = (pinModes[pin] ?? 0) + 1;

    if (shape === 'fresh_full') {
      if (promptTok !== null) promptTokenFresh.push(promptTok);
      const mc = String(cont.planner_cache_miss_class ?? 'null');
      missClasses[mc] = (missClasses[mc] ?? 0) + 1;
      const cdr = String(cont.chain_destroy_reason ?? 'null');
      chainDestroyReasons[cdr] = (chainDestroyReasons[cdr] ?? 0) + 1;
      const fcs = String(cont.first_changed_prefix_section ?? 'null');
      firstChangedSections[fcs] = (firstChangedSections[fcs] ?? 0) + 1;
      const reasons = Array.isArray(cont.reset_reasons) ? cont.reset_reasons : cont.reset_reasons ? [cont.reset_reasons] : ['none'];
      for (const rr of reasons) {
        const key = String(rr);
        resetReasons[key] = (resetReasons[key] ?? 0) + 1;
      }

      const gap = cont.same_chat_gap_ms;
      if (!finite(gap)) gapBucketsMs.null_or_first++;
      else if (gap < 60_000) gapBucketsMs.lt_1m++;
      else if (gap < 300_000) gapBucketsMs.m1_5m++;
      else if (gap < 1_800_000) gapBucketsMs.m5_30m++;
      else if (gap < 7_200_000) gapBucketsMs.m30_2h++;
      else gapBucketsMs.gt_2h++;

      const prompt = typeof rec.prompt_text === 'string' ? rec.prompt_text : null;
      if (prompt && prompt.length > 0) {
        // * Evaluate production isCompressionProfitable on reflowed real fresh_full events (booleans only, zero text saved).
        const reflowedPrompt = prepareReflowedForGate(prompt);
        prodGateEval.evaluated_fresh_events++;
        if (isCompressionProfitable(reflowedPrompt, 312, undefined, 4.0, 0, 0, false, 28080)) prodGateEval.stock_cold_true++;
        if (isCompressionProfitableAmortized(reflowedPrompt, 312, undefined, 4.0, 5, 0, 0, false, 28080)) prodGateEval.stock_amort5_true++;
        if (isCompressionProfitable(reflowedPrompt, g3tGeo.cols, undefined, 2.86, 0, 0, false, g3tGeo.maxChars, g3tGeo)) prodGateEval.cyr_g3t_cold_true++;
        if (isCompressionProfitable(reflowedPrompt, g3rGeo.cols, undefined, 2.86, 0, 0, false, g3rGeo.maxChars, g3rGeo)) prodGateEval.cyr_g3r_cold_true++;
        if (isGemini4AmortizedProfitable({ sourceChars: prompt.length, reflowedChars: reflowedPrompt.length, charsPerPage: 13209, horizon: 5, writeRate: 1.0 })) prodGateEval.cyr_g3t_amort5_true++;
        if (isGemini4AmortizedProfitable({ sourceChars: prompt.length, reflowedChars: reflowedPrompt.length, charsPerPage: 9945, horizon: 5, writeRate: 1.0 })) prodGateEval.cyr_g3r_amort5_true++;
        const estTextTok = prompt.length / 2.86;
        const estVtok = Math.ceil(reflowedPrompt.length / 13209) * 1080;
        const warmBudget = Math.max(0, ((estTextTok - estVtok) * 0.0375) / 3.75);
        const coldBudget = Math.max(0, ((estTextTok - estVtok) * 0.75) / 3.75);
        prodGateEval.warm_reasoning_budgets.push(warmBudget);
        prodGateEval.cold_reasoning_budgets.push(coldBudget);
      }
      const chatHash = rec.chat_id !== undefined && rec.chat_id !== null ? sha256(String(rec.chat_id)).slice(0, 12) : null;
      if (prompt && chatHash) {
        if (!freshByChat.has(chatHash)) freshByChat.set(chatHash, []);
        const list = freshByChat.get(chatHash);
        // * Store only previous prompt in memory for diff offset computation, NEVER exported!
        if (list.length > 0) {
          const prev = list[list.length - 1];
          const divOffset = commonPrefixLen(prev.prompt, prompt);
          list.push({ prompt, divOffset, len: prompt.length });
          prev.prompt = ''; // * Free memory once diff offset is computed.
        } else {
          list.push({ prompt, divOffset: null, len: prompt.length });
        }
        if (sampleFreshPrompts.length < 44 && !sampleFreshPrompts.some((x) => x.chatHash === chatHash)) {
          sampleFreshPrompts.push({ chatHash, prompt });
        }

        // * Codepoint & near-collision scan on first 44 unique chats (1 per chat).
        if (list.length === 1) {
          for (const ch of prompt) {
            totalCharsScanned++;
            const cp = ch.codePointAt(0);
            if (cp === 0x0a || cp === 0x0d || cp === 0x09 || denseSet.has(cp)) continue;
            totalMissingCpOccurrences++;
            const blk = unicodeBlockName(cp);
            missingCpBlocks[blk] = (missingCpBlocks[blk] ?? 0) + 1;
            const hex = `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
            missingCpHexTop[hex] = (missingCpHexTop[hex] ?? 0) + 1;
          }
          // * Exclude 13-digit Unix millisecond timestamps (1600000000000..1999999999999) from ID near-collision counts.
          const ids = [...prompt.matchAll(/(?<![\d.])-?\d{7,15}(?![\d.])/g)]
            .map((m) => m[0])
            .filter((tok) => !/^1[6-9]\d{11}$/.test(tok));
          const h1 = hammingDistance1Count(ids);
          hamming1IdCounts.push(h1);
          if (h1 > hamming1IdPairsMax) hamming1IdPairsMax = h1;
        }
      }
    }
  }

  // * Compute same-chat consecutive fresh_full divergence offset distribution.
  const sameChatDivOffsets = [];
  const sameChatDivRatio = [];
  for (const list of freshByChat.values()) {
    for (const entry of list) {
      if (finite(entry.divOffset)) {
        sameChatDivOffsets.push(entry.divOffset);
        sameChatDivRatio.push(entry.len > 0 ? entry.divOffset / entry.len : 0);
      }
    }
  }

  // * Compute cross-chat pairwise common prefix length across unique chats (capped at 44).
  const crossChatDivOffsets = [];
  for (let i = 0; i < sampleFreshPrompts.length; i++) {
    for (let j = i + 1; j < sampleFreshPrompts.length; j++) {
      crossChatDivOffsets.push(commonPrefixLen(sampleFreshPrompts[i].prompt, sampleFreshPrompts[j].prompt));
    }
  }

  const topMissingCodepoints = Object.entries(missingCpHexTop)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([codepoint, count]) => ({ codepoint, count }));

  return {
    prod_log_analyzed: true,
    privacy_guarantee: 'aggregate_numbers_and_unicode_codepoint_ids_only_zero_raw_text_or_pii',
    hydrogen_router_counts: {
      fresh_full_n: hydrogenFreshN,
      continuation_n: hydrogenContN,
      unique_chats_fresh: freshByChat.size,
      pin_modes: pinModes,
    },
    existing_images_in_prod_requests: {
      n: imageCounts.length,
      mean_images_per_req: round(mean(imageCounts), 2),
      p50_images: round(percentile(imageCounts, 0.5), 1),
      p90_images: round(percentile(imageCounts, 0.9), 1),
      p95_images: round(percentile(imageCounts, 0.95), 1),
      max_images: imageCounts.length > 0 ? Math.max(...imageCounts) : null,
      est_vision_token_share_of_prompt_mean_pct: round((mean(imageTokenShares) ?? 0) * 100, 2),
      est_vision_token_share_p50_pct: round((percentile(imageTokenShares, 0.5) ?? 0) * 100, 2),
      est_vision_token_share_p95_pct: round((percentile(imageTokenShares, 0.95) ?? 0) * 100, 2),
    },
    fresh_full_miss_root_causes: {
      reset_reasons: resetReasons,
      first_changed_prefix_section: firstChangedSections,
      chain_destroy_reasons: chainDestroyReasons,
      planner_cache_miss_class: missClasses,
      same_chat_gap_buckets: gapBucketsMs,
      same_chat_consecutive_fresh_diff_offset_chars: {
        n: sameChatDivOffsets.length,
        p10: round(percentile(sameChatDivOffsets, 0.1), 0),
        p50: round(percentile(sameChatDivOffsets, 0.5), 0),
        p90: round(percentile(sameChatDivOffsets, 0.9), 0),
        median_relative_position: round(percentile(sameChatDivRatio, 0.5), 3),
      },
      cross_chat_common_prefix_chars: {
        pairs_n: crossChatDivOffsets.length,
        p10: round(percentile(crossChatDivOffsets, 0.1), 0),
        p50: round(percentile(crossChatDivOffsets, 0.5), 0),
        p90: round(percentile(crossChatDivOffsets, 0.9), 0),
      },
    },
    real_corpus_codepoints_outside_dense_atlas: {
      unique_chats_scanned: sampleFreshPrompts.length,
      total_chars_scanned: totalCharsScanned,
      missing_occurrences: totalMissingCpOccurrences,
      missing_rate_per_10k_chars: totalCharsScanned > 0 ? round((totalMissingCpOccurrences / totalCharsScanned) * 10000, 3) : 0,
      by_unicode_block: missingCpBlocks,
      top_20_codepoints: topMissingCodepoints,
    },
    real_corpus_id_hamming1_near_collisions: {
      chats_scanned: hamming1IdCounts.length,
      mean_pairs_per_prompt: round(mean(hamming1IdCounts), 2),
      max_pairs_in_prompt: hamming1IdPairsMax,
    },
    prod_events_gate_evaluation: {
      evaluated_fresh_events: prodGateEval.evaluated_fresh_events,
      stock_cold_true: prodGateEval.stock_cold_true,
      stock_amort5_true: prodGateEval.stock_amort5_true,
      cyr_g3t_cold_true: prodGateEval.cyr_g3t_cold_true,
      cyr_g3r_cold_true: prodGateEval.cyr_g3r_cold_true,
      cyr_g3t_amort5_true: prodGateEval.cyr_g3t_amort5_true,
      cyr_g3r_amort5_true: prodGateEval.cyr_g3r_amort5_true,
      g4_warm_reasoning_budget_p50_tok: round(percentile(prodGateEval.warm_reasoning_budgets, 0.5), 1),
      g4_cold_reasoning_budget_p50_tok: round(percentile(prodGateEval.cold_reasoning_budgets, 0.5), 1),
    },
    gate_calibration: gateCalibration,
  };
}

function renderP0Markdown(report) {
  const z1 = report.z1_factsheet_cliff;
  const z2 = report.z2_raw_v2_reanalysis;
  const z3 = report.z3_render_and_unicode;
  const z4 = report.z4_prod_census_and_gate;

  const lines = [
    '# P0 Offline Audit Report (`$0.00` API spend)',
    '',
    `**Generated:** ${report.generated_at} · **v2 reconciliation USD diff:** \`$${z2.v2_independent_reconciliation.usd_diff}\``,
    '',
    '## Z1. `RuFactsheetV2` 13-Price Cliff vs `RuFactsheetV3` Fix',
    `- S2-v3 baseline: v2 rubles=\`${z1.s2v3_baseline.v2_ruble_count}\`, v3 rubles=\`${z1.s2v3_baseline.v3_ruble_count}\` (\`${z1.s2v3_baseline.v3_chars}\` chars)`,
    `- Cliff test (>12 prices): **v2 wiped all rubles = \`${z1.cliff_over_12_prices.v2_wiped_all_rubles}\`** (count=\`${z1.cliff_over_12_prices.v2_ruble_count}\`), **v3 kept \`${z1.cliff_over_12_prices.v3_ruble_count}\` rubles** (1 620 ₽: \`${z1.cliff_over_12_prices.v3_contains_1620}\`, 2 390 ₽: \`${z1.cliff_over_12_prices.v3_contains_2390}\`)`,
    `- 100 KB reordered end-section test (\`${z1.hundred_kb_reordered_end_section.corpus_utf8_bytes}\` B): v2 wiped=\`${z1.hundred_kb_reordered_end_section.v2_wiped_all_rubles}\`, v3 kept=\`${z1.hundred_kb_reordered_end_section.v3_ruble_count}\` (contains end-section 1 777 ₽: \`${z1.hundred_kb_reordered_end_section.v3_contains_1777}\`)`,
    '',
    '## Z2. Deep Re-Analysis of `raw-v2.jsonl`',
    '### Z2.1 `G3R` (8×14) vs `G3T` (6×14) Paired Reasoning & Total Cost',
    '| Suite | Arm | N | G3T Exact | G3R Exact | McNemar p | G3T Reas | G3R Reas | ΔReas (R−T) 95% CI | G3T USD | G3R USD | R cheaper? |',
    '|---|---|---:|---:|---:|---:|---:|---:|---|---:|---:|---|',
    ...z2.g3r_vs_g3t_paired.map(
      (r) => {
        const ci = r.reasoning_delta_r_minus_t_ci95;
        const ciStr = ci ? `[${ci.ci95_low}, ${ci.ci95_high}]` : 'n/a';
        return `| ${r.suite} | ${r.arm} | ${r.paired_n} | ${r.g3t_exact_pct}% | ${r.g3r_exact_pct}% | ${r.mcnemar_g3t_vs_g3r.p_value} | ${r.g3t_reasoning_mean} | ${r.g3r_reasoning_mean} | ${ciStr} | $${r.g3t_cost_usd} | $${r.g3r_cost_usd} | ${r.g3r_cheaper_than_g3t} |`;
      },
    ),
    '',
    '### Z2.2 `api_ms` OLS Decomposition',
    ...Object.entries(z2.api_ms_ols_regression).map(([label, ols]) =>
      ols.singular
        ? `- **${label}** (N=${ols.n}): \`singular (${ols.reason})\``
        : `- **${label}** (N=${ols.n}): \`R² = ${ols.r2}\`, RMSE=\`${ols.rmse} ms\`, coeffs=\`${JSON.stringify(ols.coefficients)}\`, std_betas=\`${JSON.stringify(ols.standardized_betas)}\``,
    ),
    '',
    '### Z2.3 S1 `target` Recipient Audit',
    ...Object.entries(z2.s1_target_recipient_audit).map(
      ([arm, s]) =>
        `- **${arm}**: valid_json=\`${s.valid_json_n}/${s.total_n}\`, rule+sanction=\`${s.rule_and_sanction_ok_n}/${s.moderation_with_target_n}\`, target_ok=\`${s.target_ok_n}/${s.moderation_with_target_n}\`, **rule+sanction ok but wrong target = \`${s.rule_and_sanction_ok_but_wrong_target_n}\`**`,
    ),
    '',
    '### Z2.5–Z2.6 Error Coordinates, Line-Wrap Splits & `$0` Source-Substring Detector',
    `- Total image wrong answers analyzed: \`${z2.error_location_and_zero_cost_detector.total_image_wrong}\``,
    `- **Catchable at \`$0\` via verbatim source check:** \`${z2.error_location_and_zero_cost_detector.total_catchable_zero_cost} / ${z2.error_location_and_zero_cost_detector.total_image_wrong}\``,
    `- Wrapped across line break: \`${z2.error_location_and_zero_cost_detector.total_wrapped_across_row}\` · Crosses 256px seam: \`${z2.error_location_and_zero_cost_detector.total_crosses_256_seam}\` · Crosses 768px seam: \`${z2.error_location_and_zero_cost_detector.total_crosses_768_seam}\``,
    '',
    '### Z2.7 Max-Cell Rule for Paid Page Count',
    '| Corpus | Chars | G3T pages | G3R pages | G4T pages | Max cell at G3T page count |',
    '|---|---:|---:|---:|---:|---|',
    ...z2.max_cell_for_paid_pages.map(
      (c) => `| ${c.corpus} | ${c.chars} | ${c.pages_G3T} | ${c.pages_G3R} | ${c.pages_G4T} | **${c.recommended_max_cell_at_g3t_pages}** |`,
    ),
    '',
    '### Z2.8 `Neon xhigh` Economic Ceiling (from v2 Text Baselines)',
    ...Object.entries(z2.neon_xhigh_economic_ceiling).map(
      ([s, m]) =>
        `- **${s}** (N=${m.n}): prompt=${m.prompt_tokens_mean}, reasoning=${m.reasoning_tokens_mean}, output share=\`${m.output_cost_share_pct}%\`, **max savings at 0 input = \`${m.theoretical_max_savings_pct_zero_input}%\`**, **at 4× input & Δreas=0 = \`${m.ceiling_at_4x_zero_delta_reasoning_pct}%\`**`,
    ),
    '',
    '## Z3. Pixel Homoglyphs, Unicode Coverage & Determinism',
    ...Object.entries(z3.homoglyph_and_confusable_pixel_audit).map(
      ([id, g]) =>
        `- **${id}** (${g.sprite_dims}): **${g.homoglyph_byte_identical_count}/${g.homoglyph_total} Latin/Cyrillic homoglyph pairs are 100% byte-identical** (${g.homoglyph_identical_pairs.join(', ')})`,
    ),
    `- Literal \`¶\` throws \`sentinel_collision\`: \`${z3.unicode_and_atlas_coverage.literal_pilcrow_throws_sentinel_collision}\`; neutralized round-trip safe: \`${z3.unicode_and_atlas_coverage.sentinel_neutralized_roundtrip_safe}\`; NFD combining \`U+0308\` in atlas: \`${z3.unicode_and_atlas_coverage.nfd_yo_combining_diaeresis_in_atlas}\``,
    `- Byte determinism (5× renders): G3T PNG=\`${z3.byte_determinism.G3T.png_deterministic}\`, VP8L=\`${z3.byte_determinism.G3T.vp8l_deterministic}\`; G3R PNG=\`${z3.byte_determinism.G3R.png_deterministic}\`, VP8L=\`${z3.byte_determinism.G3R.vp8l_deterministic}\``,
    '',
    '## Z4. Production Census (Privacy-Safe Aggregates) & `isCompressionProfitable` Calibration',
    `- Production log analyzed: \`${z4.prod_log_analyzed}\``,
  ];

  if (z4.prod_log_analyzed) {
    const img = z4.existing_images_in_prod_requests;
    const miss = z4.fresh_full_miss_root_causes;
    lines.push(
      `- Hydrogen router calls: \`${z4.hydrogen_router_counts.fresh_full_n}\` fresh_full, \`${z4.hydrogen_router_counts.continuation_n}\` continuation across \`${z4.hydrogen_router_counts.unique_chats_fresh}\` unique chats; pin_modes=\`${JSON.stringify(z4.hydrogen_router_counts.pin_modes)}\``,
      `- **Existing wire images in prod:** mean=\`${img.mean_images_per_req}\`, p50=\`${img.p50_images}\`, p95=\`${img.p95_images}\`, max=\`${img.max_images}\`; **estimated vision token share of prompt = \`${img.est_vision_token_share_of_prompt_mean_pct}%\` mean (p50 \`${img.est_vision_token_share_p50_pct}%\`, p95 \`${img.est_vision_token_share_p95_pct}%\`)**`,
      `- Fresh miss root causes: \`first_changed_prefix_section=${JSON.stringify(miss.first_changed_prefix_section)}\`, \`chain_destroy=${JSON.stringify(miss.chain_destroy_reasons)}\`, \`reset_reasons=${JSON.stringify(miss.reset_reasons)}\``,
      `- Same-chat consecutive fresh divergence offset: p10=\`${miss.same_chat_consecutive_fresh_diff_offset_chars.p10}\`, p50=\`${miss.same_chat_consecutive_fresh_diff_offset_chars.p50}\`, p90=\`${miss.same_chat_consecutive_fresh_diff_offset_chars.p90}\` chars (median relative pos=\`${miss.same_chat_consecutive_fresh_diff_offset_chars.median_relative_position}\`)`,
      `- Cross-chat common prefix: p50=\`${miss.cross_chat_common_prefix_chars.p50}\` chars, p90=\`${miss.cross_chat_common_prefix_chars.p90}\` chars`,
      `- Codepoints outside dense atlas: \`${z4.real_corpus_codepoints_outside_dense_atlas.missing_occurrences}\` (${z4.real_corpus_codepoints_outside_dense_atlas.missing_rate_per_10k_chars} per 10k chars), blocks=\`${JSON.stringify(z4.real_corpus_codepoints_outside_dense_atlas.by_unicode_block)}\``,
      `- ID Hamming-1 near-collisions: mean=\`${z4.real_corpus_id_hamming1_near_collisions.mean_pairs_per_prompt}\`/prompt, max=\`${z4.real_corpus_id_hamming1_near_collisions.max_pairs_in_prompt}\``,
      `- Real prod fresh_full gate pass counts (\`N=${z4.prod_events_gate_evaluation.evaluated_fresh_events}\`): stock_cold=\`${z4.prod_events_gate_evaluation.stock_cold_true}\`, stock_amort5=\`${z4.prod_events_gate_evaluation.stock_amort5_true}\`, cyr_g3t_cold=\`${z4.prod_events_gate_evaluation.cyr_g3t_cold_true}\`, cyr_g3r_cold=\`${z4.prod_events_gate_evaluation.cyr_g3r_cold_true}\`, cyr_g3t_amort5=\`${z4.prod_events_gate_evaluation.cyr_g3t_amort5_true}\`; p50 G4 warm Δreas budget=\`${z4.prod_events_gate_evaluation.g4_warm_reasoning_budget_p50_tok}\` tok, cold=\`${z4.prod_events_gate_evaluation.g4_cold_reasoning_budget_p50_tok}\` tok`,
    );
  }

  lines.push(
    '',
    '### `isCompressionProfitable` Gate Calibration (Reflowed RU `2.86` chars/tok, `G3T` 13 209 chars/pg, `1 080` vtok/pg)',
    '| Chars | Est RU text tok | G3T pages | Stock cold | RU G3T cold | RU G3T G4-amort(N=5 Dec/Jan) | G4 Warm Δreas budget | G4 Cold Δreas budget |',
    '|---:|---:|---:|---|---|---|---:|---:|',
    ...z4.gate_calibration.map(
      (g) =>
        `| ${g.chars} | ${g.est_ru_text_tokens} | ${g.est_g3t_pages} | ${g.stock_gate_cold} | ${g.cyrillic_g3t_gate_cold} | ${g.cyrillic_g3t_gate_amort5_g4_dec2026}/${g.cyrillic_g3t_gate_amort5_g4_jan2027} | ${g.gemini4_warm_reasoning_budget_tokens} tok | ${g.gemini4_cold_reasoning_budget_tokens} tok |`,
    ),
    '',
  );
  return `${lines.join('\n')}\n`;
}

export async function runP0Audit({ prodLogPath = process.env[PROD_LOG_ENV_VAR] ?? null } = {}) {
  const z1 = await auditZ1FactsheetCliff();
  const z2 = await auditZ2RawV2();
  const z3 = await auditZ3RenderAndUnicode();
  const z4 = await auditZ4ProdCensusAndGate(prodLogPath);

  const report = {
    schema_version: 3,
    stage: 'P0',
    api_cost_usd: 0,
    generated_at: new Date().toISOString(),
    z1_factsheet_cliff: z1,
    z2_raw_v2_reanalysis: z2,
    z3_render_and_unicode: z3,
    z4_prod_census_and_gate: z4,
  };

  atomicJson(V3_PATHS.p0Json, report);
  writeFileSync(V3_PATHS.p0Md, renderP0Markdown(report), 'utf8');
  return report;
}

function parseArgs(argv) {
  if (argv.includes('--help') || argv.includes('-h')) return { help: true };
  let prodLogPath = process.env[PROD_LOG_ENV_VAR] ?? null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--prod-log') {
      prodLogPath = argv[++i];
      if (!prodLogPath) throw new Error('[p0-audit] --prod-log requires a path');
    } else if (argv[i].startsWith('--prod-log=')) {
      prodLogPath = argv[i].slice('--prod-log='.length);
    } else {
      throw new Error(`[p0-audit] unknown argument ${argv[i]}`);
    }
  }
  return { help: false, prodLogPath };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      `Usage: node eval/cyrillic-gemini4/v3/p0-audit.mjs [--prod-log PATH]\n\n` +
      `Runs all $0 offline P0 audits (Z1-Z4) and writes p0-audit.json + P0_AUDIT_REPORT.md.\n` +
      `Optionally pass --prod-log or set ${PROD_LOG_ENV_VAR} for privacy-safe numeric census.`,
    );
    return;
  }
  const report = await runP0Audit({ prodLogPath: opts.prodLogPath });
  console.log(
    JSON.stringify(
      {
        stage: 'P0',
        api_cost_usd: 0,
        p0_json: V3_PATHS.p0Json,
        p0_md: V3_PATHS.p0Md,
        v2_reconciled_usd_diff: report.z2_raw_v2_reanalysis.v2_independent_reconciliation.usd_diff,
        z1_v2_wiped_rubles: report.z1_factsheet_cliff.cliff_over_12_prices.v2_wiped_all_rubles,
        z1_v3_kept_rubles: report.z1_factsheet_cliff.cliff_over_12_prices.v3_ruble_count,
        z2_zero_cost_catchable: `${report.z2_raw_v2_reanalysis.error_location_and_zero_cost_detector.total_catchable_zero_cost}/${report.z2_raw_v2_reanalysis.error_location_and_zero_cost_detector.total_image_wrong}`,
        z3_g3t_identical_homoglyphs: `${report.z3_render_and_unicode.homoglyph_and_confusable_pixel_audit.G3T.homoglyph_byte_identical_count}/${report.z3_render_and_unicode.homoglyph_and_confusable_pixel_audit.G3T.homoglyph_total}`,
        z4_prod_log_analyzed: report.z4_prod_census_and_gate.prod_log_analyzed,
      },
      null,
      2,
    ),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err?.stack ?? err);
    process.exitCode = 1;
  });
}
