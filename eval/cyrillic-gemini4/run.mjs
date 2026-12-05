import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { PATHS, ROOT } from './config.mjs';
import {
  FIXTURE_DIR, FIXTURE_MANIFEST, FIXTURE_SEED, loadFixture, sha256, validateFixtures,
} from './fixtures.mjs';
import { extractRussianFactsheet } from './factsheet.mjs';
import { loadGeometry } from './geometry.mjs';
import { layoutText, rasterizeText } from './renderer.mjs';
import {
  BudgetExhausted, BudgetLedger, HARD_MAX_USD, PHASE_ENVELOPES, RESULTS_DIR, SOFT_STOP_USD, atomicJson, dryRunBudget, estimateRequestCost, requestHash, requestIdentity as makeRequestIdentity,
} from './budget.mjs';
import {
  OpenRouterClient, buildCompletionBody, buildResponsesBody, imagePart, inputImagePart, inputTextPart, publicMetadataSnapshot, serializedRequestBytes, textPart,
} from './openrouter-client.mjs';
import { classifyCacheResult, scoreResponse } from './score.mjs';
import { applyTruncatedRetries } from './retry-truncated.mjs';
import { CODECS, MAX_SERIALIZED_REQUEST_BYTES, codecMime, codecQuality, decodeImagePixels, encodePage, imageArm } from './webp.mjs';

// User-configurable shared max_tokens ceilings: reasoning and visible output share each budget.
export const OUTPUT_TOKEN_BUDGETS = Object.freeze({
  smoke: 1024,
  probe: 1024,
  phase1: Object.freeze({ low: 1024, medium: 2048 }),
  S1: 2048,
  S2: 1024,
  techlead: Object.freeze({ medium: 4096, high: 4096 }),
  cache: 512,
  neon: Object.freeze({ high: 4096, xhigh: 8192 }),
});

const HYDROGEN = 'google/gemini-4-hydrogen';
const NEON = 'google/gemini-4-neon';
const ALL_GEOMETRIES = ['G0', 'G1', 'G2', 'G3', 'G4', 'G5'];
const PHASE1_SUITES = ['1A', '1B', '1C'];
const C3_ROLE_PROVENANCE = 'C3 intentionally uses user-role encoded images plus the variable question because Chat and Responses system-image delivery measurably dropped images; C3 is not an apples-to-apples system-prefix role comparison with C0/C1/C2/C2-session.';
const COMMANDS = ['metadata', 'smoke', 'probe', 'phase1', 'phase2', 'cache', 'neon'];
const CHECKPOINT_DIR = join(RESULTS_DIR, 'checkpoints');
const METADATA_PATH = join(RESULTS_DIR, 'metadata.json');

const HELP = `Cyrillic Gemini 4 research runner (dry-run by default; no network without --live)

Usage: node eval/cyrillic-gemini4/run.mjs <command> [options] [--live]

Commands:
  metadata                         Public Hydrogen/Neon model+endpoint snapshots; dry-run only prints URLs.
  smoke                            Hydrogen low: Text Chat, G3 user-image Chat, G3 system-image Responses.
  probe                            Paired question/image/text token probe (3 paid calls).
  phase1                           T0 + selected geometries; Suites 1A/1B/1C, pure images.
  phase2 --track notartemonim      S1 N30 via Responses + S2 N30 via Chat; codec-paired arms.
                                   S1 remains blocked pending exact system-image smoke; no WebP claim.
                                   Use explicit --suites S1, S2, or S1,S2 to select scope.
  phase2 --track techlead          2B N25 via Chat; Hydrogen medium/high; same three arms.
  cache                            C0-C2-session system text; C3 user-role PNG; N6 sequential, 5s interval.
  neon                             Neon xhigh paired phase1 suites; explicit lead invocation only.

Options:
  --model ID                       Hydrogen/Neon model with configured Flex rates.
  --effort LEVEL                   low/medium/high/xhigh as allowed by the selected phase.
  --geometry G3                    Single geometry for probe/cache.
  --geometries G3,G4               Explicit geometry set; REQUIRED for phase2/Neon live and dry-run.
  --suites LIST                    Phase1/Neon: 1A,1B,1C; NotArtemonim: S1,S2 (explicit subset allowed).
  --codecs LIST                    png,webp90,webp100,webplossless; default png only.
  --protocol legacy                Explicit phase1 v1 audit/backfill; default uses 1A-v2/1B-v2.
  --source real-static|real-scale  Optional user-role RQ2 probe calibration; default suite-1a.
  --codec webp100                  Singular codec for probe/cache; default png.
  --limit N                        Explicit partial pilot only for phase1/Neon; stable seeded stratified IDs.
  --track notartemonim|techlead    Required for phase2.
  --concurrency N                  In-flight paid reservations, default 3 (cache/smoke/probe sequential).
  --run ID                         Stable resume identity; use a new ID for a new cache nonce/session series.
  --audit-resume                   Read-only dry-run: materialize bodies and audit request-hash resume matches.
  --retry-truncated                Techlead phase2 only: double only known truncated jobs to max 8192.
  --live                           Actually call OpenRouter. Otherwise only validate and print the plan.
  --help                           Show this help without reading credentials or calling APIs.

Live environment: OPENROUTER_TOOLS_API_KEY; the explicitly assigned local run may use OPENROUTER_KEY.
The runner never uses OPENROUTER_API_KEY. Every paid attempt shares results/raw.jsonl.
Global hard max=$${HARD_MAX_USD.toFixed(2)}, soft stop=$${SOFT_STOP_USD.toFixed(2)}; phase envelopes are fail-closed.
Serialized image requests are capped at ${MAX_SERIALIZED_REQUEST_BYTES} bytes before dispatch.
`;

function fail(message) {
  throw new Error(`[run] ${message}`);
}

function assert(condition, message) {
  if (!condition) fail(message);
}

function parseCli(argv) {
  if (argv.includes('--help') || argv.includes('-h') || argv.length === 0) return { help: true };
  const command = argv[0];
  assert(COMMANDS.includes(command), `unknown command ${JSON.stringify(command)}; use --help`);
  const options = { command, live: false };
  for (let index = 1; index < argv.length; index++) {
    const arg = argv[index];
    assert(arg.startsWith('--'), `unexpected positional argument ${arg}`);
    if (arg === '--live' || arg === '--audit-resume' || arg === '--retry-truncated') {
      if (arg === '--live') options.live = true;
      else if (arg === '--audit-resume') options.auditResume = true;
      else options.retryTruncated = true;
      continue;
    }
    const equal = arg.indexOf('=');
    const key = equal >= 0 ? arg.slice(2, equal) : arg.slice(2);
    let value = equal >= 0 ? arg.slice(equal + 1) : argv[++index];
    assert(value !== undefined && !value.startsWith('--'), `missing value for --${key}`);
    assert(['model', 'effort', 'geometry', 'geometries', 'suites', 'codecs', 'codec', 'protocol', 'source', 'limit', 'track', 'concurrency', 'run'].includes(key), `unknown option --${key}`);
    options[key] = value;
  }
  if (options.limit !== undefined) {
    options.limit = Number(options.limit);
    assert(Number.isInteger(options.limit) && options.limit >= 1, '--limit must be a positive integer');
    assert(['phase1', 'neon'].includes(command), '--limit is an explicit partial pilot option only for phase1/neon');
  }
  if (options.concurrency !== undefined) {
    options.concurrency = Number(options.concurrency);
    assert(Number.isInteger(options.concurrency) && options.concurrency >= 1 && options.concurrency <= 16, '--concurrency must be 1..16');
  }
  if (options.source !== undefined) assert(command === 'probe' && ['real-static', 'real-scale'].includes(options.source), '--source accepts real-static/real-scale only for probe');
  if (options.protocol !== undefined) assert(options.protocol === 'legacy' && command === 'phase1', '--protocol legacy is accepted only for explicit phase1 audit/backfill');
  if (options.retryTruncated) assert(command === 'phase2' && options.track === 'techlead', '--retry-truncated is accepted only for phase2 --track techlead');
  if (options.codecs !== undefined) assert(['phase1', 'phase2', 'neon'].includes(command), '--codecs is accepted only for phase1/phase2/neon');
  if (options.codec !== undefined) assert(['probe', 'cache'].includes(command), '--codec is accepted only for probe/cache');
  if (options.codecs !== undefined && options.codec !== undefined) fail('--codecs and --codec are mutually exclusive');
  assert(!(options.live && options.auditResume), '--audit-resume is read-only and incompatible with --live');
  if (options.run !== undefined) assert(/^[A-Za-z0-9._-]{1,100}$/.test(options.run), '--run must be a safe stable identifier');
  return options;
}

