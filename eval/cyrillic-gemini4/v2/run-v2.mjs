import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  OpenRouterClient,
  buildCompletionBody,
  imagePart,
  serializedRequestBytes,
  textPart,
} from '../openrouter-client.mjs';
import { FIXTURE_DIR } from '../fixtures.mjs';
import { MAX_SERIALIZED_REQUEST_BYTES } from '../webp.mjs';
import {
  BudgetExhausted,
  BudgetLedgerV2,
  atomicJson,
  dryRunBudgetV2,
  estimateV2RequestCost,
  loadResearchEnv,
  requestHash,
  v2LogicalJobId,
  v2RequestIdentity,
} from './budget-v2.mjs';
import {
  DENSE_GEOMETRY_IDS,
  REFLOW_NOTE_RU,
  SAMPLE_TEXT,
  SYSTEM_POINTER_PRODUCTION,
  SYSTEM_POINTER_RU,
  V2_HARD_MAX_USD,
  V2_MODELS,
  V2_OUTPUT_BUDGETS,
  V2_PATHS,
  V2_SOFT_STOP_USD,
} from './config-v2.mjs';
import {
  dereflowText,
  describeDenseGeometry,
  encodePagesParallel,
  layoutDenseText,
  loadDenseGeometry,
  normalizeForReflowComparison,
  rasterizeDenseText,
  reflowText,
} from './dense-renderer.mjs';
import { extractCompactRussianFactsheet } from './factsheet-v2.mjs';
import {
  extractNonOracleExcerpt,
  generateFixturesV2,
  loadFixtureV2,
  sha256,
  validateFixturesV2,
} from './fixtures-v2.mjs';
import { classifyCacheResult, scoreResponseV2 } from './score-v2.mjs';

const COMMANDS = [
  'preflight',
  'probe',
  'cache-v2',
  'phase1-v2',
  's1-v2',
  's2-v3',
  'techlead-v2',
  'neon-v2',
];

const V2_FIXTURE_FILES = ['manifest.json', 'suite-s2-v3.json', 'suite-2b-v2.json', 'cache-v2.json'];

const HELP = `Cyrillic Gemini 4 v2 continuation runner (dry-run by default; no network without --live)

Usage: node eval/cyrillic-gemini4/v2/run-v2.mjs <command> [options] [--live]

Commands:
  preflight        Generate/validate v2 fixtures, build dense samples (G3_ORIG, G3R, G3T, G4T),
                   verify zero-clipping/zero-drops, measure page counts, benchmark parallel PNG/VP8L ($0).
  probe            Paired text/vision token measurement on dense geometries (G3T/G3R/G4T).
  cache-v2         10-layout controlled cache matrix isolating modality, role, and session_id policy.
  phase1-v2        1A-v2 (pure & +RuFactsheet v2), 1B-v2, 1C-v1 on T0 vs dense geometries.
  s1-v2            NotArtemonim S1 (67.5KB policy) via production SYSTEM_POINTER + user-role PNGs.
  s2-v3            NotArtemonim harder S2-v3 (distributed facts, distractors, balanced verdicts).
  techlead-v2      TechleadBot harder 2B-v2 (multi-section coding, varied lines, Hydrogen medium).
  neon-v2          Targeted Neon xhigh check on visual_code traps, hard 1B, and 2B-v2 subset.

Options:
  --geometries LIST        Comma-separated from ${DENSE_GEOMETRY_IDS.join(',')} (default G3T).
  --geometry ID            Single geometry for probe/cache-v2/s1-v2/techlead-v2/neon-v2 (default G3T).
  --codec png|webplossless Image codec (default png).
  --suites LIST            Subset of suites for phase1-v2 (1A,1B,1C).
  --layouts LIST           Subset of cache-v2 layouts.
  --arms LIST              Subset of arms for s1-v2 / s2-v3 / techlead-v2.
  --series N               Replication series integer >= 1 (cache-v2 supports 1 or 2).
  --interval-ms N          Delay between sequential cache-v2 calls within a layout (default 5000).
  --concurrency N          In-flight worker count 1..8 (default 3).
  --limit N                Item limit for phase1-v2 / s1-v2 / s2-v3 / techlead-v2 (rejected for cache-v2/neon-v2/probe).
  --run ID                 Stable resume identifier (default excludes --live/--retry-truncated).
  --retry-truncated        Retry known truncated techlead-v2 jobs at 8192 max_tokens.
  --allow-key-alias        Explicitly authorize OPENROUTER_KEY fallback when OPENROUTER_TOOLS_API_KEY is unset.
  --live                   Execute real OpenRouter API calls.
  --help                   Show help without reading credentials.

V2 ledger: eval/cyrillic-gemini4/results/raw-v2.jsonl (v1 raw.jsonl remains untouched).
V2 budget cap: hard max $${V2_HARD_MAX_USD.toFixed(2)}, soft stop $${V2_SOFT_STOP_USD.toFixed(2)}.
`;

function fail(message, code = 'run_v2_error') {
  const error = new Error(`[run-v2] ${message}`);
  error.code = code;
  throw error;
}

function assert(condition, message, code = 'run_v2_error') {
  if (!condition) fail(message, code);
}

function readV1Fixture(file) {
  const path = join(FIXTURE_DIR, file);
  assert(existsSync(path), `missing v1 fixture ${path}`);
  return JSON.parse(readFileSync(path, 'utf8'));
}

function parseCli(argv) {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) return { help: true };
  const command = argv[0];
  assert(COMMANDS.includes(command), `unknown command ${command}; use --help`);
  const options = {
    command,
    live: false,
    allowKeyAlias: false,
    retryTruncated: false,
    series: 1,
    intervalMs: 5000,
    codec: 'png',
    concurrency: 3,
  };
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    assert(arg.startsWith('--'), `unexpected positional arg ${arg}`);
    if (arg === '--live') { options.live = true; continue; }
    if (arg === '--retry-truncated') { options.retryTruncated = true; continue; }
    if (arg === '--allow-key-alias') { options.allowKeyAlias = true; continue; }
    const eq = arg.indexOf('=');
    const key = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
    const value = eq >= 0 ? arg.slice(eq + 1) : argv[++i];
    assert(value !== undefined && !value.startsWith('--'), `missing value for --${key}`);
    const allowed = ['geometries', 'geometry', 'codec', 'suites', 'layouts', 'arms', 'series', 'interval-ms', 'concurrency', 'limit', 'run'];
    assert(allowed.includes(key), `unknown option --${key}`);
    options[key === 'interval-ms' ? 'intervalMs' : key] = value;
  }
  options.series = Number(options.series);
  assert(Number.isInteger(options.series) && options.series >= 1, '--series must be an integer >= 1');
  if (command === 'cache-v2') {
    assert(options.series === 1 || options.series === 2, 'cache-v2 supports only --series 1 or 2 (no silent prefix reuse)');
    assert(options.limit === undefined, '--limit is forbidden on cache-v2 (indivisible 6-call cache series)');
  }
  if (command === 'neon-v2' || command === 'probe') {
    assert(options.limit === undefined, `--limit is forbidden on ${command}`);
  }
  options.intervalMs = Number(options.intervalMs);
  assert(Number.isInteger(options.intervalMs) && options.intervalMs >= 0 && options.intervalMs <= 60000, '--interval-ms must be 0..60000');
  options.concurrency = Number(options.concurrency);
  assert(Number.isInteger(options.concurrency) && options.concurrency >= 1 && options.concurrency <= 8, '--concurrency must be 1..8');
  if (options.limit !== undefined) {
    options.limit = Number(options.limit);
    assert(Number.isInteger(options.limit) && options.limit >= 1, '--limit must be >= 1');
  }
  assert(['png', 'webplossless'].includes(options.codec), '--codec accepts png or webplossless');
  if (options.run !== undefined) assert(/^[A-Za-z0-9._-]{1,100}$/.test(options.run), '--run must be a safe identifier');
  return options;
}

