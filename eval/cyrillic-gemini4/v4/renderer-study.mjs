import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { FONT_PATH } from '../config.mjs';
import { encodePagesParallel, loadDenseGeometry, rasterizeDenseText } from '../v2/dense-renderer.mjs';
import { renderTextCustomCanvasPng } from '../v3/p1-renderers.mjs';
import { extractRussianFactsheetV3 } from '../v3/factsheet-v3.mjs';

const corpus = JSON.parse(readFileSync(new URL('./corpora.json', import.meta.url), 'utf8'));
const geometry = { width: 1568, height: 728, fontPx: 10, cellW: 6, lineH: 14, padX: 8, padY: 8 };
const loadBytes = 1_000_000;
const seed = 20261205;

function extractorStudy() {
  let state = seed;
  const next = (limit) => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return Math.floor((state / 4294967296) * limit);
  };
  const tally = { cases: 0, budget_violations: 0, unstable_output: 0, invented_values: 0,
    ordinary_amounts: 0, missing_extracted_amounts: 0, missing_printed_amounts: 0 };
  for (let trial = 0; trial < 160; trial++) {
    const amounts = Array.from({ length: 1 + next(40) }, () => `${1 + next(99999)} ₽`);
    const separators = ['. ', '\n', '; ', ' — '];
    const source = amounts.map((s, i) => `Квитанция ${i + 1}, сумма ${s}`).join(separators[next(4)]);
    const budget = 512 + next(4000);
    const one = extractRussianFactsheetV3(source, { maxChars: budget });
    const two = extractRussianFactsheetV3(source, { maxChars: budget });
    tally.cases++;
    tally.budget_violations += Number(Array.from(one.text).length > budget);
    tally.unstable_output += Number(one.text !== two.text);
    for (const value of Object.values(one.categories).flat()) {
      tally.invented_values += Number(!source.includes(value));
    }
    const extracted = new Set(one.categories.rubles);
    for (const amount of new Set(amounts)) {
      tally.ordinary_amounts++;
      tally.missing_extracted_amounts += Number(!extracted.has(amount));
      tally.missing_printed_amounts += Number(!one.text.includes(amount));
    }
  }
  return { seed, ...tally };
}

function detectorStudy() {
  // * Evaluate the historical verbatim-membership rule with independently labeled ordinary answers.
  const cases = [
    ['arithmetic', 'Цена 300, скидка 20.', '280', true],
    ['arithmetic', 'Цена 300, скидка 20.', '260', false],
    ['inflection', 'Встреча в Калуге.', 'Калуга', true],
    ['inflection', 'Встреча в Калуге.', 'Омск', false],
    ['attribution', 'Восток: 80. Запад: 40.', '80', true],
    ['attribution', 'Восток: 80. Запад: 40.', '40', false],
    ['negation', 'Север: закрыто. Юг: не закрыто.', 'закрыто', true],
    ['negation', 'Север: закрыто. Юг: не закрыто.', 'не закрыто', false],
  ];
  const counts = {};
  for (const [kind, source, answer, correct] of cases) {
    const row = counts[kind] ??= { correct: 0, false_alarm: 0, incorrect: 0, missed_error: 0 };
    const accepted = source.includes(answer);
    if (correct) { row.correct++; row.false_alarm += Number(!accepted); }
    else { row.incorrect++; row.missed_error += Number(accepted); }
  }
  // * A single-slot lexical diagnostic binds the reply to the requested region before comparing polarity.
  let n = 0;
  let correct = 0;
  for (const negated of [false, true]) {
    const value = negated ? 'не закрыто' : 'закрыто';
    const opposite = negated ? 'закрыто' : 'не закрыто';
    const source = `Север: ${value}. Юг: ${opposite}.`;
    for (const [reply, gold] of [[value, true], [opposite, false]]) {
      n++;
      const match = /^Север: (не )?закрыто\./u.exec(source);
      const accepted = Boolean(match) && Boolean(match[1]) === reply.startsWith('не ');
      correct += Number(accepted === gold);
    }
  }
  return { substring: counts, scoped_polarity: { cases: n, decisions_correct: correct } };
}

async function main() {
  const { values } = parseArgs({ options: { help: { type: 'boolean', short: 'h' },
    load: { type: 'boolean' }, python: { type: 'string', default: 'python' } } });
  if (values.help) {
    console.log('node renderer-study.mjs [--python EXECUTABLE] [--load] | emits local numeric measurements; --load renders 1,000,000 UTF-8 bytes');
    return;
  }
  const samples = {};
  const g = await loadDenseGeometry('G3T');
  const atlasGeometry = { width: g.width, height: g.height, fontPx: g.fontPx, cellW: g.cellW,
    lineH: g.cellPitchH, padX: g.padX, padY: g.padY, cols: g.cols, rows: g.rows, baseline: g.baselineY };
  const workloads = corpus.telegram_holdout.chats.map((chat) => chat.text);
  const inputs = { public_ru: corpus.public_ru, telegram_holdout: corpus.telegram_holdout.chats[0],
    multipage_layout: { text: (corpus.public_ru.text + '\n').repeat(240) } };
  for (const [name, data] of Object.entries(inputs)) {
    const pages = await renderTextCustomCanvasPng(data.text, geometry);
    samples[name] = { text: data.text, pages: pages.map((p) => p.bytes.toString('base64')) };
    const unsupported = [...data.text].filter((ch) => ch !== '\n' && g.atlas.rank(ch.codePointAt(0)) < 0);
    samples[name].atlas_unsupported_n = unsupported.length;
    if (unsupported.length === 0) {
      const encoded = await encodePagesParallel('png', rasterizeDenseText(data.text, g), 1);
      samples[name].atlas_pages = encoded.map((p) => p.bytes.toString('base64'));
    }
  }
  const result = spawnSync(values.python, ['-B', fileURLToPath(new URL('./pillow-study.py', import.meta.url))], {
    input: JSON.stringify({ geometry, atlasGeometry, font: FONT_PATH, samples, workloads }), encoding: 'utf8', maxBuffer: 8_000_000,
  });
  if (result.status !== 0) throw new Error('Local Pillow measurement failed. Check Python and Pillow availability.');
  const report = { extractor: extractorStudy(), detector: detectorStudy(), renderer: JSON.parse(result.stdout) };
  if (values.load) {
    const phrase = 'Утром библиотека открывает двери для читателей. ';
    const repeats = Math.floor(loadBytes / Buffer.byteLength(phrase));
    const source = phrase.repeat(repeats) + ' '.repeat(loadBytes - repeats * Buffer.byteLength(phrase));
    const before = performance.now();
    const pages = await encodePagesParallel('png', rasterizeDenseText(source, g), 1);
    report.load = { input_utf8_bytes: Buffer.byteLength(source), pages: pages.length,
      encoded_bytes: pages.reduce((s, p) => s + p.bytes.length, 0), wall_ms: performance.now() - before,
      process_peak_rss_kib: process.resourceUsage().maxRSS };
  }
  console.log(JSON.stringify(report, null, 2));
}

main().catch(() => { console.error('Local renderer experiment failed. Check built pxpipe, Python and Pillow.'); process.exitCode = 1; });