function commaList(value, allowed, label) {
  const values = value === undefined ? null : String(value).split(',').filter(Boolean);
  assert(values && values.length > 0, `--${label} must not be empty`);
  assert(new Set(values).size === values.length && values.every((entry) => allowed.includes(entry)), `--${label} accepts only ${allowed.join(',')}`);
  return values;
}

function selectedCodecs(options) {
  return options.codecs ? commaList(options.codecs, CODECS, 'codecs') : ['png'];
}

function selectedCodec(options) {
  if (options.codec === undefined) return 'png';
  const values = commaList(options.codec, CODECS, 'codec');
  assert(values.length === 1, '--codec requires exactly one codec');
  return values[0];
}

function loadValidatedFixtures() {
  const manifest = validateFixtures();
  const manifestRaw = readFileSync(FIXTURE_MANIFEST, 'utf8');
  return {
    manifest,
    manifestSha256: sha256(manifestRaw),
    byName: Object.fromEntries(Object.keys(manifest.files).map((name) => [name, JSON.parse(readFileSync(join(FIXTURE_DIR, name), 'utf8'))])),
  };
}

function publicRunOptions(options) {
  const result = { command: options.command };
  for (const key of ['model', 'effort', 'geometry', 'geometries', 'suites', 'codecs', 'codec', 'protocol', 'source', 'limit', 'track']) if (options[key] !== undefined) result[key] = options[key];
  if (options.retryTruncated === true) result.retry_truncated = true;
  return result;
}

function stratifiedLimit(items, limit, suite) {
  if (limit === undefined || limit >= items.length) return [...items];
  const groups = new Map();
  for (const item of items) {
    const stratum = item.field ?? item.category ?? (item.answerable === false ? 'unanswerable' : item.kind);
    if (!groups.has(stratum)) groups.set(stratum, []);
    groups.get(stratum).push(item);
  }
  const orderedGroups = [...groups.entries()].map(([name, values]) => ({
    name,
    values: values.sort((a, b) => sha256(`${FIXTURE_SEED}:${suite}:${a.id}`).localeCompare(sha256(`${FIXTURE_SEED}:${suite}:${b.id}`))),
  })).sort((a, b) => sha256(`${FIXTURE_SEED}:${suite}:${a.name}`).localeCompare(sha256(`${FIXTURE_SEED}:${suite}:${b.name}`)));
  const selected = [];
  let rank = 0;
  while (selected.length < limit) {
    let added = false;
    for (const group of orderedGroups) {
      if (rank < group.values.length && selected.length < limit) {
        selected.push(group.values[rank]);
        added = true;
      }
    }
    if (!added) break;
    rank++;
  }
  return items.filter((item) => selected.includes(item));
}

class Planner {
  constructor(fixtures, run) {
    this.fixtures = fixtures;
    this.run = run;
    this.layouts = new Map();
    this.factsheets = new Map();
  }

  async pageCount(source, geometryId) {
    const key = `${geometryId}:${sha256(source)}`;
    if (!this.layouts.has(key)) {
      const geometry = await loadGeometry(geometryId);
      this.layouts.set(key, layoutText(source, geometry).pages.length);
    }
    return this.layouts.get(key);
  }

  factsheet(source, fixtureId) {
    const key = `${fixtureId}:${sha256(source)}`;
    if (!this.factsheets.has(key)) {
      const manifestEntry = this.fixtures.manifest.files[`${fixtureId}.json`];
      assert(manifestEntry, `factsheet fixture ${fixtureId} is absent from manifest`);
      this.factsheets.set(key, extractRussianFactsheet(source, { fixtureId, fixtureSha256: manifestEntry?.sha256 ?? null }));
    }
    return this.factsheets.get(key);
  }

  async job({
    phase, suite, item, model, effort, arm, geometry, source = null, question, maxTokens,
    envelope, sourceRole = 'user', factsheetEnabled = false, systemMessageExtras = null,
    fixedAnchor = false, sessionId = null, partial = false, layout = null, track = null, api = 'chat', layoutProvenance = null, codec = 'png', protocol = null, comparisonGeometry = null, scopeLimited = false, scopeMetadata = null, roleQualification = null, probeSource = null, fixtureId = null,
  }) {
    assert(item && typeof item.id === 'string' && Object.hasOwn(item, 'gold'), `${suite} job lacks item/gold`);
    assert(['chat', 'responses'].includes(api), `${suite} has unsupported api ${api}`);
    assert(CODECS.includes(codec), `${suite} has unsupported codec ${codec}`);
    const isImage = arm !== 'Text';
    assert(isImage ? arm === imageArm(codec, factsheetEnabled) : codec === 'png' && !factsheetEnabled, `${suite} arm ${arm} does not match codec=${codec}/factsheet=${factsheetEnabled}`);
    const pages = isImage ? await this.pageCount(source, geometry) : 0;
    if (factsheetEnabled) assert(typeof fixtureId === 'string' && fixtureId.length > 0, `${suite} factsheet requires actual fixtureId`);
    const factsheet = factsheetEnabled ? this.factsheet(source, fixtureId) : null;
    let textChars = Array.from(question).length + (fixedAnchor ? Array.from('Context anchorReady').length : 0);
    if (arm === 'Text' && source) textChars += Array.from(source).length;
    if (factsheet) textChars += factsheet.chars;
    // The production OLS estimate is 2.86 chars/token. Charging ceil(chars/2)+per-message
    // overhead gives a conservative fixture-specific upper bound with >=43% headroom.
    const messageCount = sourceRole === 'system' ? (fixedAnchor ? 4 : 2) : 1;
    const textTokenUpperBound = Math.ceil(textChars / 2) + messageCount * 128;
    const job = {
      phase, suite, item, model, effort, arm, geometry, source, question, maxTokens, envelope,
      sourceRole, factsheet, systemMessageExtras, fixedAnchor, sessionId, partial, layout, track, api, layoutProvenance, codec,
      protocol, comparisonGeometry: comparisonGeometry ?? geometry, scopeLimited, scopeMetadata, roleQualification, probeSource, fixtureId,
      imagePages: pages, sourceChars: source ? Array.from(source).length : 0,
      textTokenUpperBound, textUpperBoundMethod: 'ceil(text_codepoints/2)+128/message; conservative versus 2.86 chars/token OLS',
    };
    job.reservation = estimateRequestCost({
      model, textTokenUpperBound, imagePages: pages, maxTokens,
    });
    return job;
  }
}

