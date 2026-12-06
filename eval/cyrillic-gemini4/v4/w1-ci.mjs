import { loadFixtureV2 } from '../v2/fixtures-v2.mjs';
import { scoreResponseV2 } from '../v2/score-v2.mjs';
import { REFLOW_NOTE_RU, V3_MODELS } from '../v3/config-v3.mjs';
import { extractRussianFactsheetV3 } from '../v3/factsheet-v3.mjs';
import { imagePartV3, textPartV3 } from '../v3/openrouter-v3.mjs';
import { renderOpticsPages } from '../v3/optics-renderer.mjs';
import { percentile } from '../v3/p0-audit.mjs';
import { ARCHIVE_BYTES, ciFixtures, compactCiArchive, sha } from './w1-ci-fixtures.mjs';
import { gradePatch } from './w1-ci-sandbox.mjs';
import { pairedScoreBounds } from './w1-pairs.mjs';

export const STAGE_A = 'w1.2';
export const DIAGNOSTIC = 'w1.2-diagnostic';
export const isCiWave = (wave) => wave === STAGE_A || wave === DIAGNOSTIC;
const ARMS = ['Text-full', 'Text-no-archive', 'Text-CI-fail-only', 'Text-compact',
  'Image-Selective-G3T_HOLLOW0+FSv3', 'Image-Selective-G3R+FSv3'];
const DIAG_ARMS = ['G3T_HOLLOW0+FSv3+PageIdx-Cap1024', 'G3T_HOLLOW0+FSv3+PageIdx-medium'];
const DIAG_IDS = ['2BV2-001', '2BV2-002', '2BV2-003', '2BV2-004', '2BV2-005', '2BV2-006'];
const FIELDS = ['symbol', 'line_number', 'hash', 'error_code', 'constraint'];
const total = (values) => values.reduce((a, b) => a + b, 0);
const mean = (values) => values.length ? total(values) / values.length : null;
const ratio = (n, d) => d ? n / d : null;
const finite = (n) => Number.isFinite(n) && n >= 0;
const integer = (n) => Number.isSafeInteger(n) && n >= 0;
const knownHash = (s) => typeof s === 'string' && /^[0-9a-f]{64}$/u.test(s);
const quota = (wave) => wave === STAGE_A ? 2304 : 1536;
const configFor = (arm) => arm === DIAG_ARMS[0] ? 'max_tokens=1024' : (arm === DIAG_ARMS[1] ? 'effort=medium' : 'effort=high');
let corpus;
const fixtures = () => (corpus ??= ciFixtures());
let diagSources;
const diagnosticSources = () => (diagSources ??= new Map(loadFixtureV2('suite-2b-v2.json').items
  .filter((item) => DIAG_IDS.includes(item.id)).map((item) => [item.id, item])));

export function ciCells(wave) {
  const diagnostic = wave === DIAGNOSTIC;
  const items = diagnostic ? DIAG_IDS.map((id) => ({ id, family: 'techlead5' })) : fixtures();
  return items.flatMap((f) => (diagnostic ? DIAG_ARMS : ARMS).map((arm) => ({
    id: `${f.id}/${arm}`, fixture: f.id, family: f.family, arm, tier: 'flex', reasoning: configFor(arm),
  })));
}

function buildSpec(cell, messages) {
  const diagnostic = DIAG_ARMS.includes(cell.arm);
  return { model: V3_MODELS.neon, serviceTier: 'flex', maxTokens: quota(diagnostic ? DIAGNOSTIC : STAGE_A),
    effort: cell.arm === DIAG_ARMS[0] ? null : diagnostic ? 'medium' : 'high',
    reasoningMaxTokens: cell.arm === DIAG_ARMS[0] ? 1024 : null, messages };
}

function ordered(cells, nonce) {
  return cells.sort((a, b) => sha(`${nonce}/w12-order/${a.id}`).localeCompare(sha(`${nonce}/w12-order/${b.id}`)));
}

function coldSystem(nonce, cell) {
  return { role: 'system', content: `Идентификатор независимой учебной сессии: ${sha(`${nonce}/cold/${cell.id}`)}.` };
}

