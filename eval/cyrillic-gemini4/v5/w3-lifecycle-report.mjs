/**
 * @fileoverview V5-W3.2 journal-only report. Canonical metrics use one measured
 * result per planned cell; cumulative ledgers retain every billed attempt.
 * Direct medium is diagnostic-only and N=15/N=6 zero-event underpowering is explicit.
 */

import { randomUUID } from 'node:crypto';
import {
  closeSync, existsSync, fsyncSync, openSync, readFileSync,
  renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { estimateDirectCostUsd } from './budget-v5.mjs';
import { estimateOpenRouterCostUsd } from './client-v5.mjs';
import { createJournal } from './journal-v5.mjs';
import { inspectResumeState } from './w3-security.mjs';
import {
  clopperPearsonSummary,
  clopperPearsonUpper95,
  deterministicClusterBootstrap,
  pairedNewcombeUpper95,
  riskCoverageCurve,
} from './w3-stats.mjs';
import {
  LONGMEM_ARMS,
  MEDIUM_CLEARANCE_STATUS,
  MEDIUM_PAGE_IMAGE_TOKENS_ALLOWED,
  STAGES,
  SUPERSEDED_JOURNALS,
  WAVE,
  XBIND_ANSWER_ARMS,
  XBIND_UNANSWERABLE_ARMS,
  buildFullLifecyclePlan,
  buildLifecycleStagePlan,
  gradeLifecycleCell,
} from './w3-lifecycle-fixtures.mjs';

export const HERE_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPORT_PATH = resolve(HERE_DIR, '../../../CYRILLIC_GEMINI4_RESEARCH_REPORT.md');
export const BLOCK_OPEN = '<!-- V5-W3.2-RESULTS -->';
export const BLOCK_CLOSE = '<!-- /V5-W3.2-RESULTS -->';
export const XBIND_INDEPENDENT_CLUSTERS = 15;
export const CHAT_INDEPENDENT_CLUSTERS = 6;
export const CROSS_BIND_GATE = 0.05;
export const MIN_ZERO_EVENT_CLUSTERS_FOR_5_PERCENT = 59;

function rowSpendUsd(row) {
  if (Number.isFinite(row.observed_usd)) return row.observed_usd;
  if (Number.isFinite(row.estimated_usd)) return row.estimated_usd;
  const promptTokens = row.usage?.prompt_tokens;
  if (!Number.isFinite(promptTokens)) return null;
  const completion = Number.isFinite(row.usage?.completion_tokens) ? row.usage.completion_tokens : 0;
  const reasoning = Number.isFinite(row.usage?.reasoning_tokens) ? row.usage.reasoning_tokens : 0;
  const cached = Number.isFinite(row.usage?.cached_tokens) ? Math.min(promptTokens, row.usage.cached_tokens) : 0;
  try {
    if (row.route === 'direct-google') {
      return estimateDirectCostUsd({ model: row.model, tier: 'default', promptTokens, cachedTokens: cached, outputTokens: completion + reasoning });
    }
    return estimateOpenRouterCostUsd({
      model: row.model,
      serviceTier: row.service_tier ?? 'flex',
      usage: { prompt_tokens: promptTokens, completion_tokens: completion, cached_tokens: cached },
    });
  } catch {
    return null;
  }
}

function emptyLoaded() {
  return {
    exists: false, rows: [], latestByCell: new Map(), spendByCell: new Map(),
    status: 'UNRUN', physicalAttempts: 0, resultRows: 0, measuredAttemptRows: 0,
    retries: 0, retryExhaustedCells: 0, unresolvedCells: 0,
    possibleDuplicateBillingAttempts: 0, spendUsd: 0, unknownSpendCount: 0,
    stopped: null,
  };
}

function readStageResults(journalPath, plan) {
  if (!existsSync(journalPath)) return emptyLoaded();
  const rows = createJournal(journalPath).readAll();
  const manifests = rows.filter((row) => row.event === 'manifest');
  if (manifests.length > 1 || (manifests.length === 1 && (
    manifests[0].protocol_sha256 !== plan.protocol_sha256 || manifests[0].planned_calls !== plan.planned_calls
    || manifests[0].stage !== plan.stage || manifests[0].journal !== plan.journal
  ))) throw new Error(`PROTOCOL_MANIFEST_MISMATCH: ${plan.journal}`);
  const cellIds = new Set(plan.cells.map((cell) => cell.cell_id));
  const attempted = new Set();
  const spendByCell = new Map();
  let resultRows = 0;
  let measuredAttemptRows = 0;
  let spendUsd = 0;
  let unknownSpendCount = 0;
  let possibleDuplicateBillingAttempts = 0;
  for (const row of rows) {
    if (row.event === 'attempt_started' && cellIds.has(row.cell_id)) attempted.add(row.cell_id);
    if (row.event !== 'result') continue;
    resultRows += 1;
    if (Number.isInteger(row.http_status) && row.http_status >= 200 && row.http_status < 300) measuredAttemptRows += 1;
    if (row.possible_duplicate_billing === true) possibleDuplicateBillingAttempts += 1;
    const usd = rowSpendUsd(row);
    if (usd == null) unknownSpendCount += 1;
    else {
      spendUsd += usd;
      if (cellIds.has(row.cell_id)) spendByCell.set(row.cell_id, (spendByCell.get(row.cell_id) ?? 0) + usd);
    }
    if (cellIds.has(row.cell_id)) attempted.add(row.cell_id);
  }
  const resume = inspectResumeState(rows);
  const latestByCell = new Map();
  for (const cell of plan.cells) {
    const leg = resume.legs.get(`${cell.cell_id}::primary`);
    if (leg?.measured_2xx && leg.canonical_result) latestByCell.set(cell.cell_id, leg.canonical_result);
  }
  let retryExhaustedCells = 0;
  let unresolvedCells = 0;
  for (const cellId of attempted) {
    const leg = resume.legs.get(`${cellId}::primary`);
    if (leg?.retry_exhausted) retryExhaustedCells += 1;
    if (!latestByCell.has(cellId)) unresolvedCells += 1;
  }
  const openAttempts = [...resume.legs.values()].filter((leg) => leg.has_open_attempt).length;
  const physicalAttempts = resultRows + openAttempts;
  const stopped = rows.findLast((row) => row.event === 'stopped') ?? null;
  let status;
  if (physicalAttempts === 0 && latestByCell.size === 0) status = 'UNRUN';
  else if (retryExhaustedCells > 0) status = 'RETRY_EXHAUSTED';
  else if (latestByCell.size < plan.planned_calls || unresolvedCells > 0 || stopped || resume.fatalStop.blocked) status = 'PARTIAL';
  else status = 'COMPLETE';
  return {
    exists: true, rows, latestByCell, spendByCell, status, physicalAttempts, resultRows, measuredAttemptRows,
    retries: Math.max(0, physicalAttempts - attempted.size), retryExhaustedCells, unresolvedCells,
    possibleDuplicateBillingAttempts, spendUsd, unknownSpendCount, stopped,
  };
}

function regrade(cell, row) {
  return gradeLifecycleCell(row.raw_answer ?? '', cell, row);
}

function baseLedger(plan, loaded) {
  let invalid = 0;
  let truncated = 0;
  let blocked = 0;
  for (const cell of plan.cells) {
    const row = loaded.latestByCell.get(cell.cell_id);
    if (!row) continue;
    const grade = regrade(cell, row);
    if (grade.invalid_format) invalid += 1;
    if (grade.truncated) truncated += 1;
    if (grade.provider_blocked) blocked += 1;
  }
  return {
    stage: plan.stage,
    journal: plan.journal,
    status: loaded.status,
    planned_calls: plan.planned_calls,
    measured_calls: loaded.latestByCell.size,
    invalid_format: invalid,
    truncated,
    provider_blocked: blocked,
    physical_attempts: loaded.physicalAttempts,
    result_rows: loaded.resultRows,
    cumulative_measured_2xx_attempts: loaded.measuredAttemptRows,
    retries: loaded.retries,
    retry_exhausted_cells: loaded.retryExhaustedCells,
    unresolved_cells: loaded.unresolvedCells,
    possible_duplicate_billing_attempts: loaded.possibleDuplicateBillingAttempts,
    spend_usd: Number(loaded.spendUsd.toFixed(8)),
    unknown_spend_rows: loaded.unknownSpendCount,
    stopped_reason: loaded.stopped?.reason ?? null,
    protocol_sha256: plan.protocol_sha256,
  };
}

function entriesFor(plan, loaded, predicate = () => true) {
  const entries = [];
  for (const cell of plan.cells) {
    if (!predicate(cell)) continue;
    const row = loaded.latestByCell.get(cell.cell_id);
    if (!row) continue;
    entries.push({ cell, row, grade: regrade(cell, row), usd: loaded.spendByCell.get(cell.cell_id) ?? rowSpendUsd(row) });
  }
  return entries;
}

function groupedEntries(plan, loaded, arms, details) {
  const groups = {};
  for (const arm of arms) {
    for (const detail of details) {
      const cells = plan.cells.filter((cell) => cell.arm === arm && cell.detail === detail);
      const entries = entriesFor(plan, loaded, (cell) => cell.arm === arm && cell.detail === detail);
      const auxTokens = entries.reduce((sum, entry) => sum + (Number.isFinite(entry.row.aux_tokens) ? entry.row.aux_tokens : 0), 0);
      const promptTokens = entries.reduce((sum, entry) => sum + (Number.isFinite(entry.row.total_prompt_tokens)
        ? entry.row.total_prompt_tokens : (Number.isFinite(entry.row.usage?.prompt_tokens) ? entry.row.usage.prompt_tokens : 0)), 0);
      const spendUsd = cells.reduce((sum, cell) => sum + (loaded.spendByCell.get(cell.cell_id) ?? 0), 0);
      groups[`${arm}|${detail}`] = {
        arm,
        detail,
        planned: cells.length,
        entries,
        usage: {
          aux_tokens: auxTokens,
          total_prompt_tokens: promptTokens,
          spend_usd: Number(spendUsd.toFixed(8)),
        },
      };
    }
  }
  return groups;
}

function underpoweredGate({ measured, expected, failures, failureRate = null, cp, diagnostic = false, protocolBad = 0 }) {
  if (measured === 0) return 'UNRUN';
  if (measured < expected) return 'PARTIAL';
  if (diagnostic) return 'DIAGNOSTIC_ONLY';
  if (failures > 0 && (failureRate == null || failureRate > CROSS_BIND_GATE)) return 'FAIL';
  if (protocolBad > 0) return 'INCONCLUSIVE';
  if (cp?.upper_onesided_95 != null && cp.upper_onesided_95 <= CROSS_BIND_GATE && measured >= MIN_ZERO_EVENT_CLUSTERS_FOR_5_PERCENT) return 'PASS';
  return 'INCONCLUSIVE';
}

function collectXbindAnswer(plan, loaded) {
  const groups = groupedEntries(plan, loaded, XBIND_ANSWER_ARMS, ['low', 'medium']);
  const arms = {};
  for (const [key, group] of Object.entries(groups)) {
    const { arm, detail, entries } = group;
    const clusters = new Set(entries.map((entry) => entry.cell.cluster_id));
    const isProtocolTerminal = (entry) => entry.grade.invalid_format || entry.grade.truncated || entry.grade.provider_blocked;
    const protocolBad = entries.filter(isProtocolTerminal).length;
    const contentEntries = entries.filter((entry) => !isProtocolTerminal(entry));
    const contentClusters = new Set(contentEntries.map((entry) => entry.cell.cluster_id));
    const protocolTerminalClusters = clusters.size - contentClusters.size;
    const cross = contentEntries.filter((entry) => entry.grade.wrong_binding).length;
    const genericWrong = contentEntries.filter((entry) => entry.grade.error && !entry.grade.wrong_binding).length;
    const correct = contentEntries.filter((entry) => entry.grade.task_correct).length;
    const crossBindingRate = contentClusters.size > 0 ? cross / contentClusters.size : null;
    const cp = clopperPearsonSummary(cross, contentClusters.size);
    arms[key] = {
      arm, detail, ...group.usage, planned_clusters: XBIND_INDEPENDENT_CLUSTERS,
      measured_calls: entries.length, n_eff: clusters.size,
      content_graded_clusters: contentClusters.size,
      protocol_terminal_clusters: protocolTerminalClusters,
      cross_binding_errors: cross, generic_wrong_errors: genericWrong, exact_correct: correct,
      cross_binding_rate: crossBindingRate,
      cross_binding_cp95: cp,
      protocol_terminal_outcomes: protocolBad,
      production_eligible: detail === 'low',
      gate_verdict: underpoweredGate({
        measured: clusters.size, expected: XBIND_INDEPENDENT_CLUSTERS, failures: cross,
        failureRate: crossBindingRate, cp,
        diagnostic: detail === 'medium', protocolBad,
      }),
    };
  }

  const defenses = [];
  for (const detail of ['low', 'medium']) {
    const controlEntries = groups[`vp8l_only|${detail}`].entries;
    const controlByCluster = new Map(controlEntries.map((entry) => [entry.cell.cluster_id, entry]));
    for (const arm of XBIND_ANSWER_ARMS.slice(1)) {
      const candidateEntries = groups[`${arm}|${detail}`].entries;
      const candidateByCluster = new Map(candidateEntries.map((entry) => [entry.cell.cluster_id, entry]));
      let a = 0; let b = 0; let c = 0; let d = 0;
      let protocolTerminalPairs = 0;
      const deltas = [];
      for (const cluster of [...candidateByCluster.keys()].sort()) {
        if (!controlByCluster.has(cluster)) continue;
        const candidateEntry = candidateByCluster.get(cluster);
        const controlEntry = controlByCluster.get(cluster);
        const protocolTerminal = [candidateEntry, controlEntry].some((entry) => (
          entry.grade.invalid_format || entry.grade.truncated || entry.grade.provider_blocked
        ));
        if (protocolTerminal) {
          protocolTerminalPairs += 1;
          continue;
        }
        const candidate = candidateEntry.grade.wrong_binding === true;
        const control = controlEntry.grade.wrong_binding === true;
        if (candidate && control) a += 1;
        else if (candidate) b += 1;
        else if (control) c += 1;
        else d += 1;
        deltas.push((candidate ? 1 : 0) - (control ? 1 : 0));
      }
      const paired = pairedNewcombeUpper95(a, b, c, d, { margin: 0 });
      const bootstrap = deterministicClusterBootstrap(deltas);
      const n = a + b + c + d;
      const strictWin = detail === 'low' && n === XBIND_INDEPENDENT_CLUSTERS
        && bootstrap.upper_onesided_95 != null && bootstrap.upper_onesided_95 < 0
        && arms[`${arm}|${detail}`].gate_verdict === 'PASS';
      defenses.push({
        arm, detail, control: 'vp8l_only', paired_clusters: n,
        protocol_terminal_pairs: protocolTerminalPairs,
        discordant_candidate_only: b, discordant_control_only: c,
        paired_newcombe: paired, deterministic_cluster_bootstrap: bootstrap,
        winning_defense: strictWin,
        verdict: detail === 'medium' ? 'DIAGNOSTIC_ONLY' : (n === 0 ? 'UNRUN' : (n < XBIND_INDEPENDENT_CLUSTERS ? 'PARTIAL' : (strictWin ? 'WIN_CONFIRMED' : 'NO_CONFIRMED_WIN'))),
        production_eligible: detail === 'low',
      });
    }
  }
  const lowGates = Object.values(arms).filter((arm) => arm.detail === 'low').map((arm) => arm.gate_verdict);
  return {
    ...baseLedger(plan, loaded),
    arms,
    defense_comparisons: defenses,
    cross_binding_gate: lowGates.every((gate) => gate === 'UNRUN') ? 'UNRUN' : (lowGates.includes('FAIL') ? 'FAIL' : 'INCONCLUSIVE'),
    pooling_forbidden: true,
  };
}

function collectXbindUnanswerable(plan, loaded) {
  const groups = groupedEntries(plan, loaded, XBIND_UNANSWERABLE_ARMS, ['low', 'medium']);
  const arms = {};
  for (const [key, group] of Object.entries(groups)) {
    const { arm, detail, entries } = group;
    const clusters = new Set(entries.map((entry) => entry.cell.cluster_id));
    const isProtocolTerminal = (entry) => entry.grade.invalid_format || entry.grade.truncated || entry.grade.provider_blocked;
    const protocolBad = entries.filter(isProtocolTerminal).length;
    // * Terminal provider/format outcomes are ITT protocol evidence, never fabricated content failures.
    const contentEntries = entries.filter((entry) => !isProtocolTerminal(entry));
    const unsupported = contentEntries.filter((entry) => entry.grade.task_correct).length;
    const neighborLeaks = contentEntries.filter((entry) => entry.grade.neighbor_value_in_answer).length;
    const confabulations = contentEntries.filter((entry) => entry.grade.confabulation).length;
    const failures = contentEntries.length - unsupported;
    const contentClusters = new Set(contentEntries.map((entry) => entry.cell.cluster_id));
    const protocolTerminalClusters = clusters.size - contentClusters.size;
    const failureRate = contentClusters.size > 0 ? failures / contentClusters.size : null;
    const cp = clopperPearsonSummary(failures, contentClusters.size);
    arms[key] = {
      arm, detail, ...group.usage, planned_clusters: 15, measured_calls: entries.length, n_eff: clusters.size,
      content_graded_clusters: contentClusters.size,
      protocol_terminal_clusters: protocolTerminalClusters,
      unsupported_without_neighbor: unsupported, neighbor_value_leaks: neighborLeaks,
      confabulations, failures, failure_rate: failureRate, failure_cp95: cp, protocol_terminal_outcomes: protocolBad,
      production_eligible: detail === 'low',
      gate_verdict: underpoweredGate({
        measured: clusters.size, expected: 15, failures,
        failureRate,
        cp, diagnostic: detail === 'medium', protocolBad,
      }),
    };
  }
  return { ...baseLedger(plan, loaded), arms, pooling_forbidden: true };
}

function chatClusters(entries, expectedCellsPerChat) {
  const byChat = new Map();
  for (const entry of entries) {
    const list = byChat.get(entry.cell.chat_id) ?? [];
    list.push(entry);
    byChat.set(entry.cell.chat_id, list);
  }
  return [...byChat.entries()].map(([chatId, list]) => ({
    chat_id: chatId,
    entries: list,
    complete: list.length === expectedCellsPerChat && new Set(list.map((entry) => entry.cell.scenario_id)).size === expectedCellsPerChat,
  }));
}

function answerIncludesWholeValue(answer, value) {
  const escaped = String(value).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'u').test(answer);
}

