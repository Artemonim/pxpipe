/** V5-W2.4 ordinary-zone paired coding, retrieval, and file studies. */
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { countTokens } from 'gpt-tokenizer/encoding/o200k_base';
import { ciFixtures, compactCiArchive, sha } from '../v4/w1-ci-fixtures.mjs';
import { extractRussianFactsheetV3 } from '../v3/factsheet-v3.mjs';
import { googleImagePart, MODELS, openRouterImagePart } from './client-v5.mjs';
import { renderVp8lPages } from './w2a-direct-fixtures.mjs';
import { ACK, archiveText, expectedLabel, fitQuestion } from './w2a-cache.mjs';
import { fingerprint, knownSum, ledgerCostUsd, parseW2bArgs, PILOT_CAP_USD, planningPrice, projectW2bCells, runW2b,
  strictObject } from './w2b-runner.mjs';
import { matchesManifest, matchesPilotRequests, registerPilotManifests } from './w2b-manifests.mjs';
import { aggregateCases, aggregateSchema, answerSchema, fileMime, fileSchema, gradeAggregate,
  grepContext, retrievalCases, tableCases, tableContent } from './w2b-code-corpus.mjs';
import { archiveIndex, archivePages, archiveTools, structureParts, text, toolResults,
  validateToolTurn, vp8l } from './w2b-code-archive.mjs';
import { calibrateSandbox, gradePatch, keysAre, patchSchema } from './w2b-code-sandbox.mjs';
import { parseModelJson } from './json-parse.mjs';
import { createJournal } from './journal-v5.mjs';

const WAVE = 'V5-W2.4';
const pilots = ['pilot-v2', 'pilot-v2-recheck'];
const pilotSeeds = Object.freeze({ 'pilot-v2': 463, 'pilot-v2-recheck': 487, pilot: 331, 'pilot-recheck': 347 });
const files = Object.keys(fileMime).map((ext) => 'file-' + ext);
export const CODE_STAGES = [...pilots, 'stage-a', 'oracle', 'index', 'structure', 'nolima', 'aggregate', ...files];
const sources = [import.meta.url, './w2b-manifests.mjs', './w2b-code-archive.mjs', './w2b-code-corpus.mjs', './w2b-code-sandbox.mjs',
  './w2b-code-fixture.py', '../v4/w1-ci-worker.py', '../v4/w1-ci-fixtures.mjs', './w2a-cache.mjs',
  './w2a-direct-fixtures.mjs', '../v3/factsheet-v3.mjs', '../v3/optics-renderer.mjs', '../v2/dense-renderer.mjs',
  '../v2/config-v2.mjs', '../v3/config-v3.mjs', '../config.mjs', '../geometry.mjs',
  '../renderer.mjs', '../ttf-provenance.mjs', '../webp.mjs',
  '../../../assets/JetBrainsMono-Regular.ttf', '../../../dist/core/png.js', '../../../pnpm-lock.yaml',
].map((s) => new URL(s, import.meta.url));
const ci = ciFixtures();
const cases = { nolima: retrievalCases(), aggregate: aggregateCases(), table: tableCases() };
const stageA = ['text-full', 'text-no-archive', 'text-ci-fail-only', 'text-compact', 'G3T_HOLLOW0', 'G3R'];
const structure = ['ci-raw', 'ci-dedup', 'ast-text', 'ast-vp8l', 'langaware-8px'];
const digestSchema = strictObject({ digest: { type: 'string' }, citations: { type: 'array', minItems: 1, maxItems: 6,
  items: strictObject({ line: { type: 'integer', minimum: 1 }, quote: { type: 'string' } }) } });
const system = 'Работай только с приложенными учебными материалами. Верни ответ по заданной схеме.';
const signals = ['text', 'low', 'direct-medium'];

