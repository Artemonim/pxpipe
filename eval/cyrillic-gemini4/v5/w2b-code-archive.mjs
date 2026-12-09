/** Sealed arithmetic archive representations and bounded tools for its page coordinates. */
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import { encodePage } from '../webp.mjs';
import { openRouterImagePart } from './client-v5.mjs';
import { parseModelJson } from './json-parse.mjs';
import { renderVp8lPages } from './w2a-direct-fixtures.mjs';
import { strictObject } from './w2b-runner.mjs';
import { fixtureBytes } from './w2b-code-corpus.mjs';
import { keysAre } from './w2b-code-sandbox.mjs';

const fontName = 'W2BFixtureMono';
const fontPath = fileURLToPath(new URL('../../../assets/JetBrainsMono-Regular.ttf', import.meta.url));
const pageLines = 24;
export const text = (value) => ({ type: 'text', text: value });
export async function vp8l(content, geometry = 'G3T_HOLLOW0', detail = 'low') {
  return (await renderVp8lPages(content, geometry)).map((page) => openRouterImagePart(page, { detail }));
}

function linePage(lines, px) {
  if (!GlobalFonts.has(fontName) && !GlobalFonts.registerFromPath(fontPath, fontName)) throw new Error('Missing fixture font');
  const pitch = px + 4;
  const width = Math.ceil(Math.max(...lines.map((s) => [...s].length)) * px * 0.68) + 12;
  const canvas = createCanvas(width, lines.length * pitch + 4);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, width, canvas.height);
  ctx.fillStyle = 'black';
  ctx.textBaseline = 'top';
  ctx.font = px + 'px "' + fontName + '"';
  lines.forEach((line, i) => ctx.fillText(line, 4, 2 + i * pitch));
  return { ctx, pitch };
}

async function rasterRegion(ctx, top, height) {
  const width = ctx.canvas.width;
  const { data } = ctx.getImageData(0, top, width, height);
  const pixels = Uint8Array.from({ length: width * height }, (_, i) => data[4 * i]);
  return encodePage('webplossless', { width, height, pixels });
}

async function langAware(notes) {
  const runs = [];
  for (const line of notes.split('\n')) {
    const ascii = /^[\x20-\x7e]*(?: ×\d+)?$/u.test(line);
    if (runs.at(-1)?.ascii === ascii) runs.at(-1).lines.push(line);
    else runs.push({ ascii, lines: [line] });
  }
  const pages = [];
  for (const run of runs) {
    if (run.ascii) {
      const { ctx } = linePage(run.lines, 8);
      pages.push(openRouterImagePart(await rasterRegion(ctx, 0, ctx.canvas.height), { detail: 'low' }));
    } else pages.push(...await vp8l(run.lines.join('\n'), 'G3R'));
  }
  return pages;
}

/** Consecutive runs retain their positions, including repetitions across distinct runs. */
export function dedupCi(raw) {
  const runs = [];
  for (const row of raw.replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, '').replaceAll('\r\n', '\n').split('\n')) {
    const line = row.split('\r').at(-1);
    if (runs.at(-1)?.line === line) runs.at(-1).count++;
    else runs.push({ line, count: 1 });
  }
  return runs.map(({ line, count }) => count === 1 ? line : `${line} ×${count}`).join('\n');
}

function ciLog(item) {
  return item.archive.trimEnd().split('\n').filter((s) => s.startsWith('[CI]') || s.startsWith('[ARCH]'))
    .flatMap((line, i) => Array.from({ length: 1 + i % 4 }, () => `running\r\x1b[36m${line}\x1b[0m`)).join('\r\n');
}

export async function structureParts(item, arm) {
  const source = `def solve(x):\n    return ${item.base}\n\ndef measure(samples):\n    return [solve(x) for x in samples]\n\ndef label(slot):\n    return "rack-" + str(slot)\n`;
  const raw = ciLog(item);
  if (arm === 'ci-raw' || arm === 'ci-dedup') return [text(source), text(arm === 'ci-raw' ? raw : dedupCi(raw))];
  const tree = JSON.parse(fixtureBytes('skeleton', source));
  const skeleton = tree.map((fn, i) => fn.signature + '  # body ' + (i + 1)).join('\n');
  const bodies = tree.map((fn, i) => `body ${i + 1}\n${fn.body}`).join('\n');
  const logs = dedupCi(raw);
  const parts = [text(skeleton)];
  if (arm === 'ast-text') return [...parts, text(bodies), text(logs)];
  if (arm === 'langaware-8px') return [...parts, ...await langAware(bodies), ...await langAware(logs)];
  parts.push(...await vp8l(bodies, 'G3R'));
  return [...parts, ...await vp8l(logs, 'G3R')];
}