async function materialize(job) {
  let pages = [];
  let rasterMs = 0;
  let encodeMs = 0;
  if (job.arm !== 'Text') {
    const geometry = await loadGeometry(job.geometry);
    const rasterStart = performance.now();
    const rasterPages = rasterizeText(job.source, geometry);
    rasterMs = performance.now() - rasterStart;
    assert(rasterPages.length === job.imagePages, `${job.item.id} page count changed between planning and dispatch`);
    const encodeStart = performance.now();
    for (const page of rasterPages) pages.push(await encodePage(job.codec, page));
    encodeMs = performance.now() - encodeStart;
  }
  const renderMs = rasterMs + encodeMs;
  const responses = job.api === 'responses';
  const images = pages.map((page) => responses ? inputImagePart(page) : imagePart(page));
  const roleText = (text) => responses ? [inputTextPart(text)] : text;
  const contentText = (text) => responses ? inputTextPart(text) : textPart(text);
  const messages = [];
  if (job.sourceRole === 'system') {
    let content;
    if (job.arm === 'Text') content = roleText(job.source);
    else {
      content = [...images];
      if (job.factsheet) content.push(contentText(`\n${job.factsheet.text}`));
    }
    messages.push({ role: 'system', content, ...(job.systemMessageExtras ?? {}) });
    if (job.fixedAnchor) {
      messages.push({ role: 'user', content: roleText('Context anchor') }, { role: 'assistant', content: roleText('Ready') });
    }
    messages.push({ role: 'user', content: roleText(job.question) });
  } else if (job.source === null) {
    messages.push({ role: 'user', content: roleText(job.question) });
  } else if (job.arm === 'Text') {
    messages.push({ role: 'user', content: roleText(`${job.source}\n\n${job.question}`) });
  } else {
    const content = [...images];
    if (job.factsheet) content.push(contentText(job.factsheet.text));
    content.push(contentText(job.question));
    messages.push({ role: 'user', content });
  }
  const request = { model: job.model, messages, effort: job.effort, maxTokens: job.maxTokens, sessionId: job.sessionId };
  const body = responses ? buildResponsesBody(request) : buildCompletionBody(request);
  const wireRequestSha256 = requestHash(body);
  return {
    body,
    requestSha256: wireRequestSha256,
    requestIdentity: makeRequestIdentity({ ...job, item: job.item.id }, wireRequestSha256),
    requestJsonBytes: serializedRequestBytes(body),
    renderMs,
    rasterMs,
    encodeMs,
    imageCount: pages.length,
    imageDims: pages.map((page) => ({ width: page.width, height: page.height })),
    imageBytes: pages.map((page) => page.bytes.length),
    imageBytesTotal: pages.reduce((total, page) => total + page.bytes.length, 0),
    imageMime: pages[0]?.mime ?? null,
    imageQuality: pages[0]?.quality ?? null,
    encodedPages: pages,
  };
}

async function planSmoke(planner) {
  const source = 'Синтетический smoke. Код Ёж-042; сумма 1 480 ₽; chat_id -1003304015641.';
  const item = { id: 'SMOKE-TEXT', kind: 'exact', gold: 'Ёж-042|1 480 ₽|-1003304015641' };
  const question = 'Ответь ровно Ёж-042|1 480 ₽|-1003304015641.';
  const jobs = [await planner.job({ phase: 'smoke', suite: 'text', item, model: HYDROGEN, effort: 'low', arm: 'Text', geometry: 'T0', source: null, question, maxTokens: OUTPUT_TOKEN_BUDGETS.smoke, envelope: 'smoke_pilot' })];
  const imageQuestion = 'Прочитай код, сумму и chat_id на странице. Ответь строго КОД|СУММА|CHAT_ID.';
  jobs.push(await planner.job({ phase: 'smoke', suite: 'user-image', item: { ...item, id: 'SMOKE-USER-IMAGE' }, model: HYDROGEN, effort: 'low', arm: 'Image', geometry: 'G3', source, question: imageQuestion, maxTokens: OUTPUT_TOKEN_BUDGETS.smoke, envelope: 'smoke_pilot' }));
  jobs.push(await planner.job({ phase: 'smoke', suite: 'system-image', item: { ...item, id: 'SMOKE-SYSTEM-IMAGE' }, model: HYDROGEN, effort: 'low', arm: 'Image', geometry: 'G3', source: `${source}\nНа вопрос отвечай строго КОД|СУММА|CHAT_ID.`, question: imageQuestion, maxTokens: OUTPUT_TOKEN_BUDGETS.smoke, envelope: 'smoke_pilot', sourceRole: 'system', api: 'responses' }));
  return jobs;
}

async function planProbe(planner, options) {
  const model = options.model ?? HYDROGEN;
  const effort = options.effort ?? 'low';
  const geometry = options.geometry ?? 'G3';
  const codec = selectedCodec(options);
  const sourceName = options.source ?? 'suite-1a';
  const realCalibration = sourceName === 'real-static' || sourceName === 'real-scale';
  const fixture = planner.fixtures.byName[realCalibration ? `${sourceName}-v1.json` : 'suite-1a.json'];
  assert(fixture, `probe source ${sourceName} is unavailable; run real-load generate first`);
  const roleQualification = realCalibration ? 'user-role token calibration; not S1/system quality' : null;
  const first = realCalibration
    ? { kind: 'exact', gold: sourceName === 'real-static' ? 'REAL_STATIC_OK' : 'REAL_SCALE_OK', question: `Ответь ровно ${sourceName === 'real-static' ? 'REAL_STATIC_OK' : 'REAL_SCALE_OK'}.` }
    : fixture.questions[0];
  const probeId = realCalibration
    ? `PROBE-${sourceName.toUpperCase().replaceAll('-', '_')}-${geometry}-${codec}`
    : codec === 'png' ? `PROBE-${geometry}` : `PROBE-${geometry}-${codec}`;
  const source = realCalibration ? fixture.static_context : fixture.corpus;
  assert(ALL_GEOMETRIES.includes(geometry), 'probe --geometry must be G0..G5');
  const common = {
    phase: 'probe', model, effort, maxTokens: OUTPUT_TOKEN_BUDGETS.probe, envelope: 'smoke_pilot',
    protocol: fixture.protocol ?? null, fixtureId: fixture.fixture_id, roleQualification, probeSource: sourceName,
  };
  return [
    await planner.job({ ...common, suite: 'probe-question', item: { ...first, id: `${probeId}-Q` }, arm: 'Text', geometry: 'T0', source: null, question: first.question }),
    await planner.job({ ...common, suite: 'probe-image', item: { ...first, id: `${probeId}-I` }, arm: imageArm(codec), geometry, source, question: first.question, codec }),
    await planner.job({ ...common, suite: 'probe-text', item: { ...first, id: `${probeId}-T` }, arm: 'Text', geometry: 'T0', source, question: first.question }),
  ];
}

async function planPairedPhase1(planner, options, neon = false) {
  const model = neon ? NEON : (options.model ?? HYDROGEN);
  const effort = options.effort ?? (neon ? 'xhigh' : 'low');
  if (neon) {
    assert(!options.model || options.model === NEON, 'neon command uses google/gemini-4-neon only');
    assert(['xhigh', 'high'].includes(effort), 'Neon effort must be xhigh (or explicitly allowed high)');
  } else {
    assert(model === HYDROGEN && ['low', 'medium'].includes(effort), 'phase1 supports Hydrogen low, with explicit medium fallback');
  }
  const maxTokens = neon ? OUTPUT_TOKEN_BUDGETS.neon[effort] : OUTPUT_TOKEN_BUDGETS.phase1[effort];
  assert(Number.isInteger(maxTokens), `no output token budget registered for ${neon ? 'neon' : 'phase1'} ${effort}`);
  if (neon) assert(options.geometries !== undefined, 'neon requires explicit --geometries; no default geometry is allowed');
  const geometries = options.geometries ? commaList(options.geometries, ALL_GEOMETRIES, 'geometries') : ALL_GEOMETRIES;
  const suites = options.suites ? commaList(options.suites, PHASE1_SUITES, 'suites') : PHASE1_SUITES;
  const codecs = selectedCodecs(options);
  const jobs = [];
  for (const suite of suites) {
    const versioned = options.protocol !== 'legacy' && ['1A', '1B'].includes(suite);
    const fixture = planner.fixtures.byName[`suite-${suite.toLowerCase()}${versioned ? '-v2' : ''}.json`];
    const items = stratifiedLimit(fixture.questions, options.limit, suite);
    assert(items.length > 0, `${suite} selected no items`);
    for (const item of items) {
      jobs.push(await planner.job({
        phase: neon ? 'neon' : 'phase1', suite, item, model, effort, arm: 'Text', geometry: 'T0',
        source: fixture.corpus, question: item.question, maxTokens, envelope: neon ? 'neon' : 'phase1', partial: options.limit !== undefined, protocol: fixture.protocol, fixtureId: fixture.fixture_id,
      }));
      for (const geometry of geometries) {
        for (const codec of codecs) {
          jobs.push(await planner.job({
            phase: neon ? 'neon' : 'phase1', suite, item, model, effort, arm: imageArm(codec), geometry, codec,
            source: fixture.corpus, question: item.question, maxTokens, envelope: neon ? 'neon' : 'phase1', partial: options.limit !== undefined, protocol: fixture.protocol, fixtureId: fixture.fixture_id,
          }));
        }
      }
    }
  }
  return jobs;
}

