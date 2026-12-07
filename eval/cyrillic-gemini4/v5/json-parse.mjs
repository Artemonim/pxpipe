/**
 * @fileoverview Strict and fenced JSON parsing for Gemini 4 research replies.
 * Bare `JSON.parse` stays on the `strictBare` path so without-schema ablations
 * can count markdown fences separately.
 */

/**
 * @typedef {object} MarkdownFenceStrip
 * @property {string} text Normalized text. Fence contents when `fenced` is true.
 * @property {boolean} fenced True when `text` is the inside of one accepted fence.
 * @property {boolean} hadSurroundingProse True when accepted fence text had other payload around it.
 */

/**
 * @typedef {object} ModelJsonResult
 * @property {boolean} ok
 * @property {boolean} strictBare True only when the whole reply was valid JSON.
 * @property {boolean} fenced True when a markdown fence supplied the parsed JSON.
 * @property {boolean} hadSurroundingProse
 * @property {unknown} value
 * @property {string|null} extracted Exact string passed to a successful `JSON.parse`, otherwise null.
 * @property {'empty_or_non_string'|'json_parse_failed'|null} error
 */

const OPENING_FENCE_LINE = /^[ \t]{0,3}```[ \t]*[A-Za-z0-9_+-]*[ \t]*$/u;
const CLOSING_FENCE_LINE = /^[ \t]{0,3}```[ \t]*$/u;
const INLINE_LANGUAGE = /^[ \t]*([A-Za-z0-9_+-]*)([ \t]+|[{["])([\s\S]*)$/u;

/**
 * Drops a leading BOM and surrounding whitespace from a model reply.
 * @param {string} raw
 * @returns {string}
 */
function trimModelText(raw) {
  return raw.replace(/^\uFEFF+/u, '').trim();
}

/**
 * @param {string} text
 * @returns {boolean}
 */
function isJsonValue(text) {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Reads one single-line fence. The whole inner text wins when it is already JSON,
 * so `true`, `42`, or `-1` are not consumed as a language tag.
 * A language tag is removed only when horizontal whitespace or `{`, `[`, or `"` follows it.
 * @param {string} text
 * @returns {string|null}
 */
function extractInlineFence(text) {
  if (!text.startsWith('```') || !text.endsWith('```') || text.length < 6) return null;
  const rawInner = text.slice(3, -3);
  const untagged = rawInner.trim();
  if (untagged.length > 0 && isJsonValue(untagged)) return untagged;
  const tagged = INLINE_LANGUAGE.exec(rawInner);
  if (!tagged) return null;
  const separator = tagged[2];
  const rest = tagged[3];
  const body = (/^[{["]$/u.test(separator) ? separator : '') + rest;
  return body.trim();
}

/**
 * Splits a reply into lines while remembering original indexes so CRLF inside a fence survives until trim.
 * @param {string} text
 * @returns {{ text: string, start: number, end: number }[]}
 */
function lineSpans(text) {
  const lines = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) !== 10) continue;
    const hasCr = index > start && text.charCodeAt(index - 1) === 13;
    const contentEnd = hasCr ? index - 1 : index;
    lines.push({ text: text.slice(start, contentEnd), start, end: index + 1 });
    start = index + 1;
  }
  lines.push({ text: text.slice(start), start, end: text.length });
  return lines;
}

/**
 * @param {{ open: number, close: number }} block
 * @param {{ text: string }[]} lines
 * @returns {boolean}
 */
function blockHasSurroundingProse(block, lines) {
  const before = lines.slice(0, block.open).map((line) => line.text).join('\n').trim();
  const after = lines.slice(block.close + 1).map((line) => line.text).join('\n').trim();
  return before.length > 0 || after.length > 0;
}

/**
 * Finds CommonMark fences. A line of backticks closes a fence; a language tag does not.
 * Multiple fences are accepted only when the first block is valid JSON.
 * @param {string} text
 * @returns {MarkdownFenceStrip}
 */
function selectFence(text) {
  const lines = lineSpans(text);
  /** @type {{ inner: string, open: number, close: number }[]} */
  const blocks = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!OPENING_FENCE_LINE.test(lines[index].text)) continue;
    let close = -1;
    for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
      if (CLOSING_FENCE_LINE.test(lines[cursor].text)) {
        close = cursor;
        break;
      }
    }
    if (close < 0) continue;
    const inner = text.slice(lines[index].end, lines[close].start).trim();
    blocks.push({ inner, open: index, close });
    index = close;
  }

  if (blocks.length === 1) {
    const block = blocks[0];
    return {
      text: block.inner,
      fenced: true,
      hadSurroundingProse: blockHasSurroundingProse(block, lines),
    };
  }

  // * The first valid JSON block wins. A later fence is never a silent fallback.
  if (blocks.length > 1 && isJsonValue(blocks[0].inner)) {
    return { text: blocks[0].inner, fenced: true, hadSurroundingProse: true };
  }
  if (blocks.length > 1) {
    return { text, fenced: false, hadSurroundingProse: false };
  }

  // * A one-line fence has no closer line for the line scanner to see.
  if (!text.includes('\n') && !text.includes('\r')) {
    const inline = extractInlineFence(text);
    if (inline != null) {
      return { text: inline, fenced: true, hadSurroundingProse: false };
    }
  }

  return { text, fenced: false, hadSurroundingProse: false };
}

/**
 * @param {'empty_or_non_string'|'json_parse_failed'} error
 * @param {boolean} [fenced]
 * @param {boolean} [hadSurroundingProse]
 * @returns {ModelJsonResult}
 */
function modelJsonFailure(error, fenced = false, hadSurroundingProse = false) {
  return {
    ok: false,
    strictBare: false,
    fenced,
    hadSurroundingProse,
    value: null,
    extracted: null,
    error,
  };
}

/**
 * Strips one markdown code fence from a model reply.
 * A pure fence (` ```json ` … ` ``` `) returns `hadSurroundingProse: false`.
 * Prose around a single fence returns `hadSurroundingProse: true`.
 * Several fences stay unparsed unless the first block is valid JSON.
 * @param {string} raw
 * @returns {MarkdownFenceStrip}
 */
export function stripMarkdownFences(raw) {
  if (typeof raw !== 'string') {
    throw new TypeError('stripMarkdownFences expects a string');
  }
  const text = trimModelText(raw);
  if (text.length === 0) {
    return { text, fenced: false, hadSurroundingProse: false };
  }
  return selectFence(text);
}

/**
 * Parses a model reply as JSON.
 * Valid bare JSON is `strictBare` even when a later fence would also parse.
 * Markdown fences are the second path and never count as `strictBare`.
 * Whitespace-only and BOM-only input is `empty_or_non_string`.
 * @param {unknown} raw
 * @returns {ModelJsonResult}
 */
export function parseModelJson(raw) {
  if (typeof raw !== 'string') return modelJsonFailure('empty_or_non_string');
  const trimmedNoBom = trimModelText(raw);
  if (trimmedNoBom.length === 0) return modelJsonFailure('empty_or_non_string');

  try {
    const value = JSON.parse(trimmedNoBom);
    return {
      ok: true,
      strictBare: true,
      fenced: false,
      hadSurroundingProse: false,
      value,
      extracted: trimmedNoBom,
      error: null,
    };
  } catch {
    // * Bare JSON failed. A fence may still carry the document.
  }

  const stripped = stripMarkdownFences(raw);
  if (!stripped.fenced) {
    return modelJsonFailure('json_parse_failed', false, false);
  }
  try {
    const value = JSON.parse(stripped.text);
    return {
      ok: true,
      strictBare: false,
      fenced: true,
      hadSurroundingProse: stripped.hadSurroundingProse,
      value,
      extracted: stripped.text,
      error: null,
    };
  } catch {
    return modelJsonFailure('json_parse_failed', true, stripped.hadSurroundingProse);
  }
}