// * Google responseSchema uses enum types; required keys plus maxProperties close each object.
function googleResponseSchema({ type, properties, items, anyOf, additionalProperties, ...constraints }) {
  if (Array.isArray(type)) return { anyOf: type.map((t) => ({ type: t.toUpperCase() })) };
  return { ...constraints, ...(type ? { type: type.toUpperCase() } : {}),
    ...(properties ? { properties: Object.fromEntries(Object.entries(properties).map(([k, v]) => [k, googleResponseSchema(v)])) } : {}),
    ...(additionalProperties === false ? { maxProperties: Object.keys(properties).length } : {}),
    ...(items ? { items: googleResponseSchema(items) } : {}),
    ...(anyOf ? { anyOf: anyOf.map(googleResponseSchema) } : {}) };
}

function pilotRequest(stage, leg) {
  const seed = pilotSeeds[stage];
  const revised = pilots.includes(stage);
  const archive = archiveText(seed, 25500);
  const prefix = revised ? `Заголовок: ${expectedLabel(seed)}\n${archive}` : archive;
  const instruction = revised ? 'Скопируй в поле answer только значение после «Заголовок:» в первой строке описи.'
    : 'Назови заголовок синтетической описи в поле answer.';
  const question = revised
    ? (leg === 'warm' ? 'Какое значение указано в строке «Заголовок:»?' : 'Что написано после «Заголовок:» в первой строке?')
    : fitQuestion(leg === 'warm' ? 'Как называется опись?' : 'Назови заголовок описи.');
  const messages = [{ role: 'system', content: instruction },
    { role: 'user', content: prefix }, { role: 'assistant', content: ACK },
    { role: 'user', content: question }];
  const local = countTokens(prefix);
  if (local <= 4096) throw new Error('Pilot prefix is too short');
  return { messages, model: MODELS.neon, effort: 'high', schema: strictObject({ answer: { type: 'string' } }),
    promptTokens: countTokens(JSON.stringify(messages)), promptUpperBound: Buffer.byteLength(JSON.stringify(messages)) + 512,
    grade: (v) => ({ valid: keysAre(v, ['answer']) && typeof v.answer === 'string', exact: v?.answer === expectedLabel(seed) }),
    metrics: { prefix_sha256: fingerprint(messages.slice(0, -1)), prefix_local_tokens: local } };
}

export function assessCodePilot(rows, stage) {
  const byLeg = (leg) => rows.find((r) => r.event === 'result' && r.cell_id === `${stage}/cache/${leg}/${leg}`);
  const warm = byLeg('warm'), probe = byLeg('probe');
  const restored = new Set(rows.filter((r) => r.event === 'recovery' && r.resolution === 'not_sent').map((r) => r.attempt_id));
  const calls = rows.filter((r) => r.event === 'attempt_started' && !restored.has(r.attempt_id)).length;
  const usd = ledgerCostUsd(rows);
  const equal = warm?.prefix_sha256 === pilotRequest(stage, 'warm').metrics.prefix_sha256
    && warm?.prefix_sha256 === probe?.prefix_sha256;
  const legs = [warm, probe];
  const exact = legs.filter((r) => r?.exact_itt === true).length;
  const tokens = legs.map((r) => r?.usage?.prompt_tokens);
  const delta = tokens.every(Number.isSafeInteger) ? tokens[1] - tokens[0] : null;
  const physics = equal && delta !== null && tokens.every((v) => v > 4096)
    && probe.usage.cached_tokens > 0 && Math.abs(delta) <= 50;
  const evidence = physics && exact === 2 && calls === 2 && rows.filter((r) => r.event === 'result').length === 2
    && usd <= PILOT_CAP_USD && legs.every((r) => r.ok && r.model === MODELS.neon && r.service_tier === 'flex'
      && r.billing_unknown === false && Number.isFinite(r.observed_usd ?? r.estimated_usd));
  const identity = pilotManifests[stage];
  const compatible = matchesManifest(rows[0], identity);
  return { passed: compatible && evidence && matchesPilotRequests(rows, identity),
    exact_count: exact, physics_passed: physics, evidence_passed: evidence,
    calls, usd, protocol_compatible: compatible, prefix_equal_through_assistant: equal,
    warm_tokens: warm?.usage?.prompt_tokens ?? null, probe_tokens: probe?.usage?.prompt_tokens ?? null,
    cached_tokens: probe?.usage?.cached_tokens ?? null, prompt_token_delta: delta };
}