async function planPhase2(planner, options) {
  const track = options.track;
  assert(['notartemonim', 'techlead'].includes(track), 'phase2 requires --track notartemonim|techlead');
  assert(options.limit === undefined, 'phase2 has fixed full N; use a separately registered pilot, not a silent sample');
  const model = options.model ?? HYDROGEN;
  const effort = options.effort ?? (track === 'notartemonim' ? 'low' : 'medium');
  assert(model === HYDROGEN, 'phase2 envelope is registered for Hydrogen; Neon is a separate explicit command');
  if (track === 'notartemonim') assert(effort === 'low', 'NotArtemonim phase2 requires low');
  else assert(['medium', 'high'].includes(effort), 'Techlead phase2 requires medium/high');
  if (track === 'techlead') assert(options.suites === undefined, 'Techlead phase2 is fixed to 2B; --suites is not accepted');
  assert(options.geometries !== undefined, 'phase2 requires explicit --geometries; no default geometry is allowed');
  const notArtemonimSuites = options.suites ? commaList(options.suites, ['S1', 'S2'], 'suites') : ['S1', 'S2'];
  const geometries = commaList(options.geometries, ALL_GEOMETRIES, 'geometries');
  const codecs = selectedCodecs(options);
  assert(track !== 'notartemonim' || !notArtemonimSuites.includes('S1') || codecs.every((codec) => codec === 'png'), 'S1 WebP remains blocked: system-image support is unproven; select explicit --suites S2 for WebP');
  const jobs = [];
  for (const geometry of geometries) {
    if (track === 'notartemonim') {
      for (const suite of notArtemonimSuites) {
        const fixture = planner.fixtures.byName[suite === 'S2' ? 'suite-s2-v2.json' : `suite-${suite.toLowerCase()}.json`];
        const items = suite === 'S1' ? fixture.scenarios : fixture.questions;
        const source = suite === 'S1' ? fixture.static_context : fixture.corpus;
        for (const item of items) {
          const question = suite === 'S1' ? item.recent_user : item.question;
          const common = {
            phase: 'phase2', suite, item, model, effort, geometry, source, question,
            maxTokens: suite === 'S1' ? OUTPUT_TOKEN_BUDGETS.S1 : OUTPUT_TOKEN_BUDGETS.S2, envelope: 'phase2_hydrogen', sourceRole: suite === 'S1' ? 'system' : 'user',
            track, api: suite === 'S1' ? 'responses' : 'chat', partial: false,
            scopeLimited: notArtemonimSuites.length < 2, scopeMetadata: { selected_suites: [...notArtemonimSuites] }, protocol: fixture.protocol, fixtureId: fixture.fixture_id,
          };
          jobs.push(await planner.job({ ...common, arm: 'Text', geometry: 'T0', comparisonGeometry: geometry }));
          for (const codec of codecs) {
            for (const factsheetEnabled of [false, true]) {
              jobs.push(await planner.job({ ...common, arm: imageArm(codec, factsheetEnabled), codec, factsheetEnabled }));
            }
          }
        }
      }
    } else {
      const fixture = planner.fixtures.byName['suite-2b.json'];
      for (const item of fixture.items) {
        const common = {
          phase: 'phase2', suite: '2B', item, model, effort, geometry, source: item.source,
          question: item.question, maxTokens: OUTPUT_TOKEN_BUDGETS.techlead[effort], envelope: 'phase2_hydrogen', track, protocol: fixture.protocol, fixtureId: fixture.fixture_id,
        };
        jobs.push(await planner.job({ ...common, arm: 'Text', geometry: 'T0', comparisonGeometry: geometry }));
        for (const codec of codecs) {
          for (const factsheetEnabled of [false, true]) {
            jobs.push(await planner.job({ ...common, arm: imageArm(codec, factsheetEnabled), codec, factsheetEnabled }));
          }
        }
      }
    }
  }
  if (track === 'techlead' && options.retryTruncated === true) applyTruncatedRetries(jobs, new BudgetLedger().records);
  return jobs;
}

async function planCache(planner, options) {
  const model = options.model ?? HYDROGEN;
  const effort = options.effort ?? 'low';
  const geometry = options.geometry ?? 'G3';
  const codec = selectedCodec(options);
  assert(model === HYDROGEN && effort === 'low', 'cache probe is registered for Hydrogen low');
  assert(ALL_GEOMETRIES.includes(geometry), 'cache --geometry must be G0..G5');
  const fixture = planner.fixtures.byName['cache.json'];
  const jobs = [];
  for (const layout of ['C0', 'C1', 'C2', 'C2-session', 'C3']) {
    const nonce = `RUN_NONCE=${sha256(`${planner.run}:${layout}`).slice(0, 32)}`;
    const source = `${nonce}\n${fixture.prefix}`;
    const commonSession = `c2-session-${sha256(planner.run).slice(0, 24)}`;
    for (let index = 0; index < 6; index++) {
      const question = fixture.questions[index].question;
      const item = { ...fixture.questions[index], id: `${layout}-${fixture.questions[index].id}` };
      const isImage = layout === 'C3';
      const sessionId = layout === 'C0'
        ? `c0-${sha256(`${planner.run}:${layout}:${index}`).slice(0, 24)}`
        : layout === 'C2-session' ? commonSession : null;
      jobs.push(await planner.job({
        phase: 'cache', suite: 'CACHE', item, model, effort, arm: isImage ? imageArm(codec) : 'Text',
        geometry: isImage ? geometry : 'T0', source, question, maxTokens: OUTPUT_TOKEN_BUDGETS.cache, envelope: 'cache', sourceRole: isImage ? 'user' : 'system',
        systemMessageExtras: layout === 'C0' ? { prompt_cache_breakpoint: { mode: 'explicit' } } : null,
        fixedAnchor: layout === 'C2' || layout === 'C2-session', sessionId, layout, codec: isImage ? codec : 'png',
        layoutProvenance: isImage ? C3_ROLE_PROVENANCE : null, protocol: fixture.protocol, fixtureId: fixture.fixture_id,
      }));
    }
  }
  return jobs;
}

function recordRequestIdentity(record) {
  return record.request_identity ?? makeRequestIdentity(record);
}

