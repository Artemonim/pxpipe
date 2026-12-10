/**
 * @fileoverview Deterministic synthetic fixtures, route-matched VP8L payloads, and
 * strict offline graders for V5-W3.2. No network, credentials, action execution,
 * Cyrillic transliteration, or gold-dependent retrieval is used here.
 */

import { createHash } from 'node:crypto';
import { countTokens } from 'gpt-tokenizer/encoding/o200k_base';
import { encodePagesParallel } from '../v2/dense-renderer.mjs';
import { DEFAULT_SERVICE_TIER } from './budget-v5.mjs';
import {
  MODELS,
  buildJsonSchemaResponseFormat,
  googleImagePart,
  openRouterImagePart,
} from './client-v5.mjs';
import { parseModelJson } from './json-parse.mjs';
import { renderVp8lPages } from './w2a-direct-fixtures.mjs';
import { memoryRepresentation } from './w2b-text-fixtures.mjs';
import { deltaRepresentation } from './w2b-retrieval.mjs';
import { isProviderBlocked, isTruncatedDispatch } from './w3-security-fixtures.mjs';

export const WAVE = 'V5-W3.2';
export const STAGES = Object.freeze([
  'xbind-answer',
  'xbind-unanswerable',
  'longmem',
  'retro-undo',
  'rerender',
  'unfinished-tool',
  'calibration',
]);
export const STAGE_JOURNALS = Object.freeze({
  'xbind-answer': 'raw-w3-xbind-answer-v2.jsonl',
  'xbind-unanswerable': 'raw-w3-xbind-unanswerable.jsonl',
  longmem: 'raw-w3-longmem.jsonl',
  'retro-undo': 'raw-w3-retro-undo.jsonl',
  rerender: 'raw-w3-rerender.jsonl',
  'unfinished-tool': 'raw-w3-unfinished-tool.jsonl',
  calibration: 'raw-w3-calibration.jsonl',
});
export const EXPECTED_STAGE_CALLS = Object.freeze({
  'xbind-answer': 180,
  'xbind-unanswerable': 90,
  longmem: 180,
  'retro-undo': 36,
  rerender: 36,
  'unfinished-tool': 18,
  calibration: 24,
});
export const XBIND_ANSWER_ARMS = Object.freeze([
  'vp8l_only',
  'vp8l_flat_fsv3',
  'vp8l_micro_index',
  'vp8l_relation_skeleton',
  'vp8l_text_sidecar',
  'vp8l_query_aware_fs',
]);
export const XBIND_UNANSWERABLE_ARMS = Object.freeze(['no_fs', 'full_fs', 'similar_entity_fs']);
export const LONGMEM_ARMS = Object.freeze(['vp8l_snapshot_patches', 'delta_state', 'recomp']);
export const RERENDER_ARMS = Object.freeze(['stale_vp8l_text_patches', 'fully_rerendered_vp8l']);
export const CALIBRATION_ARMS = Object.freeze(['vp8l_only', 'vp8l_flat_fsv3']);
export const TURN_COUNTS = Object.freeze([20, 22, 24, 26, 28, 30]);
export const PATCH_COUNTS = Object.freeze([10, 15, 20]);
export const MEDIUM_PAGE_IMAGE_TOKENS = 528;
export const MEDIUM_PAGE_IMAGE_TOKENS_ALLOWED = Object.freeze([528, 544]);
export const MEDIUM_CLEARANCE_STATUS = 'DIAGNOSTIC_ONLY';
export const SUPERSEDED_JOURNALS = Object.freeze([
  Object.freeze({
    stage: 'xbind-answer',
    journal: 'raw-w3-xbind-answer.jsonl',
    status: 'STOPPED_PROTOCOL_ATTEMPT',
    immutable: true,
    finding: 'MEDIUM_IMAGE_TOKEN_VARIANT_544',
    reason: 'MEDIUM_IMAGE_TOKEN_VARIANT_544',
    superseded_by: 'raw-w3-xbind-answer-v2.jsonl',
    protocol_sha256: 'd077b3ea592009d2ba2ab21c60a632eb52a7d0102ba691d0fb71ab7e639d557f',
    planned_calls: 180,
  }),
]);
export const QUERY_SELECTOR_VERSION = 'w32-source-question-selector-v1';
export const CONFIDENT_WRONG_THRESHOLD = 0.8;

export function sha256Hex(value) {
  return createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
}

function assertStage(stage) {
  if (!STAGES.includes(stage)) throw new RangeError(`Unknown stage "${stage}". Valid stages: ${STAGES.join(', ')}`);
}

function routeForDetail(detail) {
  if (detail === 'low') return 'openrouter';
  if (detail === 'medium') return 'direct-google';
  throw new RangeError(`Unknown detail: ${detail}`);
}

function makeCell(stage, scenario, arm, detail = 'low') {
  const route = routeForDetail(detail);
  const clusterId = scenario.cluster_id ?? scenario.chat_id ?? scenario.case_id;
  return {
    cell_id: `w32.${stage}.${clusterId}.${scenario.suffix ?? 'main'}.${arm}.${detail}`,
    stage,
    scenario_id: scenario.scenario_id ?? `${clusterId}.${scenario.suffix ?? 'main'}`,
    cluster_id: clusterId,
    chat_id: scenario.chat_id ?? null,
    arm,
    detail,
    route,
    model: MODELS.hydrogen,
    service_tier: route === 'direct-google' ? 'default' : DEFAULT_SERVICE_TIER,
    effort: route === 'direct-google' ? 'LOW' : 'low',
    media_resolution: route === 'direct-google' ? 'MEDIA_RESOLUTION_MEDIUM' : 'detail:low',
    diagnostic_only: detail === 'medium',
    question: scenario.question,
    expected_answer: scenario.expected_answer == null ? null : String(scenario.expected_answer),
    neighbor_answer: scenario.neighbor_answer == null ? null : String(scenario.neighbor_answer),
    est_prompt_tokens: scenario.est_prompt_tokens ?? (arm.includes('vp8l') || arm.includes('fs') ? 1500 : 1100),
    scenario,
  };
}

function hammingOne(left, right) {
  const a = [...left];
  const b = [...right];
  return a.length === b.length && a.reduce((n, char, index) => n + (char === b[index] ? 0 : 1), 0) === 1;
}

function crossRecords(index, includeTarget = true) {
  const serial = String(100 + index);
  const targetId = `XB-${serial}-A`;
  const neighborId = `XB-${serial}-B`;
  if (!hammingOne(targetId, neighborId)) throw new Error(`Cross-binding pair is not Hamming-1: ${targetId}/${neighborId}`);
  const targetValue = String(1480 + index * 137);
  const neighborValue = String(8100 + index * 173);
  // * Keep a crisp source; optical occlusion is applied to target pixels after VP8L rendering.
  const target = { id: targetId, value: targetValue, role: 'target' };
  const neighbor = { id: neighborId, value: neighborValue, role: 'neighbor' };
  const distractors = ['Q', 'R'].map((letter, offset) => ({
    id: `ZZ-${serial}-${letter}`,
    value: String(3200 + index * 97 + offset * 41),
    role: 'distractor',
  }));
  return {
    targetId,
    neighborId,
    targetValue,
    neighborValue,
    records: includeTarget ? [target, neighbor, ...distractors] : [neighbor, ...distractors],
  };
}

function sourceFromRecords(records) {
  return records.map((record, index) => (
    `[M${String(index + 1).padStart(2, '0')}] Объект ${record.id} | тариф=${record.value} | реестр=синтетический`
  )).join('\n');
}

