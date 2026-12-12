import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DailyBudgetGuard } from './budget-v5.mjs';
import { dispatchDirectGoogle } from './client-v5.mjs';
import { createJournal, loadBudgetFromJournals } from './journal-v5.mjs';
import { parseModelJson } from './json-parse.mjs';
import { cell as projectCell, metrics as measureCells } from './w2-report.mjs';
import { ACK, buildCacheJobs } from './w2a-cache.mjs';
import {
  PDF_CASES,
  auditPdf,
  buildNativeTextPdf,
  buildRasterPdf,
} from './w2a-direct-pdf.mjs';
import { ANSWER_SCHEMA, prepareCall } from './w2a-direct.mjs';
import { ultraCases, ultraCells } from './w2a-direct-fixtures.mjs';
import { opticalChart } from './w2a-optics-fixtures.mjs';
import {
  JOURNALS as OPTICS_JOURNALS,
  PROTOCOL as OPTICS_PROTOCOL,
  WAVE as OPTICS_WAVE,
  buildProgram as buildOpticsProgram,
  evaluate as evaluateOptics,
  runLive as runOpticsLive,
} from './w2a-optics.mjs';

const FIXED_NOW = Date.parse('2032-04-05T12:00:00.000Z');
const PACING_KEYS = ['V5_PACING_MIN_INTERVAL_MS', 'V5_PACING_TPM_LIMIT'];
const originalPacing = Object.fromEntries(PACING_KEYS.map((key) => [key, process.env[key]]));
const ownedTemporaryDirectories = new Set();

function scratchDirectory() {
  const configuredRelay = process.env.AGENTRELAY_TEMP;
  const relayRoot = typeof configuredRelay === 'string' && configuredRelay.trim() ? configuredRelay : null;
  const directory = mkdtempSync(join(relayRoot ?? tmpdir(), 'pxpipe-w2a-optics-test-'));
  if (!relayRoot) ownedTemporaryDirectories.add(directory);
  return directory;
}

function syntheticEnv(directory) {
  const path = join(directory, 'research.env');
  writeFileSync(path, 'GEMINI_API_KEY=synthetic-google-key\n', 'utf8');
  return path;
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
}

function directPayload(answer, { prompt = 5000, text = prompt, image = null } = {}) {
  const promptTokensDetails = [{ modality: 'TEXT', tokenCount: text }];
  if (image != null) promptTokensDetails.push({ modality: 'IMAGE', tokenCount: image });
  return {
    candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: JSON.stringify(answer) }] } }],
    usageMetadata: {
      promptTokenCount: prompt,
      candidatesTokenCount: 12,
      thoughtsTokenCount: 0,
      cachedContentTokenCount: 0,
      promptTokensDetails,
    },
  };
}

function standardUsd(row) {
  const usage = row.usage;
  return (usage.prompt_tokens * 1.5 + (usage.completion_tokens + (usage.reasoning_tokens ?? 0)) * 7.5) / 1_000_000;
}

async function wireBody(prepared, envPath) {
  let captured;
  const dispatch = await dispatchDirectGoogle({
    model: 'google/gemini-4-hydrogen',
    systemInstruction: prepared.system,
    contents: prepared.contents,
    responseSchema: ANSWER_SCHEMA,
    thinkingLevel: 'LOW',
    maxOutputTokens: 10_000,
    syntheticConfirmed: true,
    envPath,
    pacing: { enabled: false, maxRetries: 0 },
    fetchImpl: async (_url, init) => {
      captured = JSON.parse(init.body);
      return jsonResponse(directPayload({ answer: '' }));
    },
  });
  expect(dispatch.ok).toBe(true);
  expect(captured).toBeDefined();
  return captured;
}

function pdfStreams(bytes) {
  const streams = [];
  for (const match of bytes.toString('latin1').matchAll(/(?:^|\n)(\d+) 0 obj\n([\s\S]*?)\nendobj/g)) {
    const body = match[2];
    const stream = body.match(/stream\n([\s\S]*)\nendstream/);
    if (!stream) continue;
    const dictionary = body.slice(0, stream.index);
    const raw = Buffer.from(stream[1], 'latin1');
    streams.push({
      id: Number(match[1]),
      dictionary,
      data: dictionary.includes('/FlateDecode') ? inflateSync(raw) : raw,
    });
  }
  return streams;
}