async function auditResume(planner, jobs) {
  const ledger = new BudgetLedger();
  const matches = [];
  let wouldResume = 0;
  let newEstimatedMax = 0;
  let newPages = 0;
  let newCalls = 0;
  const seenIdentities = new Set();
  let sharedDuplicates = 0;
  for (const job of jobs) {
    const prepared = await materialize(job);
    const sharedDuplicate = seenIdentities.has(prepared.requestIdentity);
    seenIdentities.add(prepared.requestIdentity);
    if (sharedDuplicate) sharedDuplicates++;
    const record = ledger.records.findLast((entry) => entry.event === 'completion' && recordRequestIdentity(entry) === prepared.requestIdentity && entry.status === 'success' && entry.technical_error !== true);
    if (record && !sharedDuplicate) wouldResume++;
    else if (!sharedDuplicate) {
      newEstimatedMax += job.reservation.estimated_max_usd;
      newPages += job.imagePages;
      newCalls++;
    }
    matches.push({
      suite: job.suite, item: job.item.id, geometry: job.geometry, codec: job.codec,
      request_sha256: prepared.requestSha256, request_identity: prepared.requestIdentity, request_json_bytes: prepared.requestJsonBytes,
      would_resume: Boolean(record) && !sharedDuplicate, shared_duplicate: sharedDuplicate, matched_run: record?.run ?? null,
      matched_fixture_manifest_sha256: record?.fixture_manifest_sha256 ?? null,
    });
  }
  const missing = matches.filter((entry) => !entry.would_resume && !entry.shared_duplicate);
  return {
    checked: jobs.length, would_resume: wouldResume, new_calls_required: newCalls, shared_duplicates: sharedDuplicates,
    new_estimated_max_usd: newEstimatedMax, new_pages: newPages, new_calls: newCalls,
    identity: 'request_identity = sha256(canonical phase/suite/item/arm/geometry/codec/api + wire request_sha256); fixture manifest is provenance only',
    current_fixture_manifest_sha256: planner.fixtures.manifestSha256,
    matches: jobs.length <= 12 ? matches : missing.slice(0, 12),
    resume_match_examples: matches.filter((entry) => entry.would_resume).slice(0, 3),
    omitted_resume_match_details: jobs.length <= 12 ? 0 : wouldResume - Math.min(3, wouldResume),
    omitted_new_match_details: jobs.length <= 12 ? 0 : Math.max(0, missing.length - 12),
  };
}

function rawProtocol(record) {
  if (record.protocol) return record.protocol;
  if (record.item?.startsWith('1A2-')) return '1A-v2';
  if (record.item?.startsWith('1B2-')) return '1B-v2';
  if (record.item?.startsWith('S2V2-')) return 'S2-v2';
  if (['1A', '1B', '1C', 'S1', 'S2', '2B', 'CACHE'].includes(record.suite)) return `${record.suite}-v1`;
  return null;
}

function protocolConflicts(ledger, run, jobs) {
  const conflicts = [];
  const seen = new Set();
  for (const job of jobs) {
    if (!job.protocol) continue;
    for (const record of ledger.records) {
      if (record.event !== 'completion' || record.run !== run || record.suite !== job.suite) continue;
      const existing = rawProtocol(record);
      if (existing && existing !== job.protocol) {
        const key = `${run}|${job.suite}|${existing}|${job.protocol}`;
        if (!seen.has(key)) {
          seen.add(key);
          conflicts.push({ run, suite: job.suite, existing_protocol: existing, requested_protocol: job.protocol });
        }
      }
    }
  }
  return conflicts;
}

function assertProtocolConsistency(ledger, run, jobs) {
  const conflicts = protocolConflicts(ledger, run, jobs);
  if (conflicts.length > 0) {
    const error = new Error(`[run] protocol_run_conflict: ${JSON.stringify(conflicts)}`);
    error.code = 'protocol_run_conflict';
    throw error;
  }
}

function currentFunnel(ledger, jobs, planner) {
  const selected = [...new Set(jobs.map((job) => job.comparisonGeometry).filter((geometry) => geometry && geometry !== 'T0'))].sort();
  const missing = [];
  for (const [suite, file, protocol] of [['1A', 'suite-1a-v2.json', '1A-v2'], ['1B', 'suite-1b-v2.json', '1B-v2'], ['1C', 'suite-1c.json', '1C-v1']]) {
    const expected = planner.fixtures.byName[file].questions.map((item) => item.id);
    for (const geometry of ['T0', ...selected]) {
      const arm = geometry === 'T0' ? 'Text' : 'Image';
      const actual = new Set(ledger.records.filter((record) =>
        record.event === 'completion' && record.status === 'success' && record.technical_error !== true &&
        record.phase === 'phase1' && record.model === HYDROGEN && record.effort === 'low' &&
        record.suite === suite && record.geometry === geometry && record.arm === arm &&
        (record.codec ?? 'png') === 'png' && rawProtocol(record) === protocol,
      ).map((record) => record.item));
      const ids = expected.filter((id) => !actual.has(id));
      if (ids.length > 0) missing.push({ suite, geometry, missing_count: ids.length, missing_ids: ids.slice(0, 12) });
    }
  }
  return { complete: missing.length === 0, selected_geometries: selected, missing };
}

function assertCurrentFunnel(planner, ledger, jobs) {
  const funnel = currentFunnel(ledger, jobs, planner);
  if (!funnel.complete) {
    const error = new Error(`[run] current_funnel_incomplete: missing cells=${funnel.missing.length}; first missing=${JSON.stringify(funnel.missing.slice(0, 3))}`);
    error.code = 'current_funnel_incomplete';
    throw error;
  }
}

function planSummary(planner, options, jobs, envelope, resumeAudit = null) {
  const estimates = jobs.map((job) => job.reservation);
  const ledger = new BudgetLedger();
  const conflicts = protocolConflicts(ledger, options.run, jobs);
  const funnel = ['phase2', 'neon'].includes(options.command) ? currentFunnel(ledger, jobs, planner) : null;
  const retryJobs = jobs.filter((job) => job.retryTruncated === true);
  const retryEstimatedMax = retryJobs.reduce((sum, job) => sum + job.reservation.estimated_max_usd, 0);
  const retryAdditionalMax = retryJobs.reduce((sum, job) => sum + job.reservation.estimated_max_usd - estimateRequestCost({
    model: job.model, textTokenUpperBound: job.textTokenUpperBound, imagePages: job.imagePages, maxTokens: job.previousMaxTokens,
  }).estimated_max_usd, 0);
  const summary = dryRunBudget(estimates, envelope, ledger,
    resumeAudit?.new_estimated_max_usd ?? null, resumeAudit?.new_calls ?? null, resumeAudit?.new_pages ?? null);
  const breakdownMap = new Map();
  for (const job of jobs) {
    const key = `${job.suite}/${job.geometry}/${job.arm}/${job.api}/${job.codec}${job.layout ? `/${job.layout}` : ''}`;
    const current = breakdownMap.get(key) ?? { suite: job.suite, geometry: job.geometry, arm: job.arm, api: job.api, codec: job.codec, mime: job.arm === 'Text' ? null : codecMime(job.codec), quality: job.arm === 'Text' ? null : codecQuality(job.codec), layout: job.layout, source_role: job.sourceRole, layout_provenance: job.layoutProvenance,
      factsheet_fixture_id: job.factsheet ? job.fixtureId : null,
      factsheet_fixture_sha256: job.factsheet?.provenance.fixture_sha256 ?? null,
      comparison_geometries: [], calls: 0, pages: 0, estimated_max_usd: 0 };
    current.calls++;
    current.comparison_geometries = [...new Set([...current.comparison_geometries, job.comparisonGeometry])].sort();
    current.pages += job.imagePages;
    current.estimated_max_usd += job.reservation.estimated_max_usd;
    breakdownMap.set(key, current);
  }
  for (const value of breakdownMap.values()) value.estimated_max_usd = Math.round(value.estimated_max_usd * 1e9) / 1e9;
  const warnings = [];
  if (options.command === 'cache') {
    const c3 = [...breakdownMap.values()].find((entry) => entry.layout === 'C3');
    const pagesPerCall = c3 ? c3.pages / c3.calls : 0;
    if (pagesPerCall < 2 || pagesPerCall > 3) warnings.push(`C3 fixed-canvas render is ${pagesPerCall} pages/call, not the aspirational 2-3; 57000 chars and the selected real geometry were preserved without shrinking or silent subsampling`);
    warnings.push(C3_ROLE_PROVENANCE);
  }
  return {
    command: options.command,
    mode: 'dry-run',
    live: false,
    no_network: true,
    run: options.run,
    model: jobs[0]?.model ?? null,
    effort: jobs[0]?.effort ?? null,
    apis: [...new Set(jobs.map((job) => job.api))].sort(),
    codecs: [...new Set(jobs.map((job) => job.codec))].sort(),
    suites: [...new Set(jobs.map((job) => job.suite))],
    partial: jobs.some((job) => job.partial),
    scope_limited: jobs.some((job) => job.scopeLimited),
    scope_metadata: jobs.find((job) => job.scopeMetadata)?.scopeMetadata ?? null,
    protocols: [...new Set(jobs.map((job) => job.protocol).filter(Boolean))],
    protocol_conflicts: conflicts,
    current_funnel: funnel,
    retry_truncated: {
      enabled: options.retryTruncated === true,
      changed_jobs: retryJobs.length,
      estimated_max_usd: Math.round(retryEstimatedMax * 1e9) / 1e9,
      additional_estimated_max_usd: Math.round(retryAdditionalMax * 1e9) / 1e9,
      items: retryJobs.map((job) => ({
        item: job.item.id, arm: job.arm, geometry: job.geometry, comparison_geometry: job.comparisonGeometry,
        codec: job.codec, api: job.api, previous_max_tokens: job.previousMaxTokens,
        max_tokens: job.maxTokens, estimated_max_usd: job.reservation.estimated_max_usd,
      })),
    },
    warnings,
    ...summary,
    envelopes: PHASE_ENVELOPES,
    text_upper_bound_method: 'ceil(text_codepoints/2)+128/message; images use actual page count and >=1078 tokens/page',
    breakdown: [...breakdownMap.values()],
    note: 'No API key was read and no request was sent. Full N is never silently reduced; live dispatch stops with budget_exhausted if a reservation exceeds an envelope.',
  };
}

