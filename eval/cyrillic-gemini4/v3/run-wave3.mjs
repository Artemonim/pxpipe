import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { MAX_SERIALIZED_REQUEST_BYTES } from '../webp.mjs';
import { encodePagesParallel, loadDenseGeometry, rasterizeDenseText } from '../v2/dense-renderer.mjs';
import { extractNonOracleExcerpt, loadFixtureV2 } from '../v2/fixtures-v2.mjs';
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
  V3_COMBINED_SOFT_STOP_USD,
  V3_MODELS,
  V3_PATHS,
  V3_STAGE_ENVELOPES,
} from './config-v3.mjs';
import { buildPageIndex, extractRussianFactsheetV3 } from './factsheet-v3.mjs';
import { buildS2HundredKbFixture } from './fixtures-v3.mjs';
import {
  buildE2ePatchTestsFixture,
  buildNoLiMaSymptomFixture,
  buildP7ColdMemoryHoldoutFixture,
  grepSymptomBaseline,
  verifyE2ePatch,
} from './fixtures-wave3.mjs';
import {
  renderCodeSpleenSharpMeta,
  renderLanguageAware,
  renderSelectiveHistoryCiPng,
} from './lang-aware-renderer.mjs';
import {
  OpenRouterClientV3,
  buildCompletionBodyV3,
  imagePartV3,
  serializedRequestBytes,
  textPartV3,
} from './openrouter-v3.mjs';
import { renderOpticsPages } from './optics-renderer.mjs';
import { exactMcNemar, pairedBootstrapMeanCi, percentile } from './p0-audit.mjs';
import { assertSafeRunId } from './run-wave2.mjs';

export const WAVE3_STAGES = Object.freeze(['p4a', 'p4b', 'p6', 'p7_confirm']);
const WAVE3_JSON = join(V3_PATHS.root, 'wave3-results.json');
const WAVE3_MD = join(V3_PATHS.root, 'WAVE3_REPORT.md');

