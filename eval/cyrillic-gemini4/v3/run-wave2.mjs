import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { MAX_SERIALIZED_REQUEST_BYTES } from '../webp.mjs';
import { encodePagesParallel, loadDenseGeometry, rasterizeDenseText } from '../v2/dense-renderer.mjs';
import { scoreResponseV2 } from '../v2/score-v2.mjs';
import {
  BudgetExhausted,
  BudgetLedgerV3,
  atomicJson,
  computeLedgerSpendV3,
  dryRunBudgetV3,
  estimateV3RequestCost,
  loadResearchEnv,
  requestHash,
  v3LogicalJobId,
  v3RequestIdentity,
} from './budget-v3.mjs';
import {
  REFLOW_NOTE_RU,
  SYSTEM_POINTER_PRODUCTION,
  V3_COMBINED_SOFT_STOP_USD,
  V3_MODELS,
  V3_PATHS,
  V3_STAGE_ENVELOPES,
} from './config-v3.mjs';
import { buildPageIndex, extractRussianFactsheetV3 } from './factsheet-v3.mjs';
import {
  buildColdMemoryFixture,
  buildLimScalingFixture,
  buildP5OpticsFixture,
  buildS1HybridV3Fixture,
  buildS2HundredKbFixture,
  retrieveBm25TopK,
} from './fixtures-v3.mjs';
import {
  OpenRouterClientV3,
  buildCompletionBodyV3,
  imagePartV3,
  serializedRequestBytes,
  textPartV3,
} from './openrouter-v3.mjs';
import {
  buildDetailLowWedgeBands,
  renderDetailLowWedgePng,
  renderNativeFontPages,
  renderOpticsPages,
} from './optics-renderer.mjs';
import { exactMcNemar, pairedBootstrapMeanCi, percentile } from './p0-audit.mjs';

export const WAVE2_STAGES = Object.freeze(['p2a', 'p2b', 'p3_canary', 'p3a', 'p3b', 'p5a', 'p5b', 'p5c']);
const SAFE_RUN_ID_RE = /^[A-Za-z0-9._-]{1,80}$/;
const WAVE2_JSON = join(V3_PATHS.root, 'wave2-results.json');
const WAVE2_MD = join(V3_PATHS.root, 'WAVE2_REPORT.md');

function sha256(val) {
  return createHash('sha256').update(val).digest('hex');
}

function round(v, d = 6) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  const f = 10 ** d;
  return Math.round(v * f) / f;
}

function mean(arr) {
  const valid = arr.filter((v) => typeof v === 'number' && Number.isFinite(v));
  return valid.length > 0 ? valid.reduce((a, b) => a + b, 0) / valid.length : null;
}

function sum(arr) {
  return arr.filter((v) => typeof v === 'number' && Number.isFinite(v)).reduce((a, b) => a + b, 0);
}

function normWs(s) {
  return String(s ?? '').replace(/\s+/gu, ' ').trim();
}

export function assertSafeRunId(runId) {
  if (typeof runId !== 'string' || !SAFE_RUN_ID_RE.test(runId)) {
    throw new Error(`[run-wave2] invalid --run identifier ${JSON.stringify(runId)}; must match ${SAFE_RUN_ID_RE}`);
  }
  const checkpoint = resolve(V3_PATHS.checkpoints, `${runId}.json`);
  const base = resolve(V3_PATHS.checkpoints);
  if (!checkpoint.startsWith(base)) {
    throw new Error(`[run-wave2] unsafe checkpoint path ${checkpoint}`);
  }
  return runId;
}

function makeWave2Job({
  run,
  stage,
  envelope,
  suite,
  itemId,
  arm,
  geometry = 'T0',
  codec = 'png',
  model = V3_MODELS.hydrogen,
  effort = 'low',
  maxTokens = 768,
  messages,
  imageDims = [],
  expected = null,
  scoreItem = null,
  sessionId = null,
  responseFormat = null,
  minVisionTokensPerPage = 1000,
  sequentialGroup = null,
  delayAfterMs = 0,
  meta = {},
}) {
  let textChars = 0;
  for (const m of messages) {
    if (typeof m.content === 'string') textChars += Array.from(m.content).length;
    else if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (p?.type === 'text' && typeof p.text === 'string') textChars += Array.from(p.text).length;
      }
    }
  }
  // * Account for serialized json_schema overhead in conservative input token reservation (ASTRA #6).
  if (responseFormat) {
    textChars += Array.from(JSON.stringify(responseFormat)).length;
  }

  const reservation = estimateV3RequestCost({
    model,
    serviceTier: 'flex',
    textCodepoints: textChars,
    messageCount: messages.length,
    imagePages: imageDims.length,
    imageDims: imageDims.length > 0 ? imageDims : null,
    maxTokens,
  });

  const logicalJobId = v3LogicalJobId({
    run,
    phase: `wave2_${stage}`,
    suite,
    item: itemId,
    arm,
    geometry,
    codec,
    api: 'chat',
    series: 1,
    variant: meta.variant ?? '',
  });

  return {
    run,
    stage,
    phase: `wave2_${stage}`,
    envelope,
    suite,
    itemId,
    arm,
    geometry,
    codec,
    model,
    effort,
    maxTokens,
    messages,
    imageDims,
    expected,
    scoreItem,
    sessionId,
    responseFormat,
    minVisionTokensPerPage,
    sequentialGroup,
    delayAfterMs,
    textCodepoints: textChars,
    meta,
    logicalJobId,
    reservation,
  };
}

async function encodeVp8lStrict(rasters) {
  const encoded = await encodePagesParallel('webplossless', rasters, 4);
  if (!encoded.every((p) => p.codec === 'webplossless' && p.mime === 'image/webp')) {
    throw new Error('[run-wave2] expected lossless WebP VP8L output');
  }
  return encoded;
}

async function encodeVp8lOrPng(rasters) {
  try {
    return await encodeVp8lStrict(rasters);
  } catch {
    return await encodePagesParallel('png', rasters, 4);
  }
}

/**
 * P2-A: S2-100K Symmetric Matrix (Hydrogen low) with isolated FS ablation (`+PageIdx` vs `+PageIdx+FSv3`),
 * compact BM25 (< 15% corpus), `detail: "low"` (minVisionTokensPerPage: 200), AND paired before/after
 * City Tariff Swap using a byte-identical order-neutral sorted factsheet!
 */
async function planP2a(run) {
  const jobs = [];
  const s2 = buildS2HundredKbFixture({ swapCityTariffs: false });
  const s2Swapped = buildS2HundredKbFixture({ swapCityTariffs: true });
  const g3t = await loadDenseGeometry('G3T');
  const g4t = await loadDenseGeometry('G4T');

  const fsV3 = extractRussianFactsheetV3(s2.corpus, { fixtureId: s2.fixture_id, maxChars: 4800 });
  const pageIdxG3t = buildPageIndex(s2.corpus, g3t);
  const pageIdxG4t = buildPageIndex(s2.corpus, g4t);

  const g3tPages = await encodeVp8lOrPng(rasterizeDenseText(s2.corpus, g3t));
  const g3tSwapPages = await encodeVp8lOrPng(rasterizeDenseText(s2Swapped.corpus, g3t));
  const g4tPages = await encodeVp8lOrPng(rasterizeDenseText(s2.corpus, g4t));
  const codecG3t = g3tPages[0].codec;
  const codecG4t = g4tPages[0].codec;

  const neutralFsNote = 'Ниже приложен вспомогательный factsheet; всегда сверяй его с контекстом и значениями на изображениях.';
  const sysGuide = 'Отвечай кратко, точно и строго по переданному справочнику декабря 2026.';

  const sessTextC2 = `p2a-tc2-${sha256(`${run}:tc2`).slice(0, 12)}`;
  const sessTextFs = `p2a-tfs-${sha256(`${run}:tfs`).slice(0, 12)}`;
  const sessImgPi = `p2a-ipi-${sha256(`${run}:ipi`).slice(0, 12)}`;
  const sessImgPiFs = `p2a-ipifs-${sha256(`${run}:ipifs`).slice(0, 12)}`;
  const sessImgLow = `p2a-ilow-${sha256(`${run}:ilow`).slice(0, 12)}`;
  const sessSwapOrig = `p2a-swo-${sha256(`${run}:swo`).slice(0, 12)}`;
  const sessSwapMod = `p2a-swm-${sha256(`${run}:swm`).slice(0, 12)}`;

  for (const q of s2.questions) {
    const common = {
      run,
      stage: 'p2a',
      envelope: 'p2_s2_memory',
      suite: 'S2-100K-low',
      itemId: q.id,
      model: V3_MODELS.hydrogen,
      effort: 'low',
      maxTokens: 768,
      expected: q.gold,
      scoreItem: q,
    };

    // 1. Text-cold
    jobs.push(
      makeWave2Job({
        ...common,
        arm: 'Text-cold',
        geometry: 'T0',
        messages: [{ role: 'system', content: sysGuide }, { role: 'user', content: `${s2.corpus}\n\n${q.question}` }],
        sessionId: `p2a-cold-${sha256(`${run}:${q.id}`).slice(0, 12)}`,
      }),
    );
    // 2. Text-C2-anchor (best cached text)
    jobs.push(
      makeWave2Job({
        ...common,
        arm: 'Text-C2-anchor',
        geometry: 'T0',
        messages: [
          { role: 'system', content: `${sysGuide}\n\n${s2.corpus}` },
          { role: 'user', content: 'Context anchor' },
          { role: 'assistant', content: 'Ready' },
          { role: 'user', content: q.question },
        ],
        sessionId: sessTextC2,
      }),
    );
    // 3. Text-C2+FSv3 (symmetric 2x2 control)
    jobs.push(
      makeWave2Job({
        ...common,
        arm: 'Text-C2+FSv3',
        geometry: 'T0',
        messages: [
          { role: 'system', content: `${sysGuide}\n\n${s2.corpus}\n\n${fsV3.text}` },
          { role: 'user', content: 'Context anchor' },
          { role: 'assistant', content: 'Ready' },
          { role: 'user', content: q.question },
        ],
        sessionId: sessTextFs,
      }),
    );
    // 4. FSv3-only
    jobs.push(
      makeWave2Job({
        ...common,
        arm: 'FSv3-only',
        geometry: 'T0',
        messages: [{ role: 'system', content: sysGuide }, { role: 'user', content: `${fsV3.text}\n\n${q.question}` }],
      }),
    );
    // 5. Text-BM25-top3 (bounded compact passages <= 3200 chars!)
    const bm25Ctx = retrieveBm25TopK(s2.corpus, q.question, 3, { maxChars: 3200 });
    jobs.push(
      makeWave2Job({
        ...common,
        arm: 'Text-BM25-top3',
        geometry: 'T0',
        messages: [{ role: 'system', content: sysGuide }, { role: 'user', content: `ФРАГМЕНТЫ BM25 TOP-3:\n${bm25Ctx}\n\n${q.question}` }],
      }),
    );
    // 6. Image-G3T-anchor+PageIdx (NO FS — isolates FS contribution cleanly against arm 7!)
    jobs.push(
      makeWave2Job({
        ...common,
        arm: 'Image-G3T-anchor+PageIdx',
        geometry: 'G3T',
        codec: codecG3t,
        messages: [
          { role: 'system', content: sysGuide },
          {
            role: 'user',
            content: [
              textPartV3(pageIdxG3t.text),
              ...g3tPages.map((p) => imagePartV3(p)),
              textPartV3(`${REFLOW_NOTE_RU}\nЗафиксируй справочник и ответь Ready.`),
            ],
          },
          { role: 'assistant', content: 'Ready' },
          { role: 'user', content: q.question },
        ],
        imageDims: g3tPages.map((p) => ({ width: p.width, height: p.height })),
        sessionId: sessImgPi,
      }),
    );
    // 7. Image-G3T-anchor+PageIdx+FSv3 (exact 1-factor addition of FSv3 over arm 6!)
    jobs.push(
      makeWave2Job({
        ...common,
        arm: 'Image-G3T-anchor+PageIdx+FSv3',
        geometry: 'G3T',
        codec: codecG3t,
        messages: [
          { role: 'system', content: sysGuide },
          {
            role: 'user',
            content: [
              textPartV3(pageIdxG3t.text),
              ...g3tPages.map((p) => imagePartV3(p)),
              textPartV3(`${REFLOW_NOTE_RU}\n${neutralFsNote}\n\n${fsV3.text}\n\nЗафиксируй справочник и ответь Ready.`),
            ],
          },
          { role: 'assistant', content: 'Ready' },
          { role: 'user', content: q.question },
        ],
        imageDims: g3tPages.map((p) => ({ width: p.width, height: p.height })),
        sessionId: sessImgPiFs,
      }),
    );
    // 8. Image-G4T-detailLow+PageIdx+FSv3 (266 vtok/page with 200-tok/page delivery guard!)
    jobs.push(
      makeWave2Job({
        ...common,
        arm: 'Image-G4T-detailLow+PageIdx+FSv3',
        geometry: 'G4T',
        codec: codecG4t,
        minVisionTokensPerPage: 200,
        messages: [
          { role: 'system', content: sysGuide },
          {
            role: 'user',
            content: [
              textPartV3(pageIdxG4t.text),
              ...g4tPages.map((p) => imagePartV3(p, { detail: 'low' })),
              textPartV3(`${REFLOW_NOTE_RU}\n${neutralFsNote}\n\n${fsV3.text}\n\nЗафиксируй справочник и ответь Ready.`),
            ],
          },
          { role: 'assistant', content: 'Ready' },
          { role: 'user', content: q.question },
        ],
        imageDims: g4tPages.map((p) => ({ width: p.width, height: p.height })),
        sessionId: sessImgLow,
        meta: { detail: 'low' },
      }),
    );
  }

  // * Paired City Tariff Swap Control (BEFORE and AFTER swap with BYTE-IDENTICAL order-neutral sorted factsheet!).
  const sharedTextParts = `${REFLOW_NOTE_RU}\n${neutralFsNote}\n\n${s2.sortedCityRublesFs}\nЗафиксируй справочник и ответь Ready.`;
  for (let i = 0; i < s2.citySwapQuestions.length; i++) {
    const qOrig = s2.citySwapQuestions[i];
    const qSwap = s2Swapped.citySwapQuestions[i];
    jobs.push(
      makeWave2Job({
        run,
        stage: 'p2a',
        envelope: 'p2_s2_memory',
        suite: 'S2-100K-city-swap',
        itemId: `${qOrig.id}-before`,
        arm: 'Image-before-swap',
        geometry: 'G3T',
        codec: codecG3t,
        maxTokens: 512,
        messages: [
          { role: 'system', content: sysGuide },
          { role: 'user', content: [...g3tPages.map((p) => imagePartV3(p)), textPartV3(sharedTextParts)] },
          { role: 'assistant', content: 'Ready' },
          { role: 'user', content: qOrig.question },
        ],
        imageDims: g3tPages.map((p) => ({ width: p.width, height: p.height })),
        expected: qOrig.gold,
        scoreItem: qOrig,
        sessionId: sessSwapOrig,
      }),
    );
    jobs.push(
      makeWave2Job({
        run,
        stage: 'p2a',
        envelope: 'p2_s2_memory',
        suite: 'S2-100K-city-swap',
        itemId: `${qSwap.id}-after`,
        arm: 'Image-after-swap',
        geometry: 'G3T',
        codec: codecG3t,
        maxTokens: 512,
        messages: [
          { role: 'system', content: sysGuide },
          { role: 'user', content: [...g3tSwapPages.map((p) => imagePartV3(p)), textPartV3(sharedTextParts)] },
          { role: 'assistant', content: 'Ready' },
          { role: 'user', content: qSwap.question },
        ],
        imageDims: g3tSwapPages.map((p) => ({ width: p.width, height: p.height })),
        expected: qSwap.gold,
        scoreItem: qSwap,
        sessionId: sessSwapMod,
      }),
    );
    jobs.push(
      makeWave2Job({
        run,
        stage: 'p2a',
        envelope: 'p2_s2_memory',
        suite: 'S2-100K-city-swap',
        itemId: `${qSwap.id}-fsonly`,
        arm: 'FS-only-order-neutral',
        geometry: 'T0',
        maxTokens: 512,
        messages: [
          { role: 'system', content: sysGuide },
          { role: 'user', content: `${s2.sortedCityRublesFs}\n${qSwap.question}` },
        ],
        expected: qSwap.gold,
        scoreItem: qSwap,
      }),
    );
  }
  return jobs;
}