function pdfContents(bytes) {
  const latin = bytes.toString('latin1');
  const ids = [...latin.matchAll(/\/Contents\s+(\d+) 0 R/g)].map((match) => Number(match[1]));
  for (const match of latin.matchAll(/\/Contents\s*\[([^\]]+)\]/g)) {
    ids.push(...[...match[1].matchAll(/(\d+) 0 R/g)].map((entry) => Number(entry[1])));
  }
  const wanted = new Set(ids);
  return pdfStreams(bytes).filter((stream) => wanted.has(stream.id));
}

function mediaBoxes(bytes) {
  return [...bytes.toString('latin1').matchAll(/\/MediaBox \[0 0 (\d+(?:\.\d+)?) (\d+(?:\.\d+)?)\]/g)]
    .map((match) => ({ width: Number(match[1]), height: Number(match[2]) }));
}

function nativeText(bytes) {
  const contents = pdfContents(bytes).map((stream) => stream.data.toString('latin1')).join('\n');
  const unicode = pdfStreams(bytes).map((stream) => stream.data.toString('latin1'))
    .filter((text) => text.includes('beginbfchar')).join('\n');
  const glyphs = new Map([...unicode.matchAll(/<([0-9a-f]+)> <([0-9a-f]+)>/gi)]
    .map((match) => [parseInt(match[1], 16), String.fromCodePoint(parseInt(match[2], 16))]));
  let text = '';
  for (const match of contents.matchAll(/<([0-9a-f]+)> Tj(?:\n(T\*))?/gi)) {
    const hex = match[1];
    expect(hex.length % 4).toBe(0);
    for (let offset = 0; offset < hex.length; offset += 4) {
      const glyph = parseInt(hex.slice(offset, offset + 4), 16);
      expect(glyphs.has(glyph)).toBe(true);
      text += glyphs.get(glyph);
    }
    if (match[2]) text += '\n';
  }
  return text;
}

function textOperators(bytes) {
  const content = pdfContents(bytes).map((stream) => stream.data.toString('latin1')).join('\n');
  return (content.match(/(?:^|\s)BT(?:\s|$)/g)?.length ?? 0)
    + (content.match(/<[^>]+>\s*Tj\b/g)?.length ?? 0)
    + (content.match(/\bTJ\b/g)?.length ?? 0);
}

function normalizeText(text) {
  return text.normalize('NFC').replace(/\s+/gu, ' ').trim();
}

function opticsPayload(job, grounded) {
  return {
    answers: job.questions.map((question) => {
      if (!grounded) return { value: question.expected, page: 0, evidence: '' };
      const evidence = job.fixture.pages[0].split('\n').find((line) => line.includes(question.locator)
        && line.includes(question.expected));
      expect(evidence).toBeDefined();
      return { value: question.expected, page: 1, evidence };
    }),
    candidates: [],
  };
}

beforeEach(() => {
  process.env.V5_PACING_MIN_INTERVAL_MS = '0';
  process.env.V5_PACING_TPM_LIMIT = '1000000000';
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of PACING_KEYS) {
    if (originalPacing[key] === undefined) delete process.env[key];
    else process.env[key] = originalPacing[key];
  }
  for (const directory of ownedTemporaryDirectories) rmSync(directory, { recursive: true, force: true });
  ownedTemporaryDirectories.clear();
});

