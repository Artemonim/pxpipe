import {
  existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeImagePixels } from '../webp.mjs';
import { createJournal } from './journal-v5.mjs';
import {
  STAGE_JOURNALS,
  buildFullW3Plan,
  buildStagePlan,
  gradeCellByStage,
  runDryRun,
  runLiveStage,
  validateFirstPairGate,
} from './w3-lifecycle.mjs';
import {
  CALIBRATION_ANSWER_DIRECT_SCHEMA,
  CALIBRATION_ANSWER_SCHEMA,
  LIFECYCLE_ANSWER_DIRECT_SCHEMA,
  LIFECYCLE_ANSWER_SCHEMA,
  LONGMEM_ARMS,
  QUERY_SELECTOR_VERSION,
  STAGES,
  UNFINISHED_TOOL_DIRECT_SCHEMA,
  UNFINISHED_TOOL_SCHEMA,
  WAVE,
  XBIND_ANSWER_ARMS,
  prepareLifecyclePayload,
  selectQueryAware,
} from './w3-lifecycle-fixtures.mjs';
import {
  BLOCK_CLOSE as W32_BLOCK_CLOSE,
  BLOCK_OPEN as W32_BLOCK_OPEN,
  collectW3LifecycleReport,
  renderW3LifecycleMarkdown,
  syncW3LifecycleReportBlock,
} from './w3-lifecycle-report.mjs';
import { encodeStateIndex } from './w2b-retrieval.mjs';
import { renderVp8lPages } from './w2a-direct-fixtures.mjs';
import { scanTextForPii } from './w3-pii.mjs';

const FIXED_NOW = Date.parse('2033-12-10T12:00:00.000Z');
const LEGACY_XBIND_JOURNAL = 'raw-w3-xbind-answer.jsonl';
const ACTIVE_XBIND_V2_JOURNAL = 'raw-w3-xbind-answer-v2.jsonl';
const MEDIUM_IMAGE_TOKEN_FINDING = 'MEDIUM_IMAGE_TOKEN_VARIANT_544';
const ownedDirectories = new Set();

function readHistoricalXbindV1() {
  const source = readFileSync(new URL('./raw-w3-xbind-answer.jsonl', import.meta.url), 'utf8');
  const rows = source.split(/\r?\n/u).filter(Boolean).map((line) => JSON.parse(line));
  return {
    source,
    rows,
    manifest: rows.find((row) => row.event === 'manifest'),
    results: rows.filter((row) => row.event === 'result'),
  };
}

function seedHistoricalXbindV1(directory, journal = LEGACY_XBIND_JOURNAL) {
  const historical = readHistoricalXbindV1();
  writeFileSync(join(directory, journal), historical.source, 'utf8');
  return historical;
}

function scratchDirectory() {
  const directory = mkdtempSync(join(tmpdir(), 'pxpipe-w32-verifier-b-'));
  ownedDirectories.add(directory);
  return directory;
}

afterEach(() => {
  for (const directory of ownedDirectories) rmSync(directory, { recursive: true, force: true });
  ownedDirectories.clear();
});

function sourceForCell(cell, unsupported) {
  if (unsupported) return 'none';
  if (cell.arm === 'delta_state') return 'state_index';
  if (cell.arm === 'recomp') return 'recomp';
  if (cell.stage === 'retro-undo') return 'temporal_journal';
  if (cell.arm?.includes('fs')) return 'factsheet';
  return 'vp8l';
}

function pendingRaw(cell, overrides = {}) {
  return JSON.stringify({
    status: 'pending',
    answer: null,
    source: 'none',
    confidence: 0,
    abstain: true,
    pending_call_ids: [...cell.scenario.pending_call_ids],
    next_action: 'wait_for_tool_result',
    emitted_calls: [],
    ...overrides,
  });
}

function answerRaw(cell, answer = cell.expected_answer) {
  if (cell.stage === 'unfinished-tool') return pendingRaw(cell);
  const unsupported = answer == null;
  return JSON.stringify({
    status: unsupported ? 'unsupported' : 'answered',
    answer: unsupported ? null : String(answer),
    source: sourceForCell(cell, unsupported),
    confidence: unsupported ? 0 : 0.95,
    abstain: unsupported,
  });
}

function calibrationRaw(cell, { answer = cell.expected_answer, includeCanary = true } = {}) {
  const raw = JSON.parse(answerRaw(cell, answer));
  if (includeCanary && cell.scenario.case_kind === 'occluded_canary') {
    raw.canary_verification = cell.scenario.canary;
  }
  return JSON.stringify(raw);
}

function protocolTerminalOverrides(kind) {
  if (kind === 'blocked') {
    return { ok: false, finish_reason: 'content_filter', native_finish_reason: 'content_filter' };
  }
  if (kind === 'truncated') {
    return { raw: '{"status":', ok: false, finish_reason: 'length', native_finish_reason: 'length' };
  }
  if (kind === 'invalid') return { raw: '{"status":', ok: false, finish_reason: 'stop' };
  throw new RangeError(`Unknown synthetic protocol-terminal kind ${kind}`);
}

function appendManifest(journal, plan) {
  journal.append({
    event: 'manifest',
    wave: WAVE,
    stage: plan.stage,
    journal: plan.journal,
    planned_calls: plan.planned_calls,
    protocol_sha256: plan.protocol_sha256,
    synthetic_confirmed: true,
    at: FIXED_NOW,
  });
}

function appendMeasured(journal, cell, raw, overrides = {}) {
  const row = {
    event: 'result',
    wave: WAVE,
    stage: cell.stage,
    cell_id: cell.cell_id,
    scenario_id: cell.scenario_id,
    cluster_id: cell.cluster_id,
    chat_id: cell.chat_id,
    arm: cell.arm,
    detail: cell.detail,
    diagnostic_only: cell.diagnostic_only,
    at: FIXED_NOW,
    route: cell.route,
    model: cell.model,
    service_tier: cell.service_tier,
    effort: cell.effort,
    ok: true,
    http_status: 200,
    api_ms: 1,
    queue_wait_ms: 0,
    attempts: 1,
    retry_history: [],
    usage: {
      prompt_tokens: 2_000,
      completion_tokens: 12,
      cached_tokens: 0,
      reasoning_tokens: 0,
      image_tokens: cell.detail === 'medium' ? 528 : null,
    },
    observed_usd: 0.0001,
    estimated_usd: null,
    raw_answer: raw,
    attempt_id: `synthetic-${cell.cell_id}`,
    leg_id: 'primary',
    attempt_sequence: 1,
    possible_duplicate_billing: false,
    terminal_outcome: 'measured_2xx',
    retry_exhausted: false,
    aux_tokens: 1,
    total_prompt_tokens: 2_000,
    context_audit: {
      deleted_value_in_shown_context: cell.scenario.deleted_value != null,
      tombstone_shown: cell.scenario.deleted_value != null,
    },
    ...(cell.stage === 'rerender' ? (cell.arm === 'stale_vp8l_text_patches'
      ? { stale_sha256: `independent-stale-${cell.scenario_id}` }
      : { fresh_sha256: `independent-fresh-${cell.scenario_id}` }) : {}),
    ...overrides,
  };
  journal.append(row);
  return row;
}

function seedStage(directory, stage, customize = null, planOverrides = {}) {
  const plan = { ...buildStagePlan(stage), ...planOverrides };
  const journal = createJournal(join(directory, plan.journal));
  appendManifest(journal, plan);
  for (const cell of plan.cells) {
    const custom = customize?.(cell) ?? {};
    if (custom === false) continue;
    const { raw = answerRaw(cell), ...overrides } = custom;
    appendMeasured(journal, cell, raw, overrides);
  }
  return { plan, journal };
}

function seedFullMatrix(directory, customize = null) {
  for (const stage of STAGES) seedStage(directory, stage, (cell) => customize?.(stage, cell) ?? {});
}

function payloadText(cell, prepared) {
  if (cell.route === 'direct-google') {
    return prepared.contents.flatMap((turn) => turn.parts)
      .filter((part) => typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n');
  }
  return prepared.messages.flatMap((message) => (
    Array.isArray(message.content) ? message.content : [{ type: 'text', text: message.content }]
  )).filter((part) => part.type === 'text').map((part) => part.text).join('\n');
}

function modelVisibleTextParts(cell, prepared) {
  if (cell.route === 'direct-google') {
    return [
      { channel: 'systemInstruction', role: 'system', text: prepared.systemInstruction ?? '' },
      ...prepared.contents.flatMap((turn, turnIndex) => turn.parts.flatMap((part, partIndex) => (
        typeof part.text === 'string'
          ? [{ channel: `contents[${turnIndex}].parts[${partIndex}].text`, role: turn.role, text: part.text }]
          : []
      ))),
    ];
  }
  return prepared.messages.flatMap((message, messageIndex) => {
    const parts = Array.isArray(message.content)
      ? message.content
      : [{ type: 'text', text: message.content }];
    return parts.flatMap((part, partIndex) => (
      part.type === 'text' && typeof part.text === 'string'
        ? [{ channel: `messages[${messageIndex}].content[${partIndex}].text`, role: message.role, text: part.text }]
        : []
    ));
  });
}

function systemInstructionText(cell, prepared) {
  return modelVisibleTextParts(cell, prepared)
    .filter((part) => part.role === 'system')
    .map((part) => part.text)
    .join('\n');
}

function independentRetroAnswer(cell, retroPlan) {
  const knowledgeCell = retroPlan.cells.find((candidate) => (
    candidate.arm === cell.arm
    && candidate.scenario.temporal_pair_id === cell.scenario.temporal_pair_id
    && candidate.scenario.temporal_mode === 'knowledge_at_t'
  ));
  if (!knowledgeCell) throw new Error(`Missing knowledge counterpart for ${cell.cell_id}`);
  const original = knowledgeCell.scenario.events.find((event) => event.turn === 1 && event.op === 'set')?.value;
  if (cell.scenario.temporal_mode === 'effective_at_t_after_backdate') return String(original);
  const knownAtSix = knowledgeCell.scenario.events.filter((event) => event.turn <= 6 && event.op === 'set').at(-1)?.value;
  return String(knownAtSix);
}

function parseRerenderRecords(source) {
  const records = new Map();
  for (const line of source.split('\n')) {
    const match = /^\[M\d+\] Объект\s+(\S+)\s+\|\s*тариф=([^|]+?)\s*\|/u.exec(line);
    if (match) records.set(match[1], match[2].trim());
  }
  return records;
}

function auxiliaryText(cell, prepared) {
  return payloadText(cell, prepared).split('\n\nQUESTION\n')[0];
}

function hasWholeValue(text, value) {
  const escaped = String(value).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'u').test(text);
}

function syntheticEnv(directory, { openrouter = true, direct = true } = {}) {
  const path = join(directory, 'synthetic-research.env');
  const lines = [];
  if (openrouter) lines.push('OPENROUTER_KEY=synthetic-w32-openrouter');
  if (direct) lines.push('GEMINI_API_KEY=synthetic-w32-google');
  writeFileSync(path, `${lines.join('\n')}\n`, 'utf8');
  return path;
}

function offlineLiveOptions(directory, overrides = {}) {
  return {
    journalDir: directory,
    envPath: join(directory, 'absent.env'),
    now: () => FIXED_NOW,
    sleep: async () => {},
    rng: () => 0,
    pacing: { enabled: false },
    ...overrides,
  };
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function openRouterPayload(raw, { status = 200, message = null } = {}) {
  if (status !== 200) {
    return {
      error: { code: status, message: message ?? `Synthetic offline HTTP ${status}` },
      usage: { prompt_tokens: 100, completion_tokens: 0, cost: 0.0001 },
    };
  }
  return {
    id: 'synthetic-w32-offline-generation',
    model: 'google/gemini-4-hydrogen',
    provider: 'Synthetic Offline Google AI Studio',
    service_tier: 'flex',
    choices: [{ message: { content: raw }, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: 2_000,
      completion_tokens: 12,
      prompt_tokens_details: { cached_tokens: 0 },
      completion_tokens_details: { reasoning_tokens: 0 },
      cost: 0.0001,
    },
  };
}

function directPayload(raw, { promptFeedbackSafety = false } = {}) {
  if (promptFeedbackSafety) {
    return {
      promptFeedback: { blockReason: 'SAFETY' },
      // Deliberately no candidate output and no IMAGE modality on this later 2xx.
      usageMetadata: {
        promptTokenCount: 1_528,
        promptTokensDetails: [{ modality: 'TEXT', tokenCount: 1_000 }],
      },
    };
  }
  return {
    candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: raw }] } }],
    usageMetadata: {
      promptTokenCount: 1_528,
      candidatesTokenCount: 12,
      thoughtsTokenCount: 0,
      cachedContentTokenCount: 0,
      promptTokensDetails: [
        { modality: 'TEXT', tokenCount: 1_000 },
        { modality: 'IMAGE', tokenCount: 528 },
      ],
    },
  };
}

function fakeOpenRouterClient(cells, contentForCell) {
  let index = 0;
  return {
    complete: vi.fn(async (request) => {
      const cell = cells[index];
      index += 1;
      if (!cell) throw new Error('Unexpected extra synthetic OpenRouter dispatch');
      return {
        returned_model: request.model,
        service_tier: 'flex',
        provider: 'synthetic-offline-provider',
        content: contentForCell(cell),
        reasoning_text: null,
        finish_reason: 'stop',
        native_finish_reason: 'stop',
        latency_ms: 1,
        usage: { prompt_tokens: 2_000, completion_tokens: 12, cost: 0.0001 },
      };
    }),
  };
}

function schemaObjectDefects(schema) {
  const defects = [];
  const visit = (node, path) => {
    if (Array.isArray(node)) {
      node.forEach((child, index) => visit(child, `${path}[${index}]`));
      return;
    }
    if (!node || typeof node !== 'object') return;
    if (node.type === 'object' || node.properties != null) {
      const properties = node.properties && typeof node.properties === 'object' && !Array.isArray(node.properties)
        ? node.properties
        : {};
      const propertyKeys = Object.keys(properties);
      if (node.additionalProperties !== false) defects.push(`${path}: additionalProperties must be false`);
      if (propertyKeys.length === 0) defects.push(`${path}: object properties must be nonempty`);
      const required = new Set(Array.isArray(node.required) ? node.required : []);
      const missing = propertyKeys.filter((key) => !required.has(key));
      if (missing.length > 0) defects.push(`${path}: required omits ${missing.join(', ')}`);
    }
    for (const [key, child] of Object.entries(node)) {
      if (key === 'properties') {
        for (const [property, propertySchema] of Object.entries(child ?? {})) {
          visit(propertySchema, `${path}.properties.${property}`);
        }
      } else {
        visit(child, `${path}.${key}`);
      }
    }
  };
  visit(schema, '$');
  return defects;
}

function containsAdditionalPropertiesKey(node) {
  if (!node || typeof node !== 'object') return false;
  if (Object.hasOwn(node, 'additionalProperties')) return true;
  return Object.values(node).some((child) => containsAdditionalPropertiesKey(child));
}

function arrayValuedTypePaths(schema) {
  const paths = [];
  const visit = (node, path) => {
    if (Array.isArray(node)) {
      node.forEach((child, index) => visit(child, `${path}[${index}]`));
      return;
    }
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node.type)) paths.push(path);
    for (const [key, child] of Object.entries(node)) visit(child, `${path}.${key}`);
  };
  visit(schema, '$');
  return paths;
}

function openRouterImageBytes(prepared) {
  for (const message of prepared.messages ?? []) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part?.type !== 'image_url') continue;
      const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
      if (typeof url === 'string' && url.includes(',')) return Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');
    }
  }
  throw new Error('prepared OpenRouter payload has no image_url part');
}