export function archivePages(archive) {
  const lines = archive.trimEnd().split('\n');
  return Array.from({ length: Math.ceil(lines.length / pageLines) }, (_, i) => lines.slice(i * pageLines, (i + 1) * pageLines));
}

/** Only source record labels and their positions appear in the directory. */
export function archiveIndex(pages) {
  return pages.map((lines, i) => {
    const tags = lines.flatMap((line, j) => {
      const label = /^(\[ARCH\]|\[CI\] (?:PASS|FAIL)|Ход \d+)/u.exec(line)?.[1];
      return label ? [`${j + 1} ${label}`] : [];
    });
    return `Page ${i + 1}, lines 1–${lines.length}: ${tags.join(', ')}`;
  }).join('\n');
}

const integer = { type: 'integer', minimum: 1 };
const range = strictObject({ page: integer, from: integer, to: integer });
export const archiveTools = ['read_lines', 'crop_block'].map((name) => ({
  type: 'function', function: { name, description: (name === 'read_lines' ? 'Read text' : 'Crop a lossless image')
    + ' from one listed archive page. Page and inclusive line numbers start at 1. Maximum 8 lines.',
  parameters: range },
}));

export function validateToolTurn(outcome, pages) {
  const invalid = (reason) => ({ valid: false, exact: false, tool_path_valid: false, reason });
  if (!outcome.ok || !outcome.assistant_replayable) return invalid('unusable_assistant');
  const envelope = parseModelJson(outcome.assistant_json);
  if (!envelope.strictBare || envelope.value?.role !== 'assistant') return invalid('assistant_envelope');
  const message = envelope.value;
  const calls = message.tool_calls;
  if (!Array.isArray(calls) || !calls.length || calls.length > 3) return invalid('tool_count');
  const ids = new Set();
  const selections = [];
  for (const call of calls) {
    if (call?.type !== 'function' || typeof call.id !== 'string' || !call.id.trim() || call.id.length > 256
      || ids.has(call.id) || !archiveTools.some((t) => t.function.name === call.function?.name)) return invalid('tool_identity');
    ids.add(call.id);
    const raw = call.function.arguments;
    const parsed = typeof raw === 'string' && raw.length <= 256 ? parseModelJson(raw) : null;
    if (!parsed?.strictBare || !keysAre(parsed.value, ['page', 'from', 'to'])) return invalid('tool_arguments');
    const { page, from, to } = parsed.value;
    if (![page, from, to].every((n) => Number.isSafeInteger(n) && n >= 1) || page > pages.length
      || from > to || to > pages[page - 1].length || to - from >= 8) return invalid('tool_range');
    selections.push({ id: call.id, name: call.function.name, page, from, to });
  }
  return { valid: true, exact: true, tool_path_valid: true, selections };
}

export async function toolResults(assistantJson, pages) {
  // * Resume validates the saved native envelope again before indexing this fixture.
  const checked = validateToolTurn({ ok: true, assistant_replayable: true, assistant_json: assistantJson }, pages);
  if (!checked.valid) throw new Error('Stored tool turn failed archive validation');
  const messages = [JSON.parse(assistantJson)], images = [], audit = [];
  for (const selection of checked.selections) {
    const { page, from, to, id, name } = selection;
    const lines = pages[page - 1];
    const excerpt = lines.slice(from - 1, to).join('\n');
    let content;
    if (name === 'read_lines') content = JSON.stringify({ page, from, to, text: excerpt });
    else {
      const { ctx, pitch } = linePage(lines, 14);
      const crop = await rasterRegion(ctx, 2 + (from - 1) * pitch, (to - from + 1) * pitch);
      images.push(text('crop ' + id), openRouterImagePart(crop, { detail: 'low' }));
      content = JSON.stringify({ page, from, to, attachment: id, mime: crop.mime, width: crop.width, height: crop.height,
        sha256: createHash('sha256').update(crop.bytes).digest('hex') });
    }
    messages.push({ role: 'tool', tool_call_id: id, content });
    audit.push({ ...selection, result: JSON.parse(content), source_text: excerpt });
  }
  // * Chat tool messages carry strings. Corresponding raster blocks follow the complete tool-result group.
  if (images.length) messages.push({ role: 'user', content: images });
  return { messages, audit };
}