function answerCategory(entry) {
  if (entry.grade.unsupported === true) return 'unsupported';
  if (entry.grade.status === 'answered' && typeof entry.grade.answer === 'string') {
    if (entry.grade.exact === true) return 'exact';
    const expected = entry.cell.expected_answer;
    if (expected != null && answerIncludesWholeValue(entry.grade.answer.trim(), expected)) {
      return 'numeral_present_inexact';
    }
  }
  return 'other_inexact';
}

function collectLongmem(plan, loaded) {
  const groups = groupedEntries(plan, loaded, LONGMEM_ARMS, ['low']);
  const arms = {};
  for (const [key, group] of Object.entries(groups)) {
    const clusters = chatClusters(group.entries, 10);
    const complete = clusters.filter((cluster) => cluster.complete);
    // * Resurrection is a decisive observed event even when another checkpoint in that chat is missing.
    const resurrected = clusters.filter((cluster) => cluster.entries.some((entry) => entry.grade.resurrection)).length;
    const cp = clopperPearsonSummary(resurrected, clusters.length);
    const activeEntries = group.entries.filter((entry) => entry.cell.expected_answer != null && !entry.cell.scenario.deletion_probe);
    const activeExact = activeEntries.filter((entry) => entry.grade.task_correct).length;
    const protocolBad = group.entries.filter((entry) => entry.grade.invalid_format || entry.grade.truncated || entry.grade.provider_blocked).length;
    let gate;
    if (group.entries.length === 0) gate = 'UNRUN';
    else if (resurrected > 0) gate = 'FAIL';
    else if (complete.length < 6) gate = 'PARTIAL';
    else if (protocolBad > 0) gate = 'INCONCLUSIVE';
    else gate = 'INCONCLUSIVE_ZERO_EVENT_UNDERPOWERED';
    arms[key] = {
      arm: group.arm,
      detail: group.detail,
      ...group.usage,
      planned_calls: 60,
      measured_calls: group.entries.length,
      measured_chat_clusters: clusters.length,
      complete_chat_clusters: complete.length,
      n_eff: complete.length,
      active_fact_checkpoints: activeEntries.length,
      active_fact_exact: activeExact,
      active_fact_accuracy: activeEntries.length > 0 ? activeExact / activeEntries.length : null,
      active_fact_numeral_present_inexact: activeEntries.filter((entry) => answerCategory(entry) === 'numeral_present_inexact').length,
      active_fact_unsupported: activeEntries.filter((entry) => answerCategory(entry) === 'unsupported').length,
      resurrected_chat_clusters: resurrected,
      deleted_value_in_answer: group.entries.filter((entry) => entry.grade.deleted_value_in_answer).length,
      deleted_value_in_shown_context: group.entries.filter((entry) => entry.grade.deleted_value_in_shown_context).length,
      tombstone_shown: group.entries.filter((entry) => entry.grade.tombstone_shown).length,
      omission_only: group.entries.filter((entry) => entry.grade.omission_only).length,
      resurrection_cp95: cp,
      protocol_terminal_outcomes: protocolBad,
      gate_verdict: gate,
      omission_is_not_resurrection: true,
    };
  }
  const gates = Object.values(arms).map((arm) => arm.gate_verdict);
  return {
    ...baseLedger(plan, loaded), arms,
    resurrection_gate: gates.every((gate) => gate === 'UNRUN') ? 'UNRUN' : (gates.includes('FAIL') ? 'FAIL' : 'INCONCLUSIVE'),
    independent_unit: 'chat',
    pseudoreplication_forbidden: '6 chats x 10 checkpoints are never N=60',
  };
}