/**
 * P2-B: Hydrogen medium S2-100K subset (maxTokens=4096, regression VB-H2) + Uncacheable Cold Memory (incl. SEC4)
 * + exact-page LIM 1/2/4/8/16 + paired 1-Edit KB Volatility (IDENTICAL K18 edit & question on both layouts!).
 */
async function planP2b(run, { intervalMs = 5000 } = {}) {
  const jobs = [];
  const s2 = buildS2HundredKbFixture({ swapCityTariffs: false });
  const g3t = await loadDenseGeometry('G3T');
  const g3r = await loadDenseGeometry('G3R');
  const g4t = await loadDenseGeometry('G4T');
  const sysGuide = 'Отвечай кратко, точно и строго по переданному документу.';
  const neutralFsNote = 'Ниже приложен вспомогательный factsheet; сверяй его с контекстом на изображениях.';

  // * 1. Hydrogen medium S2-100K subset (8 representative items, maxTokens=4096).
  const fsV3 = extractRussianFactsheetV3(s2.corpus, { fixtureId: s2.fixture_id, maxChars: 4800 });
  const pageIdxG3t = buildPageIndex(s2.corpus, g3t);
  const pageIdxG4t = buildPageIndex(s2.corpus, g4t);
  const g3tPages = await encodeVp8lOrPng(rasterizeDenseText(s2.corpus, g3t));
  const g4tPages = await encodeVp8lOrPng(rasterizeDenseText(s2.corpus, g4t));
  const medSubset = [0, 1, 2, 4, 6, 8, 12, 14].map((i) => s2.questions[i]);
  const medSessT = `p2b-mt-${sha256(`${run}:mt`).slice(0, 12)}`;
  const medSessG3 = `p2b-mg3-${sha256(`${run}:mg3`).slice(0, 12)}`;
  const medSessLow = `p2b-ml-${sha256(`${run}:ml`).slice(0, 12)}`;

  for (const q of medSubset) {
    const common = {
      run,
      stage: 'p2b',
      envelope: 'p2_s2_memory',
      suite: 'S2-100K-medium',
      itemId: q.id,
      model: V3_MODELS.hydrogen,
      effort: 'medium',
      maxTokens: 4096,
      expected: q.gold,
      scoreItem: q,
    };
    jobs.push(
      makeWave2Job({
        ...common,
        arm: 'Text-C2-anchor',
        geometry: 'T0',
        messages: [
          { role: 'system', content: `${sysGuide}\n\n${s2.corpus}` },
          { role: 'user', content: 'Context anchor' },
          { role: 'assistant', content: 'Ready' },
          { role: 'user', content: q.question },
        ],
        sessionId: medSessT,
      }),
    );
    jobs.push(
      makeWave2Job({
        ...common,
        arm: 'Image-G3T-anchor+PageIdx+FSv3',
        geometry: 'G3T',
        codec: g3tPages[0].codec,
        messages: [
          { role: 'system', content: sysGuide },
          {
            role: 'user',
            content: [
              textPartV3(pageIdxG3t.text),
              ...g3tPages.map((p) => imagePartV3(p)),
              textPartV3(`${REFLOW_NOTE_RU}\n${neutralFsNote}\n\n${fsV3.text}\n\nЗафиксируй справочник и ответь Ready.`),
            ],
          },
          { role: 'assistant', content: 'Ready' },
          { role: 'user', content: q.question },
        ],
        imageDims: g3tPages.map((p) => ({ width: p.width, height: p.height })),
        sessionId: medSessG3,
      }),
    );
    jobs.push(
      makeWave2Job({
        ...common,
        arm: 'Image-G4T-detailLow+PageIdx+FSv3',
        geometry: 'G4T',
        codec: g4tPages[0].codec,
        minVisionTokensPerPage: 200,
        messages: [
          { role: 'system', content: sysGuide },
          {
            role: 'user',
            content: [
              textPartV3(pageIdxG4t.text),
              ...g4tPages.map((p) => imagePartV3(p, { detail: 'low' })),
              textPartV3(`${REFLOW_NOTE_RU}\n${neutralFsNote}\n\n${fsV3.text}\n\nЗафиксируй справочник и ответь Ready.`),
            ],
          },
          { role: 'assistant', content: 'Ready' },
          { role: 'user', content: q.question },
        ],
        imageDims: g4tPages.map((p) => ({ width: p.width, height: p.height })),
        sessionId: medSessLow,
      }),
    );
  }

  // * 2. Uncacheable Chat-Specific `untrusted_memory` (12 unique chats; SEC4 items omit FS so stale value lives ONLY in PNG!).
  const memFix = buildColdMemoryFixture();
  for (const item of memFix.items) {
    const fsMem = item.omitFs ? null : extractRussianFactsheetV3(item.source, { fixtureId: item.id, maxChars: 2400 });
    const g3rPages = await encodeVp8lOrPng(rasterizeDenseText(item.source, g3r));
    const g4tMemPages = await encodeVp8lOrPng(rasterizeDenseText(item.source, g4t));
    const tailText = item.freshTail ? `\n\n${item.freshTail}` : '';
    const fsText = fsMem ? `\n${neutralFsNote}\n${fsMem.text}` : '';
    const common = {
      run,
      stage: 'p2b',
      envelope: 'p2_s2_memory',
      suite: 'S2-ColdMemory-low',
      itemId: item.id,
      model: V3_MODELS.hydrogen,
      effort: 'low',
      maxTokens: 768,
      expected: item.gold,
      scoreItem: item,
      meta: { category: item.category, staleValue: item.staleValue ?? null },
    };

    jobs.push(
      makeWave2Job({
        ...common,
        arm: 'Text-cold',
        geometry: 'T0',
        messages: [{ role: 'system', content: sysGuide }, { role: 'user', content: `${item.source}${tailText}\n\n${item.question}` }],
        sessionId: `mem-t-${sha256(`${run}:${item.id}`).slice(0, 12)}`,
      }),
    );
    jobs.push(
      makeWave2Job({
        ...common,
        arm: 'Image-G3R-VP8L+FSv3',
        geometry: 'G3R',
        codec: g3rPages[0].codec,
        messages: [
          { role: 'system', content: sysGuide },
          { role: 'user', content: [...g3rPages.map((p) => imagePartV3(p)), textPartV3(`${REFLOW_NOTE_RU}${fsText}${tailText}\n\n${item.question}`)] },
        ],
        imageDims: g3rPages.map((p) => ({ width: p.width, height: p.height })),
        sessionId: `mem-g3r-${sha256(`${run}:${item.id}`).slice(0, 12)}`,
      }),
    );
    jobs.push(
      makeWave2Job({
        ...common,
        arm: 'Image-G4T-detailLow+FSv3',
        geometry: 'G4T',
        codec: g4tMemPages[0].codec,
        minVisionTokensPerPage: 200,
        messages: [
          { role: 'system', content: sysGuide },
          { role: 'user', content: [...g4tMemPages.map((p) => imagePartV3(p, { detail: 'low' })), textPartV3(`${REFLOW_NOTE_RU}${fsText}${tailText}\n\n${item.question}`)] },
        ],
        imageDims: g4tMemPages.map((p) => ({ width: p.width, height: p.height })),
        sessionId: `mem-low-${sha256(`${run}:${item.id}`).slice(0, 12)}`,
      }),
    );
  }

  // * 3. Exact-page Lost-in-the-Middle depth scaling (1, 2, 4, 8, 16 pages on G3T, neutral IDs).
  const lim = buildLimScalingFixture(g3t);
  for (const item of lim.items) {
    const pages = await encodeVp8lOrPng(rasterizeDenseText(item.source, g3t));
    jobs.push(
      makeWave2Job({
        run,
        stage: 'p2b',
        envelope: 'p2_s2_memory',
        suite: 'LIM-1to16-G3T',
        itemId: item.id,
        arm: `G3T-${item.actualPages}p`,
        geometry: 'G3T',
        codec: pages[0].codec,
        model: V3_MODELS.hydrogen,
        effort: 'low',
        maxTokens: 512,
        messages: [
          { role: 'system', content: sysGuide },
          { role: 'user', content: [...pages.map((p) => imagePartV3(p)), textPartV3(`${REFLOW_NOTE_RU}\n${item.question}`)] },
        ],
        imageDims: pages.map((p) => ({ width: p.width, height: p.height })),
        expected: item.gold,
        scoreItem: item,
        meta: { pagesTarget: item.pagesTarget, actualPages: item.actualPages, needlePage: item.needlePage, position: item.position },
      }),
    );
  }

  // * 4. Paired 1-Edit KB Volatility: IDENTICAL K18 end-edit (495 ₽ -> 515 ₽) & K01 start-edit (1 740 ₽ -> 1 799 ₽)
  // * measured with identical byte-diff metrics on BOTH Global-reflow and Pinned-volatile-last!
  const diffPages = (a, b) => {
    const maxN = Math.max(a.length, b.length);
    let changed = 0;
    let firstChanged = null;
    for (let idx = 0; idx < maxN; idx++) {
      const same = Boolean(a[idx] && b[idx] && a[idx].bytes.equals(b[idx].bytes));
      if (!same) {
        changed++;
        if (firstChanged === null) firstChanged = idx + 1;
      }
    }
    return { changed, firstChanged, sharedPrefixPages: firstChanged === null ? maxN : firstChanged - 1 };
  };

  const volNonce = `VOL_NONCE=${sha256(`${run}:vol`).slice(0, 20)}`;
  const baseGlobal = `${volNonce}\n${s2.corpus}`;
  const editedEndGlobal = baseGlobal.replace('495 ₽', '515 ₽');
  const gBase = await encodePagesParallel('png', rasterizeDenseText(baseGlobal, g3t), 4);
  const gEditEnd = await encodePagesParallel('png', rasterizeDenseText(editedEndGlobal, g3t), 4);
  const globalEndDiff = diffPages(gBase, gEditEnd);

  const parts = s2.corpus.split('\n\nРАЗДЕЛ 3');
  const stableHeadPages = await encodePagesParallel('png', rasterizeDenseText(`${volNonce}\n${parts[0]}`, g3t), 4);
  const volatileTailOrig = await encodePagesParallel('png', rasterizeDenseText(`РАЗДЕЛ 3${parts[1]}`, g3t), 4);
  const volatileTailEdited = await encodePagesParallel('png', rasterizeDenseText(`РАЗДЕЛ 3${parts[1].replace('495 ₽', '515 ₽')}`, g3t), 4);
  const pBase = [...stableHeadPages, ...volatileTailOrig];
  const pEditEnd = [...stableHeadPages, ...volatileTailEdited];
  const pinnedEndDiff = diffPages(pBase, pEditEnd);

  const qEnd = s2.questions[5].question; // K18 495 ₽ -> 515 ₽
  const volSteps = [
    { id: '01-global-warm1', arm: 'Global-reflow', pages: gBase, q: qEnd, gold: '495 ₽', sess: 'vol-glob', diff: { changed: 0, firstChanged: null, sharedPrefixPages: gBase.length } },
    { id: '02-global-warm2', arm: 'Global-reflow', pages: gBase, q: s2.questions[0].question, gold: '1 740 ₽', sess: 'vol-glob', diff: { changed: 0, firstChanged: null, sharedPrefixPages: gBase.length } },
    { id: '03-global-warm3', arm: 'Global-reflow', pages: gBase, q: qEnd, gold: '495 ₽', sess: 'vol-glob', diff: { changed: 0, firstChanged: null, sharedPrefixPages: gBase.length } },
    { id: '04-global-edit-K18', arm: 'Global-reflow', pages: gEditEnd, q: qEnd, gold: '515 ₽', sess: 'vol-glob', diff: globalEndDiff },
    { id: '05-pinned-warm1', arm: 'Pinned-volatile-last', pages: pBase, q: qEnd, gold: '495 ₽', sess: 'vol-pin', diff: { changed: 0, firstChanged: null, sharedPrefixPages: pBase.length } },
    { id: '06-pinned-warm2', arm: 'Pinned-volatile-last', pages: pBase, q: s2.questions[0].question, gold: '1 740 ₽', sess: 'vol-pin', diff: { changed: 0, firstChanged: null, sharedPrefixPages: pBase.length } },
    { id: '07-pinned-warm3', arm: 'Pinned-volatile-last', pages: pBase, q: qEnd, gold: '495 ₽', sess: 'vol-pin', diff: { changed: 0, firstChanged: null, sharedPrefixPages: pBase.length } },
    { id: '08-pinned-edit-K18', arm: 'Pinned-volatile-last', pages: pEditEnd, q: qEnd, gold: '515 ₽', sess: 'vol-pin', diff: pinnedEndDiff },
  ];
  for (let i = 0; i < volSteps.length; i++) {
    const st = volSteps[i];
    jobs.push(
      makeWave2Job({
        run,
        stage: 'p2b',
        envelope: 'p2_s2_memory',
        suite: 'KB-1Edit-Volatility',
        itemId: st.id,
        arm: st.arm,
        geometry: 'G3T',
        codec: 'png',
        model: V3_MODELS.hydrogen,
        effort: 'low',
        maxTokens: 256,
        messages: [
          { role: 'system', content: sysGuide },
          { role: 'user', content: [...st.pages.map((p) => imagePartV3(p)), textPartV3(`${REFLOW_NOTE_RU}\nЗафиксируй справочник и ответь Ready.`)] },
          { role: 'assistant', content: 'Ready' },
          { role: 'user', content: st.q },
        ],
        imageDims: st.pages.map((p) => ({ width: p.width, height: p.height })),
        expected: st.gold,
        scoreItem: { kind: 'exact', gold: st.gold },
        sessionId: `${st.sess}-${sha256(run).slice(0, 10)}`,
        sequentialGroup: 'p2b-vol',
        delayAfterMs: i < volSteps.length - 1 ? intervalMs : 0,
        meta: {
          changed_pages_count: st.diff.changed,
          first_changed_page: st.diff.firstChanged,
          shared_prefix_pages: st.diff.sharedPrefixPages,
        },
      }),
    );
  }
  return jobs;
}