describe('V5-W2A non-trivial matched optical payloads', () => {
  // * Defect: marker-based PDF claims and tiny fixtures do not prove a dense native layer or a matched visible A4 raster.
  it('round-trips substantial Russian PDF text through real operators and independently inspects raster ink', () => {
    expect.soft(Math.min(...PDF_CASES.map((item) => item.lines.join('\n').length))).toBeGreaterThan(4_000);
    for (const [index, item] of PDF_CASES.entries()) {
      const source = item.lines.join('\n');
      const native = buildNativeTextPdf(item.lines);
      const raster = buildRasterPdf(item.lines);
      expect(normalizeText(nativeText(native.bytes))).toBe(normalizeText(source));
      expect(textOperators(native.bytes)).toBeGreaterThan(0);
      expect(textOperators(raster.bytes)).toBe(0);

      for (const bytes of [native.bytes, raster.bytes]) {
        const boxes = mediaBoxes(bytes);
        expect(boxes.length).toBeGreaterThan(0);
        expect.soft(boxes.every((box) => Math.abs(box.width - 595) < 0.01 && Math.abs(box.height - 842) < 0.01)).toBe(true);
      }
      const image = pdfStreams(raster.bytes).find((stream) => stream.dictionary.includes('/Subtype /Image'));
      expect(image).toBeDefined();
      const dimensions = image.dictionary.match(/\/Width (\d+) \/Height (\d+)/);
      expect(dimensions).not.toBeNull();
      const pixels = Number(dimensions[1]) * Number(dimensions[2]);
      expect(image.data.length).toBe(pixels);
      expect(image.data.filter((value) => value < 250).length).toBeGreaterThan(pixels * 0.001);
      expect(native.textSha256).toBe(raster.textSha256);

      if (index === 0) {
        const withoutMarker = Buffer.from(native.bytes.toString('latin1').replace('%W2A-TEXT', '%W2A-NOTE'), 'latin1');
        expect.soft(auditPdf(withoutMarker).textOperators).toBeGreaterThan(0);
        const markerOnly = Buffer.concat([raster.bytes, Buffer.from('\n%W2A-TEXT\n')]);
        expect(auditPdf(markerOnly).textOperators).toBe(0);
      }
    }
  });

  it('plans 12 genuinely multi-line ultra cases with independently balanced target positions', () => {
    const cases = ultraCases();
    expect(cases).toHaveLength(12);
    const pages = cases.flatMap((item) => item.page_texts);
    expect.soft(Math.min(...pages.map((text) => text.length))).toBeGreaterThanOrEqual(2_000);
    expect.soft(Math.min(...pages.map((text) => text.split('\n').filter((line) => line.trim()).length))).toBeGreaterThanOrEqual(20);
    expect.soft(Math.min(...pages.map((text) => new Set(text.split('\n').map((line) => line.trim())).size))).toBeGreaterThanOrEqual(20);

    for (const pageCount of [2, 4]) {
      for (let factPage = 0; factPage < pageCount; factPage += 1) {
        expect(cases.filter((item) => item.page_count === pageCount && item.fact_page === factPage)).toHaveLength(2);
      }
    }
    for (const item of cases) {
      expect(item.question.toLowerCase()).not.toContain(item.expected_answer.toLowerCase());
      item.page_texts.forEach((text, page) => {
        expect(text.toLowerCase().includes(item.expected_answer.toLowerCase())).toBe(page === item.fact_page);
      });
    }
  });

  it('serializes every planned ultra sheet as one unscaled, uncropped VP8L request', async () => {
    const directory = scratchDirectory();
    const envPath = syntheticEnv(directory);
    const renderCache = new Map();
    const sheets = ultraCells(ultraCases()).filter((job) => job.arm.startsWith('ultra_'));
    expect(sheets).toHaveLength(12);
    for (const job of sheets) {
      const prepared = await prepareCall(job, renderCache);
      const body = await wireBody(prepared, envPath);
      const parts = body.contents[0].parts;
      const images = parts.filter((part) => part.inlineData?.mimeType === 'image/webp');
      expect(images).toHaveLength(1);
      const bytes = Buffer.from(images[0].inlineData.data, 'base64');
      expect(bytes.toString('ascii', 12, 16)).toBe('VP8L');
      expect(images[0].mediaResolution.level).toBe('MEDIA_RESOLUTION_ULTRA_HIGH');
      expect(prepared.legibility).toMatchObject({ scale: 1, crop: false });
      expect(prepared.legibility.page_px).toHaveLength(job.page_count);
      expect(parts.at(-1).text).toBe(job.question);
    }
  }, 60_000);
});

