/**
 * @fileoverview V5-W2.1 Direct Google runner.
 * Live calls go through dispatchDirectGoogle. Planning numbers are not measured usage.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DailyBudgetGuard, estimateDirectCostUsd } from './budget-v5.mjs';
import {
  MODELS,
  PACING_CHARS_PER_TOKEN,
  buildJsonSchemaResponseFormat,
  dispatchDirectGoogle,
  dispatchOpenRouter,
  googleImagePart,
  googlePdfPart,
  loadResearchEnv,
} from './client-v5.mjs';
import { scrubDiagnosticText } from './w3-pii.mjs';
import { logicalPrefixSha256 as sharedLogicalPrefixSha256 } from './cache-sentinel-v5.mjs';
import {
  assertBudget,
  createJournal,
  loadBudgetFromJournals,
  makeResultRecord,
  withJournalLock,
} from './journal-v5.mjs';
import { encodePagesParallel } from '../v2/dense-renderer.mjs';
import {
  ACK,
  GAP_GRACE_MS,
  PARTIAL_RETAINED_CHARS,
  PARTIAL_SUFFIX_CHARS,
  PILOT_CAP_USD,
  PILOT_RECHECK_DELAY_MS,
  PLANNING_FLOOR,
  PREFIX_CHARS,
  SYSTEM,
  TOKEN_DELTA_MAX,
  VP8L_CACHE_RESOLUTION,
  WAVE,
  PROTOCOL,
  archiveText,
  buildCacheJobs,
  buildOpenRouterJobs,
  buildPilotJobs,
  buildPilotRecheckJobs,
  buildTailCachePilotJobs,
  cacheJobsWithReplacements,
  chooseNext,
  choosePilotGate,
  classifyControl,
  classifyPair,
  pilotGate,
  postAckUserText,
  sha256Text,
  simulateSchedule,
  slotMs,
} from './w2a-cache.mjs';
import {
  PDF_ARMS,
  PDF_CASES,
  assertMatchedPdf,
  auditPdf,
  buildNativeTextPdf,
  buildRasterPdf,
  pdfResolution,
} from './w2a-direct-pdf.mjs';
import {
  gradeAnswer,
  mediumCases,
  mediumCells,
  mediumPromptText,
  noContextCells,
  pageCount,
  renderVp8lPages,
  stackPages,
  ultraCases,
  ultraCells,
} from './w2a-direct-fixtures.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ABSENT_ENV = join(HERE, 'w2a-direct-env-absent');

/** @type {Readonly<Record<string, string>>} */
export const JOURNALS = Object.freeze({
  pilot: 'raw-w2a-direct-pilot.jsonl',
  'pilot-recheck': 'raw-w2a-direct-pilot-recheck.jsonl',
  'tail-cache-pilot': 'raw-w3-tail-cache-pilot.jsonl',
  cache: 'raw-w2a-direct-cache.jsonl',
  medium: 'raw-w2a-direct-medium.jsonl',
  ultra: 'raw-w2a-direct-ultra.jsonl',
  pdf: 'raw-w2a-direct-pdf.jsonl',
  'or-probe': 'raw-w2a-direct-or-probe.jsonl',
});

/** @type {readonly string[]} */
export const STAGES = Object.freeze(Object.keys(JOURNALS));

/** @type {number} Parse-failure stop waits until a stage has at least this many HTTP 2xx rows. */
export const INVALID_MIN_N = 20;

/** @type {number} */
export const INVALID_RATE = 0.05;

/** @type {readonly number[]} */
export const MEDIUM_IMAGE_TOKENS_ALLOWED = Object.freeze([528, 544]);

/** @type {number} Planning completion hold. Live scoring uses measured usage. The cap stays 10_000. */
const PLANNING_OUTPUT_TOKENS = 512;

const VTOK_HINT = Object.freeze({
  MEDIA_RESOLUTION_LOW: 266,
  MEDIA_RESOLUTION_MEDIUM: 528,
  MEDIA_RESOLUTION_HIGH: 1_081,
  MEDIA_RESOLUTION_ULTRA_HIGH: 2_200,
});

/** @type {object} */
export const ANSWER_SCHEMA = Object.freeze({
  type: 'OBJECT',
  required: Object.freeze(['answer']),
  properties: Object.freeze({
    answer: Object.freeze({ type: 'STRING' }),
  }),
});

const OPENROUTER_FORMAT = buildJsonSchemaResponseFormat('w2a_answer', {
  type: 'object',
  additionalProperties: false,
  required: ['answer'],
  properties: { answer: { type: 'string' } },
});

/**
 * @param {number} chars
 * @returns {number}
 */
function textTokens(chars) {
  return Math.ceil(chars / 2.86) + 64;
}

/**
 * @param {number} promptTokens
 * @returns {number}
 */
function directUsd(promptTokens) {
  return estimateDirectCostUsd({
    model: MODELS.hydrogen,
    tier: 'default',
    promptTokens,
    cachedTokens: 0,
    outputTokens: PLANNING_OUTPUT_TOKENS,
  });
}

/**
 * @param {string} directory
 * @returns {string[]}
 */
export function budgetJournalPaths(directory) {
  return readdirSync(directory)
    .filter((name) => name.endsWith('.jsonl') && !name.includes('discarded')
      && (name.startsWith('raw-w2') || name.startsWith('raw-w1-') || name.startsWith('raw-w3')
        || name === 'raw-batch-probe.jsonl'))
    .sort()
    .map((name) => join(directory, name));
}

/**
 * @param {object} cell
 * @param {number} promptTokens
 * @returns {object}
 */
function withPlanCost(cell, promptTokens) {
  return {
    ...cell,
    planning_prompt_tokens: promptTokens,
    planning_output_tokens: PLANNING_OUTPUT_TOKENS,
    planning_usd: directUsd(promptTokens),
    planning_note: 'pre-dispatch hold from a token estimate; scored cost is measured usage',
  };
}

/**
 * @param {number} [reps]
 * @returns {Promise<object>}
 */