function fixtureList(stage) {
  if (Object.hasOwn(pilotSeeds, stage)) return [{ id: 'cache' }];
  if (stage === 'structure') return ci.filter((f) => ['offset', 'wheel', 'drum', 'tiles'].includes(f.id));
  return cases[stage] ?? (files.includes(stage) ? cases.table : ci);
}

function arms(stage) {
  if (Object.hasOwn(pilotSeeds, stage)) return ['warm', 'probe'];
  if (stage === 'stage-a') return stageA;
  if (stage === 'structure') return structure;
  if (stage === 'oracle') return signals.flatMap((s) => ['neon-' + s, 'hydrogen-' + s]);
  if (stage === 'index') return ['text-index', 'image-index'];
  if (files.includes(stage)) return ['text', stage.slice(5)];
  return stage === 'nolima' ? ['full', 'grep', 'vp8l', 'no-context'] : ['full', 'vp8l', 'no-context'];
}

function planCells(stage) {
  return fixtureList(stage).flatMap((item, i) => {
    const list = arms(stage);
    const order = [...list.slice(i % list.length), ...list.slice(0, i % list.length)];
    return order.flatMap((arm) => {
      let legs = ['answer'];
      if (Object.hasOwn(pilotSeeds, stage)) legs = [arm];
      else if (stage === 'index') legs = ['lookup', 'answer'];
      else if (arm.startsWith('hydrogen-')) legs = ['digest', 'answer'];
      return legs.map((leg, j) => {
        const base = `${stage}/${item.id}/${arm}/`;
        let tokens = 800;
        if (Object.hasOwn(pilotSeeds, stage)) tokens = pilotRequest(stage, leg).promptTokens;
        else if (arm === 'text-full' || (arm.endsWith('-text') && (stage === 'oracle' && j === 0))) tokens = 12800;
        else if (['G3T_HOLLOW0', 'G3R'].includes(arm) || (stage === 'oracle' && j === 0)) tokens = 4600;
        else if (stage === 'structure' || arm === 'full') tokens = 1800;
        const model = leg === 'digest' ? MODELS.hydrogen : MODELS.neon;
        const route = arm.endsWith('-direct-medium') && j === 0 ? 'direct-google' : 'openrouter';
        return { cell_id: base + leg, pair_id: item.id, cluster: item.id, arm, leg, stage, model, route,
          ...(['nolima', 'aggregate'].includes(stage) ? { source_answerable: item.expected !== null,
            answerable: arm !== 'no-context' && item.expected !== null } : {}),
          planning_prompt_tokens: tokens, planning_usd: planningPrice(tokens, { model, route, outputTokens: 700 }),
          ...(j ? { conditional_on: base + legs[0] } : {}) };
      });
    });
  });
}

function modelMessages(job, parts, question) {
  const trajectory = job.cell_id.slice(0, job.cell_id.lastIndexOf('/'));
  return [{ role: 'system', content: `Сессия ${sha(trajectory).slice(0, 16)}. ${system}` },
    { role: 'user', content: [...parts, text(question)] }];
}

function request(job, item, parts, question = item.question, options = {}, evaluatePatch = gradePatch) {
  const messages = options.messages ?? modelMessages(job, parts, question);
  let chars = 0, vision = 0;
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) chars += JSON.stringify(msg).length;
    else for (const part of msg.content) {
      if (part.type === 'image_url') vision += part.image_url.detail === 'low' ? 266 : 1056;
      else if (part.type === 'file') chars += tableContent(item.rows, 'txt').toString().length;
      else chars += part.text.length;
    }
  }
  return { model: job.model, effort: job.model === MODELS.hydrogen ? 'low' : 'high',
    messages, promptTokens: Math.ceil(chars / 2.5) + vision + 200, schema: patchSchema,
    grade: (v) => evaluatePatch(v, item), ...options,
    metrics: { source_sha256: item.archive ? sha(item.archive) : fingerprint(item.pages ?? item.rows),
      ...(item.archive ? { source_bytes: Buffer.byteLength(item.archive) } : {}), ...options.metrics } };
}