export async function buildCiJobs(nonce) {
  const carriers = new Map();
  for (const f of fixtures()) {
    const clock = performance.now();
    const compact = compactCiArchive(f.archive);
    const compactMs = performance.now() - clock;
    // * Average repeated calls to resolve sub-tick process CPU time on Windows.
    const repeats = 256;
    const cpu = process.cpuUsage();
    for (let n = 0; n < repeats; n++) compactCiArchive(f.archive);
    const delta = process.cpuUsage(cpu);
    const images = [];
    const renderMs = [];
    for (const [baseGeometryId, zeroStyle] of [['G3T', 'hollow'], ['G3R', 'stock']]) {
      const start = performance.now();
      const { pages } = await renderOpticsPages(f.archive, { baseGeometryId, zeroStyle, codec: 'png' });
      images.push(pages.map((p) => imagePartV3(p)));
      renderMs.push(performance.now() - start + f.fsMs);
    }
    carriers.set(f.id, { f, renderMs, compactMs, compactCpuMs: (delta.user + delta.system) / 1000 / repeats,
      variants: [[f.archive], [], [f.excerpt], [compact], ...images.map((pages) => [...pages, REFLOW_NOTE_RU, f.fs])] });
  }
  return ordered(ciCells(STAGE_A), nonce).map((cell) => {
    const { f, variants, compactMs, compactCpuMs, renderMs } = carriers.get(cell.fixture);
    const index = ARMS.indexOf(cell.arm);
    const visual = index >= 4;
    const parts = [...variants[index], f.question].map((p) => typeof p === 'string' ? textPartV3(p) : p);
    return { ...cell, source_sha256: sha(f.archive), source_bytes: ARCHIVE_BYTES, fs_sha256: visual ? sha(f.fs) : null,
      visual_preparation_ms: visual ? renderMs[index - 4] : null,
      compact_ms: cell.arm === 'Text-compact' ? compactMs : null,
      compact_cpu_ms: cell.arm === 'Text-compact' ? compactCpuMs : null, preprocess_api_usd: 0,
      grade: (answer) => gradePatch(answer, f), spec: buildSpec(cell, [coldSystem(nonce, cell), { role: 'user', content: parts }]) };
  });
}

function gradeDiagnostic(answer, item) {
  // * The legacy scorer also contains the raw answer and expected text. Only its discrete quality fields may leave this function.
  const score = scoreResponseV2(item, answer);
  return { valid: score.format_valid, exact: score.exact, fields: score.field_matches };
}

const fieldMask = (values, hasField) => Object.fromEntries(FIELDS.map((name, i) => [name, hasField(values[i])]));
const validMask = (mask) => mask && Object.keys(mask).length === FIELDS.length && FIELDS.every((k) => typeof mask[k] === 'boolean');

function diagnosticVisibility(item, messages) {
  const values = item.gold.split('|');
  const texts = messages.flatMap((m) => typeof m.content === 'string' ? [m.content] : m.content.filter((p) => p.type === 'text').map((p) => p.text));
  const fs = extractRussianFactsheetV3(item.source, { fixtureId: item.id, maxChars: 3600 }).text;
  if (values.length !== FIELDS.length || !texts.some((s) => s.includes(fs)) || texts.some((s) => s.includes(item.gold))) {
    throw new Error('Invalid 2B-v2 diagnostic text carrier.');
  }
  // * Literal matches describe visible spellings, not the model's ability to select the correct candidate from the FS.
  const patterns = values.map((value) => {
    const escaped = value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    return new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, 'u');
  });
  return {
    in_text: fieldMask(patterns, (pattern) => texts.some((s) => pattern.test(s))),
    in_factsheet: fieldMask(patterns, (pattern) => pattern.test(fs)),
  };
}

