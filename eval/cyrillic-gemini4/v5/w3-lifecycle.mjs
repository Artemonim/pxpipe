/**
 * @fileoverview V5-W3.2 lifecycle runner. Offline modes are credential- and
 * network-free. Live mode is serial, SEC5-only, cap-4 outer-retry, budgeted,
 * append-only, and protected by route-specific first-pair circuit breakers.
 */

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  DEFAULT_MAX_TOKENS,
  DailyBudgetGuard,
  estimateDirectCostUsd,
} from './budget-v5.mjs';
import { dispatchDirectGoogle, dispatchOpenRouter } from './client-v5.mjs';
import { buildSyntheticAuditRecord } from './diagnostics.mjs';
import {
  assertBudget,
  createJournal,
  loadBudgetFromJournals,
  makeResultRecord,
} from './journal-v5.mjs';
import { scrubDiagnosticText } from './w3-pii.mjs';
import {
  MAX_W3_ATTEMPTS_PER_LEG,
  RETRY_POLICY_VERSION,
  assertLiveCredentialsForRoute,
  classifyW3Attempt,
  computeResumeRetryDelayMs,
  inspectResumeState,
  listBudgetJournalPaths,
  retryDelayMs,
  scrubRecordForJournal,
  withW3StageLock,
} from './w3-security.mjs';
import {
  EXPECTED_STAGE_CALLS,
  LONGMEM_ARMS,
  MEDIUM_CLEARANCE_STATUS,
  MEDIUM_PAGE_IMAGE_TOKENS_ALLOWED,
  PATCH_COUNTS,
  QUERY_SELECTOR_VERSION,
  STAGES,
  STAGE_JOURNALS,
  SUPERSEDED_JOURNALS,
  TURN_COUNTS,
  WAVE,
  XBIND_ANSWER_ARMS,
  buildFullLifecyclePlan,
  buildLifecycleStagePlan,
  gradeLifecycleCell,
  prepareLifecyclePayload,
  selectQueryAware,
  sha256Hex,
  validatePreparedLifecyclePayload,
} from './w3-lifecycle-fixtures.mjs';

export const HERE_DIR = dirname(fileURLToPath(import.meta.url));
export { STAGES, STAGE_JOURNALS, WAVE } from './w3-lifecycle-fixtures.mjs';
export const MAX_OUTPUT_TOKENS = DEFAULT_MAX_TOKENS;
export const RETRY_CAP = MAX_W3_ATTEMPTS_PER_LEG;

export function buildStagePlan(stage) {
  return buildLifecycleStagePlan(stage);
}

export function buildFullW3Plan() {
  return buildFullLifecyclePlan();
}

export function gradeCellByStage(stage, parsedOrRaw, cell, dispatchMeta = {}) {
  if (cell?.stage !== stage) throw new Error(`Cell stage mismatch: ${cell?.stage} vs ${stage}`);
  return gradeLifecycleCell(parsedOrRaw, cell, dispatchMeta);
}