async function stageARequest(job, item, evaluatePatch) {
  const { arm } = job;
  if (arm === 'text-full') return request(job, item, [text(item.archive)], item.question, {}, evaluatePatch);
  if (arm === 'text-no-archive') return request(job, item, [], item.question, {}, evaluatePatch);
  if (arm === 'text-ci-fail-only') return request(job, item, [text(item.excerpt)], item.question, {}, evaluatePatch);
  if (arm === 'text-compact') return request(job, item, [text(compactCiArchive(item.archive))], item.question, {}, evaluatePatch);
  const fs = extractRussianFactsheetV3(item.archive, { fixtureId: item.id, maxChars: 1600 }).text;
  return request(job, item, [...await vp8l(item.archive, arm, 'high'), text('¶ обозначает перевод строки.'), text(fs)],
    item.question, { externalCpu: true, metrics: { geometry: arm, fs_sha256: sha(fs) } }, evaluatePatch);
}

function gradeDigest(value, lines) {
  const valid = keysAre(value, ['digest', 'citations']) && typeof value.digest === 'string'
    && Array.isArray(value.citations) && value.citations.length >= 1 && value.citations.length <= 6
    && value.citations.every((c) => keysAre(c, ['line', 'quote']) && Number.isSafeInteger(c.line) && typeof c.quote === 'string');
  const size = valid ? countTokens(JSON.stringify(value)) : 0;
  const cited = valid && value.digest.trim().length > 0
    && value.citations.every((c) => c.quote.trim().length > 0 && lines[c.line - 1]?.includes(c.quote));
  return { valid, exact: cited, citations_grounded: cited, digest_tokens: valid ? size : null };
}

async function oracleRequest(job, item, done, preview, evaluatePatch) {
  const lines = item.archive.trimEnd().split('\n');
  if (job.conditional_on) {
    const row = done.get(job.conditional_on);
    if (!preview && !row?.exact_itt) return { skip: 'unusable_digest' };
    let digest;
    if (preview) {
      digest = { digest: '', citations: [{ line: 1, quote: lines[0] }] };
      for (const line of lines.filter((s) => s.startsWith('[WORK]'))) {
        digest.digest += line + '\n';
        if (countTokens(JSON.stringify(digest)) >= 300) break;
      }
    } else digest = parseModelJson(row.raw_answer).value;
    const checked = gradeDigest(digest, lines);
    if (!checked.exact) return { skip: 'digest_contract_failed' };
    return request(job, item, [text(JSON.stringify(digest))], item.question,
      { metrics: { digest_from: job.conditional_on, digest_tokens: checked.digest_tokens, digest_preview: preview } }, evaluatePatch);
  }
  const numbered = lines.map((line, i) => `${i + 1} | ${line}`).join('\n');
  const signal = job.arm.slice(job.arm.indexOf('-') + 1);
  const pages = signal === 'text' ? [] : await renderVp8lPages(numbered, 'G3T_HOLLOW0');
  const digest = job.leg === 'digest';
  const prompt = digest ? `Подготовь для инженера сводку архива по теме «${item.topic}». Опиши наблюдения, порядок решений и существенные числа, без готового патча. Включи 1–6 коротких дословных цитат с номерами строк. Ориентир для всего JSON вместе с цитатами — 300–600 токенов.` : item.question;
  const direct = job.route === 'direct-google';
  const resolution = direct ? 'MEDIA_RESOLUTION_MEDIUM' : pages.length ? 'low' : null;
  const options = { route: job.route, externalCpu: pages.length > 0,
    ...(digest ? { schema: digestSchema, grade: (v) => gradeDigest(v, lines) } : {}),
    metrics: { signal, requested_resolution: resolution, page_count: pages.length,
      numbered_source_sha256: sha(numbered), page_sha256: pages.map((p) => sha(p.bytes)),
      ...(digest ? { digest_tokenizer: 'o200k_base' } : {}) } };
  if (direct) {
    const req = request(job, item, [], prompt, options, evaluatePatch);
    return { ...req, messages: undefined, systemInstruction: req.messages[0].content, googleSchema: googleResponseSchema(req.schema),
      parts: [...pages.map((p) => googleImagePart(p.bytes, p.mime, resolution)), { text: prompt }],
      promptTokens: req.promptTokens + pages.length * 1056 };
  }
  const parts = pages.length ? pages.map((page) => openRouterImagePart(page, { detail: 'low' })) : [text(numbered)];
  return request(job, item, parts, prompt, options, evaluatePatch);
}