function stableRunId(options) {
  if (options.run) return options.run;
  const spec = {
    command: options.command,
    geometries: options.geometries ?? null,
    geometry: options.geometry ?? null,
    codec: options.codec,
    suites: options.suites ?? null,
    layouts: options.layouts ?? null,
    arms: options.arms ?? null,
    series: options.series,
    intervalMs: options.command === 'cache-v2' ? options.intervalMs : null,
    limit: options.limit ?? null,
  };
  return `${options.command}-s${options.series}-${sha256(JSON.stringify(spec)).slice(0, 10)}`;
}

function parseList(value, allowed, fallback) {
  if (!value) return fallback;
  const list = String(value).split(',').filter(Boolean);
  assert(list.length > 0 && new Set(list).size === list.length && list.every((x) => allowed.includes(x)), `invalid list ${value}; allowed ${allowed.join(',')}`);
  return list;
}

function safeScoreV2(item, content) {
  try {
    return scoreResponseV2(item, content);
  } catch (error) {
    return {
      expected: item.gold,
      got: content,
      score: null,
      exact: false,
      strict_exact: false,
      semantic_correct: false,
      format_valid: false,
      confab: false,
      error_type: 'scoring_error',
      scoring_error: String(error?.message ?? error).slice(0, 300),
    };
  }
}

async function runPreflight() {
  mkdirSync(V2_PATHS.samples, { recursive: true });
  // * Regenerate v2 fixtures whenever manifest OR any required fixture JSON file is missing.
  const allPresent = V2_FIXTURE_FILES.every((f) => existsSync(join(V2_PATHS.fixtures, f)));
  if (!allPresent) {
    generateFixturesV2({ compileSyntax: true });
  } else {
    validateFixturesV2({ compileSyntax: false });
  }

  const s1 = readV1Fixture('suite-s1.json');
  const s1a = readV1Fixture('suite-1a-v2.json');
  const s2v2 = readV1Fixture('suite-s2-v2.json');
  const realScale = readV1Fixture('real-scale-v1.json');
  const s2v3 = loadFixtureV2('suite-s2-v3.json');
  const tb2 = loadFixtureV2('suite-2b-v2.json');
  const cache2 = loadFixtureV2('cache-v2.json');

  const corpora = [
    { id: '1A-v2', text: s1a.corpus },
    { id: 'S1-policy', text: s1.static_context },
    { id: 'S2-v2', text: s2v2.corpus },
    { id: 'S2-v3', text: s2v3.corpus },
    { id: '2B-v2-item1', text: tb2.items[0].source },
    { id: 'CACHE-v2', text: cache2.series['1'].prefix },
    { id: 'real-scale', text: realScale.static_context },
  ];

  for (const c of corpora) {
    const rf = reflowText(c.text);
    const restored = dereflowText(rf.text);
    assert(restored === normalizeForReflowComparison(c.text), `reflow round-trip mismatch on ${c.id}`);
  }

  const geometryReports = [];
  for (const id of DENSE_GEOMETRY_IDS) {
    const geom = await loadDenseGeometry(id);
    const samplePages = rasterizeDenseText(SAMPLE_TEXT, geom);
    assert(samplePages.length === 1 && samplePages[0].droppedChars === 0, `${id} sample failed single-page/zero-drop check`);
    const encodedSample = (await encodePagesParallel('png', samplePages, 1))[0];
    writeFileSync(join(V2_PATHS.samples, `sample_${id}.png`), encodedSample.bytes);

    const corpusStats = {};
    for (const c of corpora) {
      const pages = rasterizeDenseText(c.text, geom);
      assert(pages.every((p) => p.droppedChars === 0), `${id} dropped chars on ${c.id}`);
      corpusStats[c.id] = {
        pages: pages.length,
        source_chars: Array.from(c.text).length,
        est_vision_tokens: pages.length * 1080,
      };
    }

    let tb2PagesSum = 0;
    let tb2Min = Infinity;
    let tb2Max = 0;
    for (const item of tb2.items) {
      const pCount = layoutDenseText(item.source, geom).pagesCount;
      tb2PagesSum += pCount;
      if (pCount < tb2Min) tb2Min = pCount;
      if (pCount > tb2Max) tb2Max = pCount;
    }
    corpusStats['2B-v2-all25'] = { total_pages: tb2PagesSum, min_pages: tb2Min, max_pages: tb2Max };

    let encodeBench = null;
    if (id === 'G3T' || id === 'G3R') {
      const s2Raster = rasterizeDenseText(s2v3.corpus, geom);
      const tPng0 = performance.now();
      const pngEnc = await encodePagesParallel('png', s2Raster, 4);
      const pngMs = performance.now() - tPng0;

      const tWebpSeq0 = performance.now();
      const webpSeq = await encodePagesParallel('webplossless', s2Raster, 1);
      const webpSeqMs = performance.now() - tWebpSeq0;

      const tWebpPar0 = performance.now();
      const webpPar = await encodePagesParallel('webplossless', s2Raster, 4);
      const webpParMs = performance.now() - tWebpPar0;

      encodeBench = {
        corpus: 'S2-v3',
        pages: s2Raster.length,
        png_parallel_ms: Math.round(pngMs * 10) / 10,
        png_bytes: pngEnc.reduce((s, p) => s + p.bytes.length, 0),
        vp8l_seq_ms: Math.round(webpSeqMs * 10) / 10,
        vp8l_parallel_ms: Math.round(webpParMs * 10) / 10,
        vp8l_bytes: webpPar.reduce((s, p) => s + p.bytes.length, 0),
        vp8l_byte_identical_seq_vs_par: webpSeq.every((p, idx) => p.bytes.equals(webpPar[idx].bytes)),
      };
    }

    geometryReports.push({
      ...describeDenseGeometry(geom),
      sample_png_bytes: encodedSample.bytes.length,
      corpora: corpusStats,
      encode_bench: encodeBench,
    });
  }

  const factsheetAudit = {
    '1A-v2': extractCompactRussianFactsheet(s1a.corpus, { fixtureId: 'suite-1a-v2' }).provenance,
    'S2-v3': extractCompactRussianFactsheet(s2v3.corpus, { fixtureId: 'suite-s2-v3' }).provenance,
    '2B-v2-item1': extractCompactRussianFactsheet(tb2.items[0].source, { fixtureId: 'suite-2b-v2' }).provenance,
  };

  const report = {
    schema_version: 2,
    generated_at: new Date().toISOString(),
    geometries: geometryReports,
    factsheet_v2_audit: factsheetAudit,
  };
  atomicJson(V2_PATHS.preflight, report);
  console.log(JSON.stringify(report, null, 2));
}