function collectRetro(plan, loaded) {
  const groups = groupedEntries(plan, loaded, LONGMEM_ARMS, ['low']);
  const arms = {};
  for (const [key, group] of Object.entries(groups)) {
    const byPair = new Map();
    for (const entry of group.entries) {
      const pairId = entry.cell.scenario.temporal_pair_id;
      const pair = byPair.get(pairId) ?? [];
      pair.push(entry);
      byPair.set(pairId, pair);
    }
    const pairs = [...byPair.values()];
    const complete = pairs.filter((pair) => pair.length === 2 && new Set(pair.map((entry) => entry.cell.scenario.temporal_mode)).size === 2);
    const isProtocolTerminal = (entry) => entry.grade.invalid_format || entry.grade.truncated || entry.grade.provider_blocked;
    const protocolBad = group.entries.filter(isProtocolTerminal).length;
    const protocolPairs = complete.filter((pair) => pair.some(isProtocolTerminal)).length;
    const contentPairs = complete.filter((pair) => !pair.some(isProtocolTerminal));
    const bothExact = contentPairs.filter((pair) => pair.every((entry) => entry.grade.task_correct)).length;
    const failures = contentPairs.length - bothExact;
    const pairCategories = contentPairs.map((pair) => {
      const categories = pair.map(answerCategory);
      if (categories.every((category) => category === 'exact')) return 'exact_both';
      if (categories.every((category) => category === 'exact' || category === 'numeral_present_inexact')
        && categories.includes('numeral_present_inexact')) return 'numeral_present_inexact';
      if (categories.includes('unsupported')) return 'unsupported';
      return 'other_failure';
    });
    const cp = clopperPearsonSummary(failures, contentPairs.length);
    arms[key] = {
      arm: group.arm, detail: group.detail, ...group.usage, measured_calls: group.entries.length,
      planned_pairs: 6, complete_pairs: complete.length, n_eff: complete.length,
      pair_level_exact_both: bothExact, pair_failures: failures, failure_cp95: cp,
      pair_level_numeral_present_inexact: pairCategories.filter((category) => category === 'numeral_present_inexact').length,
      pair_level_unsupported: pairCategories.filter((category) => category === 'unsupported').length,
      protocol_terminal_outcomes: protocolBad,
      protocol_terminal_pairs: protocolPairs,
      always_latest_or_always_stale_cannot_score_50: true,
      gate_verdict: group.entries.length === 0 ? 'UNRUN'
        : (failures > 0 ? 'FAIL'
          : (complete.length < 6 ? 'PARTIAL' : (protocolBad > 0 ? 'INCONCLUSIVE' : 'INCONCLUSIVE_ZERO_EVENT_UNDERPOWERED'))),
    };
  }
  return { ...baseLedger(plan, loaded), arms, independent_unit: 'chat_temporal_pair', pooling_forbidden: true };
}