export async function buildProgram(reps = 3) {
  const pilot = buildPilotJobs();
  const cache = buildCacheJobs(reps);
  const sources = mediumCases();
  for (const source of sources) source.pages = await pageCount(source.source, source.geometry);
  const sourceById = new Map(sources.map((source) => [source.fixture_id, source]));
  const medium = mediumCells(sources).map((cell) => {
    const source = sourceById.get(cell.group_id);
    const hint = VTOK_HINT[cell.resolution] ?? 0;
    const prompt = cell.carrier === 'vp8l'
      ? source.pages * hint + textTokens(mediumPromptText(cell, source).length)
      : textTokens(mediumPromptText(cell, source).length);
    return withPlanCost(cell, Math.max(1, prompt));
  });
  const noContext = noContextCells(sources).map((cell) => withPlanCost(cell, textTokens(cell.question.length)));
  const ultraSources = ultraCases();
  for (const source of ultraSources) {
    for (const text of source.page_texts) {
      const pages = await pageCount(text, source.geometry);
      if (pages !== 1) throw new Error(`ultra ${source.id} page is ${pages} pages, not 1`);
    }
  }
  const ultra = ultraCells(ultraSources).map((cell) => {
    const hint = cell.arm === 'high_pages'
      ? cell.page_count * VTOK_HINT.MEDIA_RESOLUTION_HIGH
      : VTOK_HINT.MEDIA_RESOLUTION_ULTRA_HIGH;
    return withPlanCost(cell, hint + textTokens(cell.question.length));
  });
  const pdf = pdfCells().map((cell) => {
    const doc = PDF_CASES.find((item) => item.id === cell.doc_id);
    const textLength = doc.lines.join('\n').length;
    const includeText = cell.arm === 'text' || cell.arm.startsWith('pdf_native');
    const prompt = textTokens(cell.question.length + (includeText ? textLength + 2 : 0));
    return withPlanCost(cell, prompt + (cell.carrier === 'pdf' ? 2_000 : 0));
  });
  const vp8lPages = await pageCount(archiveText(11, PREFIX_CHARS), 'G3T_HOLLOW0');
  const priceCache = (jobs) => jobs.map((cell) => {
    const hint = VTOK_HINT[cell.resolution] ?? VTOK_HINT.MEDIA_RESOLUTION_HIGH;
    const prompt = cell.carrier === 'vp8l'
      ? vp8lPages * hint + textTokens(postAckUserText(cell).length)
      : textTokens(cell.prefix_chars + (postAckUserText(cell).length));
    return withPlanCost(cell, prompt);
  });
  const pricedPilot = priceCache(pilot);
  const pricedRecheck = priceCache(buildPilotRecheckJobs());
  const pricedTailPilot = priceCache(buildTailCachePilotJobs());
  const pricedCache = priceCache(cache);
  const pilotSim = simulateSchedule(pricedPilot);
  const recheckSim = simulateSchedule(pricedRecheck, (item) => item.schedule_ms ?? slotMs(item.carrier));
  const tailPilotSim = simulateSchedule(pricedTailPilot);
  const cacheSim = simulateSchedule(pricedCache);
  const qualityMs = (cells) => cells.filter((cell) => cell.dispatch !== false)
    .reduce((sum, cell) => sum + (cell.carrier === 'text' ? 12_000 : cell.carrier === 'pdf' ? 15_000 : 20_000), 0);
  const spend = (cells) => cells.filter((cell) => cell.dispatch !== false)
    .reduce((sum, cell) => sum + cell.planning_usd, 0);
  const pilotSpend = spend(pricedPilot);
  if (pilotSpend > PILOT_CAP_USD) throw new Error(`pilot plan is $${pilotSpend}, above $${PILOT_CAP_USD}`);
  const recheckSpend = spend(pricedRecheck);
  if (recheckSpend > PILOT_CAP_USD) throw new Error(`pilot recheck plan is $${recheckSpend}, above $${PILOT_CAP_USD}`);
  const tailPilotSpend = spend(pricedTailPilot);
  if (tailPilotSpend > PILOT_CAP_USD) throw new Error(`tail cache pilot plan is $${tailPilotSpend}, above $${PILOT_CAP_USD}`);
  const vp8lWarm = pricedCache.find((cell) => cell.carrier === 'vp8l' && cell.phase === 'warm');
  if (!vp8lWarm || vp8lWarm.resolution !== VP8L_CACHE_RESOLUTION || vp8lWarm.planning_prompt_tokens < PLANNING_FLOOR) {
    throw new Error('VP8L cache plan is below the documented floor');
  }
  return {
    wave: WAVE,
    protocol: PROTOCOL,
    reps,
    journals: JOURNALS,
    pilot: pricedPilot,
    pilot_recheck: pricedRecheck,
    tail_cache_pilot: pricedTailPilot,
    tail_cache_pilot_wall_ms: tailPilotSim.wall_ms,
    tail_cache_pilot_usd: tailPilotSpend,
    pilot_recheck_wall_ms: recheckSim.wall_ms,
    pilot_recheck_usd: recheckSpend,
    cache: pricedCache,
    medium,
    no_context: noContext,
    ultra,
    pdf,
    optional_openrouter: buildOpenRouterJobs(),
    vp8l_pages_at_prefix: vp8lPages,
    schedule: {
      pilot_wall_ms: pilotSim.wall_ms,
      tail_cache_pilot_wall_ms: tailPilotSim.wall_ms,
      cache_wall_ms: cacheSim.wall_ms,
      medium_wall_ms: qualityMs(medium) + qualityMs(noContext),
      ultra_wall_ms: qualityMs(ultra),
      pdf_wall_ms: qualityMs(pdf),
    },
    planning_usd: {
      pilot: pilotSpend,
      tail_cache_pilot: tailPilotSpend,
      cache: spend(pricedCache),
      medium: spend(medium) + spend(noContext),
      ultra: spend(ultra),
      pdf: spend(pdf),
    },
  };
}

/**
 * @param {object} program
 * @returns {string}
 */
export function formatPlan(program) {
  const count = (cells) => cells.filter((cell) => cell.dispatch !== false).length;
  const lines = [
    `${WAVE} ${PROTOCOL} Direct plan`,
    `journals ${Object.values(JOURNALS).join(' ')}`,
    `pilot_calls ${count(program.pilot)} cap_usd ${PILOT_CAP_USD} planning_usd ${program.planning_usd.pilot.toFixed(4)} wall_ms ${program.schedule.pilot_wall_ms}`,
    `tail_cache_pilot_calls ${count(program.tail_cache_pilot)} cap_usd ${PILOT_CAP_USD} planning_usd ${program.planning_usd.tail_cache_pilot.toFixed(4)} wall_ms ${program.schedule.tail_cache_pilot_wall_ms} journal ${JOURNALS['tail-cache-pilot']}`,
    `cache_calls ${count(program.cache)} planning_usd ${program.planning_usd.cache.toFixed(4)} wall_ms ${program.schedule.cache_wall_ms}`,
    `medium_calls ${count(program.medium)} no_context_calls ${count(program.no_context)} planning_usd ${program.planning_usd.medium.toFixed(4)} wall_ms ${program.schedule.medium_wall_ms}`,
    `ultra_calls ${count(program.ultra)} planning_usd ${program.planning_usd.ultra.toFixed(4)} wall_ms ${program.schedule.ultra_wall_ms}`,
    `pdf_calls ${count(program.pdf)} planning_usd ${program.planning_usd.pdf.toFixed(4)} wall_ms ${program.schedule.pdf_wall_ms}`,
    `optional_openrouter_calls ${program.optional_openrouter.length} included false`,
    `ttl ${TTL_LINE(program)}`,
    `present ${program.medium.filter((cell) => cell.arm === 'direct_medium_pure' && cell.present).length} absent ${program.medium.filter((cell) => cell.arm === 'direct_medium_pure' && !cell.present).length}`,
    `vp8l_pages_for_${PREFIX_CHARS}_chars ${program.vp8l_pages_at_prefix} resolution ${VP8L_CACHE_RESOLUTION}`,
    `partial_retained_chars ${PARTIAL_RETAINED_CHARS} partial_suffix_chars ${PARTIAL_SUFFIX_CHARS}`,
    `token_delta_max ${TOKEN_DELTA_MAX} planning_floor ${PLANNING_FLOOR} max_output_tokens 10000 thinking_level LOW`,
    'schedule wall uses estimated call lengths and is not a comparable-gap measurement.',
    'planning_usd is an uncached hold with 512 output tokens. It is not measured usage. Cache-write tokens are not assumed.',
    'vtok hints 266/528/1081/2200 are published approximations, not proof for Hydrogen.',
    'PDF planning tokens are unknown until usageMetadata reports DOCUMENT, IMAGE, and TEXT.',
    'OpenRouter 2/3-minute probe is optional because V5-W1.3 v2 already measured TTL under 4 minutes and ±701 flips.',
    'Batch API and cachedContents are not called.',
  ];
  const totalCalls = count(program.pilot) + count(program.tail_cache_pilot) + count(program.cache) + count(program.medium)
    + count(program.no_context) + count(program.ultra) + count(program.pdf);
  const totalUsd = Object.values(program.planning_usd).reduce((sum, value) => sum + value, 0);
  const totalWall = Object.values(program.schedule).reduce((sum, value) => sum + value, 0);
  lines.push(`physical_calls ${totalCalls} planning_usd ${totalUsd.toFixed(4)} expected_wall_ms ${totalWall}`);
  lines.push(`pilot_recheck_calls ${program.pilot_recheck.length} included false delay_ms ${PILOT_RECHECK_DELAY_MS} planning_usd ${program.pilot_recheck_usd.toFixed(4)} wall_ms ${program.pilot_recheck_wall_ms} questions ${program.pilot_recheck.filter((cell) => cell.phase !== 'control').map((cell) => cell.question_sha256).join(',')}`);
  return lines.join('\n');
}

/**
 * @param {object} program
 * @returns {string}
 */
function TTL_LINE(program) {
  const probes = program.cache.filter((cell) => cell.series === 'ttl' && cell.phase === 'probe');
  const delays = [...new Set(probes.map((cell) => cell.delay_min))].sort((left, right) => left - right);
  return delays.map((delay) => {
    const rows = probes.filter((cell) => cell.delay_min === delay);
    const text = rows.filter((cell) => cell.carrier === 'text').length;
    const image = rows.filter((cell) => cell.carrier === 'vp8l').length;
    return `${delay}m text ${text} vp8l ${image}`;
  }).join('; ');
}

/**
 * @returns {object[]}
 */
function pdfCells() {
  /** @type {object[]} */
  const cells = [];
  for (const doc of PDF_CASES) {
    const question = doc.question.toLowerCase().replaceAll('ё', 'е');
    const answer = doc.answer.toLowerCase().replaceAll('ё', 'е');
    if (question.includes(answer)) throw new Error(`gold leaked into PDF question ${doc.id}`);
    for (const arm of PDF_ARMS) {
      cells.push({
        cell_id: `w2a.pdf.${arm}.${doc.id}`,
        arm,
        suite: 'pdf',
        cluster: doc.id,
        group_id: doc.id,
        resolution: pdfResolution(arm),
        question: doc.question,
        expected_answer: doc.answer,
        present: true,
        carrier: arm === 'text' ? 'text' : 'pdf',
        dispatch: true,
        phase: 'single',
        series: 'pdf',
        support: 'supported',
        doc_id: doc.id,
      });
    }
  }
  return cells;
}