const encodedCorpusCache = new Map();

function getEncodedPages(source, geometryId, codec) {
  const key = `${geometryId}:${codec}:${sha256(source)}`;
  if (encodedCorpusCache.has(key)) {
    return encodedCorpusCache.get(key).then((entry) => ({ ...entry, cacheHit: true }));
  }
  const promise = (async () => {
    const geom = await loadDenseGeometry(geometryId);
    const t0 = performance.now();
    const raster = rasterizeDenseText(source, geom);
    const rasterMs = performance.now() - t0;
    const t1 = performance.now();
    const encoded = await encodePagesParallel(codec, raster, 4);
    const encodeMs = performance.now() - t1;
    return {
      encoded,
      rasterMs,
      encodeMs,
      coldRenderMs: rasterMs + encodeMs,
      pagesCount: encoded.length,
    };
  })();
  encodedCorpusCache.set(key, promise);
  return promise.then((entry) => ({ ...entry, cacheHit: false }));
}

async function makeJob({
  run,
  phase,
  suite,
  protocol,
  item,
  model,
  effort,
  arm,
  geometry,
  codec = 'png',
  source = null,
  question,
  maxTokens,
  envelope,
  layout = null,
  series = 1,
  region = null,
  systemText = null,
  systemMessageExtras = null,
  fixedAnchor = false,
  sourceInSystem = false,
  sessionId = null,
  factsheetEnabled = false,
  factsheetExcludeCategories = [],
  includeReflowNote = true,
  fixtureId = null,
}) {
  const isImage = arm.startsWith('Image');
  let pagesCount = 0;
  if (isImage) {
    const geom = await loadDenseGeometry(geometry);
    pagesCount = layoutDenseText(source, geom).pagesCount;
  }
  const factsheet = factsheetEnabled
    ? extractCompactRussianFactsheet(source, { fixtureId, excludeCategories: factsheetExcludeCategories })
    : null;
  let textCodepoints = Array.from(question).length + (systemText ? Array.from(systemText).length : 0);
  if (!isImage && source) textCodepoints += Array.from(source).length;
  if (factsheet) textCodepoints += factsheet.chars;
  if (isImage && includeReflowNote && geometry !== 'G3_ORIG') textCodepoints += Array.from(REFLOW_NOTE_RU).length + 32;
  if (fixedAnchor) textCodepoints += 64;

  const messageCount = (systemText || sourceInSystem ? 1 : 0) + (fixedAnchor ? 3 : 1);
  const reservation = estimateV2RequestCost({
    model,
    textCodepoints,
    messageCount,
    imagePages: pagesCount,
    maxTokens,
  });

  const resolvedCodec = isImage ? codec : 'png';
  const logicalJobId = v2LogicalJobId({
    run,
    phase,
    suite,
    item: item.id,
    arm,
    geometry,
    codec: resolvedCodec,
    api: 'chat',
    series,
  });

  return {
    run,
    phase,
    suite,
    protocol,
    item,
    model,
    effort,
    arm,
    geometry,
    codec: resolvedCodec,
    source,
    question,
    maxTokens,
    envelope,
    layout,
    series,
    region: region ?? item.region ?? null,
    systemText,
    systemMessageExtras,
    fixedAnchor,
    sourceInSystem,
    sessionId,
    factsheet,
    includeReflowNote,
    fixtureId,
    imagePages: pagesCount,
    sourceChars: source ? Array.from(source).length : 0,
    textCodepoints,
    messageCount,
    logicalJobId,
    reservation,
  };
}

async function materializeJob(job) {
  const isImage = job.arm.startsWith('Image');
  const prepStart = performance.now();
  let pages = [];
  let rasterMs = 0;
  let encodeMs = 0;
  let coldRenderMs = 0;
  let cacheHit = false;

  if (isImage) {
    const rendered = await getEncodedPages(job.source, job.geometry, job.codec);
    pages = rendered.encoded;
    rasterMs = rendered.rasterMs;
    encodeMs = rendered.encodeMs;
    coldRenderMs = rendered.coldRenderMs;
    cacheHit = rendered.cacheHit;
    assert(pages.length === job.imagePages, `${job.item.id} page count drift`);
  }

  const images = pages.map((p) => imagePart(p));
  const messages = [];
  const geomReflowNote = isImage && job.includeReflowNote && job.geometry !== 'G3_ORIG' ? `${REFLOW_NOTE_RU}\n` : '';

  if (job.sourceInSystem) {
    messages.push({
      role: 'system',
      content: job.source,
      ...(job.systemMessageExtras ?? {}),
    });
    if (job.fixedAnchor) {
      messages.push({ role: 'user', content: 'Context anchor' }, { role: 'assistant', content: 'Ready' });
    }
    messages.push({ role: 'user', content: job.question });
  } else if (job.fixedAnchor) {
    if (job.systemText) {
      messages.push({ role: 'system', content: job.systemText });
    }
    if (isImage) {
      const prefixParts = [...images];
      if (job.factsheet) prefixParts.push(textPart(job.factsheet.text));
      prefixParts.push(textPart(`${geomReflowNote}Зафиксируй контекст со страниц изображений и ответь Ready.`));
      messages.push({ role: 'user', content: prefixParts });
    } else {
      messages.push({ role: 'user', content: `${job.source}\n\nЗафиксируй контекст и ответь Ready.` });
    }
    messages.push({ role: 'assistant', content: 'Ready' });
    messages.push({ role: 'user', content: job.question });
  } else {
    if (job.systemText) {
      messages.push({ role: 'system', content: job.systemText });
    }
    if (job.source === null) {
      messages.push({ role: 'user', content: job.question });
    } else if (!isImage) {
      messages.push({ role: 'user', content: `${job.source}\n\n${job.question}` });
    } else {
      const content = [...images];
      if (job.factsheet) content.push(textPart(job.factsheet.text));
      content.push(textPart(`${geomReflowNote}${job.question}`));
      messages.push({ role: 'user', content });
    }
  }

  const body = buildCompletionBody({
    model: job.model,
    messages,
    effort: job.effort,
    maxTokens: job.maxTokens,
    sessionId: job.sessionId,
  });
  const wireSha = requestHash(body);
  const requestJsonBytes = serializedRequestBytes(body);
  const actualPrepMs = performance.now() - prepStart;
  assert(requestJsonBytes <= MAX_SERIALIZED_REQUEST_BYTES, `request exceeds 30MB guard (${requestJsonBytes})`);

  return {
    body,
    wireSha,
    identity: v2RequestIdentity({ ...job, item: job.item.id }, wireSha),
    requestJsonBytes,
    coldRenderMs,
    actualPrepMs,
    rasterMs,
    encodeMs,
    renderCacheHit: cacheHit,
    imageCount: pages.length,
    imageDims: pages.map((p) => ({ width: p.width, height: p.height })),
    imageBytes: pages.map((p) => p.bytes.length),
    imageBytesTotal: pages.reduce((s, p) => s + p.bytes.length, 0),
  };
}