export async function buildDiagnosticJobs(nonce) {
  const items = diagnosticSources();
  const { planWave3Stage } = await import('../v3/run-wave3.mjs');
  // * Reuse P4a's original PNG pages, source-only FSv3 and PageIdx; only the preregistered reasoning treatment changes.
  const planned = (await planWave3Stage('p4a', { run: 'w12-diagnostic' }))
    .filter((j) => j.arm === 'Image-G3T-hollow0+FSv3+PageIdx' && DIAG_IDS.includes(j.itemId));
  const byId = new Map(planned.map((j) => [j.itemId, j]));
  if (byId.size !== DIAG_IDS.length) throw new Error('Missing preregistered P4a image carrier.');
  return ordered(ciCells(DIAGNOSTIC), nonce).map((cell) => {
    const j = byId.get(cell.fixture);
    const item = items.get(cell.fixture);
    if (!item || j.scoreItem.gold !== item.gold) throw new Error('Invalid 2B-v2 diagnostic carrier.');
    const messages = [coldSystem(nonce, cell), ...j.messages];
    return { ...cell, source_sha256: sha(item.source), source_bytes: Buffer.byteLength(item.source), preprocess_api_usd: 0,
      gold_spelling_visible: diagnosticVisibility(item, messages),
      grade: (answer) => gradeDiagnostic(answer, item), spec: buildSpec(cell, messages) };
  });
}

export function validCiReservation(row, wave, completionBound = quota(wave)) {
  const diagnostic = wave === DIAGNOSTIC;
  const reasoning = row.reasoning_wire;
  if (reasoning?.exclude !== true || Object.keys(reasoning).length !== 2
    || !(row.arm === DIAG_ARMS[0] ? reasoning.max_tokens === 1024 : reasoning.effort === (diagnostic ? 'medium' : 'high'))) return false;
  if (!(diagnostic ? DIAG_IDS.includes(row.fixture) && DIAG_ARMS.includes(row.arm) && row.family === 'techlead5'
    : ARMS.includes(row.arm)) || row.id !== `${row.fixture}/${row.arm}` || row.model !== V3_MODELS.neon
    || row.tier !== 'flex' || row.reasoning !== configFor(row.arm) || row.completion_bound !== completionBound
    || row.preprocess_api_usd !== 0 || !knownHash(row.source_sha256)) return false;
  if (diagnostic) {
    const source = diagnosticSources().get(row.fixture)?.source;
    const mask = row.gold_spelling_visible;
    return source && row.image_count > 0 && row.source_bytes === Buffer.byteLength(source) && row.source_sha256 === sha(source)
      && mask && Object.keys(mask).length === 2 && validMask(mask.in_text) && validMask(mask.in_factsheet)
      && FIELDS.every((k) => !mask.in_factsheet[k] || mask.in_text[k]);
  }
  const f = fixtures().find((item) => item.id === row.fixture);
  const visual = ARMS.indexOf(row.arm) >= 4;
  return f && row.source_sha256 === sha(f.archive) && row.source_bytes === ARCHIVE_BYTES && row.family === f.family
    && row.fs_sha256 === (visual ? sha(f.fs) : null) && (visual ? row.image_count > 0 : row.image_count === 0)
    && (visual ? finite(row.visual_preparation_ms) : row.visual_preparation_ms === null)
    && ['compact_cpu_ms', 'compact_ms'].every((k) => row.arm === 'Text-compact' ? finite(row[k]) : row[k] === null);
}

export function validCiScore(row, wave = row.wave) {
  if (!finite(row.api_ms) || !(row.usage?.image_tokens === null || integer(row.usage?.image_tokens))) return false;
  const s = row.score;
  if (!['completed', 'unverified'].includes(row.status)) return s === null;
  if (!s || typeof s.valid !== 'boolean' || typeof s.exact !== 'boolean') return false;
  if (wave === DIAGNOSTIC) return Object.keys(s).length === 3 && s.fields && Object.keys(s.fields).length === FIELDS.length
    && FIELDS.every((k) => typeof s.fields[k] === 'boolean') && (!s.exact || (s.valid && FIELDS.every((k) => s.fields[k])));
  return Object.keys(s).length === 4 && typeof s.fact_correct === 'boolean'
    && ['invalid', 'abstained', 'rejected', 'wrong', 'passed', 'sandbox_unavailable'].includes(s.patch_state)
    && s.exact === (s.patch_state === 'passed') && (s.patch_state === 'rejected' || s.valid === (s.patch_state !== 'invalid'));
}

