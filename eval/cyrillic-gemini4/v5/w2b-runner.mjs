/** Shared V5-W2B CLI, accounting, and live execution over the v5 clients. */

import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DailyBudgetGuard, DEFAULT_MAX_TOKENS, DEFAULT_SERVICE_TIER, estimateDirectCostUsd } from './budget-v5.mjs';
import {
  buildJsonSchemaResponseFormat, dispatchDirectGoogle, dispatchOpenRouter, estimateOpenRouterCostUsd,
  loadResearchEnv, MODELS, PACING_CHARS_PER_TOKEN, receiptUsage,
} from './client-v5.mjs';
import { extractErrorDiagnostics, redactSecrets } from './diagnostics.mjs';
import { assertBudget, createJournal, loadBudgetFromJournals, makeResultRecord, withJournalLock } from './journal-v5.mjs';
import { parseModelJson } from './json-parse.mjs';

const directoryDefault = fileURLToPath(new URL('.', import.meta.url));
const stopStatuses = new Set([400, 401, 402, 403, 429]);
const segment = /^[a-z0-9][a-z0-9_-]*$/u;
const protocolTextExtensions = new Set(['.mjs', '.js', '.py', '.yaml', '.yml']);
const protocolUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const runnerProtocolSources = [
  import.meta.url, './client-v5.mjs', './journal-v5.mjs', './budget-v5.mjs', './diagnostics.mjs',
  './json-parse.mjs', '../v3/openrouter-v3.mjs', '../openrouter-client.mjs',
].map((source) => new URL(source, import.meta.url));
export const PILOT_CAP_USD = 0.20;
export const PILOT_REQUIRED_ABOVE_USD = 0.50;
export const CPU_USD_PER_HOUR = 0.05;

export function strictObject(properties) {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
}

export function parseW2bArgs(argv, stages) {
  let mode;
  let stage;
  let resume = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (['--plan', '--dry-run', '--live'].includes(arg) && mode === undefined) mode = arg.slice(2);
    else if (arg === '--stage' && stage === undefined) stage = argv[++index] ?? '';
    else if (arg === '--resume' && !resume) resume = true;
    else throw new Error(`Unexpected or duplicate argument: ${arg}`);
  }
  if (mode === undefined || !stages.includes(stage) || (resume && mode !== 'live')) {
    throw new Error(`Usage: --plan|--dry-run|--live --stage ${stages.join('|')} [--resume (live only)]`);
  }
  return { mode, stage, resume };
}