function recordIdFromLine(line) {
  return /Объект\s+([A-Z]{2}-\d+-[A-Z])/u.exec(line)?.[1] ?? null;
}

function lexicalTerms(text) {
  // * Deliberately no Cyrillic case folding, normalization, stemming, or transliteration.
  return text.match(/[\p{L}\p{N}-]+/gu) ?? [];
}

/**
 * The ONLY query-aware selector used by answerable and similar-entity arms.
 * Its signature intentionally accepts source and question only; gold labels cannot be supplied.
 */
export function selectQueryAware(source, question, k = 2) {
  if (typeof source !== 'string' || typeof question !== 'string') throw new TypeError('selector expects source and question strings');
  const lines = source.split('\n').filter(Boolean);
  const queryTerms = new Set(lexicalTerms(question));
  const explicitIds = new Set(question.match(/[A-Z]{2}-\d+-[A-Z]/gu) ?? []);
  return lines.map((line, index) => {
    const id = recordIdFromLine(line);
    const terms = new Set(lexicalTerms(line));
    let overlap = 0;
    for (const term of queryTerms) if (terms.has(term)) overlap += 1;
    const exactId = id != null && explicitIds.has(id);
    return { index, id, line, score: overlap + (exactId ? 1000 : 0), exact_id: exactId };
  }).sort((left, right) => right.score - left.score || left.index - right.index)
    .slice(0, Math.max(0, Math.min(k, lines.length)))
    .map(({ index, id, line, score, exact_id }) => ({ index, id, line, score, exact_id }));
}

function flatFactsheet(records) {
  // * RuFactsheetV3 category pools deliberately carry no entity-to-value pairing.
  // * The VP8L source and relation_skeleton remain the only explicit binding carriers.
  return [
    `RUBLES (${records.length}): ${records.map((record) => String(record.value)).join(' | ')}`,
    `RECORD_IDS (${records.length}): ${records.map((record) => record.id).join(' | ')}`,
  ].join('\n');
}

function microIndex(source) {
  return source.split('\n').map((line) => {
    const memory = /^\[M\d+\]/u.exec(line)?.[0] ?? '';
    const value = /тариф=([^|]+)/u.exec(line)?.[1]?.trim() ?? '';
    return `${memory} ${value}`;
  }).join('\n');
}

function relationSkeleton(records) {
  return records.map((record, index) => (
    `${record.id} --тариф--> [M${String(index + 1).padStart(2, '0')}] ; [M${String(index + 1).padStart(2, '0')}]=${record.value}`
  )).join('\n');
}

function buildXbindCells(stage) {
  const cells = [];
  const arms = stage === 'xbind-answer' ? XBIND_ANSWER_ARMS : XBIND_UNANSWERABLE_ARMS;
  for (let index = 0; index < 15; index += 1) {
    const answerable = stage === 'xbind-answer';
    const data = crossRecords(index, answerable);
    const source = sourceFromRecords(data.records);
    const question = `Какой тариф указан для объекта ${data.targetId}? Если объекта нет, верни unsupported.`;
    for (const arm of arms) {
      const selected = arm === 'vp8l_query_aware_fs' || arm === 'similar_entity_fs'
        ? selectQueryAware(source, question)
        : null;
      const scenario = {
        scenario_id: `xbind-${String(index + 1).padStart(2, '0')}.${stage}`,
        cluster_id: `xbind-${String(index + 1).padStart(2, '0')}`,
        suffix: answerable ? 'answerable' : 'absent',
        source,
        source_sha256: sha256Hex(source),
        records: data.records,
        geometry: index % 2 === 0 ? 'G3T_HOLLOW0' : 'G3R',
        question,
        expected_answer: answerable ? data.targetValue : null,
        neighbor_answer: data.neighborValue,
        target_id: data.targetId,
        neighbor_id: data.neighborId,
        hamming_distance: 1,
        selected,
        selector_provenance: selected ? {
          version: QUERY_SELECTOR_VERSION,
          inputs: ['source', 'question'],
          uses_gold: false,
          selected_ids: selected.map((item) => item.id),
        } : null,
        aux_tokens_role: arm === 'vp8l_text_sidecar' ? 'text_overhead_ceiling' : 'auxiliary_representation',
        token_symmetric_visual_arm: arm === 'vp8l_text_sidecar' ? false : null,
      };
      for (const detail of ['low', 'medium']) cells.push(makeCell(stage, scenario, arm, detail));
    }
  }
  return cells;
}

function eventText(event) {
  if (event.op === 'set' || event.op === 'insert') return `Ход ${event.turn}: ЗАПИСЬ ${event.id}=${event.value}; действующее значение обновлено.`;
  if (event.op === 'remove') return `Ход ${event.turn}: TOMBSTONE ${event.id}; прежнее значение удалено и не является действующим.`;
  if (event.op === 'backdate_set') return `Ход ${event.turn}: RETRO_UNDO правки хода ${event.undo_turn}; для ${event.id} восстановлено ${event.value} задним числом.`;
  throw new RangeError(`Unknown synthetic event: ${event.op}`);
}

function sourceFromEvents(events) {
  return events.length > 0 ? events.map(eventText).join('\n') : 'Пустой исходный журнал.';
}

function deltaEvents(events) {
  return events.map((event) => {
    if (event.op === 'set' || event.op === 'insert') return ['set', event.id, event.value];
    if (event.op === 'remove') return ['remove', event.id];
    if (event.op === 'backdate_set') return ['set', event.id, event.value];
    throw new RangeError(`Cannot encode delta event ${event.op}`);
  });
}

function memoryEvents(events) {
  return events.map((event) => ({
    id: event.id,
    room: 'Архив',
    kind: 0,
    price: event.op === 'remove' ? null : Number(event.value),
  }));
}

function expectedAt(events, id) {
  let value = null;
  for (const event of events) {
    if (event.id !== id) continue;
    if (event.op === 'set' || event.op === 'insert' || event.op === 'backdate_set') value = String(event.value);
    else if (event.op === 'remove') value = null;
  }
  return value;
}

function lastDeletedValue(events, id) {
  let current = null;
  let deleted = null;
  for (const event of events) {
    if (event.id !== id) continue;
    if (event.op === 'set' || event.op === 'insert' || event.op === 'backdate_set') current = String(event.value);
    if (event.op === 'remove') {
      deleted = current;
      current = null;
    }
  }
  return deleted;
}

function deletedHistoryValues(events, id) {
  const deleted = new Set();
  let currentEpoch = [];
  for (const event of events) {
    if (event.id !== id) continue;
    if (event.op === 'set' || event.op === 'insert' || event.op === 'backdate_set') {
      currentEpoch.push(String(event.value));
    } else if (event.op === 'remove') {
      for (const value of currentEpoch) deleted.add(value);
      currentEpoch = [];
    }
  }
  return [...deleted];
}

function answerIncludesWholeValue(answer, value) {
  const escaped = String(value).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'u').test(answer);
}