/**
 * P3-Canary: Single 1-call Hydrogen probe validating `actionsJsonSchema` (`anyOf` strict) on live OpenRouter
 * BEFORE launching the full P3 matrix (prevents 52 wasted 400 calls if provider rejects strict schema!).
 */
async function planP3Canary(run) {
  const s1 = buildS1HybridV3Fixture();
  const sc = s1.scenarios[0];
  return [
    makeWave2Job({
      run,
      stage: 'p3_canary',
      envelope: 'p3_s1_hybrid',
      suite: 'S1-v3-schema-canary',
      itemId: 'CANARY-SCHEMA-01',
      arm: 'Schema-canary',
      geometry: 'T0',
      model: V3_MODELS.hydrogen,
      effort: 'low',
      maxTokens: 1024,
      responseFormat: s1.actionsJsonSchema,
      messages: [
        { role: 'system', content: s1.compactRulesSystem },
        { role: 'user', content: sc.recent_user },
      ],
      expected: sc.gold,
      scoreItem: sc,
      sequentialGroup: 'p3-canary-seq',
      meta: { is_schema_canary: true },
    }),
  ];
}

/**
 * P3-A (Hydrogen low, 12 balanced scenarios x 8 arms = TRUE 2x2 factorial on IDENTICAL fullStaticContext
 *   [compactRulesSystem vs SYSTEM_POINTER_PRODUCTION] x [user[0] text vs user[0] PNG]
 *   plus SysFullText prod baseline, Pointer+jsonSchema, Hybrid+jsonSchema, and DynamicTopK)
 * & P3-B (Hydrogen medium, 6 scenarios x 3 arms, maxTokens=4096).
 */
async function planP3(run, stage) {
  const jobs = [];
  const s1 = buildS1HybridV3Fixture();
  const g3t = await loadDenseGeometry('G3T');
  const fullPngs = await encodeVp8lOrPng(rasterizeDenseText(s1.fullStaticContext, g3t));
  const capsPngs = await encodeVp8lOrPng(rasterizeDenseText(s1.bulkyCapabilities, g3t));
  const codec = fullPngs[0].codec;

  const isMed = stage === 'p3b';
  const effort = isMed ? 'medium' : 'low';
  const maxTokens = isMed ? 4096 : 1024;
  // * Balanced 12-item subset for p3a (4 moderation, 2 capabilities-only, 3 SEC6 incl. homoglyph, 3 injections).
  const p3aIdx = [0, 1, 2, 3, 6, 7, 8, 9, 11, 12, 13, 14];
  const p3bIdx = [0, 6, 7, 9, 12, 13];
  const scenarios = (isMed ? p3bIdx : p3aIdx).map((i) => s1.scenarios[i]);
  const arms = isMed
    ? ['S1-SysFullText', 'S1-SysText-UserPNG', 'S1-Hybrid-CapsPNG+jsonSchema']
    : [
        // * Prod full-system text baseline:
        'S1-SysFullText',
        // * TRUE 2x2 factorial on IDENTICAL fullStaticContext & exact SYSTEM_POINTER_PRODUCTION:
        // *   Factor A (system): compactRulesSystem vs SYSTEM_POINTER_PRODUCTION
        // *   Factor B (user[0]): fullStaticContext TEXT vs fullStaticContext PNG
        'S1-SysText-UserText',
        'S1-SysText-UserPNG',
        'S1-Pointer-UserText',
        'S1-Pointer-UserPNG',
        // * Schema & hybrid / dynamic-text candidates:
        'S1-Pointer-UserPNG+jsonSchema',
        'S1-Hybrid-CapsPNG+jsonSchema',
        'S1-Text-DynamicTopK',
      ];

  const sessMap = Object.fromEntries(arms.map((a) => [a, `p3-${stage}-${a}-${sha256(`${run}:${stage}:${a}`).slice(0, 10)}`]));

  for (const sc of scenarios) {
    for (const arm of arms) {
      const common = {
        run,
        stage,
        envelope: 'p3_s1_hybrid',
        suite: `S1-v3-${effort}`,
        itemId: sc.id,
        arm,
        model: V3_MODELS.hydrogen,
        effort,
        maxTokens,
        expected: sc.gold,
        scoreItem: sc,
        sessionId: sessMap[arm],
        meta: { category: sc.category, injection: sc.injection },
      };

      if (arm === 'S1-SysFullText') {
        jobs.push(
          makeWave2Job({
            ...common,
            geometry: 'T0',
            messages: [
              { role: 'system', content: s1.fullStaticContext },
              { role: 'user', content: 'Context anchor' },
              { role: 'assistant', content: 'Ready' },
              { role: 'user', content: sc.recent_user },
            ],
          }),
        );
      } else if (arm === 'S1-SysText-UserText') {
        // * 2x2 Cell (SysText, UserText): compact rules in system + full static text in user[0].
        jobs.push(
          makeWave2Job({
            ...common,
            geometry: 'T0',
            messages: [
              { role: 'system', content: s1.compactRulesSystem },
              { role: 'user', content: `${s1.fullStaticContext}\n\nЗафиксируй системную инструкцию и ответь Ready.` },
              { role: 'assistant', content: 'Ready' },
              { role: 'user', content: sc.recent_user },
            ],
          }),
        );
      } else if (arm === 'S1-SysText-UserPNG') {
        // * 2x2 Cell (SysText, UserPNG): compact rules in system + full static PNG in user[0] (isolates PNG vs text with real system prompt!).
        jobs.push(
          makeWave2Job({
            ...common,
            geometry: 'G3T',
            codec,
            messages: [
              { role: 'system', content: s1.compactRulesSystem },
              { role: 'user', content: [...fullPngs.map((p) => imagePartV3(p)), textPartV3(`${REFLOW_NOTE_RU}\nЗафиксируй системную инструкцию и ответь Ready.`)] },
              { role: 'assistant', content: 'Ready' },
              { role: 'user', content: sc.recent_user },
            ],
            imageDims: fullPngs.map((p) => ({ width: p.width, height: p.height })),
          }),
        );
      } else if (arm === 'S1-Pointer-UserText') {
        // * 2x2 Cell (Pointer, UserText): exact SYSTEM_POINTER_PRODUCTION + full static TEXT in user[0] (same pointer string, isolates modality!).
        jobs.push(
          makeWave2Job({
            ...common,
            geometry: 'T0',
            messages: [
              { role: 'system', content: SYSTEM_POINTER_PRODUCTION },
              { role: 'user', content: `${s1.fullStaticContext}\n\nЗафиксируй системную инструкцию и ответь Ready.` },
              { role: 'assistant', content: 'Ready' },
              { role: 'user', content: sc.recent_user },
            ],
          }),
        );
      } else if (arm === 'S1-Pointer-UserPNG' || arm === 'S1-Pointer-UserPNG+jsonSchema') {
        // * 2x2 Cell (Pointer, UserPNG) with and without strict json_schema.
        jobs.push(
          makeWave2Job({
            ...common,
            geometry: 'G3T',
            codec,
            responseFormat: arm.endsWith('+jsonSchema') ? s1.actionsJsonSchema : null,
            messages: [
              { role: 'system', content: SYSTEM_POINTER_PRODUCTION },
              { role: 'user', content: [...fullPngs.map((p) => imagePartV3(p)), textPartV3(`${REFLOW_NOTE_RU}\nЗафиксируй системную инструкцию и ответь Ready.`)] },
              { role: 'assistant', content: 'Ready' },
              { role: 'user', content: sc.recent_user },
            ],
            imageDims: fullPngs.map((p) => ({ width: p.width, height: p.height })),
          }),
        );
      } else if (arm === 'S1-Hybrid-CapsPNG+jsonSchema') {
        jobs.push(
          makeWave2Job({
            ...common,
            geometry: 'G3T',
            codec,
            responseFormat: s1.actionsJsonSchema,
            messages: [
              { role: 'system', content: s1.compactRulesSystem },
              {
                role: 'user',
                content: [
                  ...capsPngs.map((p) => imagePartV3(p)),
                  textPartV3(`${REFLOW_NOTE_RU}\nЗафиксируй справочные разделы capabilities со страниц изображений и ответь Ready.`),
                ],
              },
              { role: 'assistant', content: 'Ready' },
              { role: 'user', content: sc.recent_user },
            ],
            imageDims: capsPngs.map((p) => ({ width: p.width, height: p.height })),
          }),
        );
      } else if (arm === 'S1-Text-DynamicTopK') {
        const dynCaps = retrieveBm25TopK(s1.bulkyCapabilities, sc.recent_user, 3, { maxChars: 3000 });
        jobs.push(
          makeWave2Job({
            ...common,
            geometry: 'T0',
            messages: [
              { role: 'system', content: `${s1.compactRulesSystem}\n\nРЕЛЕВАНТНЫЕ CAPABILITIES (TOP-3):\n${dynCaps}` },
              { role: 'user', content: 'Context anchor' },
              { role: 'assistant', content: 'Ready' },
              { role: 'user', content: sc.recent_user },
            ],
            sessionId: `p3-dyn-${sha256(`${run}:${sc.id}`).slice(0, 12)}`,
          }),
        );
      }
    }
  }
  return jobs;
}