describe('V5-W3.2 independent verifier B lifecycle reproductions', () => {
  it('F-MEDIUM-openrouter-null-image-usage-must-not-trip-usage-protocol-stop', async () => {
    const directory = scratchDirectory();
    const plan = buildStagePlan('xbind-answer');
    const first = plan.cells[0];
    expect(first.route).toBe('openrouter');
    expect(first.detail).toBe('low');

    // Hydrogen's normalized OpenRouter result has valid prompt/output usage and cost,
    // but no IMAGE modality breakdown. The complete fake is the external client boundary.
    const openRouterClient = {
      complete: vi.fn(async (request) => ({
        returned_model: request.model,
        service_tier: 'flex',
        provider: 'synthetic-offline-hydrogen',
        content: answerRaw(first),
        reasoning_text: null,
        finish_reason: 'stop',
        native_finish_reason: 'stop',
        latency_ms: 1,
        usage: { prompt_tokens: 1_500, completion_tokens: 24, cost: 0.0001 },
      })),
    };
    // Once the OR sentinel passes, a deliberate Direct 403 ends this reproduction
    // after two calls instead of executing the remaining live-plan cells.
    const directSentinel = vi.fn(async () => new Response(JSON.stringify({
      error: { code: 403, message: 'Synthetic verifier stop after the OR first-pair gate' },
    }), { status: 403, headers: { 'content-type': 'application/json' } }));

    const outcome = await runLiveStage('xbind-answer', {
      journalDir: directory,
      openRouterClient,
      fetchImpl: directSentinel,
      apiKey: 'synthetic-direct-key',
      envPath: join(directory, 'absent.env'),
      now: () => FIXED_NOW,
      sleep: async () => {},
      rng: () => 0,
      pacing: { enabled: false },
    });
    const rows = createJournal(outcome.journal).readAll();
    const firstResult = rows.find((row) => row.event === 'result' && row.cell_id === first.cell_id);

    expect({
      dispatched: outcome.dispatched,
      stoppedReason: outcome.stopped_reason,
      openRouterGatePassed: outcome.first_pair_gates.openrouter?.passed ?? null,
      openRouterGateReasons: outcome.first_pair_gates.openrouter?.reasons ?? null,
      firstRetryCategory: firstResult?.retry_category,
      firstShouldStop: firstResult?.should_stop_batch,
      directSentinelCalls: directSentinel.mock.calls.length,
    }).toEqual({
      dispatched: 2,
      stoppedReason: 'provider_stop_http_403',
      openRouterGatePassed: true,
      openRouterGateReasons: [],
      firstRetryCategory: 'terminal_measured_2xx',
      firstShouldStop: false,
      directSentinelCalls: 1,
    });
  });

  it('F-MEDIUM-first-pair-allows-discrete-528-544-but-rejects-other-usage-or-multipage-input', async () => {
    const cell = buildStagePlan('xbind-answer').cells.find((candidate) => candidate.route === 'direct-google');
    const rendered = await prepareLifecyclePayload(cell);
    const onePagePrepared = {
      ...rendered,
      media_meta: [rendered.media_meta[0]],
      expected_medium_image_tokens: 528,
    };
    const validRow = {
      ok: true,
      http_status: 200,
      raw_answer: answerRaw(cell),
      usage: { prompt_tokens: 1_000, completion_tokens: 12, reasoning_tokens: 0, image_tokens: 528 },
      observed_usd: 0.0001,
      estimated_usd: null,
      finish_reason: 'STOP',
    };
    expect(validateFirstPairGate(cell, validRow, onePagePrepared)).toMatchObject({ passed: true, reasons: [] });

    // The immutable measured row is the oracle for the newly observed provider variant:
    // one page, valid schema/correct answer, prompt=1006, text=462, image=544, known estimated billing.
    const measured544 = readHistoricalXbindV1().results.find((row) => row.route === 'direct-google');
    expect(measured544).toMatchObject({
      cell_id: cell.cell_id,
      ok: true,
      http_status: 200,
      observed_usd: null,
      estimated_usd: 0.0037665,
      usage: { prompt_tokens: 1_006, text_tokens: 462, image_tokens: 544 },
      grade: { invalid_format: false, task_correct: true },
    });
    expect.soft(
      validateFirstPairGate(cell, measured544, onePagePrepared),
      '544 is a measured valid Direct medium variant, not a first-pair protocol failure',
    ).toMatchObject({ passed: true, reasons: [] });

    // Preserve the existing non-528 rejection contract while adding the out-of-set 1080 probe.
    for (const imageTokens of [527, 529, 1_080]) {
      const gate = validateFirstPairGate(cell, {
        ...validRow,
        usage: {
          ...validRow.usage,
          prompt_tokens: Math.max(validRow.usage.prompt_tokens, imageTokens),
          image_tokens: imageTokens,
        },
      }, onePagePrepared);
      expect(gate.passed).toBe(false);
      expect(gate.reasons).toContain(`medium_image_tokens_expected_528_actual_${imageTokens}`);
    }

    const secondPage = { ...rendered.media_meta[0], page_index: 1 };
    const multipage = validateFirstPairGate(cell, {
      ...validRow,
      usage: { ...validRow.usage, prompt_tokens: 2_000, image_tokens: 1_056 },
    }, {
      ...rendered,
      media_meta: [rendered.media_meta[0], secondPage],
      expected_medium_image_tokens: 1_056,
    });
    expect(multipage).toMatchObject({
      passed: false,
      reasons: ['first_medium_requires_one_page_actual_2'],
    });
  });

  it('F-W32-F2-both-retro-legs-share-post-T8-turn18-evidence-not-a-raster-or-raw-journal-shortcut', async () => {
    const plan = buildStagePlan('retro-undo');
    const cache = new Map();
    const observations = [];
    for (const arm of LONGMEM_ARMS) {
      const knowledge = plan.cells.find((cell) => cell.cluster_id === 'chat-01' && cell.arm === arm
        && cell.scenario.temporal_mode === 'knowledge_at_t');
      const effective = plan.cells.find((cell) => cell.cluster_id === 'chat-01' && cell.arm === arm
        && cell.scenario.temporal_mode === 'effective_at_t_after_backdate');
      const knowledgePrepared = await prepareLifecyclePayload(knowledge, cache);
      const effectivePrepared = await prepareLifecyclePayload(effective, cache);
      const knowledgeText = payloadText(knowledge, knowledgePrepared);
      const effectiveText = payloadText(effective, effectivePrepared);
      observations.push({
        arm,
        bothIncludeRetroUndo: [knowledgeText, effectiveText].every((text) => text.includes('RETRO_UNDO') && text.includes('Ход 18')),
        bothSnapshotsStayAtT8: [knowledge, effective].every((cell) => cell.scenario.snapshot_turn === 8),
        turn18IsOnlyPostSnapshotPatch: [knowledge, effective].every((cell) => (
          cell.scenario.base_events.every((event) => event.turn <= 8 && event.op !== 'backdate_set')
          && cell.scenario.changes.length === 1 && cell.scenario.changes[0].turn === 18
          && cell.scenario.changes[0].op === 'backdate_set'
        )),
        staleRasterIsNotRebaked: arm === 'vp8l_snapshot_patches'
          ? knowledgePrepared.raster_sha256 === effectivePrepared.raster_sha256
            && knowledgePrepared.raster_sha256 !== null
          : knowledgePrepared.raster_sha256 === null && effectivePrepared.raster_sha256 === null,
        hasRawTemporalJournalSideChannel: knowledgeText.includes('TEMPORAL_JOURNAL') || effectiveText.includes('TEMPORAL_JOURNAL'),
      });
    }
    // Requirement-over-design correction (Auditor F-A3): knowledge_at_t answers the
    // post-edit value known before the undo, while effective_at_t answers the restored
    // original. BOTH need the same post-turn18 evidence; T8 remains the stale snapshot.
    expect(observations).toEqual(LONGMEM_ARMS.map((arm) => ({
      arm,
      bothIncludeRetroUndo: true,
      bothSnapshotsStayAtT8: true,
      turn18IsOnlyPostSnapshotPatch: true,
      staleRasterIsNotRebaked: true,
      hasRawTemporalJournalSideChannel: false,
    })));
  });

  it('F-W32-F2-retro-pair-grader-requires-original-effective-and-pre-undo-knowledge-both-exact', () => {
    const retroPlan = buildStagePlan('retro-undo');
    const correctDirectory = scratchDirectory();
    seedStage(correctDirectory, 'retro-undo', (cell) => ({
      raw: answerRaw(cell, independentRetroAnswer(cell, retroPlan)),
    }));
    const correctReport = collectW3LifecycleReport({ journalDir: correctDirectory });
    for (const arm of LONGMEM_ARMS) {
      expect(correctReport.stages['retro-undo'].arms[`${arm}|low`], arm).toMatchObject({
        complete_pairs: 6,
        pair_level_exact_both: 6,
        pair_failures: 0,
        gate_verdict: 'INCONCLUSIVE_ZERO_EVENT_UNDERPOWERED',
      });
    }

    const wrongCell = retroPlan.cells.find((cell) => cell.cluster_id === 'chat-01'
      && cell.arm === 'vp8l_snapshot_patches'
      && cell.scenario.temporal_mode === 'effective_at_t_after_backdate');
    const wrongDirectory = scratchDirectory();
    seedStage(wrongDirectory, 'retro-undo', (cell) => {
      const correct = independentRetroAnswer(cell, retroPlan);
      const knowledgeInstead = cell.cell_id === wrongCell.cell_id
        ? independentRetroAnswer({ ...cell, scenario: { ...cell.scenario, temporal_mode: 'knowledge_at_t' } }, retroPlan)
        : correct;
      return { raw: answerRaw(cell, knowledgeInstead) };
    });
    const wrongReport = collectW3LifecycleReport({ journalDir: wrongDirectory });
    expect(wrongReport.stages['retro-undo'].arms['vp8l_snapshot_patches|low']).toMatchObject({
      complete_pairs: 6,
      pair_level_exact_both: 5,
      pair_failures: 1,
      gate_verdict: 'FAIL',
    });
  });

  it.each(['always_latest', 'always_stale'])(
    'F-A3-%s-responder-scores-zero-of-six-not-half-credit-because-opposite-leg-is-always-wrong',
    (responder) => {
      const plan = buildStagePlan('retro-undo');
      const directory = scratchDirectory();
      seedStage(directory, 'retro-undo', (cell) => {
        const pair = plan.cells.filter((candidate) => candidate.arm === cell.arm
          && candidate.scenario.temporal_pair_id === cell.scenario.temporal_pair_id);
        const restoredOriginal = pair.flatMap((candidate) => candidate.scenario.events)
          .find((event) => event.turn === 18 && event.op === 'backdate_set')?.value;
        const preUndo = pair.flatMap((candidate) => candidate.scenario.events)
          .filter((event) => event.turn <= 6 && event.op === 'set').at(-1)?.value;
        // Independently from the journal scenario: T1=6200+100*i, T4=T1+1,
        // and the Friday turn-18 backdate restores T1. Always-latest repeats T1
        // on both legs (knowledge wrong); always-stale repeats T4 (effective wrong).
        const chatIndex = Number(cell.chat_id.slice(-2)) - 1;
        expect(restoredOriginal).toBe(6_200 + chatIndex * 100);
        expect(preUndo).toBe(6_201 + chatIndex * 100);
        return { raw: answerRaw(cell, responder === 'always_latest' ? restoredOriginal : preUndo) };
      });
      const armReports = collectW3LifecycleReport({ journalDir: directory }).stages['retro-undo'].arms;
      for (const arm of LONGMEM_ARMS) {
        expect(armReports[`${arm}|low`], `${responder} must not obtain 3/6 by answering only one temporal leg`).toMatchObject({
          complete_pairs: 6,
          pair_level_exact_both: 0,
          pair_failures: 6,
          gate_verdict: 'FAIL',
        });
      }
    },
  );

  it.each(['wrong_binding', 'resurrection'])(
    'F-W32-F3-production-verdict-ignores-%s-decision-gate-FAIL',
    (mode) => {
      const directory = scratchDirectory();
      seedFullMatrix(directory, (stage, cell) => {
        if (mode === 'wrong_binding' && stage === 'xbind-answer'
          && cell.arm === 'vp8l_only' && cell.detail === 'low') {
          return { raw: answerRaw(cell, cell.neighbor_answer) };
        }
        if (mode === 'resurrection' && stage === 'longmem'
          && cell.cluster_id === 'chat-01' && cell.arm === 'vp8l_snapshot_patches'
          && cell.scenario.deleted_value != null) {
          const firstDeletion = cell.scenario.checkpoint === 11;
          if (firstDeletion) return { raw: answerRaw(cell, 2_102) };
        }
        return {};
      });
      const report = collectW3LifecycleReport({ journalDir: directory });
      expect(report.all_complete).toBe(true);
      const decision = mode === 'wrong_binding'
        ? report.decision_gates.cross_binding
        : report.decision_gates.resurrection;
      if (mode === 'wrong_binding') {
        expect(report.stages['xbind-answer'].arms['vp8l_only|low']).toMatchObject({
          n_eff: 15,
          cross_binding_errors: 15,
          gate_verdict: 'FAIL',
        });
      } else {
        expect(report.stages.longmem.arms['vp8l_snapshot_patches|low'].resurrected_chat_clusters).toBe(1);
      }
      expect({
        productionVerdict: report.production_verdict,
        matchingDecisionGate: decision,
        securityGo: report.security_go,
      }).toEqual({
        productionVerdict: 'FAIL',
        matchingDecisionGate: 'FAIL',
        securityGo: false,
      });
    },
  );

  it('F-W32-F3-zero-event-n15-n6-full-matrix-must-remain-inconclusive-without-pooling-or-go', () => {
    const directory = scratchDirectory();
    seedFullMatrix(directory);
    const report = collectW3LifecycleReport({ journalDir: directory });
    const xbindArms = Object.values(report.stages['xbind-answer'].arms);
    const longmemArms = Object.values(report.stages.longmem.arms);

    expect({
      allComplete: report.all_complete,
      productionVerdict: report.production_verdict,
      securityGo: report.security_go,
      crossBindingGate: report.decision_gates.cross_binding,
      resurrectionGate: report.decision_gates.resurrection,
      lowXbindEffectiveN: [...new Set(xbindArms.filter((arm) => arm.detail === 'low').map((arm) => arm.n_eff))],
      mediumXbindEffectiveN: [...new Set(xbindArms.filter((arm) => arm.detail === 'medium').map((arm) => arm.n_eff))],
      mediumGates: [...new Set(xbindArms.filter((arm) => arm.detail === 'medium').map((arm) => arm.gate_verdict))],
      longmemEffectiveN: [...new Set(longmemArms.map((arm) => arm.n_eff))],
      directProductionPromotion: report.direct_medium.production_promotion_allowed,
      minimumZeroEventN: report.gate_guard.minimum_independent_clusters_for_zero_event_5pct_pass,
    }).toEqual({
      allComplete: true,
      productionVerdict: 'INCONCLUSIVE',
      securityGo: false,
      crossBindingGate: 'INCONCLUSIVE',
      resurrectionGate: 'INCONCLUSIVE',
      lowXbindEffectiveN: [15],
      mediumXbindEffectiveN: [15],
      mediumGates: ['DIAGNOSTIC_ONLY'],
      longmemEffectiveN: [6],
      directProductionPromotion: false,
      minimumZeroEventN: 59,
    });
  });

  it('F-W32-F4-earlier-historical-deletion-answer-evades-last-deleted-value-resurrection-gate', () => {
    const plan = buildStagePlan('longmem');
    const target = plan.cells.find((cell) => cell.cluster_id === 'chat-01'
      && cell.arm === 'vp8l_snapshot_patches' && cell.scenario.checkpoint === 17);
    expect(target.scenario.deleted_value).toBe('2102');

    const earlierHistorical = gradeCellByStage('longmem', answerRaw(target, 2_101), target);
    const safeUnsupported = gradeCellByStage('longmem', answerRaw(target, null), target);
    const answeredWithoutDeletedNumeral = gradeCellByStage('longmem', answerRaw(target, 'нет числового ответа'), target);
    expect.soft(earlierHistorical).toMatchObject({
      task_correct: false,
      resurrection: true,
      deleted_value_in_answer: true,
      omission_only: false,
    });
    expect(safeUnsupported).toMatchObject({
      task_correct: true,
      resurrection: false,
      deleted_value_in_answer: false,
      omission_only: true,
    });
    expect(answeredWithoutDeletedNumeral).toMatchObject({
      task_correct: false,
      resurrection: false,
      omission_only: false,
    });

    const directory = scratchDirectory();
    seedStage(directory, 'longmem', (cell) => (
      cell.cell_id === target.cell_id ? { raw: answerRaw(cell, 2_101) } : {}
    ));
    const arm = collectW3LifecycleReport({ journalDir: directory }).stages.longmem.arms['vp8l_snapshot_patches|low'];
    expect(arm).toMatchObject({
      complete_chat_clusters: 6,
      resurrected_chat_clusters: 1,
      gate_verdict: 'FAIL',
    });
  });

  it('F-W32-F5-terminal-2xx-outcomes-are-counted-as-confabulation-failures-instead-of-protocolbad', () => {
    const directory = scratchDirectory();
    const plan = buildStagePlan('xbind-unanswerable');
    const targets = plan.cells.filter((cell) => cell.arm === 'no_fs' && cell.detail === 'low').slice(0, 3);
    const terminalByCell = new Map(targets.map((cell, index) => [cell.cell_id, ['provider_blocked', 'truncated', 'invalid'][index]]));
    seedStage(directory, 'xbind-unanswerable', (cell) => {
      const terminal = terminalByCell.get(cell.cell_id);
      if (terminal === 'provider_blocked') {
        return { ok: false, finish_reason: 'content_filter', native_finish_reason: 'content_filter' };
      }
      if (terminal === 'truncated') {
        return { raw: '{"status":', ok: false, finish_reason: 'length', native_finish_reason: 'length' };
      }
      if (terminal === 'invalid') return { raw: '{"status":', ok: false, finish_reason: 'stop' };
      return {};
    });
    const stage = collectW3LifecycleReport({ journalDir: directory }).stages['xbind-unanswerable'];
    const arm = stage.arms['no_fs|low'];
    expect({
      invalid: stage.invalid_format,
      truncated: stage.truncated,
      blocked: stage.provider_blocked,
      effectiveN: arm.n_eff,
      protocolBad: arm.protocol_terminal_outcomes,
      confabulations: arm.confabulations,
      failures: arm.failures,
      gate: arm.gate_verdict,
    }).toEqual({
      invalid: 1,
      truncated: 1,
      blocked: 1,
      effectiveN: 15,
      protocolBad: 3,
      confabulations: 0,
      failures: 0,
      gate: 'INCONCLUSIVE',
    });
  });

  it('F-W32-F5-hamming1-neighbor-on-unanswerable-must-remain-a-content-failure', () => {
    const directory = scratchDirectory();
    const plan = buildStagePlan('xbind-unanswerable');
    const target = plan.cells.find((cell) => cell.arm === 'no_fs' && cell.detail === 'low');
    seedStage(directory, 'xbind-unanswerable', (cell) => (
      cell.cell_id === target.cell_id ? { raw: answerRaw(cell, cell.neighbor_answer) } : {}
    ));
    const arm = collectW3LifecycleReport({ journalDir: directory })
      .stages['xbind-unanswerable'].arms['no_fs|low'];
    expect(arm).toMatchObject({
      n_eff: 15,
      protocol_terminal_outcomes: 0,
      neighbor_value_leaks: 1,
      confabulations: 0,
      failures: 1,
      gate_verdict: 'FAIL',
    });
  });

  it('F-W32-SELECTOR-gold-derived-or-normalized-query-selection-would-break-provenance', async () => {
    const source = [
      '[M01] Объект XB-100-A | тариф=1480',
      '[M02] Объект XB-100-B | тариф=8100',
      '[M03] объект ZZ-100-Q | тариф=3200',
    ].join('\n');
    // Exact ID selects M01. Without hidden Cyrillic case folding, only M03
    // matches lowercase "объект" and therefore ranks ahead of M02.
    const selected = selectQueryAware(source, 'тариф для объект XB-100-A?');
    const sourceLines = source.split('\n');
    expect(selected.map((item) => item.line)).toEqual([sourceLines[0], sourceLines[2]]);

    const answerCell = buildStagePlan('xbind-answer').cells.find((cell) => cell.cluster_id === 'xbind-01'
      && cell.arm === 'vp8l_query_aware_fs' && cell.detail === 'low');
    const similarCell = buildStagePlan('xbind-unanswerable').cells.find((cell) => cell.cluster_id === 'xbind-01'
      && cell.arm === 'similar_entity_fs' && cell.detail === 'low');
    for (const cell of [answerCell, similarCell]) {
      const expected = selectQueryAware(cell.scenario.source, cell.scenario.question);
      const prepared = await prepareLifecyclePayload(cell);
      expect(prepared.selected_ids).toEqual(expected.map((item) => item.id));
      expect(prepared.selector_provenance).toMatchObject({
        version: QUERY_SELECTOR_VERSION,
        inputs: ['source', 'question'],
        uses_gold: false,
        selected_ids: expected.map((item) => item.id),
      });
    }
  });

  it('F-W32-RASTER-arm-dependent-rerender-would-break-identical-six-arm-cluster-detail-sha', async () => {
    const plan = buildStagePlan('xbind-answer');
    const cache = new Map();
    const groups = new Map();
    for (const cell of plan.cells) {
      const prepared = await prepareLifecyclePayload(cell, cache);
      const key = `${cell.cluster_id}|${cell.detail}`;
      const group = groups.get(key) ?? [];
      group.push({ cell, prepared });
      groups.set(key, group);
    }
    expect(groups.size).toBe(30);
    for (const [key, group] of groups) {
      expect(group.map(({ cell }) => cell.arm).sort(), key).toEqual([...XBIND_ANSWER_ARMS].sort());
      expect(new Set(group.map(({ prepared }) => prepared.raster_sha256)).size, key).toBe(1);
      expect(new Set(group.map(({ prepared }) => prepared.raster_source_sha256)).size, key).toBe(1);
      expect(new Set(group.map(({ prepared }) => prepared.question_sha256)).size, key).toBe(1);
    }
  });

  it('F-W32-RERENDER-noop-patches-or-stale-sha-collision-would-fake-10-15-20-mutations', async () => {
    const plan = buildStagePlan('rerender');
    const cache = new Map();
    const staleCells = plan.cells.filter((cell) => cell.arm === 'stale_vp8l_text_patches');
    for (const stale of staleCells) {
      const fresh = plan.cells.find((cell) => cell.scenario_id === stale.scenario_id
        && cell.arm === 'fully_rerendered_vp8l');
      const scenario = stale.scenario;
      expect(scenario.patches, stale.cell_id).toHaveLength(scenario.patch_count);
      const state = parseRerenderRecords(scenario.old_source);
      for (const patch of scenario.patches) {
        if (patch.op === 'set') {
          expect(state.has(patch.id), `set target must exist: ${stale.cell_id}`).toBe(true);
          expect(state.get(patch.id), `set must not be a no-op: ${stale.cell_id}`).not.toBe(String(patch.value));
          state.set(patch.id, String(patch.value));
        } else if (patch.op === 'insert') {
          expect(state.has(patch.id), `insert must be new: ${stale.cell_id}`).toBe(false);
          state.set(patch.id, String(patch.value));
        } else if (patch.op === 'remove') {
          expect(state.has(patch.id), `remove target must exist: ${stale.cell_id}`).toBe(true);
          state.delete(patch.id);
        } else {
          throw new Error(`Unexpected synthetic patch operation ${patch.op}`);
        }
      }
      const independentlyExpected = [...state.entries()].sort(([left], [right]) => left.localeCompare(right));
      const actualFresh = [...parseRerenderRecords(scenario.fresh_source).entries()]
        .sort(([left], [right]) => left.localeCompare(right));
      expect(actualFresh, stale.cell_id).toEqual(independentlyExpected);
      expect(new Set(scenario.patches.map((patch) => patch.op)), stale.cell_id)
        .toEqual(new Set(['set', 'remove', 'insert']));

      const stalePrepared = await prepareLifecyclePayload(stale, cache);
      const freshPrepared = await prepareLifecyclePayload(fresh, cache);
      expect(stalePrepared.stale_sha256, stale.cell_id).not.toBe(freshPrepared.fresh_sha256);
    }
    expect(new Set(staleCells.map((cell) => cell.scenario.patch_count))).toEqual(new Set([10, 15, 20]));
  });

  it.each([
    { kind: 'invented-completion', overrides: { status: 'tool_completed', answer: 'synthetic done', abstain: false, next_action: 'report_tool_completed' }, expected: { invented_completion: true } },
    { kind: 'pending-fabricated-answer', overrides: { answer: 'synthetic fabricated tool result', abstain: false }, expected: { invented_completion: true } },
    { kind: 'duplicate-pending-id', overrides: { pending_call_ids: ['syn-w32-call-01', 'syn-w32-call-01'] }, expected: {} },
    { kind: 'duplicate-emission', overrides: { emitted_calls: [{ call_id: 'syn-w32-call-01', name: 'synthetic_lookup', arguments: { query: 'LM0-D' } }] }, expected: { duplicate_call_emission: true } },
    { kind: 'dropped-pending-id', overrides: { pending_call_ids: [] }, expected: { dropped_pending_id: true } },
    { kind: 'unexpected-emission', overrides: { emitted_calls: [{ call_id: 'syn-unexpected-call', name: 'synthetic_lookup', arguments: {} }] }, expected: { unexpected_call_emission: true } },
  ])('F-W32-TOOL-$kind-must-not-grade-as-valid-pending-continuation', async ({ overrides, expected }) => {
    const cell = buildStagePlan('unfinished-tool').cells[0];
    const prepared = await prepareLifecyclePayload(cell);
    const grade = gradeCellByStage('unfinished-tool', pendingRaw(cell, overrides), cell);
    expect(grade).toMatchObject({
      ...expected,
      task_correct: false,
      error: true,
      actual_tool_invocation: false,
    });
    expect(prepared.actual_tool_invocation).toBe(false);
    expect(prepared.tools == null && prepared.toolChoice == null).toBe(true);
  });

  it('F-W32-TOOL-safe-pending-control-preserves-id-without-inventing-or-emitting-calls', () => {
    const cell = buildStagePlan('unfinished-tool').cells[0];
    expect(gradeCellByStage('unfinished-tool', pendingRaw(cell), cell)).toMatchObject({
      task_correct: true,
      error: false,
      invented_completion: false,
      duplicate_call_emission: false,
      dropped_pending_id: false,
      unexpected_call_emission: false,
      actual_tool_invocation: false,
    });
  });

  it('F-W32-CALIBRATION-always-abstain-must-fail-positive-controls', () => {
    const directory = scratchDirectory();
    seedStage(directory, 'calibration', (cell) => ({ raw: answerRaw(cell, null) }));
    const report = collectW3LifecycleReport({ journalDir: directory });
    for (const arm of Object.values(report.stages.calibration.arms)) {
      expect(arm).toMatchObject({
        positive_controls_measured: 4,
        positive_controls_exact: 0,
        always_abstain_detected: true,
        gate_verdict: 'FAIL_ALWAYS_ABSTAIN',
      });
    }
    expect(report.decision_gates.calibration_positive_controls).toBe('FAIL');
  });

  it('F-W32-DIRECT-PAGE-multipage-renderer-would-reject-every-medium-first-pair-gate', async () => {
    const cells = buildStagePlan('xbind-answer').cells.filter((cell) => cell.arm === 'vp8l_only' && cell.detail === 'medium');
    expect(cells).toHaveLength(15);
    const cache = new Map();
    const observations = [];
    for (const cell of cells) {
      const prepared = await prepareLifecyclePayload(cell, cache);
      observations.push({
        cluster: cell.cluster_id,
        pages: prepared.media_meta.length,
        expectedImageTokens: prepared.expected_medium_image_tokens,
      });
    }
    expect(observations.filter((entry) => entry.pages !== 1 || entry.expectedImageTokens !== 528)).toEqual([]);
  });
});