function runPreflight() {
  const result = spawnSync(process.execPath, [join(PATHS.root, 'preflight.mjs'), 'validate'], { cwd: ROOT, stdio: 'inherit' });
  if (result.error) throw result.error;
  assert(result.status === 0, `preflight validate failed with exit ${result.status}; live dispatch refused`);
}

function runCodecPreflight() {
  const result = spawnSync(process.execPath, [join(PATHS.root, 'webp-preflight.mjs'), 'validate'], { cwd: ROOT, stdio: 'inherit' });
  if (result.error) throw result.error;
  assert(result.status === 0, `webp-preflight validate failed with exit ${result.status}; non-PNG live dispatch refused`);
}

function usageRecord(result) {
  const usage = result?.usage;
  return {
    prompt_tokens: usage?.prompt_tokens ?? null,
    cached_tokens: usage?.cached_tokens ?? null,
    cache_write_tokens: usage?.cache_write_tokens ?? null,
    completion_tokens: usage?.completion_tokens ?? null,
    reasoning_tokens: usage?.reasoning_tokens ?? null,
    reasoning_included_in_completion: usage?.reasoning_included_in_completion ?? true,
    cost: usage?.cost ?? null,
    cost_details: usage?.cost_details ?? null,
  };
}

function safeScore(item, content) {
  try {
    return scoreResponse(item, content);
  } catch (error) {
    return { expected: item.gold, got: content, score: null, exact: false, error_type: 'scoring_error', confab: false, scoring_error: String(error.message).slice(0, 300) };
  }
}

let codecPreflightCache;
function codecMappingId(job) {
  if (job.probeSource === 'real-scale') return `real-scale-${job.geometry}`;
  if (job.suite === '1A') return `1A-${job.geometry}`;
  if (job.suite === 'S2') return `S2-${job.geometry}`;
  if (job.suite === '2B') return `2B-${job.item.language}-${job.geometry}`;
  if (job.layout === 'C3') return `cache-C3-${job.geometry}`;
  return null;
}
function codecFailure(code, message) {
  const error = new Error(`[run] ${code}: ${message}`);
  error.code = code;
  throw error;
}
async function assertCodecEligible(job, prepared) {
  if (job.codec === 'png') return;
  if (job.codec === 'webp90') codecFailure('codec_not_eligible', 'q90 is never live-eligible');
  if (!codecPreflightCache) {
    const path = join(PATHS.root, 'webp-preflight.json');
    assert(existsSync(path), 'codec_preflight_missing');
    codecPreflightCache = JSON.parse(readFileSync(path, 'utf8'));
  }
  const id = codecMappingId(job);
  const record = (codecPreflightCache.corpora ?? []).find((entry) => entry.id === id && entry.codec === job.codec);
  if (record) {
    const valid = record.byte_eligible === true && (job.codec !== 'webplossless' || record.pixel_equal === true);
    if (!valid) codecFailure('codec_not_byte_eligible', `${id}/${job.codec} failed full-corpus byte/pixel eligibility`);
    job.codecEvidence = { source: 'full-corpus-preflight', id, compact: true, pixel_equal: record.pixel_equal };
    return;
  }
  // Unknown/multi-item source: verify the actual request against fresh production PNG bytes.
  const geometry = await loadGeometry(job.geometry);
  const raster = rasterizeText(job.source, geometry);
  let pngBytes = 0;
  for (const page of raster) pngBytes += (await encodePage('png', page)).bytes.length;
  if (!(prepared.imageBytesTotal < pngBytes)) codecFailure('codec_not_byte_compact', `unknown source ${job.codec} bytes=${prepared.imageBytesTotal}, PNG=${pngBytes}`);
  let pixelEqual = null;
  if (job.codec === 'webplossless') {
    pixelEqual = true;
    for (const [index, encoded] of prepared.encodedPages.entries()) {
      const decoded = await decodeImagePixels(encoded.bytes);
      const source = raster[index].pixels;
      if (decoded.width !== raster[index].width || decoded.height !== raster[index].height) pixelEqual = false;
      else {
        for (let pixel = 0; pixel < source.length; pixel++) {
          const at = pixel * 4;
          if (decoded.rgba[at] !== source[pixel] || decoded.rgba[at + 1] !== source[pixel] || decoded.rgba[at + 2] !== source[pixel] || decoded.rgba[at + 3] !== 255) {
            pixelEqual = false;
            break;
          }
        }
      }
      if (!pixelEqual) break;
    }
    if (!pixelEqual) codecFailure('codec_pixel_mismatch', 'unknown-source VP8L pixels differ from raster');
  }
  job.codecEvidence = { source: 'actual-request', compact: true, pixel_equal: pixelEqual };
}
async function prepareLivePlan(planner, options, jobs, envelope, ledger) {
  const pending = new Set();
  const estimates = [];
  let newPages = 0;
  for (const job of jobs) {
    const prepared = await materialize(job);
    if (ledger.hasSuccessful(prepared.requestIdentity) || pending.has(prepared.requestIdentity)) continue;
    if (prepared.requestJsonBytes > MAX_SERIALIZED_REQUEST_BYTES) {
      const error = new Error(`[run] request_too_large: ${prepared.requestJsonBytes} > ${MAX_SERIALIZED_REQUEST_BYTES} before dispatch`);
      error.code = 'request_too_large';
      throw error;
    }
    await assertCodecEligible(job, prepared);
    pending.add(prepared.requestIdentity);
    estimates.push(job.reservation);
    newPages += job.imagePages;
  }
  const budget = dryRunBudget(estimates, envelope, ledger, null, estimates.length, newPages);
  if (budget.envelope_exceeded || budget.soft_stop_exceeded || budget.hard_max_exceeded) {
    throw new BudgetExhausted(`whole-plan affordability failed before first paid call: envelope projected=$${budget.projected_envelope_usd}/$${budget.envelope_usd}, global projected=$${budget.projected_global_usd}/$${SOFT_STOP_USD}`, budget);
  }
  return { pending_identities: pending.size, budget };
}