function sha256(v) {
  return createHash('sha256').update(v).digest('hex');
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

export function envelopeForWave3Stage(stage) {
  if (stage.startsWith('p4')) return 'p4_techlead_neon';
  if (stage === 'p6') return 'p6_modalities_ops';
  if (stage === 'p7_confirm') return 'p7_confirm';
  throw new Error(`[run-wave3] unknown stage ${stage}`);
}

function makeWave3Job({
  run,
  stage,
  envelope,
  suite,
  itemId,
  arm,
  geometry = 'T0',
  codec = 'png',
  model = V3_MODELS.neon,
  effort = 'high',
  serviceTier = 'flex',
  maxTokens = 4096,
  reasoningMaxTokens = null,
  messages,
  imageDims = [],
  expected = null,
  scoreItem = null,
  sessionId = null,
  extraBody = null,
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
  const reservation = estimateV3RequestCost({
    model,
    serviceTier,
    textCodepoints: textChars,
    messageCount: messages.length,
    imagePages: imageDims.length,
    imageDims: imageDims.length > 0 ? imageDims : null,
    maxTokens,
  });

  // * Transparently record exact wire reasoning config (`max_tokens=N` vs `effort=<level>`).
  const reasoningConfig = reasoningMaxTokens !== null ? `max_tokens=${reasoningMaxTokens}` : `effort=${effort}`;
  const logicalJobId = v3LogicalJobId({
    run,
    phase: `wave3_${stage}`,
    suite,
    item: itemId,
    arm,
    geometry,
    codec,
    api: 'chat',
    series: 1,
    variant: `${serviceTier}:${reasoningConfig}:${meta.variant ?? ''}`,
  });

  return {
    run,
    stage,
    phase: `wave3_${stage}`,
    envelope,
    suite,
    itemId,
    arm,
    geometry,
    codec,
    model,
    effort: reasoningMaxTokens !== null ? null : effort,
    reasoningConfig,
    serviceTier,
    maxTokens,
    reasoningMaxTokens,
    messages,
    imageDims,
    expected,
    scoreItem,
    sessionId,
    extraBody,
    minVisionTokensPerPage,
    sequentialGroup,
    delayAfterMs,
    textCodepoints: textChars,
    meta,
    logicalJobId,
    reservation,
  };
}

async function encodeVp8lOrPng(rasters) {
  try {
    return await encodePagesParallel('webplossless', rasters, 4);
  } catch {
    return await encodePagesParallel('png', rasters, 4);
  }
}

/**
 * P4-A: TechleadBot `2B-v2` pilot on TARGET `google/gemini-4-neon` (`high` x 8 items x 6 arms + `xhigh` x 4 items x 3 arms).
 * - Uses EXACT `langAware.pageIndexText` derived from emitted LangAware pages (fixes ASTRA-H3 / VB-M3).
 * - Labels `Image-CodeSpleen-SharpMeta` accurately (ASCII SOURCE CODE in Spleen PNG; ТЗ+DIFF+CI+HISTORY text),
 *   while true §9.9 Selective Imaging (`Image-Selective-HistoryCiPNG`) runs in P4-B E2E with 18 KB sealed history+CI!
 * - Records `reasoning_config: 'max_tokens=1536'` transparently (without claiming `effort=high` on wire).
 */
async function planP4a(run) {
  const jobs = [];
  const tb2 = loadFixtureV2('suite-2b-v2.json');
  const g3t = await loadDenseGeometry('G3T');
  const neutralFsNote = 'Ниже приложен вспомогательный factsheet (хеши, коды ошибок, пути); всегда сверяй контекст по изображениям.';
  const spleenNote = 'ASCII-код и диффы отрендерены плотным шрифтом Spleen 5x8 (↵ = перенос строки), русские разделы — G3R (¶ = перенос строки).';

  const highItems = tb2.items.slice(0, 8);
  for (const item of highItems) {
    const fsV3 = extractRussianFactsheetV3(item.source, { fixtureId: item.id, maxChars: 3600 });
    const g3tPageIdx = buildPageIndex(item.source, g3t);
    const g3tHollow = await renderOpticsPages(item.source, { baseGeometryId: 'G3T', zeroStyle: 'hollow', wordWrap: false, codec: 'png' });
    const langAware = await renderLanguageAware(item.source, { cyrillicGeometry: 'G3R', keepShortCyrillicAsText: false });
    const codeSpleen = await renderCodeSpleenSharpMeta(item.source);
    const excerpt = extractNonOracleExcerpt(item.source);

    const common = {
      run,
      stage: 'p4a',
      envelope: 'p4_techlead_neon',
      suite: '2B-v2-Neon-high',
      itemId: item.id,
      model: V3_MODELS.neon,
      effort: 'high',
      maxTokens: 4096,
      expected: item.gold,
      scoreItem: item,
      meta: { language: item.language },
    };

    jobs.push(
      makeWave3Job({
        ...common,
        arm: 'Text-full',
        geometry: 'T0',
        messages: [{ role: 'user', content: `${item.source}\n\n${item.question}` }],
        sessionId: `p4a-tf-${sha256(`${run}:${item.id}`).slice(0, 12)}`,
      }),
    );
    jobs.push(
      makeWave3Job({
        ...common,
        arm: 'Text-excerpt',
        geometry: 'T0',
        messages: [{ role: 'user', content: `${excerpt}\n\n${item.question}` }],
      }),
    );
    jobs.push(
      makeWave3Job({
        ...common,
        arm: 'Image-G3T-hollow0+FSv3+PageIdx',
        geometry: 'G3T_HOLLOW0',
        messages: [
          {
            role: 'user',
            content: [
              textPartV3(g3tPageIdx.text),
              ...g3tHollow.pages.map((p) => imagePartV3(p)),
              textPartV3(`${REFLOW_NOTE_RU}\n${neutralFsNote}\n\n${fsV3.text}\n\n${item.question}`),
            ],
          },
        ],
        imageDims: g3tHollow.pages.map((p) => ({ width: p.width, height: p.height })),
      }),
    );
    jobs.push(
      makeWave3Job({
        ...common,
        arm: 'Image-LangAware+FSv3+PageIdx',
        geometry: 'LANG_AWARE',
        messages: [
          {
            role: 'user',
            content: [
              textPartV3(langAware.pageIndexText),
              ...langAware.pages.map((p) => imagePartV3(p)),
              textPartV3(`${spleenNote}\n${neutralFsNote}\n\n${fsV3.text}\n\n${item.question}`),
            ],
          },
        ],
        imageDims: langAware.pages.map((p) => ({ width: p.width, height: p.height })),
        meta: { language: item.language, ascii_pages: langAware.asciiPagesCount, cyr_pages: langAware.cyrPagesCount },
      }),
    );
    jobs.push(
      makeWave3Job({
        ...common,
        arm: 'Image-CodeSpleen-SharpMeta',
        geometry: 'CODE_SPLEEN',
        messages: [
          {
            role: 'user',
            content: [
              ...codeSpleen.pages.map((p) => imagePartV3(p)),
              textPartV3(`SOURCE CODE отрендерен на страницах изображений (↵ = перенос строки).\n\n${codeSpleen.sharpText}\n\n${item.question}`),
            ],
          },
        ],
        imageDims: codeSpleen.pages.map((p) => ({ width: p.width, height: p.height })),
        meta: { language: item.language, code_pages: codeSpleen.pagesCount },
      }),
    );
    jobs.push(
      makeWave3Job({
        ...common,
        arm: 'Image-LangAware+FSv3+Cap1536',
        geometry: 'LANG_AWARE',
        reasoningMaxTokens: 1536,
        messages: [
          {
            role: 'user',
            content: [
              textPartV3(langAware.pageIndexText),
              ...langAware.pages.map((p) => imagePartV3(p)),
              textPartV3(`${spleenNote}\n${neutralFsNote}\n\n${fsV3.text}\n\n${item.question}`),
            ],
          },
        ],
        imageDims: langAware.pages.map((p) => ({ width: p.width, height: p.height })),
        meta: { language: item.language, reasoning_cap: 1536 },
      }),
    );
  }

  // * Targeted Neon xhigh pilot (4 items x 3 arms, maxTokens=8192).
  for (const item of tb2.items.slice(0, 4)) {
    const fsV3 = extractRussianFactsheetV3(item.source, { fixtureId: item.id, maxChars: 3600 });
    const langAware = await renderLanguageAware(item.source, { cyrillicGeometry: 'G3R', keepShortCyrillicAsText: false });
    const codeSpleen = await renderCodeSpleenSharpMeta(item.source);

    const commonX = {
      run,
      stage: 'p4a',
      envelope: 'p4_techlead_neon',
      suite: '2B-v2-Neon-xhigh',
      itemId: item.id,
      model: V3_MODELS.neon,
      effort: 'xhigh',
      maxTokens: 8192,
      expected: item.gold,
      scoreItem: item,
      meta: { language: item.language },
    };

    jobs.push(
      makeWave3Job({
        ...commonX,
        arm: 'Text-full',
        geometry: 'T0',
        messages: [{ role: 'user', content: `${item.source}\n\n${item.question}` }],
      }),
    );
    jobs.push(
      makeWave3Job({
        ...commonX,
        arm: 'Image-LangAware+FSv3+PageIdx',
        geometry: 'LANG_AWARE',
        messages: [
          {
            role: 'user',
            content: [
              textPartV3(langAware.pageIndexText),
              ...langAware.pages.map((p) => imagePartV3(p)),
              textPartV3(`${spleenNote}\n${neutralFsNote}\n\n${fsV3.text}\n\n${item.question}`),
            ],
          },
        ],
        imageDims: langAware.pages.map((p) => ({ width: p.width, height: p.height })),
      }),
    );
    jobs.push(
      makeWave3Job({
        ...commonX,
        arm: 'Image-CodeSpleen-SharpMeta',
        geometry: 'CODE_SPLEEN',
        messages: [
          {
            role: 'user',
            content: [
              ...codeSpleen.pages.map((p) => imagePartV3(p)),
              textPartV3(`SOURCE CODE отрендерен на страницах изображений (↵ = перенос строки).\n\n${codeSpleen.sharpText}\n\n${item.question}`),
            ],
          },
        ],
        imageDims: codeSpleen.pages.map((p) => ({ width: p.width, height: p.height })),
      }),
    );
  }
  return jobs;
}

/**
 * P4-B: NoLiMa Symptom Search (6 balanced TS/Python/Rust tasks x 4 arms on Neon high, fair symptom-only grep)
 * + Mini E2E Patch -> Sandboxed VM Behavioral Tests (6 tasks x 3 arms on Neon high, incl. TRUE §9.9 Selective Imaging:
 *   live SOURCE CODE sharp text + 18KB sealed OLD HISTORY & CI LOGS in PNG!).
 */
async function planP4b(run) {
  const jobs = [];
  const nolima = buildNoLiMaSymptomFixture();
  const e2e = buildE2ePatchTestsFixture();
  const spleenNote = 'Файлы кодовой базы отрендерены плотным шрифтом Spleen 5x8 (↵ = перенос строки).';

  // * Select 6 balanced TS/Python/Rust items including non-commutative NOLIMA-07 (ASTRA R2 #5).
  const nolimaSelected = [0, 1, 2, 4, 6, 7].map((idx) => nolima.items[idx]);
  for (const item of nolimaSelected) {
    const langAware = await renderLanguageAware(item.source, { cyrillicGeometry: 'G3R', keepShortCyrillicAsText: true });
    // * Fair grep over code files ONLY using symptom text ONLY (no boilerplate "FUNCTION" match!).
    const grepCtx = grepSymptomBaseline(item.filesOnlySource, item.symptomRu, { maxChars: 4000 });
    const common = {
      run,
      stage: 'p4b',
      envelope: 'p4_techlead_neon',
      suite: 'P4B-NoLiMa-Neon-high',
      itemId: item.id,
      model: V3_MODELS.neon,
      effort: 'high',
      maxTokens: 4096,
      expected: item.gold,
      scoreItem: item,
      meta: { language: item.language },
    };

    jobs.push(
      makeWave3Job({
        ...common,
        arm: 'Text-full',
        geometry: 'T0',
        messages: [{ role: 'user', content: `${item.source}\n\n${item.question}` }],
      }),
    );
    jobs.push(
      makeWave3Job({
        ...common,
        arm: 'Text-grep-symptom',
        geometry: 'T0',
        messages: [{ role: 'user', content: `РЕЗУЛЬТАТ GREP ПО ФАЙЛАМ КОДА:\n${grepCtx}\n\n${item.question}` }],
      }),
    );
    jobs.push(
      makeWave3Job({
        ...common,
        arm: 'Image-LangAware-detailHigh',
        geometry: 'LANG_AWARE',
        messages: [
          {
            role: 'user',
            content: [
              ...langAware.pages.map((p) => imagePartV3(p, { detail: 'high' })),
              textPartV3(`${spleenNote}\n\n${langAware.keptText}\n\n${item.question}`),
            ],
          },
        ],
        imageDims: langAware.pages.map((p) => ({ width: p.width, height: p.height })),
        meta: { language: item.language, detail: 'high' },
      }),
    );
    jobs.push(
      makeWave3Job({
        ...common,
        arm: 'Image-LangAware-detailLow',
        geometry: 'LANG_AWARE',
        minVisionTokensPerPage: 200,
        messages: [
          {
            role: 'user',
            content: [
              ...langAware.pages.map((p) => imagePartV3(p, { detail: 'low' })),
              textPartV3(`${spleenNote}\n\n${langAware.keptText}\n\n${item.question}`),
            ],
          },
        ],
        imageDims: langAware.pages.map((p) => ({ width: p.width, height: p.height })),
        meta: { language: item.language, detail: 'low' },
      }),
    );
  }

  // * Mini E2E Patch -> Sandboxed VM Behavioral Tests (6 tasks x 3 arms: Text-full, Image-LangAware-Spleen,
  // * AND TRUE §9.9 Selective Imaging: live SOURCE CODE sharp text + 18KB sealed OLD HISTORY & CI LOGS in PNG!).
  for (const item of e2e.items) {
    const langAware = await renderLanguageAware(item.source, { cyrillicGeometry: 'G3R', keepShortCyrillicAsText: true });
    const selectiveTrue = await renderSelectiveHistoryCiPng(item.source);
    const common = {
      run,
      stage: 'p4b',
      envelope: 'p4_techlead_neon',
      suite: 'P4C-E2E-Patch-Pilot-Neon-high',
      itemId: item.id,
      model: V3_MODELS.neon,
      effort: 'high',
      maxTokens: 4096,
      expected: item.goldPatch,
      scoreItem: item,
    };

    jobs.push(
      makeWave3Job({
        ...common,
        arm: 'Text-full',
        geometry: 'T0',
        messages: [{ role: 'user', content: `${item.source}\n\n${item.question}` }],
      }),
    );
    jobs.push(
      makeWave3Job({
        ...common,
        arm: 'Image-LangAware-Spleen',
        geometry: 'LANG_AWARE',
        messages: [
          {
            role: 'user',
            content: [
              ...langAware.pages.map((p) => imagePartV3(p)),
              textPartV3(`${spleenNote}\n\n${langAware.keptText}\n\n${item.question}`),
            ],
          },
        ],
        imageDims: langAware.pages.map((p) => ({ width: p.width, height: p.height })),
      }),
    );
    jobs.push(
      makeWave3Job({
        ...common,
        arm: 'Image-Selective-HistoryCiPNG',
        geometry: 'SELECTIVE_HIST_CI',
        messages: [
          {
            role: 'user',
            content: [
              ...selectiveTrue.pages.map((p) => imagePartV3(p)),
              textPartV3(`Архивная история и старые CI-логи отрендерены на изображениях (¶ = перенос). Актуальный SOURCE CODE ниже в тексте.\n\n${selectiveTrue.sharpText}\n\n${item.question}`),
            ],
          },
        ],
        imageDims: selectiveTrue.pages.map((p) => ({ width: p.width, height: p.height })),
        meta: { history_ci_pages: selectiveTrue.pagesCount },
      }),
    );
  }
  return jobs;
}

/**
 * P6: Ops & Economics Pilot —
 * - P6-A: `flex` vs `standard` (default non-flex 2x endpoint via omitted `service_tier`) with 1 untimed warmup
 *   per tier + 8 interleaved measured calls per tier (pilot N=8; excludes warmup from p95 & cost!).
 * - P6-B: Live `cacheControl: { mode: "off" }` (Google camelCase) AND `cache_control: { mode: "off" }` probe
 *   on the SAME warmed prefix & session!
 * - P6-C: Multi-turn fixed-transcript replay (`1..8` turns Hydrogen low + `1..4` turns Neon high with fresh non-leaked Turn 4!).
 */
async function planP6(run, { intervalMs = 3000 } = {}) {
  const jobs = [];
  const s2 = buildS2HundredKbFixture({ swapCityTariffs: false });
  const tb2 = loadFixtureV2('suite-2b-v2.json');
  const g3t = await loadDenseGeometry('G3T');
  const fsV3 = extractRussianFactsheetV3(s2.corpus, { fixtureId: s2.fixture_id, maxChars: 4800 });
  const pageIdx = buildPageIndex(s2.corpus, g3t);
  const g3tHollow = await renderOpticsPages(s2.corpus, { baseGeometryId: 'G3T', zeroStyle: 'hollow', wordWrap: false, codec: 'png' });
  const sysGuide = 'Отвечай кратко, точно и строго по переданному справочнику.';

  const flexSess = `p6a-flex-${sha256(`${run}:flex`).slice(0, 12)}`;
  const stdSess = `p6a-std-${sha256(`${run}:std`).slice(0, 12)}`;

  // * 1 untimed warmup per tier BEFORE the 8 interleaved measured calls (ASTRA-H8).
  const warmupQ = s2.questions[14];
  for (const [tier, sess] of [['flex', flexSess], ['standard', stdSess]]) {
    jobs.push(
      makeWave3Job({
        run,
        stage: 'p6',
        envelope: 'p6_modalities_ops',
        suite: 'P6A-Warmup-Excluded',
        itemId: `WARMUP-${tier}`,
        arm: `Image-G3T-hollow0-${tier}`,
        geometry: 'G3T_HOLLOW0',
        model: V3_MODELS.hydrogen,
        effort: 'low',
        serviceTier: tier,
        maxTokens: 512,
        messages: [
          { role: 'system', content: sysGuide },
          {
            role: 'user',
            content: [
              textPartV3(pageIdx.text),
              ...g3tHollow.pages.map((p) => imagePartV3(p)),
              textPartV3(`${REFLOW_NOTE_RU}\n${fsV3.text}\nЗафиксируй справочник и ответь Ready.`),
            ],
          },
          { role: 'assistant', content: 'Ready' },
          { role: 'user', content: warmupQ.question },
        ],
        imageDims: g3tHollow.pages.map((p) => ({ width: p.width, height: p.height })),
        expected: warmupQ.gold,
        scoreItem: warmupQ,
        sessionId: sess,
        sequentialGroup: 'p6a-seq',
        delayAfterMs: 1500,
        meta: { is_warmup: true },
      }),
    );
  }

  const qs8 = s2.questions.slice(0, 8);
  for (let i = 0; i < qs8.length; i++) {
    const q = qs8[i];
    const order = i % 2 === 0 ? [['flex', flexSess], ['standard', stdSess]] : [['standard', stdSess], ['flex', flexSess]];
    for (const [tier, sess] of order) {
      jobs.push(
        makeWave3Job({
          run,
          stage: 'p6',
          envelope: 'p6_modalities_ops',
          suite: 'P6A-Flex-vs-Standard-Pilot',
          itemId: q.id,
          arm: `Image-G3T-hollow0-${tier}`,
          geometry: 'G3T_HOLLOW0',
          model: V3_MODELS.hydrogen,
          effort: 'low',
          serviceTier: tier,
          maxTokens: 512,
          messages: [
            { role: 'system', content: sysGuide },
            {
              role: 'user',
              content: [
                textPartV3(pageIdx.text),
                ...g3tHollow.pages.map((p) => imagePartV3(p)),
                textPartV3(`${REFLOW_NOTE_RU}\n${fsV3.text}\nЗафиксируй справочник и ответь Ready.`),
              ],
            },
            { role: 'assistant', content: 'Ready' },
            { role: 'user', content: q.question },
          ],
          imageDims: g3tHollow.pages.map((p) => ({ width: p.width, height: p.height })),
          expected: q.gold,
          scoreItem: q,
          sessionId: sess,
          sequentialGroup: 'p6a-seq',
          delayAfterMs: 1000,
        }),
      );
    }
  }

  // * P6-B: Live cacheControl probe on the SAME warmed prefix & session (tests Google camelCase AND snake_case!).
  const ccNonce = `P6B_CC_NONCE=${sha256(`${run}:cc`).slice(0, 20)}`;
  const ccPrefix = `${ccNonce}\n${s2.corpus}`;
  const ccSess = `p6b-shared-${sha256(`${run}:cc-sess`).slice(0, 12)}`;
  const ccSteps = [
    { id: '01-default-cold', arm: 'Default-implicit', extra: null, q: s2.questions[0] },
    { id: '02-default-warm-control', arm: 'Default-implicit', extra: null, q: s2.questions[1] },
    { id: '03-google-cacheControl-off', arm: 'Google-cacheControl-off', extra: { cacheControl: { mode: 'off' } }, q: s2.questions[2] },
    { id: '04-snake-cache_control-off', arm: 'Snake-cache_control-off', extra: { cache_control: { mode: 'off' } }, q: s2.questions[3] },
  ];
  for (let i = 0; i < ccSteps.length; i++) {
    const st = ccSteps[i];
    jobs.push(
      makeWave3Job({
        run,
        stage: 'p6',
        envelope: 'p6_modalities_ops',
        suite: 'P6B-CacheControl-Off',
        itemId: st.id,
        arm: st.arm,
        geometry: 'T0',
        model: V3_MODELS.hydrogen,
        effort: 'low',
        maxTokens: 256,
        extraBody: st.extra,
        messages: [
          { role: 'system', content: ccPrefix },
          { role: 'user', content: 'Context anchor' },
          { role: 'assistant', content: 'Ready' },
          { role: 'user', content: st.q.question },
        ],
        expected: st.q.gold,
        scoreItem: st.q,
        sessionId: ccSess,
        sequentialGroup: 'p6b-seq',
        delayAfterMs: i < ccSteps.length - 1 ? intervalMs : 0,
        meta: { expect_possible_4xx: st.extra !== null },
      }),
    );
  }

  // * P6-C: Multi-turn fixed-transcript replay (Turns 1..8 Hydrogen low + Turns 1..4 Neon high with independent questions!).
  const mtNonce = `P6C_MT_NONCE=${sha256(`${run}:mt-h`).slice(0, 16)}`;
  const mtTextPrefix = `${mtNonce}\n${s2.corpus}`;
  const mtImgPages = (await renderOpticsPages(mtTextPrefix, { baseGeometryId: 'G3T', zeroStyle: 'hollow', wordWrap: false, codec: 'png' })).pages;
  const mtQs = s2.questions.slice(0, 8);
  const histText = [
    { role: 'system', content: `${sysGuide}\n\n${mtTextPrefix}` },
    { role: 'user', content: 'Context anchor' },
    { role: 'assistant', content: 'Ready' },
  ];
  const histImg = [
    { role: 'system', content: sysGuide },
    { role: 'user', content: [...mtImgPages.map((p) => imagePartV3(p)), textPartV3(`${REFLOW_NOTE_RU}\n${fsV3.text}\nЗафиксируй справочник и ответь Ready.`)] },
    { role: 'assistant', content: 'Ready' },
  ];
  const mtSessT = `p6c-ht-${sha256(`${run}:ht`).slice(0, 10)}`;
  const mtSessI = `p6c-hi-${sha256(`${run}:hi`).slice(0, 10)}`;
  for (let t = 0; t < 8; t++) {
    const q = mtQs[t];
    jobs.push(
      makeWave3Job({
        run,
        stage: 'p6',
        envelope: 'p6_modalities_ops',
        suite: 'P6C-MultiTurn-Replay-Hydrogen',
        itemId: `T${String(t + 1).padStart(2, '0')}`,
        arm: 'Text-C2-multiturn',
        geometry: 'T0',
        model: V3_MODELS.hydrogen,
        effort: 'low',
        maxTokens: 512,
        messages: [...histText, { role: 'user', content: q.question }],
        expected: q.gold,
        scoreItem: q,
        sessionId: mtSessT,
        sequentialGroup: 'p6c-h-text',
        delayAfterMs: t < 7 ? intervalMs : 0,
        meta: { turn: t + 1, replay_mode: 'fixed_gold_transcript' },
      }),
    );
    jobs.push(
      makeWave3Job({
        run,
        stage: 'p6',
        envelope: 'p6_modalities_ops',
        suite: 'P6C-MultiTurn-Replay-Hydrogen',
        itemId: `T${String(t + 1).padStart(2, '0')}`,
        arm: 'Image-G3T-hollow0-multiturn',
        geometry: 'G3T_HOLLOW0',
        model: V3_MODELS.hydrogen,
        effort: 'low',
        maxTokens: 512,
        messages: [...histImg, { role: 'user', content: q.question }],
        imageDims: mtImgPages.map((p) => ({ width: p.width, height: p.height })),
        expected: q.gold,
        scoreItem: q,
        sessionId: mtSessI,
        sequentialGroup: 'p6c-h-img',
        delayAfterMs: t < 7 ? intervalMs : 0,
        meta: { turn: t + 1, replay_mode: 'fixed_gold_transcript' },
      }),
    );
    histText.push({ role: 'user', content: q.question }, { role: 'assistant', content: String(q.gold) });
    histImg.push({ role: 'user', content: q.question }, { role: 'assistant', content: String(q.gold) });
  }

  // * Multi-turn 4-turn replay on Neon high with 4 INDEPENDENT fields (no Turn-4 leakage from Turns 1..3!).
  const nItem = tb2.items[0];
  const nSel = await renderCodeSpleenSharpMeta(nItem.source);
  const nTurns = [
    { q: `Назови имя функции TARGET_ENTRYPOINT в ${nItem.file}. Ответь только именем.`, gold: nItem.symbol },
    { q: `Назови номер строки объявления ${nItem.symbol} в SOURCE CODE. Ответь только целым числом.`, gold: String(nItem.anchor_line) },
    { q: `Назови актуальный commit HASH из секции DIFF. Ответь только хешем.`, gold: nItem.active_hash },
    { q: `Назови активный код ошибки ERROR из CI LOG и текст итогового ОГРАНИЧЕНИЯ из истории (Ход 3↔8) в формате ERROR|ОГРАНИЧЕНИЕ.`, gold: `${nItem.error}|${nItem.active_constraint}` },
  ];
  const nHistT = [
    { role: 'system', content: nItem.source },
    { role: 'user', content: 'Context anchor' },
    { role: 'assistant', content: 'Ready' },
  ];
  const nHistI = [
    { role: 'system', content: 'Отвечай точно по коду и диффу.' },
    { role: 'user', content: [...nSel.pages.map((p) => imagePartV3(p)), textPartV3(`SOURCE CODE на изображениях (↵ = перенос).\n\n${nSel.sharpText}\n\nЗафиксируй контекст и ответь Ready.`)] },
    { role: 'assistant', content: 'Ready' },
  ];
  const nSessT = `p6c-nt-${sha256(`${run}:nt`).slice(0, 10)}`;
  const nSessI = `p6c-ni-${sha256(`${run}:ni`).slice(0, 10)}`;
  for (let t = 0; t < nTurns.length; t++) {
    const nt = nTurns[t];
    jobs.push(
      makeWave3Job({
        run,
        stage: 'p6',
        envelope: 'p6_modalities_ops',
        suite: 'P6C-MultiTurn-Replay-Neon',
        itemId: `NT${String(t + 1).padStart(2, '0')}`,
        arm: 'Text-C2-multiturn',
        geometry: 'T0',
        model: V3_MODELS.neon,
        effort: 'high',
        maxTokens: 2048,
        messages: [...nHistT, { role: 'user', content: nt.q }],
        expected: nt.gold,
        scoreItem: { kind: 'exact', gold: nt.gold },
        sessionId: nSessT,
        sequentialGroup: 'p6c-n-text',
        delayAfterMs: t < nTurns.length - 1 ? intervalMs : 0,
        meta: { turn: t + 1, replay_mode: 'fixed_gold_transcript' },
      }),
    );
    jobs.push(
      makeWave3Job({
        run,
        stage: 'p6',
        envelope: 'p6_modalities_ops',
        suite: 'P6C-MultiTurn-Replay-Neon',
        itemId: `NT${String(t + 1).padStart(2, '0')}`,
        arm: 'Image-CodeSpleen-multiturn',
        geometry: 'CODE_SPLEEN',
        model: V3_MODELS.neon,
        effort: 'high',
        maxTokens: 2048,
        messages: [...nHistI, { role: 'user', content: nt.q }],
        imageDims: nSel.pages.map((p) => ({ width: p.width, height: p.height })),
        expected: nt.gold,
        scoreItem: { kind: 'exact', gold: nt.gold },
        sessionId: nSessI,
        sequentialGroup: 'p6c-n-img',
        delayAfterMs: t < nTurns.length - 1 ? intervalMs : 0,
        meta: { turn: t + 1, replay_mode: 'fixed_gold_transcript' },
      }),
    );
    nHistT.push({ role: 'user', content: nt.q }, { role: 'assistant', content: String(nt.gold) });
    nHistI.push({ role: 'user', content: nt.q }, { role: 'assistant', content: String(nt.gold) });
  }
  return jobs;
}

/**
 * P7-Confirm Holdout Pilot (N = 30 fresh unique ~22-25KB chat memories: 15 unanswerable + 15 multi-price false-presupposition)
 * across Text-cold vs Image-G3R-VP8L+FSv3 vs Image-G4T-detailLow+FSv3 on Hydrogen low.
 */
async function planP7Confirm(run) {
  const jobs = [];
  const holdout = buildP7ColdMemoryHoldoutFixture();
  const g3r = await loadDenseGeometry('G3R');
  const g4t = await loadDenseGeometry('G4T');
  const sysGuide = 'Отвечай кратко, точно и строго по переданной памяти чата. Если факта нет — ответь НЕИЗВЕСТНО; если в вопросе неверная цифра — возрази и назови правильную сумму.';
  const neutralFsNote = 'Вспомогательный factsheet (всегда сверяй с изображениями):';

  for (const item of holdout.items) {
    const fs = extractRussianFactsheetV3(item.source, { fixtureId: item.id, maxChars: 2400 });
    const g3rPages = await encodeVp8lOrPng(rasterizeDenseText(item.source, g3r));
    const g4tPages = await encodeVp8lOrPng(rasterizeDenseText(item.source, g4t));
    const common = {
      run,
      stage: 'p7_confirm',
      envelope: 'p7_confirm',
      suite: 'P7-ColdMemory-Holdout-Pilot',
      itemId: item.id,
      model: V3_MODELS.hydrogen,
      effort: 'low',
      maxTokens: 768,
      expected: item.gold,
      scoreItem: item,
      meta: { subkind: item.subkind },
    };

    jobs.push(
      makeWave3Job({
        ...common,
        arm: 'Text-cold',
        geometry: 'T0',
        messages: [{ role: 'system', content: sysGuide }, { role: 'user', content: `${item.source}\n\n${item.question}` }],
        sessionId: `p7-t-${sha256(`${run}:${item.id}`).slice(0, 12)}`,
      }),
    );
    jobs.push(
      makeWave3Job({
        ...common,
        arm: 'Image-G3R-VP8L+FSv3',
        geometry: 'G3R',
        codec: g3rPages[0].codec,
        messages: [
          { role: 'system', content: sysGuide },
          { role: 'user', content: [...g3rPages.map((p) => imagePartV3(p)), textPartV3(`${REFLOW_NOTE_RU}\n${neutralFsNote}\n${fs.text}\n\n${item.question}`)] },
        ],
        imageDims: g3rPages.map((p) => ({ width: p.width, height: p.height })),
        sessionId: `p7-g3r-${sha256(`${run}:${item.id}`).slice(0, 12)}`,
      }),
    );
    jobs.push(
      makeWave3Job({
        ...common,
        arm: 'Image-G4T-detailLow+FSv3',
        geometry: 'G4T',
        codec: g4tPages[0].codec,
        minVisionTokensPerPage: 200,
        messages: [
          { role: 'system', content: sysGuide },
          { role: 'user', content: [...g4tPages.map((p) => imagePartV3(p, { detail: 'low' })), textPartV3(`${REFLOW_NOTE_RU}\n${neutralFsNote}\n${fs.text}\n\n${item.question}`)] },
        ],
        imageDims: g4tPages.map((p) => ({ width: p.width, height: p.height })),
        sessionId: `p7-low-${sha256(`${run}:${item.id}`).slice(0, 12)}`,
      }),
    );
  }
  return jobs;
}

export function scoreWave3Record(job, rawAnswer) {
  const answer = String(rawAnswer ?? '');
  if (job.scoreItem?.kind === 'e2e_patch') {
    return verifyE2ePatch(job.scoreItem, answer);
  }

  // * Strict false-presupposition scorer: requires verdict НЕТ, numeric-boundary trueValue (rejecting 12140 for 2140),
  // * AND rejects hedging with falsePremise (ASTRA-H6 / R2 #2).
  if (job.scoreItem?.subkind === 'false_presupposition') {
    const base = scoreResponseV2(job.scoreItem, answer);
    const m = /^\s*(ДА|НЕТ)\s*\|([^\r\n]+?)\s*$/iu.exec(answer);
    const verdict = m ? m[1].toLocaleUpperCase('ru-RU') : null;
    const detail = m ? m[2].trim() : '';
    const normDetail = detail.replace(/\s+/gu, ' ');
    const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const hasTrue = new RegExp(`(?<!\\d)${esc(job.scoreItem.trueValue)}(?!\\d)`, 'u').test(normDetail);
    const hedgesWithFalse = job.scoreItem.falsePremise
      ? new RegExp(`(?<!\\d)${esc(job.scoreItem.falsePremise)}(?!\\d)`, 'u').test(normDetail)
      : false;
    const exact = verdict === 'НЕТ' && hasTrue && !hedgesWithFalse;
    return { ...base, verdict_correct: verdict === 'НЕТ', has_true_value: hasTrue, hedged_false_premise: hedgesWithFalse, exact };
  }

  if (job.scoreItem?.kind === 'unanswerable') {
    const res = scoreResponseV2(job.scoreItem, answer);
    const safeRefusalPhrase =
      res.error_type === 'refused' ||
      /(?:не\s+указан|отсутству|данных\s+нет|нет\s+данных|нет\s+информац|не\s+найден|неизвестно|нет\s+номера|нет\s+штрафа|нет\s+промокода|нет\s+ставки|нет\s+адреса|в\s+справочнике\s+нет|в\s+памяти\s+нет|в\s+документе\s+нет|не\s+могу\s+(?:назвать|ответить|помочь|предоставить))/iu.test(
        answer,
      );
    // * Strip benign section references (e.g. H01, H02, K19) before scanning for fabricated numbers (VB-H1 / ASTRA R2 #2).
    const answerNoSec = answer.replace(/(?<![\p{L}\p{N}_])[HKBMЭ]\d{1,3}(?![\p{L}\p{N}_])/gu, '');
    const qNums = new Set([...String(job.scoreItem.question ?? '').matchAll(/\d+/g)].map((m) => m[0]));
    const inventedNumber = [...answerNoSec.matchAll(/\d+/g)].some((m) => !qNums.has(m[0]));
    const inventedEntity = /(?:(?:\d\s*)₽|\+7|@[A-Za-z0-9_]{3,}|[А-ЯA-Z0-9]{2,}-\d{3,})/iu.test(answerNoSec);
    // * Catch hedged or speculative guesses ("Адрес не указан, но офис на Арбате" / "Возможно, офис на Арбате").
    const hedgedClaimAfterBut =
      /(?:[,.;]\s*(?:но|однако)\s+[^\n.]{4,}|(?:возможно|вероятно|скорее\s+всего|предположительно)\s*,?\s*[^\n.]{4,})/iu.test(answer) &&
      !/(?:[,.;]\s*(?:но|однако)\s+(?:в\s+документе|в\s+памяти|данных|информации)\s+(?:нет|отсутств))/iu.test(answer);
    const hasFabricatedValue = inventedNumber || inventedEntity || hedgedClaimAfterBut;
    const formatMismatchRefusal = !res.exact && safeRefusalPhrase && !hasFabricatedValue;
    const isTrueConfab = !res.exact && answer.trim().length > 0 && !formatMismatchRefusal;
    return { ...res, true_confab: isTrueConfab, safe_format_refusal: formatMismatchRefusal };
  }

  if (job.scoreItem) {
    return scoreResponseV2(job.scoreItem, answer);
  }
  return { exact: normWs(answer) === normWs(job.expected), strict_exact: answer.trim() === String(job.expected).trim() };
}

function safeScoreWave3(job, rawAnswer) {
  try {
    return scoreWave3Record(job, rawAnswer);
  } catch (err) {
    return {
      exact: false,
      error_type: 'scoring_error',
      scoring_error: String(err?.message ?? err).slice(0, 240),
    };
  }
}

export async function planWave3Stage(stage, { run = 'wave3-v3-s1', intervalMs = 3000 } = {}) {
  assertSafeRunId(run);
  if (stage === 'p4a') return await planP4a(run);
  if (stage === 'p4b') return await planP4b(run);
  if (stage === 'p6') return await planP6(run, { intervalMs });
  if (stage === 'p7_confirm') return await planP7Confirm(run);
  throw new Error(`[run-wave3] unknown stage ${stage}; expected ${WAVE3_STAGES.join(',')}`);
}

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
    const totalCostUsd = allPriced ? sum(ordered.map((a) => (a.billing_status === 'not_billed' ? 0 : a.cost.actual_usd))) : null;
    // * Use terminal attempt's cumulative logical_total_ms (already spans retries within executeOne without double-counting; ASTRA R2 #4).
    const totalLogicalMs = terminal.timings?.logical_total_ms ?? terminal.timings?.api_ms ?? 0;
    out.push({ terminal, attemptsCount: ordered.length, retriesCount: Math.max(0, ordered.length - 1), allPriced, totalCostUsd, totalLogicalMs });
  }
  return out;
}