async function planProbeV2(options, run) {
  const geom = options.geometry ?? 'G3T';
  assert(DENSE_GEOMETRY_IDS.includes(geom), `invalid geometry ${geom}`);
  const s1a = readV1Fixture('suite-1a-v2.json');
  const s2v3 = loadFixtureV2('suite-s2-v3.json');
  const tb2 = loadFixtureV2('suite-2b-v2.json');
  const realScale = readV1Fixture('real-scale-v1.json');

  const pairs = [
    { label: '1A-v2', source: s1a.corpus, item: s1a.questions[0] },
    { label: 'S2-v3', source: s2v3.corpus, item: s2v3.questions[0] },
    { label: '2B-v2', source: tb2.items[0].source, item: tb2.items[0] },
    {
      label: 'real-scale',
      source: realScale.static_context,
      item: { id: 'PROBE-RS', kind: 'exact', gold: 'REAL_SCALE_OK', question: 'Ответь ровно REAL_SCALE_OK.' },
    },
  ];
  const jobs = [];
  for (const p of pairs) {
    const common = {
      run,
      phase: 'probe_v2',
      protocol: 'probe-v2',
      model: V2_MODELS.hydrogen,
      effort: 'low',
      maxTokens: V2_OUTPUT_BUDGETS.probe,
      envelope: 'smoke_probe',
      series: options.series,
      includeReflowNote: false,
    };
    jobs.push(await makeJob({ ...common, suite: `probe-${p.label}-Q`, item: { ...p.item, id: `P2-${p.label}-${geom}-Q` }, arm: 'Text', geometry: 'T0', source: null, question: p.item.question }));
    jobs.push(await makeJob({ ...common, suite: `probe-${p.label}-T`, item: { ...p.item, id: `P2-${p.label}-${geom}-T` }, arm: 'Text', geometry: 'T0', source: p.source, question: p.item.question }));
    jobs.push(await makeJob({ ...common, suite: `probe-${p.label}-I`, item: { ...p.item, id: `P2-${p.label}-${geom}-I` }, arm: 'Image', geometry: geom, codec: options.codec, source: p.source, question: p.item.question }));
  }
  return jobs;
}

async function planCacheV2(options, run) {
  const geom = options.geometry ?? 'G3T';
  assert(DENSE_GEOMETRY_IDS.includes(geom), `invalid geometry ${geom}`);
  const fixture = loadFixtureV2('cache-v2.json');
  const data = fixture.series[String(options.series)];
  assert(data, `cache-v2 missing series ${options.series}`);
  const allLayouts = [
    'T-C0',
    'T-C2-nosess',
    'T-C2-shared',
    'T-C2-unique',
    'T-U2-nosess',
    'T-U2-shared',
    'T-U2-unique',
    'I-U2-nosess',
    'I-U2-shared',
    'I-U2-unique',
  ];
  const selected = parseList(options.layouts, allLayouts, allLayouts);
  const jobs = [];

  for (const layout of selected) {
    const nonce = `CACHE_V2_NONCE=${sha256(`${run}:${options.series}:${layout}`).slice(0, 32)}`;
    const source = `${nonce}\n${data.prefix}`;
    const sharedSession = `cv2-shared-${sha256(`${run}:${options.series}:${layout}`).slice(0, 20)}`;
    const isImage = layout.startsWith('I-');
    const inSystem = layout.startsWith('T-C');
    const fixedAnchor = layout !== 'T-C0';

    for (let i = 0; i < data.questions.length; i++) {
      const q = data.questions[i];
      let sessionId = null;
      if (layout === 'T-C0' || layout.endsWith('-unique')) {
        sessionId = `cv2-uniq-${sha256(`${run}:${options.series}:${layout}:${i}`).slice(0, 20)}`;
      } else if (layout.endsWith('-shared')) {
        sessionId = sharedSession;
      }

      jobs.push(
        await makeJob({
          run,
          phase: 'cache_v2',
          suite: 'CACHE-v2',
          protocol: 'CACHE-v2',
          item: { ...q, id: `${layout}-${q.id}` },
          model: V2_MODELS.hydrogen,
          effort: 'low',
          arm: isImage ? `Image-${geom}` : 'Text',
          geometry: isImage ? geom : 'T0',
          codec: options.codec,
          source,
          question: q.question,
          maxTokens: V2_OUTPUT_BUDGETS.cache,
          envelope: 'cache_v2',
          layout,
          series: options.series,
          systemText: !inSystem ? 'Отвечай кратко и строго по переданному документу.' : null,
          systemMessageExtras: layout === 'T-C0' ? { prompt_cache_breakpoint: { mode: 'explicit' } } : null,
          fixedAnchor,
          sourceInSystem: inSystem,
          sessionId,
        }),
      );
    }
  }
  return jobs;
}

async function planPhase1V2(options, run) {
  const geometries = parseList(options.geometries, DENSE_GEOMETRY_IDS, ['G3T', 'G3R']);
  const suites = parseList(options.suites, ['1A', '1B', '1C'], ['1A', '1B', '1C']);
  const jobs = [];

  for (const suite of suites) {
    const file = suite === '1A' ? 'suite-1a-v2.json' : suite === '1B' ? 'suite-1b-v2.json' : 'suite-1c.json';
    const fixture = readV1Fixture(file);
    const items = options.limit ? fixture.questions.slice(0, options.limit) : fixture.questions;

    for (const item of items) {
      const common = {
        run,
        phase: 'phase1_v2',
        suite,
        protocol: fixture.protocol,
        item,
        model: V2_MODELS.hydrogen,
        effort: 'low',
        source: fixture.corpus,
        question: item.question,
        maxTokens: V2_OUTPUT_BUDGETS.phase1_low,
        envelope: 'phase1_v2',
        series: options.series,
        fixtureId: fixture.fixture_id,
      };
      jobs.push(await makeJob({ ...common, arm: 'Text', geometry: 'T0' }));
      for (const geom of geometries) {
        jobs.push(await makeJob({ ...common, arm: 'Image', geometry: geom, codec: options.codec }));
        if (suite === '1A') {
          jobs.push(await makeJob({ ...common, arm: 'Image+RuFactsheetV2', geometry: geom, codec: options.codec, factsheetEnabled: true }));
        }
      }
    }
  }
  return jobs;
}