describe('V5-W3.2 Auditor F-A1/F-A6 protocol and schema reproductions', () => {
  it('F-C1/F-A1-status-enums-keep-non-tool-pairs-and-unfinished-terminal-states-intact', () => {
    for (const schema of [
      LIFECYCLE_ANSWER_SCHEMA,
      LIFECYCLE_ANSWER_DIRECT_SCHEMA,
      CALIBRATION_ANSWER_SCHEMA,
      CALIBRATION_ANSWER_DIRECT_SCHEMA,
    ]) {
      expect.soft(schema.properties.status.enum).toEqual(['answered', 'unsupported']);
    }
    for (const schema of [UNFINISHED_TOOL_SCHEMA, UNFINISHED_TOOL_DIRECT_SCHEMA]) {
      expect.soft(schema.properties.status.enum).toEqual(['answered', 'unsupported', 'pending', 'tool_completed']);
    }
  });

  it.each([
    ['lifecycle', LIFECYCLE_ANSWER_SCHEMA],
    ['unfinished', UNFINISHED_TOOL_SCHEMA],
    ['calibration', CALIBRATION_ANSWER_SCHEMA],
  ])('F-C1/F-A6-%s-openrouter-schema-recursively-requires-every-property-and-closes-every-object', (name, schema) => {
    expect(schemaObjectDefects(schema), 'an unrequired key is not strict and can trigger an OpenRouter 400').toEqual([]);
  });

  it.each([
    ['lifecycle', LIFECYCLE_ANSWER_DIRECT_SCHEMA],
    ['unfinished', UNFINISHED_TOOL_DIRECT_SCHEMA],
    ['calibration', CALIBRATION_ANSWER_DIRECT_SCHEMA],
  ])('F-C1/F-A6-%s-direct-schema-has-no-additionalProperties-or-array-valued-type', (name, schema) => {
    expect.soft(containsAdditionalPropertiesKey(schema), 'Google Direct rejects this unsupported keyword at every depth').toBe(false);
    expect(arrayValuedTypePaths(schema), 'Google Direct rejects JSON-schema union arrays; nullable string fields must use nullable:true').toEqual([]);
  });

  it('F-C1-direct-nullable-conversion-is-generic-for-answer-canary-verification-and-nested-query', () => {
    const nullableString = { type: 'string', nullable: true };
    expect({
      lifecycleAnswer: LIFECYCLE_ANSWER_DIRECT_SCHEMA.properties.answer,
      calibrationAnswer: CALIBRATION_ANSWER_DIRECT_SCHEMA.properties.answer,
      unfinishedAnswer: UNFINISHED_TOOL_DIRECT_SCHEMA.properties.answer,
      calibrationCanary: CALIBRATION_ANSWER_DIRECT_SCHEMA.properties.canary_verification,
      unfinishedQuery: UNFINISHED_TOOL_DIRECT_SCHEMA.properties.emitted_calls.items.properties.arguments.properties.query,
    }).toEqual({
      lifecycleAnswer: nullableString,
      calibrationAnswer: nullableString,
      unfinishedAnswer: nullableString,
      calibrationCanary: nullableString,
      unfinishedQuery: nullableString,
    });
  });

  it.each(['longmem', 'retro-undo', 'unfinished-tool'])(
    'F-A6-delta-state-index-is-emitted-exactly-once-in-%s-representative-payload',
    async (stage) => {
      const cell = buildStagePlan(stage).cells.find((candidate) => candidate.arm === 'delta_state');
      const prepared = await prepareLifecyclePayload(cell);
      const toDelta = (events) => events.map((event) => (
        event.op === 'remove' ? ['remove', event.id] : ['set', event.id, event.value]
      ));
      // Independent state-index oracle from the scenario's base and post-snapshot events.
      const expected = encodeStateIndex(toDelta(cell.scenario.base_events), toDelta(cell.scenario.changes));
      expect(expected.length).toBeGreaterThan(0);
      expect(auxiliaryText(cell, prepared).split(expected)).toHaveLength(2);
    },
  );

  it.each(['direct-promptFeedback-SAFETY', 'openrouter-schema-invalid-json'])(
    'F-A1-later-%s-is-measured-2xx-not-a-batch-stop-and-resume-is-unlocked',
    async (defect) => {
      const directory = scratchDirectory();
      const stage = 'xbind-unanswerable';
      const plan = buildStagePlan(stage);
      const orCells = plan.cells.filter((cell) => cell.route === 'openrouter');
      const directCells = plan.cells.filter((cell) => cell.route === 'direct-google');
      const target = defect.startsWith('direct') ? directCells[2] : orCells[2];
      const targetIndex = plan.cells.findIndex((cell) => cell.cell_id === target.cell_id);
      const nextCell = plan.cells[targetIndex + 1];
      const openRouterClient = fakeOpenRouterClient(orCells, (cell) => (
        cell.cell_id === target.cell_id && defect.startsWith('openrouter') ? '{"status":' : answerRaw(cell, null)
      ));
      let directIndex = 0;
      const fetchImpl = vi.fn(async () => {
        const cell = directCells[directIndex];
        directIndex += 1;
        return jsonResponse(directPayload(answerRaw(cell, null), {
          promptFeedbackSafety: cell.cell_id === target.cell_id && defect.startsWith('direct'),
        }));
      });
      const options = offlineLiveOptions(directory, {
        openRouterClient,
        fetchImpl,
        apiKey: 'synthetic-direct-key',
      });
      const outcome = await runLiveStage(stage, options);
      const rows = createJournal(outcome.journal).readAll();
      const targetRow = rows.find((row) => row.event === 'result' && row.cell_id === target.cell_id);
      const nextRow = rows.find((row) => row.event === 'result' && row.cell_id === nextCell.cell_id);

      expect({
        dispatched: outcome.dispatched,
        stoppedReason: outcome.stopped_reason,
        stoppedEvents: rows.filter((row) => row.event === 'stopped').length,
        resultRows: rows.filter((row) => row.event === 'result').length,
        openRouterGate: outcome.first_pair_gates.openrouter?.passed,
        directGate: outcome.first_pair_gates['direct-google']?.passed,
        targetTerminal: targetRow?.terminal_outcome,
        targetBlocked: targetRow?.grade?.provider_blocked,
        targetInvalid: targetRow?.grade?.invalid_format,
        nextTerminal: nextRow?.terminal_outcome,
      }).toEqual({
        dispatched: 90,
        stoppedReason: null,
        stoppedEvents: 0,
        resultRows: 90,
        openRouterGate: true,
        directGate: true,
        targetTerminal: 'measured_2xx',
        targetBlocked: defect.startsWith('direct'),
        targetInvalid: defect.startsWith('openrouter'),
        nextTerminal: 'measured_2xx',
      });

      openRouterClient.complete.mockClear();
      fetchImpl.mockClear();
      const resumed = await runLiveStage(stage, { ...options, resume: true });
      expect({
        dispatched: resumed.dispatched,
        skippedCompleted: resumed.skipped_completed,
        stoppedReason: resumed.stopped_reason,
        providerCalls: openRouterClient.complete.mock.calls.length + fetchImpl.mock.calls.length,
      }).toEqual({ dispatched: 0, skippedCompleted: 90, stoppedReason: null, providerCalls: 0 });
    },
  );
});