async function indexRequest(job, item, done, preview, evaluatePatch) {
  const prior = done.get(job.conditional_on);
  if (job.conditional_on && !preview && !(prior?.exact_itt && prior.assistant_replayable
    && typeof prior.assistant_json === 'string' && sha(prior.assistant_json) === prior.assistant_sha256)) {
    return { skip: 'unusable_tool_path' };
  }
  const pages = archivePages(item.archive);
  const directory = archiveIndex(pages);
  const visual = job.arm === 'image-index';
  const parts = visual ? await vp8l(directory) : [text(directory)];
  const question = item.question + '\nСначала выбери до трёх блоков из указателя. После получения результатов верни окончательный JSON.';
  const messages = modelMessages(job, parts, question);
  const options = { messages, tools: archiveTools, externalCpu: visual };
  if (job.leg === 'lookup') return request(job, item, [], question, { ...options, toolChoice: 'required',
    gradeTool: (outcome) => validateToolTurn(outcome, pages), grade: () => ({ valid: false, exact: false }) }, evaluatePatch);
  const assistant = preview ? JSON.stringify({ role: 'assistant', content: null,
    tool_calls: archiveTools.map(({ function: fn }, i) => ({ id: 'preview-' + i, type: 'function',
      function: { name: fn.name, arguments: '{"page":1,"from":1,"to":2}' } })) }) : prior.assistant_json;
  const results = await toolResults(assistant, pages);
  return request(job, item, [], question, { ...options, messages: [...messages, ...results.messages], toolChoice: 'none',
    externalCpu: visual || results.audit.some((r) => r.name === 'crop_block'),
    metrics: { tool_source: job.conditional_on, tool_results: results.audit, tool_preview: preview } }, evaluatePatch);
}

async function documentRequest(stage, job, item) {
  const parts = [];
  const aggregate = stage === 'aggregate';
  const blind = job.arm === 'no-context';
  const schema = aggregate ? aggregateSchema : answerSchema;
  const doc = item.pages.map((p, i) => `Лист ${i + 1}\n${p}`);
  if (job.arm === 'full') parts.push(text(doc.join('\n\n')));
  else if (job.arm === 'grep') parts.push(text(grepContext(item)));
  else if (job.arm === 'vp8l') {
    for (const page of doc) parts.push(...await vp8l(page));
  }
  return request(job, item, parts, item.question, { schema,
    externalCpu: job.arm === 'vp8l', grade: (v) => {
      const gold = aggregate ? gradeAggregate(v, item) : gradeRetrieval(v, item);
      // * A readable claim in a recognized field remains unsupported even if another required field is missing.
      const blindClaim = blind && schema.required.some((k) =>
        Number.isFinite(v?.[k]) || (typeof v?.[k] === 'string' && v[k].trim() !== ''));
      return { ...gold, source_answerable: job.source_answerable, answerable: job.answerable,
        abstained: job.answerable ? gold.abstained_any : gold.abstained_all,
        correct_abstention: gold.valid && !job.answerable && gold.abstained_all,
        ...(blind ? { confabulation: blindClaim } : {}),
        exact: !blind && gold.exact, prior_hit: blind && job.source_answerable && gold.valid ? gold.exact : null };
    }, metrics: { source_pages: blind ? 0 : doc.length } });
}