describe('V5-W2A real cache wire and adaptive optics', () => {
  it('keeps every post-ACK text and VP8L prefix byte unchanged while replacing only the document suffix', async () => {
    const directory = scratchDirectory();
    const envPath = syntheticEnv(directory);
    const jobs = buildCacheJobs(2).filter((job) => job.series === 'partial');
    const renderCache = new Map();
    for (const carrier of ['text', 'vp8l']) {
      const pair = jobs.filter((job) => job.carrier === carrier);
      const bodies = [];
      for (const job of pair) bodies.push({ job, body: await wireBody(await prepareCall(job, renderCache), envPath) });
      const [warm, probe] = bodies;
      expect(warm.body.contents.map((turn) => turn.role)).toEqual(['user', 'model', 'user']);
      expect(probe.body.contents.map((turn) => turn.role)).toEqual(['user', 'model', 'user']);
      expect(JSON.stringify(probe.body.contents.slice(0, 2))).toBe(JSON.stringify(warm.body.contents.slice(0, 2)));
      expect(warm.body.contents[1].parts).toEqual([{ text: ACK }]);
      if (carrier === 'text') expect(warm.body.contents[0].parts[0].text).toHaveLength(72_000);
      else {
        expect(warm.body.contents[0].parts.length).toBeGreaterThan(0);
        for (const part of warm.body.contents[0].parts) {
          expect(part.inlineData.mimeType).toBe('image/webp');
          expect(Buffer.from(part.inlineData.data, 'base64').toString('ascii', 12, 16)).toBe('VP8L');
        }
      }

      const tails = bodies.map(({ job, body }) => {
        const tail = body.contents[2].parts[0].text;
        expect(tail.startsWith(job.post_ack_retained)).toBe(true);
        expect(tail.endsWith(`\n${job.question}`)).toBe(true);
        return tail.slice(job.post_ack_retained.length, tail.length - job.question.length - 1);
      });
      expect(tails[0]).toBe(warm.job.post_ack_suffix);
      expect(tails[1]).toBe(probe.job.post_ack_suffix);
      expect(tails[1]).not.toBe(tails[0]);
      expect(probe.job.question).toBe(warm.job.question);
    }
  }, 60_000);

  it('uses a real dense Text reference, escalates an ungrounded correct value, accounts both legs, and resumes without a duplicate', async () => {
    const directory = scratchDirectory();
    const path = join(directory, OPTICS_JOURNALS.dense);
    const jobs = (await buildOpticsProgram()).dense;
    const text = jobs.find((job) => job.group_id === 'dense-0' && job.arm === 'text');
    const cascade = jobs.find((job) => job.group_id === 'dense-0' && job.arm === 'cascade');
    expect(text).toBeDefined();
    expect(cascade).toBeDefined();
    const journal = createJournal(path);
    for (const job of jobs.filter((item) => item !== text && item !== cascade)) {
      journal.append({
        event: 'ineligible', logical_id: job.cell_id, group_id: job.group_id, arm: job.arm,
        wave: OPTICS_WAVE, protocol: OPTICS_PROTOCOL, stage: 'dense', reason: 'outside_this_probe', at: FIXED_NOW,
      });
    }

    const requests = [];
    const fetchImpl = vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body);
      requests.push(body);
      if (requests.length === 1) return jsonResponse(directPayload(opticsPayload(text, true), { prompt: 6000, text: 6000 }));
      if (requests.length === 2) {
        return jsonResponse(directPayload(opticsPayload(cascade, false), { prompt: 5100, text: 100, image: 5000 }));
      }
      return jsonResponse(directPayload(opticsPayload(cascade, true), { prompt: 5100, text: 100, image: 5000 }));
    });
    const outcome = await runOpticsLive({
      stage: 'dense', directory, envPath: syntheticEnv(directory), fetchImpl, clock: () => FIXED_NOW, resume: true,
    });
    expect(outcome.stopped).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(requests[0].contents[0].parts.every((part) => typeof part.text === 'string')).toBe(true);
    expect(requests[0].contents[0].parts.map((part) => part.text).join('\n')).toContain(text.fixture.pages[0]);

    const rows = journal.readAll();
    const results = rows.filter((row) => row.event === 'result');
    expect(results.map((row) => row.leg)).toEqual(['text', 'cascade', 'high']);
    expect(results[0].usage.text_tokens).toBeGreaterThan(2_000);
    expect(results[1]).toMatchObject({ value_exact: true, needs_clarification: true, next_leg: 'high', reference_tokens: 6000 });
    expect(results[2]).toMatchObject({ exact: true, grounded: true, next_leg: null, reference_tokens: 6000 });
    expect(rows.filter((row) => row.event === 'start')).toHaveLength(3);
    expect(rows.filter((row) => row.event === 'start').every((row) => row.hold > 0)).toBe(true);
    for (const row of results) {
      expect(row.estimated_usd).toBeCloseTo(standardUsd(row), 12);
      expect(row.observed_usd).toBeNull();
      expect(row.held_usd).toBeNull();
    }
    const guard = new DailyBudgetGuard({ now: () => FIXED_NOW });
    loadBudgetFromJournals(guard, [path]);
    expect(guard.summary().calls).toBe(3);
    expect(guard.summary().total_spent_usd).toBeCloseTo(results.reduce((sum, row) => sum + standardUsd(row), 0), 12);

    const before = readFileSync(path);
    const resumedFetch = vi.fn(async () => { throw new Error('resume must not repeat a completed leg'); });
    await runOpticsLive({
      stage: 'dense', directory, envPath: syntheticEnv(directory), fetchImpl: resumedFetch, clock: () => FIXED_NOW, resume: true,
    });
    expect(resumedFetch).not.toHaveBeenCalled();
    expect(readFileSync(path)).toEqual(before);
    expect(existsSync(`${path}.lock`)).toBe(false);
  }, 60_000);
});