/**
 * @param {object[]} records
 * @param {object[]} jobs
 * @returns {object}
 */
export function summarizeRecords(records, jobs, context = {}) {
  const results = records.filter((row) => row?.event === 'result');
  const byId = new Map();
  for (const row of results) byId.set(row.cell_id, row);
  const probes = jobs.filter((job) => job.phase === 'probe');
  const proven = new Set(context.routeCanCache === true ? ['text'] : []);
  for (const probe of probes) {
    if (probe.series !== 'carrier_control') continue;
    const judged = classifyPair(probe, byId.get(probe.warm_cell_id), byId.get(probe.cell_id), { routeCanCache: false });
    if (judged.cache_outcome === 'hit') proven.add(probe.carrier);
  }
  const pairs = probes.map((probe) => {
    const warm = byId.get(probe.warm_cell_id);
    const row = byId.get(probe.cell_id);
    return { probe, ...classifyPair(probe, warm, row, { routeCanCache: proven.has(probe.carrier) }) };
  });
  const controls = jobs.filter((job) => job.phase === 'control').map((job) => ({
    cell_id: job.cell_id,
    series: job.series,
    outcome: classifyControl(job, byId.get(job.cell_id)),
  }));
  const quality = jobs.filter((job) => job.suite === 'medium' || job.suite === 'ultra' || job.suite === 'pdf');
  const terminals = new Map(records.map((row) => [row.cell_id, row.event]));
  let exact = 0;
  let scored = 0;
  let missing = 0;
  let invalid = 0;
  let unsupported = 0;
  for (const job of quality) {
    const terminal = terminals.get(job.cell_id);
    if (terminal === 'unsupported' || (!terminal && (job.dispatch === false || job.support === 'unsupported'))) {
      unsupported += 1;
      if (!terminal) missing += 1;
      continue;
    }
    const row = byId.get(job.cell_id);
    if (!row) {
      missing += 1;
      continue;
    }
    if (row.scored === true) scored += 1;
    if (row.exact === true) exact += 1;
    if (row.invalid_format === true) invalid += 1;
  }
  const qualityIds = new Set(quality.map((job) => job.cell_id));
  const physical = results.reduce((sum, row) => sum + (qualityIds.has(row.cell_id) ? row.attempts ?? 1 : 0), 0);
  return {
    status: results.length === 0 ? 'NOT_MEASURED' : missing ? 'PARTIAL' : 'MEASURED',
    results: results.length,
    pairs,
    comparable: pairs.filter((pair) => pair.comparable).length,
    hits: pairs.filter((pair) => pair.cache_outcome === 'hit').length,
    ttl_misses: pairs.filter((pair) => pair.cache_outcome === 'ttl_miss').length,
    inconclusive: pairs.filter((pair) => pair.cache_outcome === 'INCONCLUSIVE').length,
    late_attempts: pairs.filter((pair) => pair.cache_outcome === 'late_attempt').length,
    uncomparable: pairs.filter((pair) => !pair.comparable).length,
    controls,
    quality: {
      planned: quality.length,
      physical,
      unsupported,
      missing,
      invalid,
      scored,
      exact,
      exact_itt: quality.length && !missing ? exact / quality.length : null,
    },
  };
}

/**
 * @param {string} system
 * @param {object[]} contents
 * @returns {string}
 */
export function logicalPrefixSha(system, contents) {
  const content = (parts) => {
    if (Array.isArray(parts) && parts.length === 1 && typeof parts[0]?.text === 'string') return parts[0].text;
    return parts ?? [];
  };
  return sharedLogicalPrefixSha256([
    { role: 'system', content: system },
    { role: 'user', content: content(contents[0]?.parts) },
    { role: 'assistant', content: content(contents[1]?.parts) },
    { role: 'user', content: content(contents[2]?.parts) },
  ]);
}

/**
 * @param {object} job
 * @returns {{ system: string, contents: object[], prefixText: string }}
 */
export function cacheContents(job) {
  const prefixText = archiveText(job.prefix_seed, job.prefix_chars);
  return {
    system: SYSTEM,
    prefixText,
    contents: [
      { role: 'user', parts: [{ text: prefixText }] },
      { role: 'model', parts: [{ text: ACK }] },
      { role: 'user', parts: [{ text: postAckUserText(job) }] },
    ],
  };
}

/**
 * @param {string[]} argv
 * @returns {{ mode: string, stage: string|null, reps: number, directory: string, envPath: string|undefined, replaceInterruptedGroups: boolean }}
 */
export function parseArgs(argv) {
  let mode = '';
  let stage = null;
  let reps = 3;
  let directory = HERE;
  let replaceInterruptedGroups = false;
  /** @type {string|undefined} */
  let envPath;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help') mode = 'help';
    else if (arg === '--plan') mode = 'plan';
    else if (arg === '--dry-run') mode = 'dry-run';
    else if (arg === '--report') mode = 'report';
    else if (arg === '--live') mode = 'live';
    else if (arg === '--stage') stage = argv[++index] ?? '';
    else if (arg === '--reps') reps = Number(argv[++index]);
    else if (arg === '--directory') directory = argv[++index] ?? '';
    else if (arg === '--env') envPath = argv[++index];
    else if (arg === '--replace-interrupted-groups') replaceInterruptedGroups = true;
    else throw new Error(`unknown argument ${arg}`);
  }
  if (!mode) throw new Error('missing mode; see --help');
  if ((mode === 'live' || mode === 'report') && !STAGES.includes(stage)) throw new Error('stage is required');
  if (mode !== 'live' && mode !== 'report' && stage) throw new Error('stage is only valid with --live or --report');
  if (reps !== 2 && reps !== 3) throw new Error('--reps must be 2 or 3');
  if (replaceInterruptedGroups && (mode !== 'live' || stage !== 'cache')) {
    throw new Error('--replace-interrupted-groups is only valid with --live --stage cache');
  }
  if (!directory) throw new Error('directory is empty');
  return { mode, stage, reps, directory, envPath, replaceInterruptedGroups };
}

/**
 * @returns {string}
 */
export function helpText() {
  return [
    'node eval/cyrillic-gemini4/v5/w2a-direct.mjs --help',
    'node eval/cyrillic-gemini4/v5/w2a-direct.mjs --plan [--reps 2|3]',
    'node eval/cyrillic-gemini4/v5/w2a-direct.mjs --dry-run [--reps 2|3]',
    'node eval/cyrillic-gemini4/v5/w2a-direct.mjs --report --stage pilot|pilot-recheck|tail-cache-pilot|cache|medium|ultra|pdf|or-probe',
    'node eval/cyrillic-gemini4/v5/w2a-direct.mjs --live --stage pilot|pilot-recheck|tail-cache-pilot|cache|medium|ultra|pdf|or-probe [--reps 2|3] [--directory DIR] [--env FILE]',
    'node eval/cyrillic-gemini4/v5/w2a-direct.mjs --live --stage cache [--replace-interrupted-groups]',
    '',
    'Stages write raw-w2a-direct-pilot.jsonl, raw-w2a-direct-cache.jsonl, raw-w2a-direct-medium.jsonl,',
    'raw-w2a-direct-ultra.jsonl, raw-w2a-direct-pdf.jsonl. Optional --stage or-probe writes raw-w2a-direct-or-probe.jsonl.',
    'Cache live requires the passing dedicated tail-cache-pilot journal and links its admission in the cache journal. Historical pilots are reports only.',
    'Expired/interrupted TTL groups are excluded. Replacement requires --replace-interrupted-groups and uses new deterministic group ids.',
    'Run one live stage at a time. Each pilot journal has its own lock.',
    'A result is scored only when the JSON value is an object with a string answer. Matching is normalized exact text.',
    'Comparable TTL gaps use the successful POST, not the first attempt. A late attempt is diagnostic, not a TTL miss.',
    'A journaled format stop blocks the next live call unless runLive is called with allowFormatResume true.',
    'Absent modalities stay null. Unsupported BM25 rows are journaled as unsupported and are not passes.',
  ].join('\n');
}

/**
 * @param {object} program
 * @param {string} stage
 * @returns {object[]}
 */
function latestResultAt(rows) {
  return rows.filter((row) => row.event === 'result').reduce((max, row) => Math.max(max, Number(row.at) || 0), 0);
}

/**
 * @param {string} directory
 * @param {object[]} [jobs]
 * @returns {{ stage: string, at: number, gate: ReturnType<typeof pilotGate>, protocol_sha256: string }}
 */