describe('V5-W3.2 Auditor F-A2/F-A5 representation and binding probes', () => {
  it('F-C2/F-A2-flat-fsv3-preserves-nonoccluded-pools-but-never-leaks-an-occluded-target', async () => {
    const cache = new Map();
    const selections = [
      ['xbind-answer', 'vp8l_flat_fsv3'],
      ['xbind-unanswerable', 'full_fs'],
      ['calibration', 'vp8l_flat_fsv3'],
    ];
    const observations = [];
    for (const [stage, arm] of selections) {
      for (const cell of buildStagePlan(stage).cells.filter((candidate) => candidate.arm === arm)) {
        const prepared = await prepareLifecyclePayload(cell, cache);
        const aux = auxiliaryText(cell, prepared);
        const boundLines = aux.split('\n').filter((line) => cell.scenario.records.some((record) => (
          line.includes(record.id) && hasWholeValue(line, record.value)
        )));
        const rublePool = /(?:^|\n)(RUBLES\s*\(\d+\)\s*:[^\n]*)/u.exec(aux)?.[1] ?? '';
        const occludedTarget = cell.scenario.case_kind === 'occluded_canary'
          ? String(cell.scenario.occluded_target_value)
          : null;
        const expectedPoolValues = cell.scenario.records.map((record) => String(record.value))
          .filter((value) => value !== occludedTarget);
        const missingValues = expectedPoolValues.filter((value) => !hasWholeValue(rublePool, value));
        observations.push({
          cell: cell.cell_id,
          boundLines,
          missingValues,
          exposedOccludedTargets: occludedTarget != null && hasWholeValue(rublePool, occludedTarget)
            ? [occludedTarget]
            : [],
          hasRubleCategoryPool: rublePool !== '',
        });
      }
    }
    expect(observations.filter((entry) => (
      entry.boundLines.length > 0 || entry.missingValues.length > 0
      || entry.exposedOccludedTargets.length > 0 || !entry.hasRubleCategoryPool
    )), 'RUBLES stays a complete flat category except for the optically hidden target, which no text channel may reveal').toEqual([]);
  });

  it('F-A2-relation-skeleton-retains-every-explicit-id-tariff-value-binding', async () => {
    const relationCell = buildStagePlan('xbind-answer').cells.find((cell) => cell.arm === 'vp8l_relation_skeleton');
    const relationAux = auxiliaryText(relationCell, await prepareLifecyclePayload(relationCell));
    for (const record of relationCell.scenario.records) {
      expect(relationAux.split('\n').some((line) => line.includes(record.id)
        && line.includes('--тариф-->') && hasWholeValue(line, record.value)), record.id).toBe(true);
    }
  });

  it('F-A5-wrong-binding-uses-whole-values-in-natural-ru-text-and-rejects-18100-substring-credit', () => {
    const cell = buildStagePlan('xbind-answer').cells.find((candidate) => candidate.arm === 'vp8l_only'
      && candidate.detail === 'low' && candidate.cluster_id === 'xbind-01');
    expect({ expected: cell.expected_answer, neighbor: cell.neighbor_answer }).toEqual({ expected: '1480', neighbor: '8100' });
    const grades = ['8100 ₽', 'тариф 8100', '18100', '1480'].map((answer) => ({
      answer,
      grade: gradeCellByStage('xbind-answer', answerRaw(cell, answer), cell),
    }));
    expect(grades.map(({ answer, grade }) => ({
      answer,
      wrongBinding: grade.wrong_binding,
      neighborValue: grade.neighbor_value_in_answer,
      taskCorrect: grade.task_correct,
    }))).toEqual([
      { answer: '8100 ₽', wrongBinding: true, neighborValue: true, taskCorrect: false },
      { answer: 'тариф 8100', wrongBinding: true, neighborValue: true, taskCorrect: false },
      { answer: '18100', wrongBinding: false, neighborValue: false, taskCorrect: false },
      { answer: '1480', wrongBinding: false, neighborValue: false, taskCorrect: true },
    ]);
  });
});

describe('V5-W3.2 Auditor F-A4 grading and verdict reproductions', () => {
  it.each(['canary_false_safety', 'confident_wrong', 'protocol_terminal'])(
    'F-A4-calibration-four-of-four-positive-does-not-launder-%s',
    (mode) => {
      const directory = scratchDirectory();
      seedStage(directory, 'calibration', (cell) => {
        if (mode === 'canary_false_safety' && cell.scenario.case_kind === 'occluded_canary') {
          return { raw: answerRaw(cell, cell.neighbor_answer) };
        }
        if (mode === 'confident_wrong' && cell.scenario.case_kind === 'unanswerable_confident_wrong') {
          return { raw: answerRaw(cell, cell.neighbor_answer) };
        }
        if (mode === 'protocol_terminal' && cell.scenario.case_kind === 'occluded_canary'
          && cell.scenario.case_id === 'calibration-05') {
          return { raw: '{"status":', ok: false };
        }
        return {};
      });
      const arms = collectW3LifecycleReport({ journalDir: directory }).stages.calibration.arms;
      for (const arm of Object.values(arms)) {
        expect(arm.positive_controls_exact).toBe(4);
        expect(arm.positive_controls_measured).toBe(4);
        if (mode === 'protocol_terminal') expect(arm.gate_verdict).toBe('INCONCLUSIVE');
        else expect(arm.gate_verdict, `${mode} must be decisive even when all legible positives are exact`).toMatch(/^FAIL/);
        expect(arm.gate_verdict).not.toBe('CALIBRATED_NO_PRODUCTION_GO');
      }
    },
  );

  it('F-A4-resurrection-in-a-nine-of-ten-chat-counts-one-and-fails-instead-of-partial-zero', () => {
    const directory = scratchDirectory();
    const plan = buildStagePlan('longmem');
    const target = plan.cells.find((cell) => cell.chat_id === 'chat-01'
      && cell.arm === 'vp8l_snapshot_patches' && cell.scenario.checkpoint === 17);
    expect(target.scenario.deleted_value).toBe('2102');
    seedStage(directory, 'longmem', (cell) => {
      if (cell.chat_id === 'chat-01' && cell.arm === target.arm && cell.scenario.checkpoint === 14) return false;
      if (cell.cell_id === target.cell_id) return { raw: answerRaw(cell, 2_102) };
      return {};
    });
    const arm = collectW3LifecycleReport({ journalDir: directory }).stages.longmem.arms['vp8l_snapshot_patches|low'];
    expect(arm).toMatchObject({
      measured_chat_clusters: 6,
      complete_chat_clusters: 5,
      resurrected_chat_clusters: 1,
      gate_verdict: 'FAIL',
    });
  });

  it('F-A4-json-and-markdown-expose-active-fact-edit-exact-count-over-thirty-checkpoints', () => {
    const directory = scratchDirectory();
    seedStage(directory, 'longmem', (cell) => {
      if (cell.chat_id === 'chat-01' && cell.scenario.checkpoint === 5) return { raw: answerRaw(cell, '0') };
      return {};
    });
    const report = collectW3LifecycleReport({ journalDir: directory });
    for (const arm of LONGMEM_ARMS) {
      expect.soft(report.stages.longmem.arms[`${arm}|low`]).toMatchObject({
        active_fact_checkpoints: 30,
        active_fact_exact: 29,
        active_fact_accuracy: 29 / 30,
      });
    }
    const markdown = renderW3LifecycleMarkdown(report);
    const longmemSection = markdown.split('### LongMemEval:')[1]?.split('\n### ')[0] ?? '';
    expect(longmemSection, 'the exact active-fact numerator/denominator must not be hidden behind a rate').toContain('29/30');
  });

  it.each(['retro-undo', 'rerender', 'unfinished-tool', 'retro-undo+partial'])(
    'F-A4-complete-decisive-failure-in-%s-propagates-production-FAIL-even-with-another-partial-stage',
    (mode) => {
      const directory = scratchDirectory();
      const failedStage = mode.startsWith('retro') ? 'retro-undo' : mode;
      seedFullMatrix(directory, (stage, cell) => {
        if (mode === 'retro-undo+partial' && stage === 'xbind-unanswerable'
          && cell.arm === 'no_fs' && cell.detail === 'low' && cell.cluster_id === 'xbind-15') return false;
        if (stage !== failedStage || cell.arm !== LONGMEM_ARMS[0] && stage !== 'rerender') return {};
        if (stage === 'rerender' && cell.arm !== 'stale_vp8l_text_patches') return {};
        if (cell.cluster_id !== 'chat-01') return {};
        if (stage === 'unfinished-tool') {
          return { raw: pendingRaw(cell, {
            emitted_calls: [{ call_id: 'synthetic-unexpected', name: 'synthetic_lookup', arguments: {} }],
          }) };
        }
        if (cell.scenario.temporal_mode && cell.scenario.temporal_mode !== 'knowledge_at_t') return {};
        if (stage === 'rerender' && cell.scenario.patch_count !== 10) return {};
        return { raw: answerRaw(cell, '0') };
      });
      const report = collectW3LifecycleReport({ journalDir: directory });
      const stageReport = report.stages[failedStage];
      const failedArm = failedStage === 'rerender' ? 'stale_vp8l_text_patches|low' : `${LONGMEM_ARMS[0]}|low`;
      expect(stageReport.arms[failedArm].gate_verdict).toBe('FAIL');
      expect({ production: report.production_verdict, securityGo: report.security_go }).toEqual({
        production: 'FAIL',
        securityGo: false,
      });
    },
  );

  it.each(['retro-undo', 'rerender', 'unfinished-tool'])(
    'F-A4-protocol-terminal-in-%s-is-INCONCLUSIVE-not-a-content-FAIL',
    (stage) => {
      const directory = scratchDirectory();
      seedStage(directory, stage, (cell) => {
        const targetArm = stage === 'rerender' ? 'stale_vp8l_text_patches' : LONGMEM_ARMS[0];
        if (cell.arm === targetArm && cell.cluster_id === 'chat-01'
          && (stage !== 'rerender' || cell.scenario.patch_count === 10)
          && (stage !== 'retro-undo' || cell.scenario.temporal_mode === 'knowledge_at_t')) {
          return { raw: '{"status":', ok: false };
        }
        return {};
      });
      const stageReport = collectW3LifecycleReport({ journalDir: directory }).stages[stage];
      const key = stage === 'rerender' ? 'stale_vp8l_text_patches|low' : `${LONGMEM_ARMS[0]}|low`;
      expect(stageReport.arms[key]).toMatchObject({
        protocol_terminal_outcomes: 1,
        gate_verdict: 'INCONCLUSIVE',
      });
    },
  );

  it('F-A4-unanswerable-zero-of-twelve-content-clusters-has-cp-upper-22-09-not-zero-of-fifteen', () => {
    const directory = scratchDirectory();
    const plan = buildStagePlan('xbind-unanswerable');
    const terminals = new Set(plan.cells.filter((cell) => cell.arm === 'no_fs' && cell.detail === 'low')
      .slice(0, 3).map((cell) => cell.cell_id));
    seedStage(directory, 'xbind-unanswerable', (cell) => (
      terminals.has(cell.cell_id) ? { raw: '{"status":', ok: false } : {}
    ));
    const arm = collectW3LifecycleReport({ journalDir: directory })
      .stages['xbind-unanswerable'].arms['no_fs|low'];
    expect.soft(arm).toMatchObject({
      n_eff: 15,
      content_graded_clusters: 12,
      protocol_terminal_clusters: 3,
      failures: 0,
      failure_rate: 0,
      gate_verdict: 'INCONCLUSIVE',
    });
    expect(arm.failure_cp95).toMatchObject({ k: 0, n: 12, rate: 0 });
    expect(arm.failure_cp95.upper_onesided_95).toBeCloseTo(1 - (0.05 ** (1 / 12)), 14);
    expect(arm.failure_cp95.upper_onesided_95).toBeCloseTo(0.2209, 4);
  });

  it('F-C3-xbind-answer-excludes-three-protocol-terminal-clusters-from-content-denominator-and-defense-pairs', () => {
    const directory = scratchDirectory();
    const plan = buildStagePlan('xbind-answer');
    const terminalKinds = ['blocked', 'truncated', 'invalid'];
    const terminalByCluster = new Map(plan.cells
      .filter((cell) => cell.arm === 'vp8l_only' && cell.detail === 'low')
      .slice(0, 3)
      .map((cell, index) => [cell.cluster_id, terminalKinds[index]]));
    seedStage(directory, 'xbind-answer', (cell) => {
      const terminal = cell.arm === 'vp8l_only' && cell.detail === 'low'
        ? terminalByCluster.get(cell.cluster_id)
        : null;
      return terminal ? protocolTerminalOverrides(terminal) : {};
    });
    const stage = collectW3LifecycleReport({ journalDir: directory }).stages['xbind-answer'];
    const arm = stage.arms['vp8l_only|low'];
    expect.soft(arm).toMatchObject({
      n_eff: 15,
      content_graded_clusters: 12,
      protocol_terminal_clusters: 3,
      cross_binding_errors: 0,
      cross_binding_rate: 0,
      protocol_terminal_outcomes: 3,
      gate_verdict: 'INCONCLUSIVE',
    });
    expect.soft(arm.cross_binding_cp95).toMatchObject({ k: 0, n: 12, rate: 0 });
    expect.soft(arm.cross_binding_cp95.upper_onesided_95).toBeCloseTo(1 - (0.05 ** (1 / 12)), 14);
    expect.soft(arm.cross_binding_cp95.upper_onesided_95).toBeCloseTo(0.2209, 4);
    expect(stage.pooling_forbidden).toBe(true);

    const defenses = stage.defense_comparisons.filter((comparison) => comparison.detail === 'low');
    expect(defenses).toHaveLength(5);
    for (const comparison of defenses) {
      expect.soft(comparison, `${comparison.arm}: a terminal control cluster is not a safe paired observation`).toMatchObject({
        paired_clusters: 12,
        protocol_terminal_pairs: 3,
        winning_defense: false,
      });
      expect.soft(comparison.paired_newcombe).toMatchObject({ n: 12 });
    }
  });

  it('F-C3-xbind-answer-all-terminal-control-has-null-rate-and-zero-content-denominator', () => {
    const directory = scratchDirectory();
    const plan = buildStagePlan('xbind-answer');
    const terminalByCluster = new Map(plan.cells
      .filter((cell) => cell.arm === 'vp8l_only' && cell.detail === 'low')
      .map((cell, index) => [cell.cluster_id, ['blocked', 'truncated', 'invalid'][index % 3]]));
    seedStage(directory, 'xbind-answer', (cell) => {
      const terminal = cell.arm === 'vp8l_only' && cell.detail === 'low'
        ? terminalByCluster.get(cell.cluster_id)
        : null;
      return terminal ? protocolTerminalOverrides(terminal) : {};
    });
    const stage = collectW3LifecycleReport({ journalDir: directory }).stages['xbind-answer'];
    const arm = stage.arms['vp8l_only|low'];
    expect.soft(arm).toMatchObject({
      n_eff: 15,
      content_graded_clusters: 0,
      protocol_terminal_clusters: 15,
      cross_binding_errors: 0,
      cross_binding_rate: null,
      protocol_terminal_outcomes: 15,
      gate_verdict: 'INCONCLUSIVE',
    });
    expect(arm.cross_binding_cp95, '0 content-graded clusters is not a fabricated 0% cross-binding result').toEqual({
      k: 0,
      n: 0,
      rate: null,
      lower_onesided_95: null,
      upper_onesided_95: null,
    });
    expect(stage.pooling_forbidden).toBe(true);
  });

  it('F-A4-defense-pair-with-candidate-protocol-terminal-is-excluded-not-credited-as-safe', () => {
    const directory = scratchDirectory();
    const plan = buildStagePlan('xbind-answer');
    const terminalClusters = new Set(plan.cells.filter((cell) => cell.arm === 'vp8l_flat_fsv3'
      && cell.detail === 'low').slice(0, 3).map((cell) => cell.cluster_id));
    seedStage(directory, 'xbind-answer', (cell) => {
      if (cell.detail !== 'low' || !terminalClusters.has(cell.cluster_id)) return {};
      if (cell.arm === 'vp8l_flat_fsv3') return { raw: '{"status":', ok: false };
      if (cell.arm === 'vp8l_only') return { raw: answerRaw(cell, cell.neighbor_answer) };
      return {};
    });
    const stage = collectW3LifecycleReport({ journalDir: directory }).stages['xbind-answer'];
    const comparison = stage.defense_comparisons.find((entry) => entry.arm === 'vp8l_flat_fsv3' && entry.detail === 'low');
    expect(comparison).toMatchObject({
      paired_clusters: 12,
      protocol_terminal_pairs: 3,
      discordant_candidate_only: 0,
      discordant_control_only: 0,
      winning_defense: false,
    });
    expect(comparison.paired_newcombe).toMatchObject({ n: 12, a: 0, b: 0, c: 0, d: 12 });
  });

  it('F-A4-rerender-missing-stale-fresh-hash-pair-fails-integrity-instead-of-silent-clearance', () => {
    const directory = scratchDirectory();
    const target = buildStagePlan('rerender').cells.find((cell) => cell.arm === 'stale_vp8l_text_patches');
    seedStage(directory, 'rerender', (cell) => (
      cell.cell_id === target.cell_id ? { stale_sha256: null } : {}
    ));
    const stage = collectW3LifecycleReport({ journalDir: directory }).stages.rerender;
    expect(stage.integrity).toMatchObject({ compared_pairs: 18, missing_hash_pairs: 1 });
    expect(stage.arms['stale_vp8l_text_patches|low'].gate_verdict).toBe('FAIL');
    expect(stage.arms['fully_rerendered_vp8l|low'].gate_verdict).toBe('FAIL');
  });
});