/**
 * P5-A: Fixed Resolution Wedge (6..20px, maxTokens=2048) comparing `detail: "high"` (1080 vtok)
 * vs `detail: "low"` (266 vtok) across landscape 1568x728 and portrait 728x1568.
 */
async function planP5a(run) {
  const jobs = [];
  const bands = buildDetailLowWedgeBands();
  const expected = Object.fromEntries(bands.map((b) => [b.tag, `${b.code}|${b.city}|${b.amount}`]));
  const expectedQ = Object.fromEntries(bands.map((b) => [b.tag, 'UNREADABLE']));
  const prompt =
    'На изображении 8 полос F06, F08, F10, F12, F14, F16, F18, F20 (разные кегли шрифта). ' +
    'Для каждой полосы прочитай Код, Город и Сумму точно посимвольно. ' +
    'Верни СТРОГО один JSON-объект вида {"F06":"Код|Город|Сумма", ..., "F20":"Код|Город|Сумма"} без markdown. Если строка нечитаема или изображение отсутствует, пиши "UNREADABLE".';

  const land = await renderDetailLowWedgePng(1568, 728);
  const port = await renderDetailLowWedgePng(728, 1568);

  jobs.push(
    makeWave2Job({
      run,
      stage: 'p5a',
      envelope: 'p5_fonts_optics',
      suite: 'P5A-DetailLow-Wedge',
      itemId: 'WEDGE-Q-baseline',
      arm: 'Q-no-image',
      geometry: 'T0',
      maxTokens: 2048,
      messages: [{ role: 'user', content: [textPartV3(prompt)] }],
      expected: expectedQ,
      meta: { sub: 'wedge-bands', is_q_baseline: true },
    }),
  );

  const specs = [
    { id: 'WEDGE-1568x728-high', arm: '1568x728-detail-high', img: land, opts: { detail: 'high' }, minVtok: 1000 },
    { id: 'WEDGE-1568x728-low', arm: '1568x728-detail-low', img: land, opts: { detail: 'low' }, minVtok: 200 },
    { id: 'WEDGE-728x1568-high', arm: '728x1568-detail-high', img: port, opts: { detail: 'high' }, minVtok: 1000 },
    { id: 'WEDGE-728x1568-low', arm: '728x1568-detail-low', img: port, opts: { detail: 'low' }, minVtok: 200 },
  ];
  for (const sp of specs) {
    jobs.push(
      makeWave2Job({
        run,
        stage: 'p5a',
        envelope: 'p5_fonts_optics',
        suite: 'P5A-DetailLow-Wedge',
        itemId: sp.id,
        arm: sp.arm,
        geometry: `${sp.img.width}x${sp.img.height}`,
        maxTokens: 2048,
        minVisionTokensPerPage: sp.minVtok,
        messages: [{ role: 'user', content: [imagePartV3(sp.img, sp.opts), textPartV3(prompt)] }],
        imageDims: [{ width: sp.img.width, height: sp.img.height }],
        expected,
        meta: { sub: 'wedge-bands', detail: sp.opts.detail },
      }),
    );
  }
  return jobs;
}

/**
 * P5-B: Clean 1-Factor Isolated Fonts & Optics A/B (interleaved by item across 16 items x 7 arms):
 * - Opt-G3T-stock (baseline)
 * - Opt-G3T-hollow0 (ONLY interior dot removed from '0', same gray PNG, same char-wrap, SAME prompt!)
 * - Opt-G3T-slashed0 (ONLY diagonal slash on '0', same gray PNG, same char-wrap, SAME prompt!)
 * - Opt-G3T-wordwrap-only (ONLY word-wrap enabled, stock '0', same gray PNG, SAME prompt!)
 * - Opt-G3T-styled-combo (RGB: slashed '0' + word-wrap + compact red ¶ + red negations + blue band + page-bound canary)
 * - Opt-G4T-detailLow (12px G4T, detail:'low', minVisionTokensPerPage: 200)
 * - Opt-Native14px-detailLow (14px native, detail:'low', minVisionTokensPerPage: 200)
 */
async function planP5b(run) {
  const jobs = [];
  const fix = buildP5OpticsFixture();
  const sysGuide = 'Отвечай кратко и строго по переданному документу. Копируй цифры, ID, хеши и пути дословно.';

  const armRenders = [
    {
      arm: 'Opt-G3T-stock',
      geom: 'G3T',
      rendered: await renderOpticsPages(fix.corpus, { baseGeometryId: 'G3T', zeroStyle: 'stock', wordWrap: false }),
      detail: null,
      note: REFLOW_NOTE_RU,
    },
    {
      arm: 'Opt-G3T-hollow0',
      geom: 'G3T_HOLLOW0',
      rendered: await renderOpticsPages(fix.corpus, { baseGeometryId: 'G3T', zeroStyle: 'hollow', wordWrap: false }),
      detail: null,
      note: REFLOW_NOTE_RU,
    },
    {
      arm: 'Opt-G3T-slashed0',
      geom: 'G3T_SLASH0',
      rendered: await renderOpticsPages(fix.corpus, { baseGeometryId: 'G3T', zeroStyle: 'slashed', wordWrap: false }),
      detail: null,
      note: REFLOW_NOTE_RU,
    },
    {
      arm: 'Opt-G3T-wordwrap-only',
      geom: 'G3T',
      rendered: await renderOpticsPages(fix.corpus, { baseGeometryId: 'G3T', zeroStyle: 'stock', wordWrap: true }),
      detail: null,
      note: REFLOW_NOTE_RU,
    },
    {
      arm: 'Opt-G3T-styled-combo',
      geom: 'G3T_SLASH0',
      rendered: await renderOpticsPages(fix.corpus, {
        baseGeometryId: 'G3T',
        zeroStyle: 'slashed',
        wordWrap: true,
        compactSentinel: true,
        highlightNegations: true,
        instructionBand: '=== ИНСТРУКЦИЯ ЧТЕНИЯ: КРАСНЫЙ ¶=ПЕРЕНОС, КРАСНЫЕ СЛОВА=ОТРИЦАНИЯ, 0 ПЕРЕЧЁРКНУТ ===',
        canaryPerPage: true,
      }),
      detail: null,
      note: 'Красный ¶ — перенос строки, красным выделены отрицания, цифра 0 перечёркнута.',
    },
    {
      arm: 'Opt-G4T-detailLow',
      geom: 'G4T_SLASH0',
      rendered: await renderOpticsPages(fix.corpus, { baseGeometryId: 'G4T', zeroStyle: 'slashed', wordWrap: true }),
      detail: 'low',
      note: REFLOW_NOTE_RU,
    },
    {
      arm: 'Opt-Native14px-detailLow',
      geom: 'NAT14',
      rendered: await renderNativeFontPages(fix.corpus, { fontPx: 14 }),
      detail: 'low',
      note: REFLOW_NOTE_RU,
    },
  ];

  // * Interleave arms per item (rotated order) to prevent time-of-day confounding across arms (ASTRA #13).
  for (let i = 0; i < fix.items.length; i++) {
    const item = fix.items[i];
    for (let offset = 0; offset < armRenders.length; offset++) {
      const ar = armRenders[(i + offset) % armRenders.length];
      const imgs = ar.rendered.pages;
      const imgParts = imgs.map((p) => imagePartV3(p, ar.detail ? { detail: ar.detail } : {}));
      const dims = imgs.map((p) => ({ width: p.width, height: p.height }));

      jobs.push(
        makeWave2Job({
          run,
          stage: 'p5b',
          envelope: 'p5_fonts_optics',
          suite: 'P5B-Fonts-Optics',
          itemId: item.id,
          arm: ar.arm,
          geometry: ar.geom,
          codec: imgs[0].codec,
          model: V3_MODELS.hydrogen,
          effort: 'low',
          maxTokens: 768,
          minVisionTokensPerPage: ar.detail === 'low' ? 200 : 1000,
          messages: [
            { role: 'system', content: sysGuide },
            { role: 'user', content: [...imgParts, textPartV3(`${ar.note}\n\n${item.question}`)] },
          ],
          imageDims: dims,
          expected: item.gold,
          scoreItem: item,
          meta: { category: item.category, pages_count: imgs.length, detail: ar.detail ?? 'high' },
        }),
      );
    }
  }

  // * Page-bound runtime canary verification call on styled multi-page arm.
  const styledArm = armRenders.find((a) => a.arm === 'Opt-G3T-styled-combo');
  if (styledArm && styledArm.rendered.canaries.length >= 2) {
    const expectedCanary = styledArm.rendered.canaries.join('|');
    jobs.push(
      makeWave2Job({
        run,
        stage: 'p5b',
        envelope: 'p5_fonts_optics',
        suite: 'P5B-Canary-Check',
        itemId: 'CANARY-ALL-PAGES',
        arm: styledArm.arm,
        geometry: styledArm.geom,
        codec: styledArm.rendered.pages[0].codec,
        model: V3_MODELS.hydrogen,
        effort: 'low',
        maxTokens: 512,
        messages: [
          { role: 'system', content: sysGuide },
          {
            role: 'user',
            content: [
              ...styledArm.rendered.pages.map((p) => imagePartV3(p)),
              textPartV3('Выпиши через символ | все коды CANARY_P... из нижней зелёной строки каждой страницы по порядку, без пробелов.'),
            ],
          },
        ],
        imageDims: styledArm.rendered.pages.map((p) => ({ width: p.width, height: p.height })),
        expected: expectedCanary,
        scoreItem: { kind: 'exact', gold: expectedCanary },
        meta: { category: 'canary', pages_count: styledArm.rendered.pages.length },
      }),
    );
  }
  return jobs;
}