async function executePlan(planner, options, jobs, envelope) {
  const ledger = new BudgetLedger({ concurrency: options.concurrency ?? 3 });
  runPreflight();
  if (options.command === 'phase2' && options.track === 'notartemonim' && jobs.some((job) => job.suite === 'S1')) {
    const smoke = ledger.records.find((record) => record.event === 'completion' && record.phase === 'smoke' && record.suite === 'system-image' && record.api === 'responses' && record.model === HYDROGEN && record.effort === 'low' && record.status === 'success' && record.technical_error !== true && record.exact_verdict === true);
    assert(smoke, 'S1 requires a prior successful exact Responses system-image smoke; Chat history is diagnostic only and no role/API fallback is allowed');
  }
  assertProtocolConsistency(ledger, options.run, jobs);
  if (jobs.some((job) => job.codec !== 'png')) runCodecPreflight();
  if (options.command === 'phase2' || options.command === 'neon') assertCurrentFunnel(planner, ledger, jobs);
  const plan = await prepareLivePlan(planner, options, jobs, envelope, ledger);
  const client = new OpenRouterClient();
  const baseline = await client.keyUsage();
  const checkpointPath = join(CHECKPOINT_DIR, `${options.run}.json`);
  const startedAt = new Date().toISOString();
  let completed = 0;
  let skipped = 0;
  const failures = [];
  const writeCheckpoint = (status, finalKeyUsage = null) => {
    const requests = ledger.records.filter((record) => record.event === 'completion' && record.run === options.run).map((record) => ({
      request_sha256: record.request_sha256, request_identity: recordRequestIdentity(record), suite: record.suite, item: record.item, geometry: record.geometry,
      comparison_geometry: record.comparison_geometry ?? record.geometry,
      arm: record.arm, api: record.api ?? 'chat', codec: record.codec ?? 'png', protocol: record.protocol ?? null, role_qualification: record.role_qualification ?? null, probe_source: record.probe_source ?? null, layout: record.layout, source_role: record.source_role ?? null,
      layout_provenance: record.layout_provenance ?? null, status: record.status, attempt: record.attempt,
      retry_truncated: record.retry_truncated === true, previous_max_tokens: record.previous_max_tokens ?? null,
    }));
    atomicJson(checkpointPath, {
      schema_version: 1, run: options.run, command: options.command, options: publicRunOptions(options),
      fixture_manifest_sha256: planner.fixtures.manifestSha256, status, partial: jobs.some((job) => job.partial),
      scope_limited: jobs.some((job) => job.scopeLimited), scope_metadata: jobs.find((job) => job.scopeMetadata)?.scopeMetadata ?? null,
      protocols: [...new Set(jobs.map((job) => job.protocol).filter(Boolean))],
      started_at: startedAt, updated_at: new Date().toISOString(), planned_calls: jobs.length,
      completed_jobs: completed, resumed_jobs: skipped, failures,
      key_usage_baseline: baseline, key_usage_checkpoint: finalKeyUsage,
      budget: ledger.snapshot(), whole_plan: plan, requests,
    });
  };
  writeCheckpoint('running');

  const executeJob = async (job) => {
    const prepared = await materialize(job);
    if (ledger.hasSuccessful(prepared.requestIdentity)) {
      skipped++;
      const record = ledger.records.findLast((entry) => entry.event === 'completion' && recordRequestIdentity(entry) === prepared.requestIdentity && entry.status === 'success' && entry.technical_error !== true);
      return { job, skipped: true, record, result: null };
    }
    const reservation = ledger.reserve({
      envelope, model: job.model, textTokenUpperBound: job.textTokenUpperBound,
      imagePages: job.imagePages, maxTokens: job.maxTokens,
    });
    let latestRecord = null;
    const started = performance.now();
    try {
      const result = await client.complete({
        model: job.model, messages: prepared.body.messages ?? prepared.body.input, effort: job.effort, maxTokens: job.maxTokens,
        sessionId: job.sessionId, fallbackEstimate: reservation.estimated_max_usd, api: job.api,
      }, {
        onAttempt: async ({ attempt, httpStatus, result: attemptResult, error }) => {
          const billedResult = error?.result ?? null;
          const resultForRecord = attemptResult ?? billedResult;
          const usage = usageRecord(resultForRecord);
          const billingStatus = error?.billingStatus ?? resultForRecord?.billing_status ?? 'ambiguous';
          const technical = error !== null;
          const scored = !technical && attemptResult ? safeScore(job.item, attemptResult.content) : null;
          const estimated = billingStatus === 'ambiguous'
            ? reservation.estimated_max_usd
            : resultForRecord?.estimated_cost_usd ?? (billingStatus === 'estimated' ? reservation.estimated_max_usd : null);
          const rawAnswer = resultForRecord?.content ?? null;
          const imageDeliveryGuard = resultForRecord?.image_delivery_guard ?? {
            image_count: prepared.imageCount, threshold_tokens_per_image: 1000,
            minimum_prompt_tokens: prepared.imageCount * 1000, actual_prompt_tokens: usage.prompt_tokens, passed: null,
          };
          latestRecord = {
            event: 'completion', timestamp: new Date().toISOString(), run: options.run,
            phase: job.phase, suite: job.suite, item: job.item.id, model: job.model, effort: job.effort, api: job.api, codec: job.codec, codec_eligibility: job.codecEvidence ?? null,
            arm: job.arm, geometry: job.geometry, comparison_geometry: job.comparisonGeometry, layout: job.layout, source_role: job.sourceRole, layout_provenance: job.layoutProvenance, track: job.track,
            protocol: job.protocol, scope_limited: job.scopeLimited, scope_metadata: job.scopeMetadata,
            role_qualification: job.roleQualification, probe_source: job.probeSource,
            retry_truncated: job.retryTruncated === true, previous_max_tokens: job.previousMaxTokens ?? null,
            envelope, partial: job.partial, attempt, http_status: httpStatus,
            request_sha256: prepared.requestSha256, request_identity: prepared.requestIdentity, fixture_manifest_sha256: planner.fixtures.manifestSha256,
            reservation, timings: {
              render_ms: prepared.renderMs, raster_ms: prepared.rasterMs, encode_ms: prepared.encodeMs,
              api_ms: resultForRecord?.latency_ms ?? error?.latencyMs ?? null,
              total_ms: prepared.renderMs + (performance.now() - started),
            },
            image_count: prepared.imageCount, image_dims: prepared.imageDims, image_delivery_guard: imageDeliveryGuard,
            image_mime: prepared.imageMime, image_quality: prepared.imageQuality,
            image_bytes: prepared.imageBytes, image_bytes_total: prepared.imageBytesTotal,
            request_json_bytes: prepared.requestJsonBytes,
            source_chars: job.sourceChars, text_token_upper_bound: job.textTokenUpperBound,
            factsheet_chars: job.factsheet?.chars ?? 0, factsheet_sha256: job.factsheet?.sha256 ?? null,
            factsheet_provenance: job.factsheet?.provenance ?? null,
            usage, billing_status: billingStatus,
            cost: { actual_usd: usage.cost, estimated_usd: estimated, currency: 'USD' },
            returned_model: resultForRecord?.returned_model ?? null, provider: resultForRecord?.provider ?? null,
            service_tier: resultForRecord?.service_tier ?? null, generation_id: resultForRecord?.generation_id ?? null,
            finish_reason: resultForRecord?.finish_reason ?? null,
            response_status: resultForRecord?.response_status ?? null, incomplete_reason: resultForRecord?.incomplete_reason ?? null,
            raw_answer: rawAnswer,
            expected: job.item.gold, got: rawAnswer, score: scored?.score ?? null,
            exact_verdict: scored?.exact ?? null, score_details: scored,
            error_type: technical ? error.code : scored?.error_type ?? null,
            technical_error: technical, error_message: technical ? error.message : null,
            confab: scored?.confab ?? false,
            cache_classification: job.phase === 'cache' && resultForRecord ? classifyCacheResult(resultForRecord.usage) : null,
            status: technical ? 'error' : 'success',
            missing_cost: resultForRecord?.missing_cost ?? false,
            cost_recovery_attempts: resultForRecord?.cost_recovery_attempts ?? 0,
          };
          ledger.append(latestRecord);
        },
      });
      completed++;
      return { job, skipped: false, result, record: latestRecord };
    } finally {
      ledger.release(reservation);
    }
  };

  const results = new Array(jobs.length);
  let firstError = null;
  const checkpointAfter = () => {
    try { writeCheckpoint(firstError ? 'failed' : 'running'); } catch (error) { firstError ??= error; }
  };
  try {
    if (options.command === 'cache' || options.command === 'smoke' || options.command === 'probe') {
      for (let index = 0; index < jobs.length; index++) {
        if (firstError) break;
        try {
          const value = await executeJob(jobs[index]);
          results[index] = value;
          if (!value.skipped && options.command === 'cache' && index < jobs.length - 1) await new Promise((resolve) => setTimeout(resolve, 5000));
        } catch (error) {
          failures.push({ item: jobs[index].item.id, code: error.code ?? error.name, message: error.message });
          firstError ??= error;
        }
        checkpointAfter();
      }
    } else {
      let cursor = 0;
      const worker = async () => {
        while (!firstError) {
          const index = cursor++;
          if (index >= jobs.length) return;
          try {
            results[index] = await executeJob(jobs[index]);
          } catch (error) {
            failures.push({ item: jobs[index].item.id, code: error.code ?? error.name, message: error.message });
            firstError ??= error;
          }
          checkpointAfter();
        }
      };
      await Promise.all(Array.from({ length: Math.min(options.concurrency ?? 3, jobs.length) }, worker));
    }
    if (!firstError && options.command === 'smoke') {
      const invalid = results.find((entry) => {
        const record = entry?.record;
        return !record || record.status !== 'success' || record.exact_verdict !== true ||
          !Number.isFinite(record.usage?.prompt_tokens) || !Number.isFinite(record.usage?.completion_tokens) ||
          !Number.isFinite(record.cost?.actual_usd) && !Number.isFinite(record.cost?.estimated_usd) ||
          !record.returned_model || record.service_tier !== 'flex' || !record.provider;
      });
      if (invalid) {
        firstError = new Error(`[run] smoke_exact_or_transport_verification_failed for ${invalid?.job?.item?.id ?? 'missing result'}; see durable ledger`);
        failures.push({ item: invalid?.job?.item?.id ?? 'unknown', code: 'smoke_verification_failed', message: firstError.message });
      }
    }
  } finally {
    let finalUsage = null;
    try { finalUsage = await client.keyUsage(); } catch (error) { firstError ??= error; }
    writeCheckpoint(firstError ? 'failed' : 'completed', finalUsage);
  }
  if (firstError) throw firstError;
  return { ledger, results, checkpointPath };
}