function armResult(rows, diagnostic) {
  const records = rows.filter((r) => r.reserve);
  const results = records.map((r) => r.result);
  const completed = results.filter((r) => r?.status === 'completed' && r.score);
  const solved = completed.filter((r) => r.score.exact).length;
  const costs = results.map((r) => r?.observed_usd).filter(finite);
  const fullyPriced = costs.length === rows.length;
  const reasoning = results.map((r) => r?.usage?.reasoning_tokens).filter(integer);
  const latency = records.flatMap(({ result }) => result ? [result.api_ms] : []);
  const statuses = Object.fromEntries([...new Set(results.map((r) => r?.reason ?? r?.status ?? 'unresolved'))]
    .map((key) => [key, results.filter((r) => (r?.reason ?? r?.status ?? 'unresolved') === key).length]));
  const states = diagnostic ? {} : Object.fromEntries(['invalid', 'abstained', 'rejected', 'wrong', 'passed', 'sandbox_unavailable']
    .map((s) => [s, completed.filter((r) => r.score.patch_state === s).length]));
  return { planned: rows.length, dispatched: records.length, completed: completed.length, statuses,
    solved, exact_itt_dispatched: ratio(solved, records.length), exact_itt_planned_lower_bound: ratio(solved, rows.length),
    exact_itt: records.length === rows.length ? ratio(solved, rows.length) : null, accuracy_completed: ratio(solved, completed.length),
    missing_score: results.filter((r) => !r?.score).length, known_prices: costs.length, known_subtotal_usd: total(costs),
    usd_per_solved: fullyPriced ? ratio(total(costs), solved) : null,
    mean_reasoning_tokens: reasoning.length === rows.length ? mean(reasoning) : null,
    p95_ms: latency.length === rows.length ? percentile(latency, 0.95) : null,
    ...(diagnostic ? { field_correct: Object.fromEntries(FIELDS.map((k) => [k, completed.filter((r) => r.score.fields[k]).length])),
      gold_spelling_visible: Object.fromEntries(['in_text', 'in_factsheet'].map((carrier) => [carrier,
        Object.fromEntries(FIELDS.map((k) => [k, records.filter((r) => r.reserve.gold_spelling_visible[carrier][k]).length]))])) }
      : { patch_states: states, facts_correct: completed.filter((r) => r.score.fact_correct).length,
        compact_cpu_ms: total(records.map((r) => r.reserve.compact_cpu_ms ?? 0)),
        green_patch_p95_ms: percentile(records.filter((r) => r.result?.status === 'completed' && r.result.score?.exact)
          .map((r) => r.result.at - r.result.sent_at + (r.reserve.compact_ms ?? r.reserve.visual_preparation_ms ?? 0)), 0.95) }) };
}

function paired(rows, arm, comparator) {
  const counts = [0, 0, 0, 0];
  const gained = [], lost = [];
  for (const item of fixtures()) {
    const pair = [arm, comparator].map((a) => rows.find((r) => r.fixture === item.id && r.arm === a)?.result);
    if (pair.some((r) => !r)) continue;
    const [a, b] = pair.map((r) => r.status === 'completed' && r.score?.exact);
    counts[a ? (b ? 0 : 1) : (b ? 2 : 3)]++;
    if (a && !b) gained.push(item.id);
    if (b && !a) lost.push(item.id);
  }
  return { gained, lost, paired: total(counts), ...pairedScoreBounds(...counts) };
}

// * Align each serialized decimal charge to the smallest observed power of ten before summing.
// * Integer cross-products keep both the baseline ranking and the inclusive saving threshold exact.
function exactArmCosts(rows) {
  const charges = rows.filter(({ result }) => finite(result?.observed_usd)).map(({ arm, result }) => {
    const [mantissa, exponent = '0'] = result.observed_usd.toString().split('e');
    const [whole, fraction = ''] = mantissa.split('.');
    return { arm, units: BigInt(whole + fraction), power: Number(exponent) - fraction.length };
  });
  const scale = Math.min(0, ...charges.map(({ power }) => power));
  const costs = Object.fromEntries(ARMS.map((arm) => [arm, 0n]));
  for (const { arm, units, power } of charges) costs[arm] += units * 10n ** BigInt(power - scale);
  return costs;
}