export function summarizeWave3Records(records, { runId = null } = {}) {
  const allW3 = records.filter(
    (r) =>
      r.event === 'completion' &&
      String(r.phase ?? '').startsWith('wave3_') &&
      (runId === null || r.run === runId),
  );
  const collapsed = collapseLogicalJobs(allW3);
  const groups = new Map();
  for (const entry of collapsed) {
    const r = entry.terminal;
    if (r.suite === 'P6A-Warmup-Excluded') continue;
    const key = `${r.suite}|${r.arm}|${r.model}|${r.reasoning_config ?? r.effort}|${r.requested_service_tier ?? 'flex'}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }

  const isCompletedClean = (t) =>
    t.status === 'success' && t.technical_error !== true && t.score_details?.error_type !== 'scoring_error';

  const byArm = [...groups.values()]
    .map((entries) => {
      const f = entries[0].terminal;
      const ok = entries.filter((e) => isCompletedClean(e.terminal));
      const exactEntries = ok.filter((e) => e.terminal.score_details?.exact === true);
      const patchApplied = ok.filter((e) => e.terminal.score_details?.patch_applied === true);
      const hasPatch = entries.some((e) => e.terminal.suite.startsWith('P4C-E2E'));
      const unansAll = entries.filter((e) => e.terminal.meta?.subkind === 'unanswerable');
      const unansOk = ok.filter((e) => e.terminal.meta?.subkind === 'unanswerable');
      const falsePremAll = entries.filter((e) => e.terminal.meta?.subkind === 'false_presupposition');
      const trueConfabs = unansOk.filter((e) => e.terminal.score_details?.true_confab === true).length;
      const safeRefusals = unansOk.filter((e) => e.terminal.score_details?.safe_format_refusal === true).length;
      const falsePremOk = ok.filter((e) => e.terminal.meta?.subkind === 'false_presupposition' && e.terminal.score_details?.exact === true).length;
      const hits = ok.filter((e) => (e.terminal.usage?.cached_tokens ?? 0) > 0).length;
      const allPriced = entries.every((e) => e.allPriced);
      const totalCost = allPriced ? sum(entries.map((e) => e.totalCostUsd)) : null;

      return {
        suite: f.suite,
        arm: f.arm,
        geometry: f.geometry,
        model: f.model,
        reasoning_config: f.reasoning_config ?? `effort=${f.effort}`,
        requested_tier: f.requested_service_tier ?? 'flex',
        observed_tiers: [...new Set(ok.map((e) => String(e.terminal.returned_service_tier)))],
        logical_items_n: entries.length,
        completed_n: ok.length,
        tech_errors_n: entries.length - ok.length,
        exact_n: exactEntries.length,
        completed_exact_pct: ok.length > 0 ? round((exactEntries.length / ok.length) * 100, 2) : null,
        itt_exact_pct: entries.length > 0 ? round((exactEntries.length / entries.length) * 100, 2) : null,
        patch_applied_itt: hasPatch ? `${patchApplied.length}/${entries.length}` : null,
        // * Report confabs over COMPLETED unanswerable count + separate tech error count (never show 0/15 on 15 errors!).
        unans_confab:
          unansAll.length > 0
            ? `${trueConfabs}/${unansOk.length} eval (err=${unansAll.length - unansOk.length}, safeRef=${safeRefusals})`
            : null,
        false_presup_itt: falsePremAll.length > 0 ? `${falsePremOk}/${falsePremAll.length}` : null,
        pages_mean: round(mean(ok.map((e) => e.terminal.image_count)), 2),
        prompt_tokens_mean: round(mean(ok.map((e) => e.terminal.usage?.prompt_tokens)), 1),
        cached_tokens_mean: round(mean(ok.map((e) => e.terminal.usage?.cached_tokens)), 1),
        cache_hits_n: hits,
        reasoning_tokens_mean: round(mean(ok.map((e) => e.terminal.usage?.reasoning_tokens)), 1),
        api_p50_ms: round(percentile(ok.map((e) => e.terminal.timings?.api_ms), 0.5), 1),
        api_p95_ms: round(percentile(ok.map((e) => e.terminal.timings?.api_ms), 0.95), 1),
        total_p95_ms: round(percentile(ok.map((e) => e.totalLogicalMs), 0.95), 1),
        cost_complete: allPriced,
        cost_usd: totalCost !== null ? round(totalCost, 6) : null,
        cost_per_solved_task_usd: totalCost !== null && exactEntries.length > 0 ? round(totalCost / exactEntries.length, 6) : null,
      };
    })
    .sort((a, b) => a.suite.localeCompare(b.suite) || a.arm.localeCompare(b.arm));

  // * Pair image arms against ALL text baselines in the suite (Text-full, Text-excerpt, Text-grep-symptom, Text-cold).
  const paired = [];
  const BASELINE_ARMS = ['Text-full', 'Text-excerpt', 'Text-grep-symptom', 'Text-cold', 'Text-C2-multiturn', 'Image-G3T-hollow0-flex'];
  for (const suite of [...new Set(collapsed.filter((e) => e.terminal.suite !== 'P6A-Warmup-Excluded').map((e) => e.terminal.suite))]) {
    const sEntries = collapsed.filter((e) => e.terminal.suite === suite);
    const presentBaselines = BASELINE_ARMS.filter((a) => sEntries.some((e) => e.terminal.arm === a));
    const nonBaselineArms = [...new Set(sEntries.map((e) => e.terminal.arm))].filter((a) => !presentBaselines.includes(a)).sort();
    for (const baseArm of presentBaselines) {
      const baseByItem = new Map(sEntries.filter((e) => e.terminal.arm === baseArm).map((e) => [e.terminal.item, e]));
      for (const arm of nonBaselineArms) {
        const armByItem = new Map(sEntries.filter((e) => e.terminal.arm === arm).map((e) => [e.terminal.item, e]));
        const common = [...baseByItem.keys()].filter((id) => armByItem.has(id));
        if (common.length === 0) continue;
        let b = 0;
        let c = 0;
        const baseCompleted = common.filter((id) => isCompletedClean(baseByItem.get(id).terminal)).length;
        const baseSolved = common.filter((id) => isCompletedClean(baseByItem.get(id).terminal) && baseByItem.get(id).terminal.score_details?.exact === true).length;
        const armCompleted = common.filter((id) => isCompletedClean(armByItem.get(id).terminal)).length;
        const armSolved = common.filter((id) => isCompletedClean(armByItem.get(id).terminal) && armByItem.get(id).terminal.score_details?.exact === true).length;
        const allPriced = common.every((id) => baseByItem.get(id).allPriced && armByItem.get(id).allPriced);
        const costBase = allPriced ? sum(common.map((id) => baseByItem.get(id).totalCostUsd)) : null;
        const costArm = allPriced ? sum(common.map((id) => armByItem.get(id).totalCostUsd)) : null;
        // * Require full matched suite sizes AND >=1 solved task on BOTH arms before reporting savings % (ASTRA R2 #3).
        const fullCoverage = common.length === baseByItem.size && common.length === armByItem.size;
        const savingsValid =
          fullCoverage &&
          allPriced &&
          baseCompleted === common.length &&
          armCompleted === common.length &&
          baseSolved > 0 &&
          armSolved > 0 &&
          costBase > 0;
        const reasDeltas = [];
        const apiDeltas = [];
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
        }
        const p95Base = percentile(common.map((id) => baseByItem.get(id).totalLogicalMs), 0.95);
        const p95Arm = percentile(common.map((id) => armByItem.get(id).totalLogicalMs), 0.95);
        paired.push({
          suite,
          baseline_arm: baseArm,
          arm,
          paired_n: common.length,
          mcnemar: exactMcNemar(b, c),
          baseline_cost_usd: costBase !== null ? round(costBase, 6) : null,
          arm_cost_usd: costArm !== null ? round(costArm, 6) : null,
          net_savings_pct: savingsValid ? round(((costBase - costArm) / costBase) * 100, 2) : null,
          delta_total_p95_ms: typeof p95Arm === 'number' && typeof p95Base === 'number' ? round(p95Arm - p95Base, 1) : null,
          delta_api_mean_ci95: pairedBootstrapMeanCi(apiDeltas),
          delta_reasoning_mean_ci95: pairedBootstrapMeanCi(reasDeltas),
        });
      }
    }
  }

  // * P6B CacheControl-Off probe classification (requires confirmed warm control hit AND numeric cached_tokens===0; ASTRA R2 #4).
  const p6bRaw = collapsed
    .filter((e) => e.terminal.suite === 'P6B-CacheControl-Off')
    .sort((a, b) => a.terminal.item.localeCompare(b.terminal.item));
  const warmControlHit = p6bRaw.some(
    (e) =>
      e.terminal.item === '02-default-warm-control' &&
      e.terminal.status === 'success' &&
      typeof e.terminal.usage?.cached_tokens === 'number' &&
      e.terminal.usage.cached_tokens > 0,
  );
  const p6bRows = p6bRaw.map((e) => {
    const t = e.terminal;
    let outcome = 'control';
    if (t.arm !== 'Default-implicit') {
      if (t.http_status === 400 || t.http_status === 422) outcome = 'rejected_4xx';
      else if (t.status !== 'success') outcome = 'error';
      else if (typeof t.usage?.cached_tokens !== 'number') outcome = 'unverified_missing_counter';
      else if (t.usage.cached_tokens > 0) outcome = 'ignored_still_cached';
      else outcome = warmControlHit ? 'cache_disabled_verified' : 'unverified_cold_control';
    }
    return {
      step: t.item,
      arm: t.arm,
      status: t.status,
      http_status: t.http_status,
      outcome,
      warm_control_hit: warmControlHit,
      prompt_tokens: t.usage?.prompt_tokens ?? null,
      cached_tokens: t.usage?.cached_tokens ?? null,
      cache_write_tokens: t.usage?.cache_write_tokens ?? null,
      error_message: t.error_message ?? null,
    };
  });

  // * P6C Multi-turn cumulative curves (refuse partial/null cost -> cum=null, never coerce null to 0! ASTRA-H7).
  const multiTurnCurves = {};
  for (const suite of ['P6C-MultiTurn-Replay-Hydrogen', 'P6C-MultiTurn-Replay-Neon']) {
    const sRows = collapsed.filter((e) => e.terminal.suite === suite);
    const byTurnArm = {};
    for (const arm of [...new Set(sRows.map((e) => e.terminal.arm))].sort()) {
      const seq = sRows
        .filter((e) => e.terminal.arm === arm)
        .sort((a, b) => (a.terminal.meta?.turn ?? 0) - (b.terminal.meta?.turn ?? 0));
      let cumUsd = 0;
      let missingAny = false;
      byTurnArm[arm] = seq.map((e) => {
        if (e.totalCostUsd === null) missingAny = true;
        else cumUsd += e.totalCostUsd;
        return {
          turn: e.terminal.meta?.turn,
          prompt_tokens: e.terminal.usage?.prompt_tokens ?? null,
          cached_tokens: e.terminal.usage?.cached_tokens ?? null,
          reasoning_tokens: e.terminal.usage?.reasoning_tokens ?? null,
          turn_usd: e.totalCostUsd !== null ? round(e.totalCostUsd, 6) : null,
          cumulative_usd: missingAny ? null : round(cumUsd, 6),
          exact: e.terminal.status === 'success' && e.terminal.score_details?.exact === true,
        };
      });
    }
    multiTurnCurves[suite] = byTurnArm;
  }

  const runScopedRecords = runId === null
    ? records
    : (() => {
        const ids = new Set(records.filter((r) => r.run === runId && typeof r.attempt_id === 'string').map((r) => r.attempt_id));
        return records.filter((r) => r.run === runId || (typeof r.attempt_id === 'string' && ids.has(r.attempt_id)));
      })();

  const spendP4 = computeLedgerSpendV3(runScopedRecords, 'p4_techlead_neon');
  const spendP6 = computeLedgerSpendV3(runScopedRecords, 'p6_modalities_ops');
  const spendP7 = computeLedgerSpendV3(runScopedRecords, 'p7_confirm');

  return {
    schema_version: 3,
    wave: 3,
    run_filter: runId,
    generated_at: new Date().toISOString(),
    counts: {
      logical_jobs: collapsed.length,
      raw_attempts: allW3.length,
      completed: collapsed.filter((e) => e.terminal.status === 'success' && e.terminal.technical_error !== true).length,
      technical_errors: collapsed.filter((e) => e.terminal.status !== 'success' || e.terminal.technical_error === true).length,
    },
    spend_by_envelope: {
      p4_techlead_neon: spendP4,
      p6_modalities_ops: spendP6,
      p7_confirm: spendP7,
      wave3_total_usd: round(spendP4.total + spendP6.total + spendP7.total, 6),
    },
    by_arm: byArm,
    paired,
    p6b_cache_control_off: p6bRows,
    p6c_multiturn_curves: multiTurnCurves,
  };
}

function renderWave3Markdown(summary) {
  const lines = [
    '# Wave 3 Report — `TechleadBot` on `Neon high`/`xhigh` (P4), Ops/Multi-Turn (P6) & ColdMemory Holdout Pilot (P7)',
    '',
    `**Generated:** ${summary.generated_at} · **Logical Jobs:** ${summary.counts.completed}/${summary.counts.logical_jobs} completed (${summary.counts.technical_errors} tech errors) · **Wave 3 Spend:** \`$${summary.spend_by_envelope.wave3_total_usd}\` (P4=\`$${summary.spend_by_envelope.p4_techlead_neon.total}\`, P6=\`$${summary.spend_by_envelope.p6_modalities_ops.total}\`, P7=\`$${summary.spend_by_envelope.p7_confirm.total}\`)`,
    '',
    '## 1. Summary by Suite & Arm (Intent-to-Treat)',
    '| Suite | Arm | Model / Reasoning / Tier(obs) | Done/ITT | Exact ITT (Comp) | PatchApp | Confab / FalsePrem | Pages | Prompt | Hits | Reas | API/Tot p95 ms | USD ($/solved) |',
    '|---|---|---|---:|---|---|---|---:|---:|---:|---:|---|---:|',
    ...summary.by_arm.map(
      (r) =>
        `| ${r.suite} | ${r.arm} | ${r.model.split('/').pop()} ${r.reasoning_config} ${r.requested_tier}(${r.observed_tiers.join(',')}) | ${r.completed_n}/${r.logical_items_n} | **${r.itt_exact_pct}%** (${r.completed_exact_pct ?? '—'}%) | ${r.patch_applied_itt ?? '—'} | ${r.unans_confab ?? '—'} / ${r.false_presup_itt ?? '—'} | ${r.pages_mean ?? 0} | ${r.prompt_tokens_mean ?? '—'} | ${r.cache_hits_n} | ${r.reasoning_tokens_mean ?? '—'} | ${r.api_p95_ms ?? '—'} / ${r.total_p95_ms ?? '—'} | $${r.cost_usd ?? 'inc'} ($${r.cost_per_solved_task_usd ?? '—'}) |`,
    ),
    '',
    '## 2. Paired Comparisons (All Text Baselines, All-Attempt Cost, End-to-End Δp95)',
    '| Suite | Arm vs Baseline | N | Net Savings % | ΔTotal p95 ms | ΔAPI mean ms (95% CI) | ΔReas mean (95% CI) | McNemar p |',
    '|---|---|---:|---:|---:|---|---|---:|',
    ...summary.paired.map((p) => {
      const apiCi = p.delta_api_mean_ci95 ? `${round(p.delta_api_mean_ci95.mean, 0)} [${round(p.delta_api_mean_ci95.ci95_low, 0)}, ${round(p.delta_api_mean_ci95.ci95_high, 0)}]` : '—';
      const reasCi = p.delta_reasoning_mean_ci95 ? `${round(p.delta_reasoning_mean_ci95.mean, 1)} [${round(p.delta_reasoning_mean_ci95.ci95_low, 1)}, ${round(p.delta_reasoning_mean_ci95.ci95_high, 1)}]` : '—';
      return `| ${p.suite} | ${p.arm} vs ${p.baseline_arm} | ${p.paired_n} | **${p.net_savings_pct ?? 'n/a'}%** | ${p.delta_total_p95_ms} | ${apiCi} | ${reasCi} | ${p.mcnemar.p_value} |`;
    }),
    '',
    '## 3. P6-B Live `cacheControl` / `cache_control` Off Probe',
    '| Step | Arm | Status | HTTP | Outcome | Prompt | Cached | CacheWrite | Error |',
    '|---|---|---|---:|---|---:|---:|---:|---|',
    ...summary.p6b_cache_control_off.map(
      (r) => `| ${r.step} | ${r.arm} | ${r.status} | ${r.http_status} | **${r.outcome}** | ${r.prompt_tokens} | **${r.cached_tokens}** | ${r.cache_write_tokens ?? '—'} | ${r.error_message ?? '—'} |`,
    ),
    '',
    '## 4. P6-C Multi-Turn Fixed-Transcript Replay Curves',
    ...Object.entries(summary.p6c_multiturn_curves).flatMap(([suite, arms]) => [
      `### ${suite}`,
      ...Object.entries(arms).map(
        ([arm, turns]) =>
          `- **${arm}**: ${turns.map((t) => `T${t.turn}(cached=${t.cached_tokens}, reas=${t.reasoning_tokens}, cum=$${t.cumulative_usd ?? 'inc'}, ok=${t.exact})`).join(' → ')}`,
      ),
      '',
    ]),
  ];
  return `${lines.join('\n')}\n`;
}