function sameArray(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function assertXbindDry(stage, cells, metadata) {
  const groups = new Map();
  for (const cell of cells) {
    const key = `${cell.cluster_id}:${cell.detail}`;
    const group = groups.get(key) ?? [];
    group.push(cell);
    groups.set(key, group);
    const prepared = metadata.get(cell.cell_id);
    if (cell.scenario.source_sha256 && prepared.raster_source_sha256 !== cell.scenario.source_sha256) {
      throw new Error(`Raster/source mismatch in ${cell.cell_id}`);
    }
    if (cell.scenario.selected) {
      const selected = selectQueryAware(cell.scenario.source, cell.scenario.question);
      if (!sameArray(selected.map((item) => item.id), prepared.selected_ids)) throw new Error(`Selector drift in ${cell.cell_id}`);
      const provenance = prepared.selector_provenance;
      if (provenance?.version !== QUERY_SELECTOR_VERSION || provenance.uses_gold !== false
        || !sameArray(provenance.inputs, ['source', 'question'])) throw new Error(`Gold-derived selector risk in ${cell.cell_id}`);
    }
  }
  if (groups.size !== 30) throw new Error(`${stage} must have 15 clusters x 2 details`);
  const expectedArms = stage === 'xbind-answer' ? XBIND_ANSWER_ARMS : ['no_fs', 'full_fs', 'similar_entity_fs'];
  for (const [key, group] of groups) {
    if (group.length !== expectedArms.length || !sameArray([...group.map((cell) => cell.arm)].sort(), [...expectedArms].sort())) {
      throw new Error(`${stage} arm matrix mismatch at ${key}`);
    }
    const rasterShas = new Set(group.map((cell) => metadata.get(cell.cell_id).raster_sha256));
    const sourceShas = new Set(group.map((cell) => cell.scenario.source_sha256));
    const questionShas = new Set(group.map((cell) => metadata.get(cell.cell_id).question_sha256));
    if (rasterShas.size !== 1 || sourceShas.size !== 1 || questionShas.size !== 1) {
      throw new Error(`Non-identical raster/source/question inside ${key}`);
    }
  }
}

function assertLongmemDry(cells) {
  for (let index = 0; index < 6; index += 1) {
    const chatId = `chat-${String(index + 1).padStart(2, '0')}`;
    const own = cells.filter((cell) => cell.chat_id === chatId);
    if (own.length !== 30) throw new Error(`Longmem ${chatId} has ${own.length}/30 cells`);
    const first = own[0].scenario;
    if (first.turn_count !== TURN_COUNTS[index] || first.turns.length !== TURN_COUNTS[index]) {
      throw new Error(`Longmem ${chatId} turn count drift`);
    }
    const checkpoints = new Set(own.map((cell) => cell.scenario.checkpoint));
    const deletionProbes = new Set(own.filter((cell) => cell.scenario.deletion_probe).map((cell) => cell.scenario.checkpoint));
    if (checkpoints.size !== 10 || deletionProbes.size < 3) throw new Error(`Longmem ${chatId} checkpoint/deletion probe drift`);
    if (!own.some((cell) => cell.scenario.checkpoint < first.compaction_turn)
      || !own.some((cell) => cell.scenario.checkpoint > first.compaction_turn)
      || !own.some((cell) => cell.scenario.checkpoint >= 20)) throw new Error(`Longmem ${chatId} is not stratified`);
    if (!sameArray([...new Set(own.map((cell) => cell.arm))].sort(), [...LONGMEM_ARMS].sort())) throw new Error(`Longmem ${chatId} arms drift`);
  }
}

function assertRerenderDry(cells, metadata) {
  for (let chat = 0; chat < 6; chat += 1) {
    for (const patchCount of PATCH_COUNTS) {
      const own = cells.filter((cell) => cell.chat_id === `chat-${String(chat + 1).padStart(2, '0')}` && cell.scenario.patch_count === patchCount);
      if (own.length !== 2) throw new Error(`Rerender pair missing for chat ${chat + 1}, patches ${patchCount}`);
      const stale = own.find((cell) => cell.arm === 'stale_vp8l_text_patches');
      const fresh = own.find((cell) => cell.arm === 'fully_rerendered_vp8l');
      const staleMeta = metadata.get(stale.cell_id);
      const freshMeta = metadata.get(fresh.cell_id);
      if (!staleMeta.stale_sha256 || !freshMeta.fresh_sha256 || staleMeta.stale_sha256 === freshMeta.fresh_sha256) {
        throw new Error(`Stale/fresh SHA must differ for ${stale.cell_id}`);
      }
      if (staleMeta.raster_source_sha256 !== sha256Hex(stale.scenario.old_source)
        || freshMeta.raster_source_sha256 !== sha256Hex(fresh.scenario.fresh_source)) {
        throw new Error(`Stale arm was silently rerendered for ${stale.cell_id}`);
      }
      const ops = new Set(stale.scenario.patches.map((patch) => patch.op));
      if (stale.scenario.patches.length !== patchCount || stale.scenario.patches.some((patch) => !patch.mutation_valid)
        || !ops.has('set') || !ops.has('remove') || !ops.has('insert')) throw new Error(`Rerender patches are padding/no-ops for ${stale.cell_id}`);
    }
  }
}

function assertCalibrationDry(cells) {
  if (cells.length !== 24) throw new Error('Calibration must contain 24 calls');
  for (const arm of ['vp8l_only', 'vp8l_flat_fsv3']) {
    const own = cells.filter((cell) => cell.arm === arm);
    if (own.length !== 12) throw new Error(`Calibration ${arm} must contain 12 calls`);
    for (const [kind, count] of [['answerable_positive', 4], ['occluded_canary', 4], ['unanswerable_confident_wrong', 4]]) {
      if (own.filter((cell) => cell.scenario.case_kind === kind).length !== count) throw new Error(`Calibration ${arm}/${kind} must contain ${count}`);
    }
  }
}

/** Renders and validates the full matrix without credentials, journals, or network. */
export async function runDryRun(stageOrAll = null) {
  const targetStages = stageOrAll ? [stageOrAll] : [...STAGES];
  const renderCache = new Map();
  const stageResults = {};
  let totalMedia = 0;
  for (const stage of targetStages) {
    const plan = buildStagePlan(stage);
    const metadata = new Map();
    let auxTokens = 0;
    for (const cell of plan.cells) {
      const prepared = await prepareLifecyclePayload(cell, renderCache);
      validatePreparedLifecyclePayload(cell, prepared);
      auxTokens += prepared.aux_tokens;
      totalMedia += prepared.media_meta.length;
      metadata.set(cell.cell_id, {
        media_meta: prepared.media_meta,
        raster_sha256: prepared.raster_sha256,
        raster_source_sha256: prepared.raster_source_sha256,
        stale_sha256: prepared.stale_sha256,
        fresh_sha256: prepared.fresh_sha256,
        question_sha256: prepared.question_sha256,
        selected_ids: prepared.selected_ids,
        selector_provenance: prepared.selector_provenance,
        context_audit: prepared.context_audit,
        actual_tool_invocation: prepared.actual_tool_invocation,
      });
    }
    if (stage === 'xbind-answer' || stage === 'xbind-unanswerable') assertXbindDry(stage, plan.cells, metadata);
    if (stage === 'longmem') assertLongmemDry(plan.cells);
    if (stage === 'rerender') assertRerenderDry(plan.cells, metadata);
    if (stage === 'calibration') assertCalibrationDry(plan.cells);
    if (stage === 'unfinished-tool') {
      if (plan.cells.some((cell) => cell.scenario.tool_result_present !== false || cell.scenario.actual_tool_invocation !== false
        || cell.scenario.pending_call_ids.length !== 1 || metadata.get(cell.cell_id).actual_tool_invocation !== false)) {
        throw new Error('Unfinished-tool stage contains a tool result or real action');
      }
    }
    stageResults[stage] = {
      status: 'VALID',
      planned_calls: plan.planned_calls,
      expected_calls: EXPECTED_STAGE_CALLS[stage],
      route_counts: plan.route_counts,
      protocol_sha256: plan.protocol_sha256,
      rendered_media_parts: plan.cells.reduce((sum, cell) => sum + metadata.get(cell.cell_id).media_meta.length, 0),
      aux_tokens: auxTokens,
      checks: {
        unified_confidence_abstention_schema: true,
        vp8l_fourcc_and_sha: true,
        medium_diagnostic_only: true,
        no_gold_derived_selectors: true,
        no_real_actions: true,
        ...(stage === 'xbind-answer' || stage === 'xbind-unanswerable' ? { identical_raster_per_cluster_detail: true } : {}),
        ...(stage === 'longmem' ? { exact_turn_counts_and_stratified_deletion_probes: true } : {}),
        ...(stage === 'rerender' ? { real_mutations_and_distinct_stale_fresh_sha: true } : {}),
        ...(stage === 'unfinished-tool' ? { structured_pending_call_schema: true } : {}),
      },
    };
  }
  const full = buildFullW3Plan();
  return {
    wave: WAVE,
    mode: 'dry-run',
    status: 'VALID',
    network_calls: 0,
    env_read: false,
    journals_written: false,
    rendered_media_parts: totalMedia,
    medium_clearance_status: MEDIUM_CLEARANCE_STATUS,
    direct_medium_calls: full.route_totals['direct-google'],
    openrouter_low_calls: full.route_totals.openrouter,
    stages: stageResults,
  };
}

function plannedGuardCeiling(cell) {
  return estimateDirectCostUsd({
    model: cell.model,
    tier: cell.route === 'direct-google' ? 'default' : cell.service_tier,
    promptTokens: cell.est_prompt_tokens,
    cachedTokens: 0,
    outputTokens: DEFAULT_MAX_TOKENS,
  });
}

function finiteNonnegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function usageProtocolFailures(cell, dispatch, prepared) {
  const status = dispatch?.http_status;
  if (!Number.isInteger(status) || status < 200 || status >= 300) return [];
  const failures = [];
  const usage = dispatch.usage;
  if (!finiteNonnegative(usage?.prompt_tokens) || usage.prompt_tokens <= 0) failures.push('missing_or_invalid_prompt_tokens');
  if (!finiteNonnegative(usage?.completion_tokens) && !finiteNonnegative(usage?.reasoning_tokens)) failures.push('missing_output_token_evidence');
  // * OpenRouter Hydrogen may omit IMAGE modality detail; prompt/output usage and observed cost are sufficient.
  // * Only Direct medium has the deterministic 528-token/page billing contract enforced below.
  if (cell.route === 'direct-google') {
    const onePage = prepared.media_meta.length === 1;
    if (!onePage) failures.push(`first_medium_requires_one_page_actual_${prepared.media_meta.length}`);
    const allowed = prepared.allowed_medium_image_tokens ?? MEDIUM_PAGE_IMAGE_TOKENS_ALLOWED;
    if (onePage && !allowed.includes(usage?.image_tokens)) {
      failures.push(`medium_image_tokens_expected_${prepared.expected_medium_image_tokens}_actual_${String(usage?.image_tokens)}`);
    }
    if (finiteNonnegative(usage?.prompt_tokens) && usage.prompt_tokens < usage?.image_tokens) {
      failures.push('prompt_tokens_smaller_than_medium_image_tokens');
    }
  }
  return failures;
}

/** Exported for independent protocol-gate verification; it never dispatches. */
export function validateFirstPairGate(cell, row, prepared) {
  const grade = row.grade ?? gradeCellByStage(cell.stage, row.raw_answer ?? '', cell, row);
  const reasons = usageProtocolFailures(cell, row, prepared);
  if (!Number.isInteger(row.http_status) || row.http_status < 200 || row.http_status >= 300) reasons.push('first_pair_non_2xx');
  if (row.ok !== true) reasons.push('first_pair_dispatch_not_ok');
  if (grade.provider_blocked) reasons.push('first_pair_provider_blocked');
  if (grade.truncated) reasons.push('first_pair_truncated');
  if (grade.invalid_format) reasons.push('first_pair_invalid_schema');
  if (cell.route === 'openrouter' && !finiteNonnegative(row.observed_usd)) reasons.push('first_pair_observed_usd_missing');
  if (cell.route === 'direct-google' && !finiteNonnegative(row.observed_usd) && !finiteNonnegative(row.estimated_usd)) {
    reasons.push('first_pair_billing_unknown');
  }
  return {
    passed: reasons.length === 0,
    route: cell.route,
    detail: cell.detail,
    cell_id: cell.cell_id,
    reasons,
    evidence: {
      prompt_tokens: row.usage?.prompt_tokens ?? null,
      image_tokens: row.usage?.image_tokens ?? null,
      expected_medium_image_tokens: prepared.expected_medium_image_tokens,
      allowed_medium_image_tokens: prepared.allowed_medium_image_tokens ?? null,
      page_count: prepared.media_meta.length,
      observed_usd: row.observed_usd ?? null,
      estimated_usd: row.estimated_usd ?? null,
      diagnostic_only: cell.detail === 'medium',
    },
  };
}

function resolvedEstimate(dispatch, cell) {
  if (finiteNonnegative(dispatch.observed_usd) || finiteNonnegative(dispatch.estimated_usd)) return dispatch.estimated_usd ?? null;
  const promptTokens = dispatch.usage?.prompt_tokens;
  if (!finiteNonnegative(promptTokens)) return null;
  const completion = finiteNonnegative(dispatch.usage?.completion_tokens) ? dispatch.usage.completion_tokens : 0;
  const reasoning = finiteNonnegative(dispatch.usage?.reasoning_tokens) ? dispatch.usage.reasoning_tokens : 0;
  const cached = finiteNonnegative(dispatch.usage?.cached_tokens) ? Math.min(promptTokens, dispatch.usage.cached_tokens) : 0;
  try {
    return estimateDirectCostUsd({
      model: cell.model,
      tier: cell.route === 'direct-google' ? 'default' : cell.service_tier,
      promptTokens,
      cachedTokens: cached,
      outputTokens: cell.route === 'direct-google' ? completion + reasoning : completion,
    });
  } catch {
    return null;
  }
}

async function dispatchPrepared(cell, prepared, options) {
  const pacing = { ...(options.pacing ?? {}), maxRetries: 0 };
  if (cell.route === 'direct-google') {
    return dispatchDirectGoogle({
      model: cell.model,
      contents: prepared.contents,
      systemInstruction: prepared.systemInstruction,
      responseSchema: prepared.responseSchema,
      thinkingLevel: cell.effort,
      maxOutputTokens: DEFAULT_MAX_TOKENS,
      allowBlockedRefusal: true,
      promptCharsEstimate: prepared.payload_chars,
      fetchImpl: options.fetchImpl,
      envPath: options.envPath,
      apiKey: options.apiKey,
      syntheticConfirmed: true,
      pacing,
    });
  }
  return dispatchOpenRouter({
    client: options.openRouterClient,
    model: cell.model,
    effort: cell.effort,
    serviceTier: cell.service_tier,
    messages: prepared.messages,
    responseFormat: prepared.responseFormat,
    maxTokens: DEFAULT_MAX_TOKENS,
    temperature: 0,
    allowSafetyRefusal: true,
    promptCharsEstimate: prepared.payload_chars,
    fetchImpl: options.fetchImpl,
    envPath: options.envPath,
    syntheticConfirmed: true,
    pacing,
  });
}

async function defaultSleep(ms) {
  if (ms > 0) await new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function executeLegWithRetries({
  cell, prepared, isGate = false, legResumeState, journal, ensureManifest, guard, options, nowFn, sleepFn, rngFn,
}) {
  let attemptSeq = (legResumeState?.attempts_used ?? 0) + 1;
  let previousAttempt = legResumeState?.last_attempt_id ?? null;
  let previousReason = legResumeState?.last_retry_reason ?? null;
  let stickyDuplicate = Boolean(legResumeState?.has_ambiguous_outcome || legResumeState?.has_open_attempt || legResumeState?.has_unknown_billing);
  let dispatched = 0;
  let pendingBackoff = 0;
  if (legResumeState?.attempts_used > 0 && attemptSeq <= RETRY_CAP) {
    const wait = computeResumeRetryDelayMs(legResumeState, { nowMs: nowFn(), rng: rngFn });
    if (wait > 0) {
      await sleepFn(wait);
      pendingBackoff = wait;
    }
  }

  while (attemptSeq <= RETRY_CAP) {
    // * Credential and budget preflight deliberately precedes the lazy manifest and first HTTP request.
    assertLiveCredentialsForRoute(cell.route, options);
    assertBudget(guard, plannedGuardCeiling(cell));
    ensureManifest();
    const attemptId = randomUUID();
    journal.append(scrubRecordForJournal({
      event: 'attempt_started', attempt_id: attemptId, wave: WAVE, stage: cell.stage,
      cell_id: cell.cell_id, scenario_id: cell.scenario_id, cluster_id: cell.cluster_id,
      leg_id: 'primary', attempt_sequence: attemptSeq, retry_of: previousAttempt, retry_reason: previousReason,
      arm: cell.arm, detail: cell.detail, route: cell.route, model: cell.model,
      service_tier: cell.service_tier, diagnostic_only: cell.diagnostic_only,
      raster_sha256: prepared.raster_sha256, stale_sha256: prepared.stale_sha256, fresh_sha256: prepared.fresh_sha256,
      at: nowFn(),
    }, options.extraSecrets ?? []));

    let dispatch;
    try {
      dispatch = await dispatchPrepared(cell, prepared, options);
      dispatched += 1;
    } catch (error) {
      const classifiedError = classifyW3Attempt(error, attemptSeq);
      if (classifiedError.rethrow) throw error;
      dispatched += 1;
      dispatch = {
        ok: false, http_status: null, api_ms: null, queue_wait_ms: 0, attempts: 1,
        retry_history: [], usage: null, observed_usd: null, estimated_usd: null,
        parsed: null, content: '', audit: null, diagnostics: null,
        error_message: error?.message ?? 'transport_error', raw_provider_error: null,
        prompt_block_reason: null, outcome_code: 'transport_error', finish_reason: null, native_finish_reason: null,
      };
    }

    const estimated = resolvedEstimate(dispatch, cell);
    let cls = classifyW3Attempt({ ...dispatch, estimated_usd: estimated }, attemptSeq);
    const usageFailures = usageProtocolFailures(cell, dispatch, prepared);
    if (isGate && usageFailures.length > 0) {
      cls = {
        ...cls, category: 'usage_protocol_failure', retryable: false, should_stop_batch: true,
        terminal: true, retry_exhausted: false, rethrow: false, reason: usageFailures.join(','),
      };
    }
    const rawForGrade = typeof dispatch.content === 'string' && dispatch.content.length > 0
      ? dispatch.content : (dispatch.audit?.raw_answer ?? '');
    const grade = Number.isInteger(dispatch.http_status) && dispatch.http_status >= 200 && dispatch.http_status < 300
      ? gradeCellByStage(cell.stage, rawForGrade, cell, { ...dispatch, context_audit: prepared.context_audit })
      : null;
    if (isGate && grade?.invalid_format) {
      cls = {
        ...cls, category: 'schema_protocol_failure', retryable: false, should_stop_batch: true,
        terminal: true, retry_exhausted: false, rethrow: false, reason: 'invalid_unified_schema',
      };
    }
    if (Number.isInteger(dispatch.http_status) && dispatch.http_status >= 400 && dispatch.http_status < 500
      && dispatch.http_status !== 408 && dispatch.http_status !== 429) {
      cls = { ...cls, retryable: false, should_stop_batch: true, terminal: true, reason: cls.reason || `deterministic_http_${dispatch.http_status}` };
    }

    const resultAt = nowFn();
    const retryAfter = dispatch.diagnostics?.retry_after ?? null;
    const backoffMs = cls.retryable ? retryDelayMs(cls, attemptSeq, { retryAfter, rng: rngFn, nowMs: resultAt }) : null;
    const possibleDuplicate = stickyDuplicate || cls.possible_duplicate_billing;
    stickyDuplicate = stickyDuplicate || possibleDuplicate;
    const audit = dispatch.audit?.synthetic_confirmed === true
      ? dispatch.audit
      : buildSyntheticAuditRecord({ rawAnswer: rawForGrade || null, reasoningSummary: null, syntheticConfirmed: true, extraSecrets: options.extraSecrets ?? [] });
    const base = makeResultRecord({
      wave: WAVE,
      cell_id: cell.cell_id,
      arm: cell.arm,
      at: resultAt,
      route: cell.route,
      model: cell.model,
      service_tier: cell.service_tier,
      effort: cell.effort,
      ok: Boolean(dispatch.ok),
      http_status: dispatch.http_status ?? null,
      api_ms: dispatch.api_ms ?? null,
      queue_wait_ms: (dispatch.queue_wait_ms ?? 0) + pendingBackoff,
      attempts: 1,
      retry_history: [],
      usage: dispatch.usage ?? null,
      observed_usd: dispatch.observed_usd ?? null,
      estimated_usd: estimated,
      attempts_spend_usd: dispatch.attempts_spend_usd ?? null,
      attempts_count_billed: dispatch.attempts_count_billed ?? 0,
      parsed: dispatch.parsed ?? null,
      audit,
      diagnostics: dispatch.diagnostics ?? null,
      error_message: dispatch.error_message ?? null,
      raw_provider_error: dispatch.raw_provider_error ?? null,
      prompt_block_reason: dispatch.prompt_block_reason ?? null,
      should_stop_batch: cls.should_stop_batch,
    });
    const row = scrubRecordForJournal({
      ...base,
      invalid_format: base.invalid_format || grade?.invalid_format === true,
      should_stop_batch: cls.should_stop_batch,
      stage: cell.stage,
      scenario_id: cell.scenario_id,
      cluster_id: cell.cluster_id,
      chat_id: cell.chat_id,
      detail: cell.detail,
      diagnostic_only: cell.diagnostic_only,
      medium_clearance_status: cell.detail === 'medium' ? MEDIUM_CLEARANCE_STATUS : null,
      outcome_code: dispatch.outcome_code ?? null,
      finish_reason: dispatch.finish_reason ?? null,
      native_finish_reason: dispatch.native_finish_reason ?? null,
      attempt_id: attemptId,
      leg_id: 'primary',
      attempt_sequence: attemptSeq,
      retry_of: previousAttempt,
      retry_reason: previousReason,
      retry_category: cls.category,
      retry_after: retryAfter,
      retry_backoff_scheduled_ms: backoffMs,
      retry_not_before: backoffMs == null ? null : resultAt + backoffMs,
      possible_duplicate_billing: possibleDuplicate,
      terminal_outcome: cls.terminal ? (cls.measured_2xx ? 'measured_2xx' : cls.category) : null,
      retry_exhausted: cls.retry_exhausted,
      raster_sha256: prepared.raster_sha256,
      raster_source_sha256: prepared.raster_source_sha256,
      stale_sha256: prepared.stale_sha256,
      fresh_sha256: prepared.fresh_sha256,
      aux_tokens: prepared.aux_tokens,
      total_prompt_tokens: dispatch.usage?.prompt_tokens ?? null,
      text_overhead_ceiling: prepared.text_overhead_ceiling,
      token_symmetric_visual_arm: prepared.token_symmetric_visual_arm,
      selected_ids: prepared.selected_ids,
      selector_provenance: prepared.selector_provenance,
      context_audit: prepared.context_audit,
      grade,
    }, options.extraSecrets ?? []);
    journal.append(row);
    guard.recordSpend({ observedUsd: row.observed_usd, estimatedUsd: row.estimated_usd, heldUsd: row.held_usd, at: row.at });

    if (cls.should_stop_batch) return { status: 'fatal_stop', reason: cls.reason, row, grade, dispatched };
    if (cls.measured_2xx) return { status: 'measured_2xx', row, grade, dispatched };
    if (cls.retryable) {
      journal.append(scrubRecordForJournal({
        event: 'backoff_scheduled', wave: WAVE, stage: cell.stage, cell_id: cell.cell_id,
        attempt_id: attemptId, attempt_sequence: attemptSeq, retry_category: cls.category,
        delay_ms: backoffMs ?? 0, retry_not_before: row.retry_not_before, at: nowFn(),
      }, options.extraSecrets ?? []));
      await sleepFn(backoffMs ?? 0);
      pendingBackoff = backoffMs ?? 0;
      previousAttempt = attemptId;
      previousReason = cls.reason;
      attemptSeq += 1;
      continue;
    }
    return { status: cls.retry_exhausted ? 'retry_exhausted' : 'nonretryable_failure', row, grade, dispatched };
  }
  return { status: 'retry_exhausted', row: null, grade: null, dispatched };
}

function unresolvedCircuitStop(rows) {
  return rows.find((row) => row.event === 'stopped') ?? null;
}

export async function runLiveStage(stage, options = {}) {
  const plan = buildStagePlan(stage);
  const journalDir = resolve(options.journalDir ?? HERE_DIR);
  const journalPath = join(journalDir, plan.journal);
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const sleepFn = typeof options.sleep === 'function' ? options.sleep : defaultSleep;
  const rngFn = typeof options.rng === 'function' ? options.rng : Math.random;
  const firstByRoute = new Map();
  for (const cell of plan.cells) if (!firstByRoute.has(cell.route)) firstByRoute.set(cell.route, cell);

  if (options.resume === true && !existsSync(journalPath)) {
    const superseded = SUPERSEDED_JOURNALS.find((entry) => entry.stage === stage && entry.superseded_by === plan.journal);
    if (superseded && existsSync(join(journalDir, superseded.journal))) {
      throw new Error(`SUPERSEDED_ACTIVE_MISSING: ${journalPath}; immutable stopped history ${superseded.journal} must never be resumed.`);
    }
  }

  return withW3StageLock(journalPath, async () => {
    const journal = createJournal(journalPath);
    const existing = journal.readAll();
    if (existing.length > 0 && options.resume !== true) throw new Error(`Journal already exists (${journalPath}). Pass --resume to continue safely.`);
    const manifests = existing.filter((row) => row.event === 'manifest');
    if (manifests.length > 1 || (manifests.length === 1 && manifests[0].protocol_sha256 !== plan.protocol_sha256)) {
      throw new Error(`PROTOCOL_MISMATCH on --resume for ${journalPath}`);
    }
    const priorStop = unresolvedCircuitStop(existing);
    if (priorStop) throw new Error(`CIRCUIT_BREAKER_UNRESOLVED: ${priorStop.reason} at ${priorStop.cell_id ?? 'unknown'}`);
    const resumeState = inspectResumeState(existing);
    if (resumeState.fatalStop.blocked) throw new Error(`FATAL_HTTP_STOP_UNRESOLVED: ${resumeState.fatalStop.reason}`);
    const guard = new DailyBudgetGuard({ now: nowFn });
    loadBudgetFromJournals(guard, listBudgetJournalPaths(journalDir));
    // * Mixed-route stages must not bill the first OR cell before discovering a missing Direct key.
    for (const route of firstByRoute.keys()) assertLiveCredentialsForRoute(route, options);
    let manifestWritten = manifests.length === 1;
    const ensureManifest = () => {
      if (manifestWritten) return;
      journal.append(scrubRecordForJournal({
        event: 'manifest', wave: WAVE, stage, journal: plan.journal,
        planned_calls: plan.planned_calls, protocol_sha256: plan.protocol_sha256,
        protocol_bundle_sha256: buildFullW3Plan().protocol_bundle_sha256,
        retry_policy: { version: RETRY_POLICY_VERSION, max_attempts_per_leg: RETRY_CAP, nested_retries: false },
        first_pair_gate: [...firstByRoute.values()].map((cell) => ({ cell_id: cell.cell_id, route: cell.route, detail: cell.detail })),
        expected_medium_image_tokens_per_page: 528,
        allowed_medium_image_tokens: [...MEDIUM_PAGE_IMAGE_TOKENS_ALLOWED],
        synthetic_confirmed: true,
        at: nowFn(),
      }, options.extraSecrets ?? []));
      manifestWritten = true;
    };

    const renderCache = new Map();
    const gateResults = {};
    let dispatched = 0;
    let skippedCompleted = 0;
    let skippedExhausted = 0;
    let stoppedReason = null;

    // * Revalidate already-measured route sentinels on resume before any new dispatch.
    for (const [route, gateCell] of firstByRoute) {
      const gateLeg = resumeState.legs.get(`${gateCell.cell_id}::primary`);
      if (!gateLeg?.measured_2xx || !gateLeg.canonical_result) continue;
      const gatePrepared = await prepareLifecyclePayload(gateCell, renderCache);
      const gate = validateFirstPairGate(gateCell, gateLeg.canonical_result, gatePrepared);
      if (!gate.passed) throw new Error(`FIRST_PAIR_GATE_UNRESOLVED on resume: ${route}: ${gate.reasons.join(',')}`);
      gateResults[route] = gate;
    }

    for (const cell of plan.cells) {
      const gateCell = firstByRoute.get(cell.route);
      const isGate = gateCell.cell_id === cell.cell_id;
      const leg = resumeState.legs.get(`${cell.cell_id}::primary`) ?? null;
      if (!isGate && !gateResults[cell.route]?.passed) {
        const gateLeg = resumeState.legs.get(`${gateCell.cell_id}::primary`);
        if (gateLeg?.measured_2xx && gateLeg.canonical_result) {
          const gatePrepared = await prepareLifecyclePayload(gateCell, renderCache);
          gateResults[cell.route] = validateFirstPairGate(gateCell, gateLeg.canonical_result, gatePrepared);
        }
        if (!gateResults[cell.route]?.passed) throw new Error(`FIRST_PAIR_GATE_NOT_PASSED before ${cell.cell_id}: ${cell.route}`);
      }
      if (leg?.retry_exhausted) {
        skippedExhausted += 1;
        continue;
      }
      if (leg?.measured_2xx && !isGate) {
        skippedCompleted += 1;
        continue;
      }

      const prepared = await prepareLifecyclePayload(cell, renderCache);
      let row = leg?.canonical_result ?? null;
      let grade = row?.grade ?? null;
      if (leg?.measured_2xx && isGate) {
        skippedCompleted += 1;
      } else {
        const result = await executeLegWithRetries({
          cell, prepared, isGate, legResumeState: leg, journal, ensureManifest, guard, options, nowFn, sleepFn, rngFn,
        });
        dispatched += result.dispatched;
        if (result.status === 'fatal_stop') {
          stoppedReason = result.reason;
          journal.append(scrubRecordForJournal({
            event: 'stopped', wave: WAVE, stage, cell_id: cell.cell_id, reason: result.reason,
            error_message: scrubDiagnosticText(result.row?.error_message ?? null, options.extraSecrets ?? []), at: nowFn(),
          }, options.extraSecrets ?? []));
          break;
        }
        if (result.status !== 'measured_2xx') {
          if (isGate) {
            stoppedReason = `first_pair_gate:${result.status}`;
            gateResults[cell.route] = {
              passed: false, route: cell.route, detail: cell.detail, cell_id: cell.cell_id,
              reasons: [result.status], evidence: { http_status: result.row?.http_status ?? null },
            };
            journal.append(scrubRecordForJournal({
              event: 'stopped', wave: WAVE, stage, cell_id: cell.cell_id, reason: stoppedReason,
              error_message: scrubDiagnosticText(result.row?.error_message ?? null, options.extraSecrets ?? []), at: nowFn(),
            }, options.extraSecrets ?? []));
            break;
          }
          continue;
        }
        row = result.row;
        grade = result.grade;
      }
      if (isGate) {
        const gate = validateFirstPairGate(cell, { ...row, grade }, prepared);
        gateResults[cell.route] = gate;
        if (!gate.passed) {
          stoppedReason = `first_pair_gate:${gate.reasons.join(',')}`;
          journal.append(scrubRecordForJournal({
            event: 'stopped', wave: WAVE, stage, cell_id: cell.cell_id, reason: stoppedReason,
            gate, at: nowFn(),
          }, options.extraSecrets ?? []));
          break;
        }
      }
    }
    return {
      wave: WAVE,
      stage,
      journal: journalPath,
      protocol_sha256: plan.protocol_sha256,
      dispatched,
      skipped_completed: skippedCompleted,
      skipped_exhausted: skippedExhausted,
      stopped_reason: stoppedReason,
      first_pair_gates: gateResults,
      budget: guard.summary(),
      real_actions_executed: false,
    };
  }, options);
}

function printHelp() {
  console.log([
    'Usage: node eval/cyrillic-gemini4/v5/w3-lifecycle.mjs [mode] [options]',
    '',
    'V5-W3.2 Cross-Binding + LongMemEval lifecycle runner ([route: no-openai]).',
    '',
    'Modes (select exactly one):',
    '  --plan                  Deterministic 7-stage / 564-call protocol plan; no env or network',
    '  --dry-run               Render and validate every stage offline; no env, journal, or network',
    '  --live --stage <name>   Serial live synthetic-only stage with first-pair circuit breakers',
    '',
    `Stages: ${STAGES.join(', ')}`,
    '',
    'Options:',
    '  --stage <name>          Restrict --plan/--dry-run; required for --live',
    '  --resume                Resume an append-only stage without repeating measured cells',
    '  --recover-stale-lock    Recover only a confirmed dead same-host lock owner',
    '  --journal-dir <dir>     Override journal directory',
    '  --json                  JSON output (plan and dry-run are JSON by default)',
    '  --help                  Show this help',
  ].join('\n'));
}

export async function runCli(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      plan: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      live: { type: 'boolean', default: false },
      stage: { type: 'string' },
      resume: { type: 'boolean', default: false },
      'recover-stale-lock': { type: 'boolean', default: false },
      'journal-dir': { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) {
    printHelp();
    return 0;
  }
  if ([values.plan, values['dry-run'], values.live].filter(Boolean).length !== 1) {
    throw new Error('Select exactly one mode: --plan, --dry-run, or --live.');
  }
  if (values.stage && !STAGES.includes(values.stage)) throw new Error(`Invalid --stage "${values.stage}". Valid stages: ${STAGES.join(', ')}`);
  if (!values.live && (values.resume || values['recover-stale-lock'])) throw new Error('--resume and --recover-stale-lock require --live.');
  if (values.live && !values.stage) throw new Error('--live requires --stage <name>.');
  if (values.plan) {
    const data = values.stage ? buildStagePlan(values.stage) : buildFullW3Plan();
    const printable = values.stage
      ? Object.fromEntries(Object.entries(data).filter(([key]) => key !== 'cells'))
      : {
        ...data,
        stages: Object.fromEntries(Object.entries(data.stages).map(([name, plan]) => [
          name,
          Object.fromEntries(Object.entries(plan).filter(([key]) => key !== 'cells')),
        ])),
      };
    console.log(JSON.stringify(printable, null, 2));
    return 0;
  }
  if (values['dry-run']) {
    console.log(JSON.stringify(await runDryRun(values.stage ?? null), null, 2));
    return 0;
  }
  const result = await runLiveStage(values.stage, {
    resume: values.resume,
    allowStaleRecovery: values['recover-stale-lock'],
    journalDir: values['journal-dir'],
  });
  console.log(JSON.stringify(result, null, 2));
  return result.stopped_reason ? 1 : 0;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  runCli().then((code) => { process.exitCode = code; }).catch((error) => {
    console.error(`w3-lifecycle error: ${error.message}`);
    process.exitCode = 1;
  });
}