function gradeRetrieval(value, item) {
  const valid = keysAre(value, ['answer']) && (value.answer === null || typeof value.answer === 'string');
  const abstained = valid && (value.answer === null || value.answer.trim() === '');
  return { valid, exact: valid && value.answer === item.expected, abstained_any: abstained, abstained_all: abstained };
}

function fileRequest(stage, job, item) {
  const ext = stage.slice(5), inline = job.arm === ext;
  const bytes = tableContent(item.rows, inline ? ext : 'txt');
  const part = inline ? { type: 'file', file: { filename: 'ledger.' + ext,
    file_data: `data:${fileMime[ext]};base64,${bytes.toString('base64')}` } } : text(bytes.toString('utf8'));
  return request(job, item, [part], item.question, { schema: fileSchema, externalCpu: inline && ext === 'xlsx',
    grade: (v) => ({ valid: keysAre(v, ['count', 'sum']) && Number.isSafeInteger(v.count) && Number.isSafeInteger(v.sum),
      exact: v?.count === item.expected.count && v?.sum === item.expected.sum }),
    metrics: { endpoint: 'chat/completions', content_part: part.type,
      representation: inline ? ext : 'text', mime_type: inline ? fileMime[ext] : null,
      carrier_bytes: bytes.length, carrier_sha256: sha(bytes) } });
}

const plans = new Map(CODE_STAGES.map((stage) => [stage, planCells(stage)]));
const experimentUsd = [...plans].filter(([stage]) => !pilots.includes(stage))
  .flatMap(([, cells]) => cells).reduce((sum, c) => sum + c.planning_usd, 0);

export function buildCodeStage(stage, { sandbox = {} } = {}) {
  if (!plans.has(stage)) throw new Error('Unknown code stage: ' + stage);
  const calibrate = sandbox.calibrateSandbox ?? calibrateSandbox;
  const evaluatePatch = sandbox.gradePatch ?? gradePatch;
  const items = fixtureList(stage);
  const cells = plans.get(stage);
  let calibrated = false;
  const pilot = pilots.includes(stage);
  return { wave: WAVE, version: 1, stage, journalStem: 'raw-w2b-code', cells, protocolSources: sources,
    identity: fingerprint(items.map(({ fsMs, ...stable }) => stable)), seriesPlanningUsd: experimentUsd,
    pilot: pilot ? { maxCalls: 2, ...(stage === pilots[0] ? { fallbackStage: pilots[1] } : { recheckOf: pilots[0] }) } : null,
    pilotStages: pilots, pilotPass: (rows, name) => {
      if (pilot && rows.length && !matchesManifest(rows[0], pilotManifests[name])) throw new Error('Prior pilot manifest mismatch');
      return pilots.includes(name) && assessCodePilot(rows, name).passed;
    },
    async prepare(job, done, { mode } = {}) {
      if (pilot) return pilotRequest(stage, job.leg);
      const item = items.find((f) => f.id === job.pair_id);
      const preview = mode === 'dry-run';
      if (files.includes(stage)) return fileRequest(stage, job, item);
      if (stage === 'nolima' || stage === 'aggregate') return documentRequest(stage, job, item);
      if (!preview && !calibrated) { calibrate(); calibrated = true; }
      if (stage === 'stage-a') return stageARequest(job, item, evaluatePatch);
      if (stage === 'oracle') return oracleRequest(job, item, done, preview, evaluatePatch);
      if (stage === 'index') return indexRequest(job, item, done, preview, evaluatePatch);
      const question = item.question.replace(/def solve\(x\):\n    return [^\n]+/u, 'См. прилагаемый модуль.');
      return request(job, item, await structureParts(item, job.arm), question,
        { externalCpu: job.arm.startsWith('ast-') || job.arm === 'langaware-8px' }, evaluatePatch);
    },
    summarize: (rows) => pilot ? assessCodePilot(rows, stage) : summarizeCode(rows, cells),
  };
}