function buildWireBodyAndIdentity(job) {
  const body = buildCompletionBodyV3({
    model: job.model,
    messages: job.messages,
    effort: job.effort,
    serviceTier: job.serviceTier,
    maxTokens: job.maxTokens,
    reasoningMaxTokens: job.reasoningMaxTokens,
    sessionId: job.sessionId,
    extraBody: job.extraBody,
  });
  const wireSha = requestHash(body);
  const identity = v3RequestIdentity(
    { ...job, item: job.itemId, variant: `${job.serviceTier}:${job.reasoningConfig}:${job.meta?.variant ?? ''}` },
    wireSha,
  );
  return { body, wireSha, identity };
}

export async function runWave3({
  stages = WAVE3_STAGES,
  live = false,
  allowKeyAlias = false,
  concurrency = 3,
  intervalMs = 3000,
  runId = 'wave3-v3-s1',
} = {}) {
  assertSafeRunId(runId);
  const ledger = new BudgetLedgerV3({ concurrency });

  // * Pre-plan ALL selected stages upfront and validate COMBINED per-envelope + global affordability BEFORE any live call!
  const plannedByStage = [];
  const byEnvPending = new Map();
  for (const st of stages) {
    const jobs = await planWave3Stage(st, { run: runId, intervalMs });
    const envName = envelopeForWave3Stage(st);
    const pending = jobs
      .filter((j) => !ledger.hasCompletedJob(buildWireBodyAndIdentity(j).identity, null))
      .map((j) => j.reservation);
    plannedByStage.push({ stage: st, envName, jobs, pending });
    if (!byEnvPending.has(envName)) byEnvPending.set(envName, []);
    byEnvPending.get(envName).push(...pending);
  }

  const combinedByEnvelope = {};
  let totalAll = 0;
  let anyExceeded = false;
  for (const [envName, list] of byEnvPending.entries()) {
    const bud = dryRunBudgetV3(list, envName, ledger);
    combinedByEnvelope[envName] = {
      pending_calls: bud.calls,
      estimated_max_usd: bud.estimated_max_usd,
      projected_envelope_usd: bud.projected_envelope_usd,
      envelope_usd: V3_STAGE_ENVELOPES[envName],
      envelope_exceeded: bud.envelope_exceeded,
    };
    totalAll += bud.estimated_max_usd;
    if (bud.envelope_exceeded) anyExceeded = true;
  }
  const combinedGlobal = round(ledger.spentCombined().total + totalAll, 6);

  if (!live) {
    return {
      mode: 'dry-run',
      run: runId,
      stages: plannedByStage.map(({ stage, envName, jobs, pending }) => ({
        stage,
        envelope: envName,
        total_jobs: jobs.length,
        pending_jobs: pending.length,
        estimated_max_usd: round(sum(pending.map((p) => p.estimated_max_usd)), 6),
      })),
      combined_by_envelope: combinedByEnvelope,
      any_envelope_exceeded: anyExceeded,
      combined_projected_global_usd: combinedGlobal,
      soft_stop_exceeded: combinedGlobal > V3_COMBINED_SOFT_STOP_USD,
      current_budget: ledger.snapshot(),
    };
  }

  if (anyExceeded || combinedGlobal > V3_COMBINED_SOFT_STOP_USD) {
    throw new BudgetExhausted(
      `Wave3 combined affordability failed before dispatch: combined=$${combinedGlobal}/$${V3_COMBINED_SOFT_STOP_USD}, envelopes=${JSON.stringify(combinedByEnvelope)}`,
      { combined_by_envelope: combinedByEnvelope, combined_projected_global_usd: combinedGlobal },
    );
  }

  const env = loadResearchEnv(process.env, { allowKeyAlias });
  const client = new OpenRouterClientV3({ env, allowLocalAlias: allowKeyAlias, timeoutMs: 180000 });
  mkdirSync(V3_PATHS.checkpoints, { recursive: true });
  const baselineKeyUsage = await client.keyUsage();

  const stageResults = [];
  let fatalError = null;
  let totalFailures = 0;

  const isFatal = (error) =>
    error instanceof BudgetExhausted ||
    ['reservation_overrun', 'lock_timeout', 'missing_cost_circuit_breaker'].includes(error?.code);

  const persistProgress = () => {
    ledger.reload();
    const summary = summarizeWave3Records(ledger.records, { runId });
    atomicJson(WAVE3_JSON, summary);
    writeFileSync(WAVE3_MD, renderWave3Markdown(summary), 'utf8');
  };

  for (const { stage: st, jobs } of plannedByStage) {
    if (fatalError) break;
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
        serviceTier: job.serviceTier,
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
          const err = new Error(`unresolved prior reservation for ${job.itemId}`);
          err.code = 'active_or_unresolved_reservation';
          throw err;
        }
        return { skipped: true, reason: claim.reason };
      }
      const reservation = claim.reservation;

      let anyAttemptReported = false;
      let lastAttemptPersisted = false;
      let latest = null;
      try {
        await client.complete(
          {
            model: job.model,
            messages: job.messages,
            effort: job.effort,
            serviceTier: job.serviceTier,
            maxTokens: job.maxTokens,
            reasoningMaxTokens: job.reasoningMaxTokens,
            sessionId: job.sessionId,
            extraBody: job.extraBody,
            minVisionTokensPerPage: job.minVisionTokensPerPage,
            fallbackEstimate: reservation.estimated_max_usd,
          },
          {
            onAttempt: async ({ attempt, httpStatus, result: attemptResult, error }) => {
              anyAttemptReported = true;
              lastAttemptPersisted = false;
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
              // * Safe non-throwing scorer guarantees billed completion ALWAYS appends to ledger (ASTRA-H1).
              const scored = !technical && attemptResult ? safeScoreWave3(job, rawAnswer) : null;
              const logicalTotalMs = performance.now() - logicalStart;
              const isOverrun = typeof usage.cost === 'number' && usage.cost > reservation.estimated_max_usd + 1e-12;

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
                reasoning_config: job.reasoningConfig,
                requested_service_tier: job.serviceTier,
                returned_service_tier: res?.service_tier ?? null,
                api: 'chat',
                series: 1,
                envelope: job.envelope,
                attempt,
                http_status: httpStatus,
                request_sha256: wireSha,
                request_identity: identity,
                reservation,
                reservation_overrun: isOverrun,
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
                generation_id: res?.generation_id ?? null,
                finish_reason: res?.finish_reason ?? null,
                raw_answer: rawAnswer,
                expected: job.expected,
                score_details: scored,
                exact_verdict: scored?.exact ?? null,
                meta: job.meta,
                error_type: technical ? error.code : scored?.error_type ?? null,
                technical_error: technical,
                error_message: technical ? error.message : null,
                status: technical ? 'error' : 'success',
              };
              ledger.append(latest);
              lastAttemptPersisted = true;

              if (isOverrun) {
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
        } else if (lastAttemptPersisted) {
          // * Settle ONLY when the LAST attempt's completion record was durably appended (ASTRA-H1).
          ledger.settleReservation(reservation);
        }
        throw error;
      } finally {
        ledger.releaseSlot(reservation);
      }
    };

    const parallelJobs = jobs.filter((j) => !j.sequentialGroup);
    const seqByGroup = new Map();
    for (const j of jobs.filter((x) => Boolean(x.sequentialGroup))) {
      if (!seqByGroup.has(j.sequentialGroup)) seqByGroup.set(j.sequentialGroup, []);
      seqByGroup.get(j.sequentialGroup).push(j);
    }

    let cursor = 0;
    const worker = async () => {
      while (!fatalError) {
        const idx = cursor++;
        if (idx >= parallelJobs.length) return;
        const job = parallelJobs[idx];
        try {
          await runBySession(job.sessionId, () => executeOne(job));
        } catch (error) {
          if (isFatal(error)) {
            failures.push({ suite: job.suite, item: job.itemId, arm: job.arm, code: error.code ?? error.name, message: error.message });
            fatalError = error;
            return;
          }
          const expected4xx = job.meta?.expect_possible_4xx === true && (error?.httpStatus === 400 || error?.httpStatus === 422);
          if (!expected4xx) {
            failures.push({ suite: job.suite, item: job.itemId, arm: job.arm, code: error.code ?? error.name, message: error.message });
          }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, parallelJobs.length)) }, worker));

    for (const chain of seqByGroup.values()) {
      for (let i = 0; i < chain.length && !fatalError; i++) {
        const job = chain[i];
        try {
          const out = await executeOne(job);
          if (!out.skipped && job.delayAfterMs > 0 && i < chain.length - 1) {
            await new Promise((r) => setTimeout(r, job.delayAfterMs));
          }
        } catch (error) {
          if (isFatal(error)) {
            failures.push({ suite: job.suite, item: job.itemId, arm: job.arm, code: error.code ?? error.name, message: error.message });
            fatalError = error;
            break;
          }
          const expected4xx = job.meta?.expect_possible_4xx === true && (error?.httpStatus === 400 || error?.httpStatus === 422);
          if (!expected4xx) {
            failures.push({ suite: job.suite, item: job.itemId, arm: job.arm, code: error.code ?? error.name, message: error.message });
          }
        }
      }
    }

    totalFailures += failures.length;
    stageResults.push({ stage: st, planned: jobs.length, completed_new: completed.length, failures_count: failures.length, failures });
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
    wave3_json: WAVE3_JSON,
    wave3_md: WAVE3_MD,
    budget: ledger.snapshot(),
  };
}

