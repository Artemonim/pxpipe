import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as sleepMs } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { buildCacheJobs, cacheCells, summarizeCache } from './w1-cache.mjs';
import { buildCiJobs, buildDiagnosticJobs, ciCells, DIAGNOSTIC, isCiWave, STAGE_A, summarizeCi, validCiReservation, validCiScore } from './w1-ci.mjs';
import { checkCiSandbox } from './w1-ci-sandbox.mjs';
import { buildMemoryJobs, memoryCells, summarizeMemory, validMemoryReservation, validMemoryScore } from './w1-memory.mjs';
import { orderRepeat, originalWave, OUTPUT_BOUND, REPEAT_LIMITS, repeatComparison, repeatPlan, validSupplement } from './w1-repeat-10k.mjs';
import { buildStackJobs, stackCells, STACK_WAVE, summarizeStack, validStackReservation, validStackScore } from './w1-stack.mjs';
import { IMPLICIT, IMPLICIT_LIMIT, implicitGate, implicitPlan, validImplicitReservation } from './w1-stack-memory-10k.mjs';
import { ENDPOINT, hash, localSender, measureRequest, prepareRequest, routeAssessment, validDiagnostics, validReservation } from './w1-traffic.mjs';
import { cells as w2Cells, W2_LIMITS } from './w2-plan.mjs';
import { validW2Block, validW2Reservation, validW2Result } from './w2-journal.mjs';
import { DIRECT, REPEATS, repeatCells, STUDIES } from './w2-repeat-plan.mjs';
import { parseDirect } from './w2-direct-journal.mjs';
import { CACHE_EXTRA, LEDGER_LIMITS as W3_LIMITS, LIMITS as W3_LEGACY, LOW_10K, RERUN } from './w3-plan.mjs';
import { validW3Block, validW3CanaryRecovery, validW3Reconciliation, validW3Reservation, validW3Result } from './w3-journal.mjs';
import { LIMIT as W4_LIMIT, REPEAT as W4_REPEAT, WAVE as W4_TEXT } from './w4-plan.mjs';
import { parseW4Journal } from './w4-journal.mjs';
import { LIMIT as OPTICS_LIMIT, WAVE as OPTICS } from './w4-optics-plan.mjs';
import { CONFIRM as OPTICS_CONFIRM } from './w4-optics-confirm-plan.mjs';
import { parseOpticsJournal } from './w4-optics-journal.mjs';
import { parseNaturalJournal, STUDY as OPTICS_NATURAL } from './w4-optics-natural-journal.mjs';
import { parseFamiliesJournal, STUDY as OPTICS_FAMILIES } from './w4-optics-families-journal.mjs';
import { parseDashJournal, STUDY as OPTICS_DASH } from './w4-optics-families-dash-journal.mjs';
import { LIMIT as W5_LIMIT, REPEAT as W5_REPEAT, WAVE as W5_LOO } from './w5-plan.mjs';
import { parseW5Journal } from './w5-journal.mjs';
import { LIMITS as FUNCTIONAL } from './w5-functional-plan.mjs';
import { parseFunctionalJournal } from './w5-functional-journal.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const UNIT = 1_000_000_000;
export const PHASE_LIMIT = 40 * UNIT;
export const W64_RESERVE = 300_000_000;
const CI_COMBINED_LIMIT = 1_150_000_000;
const CI_DIAGNOSTIC_ONLY_LIMIT = 220_000_000;
const LIMITS = new Map([
  ['w1.0', 250_000_000], ['w1.1', 950_000_000], [STAGE_A, CI_COMBINED_LIMIT], [DIAGNOSTIC, CI_COMBINED_LIMIT], ['w1.3', 700_000_000],
  ...REPEAT_LIMITS,
  [IMPLICIT, IMPLICIT_LIMIT],
  ...W2_LIMITS,
  ...STUDIES,
  ...W3_LIMITS,
  [W4_TEXT, W4_LIMIT],
  [W4_REPEAT.wave, W4_REPEAT.limit],
  [OPTICS, OPTICS_LIMIT],
  [OPTICS_CONFIRM.wave, OPTICS_CONFIRM.limit],
  [OPTICS_NATURAL.wave, OPTICS_NATURAL.limit],
  [OPTICS_FAMILIES.wave, OPTICS_FAMILIES.limit],
  [OPTICS_DASH.wave, OPTICS_DASH.limit],
  [W5_LOO, W5_LIMIT],
  [W5_REPEAT.wave, W5_REPEAT.limit],
  ...FUNCTIONAL,
]);
const PLANS = new Map([
  ['w1.0', { cells: cacheCells, build: buildCacheJobs, summarize: summarizeCache }],
  ['w1.1', { cells: memoryCells, build: buildMemoryJobs, summarize: summarizeMemory }],
  [STAGE_A, { cells: () => ciCells(STAGE_A), build: buildCiJobs, summarize: (r) => summarizeCi(r, STAGE_A) }],
  [DIAGNOSTIC, { cells: () => ciCells(DIAGNOSTIC), build: buildDiagnosticJobs, summarize: (r) => summarizeCi(r, DIAGNOSTIC) }],
  [STACK_WAVE, { cells: stackCells, build: buildStackJobs, summarize: summarizeStack }],
  [IMPLICIT, implicitPlan],
]);
for (const wave of REPEAT_LIMITS.keys()) {
  const original = originalWave(wave);
  PLANS.set(wave, repeatPlan(original, PLANS.get(original)));
}
const HELP = `Usage: node eval/cyrillic-gemini4/v4/w1-runner.mjs --wave WAVE MODE
  WAVE: ${[...PLANS.keys()].join(' | ')}

  --dry-run   Build, validate and hash the synthetic requests. Show uncached upper bounds.
  --live      Use the designated project .env key. Reserve before dispatch and resume pending IDs.
              A fresh W1.0 takes at least 30 real minutes. A second writer exits.
              Reinvoke after a transport interruption to continue unreserved IDs only.
  --report    Print the wave's measured outcomes, billing and unresolved reservations.
  --sandbox-check   With w1.2 or w1.2-10k, verify local isolation and hidden vector canaries offline.
  --help      Print this help.

Keep all raw-w*.jsonl journals together. Diagnostics alone have $0.22. From the first Stage A reservation,
Stage A (36) and diagnostics (12) share $1.15, including all earlier diagnostic charges and pending reservations.
The five -10k repeats reserve each next POST separately ($7 combined stops) and compare with historical ITT.
W1.0-10k adds one independent Text/default 30-minute pair. W1.3-10k runs only the 24 stack requests.
W1.3-memory-10k is a separate 36-request conditional pilot ($0.30 stop), gated by the frozen W1.1-10k screen.`;