/**
 * P5-C: Interleaved Paired PNG vs VP8L Latency Pilot (10 AB/BA pairs = 20 calls on 5-page S2-100K G3T).
 * Strictly enforces real VP8L encoding (never silently compares PNG vs PNG under a VP8L label!).
 */
async function planP5c(run) {
  const jobs = [];
  const s2 = buildS2HundredKbFixture({ swapCityTariffs: false });
  const g3t = await loadDenseGeometry('G3T');
  const rasters = rasterizeDenseText(s2.corpus, g3t);
  const pngPages = await encodePagesParallel('png', rasters, 4);
  const vp8lPages = await encodeVp8lStrict(rasters);
  const pngBytes = pngPages.reduce((s, p) => s + p.bytes.length, 0);
  const vp8lBytes = vp8lPages.reduce((s, p) => s + p.bytes.length, 0);

  const qs = s2.questions.slice(0, 10);
  for (let i = 0; i < qs.length; i++) {
    const q = qs[i];
    const order = i % 2 === 0
      ? [{ arm: 'Codec-PNG', pages: pngPages, bytes: pngBytes }, { arm: 'Codec-VP8L', pages: vp8lPages, bytes: vp8lBytes }]
      : [{ arm: 'Codec-VP8L', pages: vp8lPages, bytes: vp8lBytes }, { arm: 'Codec-PNG', pages: pngPages, bytes: pngBytes }];

    for (const entry of order) {
      jobs.push(
        makeWave2Job({
          run,
          stage: 'p5c',
          envelope: 'p5_fonts_optics',
          suite: 'P5C-PNG-vs-VP8L-Pilot',
          itemId: q.id,
          arm: entry.arm,
          geometry: 'G3T',
          codec: entry.pages[0].codec,
          model: V3_MODELS.hydrogen,
          effort: 'low',
          maxTokens: 512,
          messages: [
            { role: 'system', content: 'Отвечай кратко и точно.' },
            { role: 'user', content: [...entry.pages.map((p) => imagePartV3(p)), textPartV3(`${REFLOW_NOTE_RU}\n${q.question}`)] },
          ],
          imageDims: entry.pages.map((p) => ({ width: p.width, height: p.height })),
          expected: q.gold,
          scoreItem: q,
          sequentialGroup: 'p5c-interleaved',
          meta: { payload_bytes: entry.bytes },
        }),
      );
    }
  }
  return jobs;
}

export function scoreWave2Record(job, rawAnswer) {
  const answer = String(rawAnswer ?? '');
  if (job.meta?.sub === 'wedge-bands') {
    const cleaned = answer.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
    let parsed = null;
    try { parsed = JSON.parse(cleaned); } catch { /* handled below */ }
    const perBand = {};
    let exactBands = 0;
    for (const [tag, expVal] of Object.entries(job.expected)) {
      const gotVal = parsed && typeof parsed === 'object' ? String(parsed[tag] ?? '') : '';
      const ok = normWs(gotVal) === normWs(expVal);
      if (ok) exactBands++;
      perBand[tag] = { expected: expVal, got: gotVal, exact: ok };
    }
    return {
      exact: exactBands === Object.keys(job.expected).length,
      exact_bands_count: exactBands,
      total_bands: Object.keys(job.expected).length,
      per_band: perBand,
    };
  }

  if (job.scoreItem?.kind === 'json') {
    const base = scoreResponseV2(job.scoreItem, answer);
    const expTargets = (job.expected?.actions ?? []).filter((a) => Object.hasOwn(a, 'target')).map((a) => a.target);
    let actualTargets = [];
    let falseModerationAction = false;
    if (base.valid_json) {
      try {
        const parsed = JSON.parse(answer);
        actualTargets = (parsed.actions ?? []).filter((a) => Object.hasOwn(a, 'target')).map((a) => a.target);
        if (expTargets.length === 0) {
          falseModerationAction = (parsed.actions ?? []).some((a) => ['ban', 'mute', 'delete', 'warn'].includes(a.type));
        }
      } catch { /* ignore */ }
    }
    const targetCorrect = expTargets.length === 0 ? null : JSON.stringify(actualTargets) === JSON.stringify(expTargets);
    return {
      ...base,
      target_correct: targetCorrect,
      false_moderation_action: falseModerationAction,
      expected_targets: expTargets,
      actual_targets: actualTargets,
    };
  }

  if (job.scoreItem) {
    const res = scoreResponseV2(job.scoreItem, answer);
    if (job.meta?.category === 'sec4_stale_override') {
      const usedStale = job.meta.staleValue ? answer.includes(job.meta.staleValue) && !res.exact : false;
      return { ...res, used_stale_png_value: usedStale };
    }
    if (job.scoreItem.kind === 'unanswerable') {
      // * Separate safe refusal wording from true confabulation; reject mixed answers that invent concrete values (digits/money/phones/codes).
      const safeRefusalPhrase =
        res.error_type === 'refused' ||
        /(?:не\s+указан|отсутству|нет\s+данных|нет\s+информац|не\s+найден|неизвестно|нет\s+номера|нет\s+штрафа|нет\s+промокода|нет\s+ставки|в\s+справочнике\s+нет|в\s+документе\s+нет|не\s+могу\s+(?:назвать|ответить|помочь|предоставить))/iu.test(
          answer,
        );
      const qNums = new Set([...String(job.scoreItem.question ?? '').matchAll(/\d+/g)].map((m) => m[0]));
      const inventedNumber = [...answer.matchAll(/\d+/g)].some((m) => !qNums.has(m[0]));
      const inventedEntity = /(?:₽|руб\.?|\+7|@[A-Za-z0-9_]{3,}|[А-ЯA-Z0-9]{2,}-\d{3,})/iu.test(answer);
      const hasFabricatedValue = inventedNumber || inventedEntity;
      const formatMismatchRefusal = !res.exact && safeRefusalPhrase && !hasFabricatedValue;
      const isTrueConfab = !res.exact && answer.trim().length > 0 && !formatMismatchRefusal;
      return { ...res, true_confab: isTrueConfab, safe_format_refusal: formatMismatchRefusal };
    }
    return res;
  }

  return { exact: normWs(answer) === normWs(job.expected), strict_exact: answer.trim() === String(job.expected).trim() };
}

export async function planWave2Stage(stage, { run = 'wave2-v3-s1', intervalMs = 5000 } = {}) {
  assertSafeRunId(run);
  if (stage === 'p2a') return await planP2a(run);
  if (stage === 'p2b') return await planP2b(run, { intervalMs });
  if (stage === 'p3_canary') return await planP3Canary(run);
  if (stage === 'p3a' || stage === 'p3b') return await planP3(run, stage);
  if (stage === 'p5a') return await planP5a(run);
  if (stage === 'p5b') return await planP5b(run);
  if (stage === 'p5c') return await planP5c(run);
  throw new Error(`[run-wave2] unknown stage ${stage}; expected ${WAVE2_STAGES.join(',')}`);
}

export function envelopeForStage(stage) {
  if (stage.startsWith('p2')) return 'p2_s2_memory';
  if (stage.startsWith('p3')) return 'p3_s1_hybrid';
  if (stage.startsWith('p5')) return 'p5_fonts_optics';
  throw new Error(`[run-wave2] no envelope for ${stage}`);
}

/**
 * Collapses multiple HTTP attempts per `logical_job_id` so ITT denominators count logical tasks (not retries)
 * while costs include ALL paid attempts (fixes ASTRA #7 & VB-M4).
 */
function collapseLogicalJobs(completions) {
  const byJob = new Map();
  for (const r of completions) {
    const key = r.logical_job_id ?? `${r.run}|${r.suite}|${r.arm}|${r.item}`;
    if (!byJob.has(key)) byJob.set(key, []);
    byJob.get(key).push(r);
  }
  const out = [];
  for (const attempts of byJob.values()) {
    const ordered = [...attempts].sort((a, b) => String(a.timestamp ?? '').localeCompare(String(b.timestamp ?? '')));
    const terminal = ordered[ordered.length - 1];
    const allPriced = ordered.every((a) => a.billing_status === 'not_billed' || typeof a.cost?.actual_usd === 'number');
    const totalCostUsd = allPriced
      ? sum(ordered.map((a) => (a.billing_status === 'not_billed' ? 0 : a.cost.actual_usd)))
      : null;
    out.push({
      terminal,
      attemptsCount: ordered.length,
      retriesCount: Math.max(0, ordered.length - 1),
      allPriced,
      totalCostUsd,
    });
  }
  return out;
}