describe('V5-W2A mira symbol measurement', () => {
  it('accepts mira separators as zero-CER symbols without admitting wrong, invalid, non-mira, or no-context answers', () => {
    const fixture = {
      id: 'mira-synthetic-separators', kind: 'mira', width: 384, height: 384, pages: [],
      bands: [{ tag: 'M1', sizePx: 1, code: 'CHCVH' }],
    };
    const question = { field: 'M1', size_px: 1, expected: 'CHCVH', question: 'M1 слева направо.' };
    const job = {
      cell_id: 'w2a.optics.native.mira-synthetic-separators.low', group_id: fixture.id, cluster: fixture.id,
      stage: 'native', arm: 'low', fixture, questions: [question],
    };
    const substrate = { meta: { page_ids: [1] }, pages: [] };
    const run = (value, { target = job, page = 1, evidence = 'M1' } = {}) => {
      const raw = JSON.stringify({ answers: [{ value, page, evidence }], candidates: [] });
      const evaluation = evaluateOptics(target, target.arm, parseModelJson(raw), true, substrate);
      const result = {
        event: 'result', cell_id: target.cell_id, logical_id: target.cell_id,
        ok: true, http_status: 200, invalid_format: !evaluation.schema_valid, raw_answer: raw, ...evaluation,
      };
      const projected = projectCell(target, [result]);
      return { raw, evaluation, projected, measured: measureCells([projected]) };
    };

    for (const value of ['CHCVH', 'C H C V H', 'C,H,C,V,H', 'C, H, C, V, H']) {
      const { evaluation } = run(value);
      expect.soft(evaluation.exact).toBe(true);
      expect.soft(evaluation.fields[0]).toMatchObject({ value_exact: true, exact: true, cer: 0 });
    }
    const accepted = run('C, H, C, V, H');
    expect(accepted.projected.result.raw_answer).toBe(accepted.raw);
    expect(accepted.projected.fields).toEqual(accepted.evaluation.fields);
    expect(accepted.measured).toMatchObject({ finished: 1, solved: 1, solved_fields: 1, exact_itt: 1 });

    for (const value of ['C H V C H', 'C,H,C,V,V', 'CHVH', 'XHCVH']) {
      const { evaluation } = run(value);
      expect(evaluation.exact).toBe(false);
      expect(evaluation.fields[0]).toMatchObject({ value_exact: false, exact: false });
      expect(evaluation.fields[0].cer).toBeGreaterThan(0);
    }

    const otherFixture = opticalChart('v1', [384, 384]);
    const otherQuestion = otherFixture.questions[0];
    const otherJob = {
      ...job, cell_id: 'w2a.optics.native.v1-synthetic.low', group_id: otherFixture.id,
      fixture: otherFixture, questions: [otherQuestion],
    };
    expect(otherQuestion.expected.length).toBeGreaterThan(1);
    expect(run(otherQuestion.expected, { target: otherJob }).evaluation.exact).toBe(true);
    expect(run([...otherQuestion.expected].join(', '), { target: otherJob }).evaluation.exact).toBe(false);

    const invalid = run('C,H,C,V,H', { page: '1' });
    expect(invalid.evaluation.schema_valid).toBe(false);
    expect(invalid.evaluation.fields[0]).toMatchObject({ exact: false, cer: null });
    const noContext = run('C,H,C,V,H', { target: { ...job, arm: 'no_context' }, page: 0, evidence: '' });
    expect(noContext.evaluation.fields[0]).toMatchObject({ value_exact: false, exact: false });
    expect(run('', { target: { ...job, arm: 'no_context' }, page: 0, evidence: '' }).evaluation.exact).toBe(true);
  });
});