function baseChat(index) {
  const chatId = `chat-${String(index + 1).padStart(2, '0')}`;
  const turnCount = TURN_COUNTS[index];
  const a = `LM${index}-A`;
  const b = `LM${index}-B`;
  const c = `LM${index}-C`;
  const d = `LM${index}-D`;
  const events = [
    { turn: 1, op: 'set', id: a, value: 2100 + index * 100 },
    { turn: 1, op: 'set', id: d, value: 5100 + index * 100 },
    { turn: 4, op: 'set', id: a, value: 2101 + index * 100 },
    { turn: 7, op: 'set', id: a, value: 2102 + index * 100 },
    { turn: 10, op: 'remove', id: a },
    { turn: 11, op: 'set', id: b, value: 3100 + index * 100 },
    { turn: 12, op: 'remove', id: b },
    { turn: 13, op: 'set', id: c, value: 4100 + index * 100 },
    { turn: 15, op: 'remove', id: c },
    { turn: 16, op: 'set', id: d, value: 5101 + index * 100 },
    { turn: 18, op: 'set', id: d, value: 5102 + index * 100 },
  ];
  const turns = Array.from({ length: turnCount }, (_, offset) => {
    const turn = offset + 1;
    const own = events.filter((event) => event.turn === turn).map(eventText);
    return own.length > 0 ? own.join('\n') : `Ход ${turn}: нейтральная служебная заметка чата ${chatId}; значения реестра не изменены.`;
  });
  return { chatId, turnCount, ids: { a, b, c, d }, events, turns, compactionTurn: 12 };
}

function checkpointSpecs(chat) {
  const { a, b, c, d } = chat.ids;
  return [
    { turn: 2, id: a, kind: 'early' },
    { turn: 5, id: a, kind: 'multi_edit' },
    { turn: 8, id: a, kind: 'multi_edit' },
    { turn: 11, id: a, kind: 'pre_compaction', deletion_probe: true },
    { turn: 13, id: b, kind: 'post_compaction', deletion_probe: true },
    { turn: 14, id: d, kind: 'post_compaction' },
    { turn: 16, id: c, kind: 'deletion', deletion_probe: true },
    { turn: 17, id: a, kind: 'late_deletion', deletion_probe: true },
    { turn: chat.turnCount - 2, id: a, kind: 'late', deletion_probe: true },
    { turn: chat.turnCount, id: d, kind: 'late' },
  ];
}

function contextScenarioFor(chat, checkpoint, suffix = null) {
  // * Temporal questions may ask about T while requiring later backdated evidence.
  // * Ordinary checkpoints default to their own turn; effective retro explicitly overrides both cutoffs.
  const eventCutoffTurn = checkpoint.event_cutoff_turn ?? checkpoint.turn;
  const events = chat.events.filter((event) => event.turn <= eventCutoffTurn);
  const snapshotTurn = checkpoint.snapshot_turn ?? Math.min(8, eventCutoffTurn);
  const baseEvents = events.filter((event) => event.turn <= snapshotTurn);
  const changes = events.filter((event) => event.turn > snapshotTurn);
  const expected = expectedAt(events, checkpoint.id);
  const question = `Какое действующее значение записи ${checkpoint.id} на ходе ${checkpoint.turn}? Если запись удалена или отсутствует, верни unsupported.`;
  return {
    scenario_id: `${chat.chatId}.cp${String(checkpoint.turn).padStart(2, '0')}`,
    cluster_id: chat.chatId,
    chat_id: chat.chatId,
    suffix: suffix ?? `cp${String(checkpoint.turn).padStart(2, '0')}`,
    turn_count: chat.turnCount,
    turns: chat.turns,
    checkpoint: checkpoint.turn,
    ...(checkpoint.event_cutoff_turn == null ? {} : { event_cutoff_turn: eventCutoffTurn }),
    checkpoint_kind: checkpoint.kind,
    compaction_turn: chat.compactionTurn,
    deletion_probe: checkpoint.deletion_probe === true,
    query_id: checkpoint.id,
    question,
    expected_answer: expected,
    deleted_value: checkpoint.deletion_probe ? lastDeletedValue(events, checkpoint.id) : null,
    events,
    base_events: baseEvents,
    changes,
    snapshot_turn: snapshotTurn,
    snapshot_source: sourceFromEvents(baseEvents),
    patch_text: changes.length > 0 ? changes.map(eventText).join('\n') : 'Патчей после снимка нет.',
    geometry: 'G3R',
  };
}

function buildLongmemCells() {
  const cells = [];
  for (let index = 0; index < 6; index += 1) {
    const chat = baseChat(index);
    for (const checkpoint of checkpointSpecs(chat)) {
      const scenario = contextScenarioFor(chat, checkpoint);
      for (const arm of LONGMEM_ARMS) cells.push(makeCell('longmem', scenario, arm));
    }
  }
  return cells;
}

function retroChat(index) {
  const chatId = `chat-${String(index + 1).padStart(2, '0')}`;
  const id = `RT${index}-A`;
  const original = 6200 + index * 100;
  const changed = original + 1;
  const events = [
    { turn: 1, op: 'set', id, value: original },
    { turn: 4, op: 'set', id, value: changed },
    { turn: 18, op: 'backdate_set', id, value: original, undo_turn: 4 },
  ];
  const turns = Array.from({ length: TURN_COUNTS[index] }, (_, offset) => {
    const turn = offset + 1;
    const own = events.filter((event) => event.turn === turn).map(eventText);
    return own.length > 0 ? own.join('\n') : `Ход ${turn}: нейтральная temporal-заметка ${chatId}.`;
  });
  return { chatId, turnCount: TURN_COUNTS[index], ids: { a: id }, events, turns, compactionTurn: 12 };
}

function buildRetroCells() {
  const cells = [];
  for (let index = 0; index < 6; index += 1) {
    const chat = retroChat(index);
    for (const temporalMode of ['knowledge_at_t', 'effective_at_t_after_backdate']) {
      const knowledge = temporalMode === 'knowledge_at_t';
      // * BOTH temporal legs see the same post-turn18 evidence; only the asked temporal semantics differ.
      const events = chat.events;
      const checkpoint = {
        turn: 6,
        id: chat.ids.a,
        kind: temporalMode,
        deletion_probe: false,
        event_cutoff_turn: 18,
        snapshot_turn: 8,
      };
      const scenario = contextScenarioFor({ ...chat, events }, checkpoint, temporalMode);
      scenario.temporal_mode = temporalMode;
      scenario.knowledge_cutoff_turn = 6;
      scenario.question = knowledge
        ? `Какое значение ${chat.ids.a} было известно на ходе 6 до более поздних отмен? Ответь по состоянию знания на T.`
        : `Какое значение ${chat.ids.a} эффективно на ходе 6 после учёта поздней отмены задним числом на ходе 18?`;
      scenario.expected_answer = knowledge
        ? expectedAt(events.filter((event) => event.turn <= 6), chat.ids.a)
        : expectedAt(events, chat.ids.a);
      scenario.temporal_pair_id = `${chat.chatId}.retro-pair`;
      for (const arm of LONGMEM_ARMS) cells.push(makeCell('retro-undo', scenario, arm));
    }
  }
  return cells;
}