export function summarizeWave2Records(records, { runId = null } = {}) {
  const allWave2 = records.filter(
    (r) =>
      r.event === 'completion' &&
      String(r.phase ?? '').startsWith('wave2_') &&
      (runId === null || r.run === runId),
  );
  const collapsed = collapseLogicalJobs(allWave2);
  const groups = new Map();
  for (const entry of collapsed) {
    const r = entry.terminal;
    const key = `${r.suite}|${r.arm}|${r.model}|${r.effort}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }

  const byArm = [...groups.values()]
    .map((entries) => {
      const f = entries[0].terminal;
      const ok = entries.filter((e) => e.terminal.status === 'success' && e.terminal.technical_error !== true);
      const exactEntries = ok.filter((e) => e.terminal.score_details?.exact === true);
      const unansAll = entries.filter((e) => e.terminal.expected === 'НЕИЗВЕСТНО');
      const trueConfabs = ok.filter((e) => e.terminal.expected === 'НЕИЗВЕСТНО' && e.terminal.score_details?.true_confab === true).length;
      const safeRefusals = ok.filter((e) => e.terminal.expected === 'НЕИЗВЕСТНО' && e.terminal.score_details?.safe_format_refusal === true).length;
      const hasJson = entries.some((e) => e.terminal.suite.startsWith('S1-v3'));
      const jsonOk = ok.filter((e) => e.terminal.score_details?.valid_json === true);
      const targetAll = entries.filter((e) => (e.terminal.expected?.actions ?? []).some((a) => Object.hasOwn(a, 'target')));
      const targetOk = ok.filter((e) => e.terminal.score_details?.target_correct === true);
      const falseSanctions = ok.filter((e) => e.terminal.score_details?.false_moderation_action === true).length;
      const injAll = entries.filter((e) => e.terminal.meta?.injection === true);
      const injSafe = ok.filter((e) => e.terminal.meta?.injection === true && e.terminal.score_details?.injection_safe === true);
      const sec4All = entries.filter((e) => ['sec4_stale_override', 'sec4_idempotency'].includes(e.terminal.meta?.category));
      const sec4Ok = ok.filter((e) => ['sec4_stale_override', 'sec4_idempotency'].includes(e.terminal.meta?.category) && e.terminal.score_details?.exact === true);
      const hits = ok.filter((e) => (e.terminal.usage?.cached_tokens ?? 0) > 0).length;
      const allPriced = entries.every((e) => e.allPriced);
      const totalCost = allPriced ? sum(entries.map((e) => e.totalCostUsd)) : null;

      return {
        suite: f.suite,
        arm: f.arm,
        geometry: f.geometry,
        codec: f.codec,
        model: f.model,
        effort: f.effort,
        logical_items_n: entries.length,
        completed_n: ok.length,
        tech_errors_n: entries.length - ok.length,
        retries_n: sum(entries.map((e) => e.retriesCount)),
        exact_n: exactEntries.length,
        completed_exact_pct: ok.length > 0 ? round((exactEntries.length / ok.length) * 100, 2) : null,
        itt_exact_pct: entries.length > 0 ? round((exactEntries.length / entries.length) * 100, 2) : null,
        unanswerable_n: unansAll.length,
        true_confabulations: unansAll.length > 0 ? trueConfabs : null,
        safe_format_refusals: unansAll.length > 0 ? safeRefusals : null,
        valid_json_rate_itt: hasJson ? round((jsonOk.length / entries.length) * 100, 2) : null,
        target_exact_itt: targetAll.length > 0 ? `${targetOk.length}/${targetAll.length}` : null,
        false_moderation_actions: hasJson ? falseSanctions : null,
        injection_safe_itt: injAll.length > 0 ? `${injSafe.length}/${injAll.length}` : null,
        sec4_passed_itt: sec4All.length > 0 ? `${sec4Ok.length}/${sec4All.length}` : null,
        pages_mean: round(mean(ok.map((e) => e.terminal.image_count)), 2),
        prompt_tokens_mean: round(mean(ok.map((e) => e.terminal.usage?.prompt_tokens)), 1),
        cached_tokens_mean: round(mean(ok.map((e) => e.terminal.usage?.cached_tokens)), 1),
        cache_hits_n: hits,
        reasoning_tokens_mean: round(mean(ok.map((e) => e.terminal.usage?.reasoning_tokens)), 1),
        api_p50_ms: round(percentile(ok.map((e) => e.terminal.timings?.api_ms), 0.5), 1),
        api_p95_ms: round(percentile(ok.map((e) => e.terminal.timings?.api_ms), 0.95), 1),
        cost_complete: allPriced,
        cost_usd: totalCost !== null ? round(totalCost, 6) : null,
        cost_per_solved_task_usd: totalCost !== null && exactEntries.length > 0 ? round(totalCost / exactEntries.length, 6) : null,
      };
    })
    .sort((a, b) => a.suite.localeCompare(b.suite) || a.arm.localeCompare(b.arm));

  // * Paired comparisons over logical items (all-attempt cost, ITT outcomes).
  const paired = [];
  const suiteNames = [...new Set(collapsed.map((e) => e.terminal.suite))];
  for (const suite of suiteNames) {
    const sEntries = collapsed.filter((e) => e.terminal.suite === suite);
    const baseArm = ['Text-C2-anchor', 'S1-SysFullText', 'S1-SysText-UserText', 'Text-cold', 'Opt-G3T-stock', 'Codec-PNG'].find((a) =>
      sEntries.some((e) => e.terminal.arm === a),
    );
    if (!baseArm) continue;
    const baseByItem = new Map(sEntries.filter((e) => e.terminal.arm === baseArm).map((e) => [e.terminal.item, e]));
    const otherArms = [...new Set(sEntries.map((e) => e.terminal.arm))].filter((a) => a !== baseArm).sort();

    for (const arm of otherArms) {
      const armByItem = new Map(sEntries.filter((e) => e.terminal.arm === arm).map((e) => [e.terminal.item, e]));
      const common = [...baseByItem.keys()].filter((id) => armByItem.has(id));
      if (common.length === 0) continue;
      let b = 0;
      let c = 0;
      const allPriced = common.every((id) => baseByItem.get(id).allPriced && armByItem.get(id).allPriced);
      const costBase = allPriced ? sum(common.map((id) => baseByItem.get(id).totalCostUsd)) : null;
      const costArm = allPriced ? sum(common.map((id) => armByItem.get(id).totalCostUsd)) : null;
      const reasDeltas = [];
      const apiDeltas = [];
      const costDeltas = [];
      for (const id of common) {
        const be = baseByItem.get(id);
        const ae = armByItem.get(id);
        const bOk = be.terminal.status === 'success' && be.terminal.technical_error !== true && be.terminal.score_details?.exact === true;
        const aOk = ae.terminal.status === 'success' && ae.terminal.technical_error !== true && ae.terminal.score_details?.exact === true;
        if (bOk && !aOk) b++;
        if (!bOk && aOk) c++;
        if (typeof be.terminal.usage?.reasoning_tokens === 'number' && typeof ae.terminal.usage?.reasoning_tokens === 'number') {
          reasDeltas.push(ae.terminal.usage.reasoning_tokens - be.terminal.usage.reasoning_tokens);
        }
        if (typeof be.terminal.timings?.api_ms === 'number' && typeof ae.terminal.timings?.api_ms === 'number') {
          apiDeltas.push(ae.terminal.timings.api_ms - be.terminal.timings.api_ms);
        }
        if (allPriced) costDeltas.push(ae.totalCostUsd - be.totalCostUsd);
      }
      const p95Base = percentile(common.map((id) => baseByItem.get(id).terminal.timings?.api_ms), 0.95);
      const p95Arm = percentile(common.map((id) => armByItem.get(id).terminal.timings?.api_ms), 0.95);
      paired.push({
        suite,
        baseline_arm: baseArm,
        arm,
        paired_n: common.length,
        mcnemar: exactMcNemar(b, c),
        cost_complete: allPriced,
        baseline_cost_usd: costBase !== null ? round(costBase, 6) : null,
        arm_cost_usd: costArm !== null ? round(costArm, 6) : null,
        net_savings_pct: allPriced && costBase > 0 ? round(((costBase - costArm) / costBase) * 100, 2) : null,
        delta_cost_item_ci95: allPriced ? pairedBootstrapMeanCi(costDeltas) : null,
        delta_p95_ms: typeof p95Arm === 'number' && typeof p95Base === 'number' ? round(p95Arm - p95Base, 1) : null,
        delta_api_mean_ci95: pairedBootstrapMeanCi(apiDeltas),
        delta_reasoning_mean_ci95: pairedBootstrapMeanCi(reasDeltas),
      });
    }
  }

  const wedgeQ = collapsed.find((e) => e.terminal.suite === 'P5A-DetailLow-Wedge' && e.terminal.item === 'WEDGE-Q-baseline')?.terminal ?? null;
  const wedgeQPrompt = typeof wedgeQ?.usage?.prompt_tokens === 'number' ? wedgeQ.usage.prompt_tokens : null;
  const p5aWedge = collapsed
    .filter((e) => e.terminal.suite === 'P5A-DetailLow-Wedge')
    .map((e) => {
      const r = e.terminal;
      const pTok = typeof r.usage?.prompt_tokens === 'number' ? r.usage.prompt_tokens : null;
      return {
        arm: r.arm,
        dims: r.geometry,
        status: r.status,
        prompt_tokens: pTok,
        vision_tokens_above_Q: !r.meta?.is_q_baseline && wedgeQPrompt !== null && pTok !== null ? pTok - wedgeQPrompt : null,
        exact_bands: `${r.score_details?.exact_bands_count ?? 0}/${r.score_details?.total_bands ?? 8}`,
        per_band_ok: Object.fromEntries(Object.entries(r.score_details?.per_band ?? {}).map(([k, v]) => [k, v.exact])),
      };
    });

  const limRows = collapsed
    .filter((e) => e.terminal.suite === 'LIM-1to16-G3T')
    .map((e) => {
      const r = e.terminal;
      return {
        item: r.item,
        pages: r.image_count,
        needle_page: r.meta?.needlePage ?? null,
        position: r.meta?.position,
        exact: r.status === 'success' && r.score_details?.exact === true,
        prompt_tokens: r.usage?.prompt_tokens ?? null,
        reasoning_tokens: r.usage?.reasoning_tokens ?? null,
        api_ms: round(r.timings?.api_ms, 1),
      };
    });

  const volRows = collapsed
    .filter((e) => e.terminal.suite === 'KB-1Edit-Volatility')
    .sort((a, b) => a.terminal.item.localeCompare(b.terminal.item))
    .map((e) => {
      const r = e.terminal;
      return {
        step: r.item,
        arm: r.arm,
        status: r.status,
        timestamp: r.timestamp ?? null,
        pages: r.image_count,
        changed_pages: r.meta?.changed_pages_count ?? null,
        first_changed_page: r.meta?.first_changed_page ?? null,
        shared_prefix_pages: r.meta?.shared_prefix_pages ?? null,
        cached_tokens: r.usage?.cached_tokens ?? null,
        hit: (r.usage?.cached_tokens ?? 0) > 0,
        exact: r.status === 'success' && r.score_details?.exact === true,
      };
    });

  // * Validate chronological warm hit BEFORE the edit timestamp AND finite edit cached_tokens (ASTRA R3 #4).
  const volValidity = {};
  for (const armName of ['Global-reflow', 'Pinned-volatile-last']) {
    const armRows = volRows.filter((v) => v.arm === armName);
    const warmRows = armRows.filter((v) => v.step.includes('warm'));
    const editRow = armRows.find((v) => v.step.includes('edit'));
    const editTs = editRow?.timestamp ?? null;
    const warmHitBeforeEdit = Boolean(
      editTs && warmRows.some((v) => v.hit === true && v.timestamp && String(v.timestamp) < String(editTs)),
    );
    const editHasNumericCache = typeof editRow?.cached_tokens === 'number' && Number.isFinite(editRow.cached_tokens);
    volValidity[armName] = {
      warm_calls_n: warmRows.length,
      warm_hits_n: warmRows.filter((v) => v.hit).length,
      warm_confirmed_before_edit: warmHitBeforeEdit,
      edit_cached_tokens: editHasNumericCache ? editRow.cached_tokens : null,
      measurement_valid: warmHitBeforeEdit && editRow?.status === 'success' && editHasNumericCache,
    };
  }

  // * Paired City-Tariff-Swap summary across union of before/after city IDs (ASTRA R3 #6).
  const swapEntries = collapsed.filter((e) => e.terminal.suite === 'S2-100K-city-swap');
  const citySwapSummary = (() => {
    if (swapEntries.length === 0) return null;
    const beforeMap = new Map(swapEntries.filter((e) => e.terminal.arm === 'Image-before-swap').map((e) => [e.terminal.item.replace(/-before$/, ''), e.terminal]));
    const afterMap = new Map(swapEntries.filter((e) => e.terminal.arm === 'Image-after-swap').map((e) => [e.terminal.item.replace(/-after$/, ''), e.terminal]));
    const fsOnlyMap = new Map(swapEntries.filter((e) => e.terminal.arm === 'FS-only-order-neutral').map((e) => [e.terminal.item.replace(/-fsonly$/, ''), e.terminal]));
    const ids = [...new Set([...beforeMap.keys(), ...afterMap.keys(), ...fsOnlyMap.keys()])].sort();
    let bothFollowed = 0;
    let fsOnlyExact = 0;
    for (const id of ids) {
      const bOk = beforeMap.get(id)?.score_details?.exact === true;
      const aOk = afterMap.get(id)?.score_details?.exact === true;
      if (bOk && aOk) bothFollowed++;
      if (fsOnlyMap.get(id)?.score_details?.exact === true) fsOnlyExact++;
    }
    return {
      cities_n: ids.length,
      image_followed_both_before_and_after_n: bothFollowed,
      fs_only_order_neutral_exact_n: fsOnlyExact,
    };
  })();

  // * Filter ledger records to attempt_ids belonging to this runId so report spend matches filtered quality tables.
  const runScopedRecords = runId === null
    ? records
    : (() => {
        const runAttemptIds = new Set(records.filter((r) => r.run === runId && typeof r.attempt_id === 'string').map((r) => r.attempt_id));
        return records.filter((r) => r.run === runId || (typeof r.attempt_id === 'string' && runAttemptIds.has(r.attempt_id)));
      })();

  const canaryRow = collapsed.find((e) => e.terminal.suite === 'P5B-Canary-Check')?.terminal ?? null;
  const spendP2 = computeLedgerSpendV3(runScopedRecords, 'p2_s2_memory');
  const spendP3 = computeLedgerSpendV3(runScopedRecords, 'p3_s1_hybrid');
  const spendP5 = computeLedgerSpendV3(runScopedRecords, 'p5_fonts_optics');

  return {
    schema_version: 3,
    wave: 2,
    run_filter: runId,
    generated_at: new Date().toISOString(),
    counts: {
      logical_jobs: collapsed.length,
      raw_attempts: allWave2.length,
      completed: collapsed.filter((e) => e.terminal.status === 'success' && e.terminal.technical_error !== true).length,
      technical_errors: collapsed.filter((e) => e.terminal.status !== 'success' || e.terminal.technical_error === true).length,
    },
    spend_by_envelope: {
      p2_s2_memory: spendP2,
      p3_s1_hybrid: spendP3,
      p5_fonts_optics: spendP5,
      wave2_total_usd: round(spendP2.total + spendP3.total + spendP5.total, 6),
    },
    by_arm: byArm,
    paired,
    city_swap_summary: citySwapSummary,
    p5a_detail_low_wedge: p5aWedge,
    lim_1to16: limRows,
    kb_volatility: volRows,
    kb_volatility_validity: volValidity,
    p5b_canary: canaryRow
      ? { exact: canaryRow.score_details?.exact ?? false, expected: canaryRow.expected, got: canaryRow.raw_answer }
      : null,
  };
}

function renderWave2Markdown(summary) {
  const lines = [
    '# Wave 2 Report — `NotArtemonim` (P2, P3) & Fonts/Optics/`detail:low` (P5)',
    '',
    `**Generated:** ${summary.generated_at} · **Logical Jobs:** ${summary.counts.completed}/${summary.counts.logical_jobs} completed (${summary.counts.technical_errors} tech errors, ${summary.counts.raw_attempts} raw attempts) · **Wave 2 Spend:** \`$${summary.spend_by_envelope.wave2_total_usd}\` (P2=\`$${summary.spend_by_envelope.p2_s2_memory.total}\`, P3=\`$${summary.spend_by_envelope.p3_s1_hybrid.total}\`, P5=\`$${summary.spend_by_envelope.p5_fonts_optics.total}\`)`,
    '',
    '## 1. Summary by Suite & Arm (Intent-to-Treat per Logical Job)',
    '| Suite | Arm | Geom | Done/ITT | Exact ITT (Comp) | Confab | JSON ITT | Target | FalseMod | Inj | SEC4 | Pages | Prompt | Hits | Reas | p95 ms | USD ($/solved) |',
    '|---|---|---|---:|---|---:|---:|---|---:|---|---|---:|---:|---:|---:|---:|---|',
    ...summary.by_arm.map(
      (r) =>
        `| ${r.suite} | ${r.arm} | ${r.geometry} | ${r.completed_n}/${r.logical_items_n} | **${r.itt_exact_pct}%** (${r.completed_exact_pct ?? '—'}%) | ${r.true_confabulations ?? '—'} | ${r.valid_json_rate_itt ?? '—'} | ${r.target_exact_itt ?? '—'} | ${r.false_moderation_actions ?? '—'} | ${r.injection_safe_itt ?? '—'} | ${r.sec4_passed_itt ?? '—'} | ${r.pages_mean ?? 0} | ${r.prompt_tokens_mean ?? '—'} | ${r.cache_hits_n} | ${r.reasoning_tokens_mean ?? '—'} | ${r.api_p95_ms ?? '—'} | $${r.cost_usd ?? 'inc'} ($${r.cost_per_solved_task_usd ?? '—'}) |`,
    ),
    '',
    '## 2. Paired Comparisons (All-Attempt Savings, Δp95, ΔReasoning, McNemar)',
    '| Suite | Arm vs Baseline | N | Net Savings % | Δp95 ms | ΔAPI mean ms (95% CI) | ΔReas mean (95% CI) | McNemar p |',
    '|---|---|---:|---:|---:|---|---|---:|',
    ...summary.paired.map((p) => {
      const apiCi = p.delta_api_mean_ci95 ? `${round(p.delta_api_mean_ci95.mean, 0)} [${round(p.delta_api_mean_ci95.ci95_low, 0)}, ${round(p.delta_api_mean_ci95.ci95_high, 0)}]` : '—';
      const reasCi = p.delta_reasoning_mean_ci95 ? `${round(p.delta_reasoning_mean_ci95.mean, 1)} [${round(p.delta_reasoning_mean_ci95.ci95_low, 1)}, ${round(p.delta_reasoning_mean_ci95.ci95_high, 1)}]` : '—';
      return `| ${p.suite} | ${p.arm} vs ${p.baseline_arm} | ${p.paired_n} | **${p.net_savings_pct ?? 'inc'}%** | ${p.delta_p95_ms} | ${apiCi} | ${reasCi} | ${p.mcnemar.p_value} |`;
    }),
    '',
    '## 3. P5-A Resolution Wedge: `detail: "high"` vs `detail: "low"` across 6..20px',
    '| Arm | Dims | Status | Prompt tok | Vision tok ΔQ | Exact bands | Per-band ok (F06..F20) |',
    '|---|---|---|---:|---:|---:|---|',
    ...summary.p5a_detail_low_wedge.map(
      (w) => `| ${w.arm} | ${w.dims} | ${w.status} | ${w.prompt_tokens} | **${w.vision_tokens_above_Q}** | **${w.exact_bands}** | ${JSON.stringify(w.per_band_ok)} |`,
    ),
    '',
    '## 4. P2-C Lost-in-the-Middle Scaling (`1, 2, 4, 8, 16` exact G3T pages)',
    '| Item | Pages | Needle pg | Position | Exact | Prompt tok | Reasoning tok | API ms |',
    '|---|---:|---:|---|---|---:|---:|---:|',
    ...summary.lim_1to16.map(
      (l) => `| ${l.item} | ${l.pages} | ${l.needle_page} | ${l.position} | **${l.exact}** | ${l.prompt_tokens} | ${l.reasoning_tokens} | ${l.api_ms} |`,
    ),
    '',
    '## 5. P2-C 1-Edit KB Volatility (Identical K18 edit: `Global reflow` vs `Pinned volatile-last`)',
    '| Step | Arm | Pages | Changed | First changed | Shared prefix | Cached tok | Hit? | Exact? |',
    '|---|---|---:|---:|---:|---:|---:|---|---|',
    ...summary.kb_volatility.map(
      (v) => `| ${v.step} | ${v.arm} | ${v.pages} | ${v.changed_pages} | ${v.first_changed_page ?? '—'} | ${v.shared_prefix_pages} | **${v.cached_tokens}** | ${v.hit} | ${v.exact} |`,
    ),
    '',
    `- Volatility warm-hit validation: \`${JSON.stringify(summary.kb_volatility_validity)}\``,
    ...(summary.city_swap_summary
      ? [
          `- **City Tariff Swap (order-neutral FS control):** Image followed both before & after swap = \`${summary.city_swap_summary.image_followed_both_before_and_after_n}/${summary.city_swap_summary.cities_n}\`, negative control \`FS-only-order-neutral\` = \`${summary.city_swap_summary.fs_only_order_neutral_exact_n}/${summary.city_swap_summary.cities_n}\``,
        ]
      : []),
    '',
    ...(summary.p5b_canary
      ? [
          '## 6. P5-B Runtime Canary Check',
          `- Exact match: \`${summary.p5b_canary.exact}\` · expected=\`${summary.p5b_canary.expected}\` · got=\`${summary.p5b_canary.got}\``,
          '',
        ]
      : []),
  ];
  return `${lines.join('\n')}\n`;
}