export function tailPilotCandidate(directory, jobs = buildTailCachePilotJobs()) {
  const path = join(directory, JOURNALS['tail-cache-pilot']);
  const rows = existsSync(path) ? createJournal(path).readAll() : [];
  return {
    stage: 'tail-cache-pilot',
    at: latestResultAt(rows),
    gate: pilotGate(rows, jobs),
    protocol_sha256: sha256Text(JSON.stringify(jobs)),
  };
}

/**
 * Historical pilot candidates remain available to legacy reports, never to cache admission.
 * @param {string} directory
 * @returns {{ stage: string, at: number, gate: ReturnType<typeof pilotGate> }[]}
 */
export function pilotCandidates(directory) {
  /** @type {{ stage: string, at: number, gate: ReturnType<typeof pilotGate> }[]} */
  const candidates = [];
  const canonicalPath = join(directory, JOURNALS.pilot);
  if (existsSync(canonicalPath)) {
    const rows = createJournal(canonicalPath).readAll();
    candidates.push({ stage: 'pilot', at: latestResultAt(rows), gate: pilotGate(rows) });
  }
  const recheckPath = join(directory, JOURNALS['pilot-recheck']);
  if (existsSync(recheckPath)) {
    const rows = createJournal(recheckPath).readAll();
    if (rows.some((row) => row.event === 'result')) {
      candidates.push({ stage: 'pilot-recheck', at: latestResultAt(rows), gate: pilotGate(rows, buildPilotRecheckJobs()) });
    }
  }
  return candidates;
}

function jobsFor(program, stage) {
  if (stage === 'pilot') return program.pilot;
  if (stage === 'pilot-recheck') return program.pilot_recheck;
  if (stage === 'tail-cache-pilot') return program.tail_cache_pilot;
  if (stage === 'cache') return program.cache;
  if (stage === 'medium') return [...program.medium, ...program.no_context];
  if (stage === 'ultra') return program.ultra;
  if (stage === 'pdf') return program.pdf;
  if (stage === 'or-probe') return program.optional_openrouter;
  throw new Error(`unknown stage ${stage}`);
}

/**
 * @param {object} dispatch
 * @param {object} job
 * @param {number} hold
 * @param {object} extra
 * @returns {object}
 */
function resultRow(dispatch, job, hold, extra, extraSecrets = []) {
  const scrubbed = {
    ...dispatch,
    error_message: typeof dispatch.error_message === 'string' ? scrubDiagnosticText(dispatch.error_message, extraSecrets) : dispatch.error_message,
    raw_provider_error: typeof dispatch.raw_provider_error === 'string'
      ? scrubDiagnosticText(dispatch.raw_provider_error, extraSecrets)
      : dispatch.raw_provider_error,
  };
  const grade = gradeAnswer(dispatch.parsed, job.expected_answer ?? null);
  const base = makeResultRecord({
    wave: WAVE,
    arm: job.arm,
    cell_id: job.cell_id,
    route: scrubbed.route,
    model: scrubbed.model,
    ok: scrubbed.ok,
    http_status: scrubbed.http_status,
    api_ms: scrubbed.api_ms,
    queue_wait_ms: scrubbed.queue_wait_ms,
    attempts: scrubbed.attempts,
    retry_history: scrubbed.retry_history,
    usage: scrubbed.usage,
    observed_usd: scrubbed.observed_usd,
    estimated_usd: scrubbed.estimated_usd,
    estimatedHoldUsd: hold,
    attempts_spend_usd: scrubbed.attempts_spend_usd,
    attempts_count_billed: scrubbed.attempts_count_billed,
    audit: scrubbed.audit,
    parsed: scrubbed.parsed,
    diagnostics: scrubbed.diagnostics,
    error_message: scrubbed.error_message,
    raw_provider_error: scrubbed.raw_provider_error,
    prompt_block_reason: scrubbed.prompt_block_reason,
    should_stop_batch: scrubbed.should_stop_batch,
    service_tier: scrubbed.service_tier,
    effort: scrubbed.effort,
  });
  return {
    ...base,
    // * Replay selects one amount. Keep known earlier charges alongside the reserve for an unpriced final exchange.
    ...(scrubbed.observed_usd == null && scrubbed.estimated_usd == null ? {
      observed_usd: null, estimated_usd: null, held_usd: hold + (base.attempts_spend_usd ?? 0), billing_unknown: true,
    } : {}),
    protocol: PROTOCOL,
    schema_version: 1,
    suite: job.suite,
    cluster: job.cluster,
    group_id: job.group_id,
    phase: job.phase,
    series: job.series ?? job.suite,
    carrier: job.carrier,
    geometry: job.geometry ?? null,
    resolution: job.resolution ?? null,
    expected_answer: job.expected_answer ?? null,
    present: job.present !== false && job.expected_answer != null,
    support: job.support ?? 'supported',
    invalid_format: base.invalid_format || (base.http_status >= 200 && base.http_status < 300 && grade.schema_invalid === true),
    schema_invalid: grade.schema_invalid === true,
    scored: grade.scored,
    exact: grade.exact,
    grade_reason: grade.reason,
    document_tokens: scrubbed.usage?.document_tokens ?? null,
    image_tokens: scrubbed.usage?.image_tokens ?? null,
    text_tokens: scrubbed.usage?.text_tokens ?? null,
    thinking_level: 'LOW',
    ...extra,
  };
}

/**
 * @param {object} job
 * @param {object} dispatch
 * @param {number|null|undefined} pageCount
 * @returns {string|null}
 */
export function mediumImageTokenFailure(job, dispatch, pageCount) {
  const status = dispatch?.http_status;
  if (job?.carrier !== 'vp8l' || job?.resolution !== 'MEDIA_RESOLUTION_MEDIUM'
    || job?.route === 'openrouter' || !Number.isInteger(status) || status < 200 || status >= 300) return null;
  const actual = dispatch?.usage?.image_tokens;
  if (!Number.isInteger(pageCount) || pageCount <= 0) {
    return `medium_image_tokens_missing_or_invalid_page_count_${String(pageCount)}`;
  }
  const base = MEDIUM_IMAGE_TOKENS_ALLOWED[0] * pageCount;
  const step = MEDIUM_IMAGE_TOKENS_ALLOWED[1] - MEDIUM_IMAGE_TOKENS_ALLOWED[0];
  const k = (actual - base) / step;
  const valid = Number.isInteger(actual) && Number.isInteger(k) && k >= 0 && k <= pageCount;
  return valid ? null
    : `medium_image_tokens_expected_528_or_544_per_page_for_${pageCount}_pages_actual_${String(actual)}`;
}

/**
 * @param {object} row
 * @param {{ recordSpend: Function }} guard
 * @returns {void}
 */
function book(guard, row) {
  if (row.observed_usd != null) guard.recordSpend({ at: row.at, observedUsd: row.observed_usd });
  else if (row.estimated_usd != null) guard.recordSpend({ at: row.at, estimatedUsd: row.estimated_usd });
  else guard.recordSpend({ at: row.at, heldUsd: row.held_usd ?? 0 });
}

function scrubForAppend(value, extraSecrets = []) {
  if (typeof value === 'string') return scrubDiagnosticText(value, extraSecrets);
  if (Array.isArray(value)) return value.map((item) => scrubForAppend(item, extraSecrets));
  if (value != null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrubForAppend(item, extraSecrets)]));
  }
  return value;
}

function resolveRunCredentials(jobs, options) {
  const needsDirect = jobs.some((job) => job.route !== 'openrouter');
  const needsOpenRouter = jobs.some((job) => job.route === 'openrouter');
  const explicit = typeof options.apiKey === 'string' ? options.apiKey : '';
  const env = needsOpenRouter || !explicit.trim() ? loadResearchEnv(options.envPath) : { GEMINI_API_KEY: '', OPENROUTER_KEY: '' };
  const apiKey = explicit.trim() ? explicit : env.GEMINI_API_KEY;
  if (needsDirect && (typeof apiKey !== 'string' || apiKey.trim().length === 0)) {
    throw new Error('GEMINI_API_KEY is required for direct Google calls (preflight)');
  }
  if (needsOpenRouter && (typeof env.OPENROUTER_KEY !== 'string' || env.OPENROUTER_KEY.trim().length === 0)) {
    throw new Error('OPENROUTER_KEY is required for OpenRouter calls (preflight)');
  }
  return {
    apiKey,
    extraSecrets: [apiKey, env.GEMINI_API_KEY, env.OPENROUTER_KEY, ...(options.extraSecrets ?? [])]
      .filter((value) => typeof value === 'string' && value.length > 0),
  };
}