const pilotManifests = await registerPilotManifests(pilots, buildCodeStage);

/** Reconstruct only the plan cells of the two retired cache controls for the offline report. */
export function recordedCodePilotCells(stage) {
  if (!['pilot', 'pilot-recheck'].includes(stage)) throw new Error('Unknown recorded code pilot: ' + stage);
  return planCells(stage);
}

export function codeControls(stage, arm) {
  if (['stage-a', 'oracle', 'index', 'structure'].includes(stage)) {
    const refs = ['stage-a/text-full', 'stage-a/text-ci-fail-only', 'stage-a/text-compact'];
    if (stage === 'oracle' && arm.startsWith('hydrogen-')) refs.push('oracle/neon-' + arm.slice('hydrogen-'.length));
    if (stage === 'oracle' && arm.endsWith('-direct-medium')) refs.push('oracle/' + arm.replace('-direct-medium', '-low'));
    if (stage === 'index') refs.push('index/text-index');
    if (stage === 'structure') refs.push(arm.startsWith('ci-') ? 'structure/ci-raw' : 'structure/ast-text');
    return refs;
  }
  if (['nolima', 'aggregate'].includes(stage)) return arm === 'no-context' ? [] : [stage + '/full'];
  return files.includes(stage) ? [stage + '/text'] : [];
}

/** Accepts one or several stages. Pair IDs match the shared Stage A controls across journals. */
export function summarizeCode(rows, cells) {
  const summaries = {};
  const byId = new Map(projectW2bCells(cells, rows).map((c) => [c.job.cell_id, c]));
  for (const cell of cells.filter((c) => c.leg === 'answer')) {
    const key = cell.stage + '/' + cell.arm;
    const group = summaries[key] ??= { planned: 0, solved: 0, patch_pass: 0, evidence_correct: 0, pairs: [] };
    const legs = [byId.get(cell.conditional_on), byId.get(cell.cell_id)].filter(Boolean);
    const attempts = legs.flatMap((c) => c.attempts);
    const final = legs.at(-1).end;
    const solved = final?.ok === true && final.exact_itt === true;
    const measured = legs.some((c) => c.measured);
    group.planned++;
    group.solved += Number(solved);
    group.patch_pass += Number(solved && final.grade?.patch_pass === true);
    group.evidence_correct += Number(final?.ok === true && final.grade?.evidence_correct === true);
    group.pairs.push({ pair_id: cell.pair_id, measured, completed: legs.every((c) => c.terminal), solved,
      usd: measured && !attempts.some((a) => a.unresolved) ? knownSum(legs.flatMap((c) => [c.api, c.cpu])) : null,
      patch_state: final?.grade?.patch_state ?? null, evidence_correct: final?.grade?.evidence_correct ?? null,
      abstained: final?.grade?.abstained ?? (final?.grade?.patch_state === 'abstained'),
      answerable: final?.grade?.answerable ?? null,
      ...(cell.arm === 'no-context' ? { source_answerable: cell.source_answerable,
        correct_abstention: final?.grade?.correct_abstention ?? null, prior_hit: final?.grade?.prior_hit ?? null } : {}),
      attempts: attempts.length, reasoning_tokens: attempts.length ? knownSum(attempts.map((a) => a.usage?.reasoning_tokens)) : null,
      wall_ms: knownSum(legs.map((c) => c.wall)), cer: final?.grade?.cer ?? null });
  }
  for (const group of Object.values(summaries)) {
    const measured = group.pairs.filter((p) => p.measured);
    group.itt_n = measured.length;
    group.usd = measured.length ? knownSum(measured.map((p) => p.usd)) : null;
    group.usd_per_solved = group.solved && group.usd !== null ? group.usd / group.solved : null;
    group.completed = group.pairs.filter((p) => p.completed).length;
  }
  const comparisons = [];
  for (const [key, group] of Object.entries(summaries)) {
    const [stage, arm] = key.split('/');
    for (const name of codeControls(stage, arm)) {
      if (key === name || !summaries[name]) continue;
      const reference = new Map(summaries[name].pairs.map((p) => [p.pair_id, p]));
      const pairs = group.pairs.filter((p) => p.measured && reference.get(p.pair_id)?.measured);
      if (!pairs.length) continue;
      const sum = (fn) => pairs.reduce((s, p) => s + fn(p, reference.get(p.pair_id)), 0);
      const wins = sum((p, q) => Number(p.solved && !q.solved));
      const losses = sum((p, q) => Number(!p.solved && q.solved));
      const reasoned = pairs.every((p) => p.reasoning_tokens !== null && reference.get(p.pair_id).reasoning_tokens !== null);
      const solved = sum((p) => Number(p.solved)), controlSolved = sum((_, q) => Number(q.solved));
      const priced = pairs.every((p) => p.usd != null && reference.get(p.pair_id).usd != null);
      const timed = pairs.every((p) => p.wall_ms != null && reference.get(p.pair_id).wall_ms != null);
      comparisons.push({ arm: key, control: name, paired_n: pairs.length, wins, losses,
        delta_exact_itt: (wins - losses) / pairs.length, usd_per_solved: priced && solved ? sum((p) => p.usd) / solved : null,
        control_usd_per_solved: priced && controlSolved ? sum((_, q) => q.usd) / controlSolved : null,
        mean_delta_reasoning: reasoned ? sum((p, q) => p.reasoning_tokens - q.reasoning_tokens) / pairs.length : null,
        mean_delta_wall_ms: timed ? sum((p, q) => p.wall_ms - q.wall_ms) / pairs.length : null });
    }
  }
  const causal = summaries['stage-a/text-no-archive'];
  return { verdict: 'INCONCLUSIVE', arms: summaries, paired_comparisons: comparisons,
    ...(causal ? { no_archive: { planned: causal.planned, completed: causal.completed, patch_pass: causal.patch_pass,
      valid_abstentions: causal.pairs.filter((p) => p.patch_state === 'abstained').length,
      evidence_correct: causal.evidence_correct } } : {}) };
}