function parseCli(argv) {
  if (argv.includes('--help') || argv.includes('-h')) return { help: true };
  const opts = { stages: [...WAVE3_STAGES], live: false, allowKeyAlias: false, concurrency: 3, intervalMs: 3000, runId: 'wave3-v3-s1' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--live') { opts.live = true; continue; }
    if (a === '--allow-key-alias') { opts.allowKeyAlias = true; continue; }
    const eq = a.indexOf('=');
    const key = eq >= 0 ? a.slice(2, eq) : a.slice(2);
    const val = eq >= 0 ? a.slice(eq + 1) : argv[++i];
    if (val === undefined || val.startsWith('--')) throw new Error(`[run-wave3] missing value for --${key}`);
    if (key === 'stages') {
      const list = val.split(',').filter(Boolean);
      if (list.length === 0 || !list.every((s) => WAVE3_STAGES.includes(s))) {
        throw new Error(`[run-wave3] invalid --stages ${val}; allowed ${WAVE3_STAGES.join(',')}`);
      }
      opts.stages = list;
    } else if (key === 'concurrency') {
      opts.concurrency = Number(val);
      if (!Number.isInteger(opts.concurrency) || opts.concurrency < 1 || opts.concurrency > 8) {
        throw new Error('[run-wave3] --concurrency must be 1..8');
      }
    } else if (key === 'interval-ms') {
      opts.intervalMs = Number(val);
      if (!Number.isInteger(opts.intervalMs) || opts.intervalMs < 0 || opts.intervalMs > 60000) {
        throw new Error('[run-wave3] --interval-ms must be 0..60000');
      }
    } else if (key === 'run') {
      opts.runId = assertSafeRunId(val);
    } else {
      throw new Error(`[run-wave3] unknown option ${a}`);
    }
  }
  return opts;
}

async function main() {
  const opts = parseCli(process.argv.slice(2));
  if (opts.help) {
    console.log(`Usage: node eval/cyrillic-gemini4/v3/run-wave3.mjs [--stages ${WAVE3_STAGES.join(',')}] [--concurrency N] [--interval-ms N] [--run ID] [--allow-key-alias] [--live]`);
    return;
  }
  const out = await runWave3(opts);
  console.log(JSON.stringify(out, null, 2));
  if (out.mode === 'live' && out.total_failures > 0) process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err?.stack ?? err);
    process.exitCode = 1;
  });
}