async function recordProbeMetric(planner, options, execution) {
  const find = (suite) => execution.results.find((entry) => entry?.job.suite === suite)?.record;
  const question = find('probe-question');
  const imageEntry = execution.results.find((entry) => entry?.job.suite === 'probe-image');
  const image = imageEntry?.record;
  const text = find('probe-text');
  assert(question && image && text, 'probe requires all three successful records');
  const vision = image.usage.prompt_tokens - question.usage.prompt_tokens;
  const textTokens = text.usage.prompt_tokens - question.usage.prompt_tokens;
  assert(Number.isFinite(vision) && vision > 0 && Number.isFinite(textTokens) && textTokens > 0, 'probe token deltas are not positive; no empirical ratio recorded');
  const pages = image.image_count;
  const sourceChars = image.source_chars;
  const probeGeometry = options.geometry ?? 'G3';
  const probeCodec = selectedCodec(options);
  const probeSource = options.source ?? 'suite-1a';
  const duplicate = execution.ledger.records.some((record) => record.event === 'probe_metric' && record.run === options.run && record.geometry === probeGeometry && (record.codec ?? 'png') === probeCodec && (record.probe_source ?? 'suite-1a') === probeSource);
  if (!duplicate) {
    execution.ledger.append({
      event: 'probe_metric', timestamp: new Date().toISOString(), run: options.run, phase: 'probe', suite: 'probe',
      model: options.model ?? HYDROGEN, effort: options.effort ?? 'low', geometry: options.geometry ?? 'G3', codec: probeCodec,
      probe_source: probeSource, role_qualification: imageEntry?.job.roleQualification ?? null,
      source_chars: sourceChars, text_tokens: textTokens, chars_per_text_token: sourceChars / textTokens,
      measured_vision_tokens: vision, image_pages: pages, measured_vision_tokens_per_page: vision / pages,
      compression_ratio: textTokens / vision, methodology: 'paired prompt_tokens deltas; 1078 is only a reservation floor, not a measured value',
    });
  }
  return { codec: probeCodec, probe_source: probeSource, role_qualification: imageEntry?.job.roleQualification ?? null, text_tokens: textTokens, vision_tokens: vision, pages, vision_tokens_per_page: vision / pages, chars_per_text_token: sourceChars / textTokens };
}

async function main() {
  const options = parseCli(process.argv.slice(2));
  if (options.help) {
    console.log(HELP);
    return;
  }
  if (options.command === 'metadata') {
    if (!options.live) {
      console.log(JSON.stringify({
        command: 'metadata', mode: 'dry-run', live: false, no_network: true, calls: 0, paid_calls: 0, pages: 0, estimated_max_usd: 0,
        models: [HYDROGEN, NEON], public_urls: ['https://openrouter.ai/api/v1/models', 'https://openrouter.ai/api/v1/models/{author}/{slug}/endpoints'],
        note: 'Use metadata --live for public unauthenticated snapshots; no API key is used for metadata.',
      }, null, 2));
      return;
    }
    runPreflight();
    const snapshot = await publicMetadataSnapshot([HYDROGEN, NEON]);
    atomicJson(METADATA_PATH, snapshot);
    console.log(JSON.stringify({ command: 'metadata', live: true, paid_calls: 0, models: snapshot.models.length, output: METADATA_PATH }, null, 2));
    return;
  }

  const fixtures = loadValidatedFixtures();
  const run = options.run ?? `${options.command}-${sha256(JSON.stringify({ ...publicRunOptions(options), fixture: fixtures.manifestSha256 })).slice(0, 16)}`;
  options.run = run;
  const planner = new Planner(fixtures, run);
  let jobs;
  let envelope;
  if (options.command === 'smoke') {
    assert(options.limit === undefined, 'smoke has three mandatory transport checks; --limit is not accepted');
    jobs = await planSmoke(planner);
    envelope = 'smoke_pilot';
  } else if (options.command === 'probe') {
    assert(options.limit === undefined, 'probe has fixed paired calls; --limit is not accepted');
    jobs = await planProbe(planner, options);
    envelope = 'smoke_pilot';
  } else if (options.command === 'phase1') {
    jobs = await planPairedPhase1(planner, options, false);
    envelope = 'phase1';
  } else if (options.command === 'phase2') {
    jobs = await planPhase2(planner, options);
    envelope = 'phase2_hydrogen';
  } else if (options.command === 'cache') {
    assert(options.limit === undefined, 'cache requires N6 per layout');
    jobs = await planCache(planner, options);
    envelope = 'cache';
  } else if (options.command === 'neon') {
    jobs = await planPairedPhase1(planner, options, true);
    envelope = 'neon';
  } else fail(`unhandled command ${options.command}`);

  if (!options.live) {
    const resumeAudit = options.auditResume ? await auditResume(planner, jobs) : null;
    console.log(JSON.stringify({ ...planSummary(planner, options, jobs, envelope, resumeAudit), resume_audit: resumeAudit }, null, 2));
    return;
  }
  const execution = await executePlan(planner, options, jobs, envelope);
  const probeMetric = options.command === 'probe' ? await recordProbeMetric(planner, options, execution) : null;
  console.log(JSON.stringify({
    command: options.command, live: true, run, planned_calls: jobs.length,
    completed: execution.results.filter((entry) => entry && !entry.skipped).length,
    resumed: execution.results.filter((entry) => entry?.skipped).length,
    budget: execution.ledger.snapshot(), checkpoint: execution.checkpointPath, probe_metric: probeMetric,
  }, null, 2));
}

try {
  await main();
} catch (error) {
  console.error(error instanceof BudgetExhausted ? error.message : error?.stack ?? error);
  process.exitCode = 1;
}