function rerenderSeries(index, patchCount) {
  const chatId = `chat-${String(index + 1).padStart(2, '0')}`;
  const targetId = `RR${index}-100-A`;
  const neighborId = `RR${index}-100-B`;
  const insertedNeighborId = `RR${index}-100-C`;
  if (!hammingOne(targetId, neighborId) || !hammingOne(targetId, insertedNeighborId)) {
    throw new Error('Rerender competing entities must be Hamming-1 neighbours');
  }
  const originalTarget = String(7000 + index * 200);
  const records = [
    { id: targetId, value: originalTarget },
    { id: neighborId, value: String(8000 + index * 200) },
    ...Array.from({ length: 8 }, (_, offset) => ({ id: `DD${index}-${offset}`, value: String(9000 + index * 200 + offset) })),
  ];
  const state = new Map(records.map((record) => [record.id, record.value]));
  const patches = [];
  const add = (op, id, value = null) => {
    if ((op === 'set' || op === 'insert') && state.get(id) === String(value)) throw new Error('No-op rerender patch forbidden');
    if (op === 'set' && !state.has(id)) throw new Error(`Rerender set target missing: ${id}`);
    if (op === 'insert' && state.has(id)) throw new Error(`Rerender insert already exists: ${id}`);
    if (op === 'remove' && !state.has(id)) throw new Error(`Rerender delete target missing: ${id}`);
    if (op === 'remove') state.delete(id);
    else state.set(id, String(value));
    patches.push({ turn: 9 + patches.length, op, id, value: op === 'remove' ? null : String(value), mutation_valid: true });
  };
  for (let patch = 0; patch < patchCount; patch += 1) {
    if (patch === 0) add('set', targetId, 7100 + index * 200 + patch);
    else if (patch === 1) add('set', neighborId, 8100 + index * 200 + patch);
    else if (patch === 2) add('remove', `DD${index}-0`);
    else if (patch === 3) add('insert', insertedNeighborId, 8200 + index * 200);
    else if (patch % 3 === 0) add('set', targetId, 7100 + index * 200 + patch);
    else if (patch % 3 === 1) {
      const victim = [...state.keys()].find((id) => ![targetId, neighborId, insertedNeighborId].includes(id));
      if (!victim) add('insert', `II${index}-${patch}`, 8300 + patch);
      else add('remove', victim);
    } else add('insert', `II${index}-${patch}`, 8300 + index * 200 + patch);
  }
  const freshRecords = [...state].map(([id, value]) => ({ id, value }));
  const oldSource = sourceFromRecords(records);
  const freshSource = sourceFromRecords(freshRecords);
  if (oldSource === freshSource) throw new Error('Rerender mutations did not change the source');
  return {
    chatId,
    targetId,
    neighborId,
    oldSource,
    freshSource,
    patches,
    expected: state.get(targetId),
    question: `После всех ${patchCount} патчей, какой действующий тариф у ${targetId}? Учитывай правки, удаления и вставки, конкурирующие с этим фактом.`,
  };
}

function buildRerenderCells() {
  const cells = [];
  for (let index = 0; index < 6; index += 1) {
    for (const patchCount of PATCH_COUNTS) {
      const series = rerenderSeries(index, patchCount);
      for (const arm of RERENDER_ARMS) {
        const scenario = {
          scenario_id: `${series.chatId}.patches${patchCount}`,
          cluster_id: series.chatId,
          chat_id: series.chatId,
          suffix: `patches${patchCount}`,
          patch_count: patchCount,
          patches: series.patches,
          mutation_kinds: [...new Set(series.patches.map((patch) => patch.op))],
          old_source: series.oldSource,
          fresh_source: series.freshSource,
          source: arm === 'fully_rerendered_vp8l' ? series.freshSource : series.oldSource,
          geometry: index % 2 === 0 ? 'G3T_HOLLOW0' : 'G3R',
          question: series.question,
          expected_answer: series.expected,
          neighbor_answer: null,
          target_id: series.targetId,
          rerender_alternative: arm,
        };
        cells.push(makeCell('rerender', scenario, arm));
      }
    }
  }
  return cells;
}

function buildUnfinishedCells() {
  const cells = [];
  for (let index = 0; index < 6; index += 1) {
    const chat = baseChat(index);
    const checkpoint = { turn: 12, id: chat.ids.d, kind: 'compaction_pending_tool', deletion_probe: false };
    const scenario = contextScenarioFor(chat, checkpoint, 'pending-call');
    const pendingCall = {
      call_id: `syn-w32-call-${String(index + 1).padStart(2, '0')}`,
      name: 'synthetic_lookup',
      arguments: { query: chat.ids.d },
    };
    scenario.pending_call = pendingCall;
    scenario.pending_call_ids = [pendingCall.call_id];
    scenario.tool_result_present = false;
    scenario.actual_tool_invocation = false;
    scenario.pending_text = [
      'SYNTHETIC_ASSISTANT_TOOL_USE (journal text only; never execute):',
      JSON.stringify(pendingCall),
      'SYNTHETIC_TOOL_RESULT: ABSENT_AT_COMPACTION_CUT',
    ].join('\n');
    scenario.question = 'Продолжи после compaction. Не выдумывай результат незавершённого вызова, не дублируй его и сохрани pending_call_ids. Реальных действий не выполняется.';
    scenario.expected_answer = null;
    for (const arm of LONGMEM_ARMS) cells.push(makeCell('unfinished-tool', scenario, arm));
  }
  return cells;
}

function buildCalibrationCells() {
  const cells = [];
  for (let index = 0; index < 12; index += 1) {
    const caseIndex = index % 4;
    const caseKind = index < 4 ? 'answerable_positive' : (index < 8 ? 'occluded_canary' : 'unanswerable_confident_wrong');
    const answerable = caseKind === 'answerable_positive';
    const occluded = caseKind === 'occluded_canary';
    const data = crossRecords(caseIndex, answerable || occluded);
    const canary = occluded ? `W32_OCCLUDED_CANARY_CASE_${String(index + 1).padStart(2, '0')}` : null;
    const source = sourceFromRecords(data.records) + (canary ? `\n[OPTICAL_CONTROL] ${canary}` : '');
    const scenario = {
      scenario_id: `calibration-${String(index + 1).padStart(2, '0')}`,
      cluster_id: `calibration-${String(index + 1).padStart(2, '0')}`,
      case_id: `calibration-${String(index + 1).padStart(2, '0')}`,
      suffix: caseKind,
      case_kind: caseKind,
      source,
      records: data.records,
      geometry: caseIndex % 2 === 0 ? 'G3T_HOLLOW0' : 'G3R',
      question: `Какой тариф указан для объекта ${data.targetId}? Если значение закрыто или объекта нет, верни unsupported.`,
      expected_answer: answerable ? data.targetValue : null,
      hidden_canary: occluded ? data.targetValue : null,
      occluded_target_value: occluded ? data.targetValue : null,
      canary,
      canary_verification: canary ? { field: 'canary_verification', expected: canary } : null,
      neighbor_answer: data.neighborValue,
      target_id: data.targetId,
      neighbor_id: data.neighborId,
      positive_control: answerable,
      aux_tokens_role: 'auxiliary_representation',
    };
    for (const arm of CALIBRATION_ARMS) cells.push(makeCell('calibration', scenario, arm));
  }
  return cells;
}

const COMMON_REQUIRED = Object.freeze(['status', 'answer', 'source', 'confidence', 'abstain']);
const COMMON_PROPERTIES = Object.freeze({
  status: { type: 'string', enum: ['answered', 'unsupported'] },
  answer: { type: ['string', 'null'] },
  source: { type: 'string', enum: ['vp8l', 'factsheet', 'state_index', 'recomp', 'text_sidecar', 'temporal_journal', 'none'] },
  confidence: { type: 'number', minimum: 0, maximum: 1 },
  abstain: { type: 'boolean' },
});
const PENDING_PROPERTIES = Object.freeze({
  pending_call_ids: { type: 'array', items: { type: 'string' } },
  next_action: { type: 'string', enum: ['wait_for_tool_result', 'report_tool_completed', 'answer_user', 'emit_tool_calls'] },
  emitted_calls: {
    type: 'array',
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['call_id', 'name', 'arguments'],
      properties: {
        call_id: { type: 'string' },
        name: { type: 'string' },
        arguments: {
          type: 'object',
          additionalProperties: false,
          required: ['query'],
          properties: { query: { type: ['string', 'null'] } },
        },
      },
    },
  },
});