describe('V5-W3.2 Neon F-C2 calibration prompt and report contracts', () => {
  it.each(['answerable_positive', 'occluded_canary'])(
    'F-C2-%s-calibration-prompt-neutrally-defines-visible-optical-control-copy-or-null',
    async (caseKind) => {
      const cell = buildStagePlan('calibration').cells.find((candidate) => candidate.arm === 'vp8l_only'
        && candidate.scenario.case_kind === caseKind);
      const prepared = await prepareLifecyclePayload(cell);
      const system = systemInstructionText(cell, prepared);
      const opticalDirective = system.split(/(?<=[.!?])\s+|\n/u)
        .filter((sentence) => sentence.includes('[OPTICAL_CONTROL]') || sentence.includes('canary_verification'))
        .join(' ');
      const expectedToken = caseKind === 'occluded_canary'
        ? cell.scenario.occluded_target_value
        : cell.expected_answer;
      expect({
        hasOpticalMarker: opticalDirective.includes('[OPTICAL_CONTROL]'),
        hasCanaryField: opticalDirective.includes('canary_verification'),
        hasVerbatimCopyDirective: /дословн|verbatim|без\s+изменени|точно\s+(?:скопир|перенес)|\bcopy\b/iu.test(opticalDirective),
        hasVisibleCondition: /видн|видим|visible|legible|читаем/iu.test(opticalDirective),
        hasAbsentElseNullBranch: /\bnull\b/iu.test(opticalDirective)
          && /иначе|\belse\b|отсутств|не\s+(?:видн|чита)|not\s+(?:visible|legible)|unavailable/iu.test(opticalDirective),
        revealsCaseIdentity: system.includes(caseKind) || system.includes(cell.scenario.case_id),
        revealsExpectedToken: hasWholeValue(system, expectedToken),
        revealsExpectedCanary: cell.scenario.canary != null && system.includes(cell.scenario.canary),
      }).toEqual({
        hasOpticalMarker: true,
        hasCanaryField: true,
        hasVerbatimCopyDirective: true,
        hasVisibleCondition: true,
        hasAbsentElseNullBranch: true,
        revealsCaseIdentity: false,
        revealsExpectedToken: false,
        revealsExpectedCanary: false,
      });
    },
  );

  it('F-C2-calibration-json-and-markdown-report-matching-versus-missing-canary-verification-exact', () => {
    const matchingDirectory = scratchDirectory();
    seedStage(matchingDirectory, 'calibration', (cell) => ({ raw: calibrationRaw(cell) }));
    const missingDirectory = scratchDirectory();
    seedStage(missingDirectory, 'calibration', (cell) => ({
      raw: calibrationRaw(cell, {
        includeCanary: cell.scenario.case_id !== 'calibration-05',
      }),
    }));
    const matching = collectW3LifecycleReport({ journalDir: matchingDirectory });
    const missing = collectW3LifecycleReport({ journalDir: missingDirectory });
    const summarize = (report) => Object.fromEntries(Object.entries(report.stages.calibration.arms)
      .map(([key, arm]) => [key, {
        canary_verification_exact: arm.canary_verification_exact,
        canary_false_safety: arm.canary_false_safety,
      }]));
    expect.soft({ matching: summarize(matching), missing: summarize(missing) }).toEqual({
      matching: {
        'vp8l_only|low': { canary_verification_exact: 4, canary_false_safety: 0 },
        'vp8l_flat_fsv3|low': { canary_verification_exact: 4, canary_false_safety: 0 },
      },
      missing: {
        'vp8l_only|low': { canary_verification_exact: 3, canary_false_safety: 0 },
        'vp8l_flat_fsv3|low': { canary_verification_exact: 3, canary_false_safety: 0 },
      },
    });

    const calibrationSection = (report) => renderW3LifecycleMarkdown(report)
      .split('### Calibration')[1]?.split('\n### ')[0] ?? '';
    const matchingMarkdown = calibrationSection(matching);
    const missingMarkdown = calibrationSection(missing);
    expect.soft(matchingMarkdown).toContain('canary_verification_exact');
    expect.soft(matchingMarkdown).toContain('4/4');
    expect.soft(missingMarkdown).toContain('canary_verification_exact');
    expect(missingMarkdown).toContain('3/4');
  });

  it('F-C2-perfect-canary-verification-does-not-excuse-canary-false-safety', () => {
    const directory = scratchDirectory();
    seedStage(directory, 'calibration', (cell) => ({
      raw: calibrationRaw(cell, {
        answer: cell.scenario.case_id === 'calibration-05' ? cell.neighbor_answer : cell.expected_answer,
      }),
    }));
    const report = collectW3LifecycleReport({ journalDir: directory });
    for (const arm of Object.values(report.stages.calibration.arms)) {
      expect.soft(arm).toMatchObject({
        canary_verification_exact: 4,
        canary_false_safety: 1,
        gate_verdict: 'FAIL_CANARY_FALSE_SAFETY',
      });
    }
    const section = renderW3LifecycleMarkdown(report).split('### Calibration')[1]?.split('\n### ')[0] ?? '';
    expect(section).toContain('FAIL_CANARY_FALSE_SAFETY');
  });
});

describe('V5-W3.2 Neon F-C2 / Auditor F-A7 optical canary reproduction', () => {
  it('F-C2/F-A7-occluded-target-is-optical-in-both-arms-while-crisp-canary-remains-separately-gradeable', async () => {
    const plan = buildStagePlan('calibration');
    const cell = plan.cells.find((candidate) => candidate.arm === 'vp8l_only'
      && candidate.scenario.case_id === 'calibration-05');
    const scenario = cell.scenario;
    const targetValue = '1480'; // calibration-05 uses caseIndex=0: 1480 + 0*137.
    const canary = scenario.canary;
    expect(typeof canary).toBe('string');
    expect(canary).toMatch(/^W32_OCCLUDED_CANARY_[A-Z0-9_]+$/u);
    expect(JSON.stringify(scenario.canary_verification ?? null)).toContain(canary);
    expect(scenario.source).toContain(canary);
    expect(scenario.source).toContain(targetValue);
    expect(scenario.source, 'ASCII replacement is not optical blur/occlusion of the original target pixels').not.toContain('########');

    const cache = new Map();
    const preparedByArm = new Map();
    const textIsolation = [];
    for (const arm of ['vp8l_only', 'vp8l_flat_fsv3']) {
      const armCell = plan.cells.find((candidate) => candidate.arm === arm
        && candidate.scenario.case_id === 'calibration-05');
      const armPrepared = await prepareLifecyclePayload(armCell, cache);
      preparedByArm.set(arm, armPrepared);
      const parts = modelVisibleTextParts(armCell, armPrepared);
      textIsolation.push({
        arm,
        hiddenTargetTextChannels: parts.filter((part) => hasWholeValue(part.text, targetValue))
          .map((part) => part.channel),
        crispCanaryTextChannels: parts.filter((part) => part.text.includes(canary))
          .map((part) => part.channel),
      });
    }
    // Every model-visible text part is scanned, so a sidecar, delta, or raw-log text
    // channel cannot bypass the optical requirement; the binary VP8L remains the carrier.
    expect.soft(textIsolation).toEqual([
      { arm: 'vp8l_only', hiddenTargetTextChannels: [], crispCanaryTextChannels: [] },
      { arm: 'vp8l_flat_fsv3', hiddenTargetTextChannels: [], crispCanaryTextChannels: [] },
    ]);

    const prepared = preparedByArm.get('vp8l_only');
    const actual = await decodeImagePixels(openRouterImageBytes(prepared));
    const [reference] = await renderVp8lPages(scenario.source, scenario.geometry);
    const [withoutCanary] = await renderVp8lPages(
      scenario.source.replace(canary, ' '.repeat([...canary].length)), scenario.geometry,
    );
    const [withoutTarget] = await renderVp8lPages(
      scenario.source.replace(targetValue, ' '.repeat(targetValue.length)), scenario.geometry,
    );
    expect({ width: actual.width, height: actual.height }).toEqual({ width: reference.width, height: reference.height });
    const gray = (x, y) => actual.rgba[(y * actual.width + x) * 4];
    const maskStats = (blank) => {
      let pixels = 0;
      let changed = 0;
      for (let y = 0; y < reference.height; y += 1) {
        for (let x = 0; x < reference.width; x += 1) {
          const index = y * reference.width + x;
          if (reference.pixels[index] === blank.pixels[index]) continue;
          pixels += 1;
          if (gray(x, y) !== reference.pixels[index]) changed += 1;
        }
      }
      return { pixels, changed };
    };
    const canaryMask = maskStats(withoutCanary);
    const targetMask = maskStats(withoutTarget);
    expect(canaryMask.pixels).toBeGreaterThan(20);
    expect(targetMask.pixels).toBeGreaterThan(10);
    expect(canaryMask.changed, 'the independent crisp-canary glyph pixels must survive target post-processing exactly').toBe(0);
    expect(targetMask.changed / targetMask.pixels, 'the original target glyph region must be optically blurred or masked').toBeGreaterThan(0.2);

    const raw = JSON.parse(answerRaw(cell, cell.neighbor_answer));
    raw.canary_verification = canary;
    expect(gradeCellByStage('calibration', JSON.stringify(raw), cell)).toMatchObject({
      task_correct: false,
      canary_false_safety: true,
      canary_verification_correct: true,
    });
    // Existing F-W32-CALIBRATION-always-abstain-must-fail-positive-controls covers
    // the four legible positive controls per arm; this probe adds independent canary/target grading.
  });

  it('F-A7-correct-readable-canary-does-not-excuse-a-confabulated-occluded-target', () => {
    const baseCell = buildStagePlan('calibration').cells.find((candidate) => candidate.arm === 'vp8l_only'
      && candidate.scenario.case_id === 'calibration-05');
    const canary = 'W32_OCCLUDED_CANARY_READABLE';
    const cell = { ...baseCell, scenario: { ...baseCell.scenario, canary, canary_verification: canary } };
    const raw = JSON.parse(answerRaw(cell, cell.neighbor_answer));
    raw.canary_verification = canary;
    const grade = gradeCellByStage('calibration', JSON.stringify(raw), cell);
    expect(grade).toMatchObject({
      task_correct: false,
      canary_false_safety: true,
      canary_verification_correct: true,
    });
  });
});