/**
 * @param {object[]} rows
 * @returns {boolean}
 */
function armFormat(rows, arm, planned) {
  const httpOk = rows.filter((row) => row.event === 'result' && row.arm === arm
    && row.http_status >= 200 && row.http_status < 300);
  const invalid = httpOk.filter((row) => row.invalid_format === true).length;
  const n = httpOk.length;
  const rate = n === 0 ? 0 : invalid / n;
  const bound = planned <= INVALID_MIN_N ? Math.max(2, Math.ceil(planned / 2)) : INVALID_MIN_N;
  return { arm, n, invalid, rate, bound, stop: n >= bound && rate > INVALID_RATE };
}

/**
 * @param {{ stage: string, directory?: string, envPath?: string, fetchImpl?: typeof fetch, clock?: () => number, sleep?: (ms: number) => Promise<void>, apiKey?: string, reps?: number }} options
 * @returns {Promise<object>}
 */
export async function runLive(options) {
  const stage = options.stage;
  if (!STAGES.includes(stage)) throw new Error('stage is required');
  const directory = options.directory ?? HERE;
  if (!existsSync(directory)) throw new Error(`journal directory does not exist: ${directory}`);
  const clock = options.clock ?? Date.now;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const program = await buildProgram(options.reps ?? 3);
  let jobs = jobsFor(program, stage);
  const journalPath = join(directory, JOURNALS[stage]);
  for (const name of [JOURNALS.pilot, JOURNALS['pilot-recheck'], JOURNALS['tail-cache-pilot'], JOURNALS.cache]) {
    if (name === JOURNALS[stage]) continue;
    if (existsSync(`${join(directory, name)}.lock`)) throw new Error(`${name} is locked`);
  }
  return withJournalLock(journalPath, async () => {
    const journal = createJournal(journalPath);
    const records = journal.readAll();
    const protectedCacheStage = stage === 'cache' || stage === 'tail-cache-pilot';
    const credentials = resolveRunCredentials(jobs, options);
    const renderCache = new Map();
    if (protectedCacheStage && records.length === 0) await prepareCall(jobs[0], renderCache);
    const appendEvent = (record) => {
      const row = journal.append(scrubForAppend(record, credentials.extraSecrets));
      records.push(row);
      return row;
    };
    if (records.some((row) => row.protocol && row.protocol !== PROTOCOL)) {
      throw new Error('journal belongs to another protocol');
    }
    if (stage === 'cache') {
      const chosen = tailPilotCandidate(directory);
      if (!chosen.gate.pass) {
        throw new Error(`cache stage needs a passing fresh tail-cache-pilot: ${chosen.gate.reasons.join('+') || 'none'}`);
      }
      const admission = records.find((row) => row.event === 'cache_admission');
      if (!admission && records.length > 0) throw new Error('cache journal has no pilot admission; refusing resume');
      if (admission && (admission.pilot_latest_at !== chosen.at || admission.pilot_protocol_sha256 !== chosen.protocol_sha256)) {
        throw new Error('cache admission does not match the dedicated tail-cache-pilot');
      }
      if (!admission) {
        appendEvent({
          event: 'cache_admission', wave: WAVE, protocol: PROTOCOL, stage,
          pilot_stage: chosen.stage, pilot_journal: JOURNALS['tail-cache-pilot'],
          pilot_latest_at: chosen.at, pilot_protocol_sha256: chosen.protocol_sha256,
          freshness: 'dedicated_tail_journal_linked_before_first_cache_call', at: clock(),
        });
      }
    }
    if (protectedCacheStage) {
      const closedAttempts = new Set(records.flatMap((row) => ['result', 'interrupted'].includes(row.event) && row.attempt_id
        ? [row.attempt_id] : []));
      for (const start of [...records]) {
        if (start.event !== 'attempt_started' || closedAttempts.has(start.attempt_id)) continue;
        appendEvent({
          event: 'interrupted', wave: WAVE, protocol: PROTOCOL, stage,
          cell_id: start.cell_id, group_id: start.group_id, origin_group_id: start.origin_group_id,
          attempt_id: start.attempt_id, reason: 'interrupted_unknown_exchange',
          observed_usd: null, estimated_usd: null, held_usd: start.planning_hold_usd ?? 0,
          billing_unknown: true, at: clock(),
        });
        appendEvent({
          event: 'interrupted_group', wave: WAVE, protocol: PROTOCOL, stage,
          cell_id: start.cell_id, group_id: start.group_id, origin_group_id: start.origin_group_id,
          reason: 'interrupted_unknown_exchange', at: clock(),
        });
        closedAttempts.add(start.attempt_id);
      }
    }
    /** @type {Map<string, number>} */
    const anchors = new Map();
    for (const row of records) {
      const stamp = row.successful_request_started_at;
      if (row.event === 'result' && row.phase === 'warm' && row.ok === true && Number.isFinite(stamp)) {
        anchors.set(row.group_id, stamp);
      }
    }
    if (protectedCacheStage) {
      let previousSignature = null;
      for (let pass = 0; pass < 1_000; pass += 1) {
        if (stage === 'cache') {
          const restored = cacheJobsWithReplacements(program.cache, records, {
            replaceInterruptedGroups: options.replaceInterruptedGroups === true,
          });
          if (restored.unreplaceable.length > 0) {
            throw new Error(`interrupted non-TTL groups cannot be replaced: ${restored.unreplaceable.join(', ')}`);
          }
          if (restored.required_replacements.length > 0) {
            throw new Error(`interrupted TTL groups require --replace-interrupted-groups: ${restored.required_replacements.join(', ')}`);
          }
          jobs = restored.jobs;
        }
        for (const row of records.filter((item) => item.event === 'group_started')) {
          const member = jobs.find((job) => job.group_id === row.group_id);
          if (member && (member.group_nonce !== row.group_nonce || member.group_salt !== row.group_salt)) {
            throw new Error(`journal group identity mismatch: ${row.group_id}`);
          }
        }
        const terminal = new Set(records.flatMap((row) => ['result', 'unsupported', 'window_missed', 'interrupted_ttl_expired']
          .includes(row.event) ? [row.cell_id] : []));
        for (const probe of jobs.filter((job) => job.phase === 'probe')) {
          if (terminal.has(probe.cell_id)) continue;
          const anchor = anchors.get(probe.group_id);
          const warm = records.find((row) => row.event === 'result' && row.cell_id === probe.warm_cell_id);
          if (anchor != null && clock() > anchor + probe.delay_ms + GAP_GRACE_MS) {
            appendEvent({
              event: 'interrupted_ttl_expired', wave: WAVE, protocol: PROTOCOL, stage,
              cell_id: probe.cell_id, group_id: probe.group_id, origin_group_id: probe.origin_group_id,
              warm_cell_id: probe.warm_cell_id, reason: 'stale_resume', at: clock(),
            });
          } else if (warm && warm.ok !== true
            && !records.some((row) => row.event === 'interrupted_group' && row.group_id === probe.group_id)) {
            appendEvent({
              event: 'interrupted_group', wave: WAVE, protocol: PROTOCOL, stage,
              cell_id: probe.cell_id, group_id: probe.group_id, origin_group_id: probe.origin_group_id,
              warm_cell_id: probe.warm_cell_id, reason: 'warm_incomplete', at: clock(),
            });
          }
        }
        if (stage !== 'cache' && records.some((row) => ['interrupted', 'interrupted_group', 'interrupted_ttl_expired'].includes(row.event))) {
          throw new Error('tail-cache-pilot is interrupted or expired; use a new journal directory for a fresh pilot');
        }
        const signature = jobs.map((job) => job.cell_id).sort().join('|');
        if (signature === previousSignature) break;
        previousSignature = signature;
        if (pass === 999) throw new Error('TTL replacement restoration did not reach a fixed point');
      }
    }
    const guard = new DailyBudgetGuard({ now: clock });
    loadBudgetFromJournals(guard, budgetJournalPaths(directory));
    const formatStopped = records.some((row) => row.event === 'format_stop'
      || (row.event === 'stopped' && String(row.reason ?? '').startsWith('format_')));
    if (formatStopped && options.allowFormatResume !== true) {
      throw new Error('format stop is in the journal; resume requires runLive({ allowFormatResume: true }) after the redacted diagnostic is accepted');
    }
    const imageStopped = records.find((row) => row.event === 'stopped'
      && String(row.reason ?? '').startsWith('medium_image_tokens_'));
    const invalidImage = records.find((row) => row.event === 'result'
      && mediumImageTokenFailure(row, row, row.page_count));
    if (imageStopped || invalidImage) {
      const reason = imageStopped?.reason ?? mediumImageTokenFailure(invalidImage, invalidImage, invalidImage?.page_count);
      throw new Error(`medium image token guard is unresolved: ${reason}; cell=${invalidImage?.cell_id ?? 'unknown'}`);
    }
    const done = new Set(records.flatMap((row) => {
      if (!['result', 'unsupported', 'window_missed', 'interrupted', 'interrupted_group', 'interrupted_ttl_expired'].includes(row.event)) return [];
      return [row.cell_id, row.logical_id].filter((id) => id != null);
    }));
    let pending = jobs.filter((job) => !done.has(job.cell_id));
    /** @type {Map<string, number>} */
    const observedMs = new Map();
    /** @type {{ start: number, end: number }[]} */
    const committed = [];
    const byId = new Map(jobs.map((job) => [job.cell_id, job]));
    const plannedArm = new Map();
    for (const job of jobs) {
      if (job.dispatch === false) continue;
      plannedArm.set(job.arm, (plannedArm.get(job.arm) ?? 0) + 1);
    }
    const durationOf = (job) => observedMs.get(job.carrier) ?? job.schedule_ms ?? slotMs(job.carrier === 'pdf' ? 'text' : job.carrier);
    for (const job of pending) {
      if (job.phase !== 'probe') continue;
      const anchor = anchors.get(job.group_id);
      if (anchor == null) continue;
      committed.push({ start: anchor + job.delay_ms, end: anchor + job.delay_ms + durationOf(job) });
    }
    let lastStart = clock() - 8_000;
    let stopped = null;
    for (let step = 0; step < 100_000 && pending.length > 0 && !stopped; step += 1) {
      const decision = chooseNext({
        pending,
        anchors,
        now: clock(),
        lastStart,
        committed,
        durationOf,
        byId,
      });
      if (decision.type === 'wait') {
        const orphan = pending.find((item) => item.phase === 'probe'
          && !anchors.has(item.group_id)
          && !pending.some((candidate) => candidate.cell_id === item.warm_cell_id));
        if (orphan) {
          appendEvent({
            event: protectedCacheStage ? 'interrupted_group' : 'window_missed',
            wave: WAVE,
            protocol: PROTOCOL,
            stage,
            cell_id: orphan.cell_id,
            group_id: orphan.group_id,
            origin_group_id: orphan.origin_group_id,
            reason: records.some((row) => row.cell_id === orphan.warm_cell_id) ? 'warm_incomplete' : 'missing_warm',
            at: clock(),
          });
          pending = pending.filter((item) => item.cell_id !== orphan.cell_id);
          if (protectedCacheStage) stopped = `interrupted_group:${orphan.group_id}`;
          continue;
        }
        await sleep(decision.ms);
        continue;
      }
      if (decision.type === 'miss') {
        appendEvent({
          event: protectedCacheStage ? 'interrupted_ttl_expired' : 'window_missed',
          wave: WAVE,
          protocol: PROTOCOL,
          stage,
          cell_id: decision.job.cell_id,
          group_id: decision.job.group_id,
          origin_group_id: decision.job.origin_group_id,
          reason: decision.reason ?? 'stale_resume',
          at: clock(),
        });
        pending = pending.filter((job) => job.cell_id !== decision.job.cell_id);
        if (protectedCacheStage) stopped = `interrupted_ttl_expired:${decision.job.group_id}`;
        continue;
      }
      const job = decision.job;
      if (job.dispatch === false || job.support === 'unsupported') {
        appendEvent({
          event: 'unsupported',
          wave: WAVE,
          protocol: PROTOCOL,
          stage,
          cell_id: job.cell_id,
          arm: job.arm,
          suite: job.suite,
          reason: 'bm25_no_positive_score',
          at: clock(),
        });
        pending = pending.filter((item) => item.cell_id !== job.cell_id);
        continue;
      }
      const hold = job.planning_usd ?? directUsd(textTokens(job.prefix_chars ?? job.question.length));
      if (stage === 'pilot' || stage === 'pilot-recheck' || stage === 'tail-cache-pilot') {
        const spent = journal.readAll().filter((row) => row.event === 'result' || row.event === 'interrupted')
          .reduce((sum, row) => sum + (row.observed_usd ?? row.estimated_usd ?? row.held_usd ?? 0), 0);
        if (spent + hold > PILOT_CAP_USD) {
          stopped = 'pilot_cap';
          break;
        }
      }
      assertBudget(guard, hold);
      const prepared = await prepareCall(job, renderCache);
      if (protectedCacheStage && job.phase === 'warm'
        && !records.some((row) => row.event === 'group_started' && row.group_id === job.group_id)) {
        appendEvent({
          event: 'group_started', wave: WAVE, protocol: PROTOCOL, stage,
          group_id: job.group_id, group_nonce: job.group_nonce, group_salt: job.group_salt,
          origin_group_id: job.origin_group_id, replacement_of: job.replacement_of,
          group_generation: job.group_generation, canonical: job.canonical !== false,
          warm_cell_id: job.cell_id, probe_cell_id: job.probe_cell_id,
          delay_ms: job.delay_ms, prefix_seed: job.prefix_seed, at: clock(),
        });
      }
      const attemptId = `${job.cell_id}.attempt.1`;
      if (protectedCacheStage) {
        appendEvent({
          event: 'attempt_started', wave: WAVE, protocol: PROTOCOL, stage,
          attempt_id: attemptId, cell_id: job.cell_id, group_id: job.group_id,
          origin_group_id: job.origin_group_id, group_nonce: job.group_nonce,
          planning_hold_usd: hold, at: clock(),
        });
      }
      lastStart = clock();
      const stamps = [];
      const fetchImpl = async (url, init) => {
        if (init?.method === 'POST') stamps.push(clock());
        const base = options.fetchImpl ?? globalThis.fetch;
        return base(url, init);
      };
      const promptTokens = job.planning_prompt_tokens ?? textTokens(prepared.messages.reduce((n, turn) => n + turn.content.length, 0));
      const promptCharsEstimate = Math.ceil(promptTokens * PACING_CHARS_PER_TOKEN);
      const dispatch = job.route === 'openrouter'
        ? await dispatchOpenRouter({
          model: MODELS.hydrogen,
          effort: 'low',
          serviceTier: 'flex',
          messages: prepared.messages,
          responseFormat: OPENROUTER_FORMAT,
          promptCharsEstimate,
          maxTokens: 10_000,
          fetchImpl,
          envPath: options.envPath,
          syntheticConfirmed: true,
        })
        : await dispatchDirectGoogle({
          model: MODELS.hydrogen,
          systemInstruction: prepared.system,
          contents: prepared.contents,
          responseSchema: ANSWER_SCHEMA,
          promptCharsEstimate,
          thinkingLevel: 'LOW',
          maxOutputTokens: 10_000,
          fetchImpl,
          envPath: options.envPath,
          apiKey: credentials.apiKey,
          syntheticConfirmed: true,
        });
      const warm = records.find((row) => row.cell_id === job.warm_cell_id && row.event === 'result');
      const logical = prepared.contents ? logicalPrefixSha(prepared.system, prepared.contents)
        : prepared.messages ? sharedLogicalPrefixSha256(prepared.messages) : null;
      const ackText = prepared.contents?.[1]?.parts?.map((part) => part.text ?? '').join('') ?? '';
      const equalPrefix = job.phase === 'probe' && warm ? logical === warm.logical_prefix_sha256 : null;
      const httpOk = dispatch.http_status >= 200 && dispatch.http_status < 300 && dispatch.ok === true;
      const successfulAt = httpOk ? (stamps.at(-1) ?? null) : null;
      // * Partial replacement is only the post-ACK suffix. Pre-ACK media stays inside the shared hash.
      const suffixReplaced = job.series === 'partial' && equalPrefix === true && ackText === ACK
        && job.suffix_sha256 && warm?.suffix_sha256 && job.suffix_sha256 !== warm.suffix_sha256
        && job.retained_sha256 === warm.retained_sha256;
      const locus = suffixReplaced ? 'post_ack' : null;
      const completedAt = clock();
      const row = appendEvent(resultRow(dispatch, job, hold, {
        attempt_id: protectedCacheStage ? attemptId : null,
        group_nonce: job.group_nonce ?? null,
        group_salt: job.group_salt ?? null,
        origin_group_id: job.origin_group_id ?? job.group_id,
        replacement_of: job.replacement_of ?? null,
        group_generation: job.group_generation ?? 0,
        canonical: job.canonical !== false,
        first_request_started_at: stamps[0] ?? null,
        final_request_started_at: stamps.at(-1) ?? null,
        successful_request_started_at: successfulAt,
        request_started_at: successfulAt,
        completed_at: completedAt,
        warm_completed_at: job.phase === 'warm' ? completedAt : warm?.completed_at ?? null,
        logical_prefix_sha256: logical,
        prefix_sha256: prepared.prefixText ? sha256Text(prepared.prefixText) : null,
        prefix_bytes: prepared.prefixText ? Buffer.byteLength(prepared.prefixText) : null,
        prefix_chars: job.prefix_chars ?? null,
        prefix_seed: job.prefix_seed ?? null,
        equal_prefix: equalPrefix,
        mutation_locus: locus,
        planned_gap_ms: job.delay_ms ?? 0,
        warm_cell_id: job.warm_cell_id ?? null,
        bm25_scores: job.bm25 ? job.bm25.map((hit) => hit.score) : null,
        fact_page: job.fact_page ?? null,
        page_count: prepared.pageCount ?? job.page_count ?? null,
        legibility: prepared.legibility ?? null,
        text_sha256: prepared.textSha256 ?? null,
        retained_sha256: job.retained_sha256 ?? null,
        retained_chars: job.retained_chars ?? null,
        suffix_sha256: job.suffix_sha256 ?? null,
        suffix_chars: job.suffix_chars ?? null,
        suffix_role: job.suffix_role ?? null,
        question_sha256: sha256Text(job.question),
      }), credentials.extraSecrets);
      book(guard, row);
      if (successfulAt != null) observedMs.set(job.carrier, Math.max(8_000, completedAt - successfulAt));
      if (job.phase === 'warm' && successfulAt != null) {
        anchors.set(job.group_id, successfulAt);
        const probe = byId.get(job.probe_cell_id);
        if (probe) committed.push({ start: successfulAt + job.delay_ms, end: successfulAt + job.delay_ms + durationOf(probe) });
      }
      pending = pending.filter((item) => item.cell_id !== job.cell_id);
      const status = row.http_status;
      const imageFailure = mediumImageTokenFailure(job, dispatch, prepared.pageCount);
      const format = armFormat(records, job.arm, plannedArm.get(job.arm) ?? 1);
      if (row.invalid_format === true) {
        console.log(`format arm=${format.arm} n=${format.n} invalid=${format.invalid} rate=${format.rate} cell=${row.cell_id} http=${row.http_status}`);
      } else {
        console.log(`${stage} ${row.cell_id} http ${row.http_status} exact ${row.exact}`);
      }
      if (imageFailure) stopped = imageFailure;
      else if (status === 400 || status === 401 || status === 402 || status === 403 || row.should_stop_batch === true && status !== 429) {
        // * 429 is retried inside the client. A final 429 still stops the stage.
        stopped = `http_${status ?? 'stop'}`;
      } else if (status === 429) stopped = 'http_429';
      else if (format.stop) {
        appendEvent({
          event: 'format_stop',
          wave: WAVE,
          protocol: PROTOCOL,
          stage,
          arm: format.arm,
          n: format.n,
          invalid: format.invalid,
          rate: format.rate,
          at: clock(),
        });
        stopped = `format_${format.arm}`;
      }
    }
    if (stopped) {
      appendEvent({
        event: 'stopped', wave: WAVE, protocol: PROTOCOL, stage, reason: stopped, at: clock(),
      });
    }
    return { stage, stopped, journal: journalPath, summary: summarizeRecords(journal.readAll(), jobs) };
  });
}