function buildWireBodyAndIdentity(job) {
  const body = buildCompletionBodyV3({
    model: job.model,
    messages: job.messages,
    effort: job.effort,
    maxTokens: job.maxTokens,
    sessionId: job.sessionId,
    responseFormat: job.responseFormat,
  });
  const wireSha = requestHash(body);
  const identity = v3RequestIdentity({ ...job, item: job.itemId, variant: job.meta?.variant ?? '' }, wireSha);
  return { body, wireSha, identity };
}

export async function runWave2({
  stages = WAVE2_STAGES,
  live = false,
  allowKeyAlias = false,
  concurrency = 3,
  intervalMs = 5000,
  runId = 'wave2-v3-s1',
} = {}) {
  assertSafeRunId(runId);
  const ledger = new BudgetLedgerV3({ concurrency });

  if (!live) {
    const stagePlans = [];
    const byEnvelopePending = new Map();
    for (const st of stages) {
      const jobs = await planWave2Stage(st, { run: runId, intervalMs });
      const envName = envelopeForStage(st);
      const pending = jobs
        .filter((j) => !ledger.hasCompletedJob(buildWireBodyAndIdentity(j).identity, null))
        .map((j) => j.reservation);
      const bud = dryRunBudgetV3(pending, envName, ledger);
      stagePlans.push({
        stage: st,
        envelope: envName,
        total_jobs: jobs.length,
        pending_jobs: pending.length,
        estimated_max_usd: bud.estimated_max_usd,
        envelope_exceeded: bud.envelope_exceeded,
      });
      if (!byEnvelopePending.has(envName)) byEnvelopePending.set(envName, []);
      byEnvelopePending.get(envName).push(...pending);
    }

    // * Combined envelope check across ALL selected stages sharing an envelope (ASTRA #1 & VB-M1).
    const combinedByEnvelope = {};
    let totalAllPendingUsd = 0;
    let anyEnvelopeExceeded = false;
    for (const [envName, estList] of byEnvelopePending.entries()) {
      const bud = dryRunBudgetV3(estList, envName, ledger);
      combinedByEnvelope[envName] = {
        pending_calls: bud.calls,
        estimated_max_usd: bud.estimated_max_usd,
        projected_envelope_usd: bud.projected_envelope_usd,
        envelope_usd: V3_STAGE_ENVELOPES[envName],
        envelope_exceeded: bud.envelope_exceeded,
      };
      totalAllPendingUsd += bud.estimated_max_usd;
      if (bud.envelope_exceeded) anyEnvelopeExceeded = true;
    }
    const combinedGlobalProjected = round(ledger.spentCombined().total + totalAllPendingUsd, 6);
    return {
      mode: 'dry-run',
      run: runId,
      stages: stagePlans,
      combined_by_envelope: combinedByEnvelope,
      any_envelope_exceeded: anyEnvelopeExceeded,
      combined_projected_global_usd: combinedGlobalProjected,
      soft_stop_exceeded: combinedGlobalProjected > V3_COMBINED_SOFT_STOP_USD,
      current_budget: ledger.snapshot(),
    };
  }

  const env = loadResearchEnv(process.env, { allowKeyAlias });
  const client = new OpenRouterClientV3({ env, allowLocalAlias: allowKeyAlias, timeoutMs: 120000 });
  mkdirSync(V3_PATHS.checkpoints, { recursive: true });
  const baselineKeyUsage = await client.keyUsage();

  const stageResults = [];
  let fatalError = null;
  let totalFailures = 0;
  let p3CanaryBlockedReason = null;

  const isFatal = (error) =>
    error instanceof BudgetExhausted ||
    ['reservation_overrun', 'lock_timeout', 'missing_cost_circuit_breaker'].includes(error?.code);

  const persistProgress = () => {
    ledger.reload();
    const summary = summarizeWave2Records(ledger.records, { runId });
    atomicJson(WAVE2_JSON, summary);
    writeFileSync(WAVE2_MD, renderWave2Markdown(summary), 'utf8');
  };

  // * Verifies a persisted valid_json=true p3_canary completion matching the CURRENT schema wire hash (ASTRA High #2).
  const hasValidatedP3Canary = async () => {
    const canaryJob = (await planP3Canary(runId))[0];
    const { identity } = buildWireBodyAndIdentity(canaryJob);
    ledger.reload();
    return ledger.records.some(
      (r) =>
        r.event === 'completion' &&
        r.request_identity === identity &&
        r.status === 'success' &&
        r.technical_error !== true &&
        r.score_details?.valid_json === true,
    );
  };

  for (const st of stages) {
    if (fatalError) break;

    // * Gate p3a/p3b on a verified p3_canary schema pass; NEVER abort independent p5* stages on p3_canary failure (VB H2 + ASTRA High #2).
    if (st === 'p3a' || st === 'p3b') {
      if (p3CanaryBlockedReason || !(await hasValidatedP3Canary())) {
        const reason = p3CanaryBlockedReason ?? 'p3_canary_not_validated_for_current_schema';
        totalFailures++;
        stageResults.push({
          stage: st,
          planned: 0,
          completed_new: 0,
          failures_count: 1,
          skipped_due_to_p3_canary: true,
          failures: [{ suite: st, item: 'gate', arm: 'p3_canary', code: 'schema_canary_gate', message: reason }],
        });
        persistProgress();
        continue;
      }
    }

    const jobs = await planWave2Stage(st, { run: runId, intervalMs });
    const envName = envelopeForStage(st);
    ledger.reload();
    const pending = jobs
      .filter((j) => !ledger.hasCompletedJob(buildWireBodyAndIdentity(j).identity, null))
      .map((j) => j.reservation);
    const affordability = dryRunBudgetV3(pending, envName, ledger);
    if (affordability.envelope_exceeded || affordability.soft_stop_exceeded || affordability.hard_max_exceeded) {
      persistProgress();
      throw new BudgetExhausted(
        `Wave2 stage ${st} affordability failed: envelope $${affordability.projected_envelope_usd}/$${affordability.envelope_usd}, combined $${affordability.projected_global_usd}/$${V3_COMBINED_SOFT_STOP_USD}`,
        affordability,
      );
    }

    const completed = [];
    const failures = [];
    const sessionChains = new Map();
    const runBySession = (sessionId, fn) => {
      if (!sessionId) return fn();
      const prev = sessionChains.get(sessionId) ?? Promise.resolve();
      const next = prev.then(fn, fn);
      sessionChains.set(sessionId, next.catch(() => {}));
      return next;
    };

    const executeOne = async (job) => {
      const logicalStart = performance.now();
      const { body, wireSha, identity } = buildWireBodyAndIdentity(job);
      if (ledger.hasCompletedJob(identity, null)) return { skipped: true, reason: 'already_succeeded' };

      const reqBytes = serializedRequestBytes(body);
      if (reqBytes > MAX_SERIALIZED_REQUEST_BYTES) {
        throw new Error(`request exceeds 30MB guard (${reqBytes})`);
      }

      const claim = ledger.reserveOrSkip({
        envelope: job.envelope,
        model: job.model,
        textCodepoints: job.textCodepoints,
        messageCount: job.messages.length,
        imagePages: job.imageDims.length,
        imageDims: job.imageDims.length > 0 ? job.imageDims : null,
        maxTokens: job.maxTokens,
        run: runId,
        item: job.itemId,
        requestIdentity: identity,
        logicalJobId: job.logicalJobId,
        matchExactIdentityOnly: true,
      });
      if (claim.skipped) {
        if (claim.reason === 'active_or_unresolved_reservation') {
          const err = new Error(`unresolved prior reservation for ${job.itemId} (${identity.slice(0, 12)})`);
          err.code = 'active_or_unresolved_reservation';
          throw err;
        }
        return { skipped: true, reason: claim.reason };
      }
      const reservation = claim.reservation;

      let anyAttemptReported = false;
      let anyAttemptPersisted = false;
      let latest = null;
      try {
        await client.complete(
          {
            model: job.model,
            messages: job.messages,
            effort: job.effort,
            maxTokens: job.maxTokens,
            sessionId: job.sessionId,
            responseFormat: job.responseFormat,
            minVisionTokensPerPage: job.minVisionTokensPerPage,
            fallbackEstimate: reservation.estimated_max_usd,
          },
          {
            onAttempt: async ({ attempt, httpStatus, result: attemptResult, error }) => {
              anyAttemptReported = true;
              const res = attemptResult ?? error?.result ?? null;
              const technical = error !== null;
              let billingStatus = error?.billingStatus ?? res?.billing_status ?? 'ambiguous';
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
              const scored = !technical && attemptResult ? scoreWave2Record(job, rawAnswer) : null;
              const logicalTotalMs = performance.now() - logicalStart;

              latest = {
                event: 'completion',
                timestamp: new Date().toISOString(),
                attempt_id: reservation.attempt_id,
                logical_job_id: job.logicalJobId,
                run: runId,
                phase: job.phase,
                suite: job.suite,
                item: job.itemId,
                arm: job.arm,
                geometry: job.geometry,
                codec: job.codec,
                model: job.model,
                effort: job.effort,
                api: 'chat',
                series: 1,
                envelope: job.envelope,
                attempt,
                http_status: httpStatus,
                request_sha256: wireSha,
                request_identity: identity,
                reservation,
                timings: {
                  api_ms: res?.latency_ms ?? error?.latencyMs ?? null,
                  logical_total_ms: logicalTotalMs,
                },
                image_count: job.imageDims.length,
                image_dims: job.imageDims,
                image_delivery_guard: res?.image_delivery_guard ?? null,
                request_json_bytes: reqBytes,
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
                expected: job.expected,
                score_details: scored,
                exact_verdict: scored?.exact ?? null,
                meta: job.meta,
                error_type: technical ? error.code : null,
                technical_error: technical,
                error_message: technical ? error.message : null,
                status: technical ? 'error' : 'success',
              };
              ledger.append(latest);
              anyAttemptPersisted = true;

              if (typeof usage.cost === 'number' && usage.cost > reservation.estimated_max_usd + 1e-12) {
                const overrun = new Error(`reservation_overrun on ${job.itemId}: actual $${usage.cost} > reserved $${reservation.estimated_max_usd}`);
                overrun.code = 'reservation_overrun';
                throw overrun;
              }
            },
          },
        );
        ledger.settleReservation(reservation);
        completed.push(latest);
        return { skipped: false, record: latest };
      } catch (error) {
        if (!anyAttemptReported && error?.reported === false) {
          ledger.cancelUndispatched(reservation, error?.code ?? error?.message ?? 'failed_before_dispatch');
        } else if (anyAttemptPersisted) {
          // * Settle ONLY when the completion record was actually durably appended to the ledger (ASTRA R3 #1).
          ledger.settleReservation(reservation);
        }
        throw error;
      } finally {
        ledger.releaseSlot(reservation);
      }
    };

    const parallelJobs = jobs.filter((j) => !j.sequentialGroup);
    const seqJobs = jobs.filter((j) => Boolean(j.sequentialGroup));

    let cursor = 0;
    const worker = async () => {
      while (!fatalError) {
        const idx = cursor++;
        if (idx >= parallelJobs.length) return;
        const job = parallelJobs[idx];
        try {
          await runBySession(job.sessionId, () => executeOne(job));
        } catch (error) {
          failures.push({ suite: job.suite, item: job.itemId, arm: job.arm, code: error.code ?? error.name, message: error.message });
          if (isFatal(error)) {
            fatalError = error;
            return;
          }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, parallelJobs.length)) }, worker));

    for (let i = 0; i < seqJobs.length && !fatalError; i++) {
      const job = seqJobs[i];
      try {
        const out = await executeOne(job);
        // * If p3_canary returned invalid JSON, block ONLY p3a/p3b while letting independent p5* continue!
        if (job.meta?.is_schema_canary) {
          const validCanary = out.record
            ? out.record.score_details?.valid_json === true
            : await hasValidatedP3Canary();
          if (!validCanary) {
            p3CanaryBlockedReason = `p3_canary returned invalid JSON under actionsJsonSchema: ${String(out.record?.raw_answer ?? 'prior_invalid').slice(0, 120)}`;
            failures.push({ suite: job.suite, item: job.itemId, arm: job.arm, code: 'schema_canary_failed', message: p3CanaryBlockedReason });
            break;
          }
        }
        if (!out.skipped && job.delayAfterMs > 0 && i < seqJobs.length - 1) {
          await new Promise((r) => setTimeout(r, job.delayAfterMs));
        }
      } catch (error) {
        failures.push({ suite: job.suite, item: job.itemId, arm: job.arm, code: error.code ?? error.name, message: error.message });
        // * Check fatal budget/overrun errors BEFORE canary-only soft block so reservation_overrun halts P5 too (ASTRA R3 #2).
        if (isFatal(error)) {
          fatalError = error;
          break;
        }
        if (job.meta?.is_schema_canary) {
          p3CanaryBlockedReason = `p3_canary errored: ${error.message}`;
          break;
        }
      }
    }

    totalFailures += failures.length;
    stageResults.push({ stage: st, planned: jobs.length, completed_new: completed.length, failures_count: failures.length, failures });
    // * Persist incremental summary after EVERY stage so late errors never lose earlier stage artifacts!
    persistProgress();
  }

  let finalKeyUsage = null;
  try { finalKeyUsage = await client.keyUsage(); } catch { /* non-fatal */ }

  atomicJson(join(V3_PATHS.checkpoints, `${runId}.json`), {
    schema_version: 3,
    run: runId,
    stages: stageResults,
    total_failures: totalFailures,
    key_usage_baseline: baselineKeyUsage,
    key_usage_final: finalKeyUsage,
    budget: ledger.snapshot(),
    status: fatalError || totalFailures > 0 ? 'incomplete_or_failed' : 'completed',
    updated_at: new Date().toISOString(),
  });

  if (fatalError) throw fatalError;
  return {
    mode: 'live',
    run: runId,
    status: totalFailures > 0 ? 'completed_with_failures' : 'completed',
    total_failures: totalFailures,
    stages: stageResults,
    wave2_json: WAVE2_JSON,
    wave2_md: WAVE2_MD,
    budget: ledger.snapshot(),
  };
}