const nonnegativeInteger = (n) => Number.isSafeInteger(n) && n >= 0;
const usd = (n) => n / UNIT;
export const fileFor = (wave) => `raw-${wave.replaceAll('.', '-')}.jsonl`;
const dispatchedSuccessfully = (record) => ['completed', 'unverified'].includes(record?.result?.status);
const isBoundedW1 = (wave) => REPEAT_LIMITS.has(wave) || wave === IMPLICIT;
const waveLimit = (wave, stageAStarted) => wave === DIAGNOSTIC && !stageAStarted ? CI_DIAGNOSTIC_ONLY_LIMIT : LIMITS.get(wave);

export function append(path, row) {
  const file = openSync(path, 'a', 0o600);
  try {
    writeFileSync(file, `${JSON.stringify(row)}\n`, 'utf8');
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}

export function charged(record) {
  const result = record.result;
  if (DIRECT.has(record.reserve.wave)) return Math.max(record.reserve.reserve_nusd, result?.estimated_nusd ?? 0);
  const observed = Math.ceil((result?.observed_usd ?? 0) * UNIT);
  if (!result || ['ambiguous', 'policy_stop'].includes(result.status) || result.observed_usd === null) {
    return Math.max(observed, record.reserve.reserve_nusd);
  }
  return observed;
}

export function validResult(row, reserve) {
  if (W2_LIMITS.has(reserve.wave) || REPEATS.has(reserve.wave)) return validW2Result(row, reserve);
  if (W3_LIMITS.has(reserve.wave) && !validW3Result(row, reserve)) return false;
  const { usage, route } = row;
  const original = originalWave(reserve.wave);
  if (isBoundedW1(reserve.wave) && (!validDiagnostics(row.diagnostics)
      || (row.outcome === 'truncated' && !row.diagnostics.length)
      || (row.diagnostics.length && ['other_answer', 'acknowledged'].includes(row.outcome)))) return false;
  if (original === 'w1.1' && !validMemoryScore(row, reserve)) return false;
  if (isCiWave(original) && !validCiScore(row, original)) return false;
  if ((original === STACK_WAVE || original === IMPLICIT) && !validStackScore(row, reserve)) return false;
  if (original === IMPLICIT && usage?.image_tokens !== null && !nonnegativeInteger(usage?.image_tokens)) return false;
  if (!usage || !route || !nonnegativeInteger(row.sent_at) || row.sent_at < reserve.at || row.sent_at > row.at
      || !['verified', 'unknown', 'mismatch'].includes(route.verification)
      || !['prompt_tokens', 'completion_tokens', 'cached_tokens', 'reasoning_tokens', 'write_tokens']
        .every((key) => usage[key] === null || nonnegativeInteger(usage[key]))) return false;
  const observed = row.observed_usd;
  if (observed !== null && !(typeof observed === 'number' && Number.isFinite(observed) && observed >= 0)) return false;
  if (['completed', 'unverified', 'failed'].includes(row.status)) {
    if (!nonnegativeInteger(row.http_status) || row.http_status < 200 || row.http_status >= 300
        || usage.prompt_tokens === null || usage.completion_tokens === null || observed === null
        || usage.cached_tokens > usage.prompt_tokens || usage.reasoning_tokens > usage.completion_tokens
        || usage.completion_tokens > reserve.completion_bound || usage.prompt_tokens > reserve.prompt_bound
        || route.verification === 'mismatch') return false;
    const expected = routeAssessment(route, reserve, usage, observed);
    if (expected.verification !== route.verification || (expected.evidence === 'metered_default_rate'
      ? route.evidence !== expected.evidence : (route.evidence !== undefined && route.evidence !== expected.evidence))) return false;
  }
  switch (row.status) {
    case 'completed': return observed !== null && route.verification === 'verified' && row.reason === null;
    case 'unverified': return observed !== null && route.verification === 'unknown' && row.reason === 'missing_route_evidence';
    case 'failed': return observed !== null && ['truncated', 'tool_call'].includes(row.reason);
    case 'ambiguous': return ['transport', 'invalid_response', 'missing_price'].includes(row.reason);
    case 'policy_stop': return ['reservation_bound_exceeded', 'request_denied', 'route_mismatch'].includes(row.reason);
    default: return false;
  }
}

function validW1Reservation(row, wave, nonce) {
  const original = originalWave(wave);
  const bound = isBoundedW1(wave) ? OUTPUT_BOUND : undefined;
  if (!validReservation(row) || (bound && row.completion_bound !== bound)) return false;
  if (original === 'w1.1') return validMemoryReservation(row);
  if (isCiWave(original)) return validCiReservation(row, original, bound);
  if (original === STACK_WAVE) return validStackReservation(row, nonce, bound);
  if (wave === IMPLICIT) return validImplicitReservation(row, nonce);
  return !bound || validSupplement(row, nonce);
}

function parseJournal(path, wave, cellsById, historicalRead = false) {
  const w2 = W2_LIMITS.has(wave) || REPEATS.has(wave);
  const w3 = W3_LIMITS.has(wave);
  // * W3 validates attempt-qualified IDs against its own manifest and the preceding pair history.
  if (w3) cellsById = null;
  if (isBoundedW1(wave) && !cellsById) cellsById = new Map(PLANS.get(wave).cells().map((cell) => [cell.id, cell]));
  const implicitOrder = wave === IMPLICIT ? [...cellsById.keys()] : null;
  if (REPEATS.has(wave)) cellsById = new Map(repeatCells(wave).map((cell) => [cell.id, cell]));
  else if (w2 && !cellsById) cellsById = new Map(w2Cells(wave).map((cell) => [cell.id, cell]));
  const records = new Map();
  const preflights = new Map();
  let nonce = null;
  let accounted = 0;
  let cacheExtensionLimit;
  let lastCiSeq = 0;
  let contents;
  try {
    contents = readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { records, preflights, nonce, accounted };
    throw error;
  }
  if (!contents.endsWith('\n')) throw new Error(`Incomplete journal: ${basename(path)}.`);
  // * A pre-existing Windows checkout can carry CRLF separators. Preserve every byte inside each JSON row.
  if (historicalRead) contents = contents.replaceAll('\r\n', '\n');
  if (DIRECT.has(wave)) return parseDirect(contents, wave, charged);
  if (wave === W4_TEXT || wave === W4_REPEAT.wave) return parseW4Journal(contents, charged, wave);
  if (wave === OPTICS) return parseOpticsJournal(contents, charged);
  if (wave === OPTICS_CONFIRM.wave) return parseOpticsJournal(contents, charged, OPTICS_CONFIRM);
  if (wave === OPTICS_NATURAL.wave) return parseNaturalJournal(contents, charged);
  if (wave === OPTICS_FAMILIES.wave) return parseFamiliesJournal(contents, charged);
  if (wave === OPTICS_DASH.wave) return parseDashJournal(contents, charged);
  if (wave === W5_LOO || wave === W5_REPEAT.wave) return parseW5Journal(contents, charged, wave);
  if (FUNCTIONAL.has(wave)) return parseFunctionalJournal(contents, charged, wave);
  const lines = contents.slice(0, -1).split('\n');
  for (const [index, line] of lines.entries()) {
    const invalid = () => { throw new Error(`Invalid journal ${basename(path)} at row ${index + 1}.`); };
    let row;
    try { row = JSON.parse(line); } catch { invalid(); }
    if (!row || row.wave !== wave || !nonnegativeInteger(row.at)) invalid();
    if (index === 0) {
      if (row.event !== 'experiment' || row.version !== (w3 ? 3 : w2 ? 2 : 1) || typeof row.nonce !== 'string' || !/^[a-f0-9]{32}$/.test(row.nonce)) invalid();
      nonce = row.nonce;
      continue;
    }
    if (typeof row.id !== 'string' || !row.id || (cellsById && !cellsById.has(row.id))) invalid();
    if (isCiWave(wave)) {
      if (!Number.isSafeInteger(row.ci_seq) || row.ci_seq <= lastCiSeq) invalid();
      lastCiSeq = row.ci_seq;
    }
    const record = records.get(row.id);
    if (w3 && row.event === 'policy_reconciled') {
      if (!validW3Reconciliation(row, record)) invalid();
      record.reconciliation = row;
      continue;
    }
    if (w3 && row.event === 'low_canary_recovered') {
      if (!validW3CanaryRecovery(row, records)) invalid();
      record.canaryRecovery = row;
      continue;
    }
    if ((w2 || w3) && row.event === 'preflight_blocked') {
      if (record || !(w3 ? validW3Block(row) : validW2Block(row, cellsById.get(row.id)))) invalid();
      preflights.set(row.id, row);
      continue;
    }
    if (row.event === 'reserve') {
      if (implicitOrder && row.id !== implicitOrder[records.size]) invalid();
      let limit = LIMITS.get(wave);
      if (wave === 'w3.2') {
        if (row.protocol === LOW_10K) {
          cacheExtensionLimit ??= accounted + CACHE_EXTRA;
          limit = Math.min(limit, cacheExtensionLimit);
        } else limit = W3_LEGACY.get(wave);
      }
      if (record || !(w3 ? validW3Reservation(row, records, nonce) : w2 ? validW2Reservation(row, cellsById.get(row.id), nonce) : validW1Reservation(row, wave, nonce))
          || accounted + row.reserve_nusd > limit) invalid();
      const cell = cellsById?.get(row.id);
      if (cell && !Object.entries(cell).every(([key, value]) => row[key] === value)) invalid();
      if (cell?.dependsOn) {
        const warm = records.get(cell.dependsOn);
        if (!(w2 ? warm?.result?.model_completed : dispatchedSuccessfully(warm))
            || (REPEAT_LIMITS.has(wave) && warm.result.status !== 'completed')
            || row.at < warm.result.at + cell.delayMs) invalid();
      }
      records.set(row.id, { reserve: row });
      preflights.delete(row.id);
      accounted += row.reserve_nusd;
    } else {
      if (row.event !== 'result' || !record || record.result || record.canaryRecovery || !validResult(row, record.reserve)) invalid();
      if (Math.ceil((row.observed_usd ?? 0) * UNIT) > record.reserve.reserve_nusd
          && row.reason !== 'reservation_bound_exceeded') invalid();
      record.result = row;
      accounted += charged(record) - record.reserve.reserve_nusd;
    }
  }
  return { records, preflights, nonce, accounted, ...(wave === 'w1.1-10k' ? { sha256: hash(contents) } : {}) };
}

export function loadPhase(journal, wave, cells, { captureInventory = false } = {}) {
  const folder = dirname(journal);
  const active = parseJournal(journal, wave, new Map(cells.map((cell) => [cell.id, cell])));
  const inventory = captureInventory ? new Map([[wave, active.records]]) : null;
  const ciJournals = isCiWave(wave) ? [active] : [];
  let phaseAccounted = active.accounted;
  let w2Accounted = W2_LIMITS.has(wave) ? active.accounted : 0;
  const billingStop = (record) => {
    if (FUNCTIONAL.has(record.reserve.wave)) return !record.result || record.result.status === 'policy_stop';
    if ([W5_LOO, W5_REPEAT.wave].includes(record.reserve.wave) || STUDIES.has(record.reserve.wave)) {
      return record.result?.status === 'policy_stop';
    }
    if (W3_LIMITS.has(record.reserve.wave)) return record.result?.status === 'policy_stop' && !record.reconciliation;
    return record.result?.reason === 'reservation_bound_exceeded'
      || (W2_LIMITS.has(record.reserve.wave) && record.result?.status === 'policy_stop');
  };
  // * Preserve the shared stop for every caller. Only an actual reservation overrun is a bound violation.
  let exceeded = false, boundExceeded = false;
  const observeStops = (records) => {
    for (const record of records.values()) {
      if (!billingStop(record)) continue;
      exceeded = true;
      boundExceeded ||= record.result?.reason === 'reservation_bound_exceeded';
    }
  };
  observeStops(active.records);
  if (STUDIES.has(wave)) active.related = new Map();
  for (const file of readdirSync(folder)) {
    if (!/^raw-w.*\.jsonl$/i.test(file) || file === basename(journal)) continue;
    const siblingWave = [...LIMITS.keys()].find((key) => fileFor(key) === file);
    if (!siblingWave || siblingWave === wave) throw new Error('Unrecognized or duplicate phase journal. Reconcile before dispatch.');
    const sibling = parseJournal(join(folder, file), siblingWave, null, isBoundedW1(wave) && !isBoundedW1(siblingWave));
    inventory?.set(siblingWave, sibling.records);
    if (active.related && (W2_LIMITS.has(siblingWave) || STUDIES.has(siblingWave))) active.related.set(siblingWave, sibling);
    if (wave === IMPLICIT && siblingWave === 'w1.1-10k') active.screen = sibling;
    if (wave === W4_REPEAT.wave && siblingWave === W4_TEXT) active.originalW4 = sibling;
    if (wave === W5_REPEAT.wave && siblingWave === W5_LOO) active.originalW5 = sibling;
    if (RERUN.get(siblingWave) === wave || originalWave(wave) === siblingWave) active.legacyRecords = sibling.records;
    if (isCiWave(siblingWave)) ciJournals.push(sibling);
    phaseAccounted += sibling.accounted;
    if (W2_LIMITS.has(siblingWave)) w2Accounted += sibling.accounted;
    exceeded ||= sibling.accounted > LIMITS.get(siblingWave);
    observeStops(sibling.records);
  }
  // * A sequence assigned under the shared writer lock orders reservations and settlements even within one millisecond.
  const events = ciJournals.flatMap((ledger) => [...ledger.records.values()].flatMap((record) => {
    const amount = record.reserve.reserve_nusd;
    if (record.result && !(record.reserve.ci_seq < record.result.ci_seq)) throw new Error('Invalid W1.2 settlement order.');
    return [{ seq: record.reserve.ci_seq, reserve: true, wave: record.reserve.wave, delta: amount },
      ...(record.result ? [{ seq: record.result.ci_seq, reserve: false, delta: charged(record) - amount }] : [])];
  })).sort((a, b) => a.seq - b.seq);
  let ciAccounted = 0;
  let stageAStarted = false;
  for (const [i, event] of events.entries()) {
    if (event.seq !== i + 1 || (event.reserve && ciAccounted + event.delta > waveLimit(event.wave, stageAStarted))) {
      throw new Error('Invalid W1.2 joint budget or event sequence. Reconcile sibling journals.');
    }
    if (event.reserve && event.wave === STAGE_A) stageAStarted = true;
    ciAccounted += event.delta;
  }
  if (inventory) {
    for (const key of LIMITS.keys()) {
      if (FUNCTIONAL.has(key)) continue;
      if (!inventory.get(key)?.size) throw new Error(`Missing or empty phase journal: ${fileFor(key)}.`);
    }
    active.inventory = inventory;
  }
  return { ...active, phaseAccounted, w2Accounted, boundExceeded, exceeded: exceeded || ciAccounted > waveLimit(DIAGNOSTIC, stageAStarted),
    ciAccounted, stageAStarted, ciSeq: events.length };
}

function observedBilling(records) {
  const costs = [...records.values()].map((record) => record.result?.observed_usd).filter((cost) => cost != null);
  const subtotal = costs.reduce((sum, value) => sum + value, 0);
  return { observed_usd: costs.length === records.size ? subtotal : null, known_subtotal_usd: subtotal,
    known_prices: costs.length, missing_prices: records.size - costs.length };
}

export async function lockPhase(folder) {
  // * A single-machine kernel-owned listener covers every wave and is released even on process termination.
  // * Windows names the pipe; Linux abstract sockets need no stale file or operator deletion.
  const canonical = realpathSync(folder);
  const name = `pxpipe-v4-${hash(process.platform === 'win32' ? canonical.toLowerCase() : canonical).slice(0, 40)}`;
  const path = process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : `\0${name}`;
  if (!['win32', 'linux'].includes(process.platform)) throw new Error('Live phase lock requires Windows or Linux.');
  const server = createServer((socket) => socket.destroy());
  await new Promise((accept, reject) => {
    server.once('error', reject);
    server.listen({ path, exclusive: true }, accept);
  }).catch((error) => {
    throw new Error(`Cannot acquire phase writer lock (${error.code ?? 'unknown'}). Check concurrent runs.`);
  });
  return () => new Promise((done) => server.close(done));
}

function nextJob(jobs, records, now) {
  const pending = jobs.filter((job) => !records.has(job.id));
  const exposures = pending.filter((job) => job.dependsOn && dispatchedSuccessfully(records.get(job.dependsOn)))
    .map((job) => ({ job, due: records.get(job.dependsOn).result.at + job.delayMs }))
    .sort((a, b) => a.due - b.due);
  if (exposures[0]?.due <= now) return { job: exposures[0].job, delay: 0 };
  const fresh = pending.find((job) => !job.dependsOn);
  return { job: fresh, delay: !fresh && exposures.length ? exposures[0].due - now : 0 };
}

function seriesStop({ reserve, result }, resuming = false) {
  if (!result) return reserve.role === 'warm' ? 'unresolved_reservation' : null;
  if (result.score?.patch_state === 'sandbox_unavailable') return resuming ? null : 'sandbox_unavailable';
  if (result.status === 'policy_stop') return result.reason;
  if (result.status === 'ambiguous') {
    if (resuming && reserve.role !== 'warm' && result.reason === 'transport') return null;
    return result.reason;
  }
  if (isBoundedW1(reserve.wave) && (result.status === 'unverified' || result.reason === 'tool_call')) return result.reason;
  if (reserve.wave === IMPLICIT && result.route.verification !== 'verified') return 'missing_route_evidence';
  return null;
}

/** Runs a registered plan. A JS-only sender factory keeps live admission enabled with an isolated test journal. */
export async function runW1({
  wave = 'w1.0', mode, journalPath, send, createSender, now = Date.now, sleep = sleepMs,
} = {}) {
  const plan = PLANS.get(wave);
  const original = originalWave(wave);
  const repeat = REPEAT_LIMITS.has(wave);
  const bounded = isBoundedW1(wave);
  if (mode === 'sandbox-check' && original === STAGE_A) return { wave, mode, ...checkCiSandbox() };
  if (!plan || !['dry-run', 'live', 'report'].includes(mode)) throw new Error('Choose a registered wave and exactly one mode. See --help.');
  const journal = resolve(journalPath ?? join(HERE, fileFor(wave)));
  if (mode === 'live' && !send && !createSender && journal !== resolve(HERE, fileFor(wave))) throw new Error('Real traffic requires the canonical phase journal.');
  const cells = plan.cells();
  const release = mode === 'live' ? await lockPhase(dirname(journal)) : null;
  try {
    const phase = loadPhase(journal, wave, cells);
    const { records, legacyRecords = new Map() } = phase;
    const gate = wave === IMPLICIT ? implicitGate(phase.screen) : null;
    let stop = null;
    const summary = () => ({
      wave, mode, journal: basename(journal), stop, endpoint: ENDPOINT,
      budget: { wave_limit_usd: usd(waveLimit(wave, phase.stageAStarted)), wave_accounted_usd: usd(phase.accounted),
        ...(isCiWave(wave) ? { diagnostic_only_limit_usd: usd(CI_DIAGNOSTIC_ONLY_LIMIT), stage_a_started: phase.stageAStarted,
          combined_w12_limit_usd: usd(CI_COMBINED_LIMIT), combined_w12_accounted_usd: usd(phase.ciAccounted),
          available_w12_usd: usd(Math.max(0, waveLimit(wave, phase.stageAStarted) - phase.ciAccounted)) } : {}),
        ...observedBilling(records),
        phase_accounted_usd: usd(phase.phaseAccounted), phase_limit_usd: usd(PHASE_LIMIT),
        reserved_w64_usd: usd(W64_RESERVE), prior_bound_exceeded: phase.boundExceeded,
        prior_policy_or_budget_stop: !phase.boundExceeded && (phase.exceeded || phase.accounted > waveLimit(wave, phase.stageAStarted)
          || phase.phaseAccounted > PHASE_LIMIT - W64_RESERVE) },
      ...plan.summarize(records),
      ...(gate ? { prerequisite: gate } : {}),
      ...(repeat ? { comparison: repeatComparison(original, plan, legacyRecords, records, charged) } : {}),
    });
    if (mode === 'report' && (!gate || !records.size)) return summary();
    if (bounded && mode === 'live') {
      if (!send && gate && !gate.eligible) throw new Error('The frozen W1.1-10k screen does not admit implicit memory traffic.');
      if (!send && repeat && !phase.legacyRecords) throw new Error('Missing historical W1 journal. Reconcile before dispatch.');
      for (const record of records.values()) {
        const reason = seriesStop(record, true);
        if (reason) { stop = `${record.reserve.id}: ${reason}`; return summary(); }
      }
    }
    const nonce = phase.nonce ?? (mode === 'live' ? randomBytes(16).toString('hex') : '0'.repeat(32));
    // * Shared compressed pages survive across arms. Only a single serialized W1.1 request is retained at dispatch.
    const built = await plan.build(nonce);
    if (repeat) orderRepeat(built, legacyRecords);
    const jobs = built.map(({ spec, grade, ...job }) => {
      if (repeat) spec = { ...spec, maxTokens: OUTPUT_BOUND };
      const { wire, audit } = prepareRequest(spec);
      if (!validW1Reservation({ ...job, ...audit }, wave, nonce)) {
        throw new Error(`Invalid ${wave} reservation for ${job.id}.`);
      }
      return original === 'w1.0' ? { ...job, wire, audit } : { ...job, audit, grade, spec };
    });
    for (const job of jobs) {
      const saved = records.get(job.id)?.reserve;
      if (saved && (saved.wire_sha256 !== job.audit.wire_sha256 || saved.reserve_nusd !== job.audit.reserve_nusd
        || (gate && JSON.stringify(saved.png_bytes) !== JSON.stringify(job.png_bytes)))) {
        throw new Error(`Request or reservation changed for ${job.id}. Reconcile prior dispatch before resuming.`);
      }
    }
    if (mode === 'report') return summary();
    if (mode === 'dry-run') return { ...summary(), preview_nonce: !phase.nonce,
      full_price_reservations_usd: usd(jobs.reduce((sum, job) => sum + job.audit.reserve_nusd, 0)),
      ...(bounded || wave === STACK_WAVE ? { largest_single_reservation_usd: usd(Math.max(...jobs.map((job) => job.audit.reserve_nusd))) } : {}),
      requests: jobs.map(({ wire, spec, grade, ...job }) => job) };

    let sender = send;
    let sandboxReady = false;
    while (true) {
      const limit = waveLimit(wave, phase.stageAStarted);
      if (phase.exceeded || phase.accounted > limit || phase.phaseAccounted > PHASE_LIMIT - W64_RESERVE) {
        stop = phase.boundExceeded ? 'prior_billing_bound_exceeded' : 'prior_policy_or_budget_stop'; break;
      }
      const { job, delay } = nextJob(jobs, records, now());
      if (!job) {
        if (delay > 0) { await sleep(delay); continue; }
        break;
      }
      const amount = job.audit.reserve_nusd;
      if (phase.accounted + amount > limit || phase.phaseAccounted + amount > PHASE_LIMIT - W64_RESERVE
        || (isCiWave(wave) && phase.ciAccounted + amount > limit)) {
        stop = 'insufficient_unreserved_budget'; break;
      }
      if (original === STAGE_A && !sandboxReady) {
        checkCiSandbox();
        sandboxReady = true;
      }
      sender ??= (createSender ?? localSender)();
      if (!phase.nonce) {
        append(journal, { version: 1, event: 'experiment', wave, nonce, at: now() });
        phase.nonce = nonce;
      }
      const { wire: storedWire, spec, grade, audit, ...conditions } = job;
      const wire = storedWire ?? prepareRequest(spec).wire;
      if (!storedWire && hash(wire) !== audit.wire_sha256) throw new Error('Dispatch bytes differ from the reservation.');
      const reserve = { event: 'reserve', wave, at: now(), ...conditions, ...audit,
        ...(isCiWave(wave) ? { ci_seq: ++phase.ciSeq } : {}) };
      append(journal, reserve);
      if (wave === STAGE_A) phase.stageAStarted = true;
      const sentAt = now();
      const measured = await measureRequest(sender, wire, audit, job.id, {
        cacheMeasurement: original === 'w1.0', grade, timeApi: isCiWave(original) || original === STACK_WAVE || wave === IMPLICIT,
        diagnostics: bounded, stopOnRefusal: bounded,
      });
      const result = { event: 'result', wave, id: job.id, sent_at: sentAt, at: now(), ...measured,
        ...(isCiWave(wave) ? { ci_seq: ++phase.ciSeq } : {}) };
      append(journal, result);
      const record = { reserve, result };
      records.set(job.id, record);
      phase.accounted += charged(record);
      phase.phaseAccounted += charged(record);
      if (isCiWave(wave)) phase.ciAccounted += charged(record);
      const reason = seriesStop(record);
      if (reason) {
        phase.boundExceeded ||= result.reason === 'reservation_bound_exceeded';
        phase.exceeded ||= phase.boundExceeded;
        stop = `${job.id}: ${reason}`; break;
      }
    }
    return summary();
  } finally {
    if (release) await release();
  }
}

/** Parses the real CLI arguments before dispatch. The isolated journal and sender factory are JS-only options. */
export async function runW1Cli(args, { journalPath, createSender } = {}) {
  const { values } = parseArgs({ args, options: {
    wave: { type: 'string' }, 'dry-run': { type: 'boolean' }, live: { type: 'boolean' },
    report: { type: 'boolean' }, 'sandbox-check': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) return HELP;
  const modes = ['dry-run', 'live', 'report', 'sandbox-check'].filter((mode) => values[mode]);
  if (!values.wave || modes.length !== 1) throw new Error('Pass --wave and exactly one mode. See --help.');
  return runW1({ mode: modes[0], wave: values.wave, journalPath, createSender });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const summary = await runW1Cli(process.argv.slice(2));
    if (typeof summary === 'string') console.log(summary);
    else {
      console.log(JSON.stringify(summary, null, 2));
      if (summary.stop) process.exitCode = 2;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