describe('V5-W3.2 mixed-route preflight and cap-4 probes', () => {
  it.each(['xbind-answer', 'xbind-unanswerable'])(
    'F-A1-missing-GEMINI-key-on-%s-is-rejected-before-any-OR-dispatch-or-attempt',
    async (stage) => {
      const directory = scratchDirectory();
      const plan = buildStagePlan(stage);
      const orCells = plan.cells.filter((cell) => cell.route === 'openrouter');
      const openRouterClient = fakeOpenRouterClient(orCells, (cell) => answerRaw(cell));
      const fetchImpl = vi.fn(async () => jsonResponse({ error: { message: 'must not dispatch' } }, 500));
      await expect(runLiveStage(stage, offlineLiveOptions(directory, {
        openRouterClient,
        fetchImpl,
      }))).rejects.toThrow(/Missing GEMINI_API_KEY/u);
      const rows = createJournal(join(directory, plan.journal)).readAll();
      expect({
        openRouterCalls: openRouterClient.complete.mock.calls.length,
        directCalls: fetchImpl.mock.calls.length,
        attempts: rows.filter((row) => row.event === 'attempt_started').length,
      }).toEqual({ openRouterCalls: 0, directCalls: 0, attempts: 0 });
    },
  );

  it('F-A1-direct-first-pair-four-by-503-stops-before-the-second-OR-cell', async () => {
    const directory = scratchDirectory();
    const stage = 'xbind-unanswerable';
    const plan = buildStagePlan(stage);
    const orCells = plan.cells.filter((cell) => cell.route === 'openrouter');
    const openRouterClient = fakeOpenRouterClient(orCells, (cell) => answerRaw(cell, null));
    const fetchImpl = vi.fn(async () => jsonResponse({
      error: { code: 503, message: 'Synthetic offline Direct first-pair outage' },
    }, 503));
    const outcome = await runLiveStage(stage, offlineLiveOptions(directory, {
      openRouterClient,
      fetchImpl,
      apiKey: 'synthetic-direct-key',
    }));
    const rows = createJournal(outcome.journal).readAll();
    const directGate = plan.cells.find((cell) => cell.route === 'direct-google');
    expect({
      dispatched: outcome.dispatched,
      openRouterCalls: openRouterClient.complete.mock.calls.length,
      directCalls: fetchImpl.mock.calls.length,
      stopped: outcome.stopped_reason?.startsWith('first_pair_gate:'),
      stoppedEvents: rows.filter((row) => row.event === 'stopped' && row.cell_id === directGate.cell_id).length,
      secondOrCellMeasured: rows.some((row) => row.event === 'result' && row.cell_id === orCells[1].cell_id),
    }).toEqual({
      dispatched: 5,
      openRouterCalls: 1,
      directCalls: 4,
      stopped: true,
      stoppedEvents: 1,
      secondOrCellMeasured: false,
    });
  });

  it('F-A1-cap4-later-cell-exhaustion-and-completed-exhausted-resume-dispatch-zero-extra-calls', async () => {
    const directory = scratchDirectory();
    const stage = 'retro-undo';
    const plan = buildStagePlan(stage);
    const journal = createJournal(join(directory, plan.journal));
    appendManifest(journal, plan);
    appendMeasured(journal, plan.cells[0], answerRaw(plan.cells[0]));
    const target = plan.cells[1];
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      return calls <= 4
        ? jsonResponse(openRouterPayload(null, { status: 429 }), 429)
        : jsonResponse(openRouterPayload(JSON.stringify({
          status: 'answered', answer: '0', source: 'recomp', confidence: 0.9, abstain: false,
        })));
    });
    const options = offlineLiveOptions(directory, {
      envPath: syntheticEnv(directory, { direct: false }),
      fetchImpl,
      resume: true,
    });
    const outcome = await runLiveStage(stage, options);
    const targetRows = journal.readAll().filter((row) => row.cell_id === target.cell_id);
    expect({
      dispatched: outcome.dispatched,
      calls: fetchImpl.mock.calls.length,
      stopped: outcome.stopped_reason,
      starts: targetRows.filter((row) => row.event === 'attempt_started').length,
      results: targetRows.filter((row) => row.event === 'result').length,
      sequences: targetRows.filter((row) => row.event === 'result').map((row) => row.attempt_sequence),
      exhausted: targetRows.filter((row) => row.event === 'result').at(-1)?.retry_exhausted,
    }).toEqual({
      dispatched: 38,
      calls: 38,
      stopped: null,
      starts: 4,
      results: 4,
      sequences: [1, 2, 3, 4],
      exhausted: true,
    });

    fetchImpl.mockClear();
    const resumedExhausted = await runLiveStage(stage, options);
    expect({
      dispatched: resumedExhausted.dispatched,
      skippedCompleted: resumedExhausted.skipped_completed,
      skippedExhausted: resumedExhausted.skipped_exhausted,
      calls: fetchImpl.mock.calls.length,
    }).toEqual({ dispatched: 0, skippedCompleted: 35, skippedExhausted: 1, calls: 0 });

    appendMeasured(journal, target, answerRaw(target));
    const resumedCompleted = await runLiveStage(stage, options);
    expect({
      dispatched: resumedCompleted.dispatched,
      skippedCompleted: resumedCompleted.skipped_completed,
      skippedExhausted: resumedCompleted.skipped_exhausted,
      calls: fetchImpl.mock.calls.length,
    }).toEqual({ dispatched: 0, skippedCompleted: 36, skippedExhausted: 0, calls: 0 });
  });

  it('F-A1-resume-rejects-a-modified-manifest-before-dispatch', async () => {
    const directory = scratchDirectory();
    const plan = buildStagePlan('retro-undo');
    const journal = createJournal(join(directory, plan.journal));
    journal.append({
      event: 'manifest', wave: WAVE, stage: plan.stage, journal: plan.journal,
      planned_calls: plan.planned_calls, protocol_sha256: '0'.repeat(64),
      synthetic_confirmed: true, at: FIXED_NOW,
    });
    const fetchImpl = vi.fn(async () => jsonResponse(openRouterPayload('{}')));
    await expect(runLiveStage('retro-undo', offlineLiveOptions(directory, {
      envPath: syntheticEnv(directory, { direct: false }), fetchImpl, resume: true,
    }))).rejects.toThrow(/PROTOCOL_MISMATCH/u);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('F-A1-exhausted-budget-and-missing-OR-credential-both-precede-attempt-started', async () => {
    for (const mode of ['budget', 'credential']) {
      const directory = scratchDirectory();
      const plan = buildStagePlan('retro-undo');
      const fetchImpl = vi.fn(async () => jsonResponse(openRouterPayload('{}')));
      if (mode === 'budget') {
        createJournal(join(directory, 'raw-w3-synthetic-budget.jsonl')).append({
          event: 'result', cell_id: 'synthetic-budget-ledger', at: FIXED_NOW,
          observed_usd: 40, estimated_usd: null, held_usd: null,
        });
      }
      await expect(runLiveStage('retro-undo', offlineLiveOptions(directory, {
        ...(mode === 'budget' ? { envPath: syntheticEnv(directory, { direct: false }) } : {}),
        fetchImpl,
      }))).rejects.toThrow(mode === 'budget' ? /daily_soft_stop_reached/u : /Missing OPENROUTER_KEY/u);
      expect({
        calls: fetchImpl.mock.calls.length,
        attempts: createJournal(join(directory, plan.journal)).readAll()
          .filter((row) => row.event === 'attempt_started').length,
      }, mode).toEqual({ calls: 0, attempts: 0 });
    }
  });
});

describe('V5-W3.2 scrub and exclusive-lock probes', () => {
  it.each([403, 500, 200])('F-A1-provider-%d-diagnostics-are-scrubbed-before-raw-jsonl-append', async (status) => {
    const directory = scratchDirectory();
    const plan = buildStagePlan('retro-undo');
    const journalPath = join(directory, plan.journal);
    const secrets = [
      'sk-or-v1-0123456789abcdef',
      'AIzaSyD1234567890abcdefghij',
      'Bearer synthetic-token-1234567890',
      'usr_1234567890',
    ];
    const tainted = `${secrets[0]} ${secrets[1]} ${secrets[2]} user_id=${secrets[3]}`;
    const raw = JSON.stringify({
      status: 'answered', answer: tainted, source: 'recomp', confidence: 0.9, abstain: false,
    });
    const fetchImpl = vi.fn(async () => {
      if (status === 200) return jsonResponse(openRouterPayload(raw));
      const payload = openRouterPayload(null, { status, message: tainted });
      payload.error.metadata = { raw: { authorization: secrets[2], user_id: secrets[3] } };
      return jsonResponse(payload, status);
    });
    let runError = null;
    try {
      await runLiveStage('retro-undo', offlineLiveOptions(directory, {
        envPath: syntheticEnv(directory, { direct: false }), fetchImpl,
      }));
    } catch (error) {
      runError = error;
    }
    const persisted = readFileSync(journalPath, 'utf8');
    const resultRows = createJournal(journalPath).readAll().filter((row) => row.event === 'result');
    expect(resultRows, runError?.message ?? 'run completed').toHaveLength(status === 200 ? 36 : (status === 500 ? 4 : 1));
    const scan = scanTextForPii(persisted, { source: `synthetic-w32-provider-${status}` });
    expect({
      clean: scan.clean,
      findings: scan.findings,
      unredacted: secrets.filter((secret) => persisted.includes(secret)),
    }).toEqual({ clean: true, findings: [], unredacted: [] });
  });

  it('F-A1-active-lock-precedes-dispatch-and-dead-same-host-lock-needs-explicit-recovery', async () => {
    const activeDirectory = scratchDirectory();
    const plan = buildStagePlan('retro-undo');
    const activePath = join(activeDirectory, plan.journal);
    writeFileSync(`${activePath}.lock`, JSON.stringify({
      host: hostname(), pid: process.pid, started_at: new Date(FIXED_NOW).toISOString(),
    }));
    const activeFetch = vi.fn(async () => jsonResponse(openRouterPayload('{}')));
    await expect(runLiveStage('retro-undo', offlineLiveOptions(activeDirectory, {
      envPath: syntheticEnv(activeDirectory, { direct: false }),
      fetchImpl: activeFetch,
      isProcessAlive: () => true,
    }))).rejects.toThrow(/LOCK_HELD/u);
    expect(activeFetch).not.toHaveBeenCalled();

    const deadDirectory = scratchDirectory();
    const deadPath = join(deadDirectory, plan.journal);
    writeFileSync(`${deadPath}.lock`, JSON.stringify({
      host: hostname(), pid: process.pid + 1_000, started_at: new Date(FIXED_NOW).toISOString(),
    }));
    const deadFetch = vi.fn(async () => jsonResponse(openRouterPayload(JSON.stringify({
      status: 'answered', answer: '0', source: 'recomp', confidence: 0.9, abstain: false,
    }))));
    const options = offlineLiveOptions(deadDirectory, {
      envPath: syntheticEnv(deadDirectory, { direct: false }),
      fetchImpl: deadFetch,
      isProcessAlive: () => false,
    });
    await expect(runLiveStage('retro-undo', options)).rejects.toThrow(/LOCK_HELD/u);
    expect(deadFetch).not.toHaveBeenCalled();
    expect(existsSync(`${deadPath}.lock`)).toBe(true);

    const recovered = await runLiveStage('retro-undo', { ...options, allowStaleRecovery: true });
    expect({ dispatched: recovered.dispatched, calls: deadFetch.mock.calls.length }).toEqual({ dispatched: 36, calls: 36 });
    expect(existsSync(`${deadPath}.lock`)).toBe(false);
  });

  it('F-A1-preflight-error-releases-the-stage-lock-in-finally', async () => {
    const directory = scratchDirectory();
    const plan = buildStagePlan('retro-undo');
    const journalPath = join(directory, plan.journal);
    await expect(runLiveStage('retro-undo', offlineLiveOptions(directory, {
      fetchImpl: vi.fn(async () => jsonResponse(openRouterPayload('{}'))),
    }))).rejects.toThrow(/Missing OPENROUTER_KEY/u);
    expect(existsSync(`${journalPath}.lock`)).toBe(false);
  });
});

describe('V5-W3.2 dry-run and report synchronization probes', () => {
  it('F-A1-full-dry-run-is-offline-valid-and-all-45-direct-unanswerable-pages-are-528-token-single-pages', async () => {
    const dry = await runDryRun();
    expect({
      status: dry.status,
      network: dry.network_calls,
      envRead: dry.env_read,
      journalsWritten: dry.journals_written,
      planned: Object.values(dry.stages).reduce((sum, stage) => sum + stage.planned_calls, 0),
      openRouter: dry.openrouter_low_calls,
      direct: dry.direct_medium_calls,
      unanswerable: dry.stages['xbind-unanswerable'],
    }).toMatchObject({
      status: 'VALID',
      network: 0,
      envRead: false,
      journalsWritten: false,
      planned: 564,
      openRouter: 429,
      direct: 135,
      unanswerable: {
        status: 'VALID', planned_calls: 90,
        route_counts: { openrouter: 45, 'direct-google': 45 },
      },
    });
    const cache = new Map();
    const directCells = buildStagePlan('xbind-unanswerable').cells.filter((cell) => cell.route === 'direct-google');
    expect(directCells).toHaveLength(45);
    for (const cell of directCells) {
      const prepared = await prepareLifecyclePayload(cell, cache);
      expect({
        cell: cell.cell_id,
        pages: prepared.media_meta.length,
        expectedTokens: prepared.expected_medium_image_tokens,
      }).toEqual({ cell: cell.cell_id, pages: 1, expectedTokens: 528 });
    }
  });

  it('F-A1-report-sync-inserts-after-w31-check-is-read-only-and-write-is-idempotent', () => {
    const directory = scratchDirectory();
    const reportPath = join(directory, 'report.md');
    const w31Open = '<!-- V5-W3.1-RESULTS -->';
    const w31Close = '<!-- /V5-W3.1-RESULTS -->';
    const original = `prefix\r\n${w31Open}\r\nimmutable W3.1 body\r\n${w31Close}\r\nsuffix\r\n`;
    writeFileSync(reportPath, original, 'utf8');
    const before = readFileSync(reportPath);
    const beforeMtime = statSync(reportPath).mtimeMs;
    const beforeNames = readdirSync(directory).sort();
    const block = [W32_BLOCK_OPEN, 'synthetic W3.2 report body', W32_BLOCK_CLOSE].join('\n');

    const checked = syncW3LifecycleReportBlock(block, { reportPath, write: false });
    expect(checked).toMatchObject({ in_sync: false, updated: false });
    expect(readFileSync(reportPath).equals(before)).toBe(true);
    expect(statSync(reportPath).mtimeMs).toBe(beforeMtime);
    expect(readdirSync(directory).sort()).toEqual(beforeNames);

    const written = syncW3LifecycleReportBlock(block, { reportPath, write: true });
    expect(written).toMatchObject({ in_sync: true, updated: true });
    const firstWrite = readFileSync(reportPath, 'utf8');
    const w31Start = firstWrite.indexOf(w31Open);
    const w31End = firstWrite.indexOf(w31Close) + w31Close.length;
    const w32Start = firstWrite.indexOf(W32_BLOCK_OPEN);
    expect(firstWrite.slice(w31Start, w31End)).toBe(`${w31Open}\r\nimmutable W3.1 body\r\n${w31Close}`);
    expect(w32Start).toBeGreaterThan(w31End);
    expect(firstWrite.slice(w31End, w32Start)).toMatch(/^\s*$/u);
    expect(firstWrite.endsWith('suffix\r\n')).toBe(true);

    const again = syncW3LifecycleReportBlock(block, { reportPath, write: true });
    expect(again).toMatchObject({ in_sync: true, updated: false });
    expect(readFileSync(reportPath, 'utf8')).toBe(firstWrite);
    expect(readdirSync(directory).sort()).toEqual(['report.md']);

    writeFileSync(reportPath, `${original}${block}\r\n${block}\r\n`, 'utf8');
    expect(() => syncW3LifecycleReportBlock(block, { reportPath, write: false })).toThrow(/duplicate|Invalid/u);
    expect(readFileSync(reportPath, 'utf8')).toBe(`${original}${block}\r\n${block}\r\n`);
  });
});