async function planS1V2(options, run) {
  const geom = options.geometry ?? 'G3T';
  assert(DENSE_GEOMETRY_IDS.includes(geom), `invalid geometry ${geom}`);
  const fixture = readV1Fixture('suite-s1.json');
  const items = options.limit ? fixture.scenarios.slice(0, options.limit) : fixture.scenarios;
  const allArms = ['Text-cold', 'Text-C2', 'Image-prod-pointer', 'Image-ru-pointer'];
  const selectedArms = parseList(options.arms, allArms, ['Text-cold', 'Text-C2', 'Image-prod-pointer']);
  const sharedTextSession = `s1-text-${sha256(`${run}:${options.series}`).slice(0, 16)}`;
  const sharedImgSession = `s1-img-${sha256(`${run}:${options.series}:${geom}`).slice(0, 16)}`;
  const jobs = [];

  for (const item of items) {
    const common = {
      run,
      phase: 's1_v2',
      suite: 'S1',
      protocol: 'S1-v2-prod-pointer',
      item,
      model: V2_MODELS.hydrogen,
      effort: 'low',
      source: fixture.static_context,
      question: item.recent_user,
      maxTokens: V2_OUTPUT_BUDGETS.s1,
      envelope: 's1_v2',
      series: options.series,
      fixtureId: fixture.fixture_id,
    };
    for (const arm of selectedArms) {
      if (arm === 'Text-cold') {
        jobs.push(
          await makeJob({
            ...common,
            arm: 'Text-cold',
            geometry: 'T0',
            sourceInSystem: true,
            fixedAnchor: false,
            sessionId: `s1-cold-${sha256(`${run}:${options.series}:${item.id}`).slice(0, 16)}`,
          }),
        );
      } else if (arm === 'Text-C2') {
        jobs.push(
          await makeJob({
            ...common,
            arm: 'Text-C2',
            geometry: 'T0',
            sourceInSystem: true,
            fixedAnchor: true,
            sessionId: sharedTextSession,
          }),
        );
      } else if (arm === 'Image-prod-pointer') {
        jobs.push(
          await makeJob({
            ...common,
            arm: 'Image-prod-pointer',
            geometry: geom,
            codec: options.codec,
            systemText: SYSTEM_POINTER_PRODUCTION,
            fixedAnchor: true,
            sourceInSystem: false,
            sessionId: sharedImgSession,
          }),
        );
      } else if (arm === 'Image-ru-pointer') {
        jobs.push(
          await makeJob({
            ...common,
            arm: 'Image-ru-pointer',
            geometry: geom,
            codec: options.codec,
            systemText: SYSTEM_POINTER_RU,
            fixedAnchor: true,
            sourceInSystem: false,
            sessionId: `${sharedImgSession}-ru`,
          }),
        );
      }
    }
  }
  return jobs;
}

async function planS2V3(options, run) {
  const fixture = loadFixtureV2('suite-s2-v3.json');
  const items = options.limit ? fixture.questions.slice(0, options.limit) : fixture.questions;
  const allArms = [
    'Text-cold',
    'Text-C2',
    'Text-U2-anchor',
    'Image-G3_ORIG',
    'Image-G3R',
    'Image-G3T',
    'Image-G3T+FS',
    'Image-G3T-anchor',
  ];
  const selectedArms = parseList(
    options.arms,
    allArms,
    ['Text-cold', 'Text-C2', 'Text-U2-anchor', 'Image-G3_ORIG', 'Image-G3R', 'Image-G3T', 'Image-G3T-anchor'],
  );
  const sharedTextC2Session = `s2v3-c2-${sha256(`${run}:${options.series}`).slice(0, 16)}`;
  const sharedTextU2Session = `s2v3-u2-${sha256(`${run}:${options.series}`).slice(0, 16)}`;
  const sharedImgSession = `s2v3-img-${sha256(`${run}:${options.series}`).slice(0, 16)}`;
  const jobs = [];

  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx];
    const rotated = selectedArms.map((_, offset) => selectedArms[(idx + offset) % selectedArms.length]);
    for (const arm of rotated) {
      const common = {
        run,
        phase: 's2_v3',
        suite: 'S2-v3',
        protocol: 'S2-v3',
        item,
        model: V2_MODELS.hydrogen,
        effort: 'low',
        source: fixture.corpus,
        question: item.question,
        maxTokens: V2_OUTPUT_BUDGETS.s2,
        envelope: options.series > 1 ? 'replication' : 's2_v3',
        series: options.series,
        fixtureId: fixture.fixture_id,
      };
      if (arm === 'Text-cold') {
        jobs.push(await makeJob({ ...common, arm: 'Text-cold', geometry: 'T0', sessionId: `s2-cold-${sha256(`${run}:${options.series}:${item.id}`).slice(0, 16)}` }));
      } else if (arm === 'Text-C2') {
        jobs.push(await makeJob({ ...common, arm: 'Text-C2', geometry: 'T0', sourceInSystem: true, fixedAnchor: true, sessionId: sharedTextC2Session }));
      } else if (arm === 'Text-U2-anchor') {
        jobs.push(await makeJob({ ...common, arm: 'Text-U2-anchor', geometry: 'T0', systemText: 'Отвечай строго по переданному справочнику.', fixedAnchor: true, sessionId: sharedTextU2Session }));
      } else if (arm === 'Image-G3_ORIG') {
        jobs.push(await makeJob({ ...common, arm: 'Image-G3_ORIG', geometry: 'G3_ORIG', codec: options.codec }));
      } else if (arm === 'Image-G3R') {
        jobs.push(await makeJob({ ...common, arm: 'Image-G3R', geometry: 'G3R', codec: options.codec }));
      } else if (arm === 'Image-G3T') {
        jobs.push(await makeJob({ ...common, arm: 'Image-G3T', geometry: 'G3T', codec: options.codec }));
      } else if (arm === 'Image-G3T+FS') {
        jobs.push(await makeJob({ ...common, arm: 'Image-G3T+FS', geometry: 'G3T', codec: options.codec, factsheetEnabled: true }));
      } else if (arm === 'Image-G3T-anchor') {
        jobs.push(await makeJob({ ...common, arm: 'Image-G3T-anchor', geometry: 'G3T', codec: options.codec, systemText: 'Отвечай строго по справочнику со страниц изображений.', fixedAnchor: true, sessionId: sharedImgSession }));
      }
    }
  }
  return jobs;
}