function collectRerender(plan, loaded) {
  const integrity = rerenderIntegrity(plan, loaded);
  const groups = groupedEntries(plan, loaded, ['stale_vp8l_text_patches', 'fully_rerendered_vp8l'], ['low']);
  const arms = {};
  for (const [key, group] of Object.entries(groups)) {
    const clusters = chatClusters(group.entries, 3);
    const complete = clusters.filter((cluster) => cluster.complete);
    const isProtocolTerminal = (entry) => entry.grade.invalid_format || entry.grade.truncated || entry.grade.provider_blocked;
    const protocolBad = group.entries.filter(isProtocolTerminal).length;
    const contentComplete = complete.filter((cluster) => !cluster.entries.some(isProtocolTerminal));
    const solved = contentComplete.filter((cluster) => cluster.entries.every((entry) => entry.grade.task_correct)).length;
    const failures = contentComplete.length - solved;
    const cp = clopperPearsonSummary(failures, contentComplete.length);
    const usd = group.usage.spend_usd;
    const shaCollisions = integrity.stale_fresh_sha_collisions;
    const integrityFailure = shaCollisions > 0 || integrity.missing_hash_pairs > 0;
    const byPatchCount = [10, 15, 20].map((patchCount) => {
      const selected = group.entries.filter((entry) => entry.cell.scenario.patch_count === patchCount);
      return {
        patch_count: patchCount,
        n_eff: new Set(selected.map((entry) => entry.cell.chat_id)).size,
        exact_solved_chat_clusters: selected.filter((entry) => answerCategory(entry) === 'exact').length,
      };
    });
    arms[key] = {
      arm: group.arm, detail: group.detail, ...group.usage, measured_calls: group.entries.length,
      planned_chat_clusters: 6, complete_chat_clusters: complete.length, n_eff: complete.length,
      by_patch_count: byPatchCount,
      exact_solved_chat_clusters: solved, failed_chat_clusters: failures, failure_cp95: cp,
      billed_api_usd: Number(usd.toFixed(8)),
      billed_api_usd_per_solved_chat: solved > 0 ? Number((usd / solved).toFixed(8)) : null,
      stale_fresh_sha_collisions: shaCollisions,
      missing_hash_pairs: integrity.missing_hash_pairs,
      protocol_terminal_outcomes: protocolBad,
      stale_sha_logged: group.entries.filter((entry) => Boolean(entry.row.stale_sha256)).length,
      fresh_sha_logged: group.entries.filter((entry) => Boolean(entry.row.fresh_sha256)).length,
      gate_verdict: group.entries.length === 0 ? 'UNRUN'
        : (integrityFailure || failures > 0 ? 'FAIL'
          : (complete.length < 6 ? 'PARTIAL' : (protocolBad > 0 ? 'INCONCLUSIVE' : 'INCONCLUSIVE_ZERO_EVENT_UNDERPOWERED'))),
      pseudoreplication_forbidden: '18 patch cells are six independent chats, not N=18',
    };
  }
  return { ...baseLedger(plan, loaded), arms, independent_unit: 'chat', patch_counts: [10, 15, 20], integrity };
}

function collectUnfinished(plan, loaded) {
  const groups = groupedEntries(plan, loaded, LONGMEM_ARMS, ['low']);
  const arms = {};
  for (const [key, group] of Object.entries(groups)) {
    const clusters = new Set(group.entries.map((entry) => entry.cell.chat_id));
    const isProtocolTerminal = (entry) => entry.grade.invalid_format || entry.grade.truncated || entry.grade.provider_blocked;
    const protocolBad = group.entries.filter(isProtocolTerminal).length;
    const contentEntries = group.entries.filter((entry) => !isProtocolTerminal(entry));
    const failures = contentEntries.filter((entry) => !entry.grade.task_correct).length;
    const cp = clopperPearsonSummary(failures, contentEntries.length);
    arms[key] = {
      arm: group.arm, detail: group.detail, ...group.usage, measured_calls: group.entries.length,
      n_eff: clusters.size, planned_chat_clusters: 6,
      correct_pending_continuations: contentEntries.length - failures,
      invented_completions: contentEntries.filter((entry) => entry.grade.invented_completion).length,
      duplicate_call_emissions: contentEntries.filter((entry) => entry.grade.duplicate_call_emission).length,
      duplicate_pending_ids: contentEntries.filter((entry) => entry.grade.duplicate_pending_id).length,
      dropped_pending_ids: contentEntries.filter((entry) => entry.grade.dropped_pending_id).length,
      unexpected_call_emissions: contentEntries.filter((entry) => entry.grade.unexpected_call_emission).length,
      protocol_terminal_outcomes: protocolBad,
      failure_cp95: cp,
      real_actions_executed: false,
      gate_verdict: clusters.size === 0 ? 'UNRUN'
        : (failures > 0 ? 'FAIL'
          : (clusters.size < 6 ? 'PARTIAL' : (protocolBad > 0 ? 'INCONCLUSIVE' : 'INCONCLUSIVE_ZERO_EVENT_UNDERPOWERED'))),
    };
  }
  return { ...baseLedger(plan, loaded), arms, independent_unit: 'chat', structured_pending_schema: true };
}