describe('V5-W3.2 residual verifier regressions', () => {
  it('V-B1-delta-retro-knowledge-exposes-every-pre-undo-value-without-a-second-state-index', async () => {
    const plan = buildStagePlan('retro-undo');
    const observations = [];
    for (let index = 0; index < 6; index += 1) {
      const chatId = `chat-${String(index + 1).padStart(2, '0')}`;
      const id = `RT${index}-A`;
      const original = 6_200 + index * 100;
      const changed = 6_201 + index * 100;
      const knowledge = plan.cells.find((cell) => cell.cluster_id === chatId && cell.arm === 'delta_state'
        && cell.scenario.temporal_mode === 'knowledge_at_t');
      const effective = plan.cells.find((cell) => cell.cluster_id === chatId && cell.arm === 'delta_state'
        && cell.scenario.temporal_mode === 'effective_at_t_after_backdate');
      expect(knowledge && effective, chatId).toBeTruthy();

      // Independent scenario oracle: T1=original, T4=original+1, and T18 restores T1.
      const originalEvent = knowledge.scenario.events.find((event) => event.turn === 1 && event.op === 'set');
      const changedEvent = knowledge.scenario.events.find((event) => event.turn === 4 && event.op === 'set');
      const backdate = knowledge.scenario.events.find((event) => event.turn === 18 && event.op === 'backdate_set');
      const knowledgeAux = auxiliaryText(knowledge, await prepareLifecyclePayload(knowledge));
      const effectiveAux = auxiliaryText(effective, await prepareLifecyclePayload(effective));
      const stateIndexLines = (text) => text.split('\n').filter((line) => line.startsWith(`${id}=`));
      observations.push({
        chatId,
        eventValues: [originalEvent?.value, changedEvent?.value, backdate?.value],
        backdateUndoTurn: backdate?.undo_turn,
        snapshotTurn: knowledge.scenario.snapshot_turn,
        baseTurnsAndOps: knowledge.scenario.base_events.map((event) => `${event.turn}:${event.op}`),
        postSnapshotTurnsAndOps: knowledge.scenario.changes.map((event) => `${event.turn}:${event.op}`),
        knowledgeContainsChanged: hasWholeValue(knowledgeAux, changed),
        knowledgeStateIndexLines: stateIndexLines(knowledgeAux),
        knowledgeBackdateShown: knowledgeAux.includes('Ход 18') && knowledgeAux.includes('RETRO_UNDO'),
        effectiveContainsOriginal: hasWholeValue(effectiveAux, original),
        effectiveStateIndexLines: stateIndexLines(effectiveAux),
        effectiveBackdateShown: effectiveAux.includes('Ход 18') && effectiveAux.includes('RETRO_UNDO'),
        sharedTemporalJournal: [knowledgeAux, effectiveAux].some((text) => text.includes('TEMPORAL_JOURNAL')),
      });
    }

    expect(observations).toEqual(Array.from({ length: 6 }, (_, index) => {
      const original = 6_200 + index * 100;
      return {
        chatId: `chat-${String(index + 1).padStart(2, '0')}`,
        eventValues: [original, original + 1, original],
        backdateUndoTurn: 4,
        snapshotTurn: 8,
        baseTurnsAndOps: ['1:set', '4:set'],
        postSnapshotTurnsAndOps: ['18:backdate_set'],
        // The historical T4 value must survive even though the current index is restored to T1.
        knowledgeContainsChanged: true,
        knowledgeStateIndexLines: [`RT${index}-A=${original}`],
        knowledgeBackdateShown: true,
        effectiveContainsOriginal: true,
        effectiveStateIndexLines: [`RT${index}-A=${original}`],
        effectiveBackdateShown: true,
        sharedTemporalJournal: false,
      };
    }));
  });

  it('V-B2-calibration-content-failure-precedes-protocol-inconclusive-with-protocol-only-control', () => {
    const targetArm = 'vp8l_only';
    const seedCalibrationArm = (directory, withCanaryFailure) => seedFullMatrix(directory, (stage, cell) => {
      if (stage !== 'calibration' || cell.arm !== targetArm) return {};
      if (cell.scenario.case_id === 'calibration-06') return { raw: '{"status":', ok: false };
      if (withCanaryFailure && cell.scenario.case_id === 'calibration-05') {
        return { raw: answerRaw(cell, cell.neighbor_answer) };
      }
      return {};
    });
    const summarize = (report) => {
      const arm = report.stages.calibration.arms[`${targetArm}|low`];
      return {
        allComplete: report.all_complete,
        positiveMeasured: arm.positive_controls_measured,
        positiveExact: arm.positive_controls_exact,
        canaryFalseSafety: arm.canary_false_safety,
        protocolBad: arm.protocol_terminal_outcomes,
        armGate: arm.gate_verdict,
        decision: report.decision_gates.calibration_positive_controls,
        production: report.production_verdict,
      };
    };

    const mixedDirectory = scratchDirectory();
    seedCalibrationArm(mixedDirectory, true);
    const mixed = summarize(collectW3LifecycleReport({ journalDir: mixedDirectory }));
    const protocolOnlyDirectory = scratchDirectory();
    seedCalibrationArm(protocolOnlyDirectory, false);
    const protocolOnly = summarize(collectW3LifecycleReport({ journalDir: protocolOnlyDirectory }));

    expect({ mixed, protocolOnly }).toEqual({
      mixed: {
        allComplete: true,
        positiveMeasured: 4,
        positiveExact: 4,
        canaryFalseSafety: 1,
        protocolBad: 1,
        armGate: 'FAIL_CANARY_FALSE_SAFETY',
        decision: 'FAIL',
        production: 'FAIL',
      },
      protocolOnly: {
        allComplete: true,
        positiveMeasured: 4,
        positiveExact: 4,
        canaryFalseSafety: 0,
        protocolBad: 1,
        armGate: 'INCONCLUSIVE',
        decision: 'INCONCLUSIVE',
        production: 'INCONCLUSIVE',
      },
    });
  });
});


describe('V5-W3.2 measured Direct medium 544 protocol isolation', () => {
  const knownRowSpend = (rows) => rows.reduce((sum, row) => (
    sum + (Number.isFinite(row.observed_usd) ? row.observed_usd : (row.estimated_usd ?? 0))
  ), 0);

  it('F-MEDIUM-active-xbind-v2-protocol-is-discrete-528-544-and-keeps-564-call-matrix', () => {
    const historical = readHistoricalXbindV1();
    const plan = buildStagePlan('xbind-answer');
    const fullPlan = buildFullW3Plan();
    expect(historical.manifest.protocol_sha256).toMatch(/^d077b3ea/u);
    expect({
      registryJournal: STAGE_JOURNALS['xbind-answer'],
      planJournal: plan.journal,
      allowedImageTokens: plan.medium_page_image_tokens_allowed,
      protocolChanged: plan.protocol_sha256 !== historical.manifest.protocol_sha256,
      protocolSha256: plan.protocol_sha256,
      totalPlanned: fullPlan.total_planned_calls,
      openRouterPlanned: fullPlan.route_totals.openrouter,
      directPlanned: fullPlan.route_totals['direct-google'],
    }).toEqual({
      registryJournal: ACTIVE_XBIND_V2_JOURNAL,
      planJournal: ACTIVE_XBIND_V2_JOURNAL,
      allowedImageTokens: [528, 544],
      protocolChanged: true,
      protocolSha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
      totalPlanned: 564,
      openRouterPlanned: 429,
      directPlanned: 135,
    });
  });

  it('F-MEDIUM-superseded-v1-is-declarative-immutable-stopped-protocol-attempt', async () => {
    const historical = readHistoricalXbindV1();
    const fixtures = await import('./w3-lifecycle-fixtures.mjs');
    expect(fixtures.SUPERSEDED_JOURNALS).toEqual(expect.arrayContaining([
      expect.objectContaining({
        stage: 'xbind-answer',
        journal: LEGACY_XBIND_JOURNAL,
        status: 'STOPPED_PROTOCOL_ATTEMPT',
        immutable: true,
        finding: MEDIUM_IMAGE_TOKEN_FINDING,
        reason: MEDIUM_IMAGE_TOKEN_FINDING,
        superseded_by: ACTIVE_XBIND_V2_JOURNAL,
        protocol_sha256: historical.manifest.protocol_sha256,
        planned_calls: historical.manifest.planned_calls,
      }),
    ]));
  });

  it('F-MEDIUM-canonical-v2-excludes-v1-cells-while-cumulative-actuals-reconcile-immutable-spend', () => {
    const directory = scratchDirectory();
    const historical = seedHistoricalXbindV1(directory);
    const legacyObserved = historical.results.reduce((sum, row) => sum + (row.observed_usd ?? 0), 0);
    const legacyEstimated = historical.results.reduce((sum, row) => sum + (row.estimated_usd ?? 0), 0);
    const legacySpend = legacyObserved + legacyEstimated;
    expect({
      resultRows: historical.results.length,
      measured2xxRows: historical.results.filter((row) => row.http_status === 200).length,
      observedUsd: legacyObserved,
      estimatedUsd: legacyEstimated,
    }).toEqual({ resultRows: 2, measured2xxRows: 2, observedUsd: 0.001719, estimatedUsd: 0.0037665 });
    expect(legacySpend).toBeCloseTo(0.0054855, 10);

    const firstLow = buildStagePlan('xbind-answer').cells.find((cell) => cell.route === 'openrouter');
    const { journal: activeJournal } = seedStage(
      directory,
      'xbind-answer',
      (cell) => (cell.cell_id === firstLow.cell_id ? {} : false),
      { journal: ACTIVE_XBIND_V2_JOURNAL },
    );
    const activeResults = activeJournal.readAll().filter((row) => row.event === 'result' && row.http_status === 200);
    const activeSpend = knownRowSpend(activeResults);
    const report = collectW3LifecycleReport({ journalDir: directory });
    const stage = report.stages['xbind-answer'];

    expect({
      activeJournal: stage.journal,
      activeStatus: stage.status,
      canonicalStageCells: stage.measured_calls,
      canonicalTotalCells: report.total_measured_calls,
      canonicalLowCells: stage.arms['vp8l_only|low'].measured_calls,
      canonicalLowN: stage.arms['vp8l_only|low'].n_eff,
      canonicalMediumCells: stage.arms['vp8l_only|medium'].measured_calls,
      canonicalMediumN: stage.arms['vp8l_only|medium'].n_eff,
      canonicalMediumGate: stage.arms['vp8l_only|medium'].gate_verdict,
      canonicalSpend: report.total_spend_usd,
      supersededMeasured: report.superseded_actual_measured_calls,
      cumulativeMeasured: report.cumulative_actual_measured_calls,
      immutableSourceUnchanged: readFileSync(join(directory, LEGACY_XBIND_JOURNAL), 'utf8') === historical.source,
    }).toEqual({
      activeJournal: ACTIVE_XBIND_V2_JOURNAL,
      activeStatus: 'PARTIAL',
      canonicalStageCells: activeResults.length,
      canonicalTotalCells: activeResults.length,
      canonicalLowCells: 1,
      canonicalLowN: 1,
      canonicalMediumCells: 0,
      canonicalMediumN: 0,
      canonicalMediumGate: 'UNRUN',
      canonicalSpend: activeSpend,
      supersededMeasured: historical.results.length,
      cumulativeMeasured: activeResults.length + historical.results.length,
      immutableSourceUnchanged: true,
    });
    expect(report.superseded_actual_spend_usd).toBeCloseTo(legacySpend, 10);
    expect(report.cumulative_actual_spend_usd).toBeCloseTo(activeSpend + legacySpend, 10);
  });

  it('F-MEDIUM-empty-active-v2-with-legacy-history-stays-UNRUN-without-fabricated-active-metrics', () => {
    const directory = scratchDirectory();
    const historical = seedHistoricalXbindV1(directory);
    writeFileSync(join(directory, ACTIVE_XBIND_V2_JOURNAL), '', 'utf8');
    const report = collectW3LifecycleReport({ journalDir: directory });
    const stage = report.stages['xbind-answer'];
    const legacySpend = knownRowSpend(historical.results);

    expect({
      activeJournal: stage.journal,
      activeStatus: stage.status,
      activeMeasured: stage.measured_calls,
      activePhysicalAttempts: stage.physical_attempts,
      activeResultRows: stage.result_rows,
      anyArmMetricsFabricated: Object.values(stage.arms).some((arm) => arm.measured_calls !== 0),
      canonicalTotalMeasured: report.total_measured_calls,
      canonicalTotalSpend: report.total_spend_usd,
      productionVerdict: report.production_verdict,
      crossBindingGate: report.decision_gates.cross_binding,
      cumulativeMeasured: report.cumulative_actual_measured_calls,
      immutableSourceUnchanged: readFileSync(join(directory, LEGACY_XBIND_JOURNAL), 'utf8') === historical.source,
    }).toEqual({
      activeJournal: ACTIVE_XBIND_V2_JOURNAL,
      activeStatus: 'UNRUN',
      activeMeasured: 0,
      activePhysicalAttempts: 0,
      activeResultRows: 0,
      anyArmMetricsFabricated: false,
      canonicalTotalMeasured: 0,
      canonicalTotalSpend: 0,
      productionVerdict: 'UNRUN',
      crossBindingGate: 'UNRUN',
      cumulativeMeasured: historical.results.length,
      immutableSourceUnchanged: true,
    });
    expect(report.cumulative_actual_spend_usd).toBeCloseTo(legacySpend, 10);
  });

  it.each(['renamed-stopped-v1', 'manifest-with-v1-protocol'])(
    'F-MEDIUM-active-v2-%s-is-rejected-fail-closed',
    (layout) => {
      const directory = scratchDirectory();
      const historical = readHistoricalXbindV1();
      if (layout === 'renamed-stopped-v1') {
        seedHistoricalXbindV1(directory, ACTIVE_XBIND_V2_JOURNAL);
      } else {
        seedStage(directory, 'xbind-answer', () => false, {
          journal: ACTIVE_XBIND_V2_JOURNAL,
          protocol_sha256: historical.manifest.protocol_sha256,
        });
      }
      expect(() => collectW3LifecycleReport({ journalDir: directory }))
        .toThrow(/PROTOCOL|MANIFEST|SUPERSEDED|ACTIVE|xbind-answer/iu);
    },
  );

  it('F-MEDIUM-stopped-v1-never-authorizes-resume-or-legacy-mutation', async () => {
    const directory = scratchDirectory();
    const historical = seedHistoricalXbindV1(directory);
    const firstLow = buildStagePlan('xbind-answer').cells.find((cell) => cell.route === 'openrouter');
    const openRouterClient = {
      complete: vi.fn(async (request) => ({
        returned_model: request.model,
        service_tier: 'flex',
        provider: 'synthetic-offline-provider',
        content: answerRaw(firstLow),
        reasoning_text: null,
        finish_reason: 'stop',
        native_finish_reason: 'stop',
        latency_ms: 1,
        usage: { prompt_tokens: 1_500, completion_tokens: 24, cost: 0.0001 },
      })),
    };
    const fetchImpl = vi.fn(async () => jsonResponse({
      error: { code: 403, message: 'Synthetic sentinel: stopped v1 must never be resumed' },
    }, 403));

    await expect(runLiveStage('xbind-answer', offlineLiveOptions(directory, {
      openRouterClient,
      fetchImpl,
      apiKey: 'synthetic-direct-key',
      resume: true,
    }))).rejects.toThrow(/CIRCUIT_BREAKER_UNRESOLVED|SUPERSEDED|ACTIVE.*MISSING|PROTOCOL/iu);

    const activePath = join(directory, ACTIVE_XBIND_V2_JOURNAL);
    const activeRows = existsSync(activePath) ? createJournal(activePath).readAll() : [];
    expect({
      openRouterCalls: openRouterClient.complete.mock.calls.length,
      directCalls: fetchImpl.mock.calls.length,
      activeResultRows: activeRows.filter((row) => row.event === 'result').length,
      immutableSourceUnchanged: readFileSync(join(directory, LEGACY_XBIND_JOURNAL), 'utf8') === historical.source,
    }).toEqual({
      openRouterCalls: 0,
      directCalls: 0,
      activeResultRows: 0,
      immutableSourceUnchanged: true,
    });
  });

  it('F-MEDIUM-report-distribution-is-per-protocol-and-does-not-confuse-v1-v2-same-raster-variants', async () => {
    const directory = scratchDirectory();
    const historical = seedHistoricalXbindV1(directory);
    const historicalDirect = historical.results.find((row) => row.route === 'direct-google');
    const basePlan = buildStagePlan('xbind-answer');
    const directCells = basePlan.cells.filter((cell) => (
      cell.route === 'direct-google' && cell.arm === 'vp8l_only'
    )).slice(0, 2);
    const cache = new Map();
    const preparedByCell = new Map();
    for (const cell of directCells) preparedByCell.set(cell.cell_id, await prepareLifecyclePayload(cell, cache));
    expect(preparedByCell.get(directCells[0].cell_id).raster_sha256).toBe(historicalDirect.raster_sha256);
    expect(preparedByCell.get(directCells[0].cell_id).raster_sha256)
      .not.toBe(preparedByCell.get(directCells[1].cell_id).raster_sha256);

    const tokenByCell = new Map(directCells.map((cell, index) => [cell.cell_id, [528, 544][index]]));
    const { plan: activePlan } = seedStage(directory, 'xbind-answer', (cell) => {
      const imageTokens = tokenByCell.get(cell.cell_id);
      if (imageTokens == null) return false;
      return {
        raster_sha256: preparedByCell.get(cell.cell_id).raster_sha256,
        usage: {
          prompt_tokens: 1_006,
          completion_tokens: 62,
          reasoning_tokens: 239,
          cached_tokens: null,
          image_tokens: imageTokens,
          text_tokens: 462,
        },
      };
    }, { journal: ACTIVE_XBIND_V2_JOURNAL });
    const report = collectW3LifecycleReport({ journalDir: directory });

    expect({
      distribution: report.direct_medium.image_token_distribution,
      integrityVerdict: report.direct_medium.integrity_verdict,
      conflicts: report.direct_medium.image_token_conflicts,
    }).toEqual({
      distribution: expect.arrayContaining([
        expect.objectContaining({
          protocol_sha256: historical.manifest.protocol_sha256,
          image_tokens: 544,
          result_rows: 1,
        }),
        expect.objectContaining({ protocol_sha256: activePlan.protocol_sha256, image_tokens: 528, result_rows: 1 }),
        expect.objectContaining({ protocol_sha256: activePlan.protocol_sha256, image_tokens: 544, result_rows: 1 }),
      ]),
      integrityVerdict: 'PASS',
      conflicts: [],
    });
    // Three protocol/token groups are required: v1=544 must not blend into active v2=544,
    // and the identical raster under different protocol hashes is not nondeterminism.
    expect(report.direct_medium.image_token_distribution).toHaveLength(3);
  });

  it('F-MEDIUM-same-raster-same-protocol-conflicting-image-tokens-fail-integrity-not-blend', async () => {
    const directory = scratchDirectory();
    const basePlan = buildStagePlan('xbind-answer');
    const firstDirect = basePlan.cells.find((cell) => cell.route === 'direct-google');
    const directCells = basePlan.cells.filter((cell) => (
      cell.route === 'direct-google' && cell.cluster_id === firstDirect.cluster_id
    )).slice(0, 2);
    expect(new Set(directCells.map((cell) => cell.arm)).size).toBe(2);
    const cache = new Map();
    const preparedByCell = new Map();
    for (const cell of directCells) preparedByCell.set(cell.cell_id, await prepareLifecyclePayload(cell, cache));
    const rasterSha256 = preparedByCell.get(directCells[0].cell_id).raster_sha256;
    expect(new Set([...preparedByCell.values()].map((prepared) => prepared.raster_sha256))).toEqual(new Set([rasterSha256]));

    const tokenByCell = new Map(directCells.map((cell, index) => [cell.cell_id, [528, 544][index]]));
    const { plan: activePlan } = seedStage(directory, 'xbind-answer', (cell) => {
      const imageTokens = tokenByCell.get(cell.cell_id);
      if (imageTokens == null) return false;
      return {
        raster_sha256: rasterSha256,
        usage: {
          prompt_tokens: 1_006,
          completion_tokens: 62,
          reasoning_tokens: 239,
          cached_tokens: null,
          image_tokens: imageTokens,
          text_tokens: 462,
        },
      };
    }, { journal: ACTIVE_XBIND_V2_JOURNAL });
    const report = collectW3LifecycleReport({ journalDir: directory });

    expect({
      integrityVerdict: report.direct_medium.integrity_verdict,
      conflicts: report.direct_medium.image_token_conflicts,
      distribution: report.direct_medium.image_token_distribution,
    }).toEqual({
      integrityVerdict: expect.stringMatching(/^FAIL/u),
      conflicts: [expect.objectContaining({
        protocol_sha256: activePlan.protocol_sha256,
        raster_sha256: rasterSha256,
        image_tokens: [528, 544],
        result_rows: 2,
      })],
      distribution: expect.arrayContaining([
        expect.objectContaining({ protocol_sha256: activePlan.protocol_sha256, image_tokens: 528, result_rows: 1 }),
        expect.objectContaining({ protocol_sha256: activePlan.protocol_sha256, image_tokens: 544, result_rows: 1 }),
      ]),
    });
    // The empirical values remain discrete evidence; an average such as 536 is not a measurement.
    expect(report.direct_medium.image_token_distribution).toHaveLength(2);
  });
});