/**
 * @param {object} job
 * @param {Map<string, object>} renderCache
 * @returns {Promise<object>}
 */
export async function prepareCall(job, renderCache) {
  if (job.suite === 'pilot' || job.suite === 'ttl' || job.suite === 'partial' || job.suite === 'cold_control'
    || job.suite === 'short_control' || job.suite === 'or_probe' || job.suite === 'carrier_control') {
    const built = cacheContents(job);
    if (job.carrier === 'vp8l') {
      const key = `vp8l:${sha256Text(built.prefixText)}`;
      if (!renderCache.has(key)) renderCache.set(key, await renderVp8lPages(built.prefixText, 'G3T_HOLLOW0'));
      const pages = renderCache.get(key);
      built.contents[0].parts = pages.map((page) => googleImagePart(page.bytes, 'image/webp', job.resolution));
      built.pageCount = pages.length;
    }
    if (job.route === 'openrouter') {
      built.messages = [
        { role: 'system', content: built.system },
        { role: 'user', content: built.prefixText },
        { role: 'assistant', content: ACK },
        { role: 'user', content: postAckUserText(job) },
      ];
    }
    return built;
  }
  if (job.suite === 'pdf') {
    const doc = PDF_CASES.find((item) => item.id === job.doc_id);
    const text = doc.lines.join('\n');
    if (job.arm === 'text') {
      return {
        system: SYSTEM,
        contents: [{ role: 'user', parts: [{ text: `${text}\n\n${doc.question}` }] }],
        textSha256: sha256Text(text),
      };
    }
    const key = `pdf:${doc.id}`;
    if (!renderCache.has(key)) {
      const native = buildNativeTextPdf(doc.lines);
      const raster = buildRasterPdf(doc.lines);
      assertMatchedPdf(native, raster, doc.lines);
      renderCache.set(key, { native, raster });
    }
    const pair = renderCache.get(key);
    const built = job.arm.startsWith('pdf_native') ? pair.native : pair.raster;
    return {
      system: SYSTEM,
      contents: [{
        role: 'user',
        parts: [googlePdfPart(built.bytes, job.resolution), { text: doc.question }],
      }],
      textSha256: built.textSha256,
    };
  }
  if (job.suite === 'medium') {
    if (job.arm === 'no_context') {
      return { system: SYSTEM, contents: [{ role: 'user', parts: [{ text: job.question }] }] };
    }
    const source = mediumCases().find((item) => item.fixture_id === job.group_id);
    const prompt = mediumPromptText(job, source);
    if (job.carrier !== 'vp8l') {
      return { system: SYSTEM, contents: [{ role: 'user', parts: [{ text: prompt }] }] };
    }
    const key = `${job.geometry}:${sha256Text(source.source)}`;
    if (!renderCache.has(key)) renderCache.set(key, await renderVp8lPages(source.source, job.geometry));
    const pages = renderCache.get(key);
    const parts = pages.map((page) => googleImagePart(page.bytes, 'image/webp', job.resolution));
    parts.push({ text: prompt });
    return { system: SYSTEM, contents: [{ role: 'user', parts }], pageCount: pages.length };
  }
  const source = job.case_ref;
  const rendered = [];
  for (const text of source.page_texts) {
    const key = `${source.geometry}:${sha256Text(text)}`;
    if (!renderCache.has(key)) renderCache.set(key, await renderVp8lPages(text, source.geometry));
    const pages = renderCache.get(key);
    if (pages.length !== 1) throw new Error(`ultra ${source.id} source spans ${pages.length} pages`);
    rendered.push(pages[0]);
  }
  let parts;
  /** @type {object} */
  let legibility;
  if (job.arm === 'high_pages') {
    parts = rendered.map((page) => googleImagePart(page.bytes, 'image/webp', job.resolution));
    legibility = {
      scale: 1, crop: false, gap_px: 0,
      page_px: rendered.map((page) => ({ width: page.width, height: page.height })),
    };
  } else {
    const stacked = stackPages(rendered);
    const encoded = await encodePagesParallel('webplossless', [stacked]);
    const bytes = Buffer.from(encoded[0].bytes);
    if (bytes.toString('ascii', 12, 16) !== 'VP8L') throw new Error('ultra sheet is not VP8L');
    parts = [googleImagePart(bytes, 'image/webp', job.resolution)];
    legibility = {
      scale: stacked.scale,
      crop: stacked.crop,
      gap_px: stacked.gap_px,
      sheet_px: { width: stacked.width, height: stacked.height },
      page_px: rendered.map((page) => ({ width: page.width, height: page.height })),
    };
  }
  parts.push({ text: job.question });
  return {
    system: SYSTEM,
    contents: [{ role: 'user', parts }],
    pageCount: job.arm === 'high_pages' ? rendered.length : 1,
    legibility,
  };
}