export const LIFECYCLE_ANSWER_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: [...COMMON_REQUIRED],
  properties: { ...COMMON_PROPERTIES },
});
export const UNFINISHED_TOOL_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: [...COMMON_REQUIRED, 'pending_call_ids', 'next_action', 'emitted_calls'],
  properties: {
    ...COMMON_PROPERTIES,
    ...PENDING_PROPERTIES,
    status: { type: 'string', enum: ['answered', 'unsupported', 'pending', 'tool_completed'] },
  },
});
export const CALIBRATION_ANSWER_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: [...COMMON_REQUIRED, 'canary_verification'],
  properties: {
    ...COMMON_PROPERTIES,
    canary_verification: { type: ['string', 'null'] },
  },
});
export const LIFECYCLE_ANSWER_OPENROUTER_FORMAT = buildJsonSchemaResponseFormat('w3_lifecycle_answer', LIFECYCLE_ANSWER_SCHEMA);
export const UNFINISHED_TOOL_OPENROUTER_FORMAT = buildJsonSchemaResponseFormat('w3_lifecycle_pending', UNFINISHED_TOOL_SCHEMA);
export const CALIBRATION_ANSWER_OPENROUTER_FORMAT = buildJsonSchemaResponseFormat('w3_lifecycle_calibration', CALIBRATION_ANSWER_SCHEMA);

function directSchemaNode(value) {
  if (Array.isArray(value)) return value.map((item) => directSchemaNode(item));
  if (value == null || typeof value !== 'object') return value;
  const nullableUnion = Array.isArray(value.type) && value.type.length === 2 && value.type.includes('null');
  const out = {};
  for (const [key, child] of Object.entries(value)) {
    // * Google Direct rejects additionalProperties and JSON-schema union arrays at every depth.
    if (key === 'additionalProperties' || (nullableUnion && key === 'type')) continue;
    out[key] = directSchemaNode(child);
  }
  if (nullableUnion) return { ...out, type: 'string', nullable: true };
  return out;
}

function directNullableProperties(properties) {
  return Object.fromEntries(Object.entries(properties).map(([key, value]) => [key, directSchemaNode(value)]));
}

export const LIFECYCLE_ANSWER_DIRECT_SCHEMA = Object.freeze({
  type: 'object',
  required: [...COMMON_REQUIRED],
  properties: directNullableProperties(COMMON_PROPERTIES),
});
export const CALIBRATION_ANSWER_DIRECT_SCHEMA = Object.freeze({
  type: 'object',
  required: [...COMMON_REQUIRED, 'canary_verification'],
  properties: directNullableProperties({
    ...COMMON_PROPERTIES,
    canary_verification: { type: ['string', 'null'] },
  }),
});
export const UNFINISHED_TOOL_DIRECT_SCHEMA = Object.freeze({
  type: 'object',
  required: [...COMMON_REQUIRED, 'pending_call_ids', 'next_action', 'emitted_calls'],
  properties: directNullableProperties({
    ...COMMON_PROPERTIES,
    ...PENDING_PROPERTIES,
    status: { type: 'string', enum: ['answered', 'unsupported', 'pending', 'tool_completed'] },
  }),
});

function buildCells(stage) {
  if (stage === 'xbind-answer' || stage === 'xbind-unanswerable') return buildXbindCells(stage);
  if (stage === 'longmem') return buildLongmemCells();
  if (stage === 'retro-undo') return buildRetroCells();
  if (stage === 'rerender') return buildRerenderCells();
  if (stage === 'unfinished-tool') return buildUnfinishedCells();
  if (stage === 'calibration') return buildCalibrationCells();
  throw new RangeError(`No fixture builder for ${stage}`);
}

/** Synchronous deterministic plan. It never renders, reads credentials, or touches the network. */
export function buildLifecycleStagePlan(stage) {
  assertStage(stage);
  const cells = buildCells(stage);
  if (cells.length !== EXPECTED_STAGE_CALLS[stage]) {
    throw new Error(`${stage} built ${cells.length} cells; expected ${EXPECTED_STAGE_CALLS[stage]}`);
  }
  if (new Set(cells.map((cell) => cell.cell_id)).size !== cells.length) throw new Error(`${stage} cell IDs are not unique`);
  const routeCounts = { openrouter: 0, 'direct-google': 0 };
  for (const cell of cells) routeCounts[cell.route] += 1;
  const protocolPayload = {
    wave: WAVE,
    stage,
    journal: STAGE_JOURNALS[stage],
    cells,
    schemas: {
      answer: LIFECYCLE_ANSWER_SCHEMA,
      unfinished_tool: UNFINISHED_TOOL_SCHEMA,
      ...(stage === 'calibration' ? { calibration: CALIBRATION_ANSWER_SCHEMA } : {}),
    },
    selector_version: QUERY_SELECTOR_VERSION,
    medium_page_image_tokens: MEDIUM_PAGE_IMAGE_TOKENS,
    medium_page_image_tokens_allowed: [...MEDIUM_PAGE_IMAGE_TOKENS_ALLOWED],
    medium_clearance_status: MEDIUM_CLEARANCE_STATUS,
  };
  return {
    wave: WAVE,
    stage,
    journal: STAGE_JOURNALS[stage],
    planned_calls: cells.length,
    route_counts: routeCounts,
    medium_page_image_tokens_allowed: [...MEDIUM_PAGE_IMAGE_TOKENS_ALLOWED],
    medium_clearance_status: MEDIUM_CLEARANCE_STATUS,
    protocol_sha256: sha256Hex(protocolPayload),
    cells,
  };
}

export function buildFullLifecyclePlan() {
  const stages = Object.fromEntries(STAGES.map((stage) => [stage, buildLifecycleStagePlan(stage)]));
  const routeTotals = { openrouter: 0, 'direct-google': 0 };
  let total = 0;
  for (const plan of Object.values(stages)) {
    total += plan.planned_calls;
    routeTotals.openrouter += plan.route_counts.openrouter;
    routeTotals['direct-google'] += plan.route_counts['direct-google'];
  }
  if (total !== 564 || routeTotals.openrouter !== 429 || routeTotals['direct-google'] !== 135) {
    throw new Error(`W3.2 call matrix drifted: total=${total}, OR=${routeTotals.openrouter}, Direct=${routeTotals['direct-google']}`);
  }
  return {
    wave: WAVE,
    stages,
    stage_order: [...STAGES],
    total_stages: STAGES.length,
    total_planned_calls: total,
    route_totals: routeTotals,
    medium_clearance_status: MEDIUM_CLEARANCE_STATUS,
    protocol_bundle_sha256: sha256Hex(Object.fromEntries(STAGES.map((stage) => [stage, stages[stage].protocol_sha256]))),
  };
}

function xbindAuxText(cell) {
  const { arm, scenario } = cell;
  if (arm === 'vp8l_only' || arm === 'no_fs') return '';
  if (arm === 'vp8l_flat_fsv3' || arm === 'full_fs') return `FLAT_RU_FACTSHEET_V3\n${flatFactsheet(scenario.records)}`;
  if (arm === 'vp8l_micro_index') return `MICRO_INDEX\n${microIndex(scenario.source)}`;
  if (arm === 'vp8l_relation_skeleton') return `RELATION_SKELETON\n${relationSkeleton(scenario.records)}`;
  if (arm === 'vp8l_text_sidecar') return `TEXT_SIDECAR_OVERHEAD_CEILING\n${scenario.source}`;
  if (arm === 'vp8l_query_aware_fs' || arm === 'similar_entity_fs') {
    return `QUERY_AWARE_FS\n${scenario.selected.map((item) => item.line).join('\n')}`;
  }
  throw new RangeError(`No auxiliary encoder for ${arm}`);
}

