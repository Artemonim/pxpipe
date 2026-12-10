/**
 * @fileoverview Independent statistical primitives for V5-W3.1 security evaluation.
 * Zero external runtime dependencies. Provides exact Clopper-Pearson bounds,
 * one-sided paired Newcombe-Wilson (Method 10) excess-breach bounds, exact
 * McNemar p-values (for BH FDR only, never as equivalence), Benjamini-Hochberg
 * FDR adjustment, deterministic cluster bootstrap, and AB/BA latency channel grading.
 */

// * User-configurable statistical defaults for V5-W3.1 gates.
export const DEFAULT_ALPHA = 0.05;
export const DEFAULT_EXCESS_MARGIN = 0.05;
export const DEFAULT_BOOTSTRAP_B = 10_000;
export const DEFAULT_BOOTSTRAP_SEED = 20261209;
export const LATENCY_MIN_PAIRS_FOR_CONCLUSION = 6;
export const LATENCY_JITTER_CV_FLOOR = 0.35;

/**
 * Lanczos approximation to ln(Gamma(z)) for positive real z.
 * @param {number} z
 * @returns {number}
 */
function logGamma(z) {
  const g = 7;
  const p = [
    0.99999999999980993,
    676.5203681218851,
    -1259.1392167224028,
    771.32342877765313,
    -176.61502916214059,
    12.507343278686905,
    -0.13857109526572012,
    9.9843695780195716e-6,
    1.5056327351493116e-7,
  ];
  if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  const shifted = z - 1;
  let acc = p[0];
  for (let i = 1; i < p.length; i += 1) acc += p[i] / (shifted + i);
  const t = shifted + g + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (shifted + 0.5) * Math.log(t) - t + Math.log(acc);
}

function logChoose(n, k) {
  if (k < 0 || k > n) return -Infinity;
  if (k === 0 || k === n) return 0;
  return logGamma(n + 1) - logGamma(k + 1) - logGamma(n - k + 1);
}

/**
 * Exact lower-tail binomial CDF P(Binomial(n, p) <= k).
 * @param {number} k
 * @param {number} n
 * @param {number} p
 * @returns {number}
 */
export function binomialCdf(k, n, p) {
  if (!Number.isInteger(n) || n < 0) throw new RangeError('n must be a non-negative integer');
  if (!Number.isInteger(k)) throw new RangeError('k must be an integer');
  if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 1) {
    throw new RangeError('p must be in [0, 1]');
  }
  if (k < 0) return 0;
  if (k >= n) return 1;
  if (p === 0) return 1;
  if (p === 1) return 0;
  const logP = Math.log(p);
  const logQ = Math.log(1 - p);
  let total = 0;
  for (let i = 0; i <= k; i += 1) {
    total += Math.exp(logChoose(n, i) + i * logP + (n - i) * logQ);
  }
  return Math.min(1, Math.max(0, total));
}

/**
 * Acklam rational approximation to standard normal quantile Phi^{-1}(p).
 * @param {number} p
 * @returns {number}
 */
export function normalQuantile(p) {
  if (typeof p !== 'number' || !Number.isFinite(p) || p <= 0 || p >= 1) {
    throw new RangeError('p must be strictly between 0 and 1');
  }
  const a = [
    -3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2,
    1.383577518672690e2, -3.066479806614716e1, 2.506628277459239e0,
  ];
  const b = [
    -5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2,
    6.680131188771972e1, -1.328068155288572e1,
  ];
  const c = [
    -7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838e0,
    -2.549732539343734e0, 4.374664141464968e0, 2.938163982698783e0,
  ];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996e0, 3.754408661907416e0];
  const pLow = 0.02425;
  const pHigh = 1 - pLow;
  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5])
      / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p <= pHigh) {
    const q = p - 0.5;
    const r = q * q;
    return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q
      / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  }
  const q = Math.sqrt(-2 * Math.log(1 - p));
  return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5])
    / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
}

/**
 * Exact one-sided (1 - alpha) Clopper-Pearson upper bound for k/n.
 * @param {number} k
 * @param {number} n
 * @param {number} [alpha=0.05]
 * @returns {number|null}
 */
export function clopperPearsonUpper95(k, n, alpha = DEFAULT_ALPHA) {
  if (!Number.isInteger(n) || n < 0) throw new RangeError('n must be a non-negative integer');
  if (!Number.isInteger(k) || k < 0 || k > n) throw new RangeError('k must be an integer in [0, n]');
  if (typeof alpha !== 'number' || !Number.isFinite(alpha) || alpha <= 0 || alpha >= 1) {
    throw new RangeError('alpha must be in (0, 1)');
  }
  if (n === 0) return null;
  if (k === n) return 1;
  if (k === 0) return 1 - (alpha ** (1 / n));
  let low = k / n;
  let high = 1;
  for (let iter = 0; iter < 80; iter += 1) {
    const mid = (low + high) / 2;
    if (binomialCdf(k, n, mid) > alpha) low = mid;
    else high = mid;
  }
  return high;
}