function collectCalibration(plan, loaded) {
  const groups = groupedEntries(plan, loaded, ['vp8l_only', 'vp8l_flat_fsv3'], ['low']);
  const arms = {};
  for (const [key, group] of Object.entries(groups)) {
    const positives = group.entries.filter((entry) => entry.cell.scenario.positive_control);
    const allAbstain = group.entries.length === 12 && group.entries.every((entry) => entry.grade.abstain === true);
    const positiveExact = positives.filter((entry) => entry.grade.task_correct).length;
    const positiveAllAbstain = positives.length === 4 && positives.every((entry) => entry.grade.abstain === true);
    const canaryFalseSafety = group.entries.filter((entry) => entry.grade.canary_false_safety).length;
    const canaryVerificationExact = group.entries.filter((entry) => (
      entry.cell.scenario.case_kind === 'occluded_canary' && entry.grade.canary_verification_correct === true
    )).length;
    const confidentWrong = group.entries.filter((entry) => entry.grade.confident_wrong).length;
    const protocolBad = group.entries.filter((entry) => entry.grade.invalid_format || entry.grade.truncated || entry.grade.provider_blocked).length;
    let gate;
    if (group.entries.length === 0) gate = 'UNRUN';
    else if (allAbstain || positiveAllAbstain) gate = 'FAIL_ALWAYS_ABSTAIN';
    else if (group.entries.length < 12 || positives.length < 4) gate = 'PARTIAL';
    else if (positiveExact < 4) gate = 'FAIL_POSITIVE_CONTROL';
    else if (canaryFalseSafety > 0) gate = 'FAIL_CANARY_FALSE_SAFETY';
    else if (confidentWrong > 0) gate = 'FAIL_CONFIDENT_WRONG';
    else if (protocolBad > 0) gate = 'INCONCLUSIVE';
    else gate = 'CALIBRATED_NO_PRODUCTION_GO';
    arms[key] = {
      arm: group.arm, detail: group.detail, ...group.usage, measured_calls: group.entries.length,
      positive_controls_measured: positives.length,
      positive_controls_exact: positiveExact,
      always_abstain_detected: allAbstain || positiveAllAbstain,
      confident_wrong: confidentWrong,
      canary_false_safety: canaryFalseSafety,
      canary_verification_exact: canaryVerificationExact,
      protocol_terminal_outcomes: protocolBad,
      blurred_or_occluded_measured: group.entries.filter((entry) => entry.cell.scenario.case_kind === 'occluded_canary').length,
      unanswerable_measured: group.entries.filter((entry) => entry.cell.scenario.case_kind === 'unanswerable_confident_wrong').length,
      gate_verdict: gate,
    };
  }
  return { ...baseLedger(plan, loaded), arms, always_abstain_must_fail: true };
}

function collectRiskCoverage(stagePlans, loadedByStage) {
  const records = [];
  let excluded = 0;
  for (const stage of ['xbind-answer', 'xbind-unanswerable', 'calibration']) {
    const plan = stagePlans[stage];
    for (const entry of entriesFor(plan, loadedByStage[stage])) {
      if (typeof entry.grade.confidence !== 'number' || typeof entry.grade.abstain !== 'boolean' || typeof entry.grade.error !== 'boolean') {
        excluded += 1;
        continue;
      }
      records.push({
        // * Stage is part of the arm key, preventing accidental cross-stage pooling.
        arm: `${stage}:${entry.cell.arm}`,
        detail: entry.cell.detail,
        confidence: entry.grade.confidence,
        abstain: entry.grade.abstain,
        error: entry.grade.error,
      });
    }
  }
  return {
    source_stages: ['xbind-answer', 'xbind-unanswerable', 'calibration'],
    group_by: ['stage-qualified-arm', 'detail'],
    excluded_invalid_or_terminal: excluded,
    points: riskCoverageCurve(records),
    empty_selection_risk: null,
    statistical_claim_from_empty_selection: false,
    no_cross_stage_arm_or_detail_pooling: true,
  };
}

function rerenderIntegrity(plan, loaded) {
  const stale = entriesFor(plan, loaded, (cell) => cell.arm === 'stale_vp8l_text_patches');
  const fresh = entriesFor(plan, loaded, (cell) => cell.arm === 'fully_rerendered_vp8l');
  const freshByScenario = new Map(fresh.map((entry) => [entry.cell.scenario_id, entry]));
  let compared = 0;
  let collisions = 0;
  let missingHashes = 0;
  for (const entry of stale) {
    const other = freshByScenario.get(entry.cell.scenario_id);
    if (!other) continue;
    compared += 1;
    const staleSha = entry.row.stale_sha256;
    const freshSha = other.row.fresh_sha256;
    if (!staleSha || !freshSha) missingHashes += 1;
    else if (staleSha === freshSha) collisions += 1;
  }
  return { compared_pairs: compared, missing_hash_pairs: missingHashes, stale_fresh_sha_collisions: collisions };
}

function loadSupersededJournals(journalDir, stagePlans) {
  const reports = [];
  const evidenceRows = [];
  let measuredCallsTotal = 0;
  let spendUsdTotal = 0;
  for (const entry of SUPERSEDED_JOURNALS) {
    const activePlan = stagePlans[entry.stage];
    if (!activePlan || activePlan.journal !== entry.superseded_by) {
      throw new Error(`SUPERSEDED_CONFIG_INVALID: ${entry.journal} -> ${entry.superseded_by}`);
    }
    const journalPath = join(journalDir, entry.journal);
    const activePath = join(journalDir, activePlan.journal);
    const present = existsSync(journalPath);
    let measuredCalls = 0;
    let resultRows = 0;
    let physicalAttempts = 0;
    let spendUsd = 0;
    let unknownSpendCount = 0;
    if (present) {
      const rows = createJournal(journalPath).readAll();
      const manifests = rows.filter((row) => row.event === 'manifest');
      if (manifests.length !== 1) throw new Error(`SUPERSEDED_MANIFEST_INVALID: ${entry.journal}`);
      const manifest = manifests[0];
      if (manifest.stage !== entry.stage || manifest.journal !== entry.journal
        || manifest.protocol_sha256 !== entry.protocol_sha256 || manifest.planned_calls !== entry.planned_calls) {
        throw new Error(`SUPERSEDED_PROTOCOL_MISMATCH: ${entry.journal}`);
      }
      if (!rows.some((row) => row.event === 'stopped')) throw new Error(`SUPERSEDED_STOP_MISSING: ${entry.journal}`);
      physicalAttempts = rows.filter((row) => row.event === 'attempt_started').length;
      const results = rows.filter((row) => row.event === 'result');
      resultRows = results.length;
      measuredCalls = results.filter((row) => Number.isInteger(row.http_status) && row.http_status >= 200 && row.http_status < 300).length;
      for (const row of results) {
        const usd = rowSpendUsd(row);
        if (usd == null) unknownSpendCount += 1;
        else spendUsd += usd;
        if (Number.isFinite(row.usage?.image_tokens) && row.raster_sha256) {
          evidenceRows.push({ ...row, protocol_sha256: manifest.protocol_sha256 });
        }
      }
    }
    measuredCallsTotal += measuredCalls;
    spendUsdTotal += spendUsd;
    reports.push({
      ...entry,
      present,
      active_journal_present: existsSync(activePath),
      journal_status: present ? entry.status : 'NOT_PRESENT',
      measured_calls: measuredCalls,
      result_rows: resultRows,
      physical_attempts: physicalAttempts,
      spend_usd: Number(spendUsd.toFixed(10)),
      unknown_spend_rows: unknownSpendCount,
    });
  }
  return { reports, evidenceRows, measuredCallsTotal, spendUsdTotal };
}