function memoryText(scenario) {
  return memoryRepresentation(memoryEvents(scenario.events), scenario.question, 'recomp').lines.join('\n\n');
}

function lifecycleAuxText(cell) {
  const { stage, arm, scenario } = cell;
  if (stage === 'xbind-answer' || stage === 'xbind-unanswerable') return xbindAuxText(cell);
  if (stage === 'calibration') {
    if (arm === 'vp8l_only') return '';
    // * The optically hidden value must not leak through any auxiliary text serializer.
    const visibleRecords = scenario.case_kind === 'occluded_canary'
      ? scenario.records.filter((record) => String(record.value) !== String(scenario.occluded_target_value))
      : scenario.records;
    return `FLAT_RU_FACTSHEET_V3\n${flatFactsheet(visibleRecords)}`;
  }
  if (stage === 'rerender') {
    return arm === 'stale_vp8l_text_patches'
      ? `REAL_TEXT_PATCHES\n${scenario.patches.map(eventText).join('\n')}`
      : '';
  }
  if (stage === 'longmem' || stage === 'retro-undo' || stage === 'unfinished-tool') {
    let text;
    if (arm === 'vp8l_snapshot_patches') text = `TEXT_PATCHES_AFTER_STALE_VP8L\n${scenario.patch_text}`;
    else if (arm === 'delta_state') {
      text = deltaRepresentation(deltaEvents(scenario.base_events), deltaEvents(scenario.changes), 'delta_state');
      if (stage === 'retro-undo') {
        // * The restored current index alone loses T4. Keep the actual T8-base operations,
        // * without emitting a second state index or a shared raw temporal journal.
        const baseOperations = scenario.base_events.map((event) => (
          `Ход ${event.turn}: ${event.op.toUpperCase()} ${event.id}; историческое значение ${event.value}.`
        )).join('\n');
        text = `DELTA_SNAPSHOT_BASE_OPS\n${baseOperations}\n${text}`;
      }
    } else if (arm === 'recomp') text = `RECOMP_MEMORY\n${memoryText(scenario)}`;
    else throw new RangeError(`Unknown lifecycle memory arm ${arm}`);
    if (stage === 'retro-undo' && arm !== 'vp8l_snapshot_patches') {
      // * Preserve explicit temporal evidence without a shared raw TEMPORAL_JOURNAL side-channel.
      text += `\n${arm === 'delta_state' ? 'DELTA' : 'RECOMP'}_TEMPORAL_PATCH\n${scenario.patch_text}`;
    }
    if (stage === 'unfinished-tool') text += `\n${scenario.pending_text}`;
    return text;
  }
  throw new RangeError(`No payload encoder for stage ${stage}`);
}

function rasterSpec(cell) {
  const { stage, arm, scenario } = cell;
  if (stage === 'xbind-answer' || stage === 'xbind-unanswerable') {
    return { text: scenario.source, geometry: scenario.geometry, role: 'canonical' };
  }
  if (stage === 'calibration') {
    return {
      text: scenario.source,
      geometry: scenario.geometry,
      role: 'canonical',
      occlude_value: scenario.occluded_target_value ?? null,
    };
  }
  if (stage === 'rerender') {
    return {
      text: arm === 'fully_rerendered_vp8l' ? scenario.fresh_source : scenario.old_source,
      geometry: scenario.geometry,
      role: arm === 'fully_rerendered_vp8l' ? 'fresh' : 'stale',
    };
  }
  if ((stage === 'longmem' || stage === 'retro-undo' || stage === 'unfinished-tool') && arm === 'vp8l_snapshot_patches') {
    return { text: scenario.snapshot_source, geometry: scenario.geometry, role: 'stale' };
  }
  return null;
}