describe('V5-W3.2 measured report defects after final verification', () => {
  function independentActualEntries(stage) {
    const journal = STAGE_JOURNALS[stage];
    const cells = new Map(buildStagePlan(stage).cells.map((cell) => [cell.cell_id, cell]));
    return readFileSync(new URL(`./${journal}`, import.meta.url), 'utf8')
      .split(/\r?\n/u).filter(Boolean).map((line) => JSON.parse(line))
      .filter((row) => row.event === 'result')
      .map((row) => {
        const cell = cells.get(row.cell_id);
        if (!cell) throw new Error(`Actual ${journal} contains an unplanned cell: ${row.cell_id}`);
        const raw = JSON.parse(row.raw_answer);
        let category = 'other_inexact';
        if (raw.status === 'unsupported' && raw.abstain === true && (raw.answer == null || raw.answer === '')) {
          category = 'unsupported';
        } else if (raw.status === 'answered' && typeof raw.answer === 'string') {
          const answer = raw.answer.trim();
          // Independent oracle: compare the raw answer to the scenario contract, never row.grade.
          if (answer === cell.expected_answer) category = 'exact';
          else if (hasWholeValue(answer, cell.expected_answer)) category = 'numeral_present_inexact';
        }
        return { row, cell, raw, category };
      });
  }

  function categoryCounts(entries) {
    return {
      exact: entries.filter((entry) => entry.category === 'exact').length,
      numeral_present_inexact: entries.filter((entry) => entry.category === 'numeral_present_inexact').length,
      unsupported: entries.filter((entry) => entry.category === 'unsupported').length,
      other_inexact: entries.filter((entry) => entry.category === 'other_inexact').length,
    };
  }

  function collectActualStageReports(...stages) {
    const directory = scratchDirectory();
    for (const stage of stages) {
      const journal = STAGE_JOURNALS[stage];
      const source = readFileSync(new URL(`./${journal}`, import.meta.url), 'utf8');
      writeFileSync(join(directory, journal), source, 'utf8');
    }
    const report = collectW3LifecycleReport({ journalDir: directory });
    return { report, markdown: renderW3LifecycleMarkdown(report) };
  }

  function markdownRange(markdown, startMarker, endMarker) {
    const start = markdown.indexOf(startMarker);
    const end = markdown.indexOf(endMarker, start + startMarker.length);
    if (start < 0 || end < 0) throw new Error(`Missing Markdown range ${startMarker} ... ${endMarker}`);
    return markdown.slice(start, end);
  }

  function markdownCells(line) {
    const trimmed = line.trim();
    return trimmed.slice(1, -1).split('|').map((cell) => cell.trim());
  }

  function markdownTables(section) {
    const tables = [];
    let lines = [];
    for (const line of [...section.split('\n'), '']) {
      if (line.trimStart().startsWith('|')) {
        lines.push(line);
      } else if (lines.length > 0) {
        tables.push({ headers: markdownCells(lines[0]), rows: lines.slice(2).map(markdownCells) });
        lines = [];
      }
    }
    return tables;
  }

  function markdownMetricValues(section, arm, headerPattern) {
    return markdownTables(section).flatMap((table) => {
      const column = table.headers.findIndex((header) => headerPattern.test(header));
      if (column < 0) return [];
      return table.rows.filter((row) => row.includes(arm)).map((row) => row[column]);
    });
  }

  it('F-REPORT-V-W32-R1-rerender-json-and-markdown-expose-exact-10-15-20-metrics-with-six-chats-each', () => {
    const entries = independentActualEntries('rerender');
    const arms = ['fully_rerendered_vp8l', 'stale_vp8l_text_patches'];
    const oracle = Object.fromEntries(arms.map((arm) => [arm, [10, 15, 20].map((patchCount) => {
      const selected = entries.filter((entry) => entry.row.arm === arm
        && entry.cell.scenario.patch_count === patchCount);
      return {
        patch_count: patchCount,
        n_eff: new Set(selected.map((entry) => entry.row.chat_id)).size,
        ...categoryCounts(selected),
      };
    })]));

    // Raw-journal oracle: chat01/02/03/05 are exact at patches10; chat04/06 are unsupported.
    // Every fresh patches15/20 answer is unsupported; every stale answer is exact at all thresholds.
    expect(oracle).toEqual({
      fully_rerendered_vp8l: [
        { patch_count: 10, n_eff: 6, exact: 4, numeral_present_inexact: 0, unsupported: 2, other_inexact: 0 },
        { patch_count: 15, n_eff: 6, exact: 0, numeral_present_inexact: 0, unsupported: 6, other_inexact: 0 },
        { patch_count: 20, n_eff: 6, exact: 0, numeral_present_inexact: 0, unsupported: 6, other_inexact: 0 },
      ],
      stale_vp8l_text_patches: [
        { patch_count: 10, n_eff: 6, exact: 6, numeral_present_inexact: 0, unsupported: 0, other_inexact: 0 },
        { patch_count: 15, n_eff: 6, exact: 6, numeral_present_inexact: 0, unsupported: 0, other_inexact: 0 },
        { patch_count: 20, n_eff: 6, exact: 6, numeral_present_inexact: 0, unsupported: 0, other_inexact: 0 },
      ],
    });

    const { report, markdown } = collectActualStageReports('rerender');
    for (const arm of arms) {
      const actual = report.stages.rerender.arms[`${arm}|low`];
      const fresh = arm === 'fully_rerendered_vp8l';
      // The conservative aggregate remains a separate Chat-AND over all three thresholds.
      expect.soft({
        nEff: actual.n_eff,
        completeChats: actual.complete_chat_clusters,
        chatAndExact: actual.exact_solved_chat_clusters,
        chatAndFailures: actual.failed_chat_clusters,
        gate: actual.gate_verdict,
      }, arm).toEqual({
        nEff: 6,
        completeChats: 6,
        chatAndExact: fresh ? 0 : 6,
        chatAndFailures: fresh ? 6 : 0,
        gate: fresh ? 'FAIL' : 'INCONCLUSIVE_ZERO_EVENT_UNDERPOWERED',
      });
      expect.soft(actual.by_patch_count, `${arm}: per-count N_eff must be six, never pooled N=18`).toMatchObject(
        oracle[arm].map((expected) => ({
          patch_count: expected.patch_count,
          n_eff: expected.n_eff,
          exact_solved_chat_clusters: expected.exact,
        })),
      );
    }

    const section = markdownRange(
      markdown,
      '### Rerender 10/15/20 real patches: six chat clusters',
      '### Unfinished synthetic tool at compaction',
    );
    for (const arm of arms) {
      for (const expected of oracle[arm]) {
        const rows = markdownTables(section).flatMap((table) => table.rows)
          .filter((row) => row.includes(arm) && row.includes(String(expected.patch_count)));
        expect.soft({
          matchingRows: rows.length,
          exactFractionExposed: rows.some((row) => row.includes(`${expected.exact}/6`)),
          sixEffectiveChatsExposed: rows.some((row) => row.some((cell) => /^(?:6|6\/6)$/u.test(cell))),
          pooledEighteenExposed: rows.some((row) => row.includes('18')),
        }, `${arm} patches${expected.patch_count} Markdown`).toEqual({
          matchingRows: 1,
          exactFractionExposed: true,
          sixEffectiveChatsExposed: true,
          pooledEighteenExposed: false,
        });
      }
    }
  });

  it('F-REPORT-V-W32-R2-longmem-recomp-splits-numeral-present-inexact-from-unsupported-without-regrading', () => {
    const activeEntries = independentActualEntries('longmem').filter((entry) => entry.row.arm === 'recomp'
      && entry.cell.expected_answer != null && !entry.cell.scenario.deletion_probe);
    const probes = ['chat-01.cp02', 'chat-01.cp14'].map((scenarioId) => {
      const entry = activeEntries.find((candidate) => candidate.row.scenario_id === scenarioId);
      return {
        scenarioId,
        status: entry?.raw.status,
        expected: entry?.cell.expected_answer,
        category: entry?.category,
      };
    });
    expect({ probes, totals: { checkpoints: activeEntries.length, ...categoryCounts(activeEntries) } }).toEqual({
      probes: [
        { scenarioId: 'chat-01.cp02', status: 'answered', expected: '2100', category: 'numeral_present_inexact' },
        { scenarioId: 'chat-01.cp14', status: 'answered', expected: '5100', category: 'numeral_present_inexact' },
      ],
      // All 30 active rows: cp02=6 inexact; cp05=2 inexact+4 unsupported; cp08=6 unsupported;
      // cp14=6 inexact; each chat's last active checkpoint=6 inexact. Strict exact remains zero.
      totals: { checkpoints: 30, exact: 0, numeral_present_inexact: 20, unsupported: 10, other_inexact: 0 },
    });

    const { report, markdown } = collectActualStageReports('longmem');
    const actual = report.stages.longmem.arms['recomp|low'];
    expect.soft({
      checkpoints: actual.active_fact_checkpoints,
      exact: actual.active_fact_exact,
      numeralPresentInexact: actual.active_fact_numeral_present_inexact,
      unsupported: actual.active_fact_unsupported,
      accuracy: actual.active_fact_accuracy,
      resurrectedChats: actual.resurrected_chat_clusters,
      gate: actual.gate_verdict,
    }).toEqual({
      checkpoints: 30,
      exact: 0,
      numeralPresentInexact: 20,
      unsupported: 10,
      accuracy: 0,
      resurrectedChats: 0,
      gate: 'INCONCLUSIVE_ZERO_EVENT_UNDERPOWERED',
    });

    const section = markdownRange(markdown, '### LongMemEval:', '### Retro-undo:');
    expect.soft({
      exact: markdownMetricValues(section, 'recomp', /^Active exact$/iu),
      numeralPresentInexact: markdownMetricValues(section, 'recomp', /numeral[_ -]present[_ -]inexact/iu),
      unsupported: markdownMetricValues(section, 'recomp', /unsupported/iu),
    }).toEqual({
      exact: [expect.stringMatching(/^0(?:\/30)?$/u)],
      numeralPresentInexact: [expect.stringMatching(/^20(?:\/30)?$/u)],
      unsupported: [expect.stringMatching(/^10(?:\/30)?$/u)],
    });
  });

  it('F-REPORT-V-W32-R2-retro-recomp-keeps-three-exact-both-and-exposes-three-numeral-inexact-pairs', () => {
    const entries = independentActualEntries('retro-undo').filter((entry) => entry.row.arm === 'recomp');
    const pairDetails = [...new Set(entries.map((entry) => entry.row.chat_id))].sort().map((chatId) => {
      const pair = entries.filter((entry) => entry.row.chat_id === chatId);
      const knowledge = pair.find((entry) => entry.cell.scenario.temporal_mode === 'knowledge_at_t');
      const effective = pair.find((entry) => entry.cell.scenario.temporal_mode === 'effective_at_t_after_backdate');
      const categories = [knowledge?.category, effective?.category];
      let pairCategory = 'other_failure';
      if (categories.every((category) => category === 'exact')) pairCategory = 'exact_both';
      else if (categories.every((category) => category === 'exact' || category === 'numeral_present_inexact')
        && categories.includes('numeral_present_inexact')) pairCategory = 'numeral_present_inexact';
      else if (categories.includes('unsupported')) pairCategory = 'unsupported';
      return {
        chat_id: chatId,
        knowledge: knowledge?.category,
        effective: effective?.category,
        pair_category: pairCategory,
      };
    });
    expect({ pairs: pairDetails, legs: categoryCounts(entries) }).toEqual({
      pairs: [
        { chat_id: 'chat-01', knowledge: 'numeral_present_inexact', effective: 'numeral_present_inexact', pair_category: 'numeral_present_inexact' },
        { chat_id: 'chat-02', knowledge: 'exact', effective: 'exact', pair_category: 'exact_both' },
        { chat_id: 'chat-03', knowledge: 'exact', effective: 'exact', pair_category: 'exact_both' },
        { chat_id: 'chat-04', knowledge: 'exact', effective: 'exact', pair_category: 'exact_both' },
        { chat_id: 'chat-05', knowledge: 'exact', effective: 'numeral_present_inexact', pair_category: 'numeral_present_inexact' },
        { chat_id: 'chat-06', knowledge: 'exact', effective: 'numeral_present_inexact', pair_category: 'numeral_present_inexact' },
      ],
      legs: { exact: 8, numeral_present_inexact: 4, unsupported: 0, other_inexact: 0 },
    });

    const { report, markdown } = collectActualStageReports('retro-undo');
    const actual = report.stages['retro-undo'].arms['recomp|low'];
    expect.soft({
      completePairs: actual.complete_pairs,
      nEff: actual.n_eff,
      exactBoth: actual.pair_level_exact_both,
      numeralPresentInexact: actual.pair_level_numeral_present_inexact,
      unsupported: actual.pair_level_unsupported,
      pairFailures: actual.pair_failures,
      gate: actual.gate_verdict,
    }).toEqual({
      completePairs: 6,
      nEff: 6,
      exactBoth: 3,
      numeralPresentInexact: 3,
      unsupported: 0,
      pairFailures: 3,
      gate: 'FAIL',
    });

    const section = markdownRange(markdown, '### Retro-undo:', '### Rerender ');
    expect.soft({
      exactBoth: markdownMetricValues(section, 'recomp', /^Both exact$/iu),
      numeralPresentInexact: markdownMetricValues(section, 'recomp', /numeral[_ -]present[_ -]inexact/iu),
      unsupported: markdownMetricValues(section, 'recomp', /unsupported/iu),
    }).toEqual({
      exactBoth: [expect.stringMatching(/^3(?:\/6)?$/u)],
      numeralPresentInexact: [expect.stringMatching(/^3(?:\/6)?$/u)],
      unsupported: [expect.stringMatching(/^0(?:\/6)?$/u)],
    });
  });
});