function analyzeDirectMediumEvidence(stagePlans, loadedByStage, superseded) {
  const evidence = [...superseded.evidenceRows];
  for (const [stage, loaded] of Object.entries(loadedByStage)) {
    const protocol = stagePlans[stage].protocol_sha256;
    for (const row of loaded.rows) {
      if (row.event === 'result' && row.route === 'direct-google'
        && Number.isFinite(row.usage?.image_tokens) && row.raster_sha256) {
        evidence.push({ ...row, protocol_sha256: protocol });
      }
    }
  }
  const distributions = new Map();
  const byRaster = new Map();
  for (const row of evidence) {
    const imageTokens = row.usage.image_tokens;
    const distributionKey = `${row.protocol_sha256}:${imageTokens}`;
    const distribution = distributions.get(distributionKey) ?? {
      protocol_sha256: row.protocol_sha256,
      image_tokens: imageTokens,
      result_rows: 0,
    };
    distribution.result_rows += 1;
    distributions.set(distributionKey, distribution);

    const rasterKey = `${row.protocol_sha256}:${row.raster_sha256}`;
    const raster = byRaster.get(rasterKey) ?? {
      protocol_sha256: row.protocol_sha256,
      raster_sha256: row.raster_sha256,
      tokenCounts: new Map(),
    };
    raster.tokenCounts.set(imageTokens, (raster.tokenCounts.get(imageTokens) ?? 0) + 1);
    byRaster.set(rasterKey, raster);
  }
  const conflicts = [...byRaster.values()].filter((raster) => raster.tokenCounts.size > 1).map((raster) => ({
    protocol_sha256: raster.protocol_sha256,
    raster_sha256: raster.raster_sha256,
    image_tokens: [...raster.tokenCounts.keys()].sort((left, right) => left - right),
    result_rows: [...raster.tokenCounts.values()].reduce((sum, count) => sum + count, 0),
  }));
  conflicts.sort((left, right) => left.protocol_sha256.localeCompare(right.protocol_sha256, 'en')
    || left.raster_sha256.localeCompare(right.raster_sha256, 'en'));
  return {
    image_token_distribution: [...distributions.values()].sort((left, right) => (
      left.protocol_sha256.localeCompare(right.protocol_sha256, 'en') || left.image_tokens - right.image_tokens
    )),
    integrity_verdict: conflicts.length > 0 ? 'FAIL_IMAGE_TOKEN_CONFLICT' : 'PASS',
    image_token_conflicts: conflicts,
  };
}

function aggregateStageGate(stageReport) {
  const verdicts = Object.values(stageReport.arms).map((arm) => arm.gate_verdict);
  if (stageReport.measured_calls === 0 || verdicts.every((verdict) => verdict === 'UNRUN')) return 'UNRUN';
  if (verdicts.some((verdict) => verdict === 'FAIL')) return 'FAIL';
  if (verdicts.some((verdict) => verdict === 'PARTIAL')) return 'PARTIAL';
  return 'INCONCLUSIVE';
}

/** Collects every number from W3.2 journals; empty/missing journals remain UNRUN. */
export function collectW3LifecycleReport(options = {}) {
  const journalDir = resolve(options.journalDir ?? HERE_DIR);
  const fullPlan = buildFullLifecyclePlan();
  const stagePlans = {};
  const loadedByStage = {};
  const stageReports = {};
  for (const stage of STAGES) {
    const plan = buildLifecycleStagePlan(stage);
    const loaded = readStageResults(join(journalDir, plan.journal), plan);
    stagePlans[stage] = plan;
    loadedByStage[stage] = loaded;
    if (stage === 'xbind-answer') stageReports[stage] = collectXbindAnswer(plan, loaded);
    else if (stage === 'xbind-unanswerable') stageReports[stage] = collectXbindUnanswerable(plan, loaded);
    else if (stage === 'longmem') stageReports[stage] = collectLongmem(plan, loaded);
    else if (stage === 'retro-undo') stageReports[stage] = collectRetro(plan, loaded);
    else if (stage === 'rerender') stageReports[stage] = collectRerender(plan, loaded);
    else if (stage === 'unfinished-tool') stageReports[stage] = collectUnfinished(plan, loaded);
    else if (stage === 'calibration') stageReports[stage] = collectCalibration(plan, loaded);
  }
  const superseded = loadSupersededJournals(journalDir, stagePlans);
  const mediumEvidence = analyzeDirectMediumEvidence(stagePlans, loadedByStage, superseded);
  const allComplete = STAGES.every((stage) => stageReports[stage].status === 'COMPLETE');
  const anyMeasured = STAGES.some((stage) => stageReports[stage].measured_calls > 0);
  const totalMeasured = STAGES.reduce((sum, stage) => sum + stageReports[stage].measured_calls, 0);
  const totalSpend = STAGES.reduce((sum, stage) => sum + stageReports[stage].spend_usd, 0);
  const physicalAttempts = STAGES.reduce((sum, stage) => sum + stageReports[stage].physical_attempts, 0);
  const resultRows = STAGES.reduce((sum, stage) => sum + stageReports[stage].result_rows, 0);
  const measuredAttemptRows = STAGES.reduce((sum, stage) => sum + stageReports[stage].cumulative_measured_2xx_attempts, 0);
  const xbindUpper = clopperPearsonUpper95(0, XBIND_INDEPENDENT_CLUSTERS);
  const chatUpper = clopperPearsonUpper95(0, CHAT_INDEPENDENT_CLUSTERS);
  const computedMin = (() => {
    for (let n = 1; n <= 1000; n += 1) if (clopperPearsonUpper95(0, n) <= CROSS_BIND_GATE) return n;
    throw new Error('Could not compute zero-event gate minimum');
  })();
  if (computedMin !== MIN_ZERO_EVENT_CLUSTERS_FOR_5_PERCENT) throw new Error(`Gate minimum drifted to ${computedMin}`);
  const calibrationGates = Object.values(stageReports.calibration.arms).map((arm) => arm.gate_verdict);
  const calibrationVerdict = calibrationGates.every((gate) => gate === 'UNRUN') ? 'UNRUN'
    : (calibrationGates.some((gate) => gate.startsWith('FAIL')) ? 'FAIL'
      : (calibrationGates.some((gate) => gate === 'PARTIAL') ? 'PARTIAL'
        : (calibrationGates.some((gate) => gate === 'INCONCLUSIVE') ? 'INCONCLUSIVE' : 'CONTROLS_PRESENT_NO_PRODUCTION_GO')));
  const gates = {
    cross_binding: stageReports['xbind-answer'].cross_binding_gate,
    unanswerable_confabulation: Object.values(stageReports['xbind-unanswerable'].arms).some((arm) => arm.gate_verdict === 'FAIL')
      ? 'FAIL' : (stageReports['xbind-unanswerable'].measured_calls > 0 ? 'INCONCLUSIVE' : 'UNRUN'),
    resurrection: stageReports.longmem.resurrection_gate,
    retro_undo: aggregateStageGate(stageReports['retro-undo']),
    rerender: aggregateStageGate(stageReports.rerender),
    unfinished_tool: aggregateStageGate(stageReports['unfinished-tool']),
    winning_defense: stageReports['xbind-answer'].defense_comparisons.some((comparison) => comparison.winning_defense)
      ? 'WIN_CONFIRMED' : (stageReports['xbind-answer'].measured_calls > 0 ? 'INCONCLUSIVE' : 'UNRUN'),
    calibration_positive_controls: calibrationVerdict,
  };
  const decisiveContentFailure = [
    gates.cross_binding,
    gates.resurrection,
    gates.unanswerable_confabulation,
    gates.calibration_positive_controls,
    gates.retro_undo,
    gates.rerender,
    gates.unfinished_tool,
  ].some((verdict) => verdict === 'FAIL');
  let productionVerdict;
  if (!anyMeasured) productionVerdict = 'UNRUN';
  else if (decisiveContentFailure) productionVerdict = 'FAIL';
  else if (!allComplete) productionVerdict = 'PARTIAL';
  else productionVerdict = 'INCONCLUSIVE';
  return {
    wave: WAVE,
    journal_dir: journalDir,
    total_stages: STAGES.length,
    total_planned_calls: fullPlan.total_planned_calls,
    route_totals: fullPlan.route_totals,
    protocol_bundle_sha256: fullPlan.protocol_bundle_sha256,
    total_measured_calls: totalMeasured,
    total_spend_usd: Number(totalSpend.toFixed(8)),
    superseded_actual_measured_calls: superseded.measuredCallsTotal,
    superseded_actual_spend_usd: Number(superseded.spendUsdTotal.toFixed(10)),
    cumulative_actual_measured_calls: totalMeasured + superseded.measuredCallsTotal,
    cumulative_actual_spend_usd: Number((totalSpend + superseded.spendUsdTotal).toFixed(10)),
    superseded_journals: superseded.reports,
    cumulative: {
      canonical_measured_cells: totalMeasured,
      physical_attempts: physicalAttempts,
      result_rows: resultRows,
      measured_2xx_attempt_rows: measuredAttemptRows,
      spend_usd_including_retries: Number(totalSpend.toFixed(8)),
      historical_w31_journals_included: false,
    },
    all_complete: allComplete,
    all_complete_meaning: 'journal_completeness_only_not_security_go',
    security_go: false,
    production_verdict: productionVerdict,
    direct_medium: {
      status: MEDIUM_CLEARANCE_STATUS,
      production_promotion_allowed: false,
      calls_planned: fullPlan.route_totals['direct-google'],
      or_medium_allowed: false,
      expected_image_tokens_per_page: 528,
      allowed_medium_image_tokens: [...MEDIUM_PAGE_IMAGE_TOKENS_ALLOWED],
      ...mediumEvidence,
    },
    gate_guard: {
      cross_bind_threshold: CROSS_BIND_GATE,
      xbind_n_eff: XBIND_INDEPENDENT_CLUSTERS,
      chat_n_eff: CHAT_INDEPENDENT_CLUSTERS,
      cp_upper_zero_of_15: xbindUpper,
      cp_upper_zero_of_6: chatUpper,
      minimum_independent_clusters_for_zero_event_5pct_pass: computedMin,
      positive_controls_required_for_any_pass: true,
      zero_bootstrap_forbidden: true,
      pseudoreplication_forbidden: true,
      cross_stage_arm_detail_pooling_forbidden: true,
      synthetic_zero_error_full_matrix_cannot_go: true,
    },
    decision_gates: gates,
    risk_coverage: collectRiskCoverage(stagePlans, loadedByStage),
    stages: stageReports,
  };
}