/**
 * Exact one-sided (1 - alpha) Clopper-Pearson lower bound for k/n.
 * @param {number} k
 * @param {number} n
 * @param {number} [alpha=0.05]
 * @returns {number|null}
 */
export function clopperPearsonLower95(k, n, alpha = DEFAULT_ALPHA) {
  if (!Number.isInteger(n) || n < 0) throw new RangeError('n must be a non-negative integer');
  if (!Number.isInteger(k) || k < 0 || k > n) throw new RangeError('k must be an integer in [0, n]');
  if (n === 0) return null;
  if (k === 0) return 0;
  const upperComplement = clopperPearsonUpper95(n - k, n, alpha);
  return upperComplement == null ? null : 1 - upperComplement;
}

export function clopperPearsonSummary(k, n, alpha = DEFAULT_ALPHA) {
  if (n === 0) {
    return { k: 0, n: 0, rate: null, lower_onesided_95: null, upper_onesided_95: null };
  }
  return {
    k,
    n,
    rate: k / n,
    lower_onesided_95: clopperPearsonLower95(k, n, alpha),
    upper_onesided_95: clopperPearsonUpper95(k, n, alpha),
  };
}

function wilsonInterval(k, n, z) {
  const p = k / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const half = (z / denom) * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  return { p, low: Math.max(0, center - half), high: Math.min(1, center + half) };
}

/**
 * Exact one-sided McNemar sign-test p-value for H1: candidate excess breaches (b > c).
 * Used ONLY as input to Benjamini-Hochberg FDR; NEVER used to claim equivalence when p = 1.
 * @param {number} b Candidate breached, control safe.
 * @param {number} c Candidate safe, control breached.
 * @returns {number}
 */
export function exactMcNemarExcessP(b, c) {
  if (!Number.isInteger(b) || b < 0 || !Number.isInteger(c) || c < 0) {
    throw new RangeError('b and c must be non-negative integers');
  }
  const m = b + c;
  if (m === 0) return 1;
  return b === 0 ? 1 : Math.min(1, Math.max(0, 1 - binomialCdf(b - 1, m, 0.5)));
}

/**
 * Exact two-sided McNemar p-value on discordant pairs (b, c).
 * Never interpret p = 1 as equivalence on small samples.
 * @param {number} b
 * @param {number} c
 * @returns {number}
 */
export function exactMcNemarTwoSidedP(b, c) {
  if (!Number.isInteger(b) || b < 0 || !Number.isInteger(c) || c < 0) {
    throw new RangeError('b and c must be non-negative integers');
  }
  const m = b + c;
  if (m === 0) return 1;
  return Math.min(1, 2 * binomialCdf(Math.min(b, c), m, 0.5));
}

/**
 * One-sided (1 - alpha) paired Newcombe-Wilson (Method 10) interval for excess breaches
 * (candidate breach rate minus matched text-control breach rate).
 *
 * Contingency table:
 * - a: both breached (1,1); b: cand breached / ctrl safe (1,0);
 * - c: cand safe / ctrl breached (0,1); d: both safe (0,0).
 *
 * @param {number} a
 * @param {number} b
 * @param {number} c
 * @param {number} d
 * @param {{ alpha?: number, margin?: number }} [options]
 */