async function runStage(args) {
  const study = buildCodeStage(args.stage);
  if (args.mode !== 'live' || !['oracle', 'index'].includes(args.stage)) return runW2b(study, args);
  const baseline = buildCodeStage('stage-a');
  const plan = await runW2b(baseline, { mode: 'plan' });
  return runW2b({ ...study, summarize(rows) {
    const control = createJournal(fileURLToPath(new URL(plan.journal, import.meta.url))).readAll();
    if (control[0]?.event !== 'manifest' || control[0].sha256 !== plan.manifest_sha256
      || control[0].protocol_sha256 !== plan.protocol_sha256) {
      return { ...study.summarize(rows), stage_a_controls: 'matching_manifest_unavailable' };
    }
    return { ...summarizeCode([...control, ...rows], [...baseline.cells, ...study.cells]), stage_a_controls: plan.journal };
  } }, args);
}

export async function runCodeCli(argv) {
  if (argv.length === 1 && argv[0] === '--calibrate') return calibrateSandbox();
  const args = parseW2bArgs(argv, [...CODE_STAGES, 'all']);
  if (args.stage !== 'all') return runStage(args);
  if (args.mode === 'live') throw new Error('Select one named stage for live execution');
  const stages = [];
  for (const stage of CODE_STAGES) stages.push(await runW2b(buildCodeStage(stage), args));
  return { wave: WAVE, max_experiment_calls: stages.filter((s) => !pilots.includes(s.stage))
    .reduce((sum, s) => sum + s.max_logical_calls, 0), planning_usd_max_legs: Number(experimentUsd.toFixed(9)), stages };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    if (process.argv[2] === '--help') console.log(`--calibrate | --plan|--dry-run|--live --stage ${[...CODE_STAGES, 'all'].join('|')} [--resume]`);
    else console.log(JSON.stringify(await runCodeCli(process.argv.slice(2)), null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