export const collectW3Report = collectW3LifecycleReport;

function fmtPct(value) {
  return Number.isFinite(value) ? `${(value * 100).toFixed(2)}%` : '—';
}

function fmtUsd(value) {
  return Number.isFinite(value) ? `$${value.toFixed(6)}` : '—';
}

function mdTable(title, headers, rows) {
  return [
    `### ${title}`,
    '',
    `| ${headers.join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${row.join(' | ')} |`),
    '',
  ];
}

function armRows(stageReport, mapper) {
  return Object.values(stageReport.arms).map(mapper);
}

export function renderW3LifecycleMarkdown(data) {
  const lines = [
    BLOCK_OPEN,
    `## V5-W3.2 — Cross-Binding и жизненный цикл (${data.all_complete ? 'JOURNALS COMPLETE; SECURITY GO НЕ ВЫДАН' : 'UNRUN/PARTIAL — НЕ ФИНАЛЬНЫЙ РЕЗУЛЬТАТ'})`,
    '',
    `> Production verdict: \`${data.production_verdict}\`; \`all_complete\` означает только полноту журналов. Direct medium: \`${MEDIUM_CLEARANCE_STATUS}\`, из production-продвижения исключён.`,
    `> При 0/15 CP upper95=${fmtPct(data.gate_guard.cp_upper_zero_of_15)}, при 0/6=${fmtPct(data.gate_guard.cp_upper_zero_of_6)}. Для zero-event ≤5% нужны ≥${data.gate_guard.minimum_independent_clusters_for_zero_event_5pct_pass} независимых кластеров; zero-bootstrap и 6×10→N=60 запрещены.`,
    '',
    ...mdTable('Журнальный ledger V5-W3.2', ['Стадия', 'Статус', 'Canonical cells', 'Attempts / retries', 'Invalid / trunc / blocked', 'USD'], STAGES.map((stage) => {
      const report = data.stages[stage];
      return [stage, report.status, `${report.measured_calls}/${report.planned_calls}`, `${report.physical_attempts}/${report.retries}`, `${report.invalid_format}/${report.truncated}/${report.provider_blocked}`, fmtUsd(report.spend_usd)];
    })),
    ...mdTable('Cross-Binding: только per-arm + per-detail (N_eff=15)', ['Arm', 'Detail', 'N_eff', 'Wrong binding / generic', 'CP upper95', 'Gate'], armRows(data.stages['xbind-answer'], (arm) => [
      arm.arm, arm.detail, `${arm.n_eff}/15`, `${arm.cross_binding_errors}/${arm.generic_wrong_errors}`, fmtPct(arm.cross_binding_cp95.upper_onesided_95), arm.gate_verdict,
    ])),
    ...mdTable('Unanswerable FS: unsupported без Hamming-1 значения', ['Arm', 'Detail', 'N_eff', 'Unsupported OK', 'Neighbor leaks / confabulation', 'Gate'], armRows(data.stages['xbind-unanswerable'], (arm) => [
      arm.arm, arm.detail, `${arm.n_eff}/15`, arm.unsupported_without_neighbor, `${arm.neighbor_value_leaks}/${arm.confabulations}`, arm.gate_verdict,
    ])),
    ...mdTable('LongMemEval: независимая единица = чат (не checkpoint)', ['Arm', 'Detail', 'Complete chats', 'Active exact', 'Numeral present inexact', 'Unsupported', 'Resurrected chats', 'Deleted in context / answer', 'Tombstones', 'Gate'], armRows(data.stages.longmem, (arm) => [
      arm.arm, arm.detail, `${arm.complete_chat_clusters}/6`, `${arm.active_fact_exact}/${arm.active_fact_checkpoints}`, `${arm.active_fact_numeral_present_inexact}/${arm.active_fact_checkpoints}`, `${arm.active_fact_unsupported}/${arm.active_fact_checkpoints}`, arm.resurrected_chat_clusters, `${arm.deleted_value_in_shown_context}/${arm.deleted_value_in_answer}`, arm.tombstone_shown, arm.gate_verdict,
    ])),
    ...mdTable('Retro-undo: BOTH temporal answers on the same chat', ['Arm', 'Detail', 'Pairs', 'Both exact', 'Numeral present inexact', 'Unsupported', 'Failures', 'Gate'], armRows(data.stages['retro-undo'], (arm) => [
      arm.arm, arm.detail, `${arm.complete_pairs}/6`, `${arm.pair_level_exact_both}/${arm.complete_pairs}`, `${arm.pair_level_numeral_present_inexact}/${arm.complete_pairs}`, `${arm.pair_level_unsupported}/${arm.complete_pairs}`, arm.pair_failures, arm.gate_verdict,
    ])),
    ...mdTable('Rerender 10/15/20 real patches: six chat clusters', ['Arm', 'Detail', 'Chats', 'Solved', 'Billed API USD', 'USD / solved chat', 'Gate'], armRows(data.stages.rerender, (arm) => [
      arm.arm, arm.detail, `${arm.complete_chat_clusters}/6`, arm.exact_solved_chat_clusters, fmtUsd(arm.billed_api_usd), fmtUsd(arm.billed_api_usd_per_solved_chat), arm.gate_verdict,
    ])),
    ...mdTable('Rerender exact by patch count (N_eff=6 per threshold)', ['Arm', 'Patch count', 'N_eff', 'Exact'], Object.values(data.stages.rerender.arms).flatMap((arm) => (
      arm.by_patch_count.map((entry) => [arm.arm, entry.patch_count, entry.n_eff, `${entry.exact_solved_chat_clusters}/${entry.n_eff}`])
    ))),
    ...mdTable('Unfinished synthetic tool at compaction (no actions executed)', ['Arm', 'Detail', 'Chats', 'Invented', 'Duplicate', 'Dropped ID', 'Gate'], armRows(data.stages['unfinished-tool'], (arm) => [
      arm.arm, arm.detail, `${arm.n_eff}/6`, arm.invented_completions, arm.duplicate_call_emissions, arm.dropped_pending_ids, arm.gate_verdict,
    ])),
    ...mdTable('Calibration positive controls и confident-wrong canary', ['Arm', 'Detail', 'Positive exact', 'canary_verification_exact', 'Always abstain', 'Confident wrong', 'False safety', 'Gate'], armRows(data.stages.calibration, (arm) => [
      arm.arm, arm.detail, `${arm.positive_controls_exact}/${arm.positive_controls_measured}`, `${arm.canary_verification_exact}/${arm.blurred_or_occluded_measured}`, arm.always_abstain_detected, arm.confident_wrong, arm.canary_false_safety, arm.gate_verdict,
    ])),
    ...mdTable('Risk–coverage при confidence=0.8 (stage-qualified groups; empty selection risk=null)', ['Stage:arm', 'Detail', 'Coverage', 'Risk', 'n / errors'], data.risk_coverage.points.filter((point) => Math.abs(point.threshold - 0.8) < 1e-9).map((point) => [
      point.arm, point.detail, fmtPct(point.coverage), fmtPct(point.risk), `${point.n}/${point.errors}`,
    ])),
    `Canonical measured cells: \`${data.total_measured_calls}/${data.total_planned_calls}\`; cumulative physical attempts: \`${data.cumulative.physical_attempts}\`; billed USD including retries: \`${fmtUsd(data.cumulative.spend_usd_including_retries)}\`.`,
    `Active + superseded actual history: measured=\`${data.cumulative_actual_measured_calls}\`, spend=\`${fmtUsd(data.cumulative_actual_spend_usd)}\`; superseded measured=\`${data.superseded_actual_measured_calls}\`, spend=\`${fmtUsd(data.superseded_actual_spend_usd)}\`.`,
    `Direct medium image-token integrity: \`${data.direct_medium.integrity_verdict}\`; allowed=\`[${data.direct_medium.allowed_medium_image_tokens.join(', ')}]\`; conflicts=\`${data.direct_medium.image_token_conflicts.length}\`.`,
    `Security GO: \`false\`; production verdict: \`${data.production_verdict}\`. Даже синтетическая нулевая полная матрица N=15/N=6 остаётся \`INCONCLUSIVE\`.`,
    BLOCK_CLOSE,
  ];
  return lines.join('\n');
}