async function planTechleadV2(options, run) {
  const fixture = loadFixtureV2('suite-2b-v2.json');
  const items = options.limit ? fixture.items.slice(0, options.limit) : fixture.items;
  const geom = options.geometry ?? 'G3T';
  assert(DENSE_GEOMETRY_IDS.includes(geom), `invalid geometry ${geom}`);
  const allArms = ['Text-full', 'Text-excerpt', 'Image-dense', 'Image-dense+FS'];
  const selectedArms = parseList(options.arms, allArms, ['Text-full', 'Text-excerpt', 'Image-dense']);
  const ledger = new BudgetLedgerV2();
  const jobs = [];

  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx];
    const rotated = selectedArms.map((_, offset) => selectedArms[(idx + offset) % selectedArms.length]);
    for (const arm of rotated) {
      let maxTokens = V2_OUTPUT_BUDGETS.techlead_medium;
      if (options.retryTruncated) {
        const armGeom = arm.startsWith('Image') ? geom : 'T0';
        const armCodec = arm.startsWith('Image') ? options.codec : 'png';
        const hadTrunc = ledger.records.some(
          (r) =>
            r.event === 'completion' &&
            r.run === run &&
            r.suite === '2B-v2' &&
            r.item === item.id &&
            r.arm === arm &&
            r.geometry === armGeom &&
            (r.codec ?? 'png') === armCodec &&
            (r.series ?? 1) === options.series &&
            r.technical_error === true &&
            r.error_type === 'truncated',
        );
        if (hadTrunc) maxTokens = V2_OUTPUT_BUDGETS.techlead_retry_max;
      }
      const common = {
        run,
        phase: 'techlead_2b_v2',
        suite: '2B-v2',
        protocol: '2B-v2',
        item,
        model: V2_MODELS.hydrogen,
        effort: 'medium',
        question: item.question,
        maxTokens,
        envelope: options.series > 1 ? 'replication' : 'techlead_2b_v2',
        series: options.series,
        fixtureId: fixture.fixture_id,
      };
      if (arm === 'Text-full') {
        jobs.push(await makeJob({ ...common, arm: 'Text-full', geometry: 'T0', source: item.source }));
      } else if (arm === 'Text-excerpt') {
        jobs.push(await makeJob({ ...common, arm: 'Text-excerpt', geometry: 'T0', source: extractNonOracleExcerpt(item.source) }));
      } else if (arm === 'Image-dense') {
        jobs.push(await makeJob({ ...common, arm: 'Image-dense', geometry: geom, codec: options.codec, source: item.source }));
      } else if (arm === 'Image-dense+FS') {
        jobs.push(await makeJob({ ...common, arm: 'Image-dense+FS', geometry: geom, codec: options.codec, source: item.source, factsheetEnabled: true }));
      }
    }
  }
  return jobs;
}

async function planNeonV2(options, run) {
  const geom = options.geometry ?? 'G3T';
  assert(DENSE_GEOMETRY_IDS.includes(geom), `invalid geometry ${geom}`);
  const s1a = readV1Fixture('suite-1a-v2.json');
  const s1b = readV1Fixture('suite-1b-v2.json');
  const tb2 = loadFixtureV2('suite-2b-v2.json');

  const visualItems = s1a.questions.filter((q) => q.field === 'visual_code');
  const hard1bIds = ['1B2-003', '1B2-014', '1B2-026', '1B2-028'];
  const hard1b = s1b.questions.filter((q) => hard1bIds.includes(q.id));
  const hard2b = tb2.items.slice(0, 3);

  const jobs = [];
  const common = {
    run,
    phase: 'neon_targeted',
    model: V2_MODELS.neon,
    effort: 'xhigh',
    maxTokens: V2_OUTPUT_BUDGETS.neon_xhigh,
    envelope: 'neon_targeted',
    series: options.series,
  };

  for (const item of visualItems) {
    jobs.push(await makeJob({ ...common, suite: '1A', protocol: '1A-v2', item, arm: 'Text', geometry: 'T0', source: s1a.corpus, question: item.question, fixtureId: 'suite-1a-v2' }));
    jobs.push(await makeJob({ ...common, suite: '1A', protocol: '1A-v2', item, arm: 'Image', geometry: geom, codec: options.codec, source: s1a.corpus, question: item.question, fixtureId: 'suite-1a-v2' }));
    jobs.push(await makeJob({ ...common, suite: '1A', protocol: '1A-v2', item, arm: 'Image+RuFactsheetV2', geometry: geom, codec: options.codec, source: s1a.corpus, question: item.question, factsheetEnabled: true, fixtureId: 'suite-1a-v2' }));
  }
  for (const item of hard1b) {
    jobs.push(await makeJob({ ...common, suite: '1B', protocol: '1B-v2', item, arm: 'Text', geometry: 'T0', source: s1b.corpus, question: item.question, fixtureId: 'suite-1b-v2' }));
    jobs.push(await makeJob({ ...common, suite: '1B', protocol: '1B-v2', item, arm: 'Image', geometry: geom, codec: options.codec, source: s1b.corpus, question: item.question, fixtureId: 'suite-1b-v2' }));
  }
  for (const item of hard2b) {
    jobs.push(await makeJob({ ...common, suite: '2B-v2', protocol: '2B-v2', item, arm: 'Text-full', geometry: 'T0', source: item.source, question: item.question, fixtureId: 'suite-2b-v2' }));
    jobs.push(await makeJob({ ...common, suite: '2B-v2', protocol: '2B-v2', item, arm: 'Image-dense', geometry: geom, codec: options.codec, source: item.source, question: item.question, fixtureId: 'suite-2b-v2' }));
  }
  return jobs;
}