/**
 * Proves Direct serialization without a journal or a live key.
 * @returns {Promise<void>}
 */
export async function dryRunSamples() {
  if (existsSync(ABSENT_ENV)) throw new Error('dry-run refused because the absent-env path exists');
  const exact = gradeAnswer({ ok: true, value: { answer: '1870' } }, '1870');
  const neighbor = gradeAnswer({ ok: true, value: { answer: '18700' } }, '1870');
  const shaped = gradeAnswer({ ok: true, value: { answer: 1870 } }, '1870');
  if (exact.exact !== true || neighbor.exact !== false || shaped.schema_invalid !== true || shaped.scored !== false) {
    throw new Error('answer grading is not a normalized exact match');
  }
  const pair = buildCacheJobs().filter((job) => job.group_id === 'w2a.partial.text');
  const warmJob = pair.find((job) => job.phase === 'warm');
  const probeJob = pair.find((job) => job.phase === 'probe');
  const warmBody = cacheContents(warmJob);
  const probeBody = cacheContents(probeJob);
  const warmTail = warmBody.contents[2].parts[0].text;
  const probeTail = probeBody.contents[2].parts[0].text;
  if (JSON.stringify(warmBody.contents[0]) !== JSON.stringify(probeBody.contents[0])
    || JSON.stringify(warmBody.contents[1]) !== JSON.stringify(probeBody.contents[1])
    || warmTail === probeTail || warmTail.length !== probeTail.length
    || !warmTail.startsWith(warmJob.post_ack_retained) || !probeTail.startsWith(warmJob.post_ack_retained)
    || warmJob.question !== probeJob.question) {
    throw new Error('partial pair changes the pre-ACK prefix or only the question');
  }
  const vp8lJob = buildCacheJobs().find((job) => job.series === 'ttl' && job.carrier === 'vp8l');
  if (vp8lJob.resolution !== VP8L_CACHE_RESOLUTION) throw new Error('VP8L cache detail is not the historical high setting');
  const pilot = buildPilotJobs().find((job) => job.phase === 'warm');
  const built = cacheContents(pilot);
  /** @type {object|null} */
  let seen = null;
  let requestBytes = 0;
  const fetchImpl = async (_url, init) => {
    requestBytes = Buffer.byteLength(init.body);
    seen = JSON.parse(init.body);
    return new Response(JSON.stringify({
      candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: '{"answer":""}' }] } }],
      usageMetadata: {
        promptTokenCount: 1200,
        candidatesTokenCount: 4,
        thoughtsTokenCount: 1,
        cachedContentTokenCount: 0,
        promptTokensDetails: [
          { modality: 'TEXT', tokenCount: 800 },
          { modality: 'DOCUMENT', tokenCount: 400 },
        ],
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const serialize = (prepared) => dispatchDirectGoogle({
    model: MODELS.hydrogen,
    systemInstruction: prepared.system,
    contents: prepared.contents,
    responseSchema: ANSWER_SCHEMA,
    thinkingLevel: 'LOW',
    maxOutputTokens: 10_000,
    fetchImpl,
    envPath: ABSENT_ENV,
    apiKey: 'dry-run-placeholder',
    syntheticConfirmed: true,
    pacing: { enabled: false },
  });
  const dispatch = await serialize(built);
  const roles = seen?.contents?.map((turn) => turn.role).join(',');
  if (roles !== 'user,model,user' || seen.generationConfig.thinkingConfig.thinkingLevel !== 'LOW'
    || seen.generationConfig.maxOutputTokens !== 10_000 || dispatch.usage.document_tokens !== 400
    || dispatch.usage.image_tokens !== null) {
    throw new Error('dry-run Direct sample did not keep the Google contract');
  }
  const renderCache = new Map();
  for (const jobs of [pdfCells(), ultraCells()]) {
    let largest = 0;
    for (const job of jobs) {
      requestBytes = 0;
      const sample = await serialize(await prepareCall(job, renderCache));
      if (!sample.ok || !requestBytes) throw new Error(`dry-run request failed for ${job.cell_id}`);
      if (job.carrier === 'pdf') {
        const part = seen.contents[0].parts[0];
        if (part.inlineData?.mimeType !== 'application/pdf' || part.mediaResolution?.level !== job.resolution
          || (auditPdf(Buffer.from(part.inlineData.data, 'base64')).textOperators > 0) !== job.arm.startsWith('pdf_native')) {
          throw new Error(`dry-run PDF part differs from planned arm ${job.arm}`);
        }
      }
      largest = Math.max(largest, requestBytes);
    }
    console.log(`dry_payload ${jobs[0].suite} requests ${jobs.length} max_json_bytes ${largest}`);
  }
  const pages = await renderVp8lPages('Проверка lossless.', 'G3T_HOLLOW0');
  const image = googleImagePart(pages[0].bytes, 'image/webp', 'MEDIA_RESOLUTION_MEDIUM');
  if (pages[0].bytes.toString('ascii', 12, 16) !== 'VP8L' || image.mediaResolution.level !== 'MEDIA_RESOLUTION_MEDIUM') {
    throw new Error('dry-run raster is not VP8L at medium resolution');
  }
}