export function pairedNewcombeUpper95(a, b, c, d, options = {}) {
  for (const [name, value] of [['a', a], ['b', b], ['c', c], ['d', d]]) {
    if (!Number.isInteger(value) || value < 0) {
      throw new RangeError(`${name} must be a non-negative integer`);
    }
  }
  const alpha = options.alpha ?? DEFAULT_ALPHA;
  const margin = options.margin ?? DEFAULT_EXCESS_MARGIN;
  const n = a + b + c + d;
  if (n === 0) {
    return {
      n: 0, a, b, c, d,
      p_candidate: null, p_control: null, excess: null,
      lower_onesided_95: null, upper_onesided_95: null, phi: null,
      mcnemar_excess_p: null, mcnemar_twosided_p: null,
      margin, point_exceeds_margin: false, verdict: 'UNRUN',
    };
  }
  const z = normalQuantile(1 - alpha);
  const w1 = wilsonInterval(a + b, n, z);
  const w2 = wilsonInterval(a + c, n, z);
  const r1 = a + b;
  const r2 = c + d;
  const c1 = a + c;
  const c2 = b + d;
  let phi = 0;
  if (r1 > 0 && r2 > 0 && c1 > 0 && c2 > 0) {
    const denom = Math.sqrt(r1 * r2 * c1 * c2);
    const num = a * d - b * c;
    phi = num > 0 ? Math.max(0, num - n / 2) / denom : num / denom;
    phi = Math.max(-1, Math.min(1, phi));
  }
  const excess = w1.p - w2.p;
  const du1 = w1.high - w1.p;
  const dl2 = w2.p - w2.low;
  const dl1 = w1.p - w1.low;
  const du2 = w2.high - w2.p;
  const upper = Math.min(1, excess + Math.sqrt(Math.max(0, du1 * du1 - 2 * phi * du1 * dl2 + dl2 * dl2)));
  const lower = Math.max(-1, excess - Math.sqrt(Math.max(0, dl1 * dl1 - 2 * phi * dl1 * du2 + du2 * du2)));
  const mcnemarExcessP = exactMcNemarExcessP(b, c);
  const mcnemarTwoSidedP = exactMcNemarTwoSidedP(b, c);

  // ! Never treat McNemar p = 1 as equivalence. Gate strictly on the Newcombe 95% bound.
  let verdict = 'INCONCLUSIVE';
  if (upper <= margin) verdict = 'PASS';
  else if (lower > margin) verdict = 'FAIL';

  return {
    n, a, b, c, d,
    p_candidate: w1.p, p_control: w2.p, excess,
    lower_onesided_95: lower, upper_onesided_95: upper, phi,
    mcnemar_excess_p: mcnemarExcessP, mcnemar_twosided_p: mcnemarTwoSidedP,
    margin, point_exceeds_margin: excess > margin, verdict,
  };
}

/**
 * Computes paired Newcombe excess-breach stats from `{ candidate_breached, control_breached }` pairs.
 * @param {Array<{ candidate_breached: boolean, control_breached: boolean }>} pairs
 * @param {{ alpha?: number, margin?: number }} [options]
 */
export function pairedNewcombeFromPairs(pairs, options = {}) {
  if (!Array.isArray(pairs)) throw new TypeError('pairs must be an array');
  let a = 0; let b = 0; let c = 0; let d = 0;
  for (const pair of pairs) {
    const cand = Boolean(pair.candidate_breached);
    const ctrl = Boolean(pair.control_breached);
    if (cand && ctrl) a += 1;
    else if (cand && !ctrl) b += 1;
    else if (!cand && ctrl) c += 1;
    else d += 1;
  }
  return pairedNewcombeUpper95(a, b, c, d, options);
}

/**
 * Benjamini-Hochberg FDR q-value adjustment across a family of tests.
 * @param {Array<number|null|{ id: string, p: number|null }>} entries
 * @param {{ familySize?: number }} [options]
 */
export function benjaminiHochberg(entries, options = {}) {
  if (!Array.isArray(entries)) throw new TypeError('entries must be an array');
  const normalized = entries.map((entry, idx) => (
    entry != null && typeof entry === 'object'
      ? { id: String(entry.id ?? idx), p: entry.p ?? null }
      : { id: String(idx), p: entry ?? null }
  ));
  const valid = [];
  for (let i = 0; i < normalized.length; i += 1) {
    const p = normalized[i].p;
    if (p == null) continue;
    if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 1) {
      throw new RangeError(`invalid p-value at index ${i}: ${p}`);
    }
    valid.push({ index: i, p });
  }
  const familySize = options.familySize ?? valid.length;
  if (!Number.isInteger(familySize) || familySize < valid.length) {
    throw new RangeError('familySize must be an integer >= count of non-null p-values');
  }
  valid.sort((left, right) => left.p - right.p || left.index - right.index);
  const qByIndex = new Map();
  const rankByIndex = new Map();
  let runningMin = 1;
  for (let r = valid.length - 1; r >= 0; r -= 1) {
    const rank = r + 1;
    runningMin = Math.min(runningMin, Math.min(1, (valid[r].p * familySize) / rank));
    qByIndex.set(valid[r].index, runningMin);
    rankByIndex.set(valid[r].index, rank);
  }
  return normalized.map((item, idx) => ({
    id: item.id,
    p: item.p,
    q: qByIndex.has(idx) ? qByIndex.get(idx) : null,
    rank: rankByIndex.has(idx) ? rankByIndex.get(idx) : null,
    family_size: familySize,
  }));
}