async function executeLivePlan(options, run, jobs, envelope) {
  const ledger = new BudgetLedgerV2({ concurrency: options.concurrency });
  const env = loadResearchEnv(process.env, { allowKeyAlias: options.allowKeyAlias });
  const client = new OpenRouterClient({ env, allowLocalAlias: options.allowKeyAlias, timeoutMs: 120000 });

  // * Whole-plan affordability check using logical job IDs (no eager image encoding before live timers start).
  const pendingEstimates = jobs
    .filter((job) => !ledger.hasCompletedJob(null, job.logicalJobId))
    .map((job) => job.reservation);
  const affordability = dryRunBudgetV2(pendingEstimates, envelope, ledger);
  if (affordability.envelope_exceeded || affordability.soft_stop_exceeded || affordability.hard_max_exceeded) {
    throw new BudgetExhausted(
      `v2 whole-plan affordability failed: envelope $${affordability.projected_envelope_usd}/$${affordability.envelope_usd}, global $${affordability.projected_global_usd}/$${V2_SOFT_STOP_USD}`,
      affordability,
    );
  }

  // * Start live execution with an empty render cache so cold raster/encode latency is genuinely measured.
  encodedCorpusCache.clear();

  mkdirSync(V2_PATHS.checkpoints, { recursive: true });
  const checkpointPath = join(V2_PATHS.checkpoints, `${run}.json`);
  const baselineKeyUsage = await client.keyUsage();
  const sequential = ['probe', 'cache-v2', 's1-v2'].includes(options.command);
  const completed = [];
  const failures = [];
  let fatalError = null;

  // * Per-session serializer prevents concurrent workers from racing on shared warm cache sessions.
  const sessionChains = new Map();
  const runSerializedBySession = (sessionId, fn) => {
    if (!sessionId) return fn();
    const prev = sessionChains.get(sessionId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    sessionChains.set(sessionId, next.catch(() => {}));
    return next;
  };

  const executeOne = async (job) => {
    const logicalStart = performance.now();
    if (ledger.hasCompletedJob(null, job.logicalJobId)) {
      return { skipped: true, job };
    }
    const mat = await materializeJob(job);

    const claim = ledger.reserveOrSkip({
      envelope: job.envelope,
      model: job.model,
      textCodepoints: job.textCodepoints,
      messageCount: job.messageCount,
      imagePages: job.imagePages,
      maxTokens: job.maxTokens,
      run,
      item: job.item.id,
      requestIdentity: mat.identity,
      logicalJobId: job.logicalJobId,
    });
    if (claim.skipped) {
      return { skipped: true, job, reason: claim.reason };
    }
    const reservation = claim.reservation;

    let anyAttemptReported = false;
    let latest = null;
    try {
      await client.complete(
        {
          model: job.model,
          messages: mat.body.messages,
          effort: job.effort,
          maxTokens: job.maxTokens,
          sessionId: job.sessionId,
          fallbackEstimate: reservation.estimated_max_usd,
          api: 'chat',
        },
        {
          onAttempt: async ({ attempt, httpStatus, result: attemptResult, error }) => {
            anyAttemptReported = true;
            const res = attemptResult ?? error?.result ?? null;
            const technical = error !== null;
            let billingStatus = error?.billingStatus ?? res?.billing_status ?? 'ambiguous';
            // * Defensively upgrade 5xx or 429 invalid-JSON responses to ambiguous spend.
            if (billingStatus === 'not_billed' && (httpStatus >= 500 || (httpStatus === 429 && String(error?.message).includes('invalid JSON')))) {
              billingStatus = 'ambiguous';
            }
            const usage = {
              prompt_tokens: res?.usage?.prompt_tokens ?? null,
              cached_tokens: res?.usage?.cached_tokens ?? null,
              cache_write_tokens: res?.usage?.cache_write_tokens ?? null,
              completion_tokens: res?.usage?.completion_tokens ?? null,
              reasoning_tokens: res?.usage?.reasoning_tokens ?? null,
              reasoning_included_in_completion: true,
              cost: res?.usage?.cost ?? null,
              cost_details: res?.usage?.cost_details ?? null,
            };
            const rawAnswer = res?.content ?? null;
            const scored = !technical && attemptResult ? safeScoreV2(job.item, attemptResult.content) : null;
            const logicalTotalMs = performance.now() - logicalStart;

            latest = {
              event: 'completion',
              timestamp: new Date().toISOString(),
              attempt_id: reservation.attempt_id,
              logical_job_id: job.logicalJobId,
              run,
              phase: job.phase,
              suite: job.suite,
              protocol: job.protocol,
              item: job.item.id,
              category: job.item.category ?? null,
              region: job.region,
              model: job.model,
              effort: job.effort,
              api: 'chat',
              codec: job.codec,
              arm: job.arm,
              geometry: job.geometry,
              layout: job.layout,
              series: job.series,
              envelope: job.envelope,
              attempt,
              http_status: httpStatus,
              request_sha256: mat.wireSha,
              request_identity: mat.identity,
              reservation,
              timings: {
                cold_render_ms: mat.coldRenderMs,
                actual_prep_ms: mat.actualPrepMs,
                render_cache_hit: mat.renderCacheHit,
                raster_ms: mat.rasterMs,
                encode_ms: mat.encodeMs,
                api_ms: res?.latency_ms ?? error?.latencyMs ?? null,
                logical_total_ms: logicalTotalMs,
                total_ms: logicalTotalMs,
              },
              image_count: mat.imageCount,
              image_dims: mat.imageDims,
              image_bytes_total: mat.imageBytesTotal,
              request_json_bytes: mat.requestJsonBytes,
              source_chars: job.sourceChars,
              factsheet_chars: job.factsheet?.chars ?? 0,
              factsheet_provenance: job.factsheet?.provenance ?? null,
              usage,
              billing_status: billingStatus,
              cost: {
                actual_usd: usage.cost,
                estimated_usd: billingStatus === 'confirmed' ? null : reservation.estimated_max_usd,
                currency: 'USD',
              },
              returned_model: res?.returned_model ?? null,
              provider: res?.provider ?? null,
              service_tier: res?.service_tier ?? null,
              generation_id: res?.generation_id ?? null,
              finish_reason: res?.finish_reason ?? null,
              raw_answer: rawAnswer,
              expected: job.item.gold,
              got: rawAnswer,
              score: scored?.score ?? null,
              exact_verdict: scored?.exact ?? null,
              score_details: scored,
              error_type: technical ? error.code : scored?.error_type ?? null,
              technical_error: technical,
              error_message: technical ? error.message : null,
              confab: scored?.confab ?? false,
              cache_classification: job.phase === 'cache_v2' && res ? classifyCacheResult(res.usage) : null,
              status: technical ? 'error' : 'success',
            };
            ledger.append(latest);

            if (scored?.error_type === 'scoring_error') {
              failures.push({ item: job.item.id, arm: job.arm, code: 'scoring_error', message: scored.scoring_error });
            }
            if (typeof usage.cost === 'number' && usage.cost > reservation.estimated_max_usd + 1e-12) {
              fail(
                `reservation_overrun on ${job.item.id}: actual $${usage.cost} > reserved $${reservation.estimated_max_usd}`,
                'reservation_overrun',
              );
            }
          },
        },
      );
      // * Explicitly settle reservation only AFTER complete() (including any 429 auto-retries) finishes.
      ledger.settleReservation(reservation);
      completed.push(latest);
      return { skipped: false, job, record: latest };
    } catch (error) {
      if (!anyAttemptReported && error?.reported === false) {
        ledger.cancelUndispatched(reservation, error?.code ?? error?.message ?? 'failed_before_dispatch');
      } else if (anyAttemptReported) {
        // * Network attempt(s) already persisted their own billing_status in completion record(s).
        ledger.settleReservation(reservation);
      }
      throw error;
    } finally {
      ledger.releaseSlot(reservation);
    }
  };

  const isFatal = (error) =>
    error instanceof BudgetExhausted ||
    ['reservation_overrun', 'lock_timeout', 'missing_cost_circuit_breaker'].includes(error?.code);

  if (sequential) {
    for (let idx = 0; idx < jobs.length; idx++) {
      if (fatalError) break;
      try {
        const res = await executeOne(jobs[idx]);
        if (!res.skipped && options.command === 'cache-v2' && idx < jobs.length - 1) {
          const sameLayout = jobs[idx + 1]?.layout === jobs[idx]?.layout;
          const delay = sameLayout ? options.intervalMs : Math.min(options.intervalMs, 1000);
          if (delay > 0) await new Promise((r) => setTimeout(r, delay));
        }
      } catch (error) {
        failures.push({ item: jobs[idx].item.id, arm: jobs[idx].arm, code: error.code ?? error.name, message: error.message });
        if (isFatal(error)) {
          fatalError = error;
          break;
        }
      }
    }
  } else {
    let cursor = 0;
    const worker = async () => {
      while (!fatalError) {
        const idx = cursor++;
        if (idx >= jobs.length) return;
        const job = jobs[idx];
        try {
          await runSerializedBySession(job.sessionId, () => executeOne(job));
        } catch (error) {
          failures.push({ item: job.item.id, arm: job.arm, code: error.code ?? error.name, message: error.message });
          if (isFatal(error)) {
            fatalError = error;
            return;
          }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(options.concurrency, jobs.length) }, worker));
  }

  if (options.command === 'probe') {
    ledger.reload();
    const bySuite = new Map();
    for (const r of ledger.records.filter(
      (e) => e.event === 'completion' && e.run === run && (e.series ?? 1) === options.series && e.status === 'success',
    )) {
      bySuite.set(r.suite, r);
    }
    for (const label of ['1A-v2', 'S2-v3', '2B-v2', 'real-scale']) {
      const q = bySuite.get(`probe-${label}-Q`);
      const t = bySuite.get(`probe-${label}-T`);
      const im = bySuite.get(`probe-${label}-I`);
      if (!q || !t || !im) continue;
      const alreadyRecorded = ledger.records.some(
        (e) =>
          e.event === 'probe_metric' &&
          e.run === run &&
          (e.series ?? 1) === options.series &&
          e.corpus === label &&
          e.geometry === im.geometry &&
          e.codec === im.codec,
      );
      if (alreadyRecorded) continue;
      const textTokens = t.usage.prompt_tokens - q.usage.prompt_tokens;
      const visionTokens = im.usage.prompt_tokens - q.usage.prompt_tokens;
      ledger.append({
        event: 'probe_metric',
        timestamp: new Date().toISOString(),
        run,
        series: options.series,
        corpus: label,
        geometry: im.geometry,
        codec: im.codec,
        source_chars: im.source_chars,
        text_tokens: textTokens,
        chars_per_text_token: textTokens > 0 ? im.source_chars / textTokens : null,
        measured_vision_tokens: visionTokens,
        image_pages: im.image_count,
        vision_tokens_per_page: im.image_count > 0 ? visionTokens / im.image_count : null,
        compression_ratio: visionTokens > 0 ? textTokens / visionTokens : null,
      });
    }
  }

  let finalKeyUsage = null;
  try {
    finalKeyUsage = await client.keyUsage();
  } catch (error) {
    failures.push({ item: 'keyUsage', arm: 'meta', code: error.code ?? error.name, message: error.message });
  }

  atomicJson(checkpointPath, {
    schema_version: 2,
    run,
    command: options.command,
    series: options.series,
    planned_calls: jobs.length,
    completed_new: completed.length,
    failures,
    key_usage_baseline: baselineKeyUsage,
    key_usage_final: finalKeyUsage,
    budget: ledger.snapshot(),
    status: fatalError || failures.length > 0 ? 'failed' : 'completed',
    updated_at: new Date().toISOString(),
  });

  if (fatalError) throw fatalError;
  if (failures.length > 0) {
    fail(`live plan finished with ${failures.length} failed job(s); see ${checkpointPath}`, 'incomplete_plan');
  }
  return { checkpointPath, completed: completed.length, failures, budget: ledger.snapshot() };
}

async function main() {
  const options = parseCli(process.argv.slice(2));
  if (options.help) {
    console.log(HELP);
    return;
  }
  if (options.command === 'preflight') {
    await runPreflight();
    return;
  }

  validateFixturesV2({ compileSyntax: false });
  const run = stableRunId(options);

  let jobs;
  let envelope;
  if (options.command === 'probe') {
    jobs = await planProbeV2(options, run);
    envelope = 'smoke_probe';
  } else if (options.command === 'cache-v2') {
    jobs = await planCacheV2(options, run);
    envelope = 'cache_v2';
  } else if (options.command === 'phase1-v2') {
    jobs = await planPhase1V2(options, run);
    envelope = 'phase1_v2';
  } else if (options.command === 's1-v2') {
    jobs = await planS1V2(options, run);
    envelope = 's1_v2';
  } else if (options.command === 's2-v3') {
    jobs = await planS2V3(options, run);
    envelope = options.series > 1 ? 'replication' : 's2_v3';
  } else if (options.command === 'techlead-v2') {
    jobs = await planTechleadV2(options, run);
    envelope = options.series > 1 ? 'replication' : 'techlead_2b_v2';
  } else if (options.command === 'neon-v2') {
    jobs = await planNeonV2(options, run);
    envelope = 'neon_targeted';
  } else {
    fail(`unhandled command ${options.command}`);
  }

  if (!options.live) {
    const ledger = new BudgetLedgerV2();
    const pendingEstimates = jobs
      .filter((job) => !ledger.hasCompletedJob(null, job.logicalJobId))
      .map((job) => job.reservation);
    const summary = dryRunBudgetV2(pendingEstimates, envelope, ledger);
    console.log(
      JSON.stringify(
        {
          mode: 'dry-run',
          command: options.command,
          run,
          total_planned_jobs: jobs.length,
          pending_new_jobs: pendingEstimates.length,
          budget: summary,
        },
        null,
        2,
      ),
    );
    return;
  }

  const out = await executeLivePlan(options, run, jobs, envelope);
  console.log(JSON.stringify({ mode: 'live', command: options.command, run, ...out }, null, 2));
}

try {
  await main();
} catch (error) {
  console.error(error instanceof BudgetExhausted ? error.message : error?.stack ?? error);
  process.exitCode = 1;
}