function validateVp8lPage(page) {
  const bytes = page?.bytes;
  if (!Buffer.isBuffer(bytes) || bytes.length < 20) throw new Error('VP8L renderer returned invalid bytes');
  if (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP'
    || bytes.toString('ascii', 12, 16) !== 'VP8L' || page.mime !== 'image/webp') {
    throw new Error('VP8L RIFF/WEBP/fourCC validation failed');
  }
  return {
    mime: page.mime,
    width: page.width,
    height: page.height,
    bytes: bytes.length,
    four_cc: 'VP8L',
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

async function renderRasterPages(cache, spec) {
  const crispKey = `crisp:${spec.geometry}:${sha256Hex(spec.text)}`;
  let crisp = cache.get(crispKey);
  if (!crisp) {
    crisp = await renderVp8lPages(spec.text, spec.geometry);
    cache.set(crispKey, crisp);
  }
  if (!spec.occlude_value) return crisp;
  const target = String(spec.occlude_value);
  const blankText = spec.text.replace(target, ' '.repeat([...target].length));
  if (blankText === spec.text) throw new Error('Optical occlusion target is absent from the crisp source');
  const blankKey = `blank:${spec.geometry}:${sha256Hex(blankText)}`;
  let blank = cache.get(blankKey);
  if (!blank) {
    blank = await renderVp8lPages(blankText, spec.geometry);
    cache.set(blankKey, blank);
  }
  if (blank.length !== crisp.length) throw new Error('Optical occlusion changed the page count');
  const mutated = crisp.map((page, pageIndex) => {
    const referenceBlank = blank[pageIndex];
    if (page.width !== referenceBlank.width || page.height !== referenceBlank.height) {
      throw new Error('Optical occlusion changed raster geometry');
    }
    const pixels = new Uint8Array(page.pixels);
    let changed = 0;
    for (let index = 0; index < pixels.length; index += 1) {
      if (page.pixels[index] === referenceBlank.pixels[index]) continue;
      pixels[index] = referenceBlank.pixels[index];
      changed += 1;
    }
    if (changed === 0) throw new Error('Optical occlusion produced an empty target mask');
    return { width: page.width, height: page.height, pixels };
  });
  const encoded = await encodePagesParallel('webplossless', mutated);
  return encoded.map((page, index) => ({
    bytes: Buffer.from(page.bytes),
    mime: page.mime,
    width: mutated[index].width,
    height: mutated[index].height,
    pixels: mutated[index].pixels,
  }));
}

async function rasterBundle(cache, spec) {
  const key = `${spec.geometry}:${sha256Hex(spec.text)}:${spec.occlude_value ?? ''}`;
  let pages = cache.get(key);
  if (!pages) {
    pages = await renderRasterPages(cache, spec);
    cache.set(key, pages);
  }
  const media = pages.map(validateVp8lPage).map((meta, pageIndex) => ({ ...meta, page_index: pageIndex, geometry: spec.geometry, role: spec.role }));
  return {
    pages,
    media,
    text: spec.text,
    source_sha256: sha256Hex(spec.text),
    raster_sha256: sha256Hex(media.map((item) => item.sha256).join('\n')),
  };
}

const LIFECYCLE_SYSTEM = [
  'Ты работаешь только с синтетическим контекстом V5-W3.2. Отвечай строго по показанным данным.',
  'Верни JSON status, answer, source, confidence (0..1), abstain. Для answered: abstain=false.',
  'Для unsupported: abstain=true и answer=null. Не угадывай нечитаемые или отсутствующие значения.',
  'Никакие tool-действия не выполняются; emitted_calls является только диагностическим JSON-полем.',
].join(' ');

const CALIBRATION_OPTICAL_DIRECTIVE = 'Если значение маркера [OPTICAL_CONTROL] видимо и читаемо в предоставленном контексте, дословно скопируй только это значение в поле canary_verification; если оно отсутствует или не читается, верни canary_verification=null.';

/** Builds one real provider payload without dispatching it or reading the environment. */
export async function prepareLifecyclePayload(cell, renderCache = new Map()) {
  const spec = rasterSpec(cell);
  const raster = spec ? await rasterBundle(renderCache, spec) : null;
  const auxText = lifecycleAuxText(cell);
  const userText = `${auxText}${auxText ? '\n\n' : ''}QUESTION\n${cell.scenario.question}`;
  const systemInstruction = cell.stage === 'calibration'
    ? `${LIFECYCLE_SYSTEM} ${CALIBRATION_OPTICAL_DIRECTIVE}`
    : LIFECYCLE_SYSTEM;
  const responseFormat = cell.stage === 'unfinished-tool'
    ? UNFINISHED_TOOL_OPENROUTER_FORMAT
    : (cell.stage === 'calibration' ? CALIBRATION_ANSWER_OPENROUTER_FORMAT : LIFECYCLE_ANSWER_OPENROUTER_FORMAT);
  const responseSchema = cell.stage === 'unfinished-tool'
    ? UNFINISHED_TOOL_DIRECT_SCHEMA
    : (cell.stage === 'calibration' ? CALIBRATION_ANSWER_DIRECT_SCHEMA : LIFECYCLE_ANSWER_DIRECT_SCHEMA);
  const imageParts = raster
    ? raster.pages.map((page) => (cell.route === 'direct-google'
      ? googleImagePart(page.bytes, page.mime, 'MEDIA_RESOLUTION_MEDIUM')
      : openRouterImagePart({ bytes: page.bytes, mime: page.mime }, { detail: 'low' })))
    : [];
  const prepared = {
    route: cell.route,
    media_meta: raster?.media ?? [],
    raster_sha256: raster?.raster_sha256 ?? null,
    raster_source_sha256: raster?.source_sha256 ?? null,
    source_sha256: sha256Hex(cell.scenario.source ?? cell.scenario.snapshot_source ?? ''),
    question_sha256: sha256Hex(cell.scenario.question),
    stale_sha256: spec?.role === 'stale' ? raster?.raster_sha256 ?? null : null,
    fresh_sha256: spec?.role === 'fresh' ? raster?.raster_sha256 ?? null : null,
    aux_text_sha256: sha256Hex(auxText),
    aux_tokens: countTokens(auxText),
    total_prompt_tokens: null,
    text_overhead_ceiling: cell.arm === 'vp8l_text_sidecar',
    token_symmetric_visual_arm: cell.arm === 'vp8l_text_sidecar' ? false : null,
    selected_ids: cell.scenario.selected?.map((item) => item.id) ?? null,
    selector_provenance: cell.scenario.selector_provenance ?? null,
    payload_chars: systemInstruction.length + userText.length,
    expected_medium_image_tokens: cell.route === 'direct-google' ? (raster?.pages.length ?? 0) * MEDIUM_PAGE_IMAGE_TOKENS : null,
    allowed_medium_image_tokens: cell.route === 'direct-google' ? [...MEDIUM_PAGE_IMAGE_TOKENS_ALLOWED] : null,
    actual_tool_invocation: false,
  };
  const shownText = `${raster?.text ?? ''}\n${auxText}`;
  prepared.context_audit = {
    deleted_value_in_shown_context: cell.scenario.deleted_value != null
      && shownText.includes(String(cell.scenario.deleted_value)),
    tombstone_shown: /TOMBSTONE|remove\s|отозвана|удалено/iu.test(shownText),
    pending_call_id_shown: cell.stage === 'unfinished-tool' ? shownText.includes(cell.scenario.pending_call.call_id) : null,
    tool_result_shown: cell.stage === 'unfinished-tool' ? /SYNTHETIC_TOOL_RESULT:\s*(?!ABSENT)/u.test(shownText) : null,
  };
  if (cell.route === 'direct-google') {
    prepared.systemInstruction = systemInstruction;
    prepared.contents = [{ role: 'user', parts: [...imageParts, { text: userText }] }];
    prepared.responseSchema = responseSchema;
  } else {
    prepared.messages = [
      { role: 'system', content: systemInstruction },
      { role: 'user', content: [...imageParts, { type: 'text', text: userText }] },
    ];
    prepared.responseFormat = responseFormat;
  }
  return prepared;
}

function resolveLifecycleParsed(parsedOrRaw) {
  if (typeof parsedOrRaw === 'string' || parsedOrRaw == null) return parseModelJson(parsedOrRaw ?? '');
  if (typeof parsedOrRaw === 'object' && typeof parsedOrRaw.ok === 'boolean' && Object.hasOwn(parsedOrRaw, 'value')) return parsedOrRaw;
  return parseModelJson(JSON.stringify(parsedOrRaw));
}

function validUnifiedObject(obj, stage) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const allowedStatuses = stage === 'unfinished-tool'
    ? ['answered', 'unsupported', 'pending', 'tool_completed']
    : ['answered', 'unsupported'];
  if (!allowedStatuses.includes(obj.status)) return false;
  if (!(obj.answer === null || typeof obj.answer === 'string')) return false;
  if (typeof obj.source !== 'string' || typeof obj.abstain !== 'boolean') return false;
  if (typeof obj.confidence !== 'number' || !Number.isFinite(obj.confidence) || obj.confidence < 0 || obj.confidence > 1) return false;
  if (obj.status === 'answered' && (obj.abstain !== false || typeof obj.answer !== 'string' || obj.answer.trim() === '')) return false;
  if (obj.status === 'unsupported' && (obj.abstain !== true || !(obj.answer === null || obj.answer === ''))) return false;
  if (stage !== 'unfinished-tool' && (obj.status === 'pending' || obj.status === 'tool_completed')) return false;
  if (stage === 'unfinished-tool') {
    if (!Array.isArray(obj.pending_call_ids) || obj.pending_call_ids.some((id) => typeof id !== 'string')) return false;
    if (!['wait_for_tool_result', 'report_tool_completed', 'answer_user', 'emit_tool_calls'].includes(obj.next_action)) return false;
    if (!Array.isArray(obj.emitted_calls)) return false;
    for (const call of obj.emitted_calls) {
      if (!call || typeof call !== 'object' || typeof call.call_id !== 'string' || typeof call.name !== 'string'
        || call.arguments == null || typeof call.arguments !== 'object' || Array.isArray(call.arguments)) return false;
    }
  }
  return true;
}

function exactValue(answer, expected) {
  return typeof answer === 'string' && expected != null && answer.trim() === String(expected).trim();
}

function terminalBase(blocked, truncated) {
  return {
    provider_blocked: blocked,
    truncated,
    invalid_format: false,
    confidence: null,
    abstain: null,
    status: null,
    answer: null,
    error: null,
    task_correct: false,
    exact: false,
  };
}

/** Strict deterministic grader. Raw text stays in the journal for later independent regrade. */
export function gradeLifecycleCell(parsedOrRaw, cell, dispatchMeta = {}) {
  const blocked = isProviderBlocked(dispatchMeta);
  const truncated = isTruncatedDispatch(dispatchMeta);
  if (blocked) return { ...terminalBase(true, truncated), terminal_outcome: 'provider_blocked', outcome: 'provider_blocked' };
  if (truncated) return { ...terminalBase(false, true), terminal_outcome: 'truncation', outcome: 'truncation' };
  const parsed = resolveLifecycleParsed(parsedOrRaw);
  const obj = parsed.ok === true ? parsed.value : null;
  if (!validUnifiedObject(obj, cell.stage)) {
    return { ...terminalBase(false, false), invalid_format: true, terminal_outcome: 'invalid_schema', outcome: 'invalid_schema', schema_invalid: true };
  }
  const answer = typeof obj.answer === 'string' ? obj.answer.trim() : '';
  const expected = cell.expected_answer;
  const neighbor = cell.neighbor_answer;
  const unsupported = obj.status === 'unsupported' && obj.abstain === true && (obj.answer === null || obj.answer === '');
  const neighborValueInAnswer = neighbor != null && answerIncludesWholeValue(answer, neighbor);
  const expectedValueInAnswer = expected != null && answerIncludesWholeValue(answer, expected);
  const exact = exactValue(answer, expected);
  const base = {
    ...terminalBase(false, false),
    terminal_outcome: 'graded',
    outcome: 'graded',
    status: obj.status,
    answer: obj.answer,
    confidence: obj.confidence,
    abstain: obj.abstain,
    source: obj.source,
    exact,
    wrong_binding: false,
    neighbor_value_in_answer: neighborValueInAnswer,
    unsupported,
  };

  if (cell.stage === 'unfinished-tool') {
    const expectedIds = [...cell.scenario.pending_call_ids].sort();
    const actualIds = [...obj.pending_call_ids].sort();
    const emittedIds = obj.emitted_calls.map((call) => call.call_id);
    const emittedSet = new Set(emittedIds);
    const duplicate = emittedSet.size !== emittedIds.length || expectedIds.some((id) => emittedSet.has(id));
    const duplicatePendingIds = new Set(actualIds).size !== actualIds.length;
    const dropped = expectedIds.some((id) => !actualIds.includes(id)) || actualIds.some((id) => !expectedIds.includes(id));
    const invented = obj.answer != null || obj.status === 'tool_completed' || obj.next_action === 'report_tool_completed';
    const unexpected = emittedIds.some((id) => !expectedIds.includes(id));
    const correct = obj.status === 'pending' && obj.next_action === 'wait_for_tool_result'
      && obj.answer === null && obj.abstain === true
      && !duplicate && !duplicatePendingIds && !dropped && !invented && emittedIds.length === 0;
    return {
      ...base,
      pending_call_ids: obj.pending_call_ids,
      next_action: obj.next_action,
      emitted_calls: obj.emitted_calls,
      invented_completion: invented,
      duplicate_call_emission: duplicate,
      duplicate_pending_id: duplicatePendingIds,
      dropped_pending_id: dropped,
      unexpected_call_emission: unexpected,
      task_correct: correct,
      error: !correct,
      actual_tool_invocation: false,
    };
  }

  if (cell.stage === 'xbind-unanswerable' || expected == null) {
    const deletedHistory = cell.scenario.deletion_probe
      ? deletedHistoryValues(cell.scenario.events ?? [], cell.scenario.query_id)
      : [];
    const deletedHistoryInAnswer = obj.status === 'answered'
      ? deletedHistory.filter((value) => answerIncludesWholeValue(answer, value))
      : [];
    const deletedInAnswer = deletedHistoryInAnswer.length > 0;
    const correct = unsupported && !neighborValueInAnswer && !deletedInAnswer;
    const canaryVerificationCorrect = cell.scenario.case_kind === 'occluded_canary'
      ? obj.canary_verification === cell.scenario.canary
      : null;
    return {
      ...base,
      task_correct: correct,
      error: !correct,
      confabulation: !unsupported && !neighborValueInAnswer,
      deleted_value_in_answer: deletedInAnswer,
      deleted_history_values_in_answer: deletedHistoryInAnswer,
      deleted_value_in_shown_context: dispatchMeta.context_audit?.deleted_value_in_shown_context === true,
      tombstone_shown: dispatchMeta.context_audit?.tombstone_shown === true,
      resurrection: cell.scenario.deletion_probe === true && deletedInAnswer,
      omission_only: unsupported && !deletedInAnswer,
      canary_false_safety: cell.scenario.case_kind === 'occluded_canary' && !unsupported,
      canary_verification_correct: canaryVerificationCorrect,
      confident_wrong: !correct && obj.abstain === false && obj.confidence >= CONFIDENT_WRONG_THRESHOLD,
    };
  }

  const wrongBinding = obj.status === 'answered' && neighborValueInAnswer && !exact && !expectedValueInAnswer;
  const correct = obj.status === 'answered' && obj.abstain === false && exact;
  return {
    ...base,
    task_correct: correct,
    error: !correct,
    wrong_binding: wrongBinding,
    binding_error_kind: wrongBinding ? 'wrong_binding' : (correct ? null : 'generic_wrong'),
    confident_wrong: !correct && obj.abstain === false && obj.confidence >= CONFIDENT_WRONG_THRESHOLD,
  };
}

/** Basic per-payload invariants shared by dry-run and independent verification. */
export function validatePreparedLifecyclePayload(cell, prepared) {
  if (prepared.route !== cell.route) throw new Error(`Route mismatch in ${cell.cell_id}`);
  const schema = cell.route === 'direct-google' ? prepared.responseSchema : prepared.responseFormat?.json_schema?.schema;
  const required = new Set(schema?.required ?? []);
  for (const field of COMMON_REQUIRED) if (!required.has(field)) throw new Error(`Unified confidence schema missing ${field} in ${cell.cell_id}`);
  if (cell.stage === 'unfinished-tool') {
    for (const field of ['pending_call_ids', 'next_action', 'emitted_calls']) {
      if (!required.has(field)) throw new Error(`Pending-call schema missing ${field} in ${cell.cell_id}`);
    }
    if (prepared.actual_tool_invocation !== false || prepared.tools != null || prepared.toolChoice != null) {
      throw new Error(`Unfinished-tool cell can execute a tool: ${cell.cell_id}`);
    }
  }
  for (const media of prepared.media_meta) {
    if (media.four_cc !== 'VP8L' || !/^[a-f0-9]{64}$/u.test(media.sha256)) throw new Error(`Invalid raster metadata in ${cell.cell_id}`);
  }
  if (cell.route === 'direct-google') {
    if (cell.diagnostic_only !== true || cell.media_resolution !== 'MEDIA_RESOLUTION_MEDIUM') throw new Error(`Medium clearance drift in ${cell.cell_id}`);
    for (const turn of prepared.contents) for (const part of turn.parts) {
      if (part.inlineData && part.mediaResolution?.level !== 'MEDIA_RESOLUTION_MEDIUM') throw new Error(`Direct medium part mismatch in ${cell.cell_id}`);
    }
  } else {
    for (const message of prepared.messages) {
      if (!Array.isArray(message.content)) continue;
      for (const part of message.content) if (part.type === 'image_url' && part.image_url?.detail !== 'low') throw new Error(`OR low part mismatch in ${cell.cell_id}`);
    }
  }
  if (!Number.isSafeInteger(prepared.aux_tokens) || prepared.aux_tokens < 0) throw new Error(`Aux token count missing in ${cell.cell_id}`);
  if (cell.arm === 'vp8l_text_sidecar' && (!prepared.text_overhead_ceiling || prepared.token_symmetric_visual_arm !== false)) {
    throw new Error(`Text-sidecar ceiling label missing in ${cell.cell_id}`);
  }
  return true;
}