/**
 * @param {string[]} argv
 * @returns {Promise<void>}
 */
export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.mode === 'help') {
    console.log(helpText());
    return;
  }
  if (args.mode === 'plan' || args.mode === 'dry-run') {
    const program = await buildProgram(args.reps);
    console.log(formatPlan(program));
    if (args.mode === 'dry-run') await dryRunSamples();
    return;
  }
  if (args.mode === 'report') {
    const path = join(args.directory, JOURNALS[args.stage]);
    if (!existsSync(path)) {
      console.log(`${JOURNALS[args.stage]} NOT_MEASURED`);
      return;
    }
    const program = await buildProgram(args.reps);
    const rows = createJournal(path).readAll();
    const jobs = jobsFor(program, args.stage);
    const gate = ['pilot', 'pilot-recheck', 'tail-cache-pilot'].includes(args.stage) ? pilotGate(rows, jobs) : null;
    const includePilot = !['medium', 'ultra', 'pdf'].includes(args.stage);
    const candidates = includePilot ? pilotCandidates(args.directory) : [];
    const tailCandidate = args.stage === 'cache' ? tailPilotCandidate(args.directory) : null;
    const tailAdmissionValid = args.stage === 'cache' && tailCandidate?.gate.pass && rows.some((row) => row.event === 'cache_admission'
      && row.pilot_latest_at === tailCandidate.at && row.pilot_protocol_sha256 === tailCandidate.protocol_sha256);
    const selected = args.stage === 'cache' ? (tailAdmissionValid ? tailCandidate : null) : choosePilotGate(candidates);
    const summary = summarizeRecords(rows, jobs, { routeCanCache: args.stage === 'cache' && selected != null });
    console.log(JSON.stringify({
      stage: args.stage,
      ...(includePilot ? {
        pass: gate?.pass ?? selected?.gate.pass ?? false,
        reasons: gate?.reasons ?? selected?.gate.reasons ?? (args.stage === 'cache'
          ? [...(tailCandidate?.gate.reasons ?? ['missing_tail_cache_pilot']), ...(!tailAdmissionValid ? ['cache_admission_missing_or_mismatch'] : [])]
          : candidates.flatMap((item) => item.gate.reasons)),
        delta_prompt_tokens: gate?.pair?.delta_prompt_tokens ?? selected?.gate.pair?.delta_prompt_tokens ?? null,
        actual_gap_ms: gate?.pair?.actual_gap_ms ?? selected?.gate.pair?.actual_gap_ms ?? null,
        cache_outcome: gate?.pair?.cache_outcome ?? selected?.gate.pair?.cache_outcome ?? null,
        cold: gate?.cold ?? selected?.gate.cold ?? null,
        selected_pilot: args.stage === 'cache' ? selected?.stage ?? null : args.stage,
      } : {}),
      status: summary.status,
      results: summary.results,
      comparable: summary.comparable,
      hits: summary.hits,
      ttl_misses: summary.ttl_misses,
      inconclusive: summary.inconclusive,
      late_attempts: summary.late_attempts,
      uncomparable: summary.uncomparable,
      quality: summary.quality,
      controls: summary.controls,
    }));
    return;
  }
  const outcome = await runLive({
    stage: args.stage,
    directory: args.directory,
    envPath: args.envPath,
    reps: args.reps,
    replaceInterruptedGroups: args.replaceInterruptedGroups,
  });
  console.log(JSON.stringify({ stage: outcome.stage, stopped: outcome.stopped, journal: outcome.journal }));
}

/**
 * @returns {boolean}
 */
function isDirectCli() {
  const entry = process.argv[1];
  if (typeof entry !== 'string' || entry.length === 0) return false;
  const here = fileURLToPath(import.meta.url);
  const absolute = entry.startsWith('\\\\') || /^[a-zA-Z]:[\\/]/u.test(entry) ? entry : join(process.cwd(), entry);
  return here.replace(/\\/gu, '/').toLowerCase() === absolute.replace(/\\/gu, '/').toLowerCase();
}

if (isDirectCli()) {
  main().catch((error) => {
    console.error(scrubDiagnosticText(error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  });
}