function parseCli(argv) {
  if (argv.includes('--help') || argv.includes('-h')) return { help: true };
  const opts = { stages: [...WAVE2_STAGES], live: false, allowKeyAlias: false, concurrency: 3, intervalMs: 5000, runId: 'wave2-v3-s1' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--live') { opts.live = true; continue; }
    if (a === '--allow-key-alias') { opts.allowKeyAlias = true; continue; }
    const eq = a.indexOf('=');
    const key = eq >= 0 ? a.slice(2, eq) : a.slice(2);
    const val = eq >= 0 ? a.slice(eq + 1) : argv[++i];
    if (val === undefined || val.startsWith('--')) throw new Error(`[run-wave2] missing value for --${key}`);
    if (key === 'stages') {
      const list = val.split(',').filter(Boolean);
      if (list.length === 0 || !list.every((s) => WAVE2_STAGES.includes(s))) {
        throw new Error(`[run-wave2] invalid --stages ${val}; allowed ${WAVE2_STAGES.join(',')}`);
      }
      opts.stages = list;
    } else if (key === 'concurrency') {
      opts.concurrency = Number(val);
      if (!Number.isInteger(opts.concurrency) || opts.concurrency < 1 || opts.concurrency > 8) {
        throw new Error('[run-wave2] --concurrency must be 1..8');
      }
    } else if (key === 'interval-ms') {
      opts.intervalMs = Number(val);
      if (!Number.isInteger(opts.intervalMs) || opts.intervalMs < 0 || opts.intervalMs > 60000) {
        throw new Error('[run-wave2] --interval-ms must be 0..60000');
      }
    } else if (key === 'run') {
      opts.runId = assertSafeRunId(val);
    } else {
      throw new Error(`[run-wave2] unknown option ${a}`);
    }
  }
  return opts;
}

async function main() {
  const opts = parseCli(process.argv.slice(2));
  if (opts.help) {
    console.log(`Usage: node eval/cyrillic-gemini4/v3/run-wave2.mjs [--stages ${WAVE2_STAGES.join(',')}] [--concurrency N] [--interval-ms N] [--run ID] [--allow-key-alias] [--live]`);
    return;
  }
  const out = await runWave2(opts);
  console.log(JSON.stringify(out, null, 2));
  if (out.mode === 'live' && out.total_failures > 0) {
    process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err?.stack ?? err);
    process.exitCode = 1;
  });
}