export function fingerprint(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function studyProtocolFingerprint(sources) {
  return fingerprint([...runnerProtocolSources, ...sources].map((source) => {
    const path = fileURLToPath(source);
    const bytes = readFileSync(path);
    const content = protocolTextExtensions.has(extname(path).toLowerCase())
      ? protocolUtf8.decode(bytes).replaceAll('\r\n', '\n') : bytes;
    return createHash('sha256').update(content).digest('hex');
  }));
}

function studyManifest(config) {
  const protocol_sha256 = studyProtocolFingerprint(config.protocolSources ?? []);
  const sha256 = fingerprint({ protocol_sha256, preparation: config.prepare.toString().replaceAll('\r\n', '\n'), wave: config.wave,
    version: config.version, stage: config.stage, cells: config.cells, fixtures: config.identity,
    pilot: config.pilot, seriesPlanningUsd: config.seriesPlanningUsd });
  return { protocol_sha256, sha256 };
}

function price(model, route, prompt, completion, cached = 0, tier = route === 'openrouter' ? DEFAULT_SERVICE_TIER : 'default') {
  return estimateDirectCostUsd({ model, tier, promptTokens: prompt, cachedTokens: cached, outputTokens: completion });
}

export function planningPrice(promptTokens, { model = MODELS.hydrogen, route = 'openrouter', outputTokens = 120 } = {}) {
  return price(model, route, promptTokens, outputTokens);
}

export function planW2b({ wave, journalStem, stage, cells, pilot = null, seriesPlanningUsd = 0 }) {
  if (!segment.test(journalStem) || !journalStem.startsWith('raw-w2b-') || !segment.test(stage)) {
    throw new Error('W2B stage and journal stem must use canonical names');
  }
  const ids = new Set();
  for (const cell of cells) {
    if (!cell.cell_id || !cell.arm || !cell.cluster || !cell.pair_id || !cell.leg || ids.has(cell.cell_id)
      || !Number.isFinite(cell.planning_usd) || cell.planning_usd < 0
      || !Number.isSafeInteger(cell.planning_prompt_tokens) || cell.planning_prompt_tokens < 0) {
      throw new Error(`Invalid or duplicate plan cell: ${cell.cell_id}`);
    }
    ids.add(cell.cell_id);
  }
  const planningUsd = cells.reduce((sum, cell) => sum + cell.planning_usd, 0);
  return {
    wave, stage, journal: `${journalStem}-${stage}.jsonl`, max_tokens: DEFAULT_MAX_TOKENS,
    openrouter_tier: DEFAULT_SERVICE_TIER, max_logical_calls: cells.length,
    unconditional_calls: cells.filter((cell) => !cell.conditional_on).length,
    planning_usd: Number(planningUsd.toFixed(9)),
    pilot_required: pilot === null && Math.max(planningUsd, seriesPlanningUsd) > PILOT_REQUIRED_ABOVE_USD,
    ...(pilot ? { cache_pilot: { max_actual_calls: pilot.maxCalls, spend_cap_usd: PILOT_CAP_USD,
      fallback_stage: pilot.fallbackStage ?? null, recheck_of: pilot.recheckOf ?? null } } : {}),
    cells,
  };
}

function isAmount(value) {
  return Number.isFinite(value) && value >= 0;
}

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

export function callCostUsd(row) {
  return (row.api_total_usd ?? row.observed_usd ?? row.estimated_usd ?? row.held_usd ?? 0) + (row.cpu_usd ?? 0);
}

function budgetPaths(directory) {
  return readdirSync(directory).filter((name) => /^raw-.*\.jsonl$/u.test(name) && !name.includes('discarded'))
    .sort().map((name) => join(directory, name));
}

function ledgerOf(path) {
  return {
    readAll: createJournal(path).readAll,
    append(row) {
      const stamped = { at: Date.now(), ...row };
      appendFileSync(path, `${JSON.stringify(stamped)}\n`, { encoding: 'utf8', flush: true });
      return stamped;
    },
  };
}

function declaration(cell) {
  return { cell_id: cell.cell_id, arm: cell.arm, cluster: cell.cluster, pair_id: cell.pair_id, leg: cell.leg };
}

function spend(row) {
  return row.observed_usd ?? row.estimated_usd ?? row.held_usd ?? 0;
}

function cellBilling(charges) {
  const total = charges.reduce((sum, row) => sum + spend(row), 0);
  return { api_total_usd: total, attempts_spend_usd: total,
    attempts_count_billed: charges.filter((row) => isAmount(row.observed_usd) || row.estimated_usd > 0).length,
    billing_unknown: charges.some((row) => row.billing_unknown === true) };
}

/** Totals durable wire charges and preparation CPU, including unfinished cells. */
export function ledgerCostUsd(rows) {
  return rows.reduce((sum, row) => sum + spend(row)
    + (['attempt_started', 'skipped'].includes(row.event) ? row.cpu_usd ?? 0 : 0), 0);
}

function billingFlag(response, payload) {
  const flags = [payload?.error?.metadata?.billed, payload?.billed,
    ...['x-openrouter-billed', 'x-billed', 'x-request-billed'].map((header) => response.headers.get(header))];
  if (flags.some((flag) => /^(?:true|1|yes)$/iu.test(flag))) return true;
  if (flags.some((flag) => /^(?:false|0|no)$/iu.test(flag))) return false;
  return null;
}

function attemptPrice(response, payload, route, model, hold) {
  const billed = billingFlag(response, payload);
  if (route === 'openrouter' && isAmount(payload?.usage?.cost)) return { observed_usd: payload.usage.cost,
    ...(billed === false && payload.usage.cost === 0 ? { explicitly_unbilled: true } : {}) };
  if (billed === false) return { estimated_usd: 0, explicitly_unbilled: true };
  if (route === 'openrouter') {
    const usage = payload?.usage;
    const prompt = usage?.prompt_tokens ?? usage?.input_tokens;
    const completion = usage?.completion_tokens ?? usage?.output_tokens;
    if (isCount(prompt) && isCount(completion)) {
      const cached = usage.cached_tokens ?? usage.prompt_tokens_details?.cached_tokens;
      const tier = payload.service_tier === 'flex' ? 'flex' : 'default';
      return { estimated_usd: estimateOpenRouterCostUsd({ model, serviceTier: tier, usage: {
        prompt_tokens: prompt, completion_tokens: completion,
        cached_tokens: isCount(cached) && cached <= prompt ? cached : 0,
      } }) };
    }
  } else {
    const usage = payload?.usageMetadata;
    const prompt = usage?.promptTokenCount;
    const output = usage?.candidatesTokenCount;
    const thoughts = usage?.thoughtsTokenCount ?? 0;
    const cached = usage?.cachedContentTokenCount ?? 0;
    if (isCount(prompt) && isCount(output) && isCount(thoughts) && isCount(cached) && cached <= prompt) {
      return { estimated_usd: price(model, route, prompt, output + thoughts, cached) };
    }
  }
  return { held_usd: hold, billing_unknown: true };
}

function wireUrl(url, init, route) {
  if (init?.method !== 'POST') return false;
  const { pathname } = new URL(url);
  return route === 'openrouter' ? pathname.endsWith('/chat/completions') : pathname.endsWith(':generateContent');
}

function httpSecrets(init, secrets) {
  const headers = new Headers(init?.headers);
  return [...secrets, headers.get('x-goog-api-key'), headers.get('authorization')?.replace(/^Bearer\s+/iu, '')]
    .filter((secret) => typeof secret === 'string' && secret.length >= 6);
}

function prepareDispatch(request) {
  const { route = 'openrouter', model = MODELS.hydrogen, effort = 'low', promptTokens, schema, schemaName = 'w2b_output' } = request;
  if (!isCount(promptTokens) || schema?.type !== 'object' || typeof request.grade !== 'function') {
    throw new Error('W2B request requires a prompt estimate, object schema and grade function');
  }
  const common = { model, promptCharsEstimate: Math.ceil(promptTokens * PACING_CHARS_PER_TOKEN), syntheticConfirmed: true };
  if (route === 'openrouter') return { dispatch: dispatchOpenRouter, route, model, body: {
    ...common, messages: request.messages, effort, serviceTier: DEFAULT_SERVICE_TIER,
    maxTokens: DEFAULT_MAX_TOKENS, responseFormat: buildJsonSchemaResponseFormat(schemaName, schema),
    ...(request.tools === undefined ? {} : { tools: request.tools }),
    ...(request.toolChoice === undefined ? {} : { toolChoice: request.toolChoice }),
    ...(request.gradeTool ? { expectToolCalls: true, ablation: true, responseFormat: null } : {}),
  } };
  if (route === 'direct-google') return { dispatch: dispatchDirectGoogle, route, model, body: {
    ...common, systemInstruction: request.systemInstruction, ...(request.contents === undefined
      ? { parts: request.parts } : { contents: request.contents }),
    thinkingLevel: effort.toUpperCase(), maxOutputTokens: DEFAULT_MAX_TOKENS, responseSchema: request.googleSchema ?? schema,
  } };
  throw new RangeError(`unknown W2B route: ${route}`);
}

export function readExecution(records) {
  const done = new Map();
  const attempts = new Map();
  const responses = new Map();
  const settled = new Set();
  const recovery = new Map();
  const counts = new Map();
  for (const row of records) {
    if (row.event === 'attempt_started') {
      if (attempts.has(row.attempt_id)) throw new Error(`Duplicate attempt: ${row.attempt_id}`);
      attempts.set(row.attempt_id, row);
      counts.set(row.cell_id, Math.max(counts.get(row.cell_id) ?? 0, row.attempt_number));
    }
    if (row.event === 'attempt_response') responses.set(row.attempt_id, row);
    if (row.event === 'attempt_charge' || (row.event === 'result' && row.attempt_id)) {
      if (settled.has(row.attempt_id)) throw new Error(`Duplicate attempt charge: ${row.attempt_id}`);
      settled.add(row.attempt_id);
    }
    if (row.event === 'result' || row.event === 'skipped' || row.event === 'abandoned') {
      if (done.has(row.cell_id)) throw new Error(`Duplicate completed cell: ${row.cell_id}`);
      done.set(row.cell_id, row);
    }
    if (row.event === 'recovery') {
      const start = attempts.get(row.attempt_id);
      if (!start || done.has(start.cell_id) || settled.has(row.attempt_id) || recovery.has(row.attempt_id)
        || typeof row.evidence !== 'string' || !row.evidence.trim()
        || !['not_sent', 'abandon'].includes(row.resolution)
        || stopStatuses.has(responses.get(row.attempt_id)?.http_status)
        || (row.resolution === 'not_sent' && responses.has(row.attempt_id))) {
        throw new Error(`Invalid recovery record: ${row.attempt_id}`);
      }
      recovery.set(row.attempt_id, row.resolution);
    }
  }
  return { done, attempts, responses, settled, recovery, counts };
}

export function knownSum(values) {
  return values.every(Number.isFinite) ? values.reduce((a, b) => a + b, 0) : null;
}

// * Each start owns one physical attempt. The final result may refine its receipt after cost recovery.
export function projectW2bCells(cells, rows, state = readExecution(rows)) {
  const grouped = Map.groupBy(rows, (r) => r.cell_id ?? state.attempts.get(r.attempt_id)?.cell_id);
  const charges = new Map(rows.filter((r) => ['attempt_charge', 'result'].includes(r.event)).map((r) => [r.attempt_id, r]));
  return cells.map((job) => {
    const records = grouped.get(job.cell_id) ?? [];
    const end = state.done.get(job.cell_id);
    const starts = records.filter((r) => r.event === 'attempt_started');
    const attempts = starts.filter((s) => state.recovery.get(s.attempt_id) !== 'not_sent').map((s) => {
      const receipt = state.responses.get(s.attempt_id);
      const charge = charges.get(s.attempt_id);
      const bill = charge ?? receipt?.billing ?? {};
      const observed = bill.observed_usd, estimated = bill.estimated_usd;
      const unbilled = !(observed > 0 || estimated > 0)
        && (bill.explicitly_unbilled === true || receipt?.billing?.explicitly_unbilled === true);
      const unknown = !Number.isFinite(observed) && !Number.isFinite(estimated) && !unbilled;
      const diagnostic = receipt?.error_diagnostics;
      const unsupported = receipt?.http_status >= 400 && /unsupported|not supported|does not support/iu.test(
        [diagnostic?.error_code, diagnostic?.error_type, diagnostic?.error_message].join(' '));
      return { id: s.attempt_id, route: s.route, model: s.model, observed, estimated, unbilled, unknown, unsupported,
        held: unknown ? bill.held_usd ?? s.hold_usd : null, unresolved: !state.settled.has(s.attempt_id),
        api: unknown ? null : observed ?? estimated ?? 0, usage: charge?.usage ?? receipt?.usage,
        api_ms: receipt?.api_ms, status: receipt?.http_status,
        resolution: s.requested_resolution ?? end?.requested_resolution, pages: s.page_count ?? end?.page_count };
    });
    const prep = records.filter((r) => r.event === 'skipped' || (r.event === 'attempt_started' && r.cpu_usd != null)
      || (r.event === 'stopped' && r.attempt_id == null && r.cpu_usd != null));

    const terminal = Boolean(end);
    const measured = attempts.length > 0 || end?.event === 'skipped';
    const wall = end?.event === 'skipped' ? end.preprocess_wall_ms
      : end?.event === 'result' && (end.attempts_this_run ?? end.attempts) === starts.length ? end.cell_wall_ms : null;
    return { job, end, attempts, prep, terminal, measured, wall, not_sent: starts.length - attempts.length,
      transportErrors: records.filter((r) => r.event === 'attempt_error' && state.recovery.get(r.attempt_id) !== 'not_sent').length,
      stopReasons: records.filter((r) => r.event === 'stopped').map((r) => r.reason),
      cpu: knownSum(prep.map((r) => r.cpu_usd)), api: knownSum(attempts.map((a) => a.api)) };
  });
}

function unresolvedAttempt({ attempts, responses, settled, recovery, done }) {
  return [...attempts].find(([id, start]) => {
    if (recovery.get(id) === 'not_sent') return false;
    if (recovery.get(id) === 'abandon') return !settled.has(id) || !done.has(start.cell_id);
    return !responses.has(id) || !settled.has(id);
  })?.[0];
}

function assertNoUnresolved(state, path) {
  const id = unresolvedAttempt(state);
  if (id !== undefined) {
    if (stopStatuses.has(state.responses.get(id)?.http_status)) {
      throw new Error(`Unsettled HTTP stop receipt for ${id} in ${path}. Resume its stage to book the receipt before starting another.`);
    }
    throw new Error(`Unresolved request ${id} in ${path}. After checking provider usage, append a JSONL recovery row with event "recovery", attempt_id, evidence, and resolution "abandon". Use "not_sent" only with proof of no dispatch and no stored response or result. Resume this stage before starting another.`);
  }
}

function replay(records, cells, journal, path) {
  const state = readExecution(records);
  const { done, attempts, responses, settled, recovery, counts } = state;
  const byCell = new Map(cells.map((cell) => [cell.cell_id, cell]));
  for (const id of [...done.keys(), ...counts.keys()]) {
    if (!byCell.has(id)) throw new Error(`Journal references an unknown cell: ${id}`);
  }
  // * Finish a receipt-backed HTTP stop if the process exited between its durable appends.
  const stoppedIds = new Set(records.filter((row) => row.event === 'stopped').map((row) => row.attempt_id));
  for (const [id, receipt] of responses) {
    const start = attempts.get(id);
    if (!start || !stopStatuses.has(receipt.http_status) || done.has(start.cell_id) || recovery.has(id)
      || start.attempt_number !== counts.get(start.cell_id) || stoppedIds.has(id)) continue;
    if (!settled.has(id)) {
      journal.append({ event: 'attempt_charge', ...declaration(start), attempt_id: id, at: start.at, ...receipt.billing });
      settled.add(id);
    }
    journal.append({ event: 'stopped', ...declaration(start), reason: `http_${receipt.http_status}`,
      attempt_id: id, http_status: receipt.http_status, error_diagnostics: receipt.error_diagnostics });
  }
  for (const [id, resolution] of recovery) {
    if (resolution !== 'abandon') continue;
    const start = attempts.get(id);
    const billing = responses.get(id)?.billing ?? { held_usd: start.hold_usd, billing_unknown: true };
    if (!settled.has(id)) {
      journal.append({ event: 'attempt_charge', ...declaration(start), attempt_id: id, at: start.at, ...billing });
      settled.add(id);
    }
    if (!done.has(start.cell_id)) {
      const charges = journal.readAll().filter((row) => row.event === 'attempt_charge' && row.cell_id === start.cell_id);
      const cpuUsd = [...attempts.values()].filter((row) => row.cell_id === start.cell_id)
        .reduce((sum, row) => sum + (row.cpu_usd ?? 0), 0);
      const archived = journal.append({ event: 'abandoned', ...declaration(start), attempt_id: id,
        ok: false, exact_itt: false, attempts: counts.get(start.cell_id), ...cellBilling(charges), cpu_usd: cpuUsd });
      done.set(start.cell_id, archived);
    }
  }
  assertNoUnresolved(state, path);
  return { done, counts };
}

function pilotRows(config, directory, stage) {
  const path = join(directory, `${config.pilotJournalStem ?? config.journalStem}-${stage}.jsonl`);
  return createJournal(path).readAll();
}

function checkPilot(config, directory) {
  return (config.pilotStages ?? []).some((stage) => {
    return config.pilotPass?.(pilotRows(config, directory, stage), stage) === true;
  });
}

function pilotInterrupted(rows) {
  return rows.some((row) => row.event === 'abandoned' || (row.event === 'stopped'
    && (row.attempt_id != null || ['invalid_format_rate', 'prompt_token_budget_exceeded', 'pilot_attempt_or_spend_limit'].includes(row.reason))));
}

function assertPilotRecheck(config, directory, protocol) {
  const prior = config.pilot?.recheckOf;
  if (!prior) return;
  const rows = pilotRows(config, directory, prior);
  const recorded = rows.filter((row) => row.event === 'result').length === config.pilot.maxCalls
    || pilotInterrupted(rows);
  if (rows[0]?.protocol_sha256 !== protocol || !recorded || config.pilotPass?.(rows, prior)) {
    throw new Error(`${config.stage} requires a recorded, unsuccessful ${prior} under this study protocol`);
  }
}

function parserRate(records, arm) {
  const accepted = records.filter((row) => row.event === 'result' && row.arm === arm && !row.transport_error && !row.tool_turn);
  const invalid = accepted.filter((row) => row.invalid_format).length;
  return { invalid, accepted: accepted.length, rate: accepted.length === 0 ? 0 : invalid / accepted.length };
}

function stop(journal, common, reason, details = {}) {
  journal.append({ event: 'stopped', ...common, reason, ...details });
  throw new Error(`STOP ${reason}${common.cell_id ? ` (${common.cell_id})` : ''}. Inspect the journal before resuming.`);
}

async function runCell(request, cell, state) {
  const { journal, guard, config, plan, directory, fetchBase, secrets, options, preparedCpu } = state;
  const { dispatch, route, model, body } = prepareDispatch(request);
  const common = declaration(cell);
  const started = performance.now();
  const currentRows = journal.readAll();
  let attemptNumber = state.counts.get(cell.cell_id) ?? 0;
  let attemptedInRun = 0;
  let last;
  let veto;
  let providerMs = currentRows.filter((row) => row.event === 'attempt_response' && row.cell_id === cell.cell_id)
    .reduce((sum, row) => sum + row.api_ms, 0);
  const priorCharges = currentRows.filter((row) => row.event === 'attempt_charge' && row.cell_id === cell.cell_id);
  const hold = price(model, route, request.promptUpperBound ?? request.promptTokens, DEFAULT_MAX_TOKENS);
  const pricedUpper = planningPrice(request.promptTokens, { model, route });
  const requestSha = fingerprint(body);
  if (currentRows.some((row) => row.event === 'attempt_started' && row.cell_id === cell.cell_id && row.request_sha256 !== requestSha)) {
    throw new Error(`Cannot resume ${cell.cell_id}: prepared request differs from the recorded attempt`);
  }

  function settleReceipt() {
    if (last.charged) return;
    const charge = journal.append({ event: 'attempt_charge', ...common, attempt_id: last.id, at: last.at, ...last.billing });
    priorCharges.push(charge);
    last.charged = true;
  }

  const journaledFetch = async (url, init) => {
    if (!wireUrl(url, init, route)) return fetchBase(url, init);
    if (veto) throw new Error('W2B dispatch declined before HTTP');
    try {
      if (last) {
        if (!last.billing) throw new Error('unresolved_attempt');
        settleReceipt();
      }
      loadBudgetFromJournals(guard, budgetPaths(directory));
      assertBudget(guard, pricedUpper);
      const ledger = journal.readAll();
      const previousUsd = ledgerCostUsd(ledger);
      if (config.pilot !== null && config.pilot !== undefined) {
        const { attempts, recovery } = readExecution(ledger);
        const dispatched = [...attempts.values()].filter((row) => recovery.get(row.attempt_id) !== 'not_sent');
        if (dispatched.length >= config.pilot.maxCalls || dispatched.some((row) => row.cell_id === cell.cell_id)
          || previousUsd + hold + preparedCpu.usd > PILOT_CAP_USD) throw new Error('pilot_attempt_or_spend_limit');
      } else if (!state.pilotPassed && (plan.pilot_required || previousUsd + pricedUpper > PILOT_REQUIRED_ABOVE_USD)) {
        throw new Error('passing_cache_pilot_required');
      }
    } catch (error) {
      veto = redactSecrets(error.message, secrets);
      throw new Error('W2B dispatch declined before HTTP');
    }

    const id = `${cell.cell_id}:${++attemptNumber}`;
    attemptedInRun += 1;
    const at = Date.now();
    const scrub = httpSecrets(init, secrets);
    const attemptStart = performance.now();
    journal.append({ event: 'attempt_started', ...common, attempt_id: id, attempt_number: attemptNumber,
      ...(request.metrics?.tool_results ? { tool_source: request.metrics.tool_source, tool_results: request.metrics.tool_results } : {}),
      requested_resolution: request.metrics?.requested_resolution, page_count: request.metrics?.page_count,
      at, hold_usd: hold, route, model, request_sha256: requestSha,
      ...(attemptedInRun === 1 ? { ...preparedCpu.fields, cpu_usd: preparedCpu.usd } : {}) });
    last = { id, at };
    try {
      const response = await fetchBase(url, init);
      let payload = null;
      let rawEnvelope = null;
      try {
        rawEnvelope = await response.clone().text();
        payload = JSON.parse(rawEnvelope);
      } catch {
        // * This parser reads the HTTP envelope. Model text always goes through parseModelJson.
      }
      const diagnostics = extractErrorDiagnostics(response,
        payload ?? { error: { message: 'invalid or empty provider response envelope', metadata: { raw: rawEnvelope } } },
        { extraSecrets: scrub });
      const billing = attemptPrice(response, payload, route, model, hold);
      const apiMs = performance.now() - attemptStart;
      providerMs += apiMs;
      const gen = route === 'direct-google' ? payload?.responseId : payload?.id;
      const generation_id = typeof gen === 'string' ? redactSecrets(gen, scrub) : null;
      const native = request.gradeTool && payload?.choices?.[0]?.message;
      const assistant_json = native ? redactSecrets(JSON.stringify(native), scrub) : null;
      const assistant_sha256 = native && assistant_json === JSON.stringify(native) ? fingerprint(native) : null;
      journal.append({ event: 'attempt_response', ...common, attempt_id: id, http_status: response.status,
        generation_id, ...(native ? { assistant_json, assistant_sha256 } : {}), usage: receiptUsage(route, payload),
        api_ms: apiMs, billing, error_diagnostics: diagnostics });
      last = { id, at, billing, diagnostics, status: response.status, generation_id, assistant_json, assistant_sha256 };
      return response;
    } catch (error) {
      const diagnostics = extractErrorDiagnostics(null, { error: { message: error.message } }, { extraSecrets: scrub });
      last.diagnostics = diagnostics;
      journal.append({ event: 'attempt_error', ...common, attempt_id: id, error_diagnostics: diagnostics });
      throw new Error(diagnostics.error_message ?? 'provider transport failed');
    }
  };

  const pacing = options.fetchImpl ? { enabled: false, maxRetries: options.maxRetries } : {};
  if (config.pilot) pacing.maxRetries = 0;
  const outcome = await dispatch({ ...body, fetchImpl: journaledFetch, envPath: options.envPath,
    ...(route === 'direct-google' ? { apiKey: options.apiKey } : {}),
    pacing,
  });
  if (last && !last.billing) stop(journal, common, 'unknown_request_outcome', {
    attempt_id: last.id, error_diagnostics: last.diagnostics ?? outcome.diagnostics, ...outcome.audit,
  });
  if (veto || !last) stop(journal, common, veto ?? 'no_recorded_dispatch', { attempt_id: last?.id ?? null,
    ...(!last ? { ...preparedCpu.fields, cpu_usd: preparedCpu.usd } : {}),
    http_status: last?.status ?? null, error_diagnostics: last?.diagnostics ?? outcome.diagnostics, ...outcome.audit });
  if (stopStatuses.has(last.status) || outcome.should_stop_batch) {
    settleReceipt();
    stop(journal, common, `http_${last.status}`, { attempt_id: last.id, http_status: last.status, generation_id: last.generation_id,
      error_diagnostics: last.diagnostics, raw_provider_error: last.diagnostics.raw_provider_error ?? outcome.raw_provider_error,
      error_message: outcome.error_message, usage: outcome.usage, retry_history: outcome.retry_history, ...outcome.audit });
  }
  const parsed = parseModelJson(outcome.audit?.raw_answer);
  const replayable = outcome.assistant_replayable === true && last.assistant_json === outcome.assistant_json;
  const schemaGrade = request.gradeTool ? request.gradeTool({ ...outcome, assistant_replayable: replayable })
    : request.grade(parsed.ok ? parsed.value : null);
  const grade = outcome.ok ? schemaGrade : request.grade(null);
  const metered = Number.isSafeInteger(outcome.usage?.prompt_tokens) ? outcome.usage.prompt_tokens : null;
  const overPromptLimit = request.maxPromptTokens !== undefined && metered !== null && metered > request.maxPromptTokens;
  const missingPromptUsage = request.maxPromptTokens !== undefined && outcome.ok && metered === null;
  const attempt = last.billing;
  let billed = attempt;
  if (isAmount(outcome.observed_usd)) billed = { observed_usd: outcome.observed_usd,
    explicitly_unbilled: attempt.explicitly_unbilled === true && outcome.observed_usd === 0 };
  else if (isAmount(outcome.estimated_usd) && !isAmount(attempt.observed_usd) && !isAmount(attempt.estimated_usd)) {
    billed = { estimated_usd: outcome.estimated_usd };
  }
  const base = makeResultRecord({ ...outcome, ...common, wave: config.wave, at: last.at,
    attempts: 1, attempts_spend_usd: 0, observed_usd: billed.observed_usd ?? null,
    estimated_usd: billed.estimated_usd ?? null, estimatedHoldUsd: billed.held_usd });
  const cpuTotal = currentRows.filter((row) => row.event === 'attempt_started' && row.cell_id === cell.cell_id)
    .reduce((sum, row) => sum + (row.cpu_usd ?? 0), preparedCpu.usd);
  const result = journal.append({ ...base, ...common, stage: config.stage, attempt_id: last.id, request_sha256: requestSha,
    planning_prompt_tokens: request.promptTokens, billing_prompt_token_upper_bound: request.promptUpperBound ?? null, ...request.metrics,
    ...preparedCpu.fields, cpu_usd: cpuTotal, attempts: attemptNumber, ...cellBilling([...priorCharges, billed]),
    api_attempt_wall_ms: providerMs, attempts_this_run: attemptedInRun,
    cell_wall_ms: performance.now() - started + preparedCpu.fields.preprocess_wall_ms,
    error_diagnostics: outcome.diagnostics ?? last.diagnostics, schema_valid: schemaGrade.valid,
    generation_id: last.generation_id, explicitly_unbilled: billed.explicitly_unbilled === true,
    ...(request.toolChoice === undefined ? {} : { returned_model: outcome.returned_model,
      returned_service_tier: outcome.returned_service_tier, provider: outcome.provider, finish_reason: outcome.finish_reason }),
    ...(request.gradeTool ? { tool_turn: true, schema_valid: null, assistant_json: last.assistant_json,
      assistant_replayable: replayable, assistant_sha256: replayable ? last.assistant_sha256 : null } : {}),
    invalid_format: !request.gradeTool && !base.transport_error && (!parsed.ok || !schemaGrade.valid),
    exact_itt: outcome.ok && grade.valid && grade.exact && !overPromptLimit && !missingPromptUsage,
    grade, prompt_budget_exceeded: overPromptLimit,
  });
  if (grade.stopReason) stop(journal, common, grade.stopReason);
  if (overPromptLimit) stop(journal, common, 'prompt_token_budget_exceeded', { prompt_tokens: metered, limit: request.maxPromptTokens });
  if (missingPromptUsage) stop(journal, common, 'prompt_token_usage_missing', { limit: request.maxPromptTokens });
  if (result.invalid_format) {
    const format = parserRate(journal.readAll(), cell.arm);
    if (format.rate > 0.05) stop(journal, common, 'invalid_format_rate', { format });
  }
  return result;
}

function verifyRequest(request, config, cell) {
  if (request.skip !== undefined) return;
  const { model, route } = prepareDispatch(request);
  if (config.pilot && (!isCount(request.promptUpperBound)
    || price(model, route, request.promptUpperBound, DEFAULT_MAX_TOKENS) >= PILOT_CAP_USD)) {
    throw new Error('pilot requires a conservative prompt bound within its spend limit');
  }
  if (request.maxPromptTokens !== undefined && (!isCount(request.maxPromptTokens) || request.promptTokens > request.maxPromptTokens)) {
    throw new Error(`Prompt budget did not fit at ${cell.cell_id}`);
  }
}

/**
 * Executes one stage. Only live mode reads credentials or opens a file for writing.
 * A stage supplies { wave, version, journalStem, stage, cells, identity, protocolSources, prepare }.
 * prepare(cell, completedById) returns { skip }, or { route, model, effort, schema,
 * schemaName, messages, promptTokens, grade, metrics } for OpenRouter. Direct uses
 * systemInstruction and either parts or contents in place of messages.
 * grade(value) accepts null on a failed response and returns { valid, exact, ...metrics }.
 * Optional config fields are { seriesPlanningUsd, pilot, pilotStages, pilotJournalStem,
 * pilotPass, summarize }. fetchImpl injects the wire transport for offline contract tests.
 * identity fingerprints fixture data. protocolSources lists file URLs for the stage's request and grading code.
 */
export async function runW2b(config, options) {
  const { mode, resume = false, directory = directoryDefault } = options;
  const manifest = studyManifest(config);
  const plan = { ...planW2b(config), manifest_sha256: manifest.sha256, protocol_sha256: manifest.protocol_sha256 };
  if (!['plan', 'dry-run', 'live'].includes(mode) || (resume && mode !== 'live')) throw new Error('Invalid W2B execution mode');
  if (config.pilot && (![2, 3].includes(config.pilot.maxCalls) || config.cells.length > config.pilot.maxCalls)) {
    throw new Error('A pilot must plan at most three calls');
  }
  if (mode === 'plan') return plan;
  if (mode === 'dry-run') {
    const prepared = [];
    for (const cell of config.cells) {
      const request = await config.prepare(cell, new Map(), { mode });
      verifyRequest(request, config, cell);
      if (request.skip !== undefined) throw new Error(`Dry-run could not build conditional leg ${cell.cell_id}`);
      prepared.push({ ...cell, ...request.metrics, prompt_tokens_estimate: request.promptTokens,
        billing_prompt_token_upper_bound: request.promptUpperBound ?? null,
        request_sha256: fingerprint(prepareDispatch(request).body) });
    }
    return { ...plan, cells: prepared };
  }

  const path = join(directory, plan.journal);
  return withJournalLock(join(directory, '.w2b-live'), () => withJournalLock(path, async () => {
    const journal = ledgerOf(path);
    const records = journal.readAll();
    if (existsSync(path) && !resume) throw new Error(`Journal exists: ${plan.journal}. Use --resume to continue it.`);
    if (resume && (records[0]?.event !== 'manifest' || records[0]?.sha256 !== manifest.sha256
      || records[0]?.protocol_sha256 !== manifest.protocol_sha256)) {
      throw new Error(`Cannot resume ${plan.journal}: missing or changed study manifest`);
    }
    const { done, counts } = replay(records, config.cells, journal, path);
    if (done.size !== config.cells.length) {
      if (resume && config.pilot && pilotInterrupted(journal.readAll())) {
        throw new Error(`Failed pilot ${config.stage}. ${config.pilot.fallbackStage ? `Use the explicit ${config.pilot.fallbackStage} stage.` : 'Pilot recheck exhausted.'}`);
      }
      if (!resume) assertPilotRecheck(config, directory, manifest.protocol_sha256);
      const budgetFiles = budgetPaths(directory);
      for (const other of budgetFiles) {
        if (other !== path && /[\\/]raw-w2b-/u.test(other)) assertNoUnresolved(readExecution(createJournal(other).readAll()), other);
      }
      const pilotPassed = !config.pilot && checkPilot(config, directory);
      if (plan.pilot_required && !pilotPassed) {
        throw new Error(`A passing cache pilot is required for ${config.stage}. Pilot stages: ${(config.pilotStages ?? []).join(', ')}`);
      }
      const guard = new DailyBudgetGuard();
      loadBudgetFromJournals(guard, budgetFiles);
      const auth = loadResearchEnv(options.envPath);
      const secrets = [auth.OPENROUTER_KEY, auth.GEMINI_API_KEY, options.apiKey].filter(Boolean);
      if (!resume) journal.append({ event: 'manifest', wave: config.wave, stage: config.stage, ...manifest });
      const fetchBase = options.fetchImpl ?? globalThis.fetch;
      for (const cell of config.cells) {
        if (done.has(cell.cell_id)) continue;
        const wallAt = performance.now();
        const cpuAt = process.cpuUsage();
        const request = await config.prepare(cell, done);
        verifyRequest(request, config, cell);
        const cpu = process.cpuUsage(cpuAt);
        const wall = performance.now() - wallAt;
        const cpuMs = (cpu.user + cpu.system) / 1000;
        const fields = { preprocess_cpu_ms: cpuMs, preprocess_wall_ms: wall,
          cpu_billable_ms: request.externalCpu ? Math.max(wall, cpuMs) : cpuMs, cpu_rate_usd_per_hour: CPU_USD_PER_HOUR };
        const preparedCpu = { fields, usd: fields.cpu_billable_ms * CPU_USD_PER_HOUR / 3_600_000 };
        if (request.skip !== undefined) {
          done.set(cell.cell_id, journal.append({ event: 'skipped', ...declaration(cell), stage: config.stage,
            reason: request.skip, ...fields, cpu_usd: preparedCpu.usd }));
          continue;
        }
        const row = await runCell(request, cell, { journal, guard, config, plan, directory, counts,
          fetchBase, secrets, options, preparedCpu, pilotPassed });
        done.set(cell.cell_id, row);
      }
    }
    const rows = journal.readAll();
    return { ...plan, completed_cells: done.size, budget_scope: 'UTC v5 journals',
      summary: config.summarize?.(rows) ?? null };
  }));
}