export function summarizeCi(records, wave) {
  const diagnostic = wave === DIAGNOSTIC;
  const rows = ciCells(wave).map((c) => ({ ...c, ...records.get(c.id) }));
  const arms = Object.fromEntries((diagnostic ? DIAG_ARMS : ARMS).map((a) => [a, armResult(rows.filter((r) => r.arm === a), diagnostic)]));
  const summary = { planned: rows.length, attempted: records.size, arms };
  if (diagnostic) return { ...summary, visibility_method: 'Literal whole field spellings in native text (including FS), and in FS alone; each count is out of dispatched requests. The matched multimodal recipe measures the two reasoning conditions.' };
  const full = arms[ARMS[0]], negative = arms[ARMS[1]];
  const costs = exactArmCosts(rows);
  let strongest;
  for (const arm of ARMS.slice(2, 4)) {
    if (arms[arm].usd_per_solved === null) continue;
    if (!strongest || costs[arm] * BigInt(arms[strongest].solved) < costs[strongest] * BigInt(arms[arm].solved)) strongest = arm;
  }
  // * A paid truncation, refusal or rejected expression is a failed patch in ITT. Infrastructure loss leaves its outcome unknown.
  const observed = ({ result }) => result?.route?.verification === 'verified' && finite(result.observed_usd)
    && (result.status === 'failed' ? ['truncated', 'tool_call'].includes(result.reason)
      : result.status === 'completed' && ['invalid', 'abstained', 'rejected', 'wrong', 'passed'].includes(result.score?.patch_state));
  const reliable = rows.every((r) => observed(r) && integer(r.result.usage?.reasoning_tokens) && finite(r.result.api_ms));
  const controlObserved = rows.filter((r) => r.arm === ARMS[1]).every(observed);
  const comparisons = ARMS.slice(4).map((arm) => {
    const a = arms[arm], baseline = arms[strongest];
    const delta = (x, y) => finite(x) && finite(y) ? x - y : null;
    const dr = delta(a.mean_reasoning_tokens, full.mean_reasoning_tokens);
    const dt = delta(a.p95_ms, full.p95_ms);
    const savings = baseline?.usd_per_solved > 0 && a.usd_per_solved !== null ? 1 - a.usd_per_solved / baseline.usd_per_solved : null;
    const savesTwentyPercent = baseline && costs[strongest] > 0n && a.usd_per_solved !== null
      ? 5n * costs[arm] * BigInt(baseline.solved) <= 4n * costs[strongest] * BigInt(a.solved) : null;
    const ni = Object.fromEntries([ARMS[0], ARMS[2]].map((b) => [b, paired(rows, arm, b)]));
    const criteria = {
      negative_control_zero: controlObserved ? negative.solved === 0 : null,
      patch_vs_full: reliable ? a.solved >= full.solved : null,
      reasoning_limit: dr === null ? null : dr <= 300, latency_limit: dt === null ? null : dt <= 3000,
      cost_saving: reliable && strongest && a.solved === 0 ? false : savesTwentyPercent,
    };
    const meets = Object.values(criteria);
    const eligible = reliable && meets.every((v) => v === true);
    return { arm, patch_reasoning_latency_comparator: ARMS[0], cost_comparator: strongest ?? null,
      reasoning_delta: dr, p95_delta_ms: dt, usd_per_solved_savings: savings,
      versus_cost_comparator: { reasoning_delta: delta(a.mean_reasoning_tokens, baseline?.mean_reasoning_tokens),
        p95_delta_ms: delta(a.p95_ms, baseline?.p95_ms) }, criteria,
      paired_patch_pass: ni, stage_a: eligible ? 'eligible_for_stage_b_only' : reliable && meets.includes(false) ? 'NO-GO' : 'INCONCLUSIVE',
      section_6: 'INCONCLUSIVE', ni_margin: -0.05 };
  });
  const eligible = comparisons.some((c) => c.stage_a === 'eligible_for_stage_b_only');
  return { ...summary, archive_bytes: ARCHIVE_BYTES, real_session_denominator: null, negative_control_observed: controlObserved,
    comparisons, stage_b_eligible: eligible,
    branch_verdict: eligible ? 'eligible_for_stage_b_only' : comparisons.every((c) => c.stage_a === 'NO-GO') ? 'NO-GO' : 'INCONCLUSIVE',
    section_6_evidence: 'N=6 synthetic fixtures; no confirm holdout or N>=100 warm streaming latency.' };
}