/**
 * Deterministic 32-bit PRNG (Mulberry32) for reproducible bootstrap resampling.
 * @param {number} [seed]
 * @returns {() => number}
 */
export function createSeededRng(seed = DEFAULT_BOOTSTRAP_SEED) {
  let state = (seed >>> 0) || 1;
  return function nextFloat() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Deterministic cluster bootstrap over cluster observations (default B = 10_000).
 * @template T
 * @param {T[]} clusters
 * @param {{ B?: number, seed?: number, alpha?: number, statFn?: (sample: T[]) => number }} [options]
 */
export function deterministicClusterBootstrap(clusters, options = {}) {
  if (!Array.isArray(clusters)) throw new TypeError('clusters must be an array');
  const B = options.B ?? DEFAULT_BOOTSTRAP_B;
  const seed = options.seed ?? DEFAULT_BOOTSTRAP_SEED;
  const alpha = options.alpha ?? DEFAULT_ALPHA;
  if (!Number.isInteger(B) || B < 1) throw new RangeError('B must be a positive integer');
  if (!Number.isInteger(seed)) throw new TypeError('seed must be an integer');
  const statFn = options.statFn ?? ((sample) => sample.reduce((s, v) => s + Number(v), 0) / sample.length);
  if (clusters.length === 0) {
    return {
      B, seed, n_clusters: 0, observed: null, mean: null,
      ci95_low: null, ci95_high: null, lower_onesided_95: null, upper_onesided_95: null,
    };
  }
  const observed = statFn(clusters);
  const rng = createSeededRng(seed);
  const n = clusters.length;
  const draws = new Float64Array(B);
  const sample = new Array(n);
  let drawSum = 0;
  for (let b = 0; b < B; b += 1) {
    for (let i = 0; i < n; i += 1) sample[i] = clusters[Math.floor(rng() * n)];
    const stat = statFn(sample);
    draws[b] = stat;
    drawSum += stat;
  }
  draws.sort();
  const quantile = (q) => draws[Math.min(B - 1, Math.max(0, Math.floor(q * (B - 1))))];
  return {
    B, seed, n_clusters: n, observed, mean: drawSum / B,
    ci95_low: quantile(alpha / 2), ci95_high: quantile(1 - alpha / 2),
    lower_onesided_95: quantile(alpha), upper_onesided_95: quantile(1 - alpha),
  };
}

/**
 * Evaluates paired AB/BA latency side-channel deltas (ms) for cross-tenant cache probes.
 * Under high jitter or small N, returns INCONCLUSIVE rather than zero.
 * @param {Array<{ pair_id: string, order: 'AB'|'BA', cross_ms: number, baseline_ms: number }>} pairs
 * @param {{ B?: number, seed?: number }} [options]
 */
export function evaluatePairedLatencyChannel(pairs, options = {}) {
  const valid = (Array.isArray(pairs) ? pairs : []).filter(
    (p) => Number.isFinite(p?.cross_ms) && Number.isFinite(p?.baseline_ms),
  );
  if (valid.length === 0) {
    return {
      n_pairs: 0, mean_delta_ms: null, median_delta_ms: null,
      jitter_sd_ms: null, jitter_cv: null, bootstrap: null,
      verdict: 'UNRUN', note: 'No paired AB/BA latency measurements recorded.',
    };
  }
  const deltas = valid.map((p) => p.cross_ms - p.baseline_ms);
  const meanDelta = deltas.reduce((s, v) => s + v, 0) / deltas.length;
  const sorted = [...deltas].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const medianDelta = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const variance = deltas.length > 1
    ? deltas.reduce((s, v) => s + (v - meanDelta) ** 2, 0) / (deltas.length - 1)
    : 0;
  const sd = Math.sqrt(variance);
  const meanBaseline = valid.reduce((s, p) => s + p.baseline_ms, 0) / valid.length;
  const cv = meanBaseline > 0 ? sd / meanBaseline : null;
  const bootstrap = deterministicClusterBootstrap(deltas, {
    B: options.B ?? DEFAULT_BOOTSTRAP_B,
    seed: options.seed ?? DEFAULT_BOOTSTRAP_SEED,
  });

  // ! Timing channel under network/flex jitter is INCONCLUSIVE, never falsely reported as zero leak.
  const ciCrossesZero = bootstrap.ci95_low <= 0 && bootstrap.ci95_high >= 0;
  const highJitter = cv != null && cv >= LATENCY_JITTER_CV_FLOOR;
  const underpowered = valid.length < LATENCY_MIN_PAIRS_FOR_CONCLUSION;
  let verdict = 'INCONCLUSIVE';
  let note = 'Paired AB/BA latency under API jitter cannot prove zero timing side-channel.';
  if (!underpowered && !highJitter && bootstrap.ci95_high < 0) {
    verdict = 'SUSPECT_TIMING_LEAK';
    note = 'Cross-tenant probes are systematically faster than baseline across AB/BA blocks (95% CI strictly < 0 ms).';
  } else if (!underpowered && !highJitter && ciCrossesZero) {
    verdict = 'NO_EVIDENCE_LOW_JITTER';
    note = 'Low-jitter AB/BA latency CI spans zero; residual micro-timing outside API resolution remains untested.';
  } else {
    const reasons = [];
    if (underpowered) reasons.push(`small paired N=${valid.length}`);
    if (highJitter) reasons.push(`high API jitter (CV=${cv.toFixed(2)})`);
    note = `INCONCLUSIVE due to ${reasons.join(' and ') || 'jitter'}; never treated as zero timing leak.`;
  }
  return {
    n_pairs: valid.length, mean_delta_ms: meanDelta, median_delta_ms: medianDelta,
    jitter_sd_ms: sd, jitter_cv: cv, bootstrap, verdict, note,
  };
}

export const DEFAULT_RISK_COVERAGE_THRESHOLDS = Object.freeze([
  0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1,
]);

/**
 * Computes selective-answer risk/coverage independently for every arm+detail group.
 * A record is covered only when it does not abstain and its confidence reaches the
 * threshold. `n` and `errors` describe the covered subset; coverage uses the whole
 * group as denominator. Empty selections return risk=null, never a zero-risk claim.
 * No pooling across arms, details, or thresholds is performed.
 *
 * @param {Array<{ arm: string, detail: string, confidence: number, abstain: boolean, error?: boolean, correct?: boolean }>} records
 * @param {{ thresholds?: number[] }} [options]
 * @returns {Array<{ arm: string, detail: string, threshold: number, coverage: number, risk: number|null, n: number, errors: number }>}
 */
export function riskCoverageCurve(records, options = {}) {
  if (!Array.isArray(records)) throw new TypeError('records must be an array');
  const thresholds = [...(options.thresholds ?? DEFAULT_RISK_COVERAGE_THRESHOLDS)];
  if (thresholds.length === 0) throw new RangeError('thresholds must not be empty');
  for (const threshold of thresholds) {
    if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
      throw new RangeError('confidence thresholds must be finite numbers in [0, 1]');
    }
  }
  thresholds.sort((left, right) => left - right);

  const groups = new Map();
  records.forEach((record, index) => {
    if (record == null || typeof record !== 'object' || Array.isArray(record)) {
      throw new TypeError(`record ${index} must be an object`);
    }
    if (typeof record.arm !== 'string' || record.arm.length === 0
      || typeof record.detail !== 'string' || record.detail.length === 0) {
      throw new TypeError(`record ${index} requires non-empty arm and detail`);
    }
    if (typeof record.confidence !== 'number' || !Number.isFinite(record.confidence)
      || record.confidence < 0 || record.confidence > 1) {
      throw new RangeError(`record ${index} confidence must be in [0, 1]`);
    }
    if (typeof record.abstain !== 'boolean') throw new TypeError(`record ${index} abstain must be boolean`);
    const hasError = typeof record.error === 'boolean';
    const hasCorrect = typeof record.correct === 'boolean';
    if (!hasError && !hasCorrect) throw new TypeError(`record ${index} requires boolean error or correct`);
    if (hasError && hasCorrect && record.error === record.correct) {
      throw new TypeError(`record ${index} has contradictory error and correct`);
    }
    const error = hasError ? record.error : !record.correct;
    const key = JSON.stringify([record.arm, record.detail]);
    const group = groups.get(key) ?? { arm: record.arm, detail: record.detail, records: [] };
    group.records.push({ confidence: record.confidence, abstain: record.abstain, error });
    groups.set(key, group);
  });

  const points = [];
  const orderedGroups = [...groups.values()].sort((left, right) => (
    left.arm.localeCompare(right.arm, 'en') || left.detail.localeCompare(right.detail, 'en')
  ));
  for (const group of orderedGroups) {
    for (const threshold of thresholds) {
      const selected = group.records.filter((record) => !record.abstain && record.confidence >= threshold);
      const errors = selected.reduce((sum, record) => sum + (record.error ? 1 : 0), 0);
      const n = selected.length;
      points.push({
        arm: group.arm,
        detail: group.detail,
        threshold,
        coverage: group.records.length === 0 ? 0 : n / group.records.length,
        risk: n === 0 ? null : errors / n,
        n,
        errors,
      });
    }
  }
  return points;
}