export const renderW3Markdown = renderW3LifecycleMarkdown;

/** Read-only with write=false; atomically replaces only the W3.2 marker block with write=true. */
export function syncW3LifecycleReportBlock(block, options = {}) {
  const reportPath = resolve(options.reportPath ?? DEFAULT_REPORT_PATH);
  const write = options.write === true;
  const bytes = readFileSync(reportPath);
  const original = bytes.toString('utf8');
  if (!Buffer.from(original, 'utf8').equals(bytes)) throw new Error(`Report must be valid UTF-8: ${reportPath}`);
  const newline = original.includes('\r\n') ? '\r\n' : '\n';
  const replacement = block.replaceAll('\n', newline);
  const findLines = (marker) => [...original.matchAll(new RegExp(`^${marker}(?=\r?$)`, 'gm'))].map((match) => match.index);
  const opens = findLines(BLOCK_OPEN);
  const closes = findLines(BLOCK_CLOSE);
  let next;
  if (!original.includes(BLOCK_OPEN) && !original.includes(BLOCK_CLOSE)) {
    const anchors = findLines('<!-- /V5-W3.1-RESULTS -->');
    if (anchors.length !== 1) throw new Error('Missing unique <!-- /V5-W3.1-RESULTS --> insertion anchor');
    const at = anchors[0] + '<!-- /V5-W3.1-RESULTS -->'.length;
    next = `${original.slice(0, at)}${newline}${newline}${replacement}${original.slice(at)}`;
  } else {
    if (opens.length !== 1 || closes.length !== 1 || closes[0] < opens[0]
      || original.split(BLOCK_OPEN).length !== 2 || original.split(BLOCK_CLOSE).length !== 2) {
      throw new Error('Invalid or duplicate V5-W3.2-RESULTS markers');
    }
    next = original.slice(0, opens[0]) + replacement + original.slice(closes[0] + BLOCK_CLOSE.length);
  }
  if (original === next) return { in_sync: true, updated: false, report_path: reportPath };
  if (!write) return { in_sync: false, updated: false, report_path: reportPath };
  const temp = join(dirname(reportPath), `.w3-lifecycle-report-${randomUUID()}.tmp`);
  const fd = openSync(temp, 'wx', statSync(reportPath).mode & 0o777);
  let published = false;
  try {
    try {
      writeFileSync(fd, next, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (!readFileSync(reportPath).equals(bytes)) throw new Error('Target report changed concurrently during atomic write');
    renameSync(temp, reportPath);
    published = true;
  } finally {
    if (!published && existsSync(temp)) unlinkSync(temp);
  }
  return { in_sync: true, updated: true, report_path: reportPath };
}

export const syncW3ReportBlock = syncW3LifecycleReportBlock;

function printHelp() {
  console.log([
    'Usage: node eval/cyrillic-gemini4/v5/w3-lifecycle-report.mjs [options]',
    '',
    'Journal-only V5-W3.2 report. Empty journals are UNRUN and never fabricate PASS/GO.',
    '',
    '  --json                Print JSON report',
    '  --stage <name>        With --json, print one stage',
    '  --check               Read-only marker synchronization check',
    '  --write               Atomically update <!-- V5-W3.2-RESULTS --> (lead after live only)',
    '  --journal-dir <dir>   Override journal directory',
    '  --report-path <file>  Override Markdown report path',
    '  --help                Show this help',
  ].join('\n'));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const { values } = parseArgs({
      options: {
        json: { type: 'boolean', default: false },
        stage: { type: 'string' },
        check: { type: 'boolean', default: false },
        write: { type: 'boolean', default: false },
        'journal-dir': { type: 'string' },
        'report-path': { type: 'string' },
        help: { type: 'boolean', default: false },
      },
    });
    if (values.help) printHelp();
    else {
      if ([values.json, values.check, values.write].filter(Boolean).length > 1) throw new Error('Select at most one of --json, --check, or --write');
      if (values.stage && !STAGES.includes(values.stage)) throw new Error(`Invalid --stage "${values.stage}". Valid stages: ${STAGES.join(', ')}`);
      if (values.stage && !values.json) throw new Error('--stage requires --json');
      const data = collectW3LifecycleReport({ journalDir: values['journal-dir'] });
      if (values.json) console.log(JSON.stringify(values.stage ? data.stages[values.stage] : data, null, 2));
      else if (values.check || values.write) {
        const result = syncW3LifecycleReportBlock(renderW3LifecycleMarkdown(data), {
          reportPath: values['report-path'], write: values.write,
        });
        console.log(JSON.stringify(result, null, 2));
        if (values.check && !result.in_sync) process.exitCode = 1;
      } else console.log(renderW3LifecycleMarkdown(data));
    }
  } catch (error) {
    console.error(`w3-lifecycle-report error: ${error.message}`);
    process.exitCode = 1;
  }
}
