import { createHash } from 'node:crypto';

export const RUSSIAN_FACTSHEET_V2_VERSION = 'ru-factsheet-eval-v2';
export const DEFAULT_FACTSHEET_V2_MAX_CHARS = 3200;
const MAX_RUBLE_ITEMS = 12;
const MAX_ITEMS_PER_EXACT_CATEGORY = 24;

// * Visually confusable mixed-script / alphanumeric opaque codes (high OCR risk, zero redundancy).
const MIXED_CODE_RE = /(?<![\p{L}\p{N}_-])(?=[А-Яа-яЁёA-Za-z0-9-]*[А-Яа-яЁё])(?=[А-Яа-яЁёA-Za-z0-9-]*\d)[А-Яа-яЁёA-Za-z0-9]{2,}(?:-[А-Яа-яЁёA-Za-z0-9]+)+(?![\p{L}\p{N}_-])/gu;
const RECORD_KEY_RE = /(?<![A-Za-z0-9_-])(?:RU-\d{4}(?:-\d{2})?-\d{4}|req-\d{6}|K\d{2}|B\d{2}|Э\d{2})(?![A-Za-z0-9_-])/gu;
const SECTION_HEADING_RE = /^(K\d{2}|B\d{2}|Э\d{2}|РАЗДЕЛ\s+\d+|АРХИВНЫЕ\s+ПРИМЕЧАНИЯ(?![\p{L}\p{N}_]))/u;

const COMPACT_CATEGORY_PATTERNS = Object.freeze({
  hashes: /(?<![0-9a-f])(?:[0-9a-f]{40}|[0-9a-f]{64})(?![0-9a-f])/gi,
  error_codes: /(?<![A-Za-z0-9_])(?:TS\d{4}|E\d{4})(?![A-Za-z0-9_])/g,
  chat_ids: /(?<![\d-])-100\d{7,15}\b/g,
  usernames: /(?<![\w@])@[A-Za-z0-9_]{3,32}\b/g,
  cyrillic_markdown_paths: /(?<![\w./\\-])(?=[\w./\\А-Яа-яЁё-]*[А-Яа-яЁё])[\w./\\А-Яа-яЁё-]+\.md\b/giu,
  clauses: /(?<![\w])п\.\s?\d+(?:\.\d+)+/giu,
  multipliers: /×\d+(?:[.,]\d+)?/g,
  // * Word-boundary safe ruble matcher: prevents "3 раз" from matching as "3 р".
  rubles: /(?<![\p{L}\p{N}_])(?:\d{1,3}(?: \d{3})+|\d+)(?:[.,]\d+)?\s*(?:₽|руб(?:\.|лей|ля|ь)?(?![\p{L}\p{N}_])|р\.?(?![\p{L}\p{N}_]))|₽\s*(?:\d{1,3}(?: \d{3})+|\d+)(?:[.,]\d+)?/giu,
});

const CATEGORY_LABELS = Object.freeze({
  hashes: 'HASHES',
  error_codes: 'ERROR_CODES',
  chat_ids: 'SIGNED_CHAT_IDS',
  usernames: 'USERNAMES',
  cyrillic_markdown_paths: 'CYRILLIC_MD_PATHS',
  clauses: 'CLAUSES',
  multipliers: 'MULTIPLIERS',
  rubles: 'RUBLES',
});

function assert(condition, message) {
  if (!condition) throw new Error(`[factsheet-v2] ${message}`);
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function uniqueBounded(source, pattern, cap) {
  const values = [];
  const seen = new Set();
  for (const match of source.matchAll(pattern)) {
    const value = match[0];
    if (!value || seen.has(value)) continue;
    assert(source.includes(value), `extracted token is not source-bound: ${value}`);
    seen.add(value);
    values.push(value);
  }
  if (values.length > cap) return { values: [], droppedForNoise: values.length };
  return { values, droppedForNoise: 0 };
}

/**
 * Extracts deterministic source-only key/section -> mixed-code bindings.
 * Tracks multi-line section headings (e.g. K03 heading followed by body line) and flags archive blocks.
 */
function extractKeyCodeBindings(source) {
  const bindings = [];
  const seen = new Set();
  let currentSection = null;
  let inArchive = false;

  for (const rawLine of source.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;
    if (/^АРХИВНЫЕ\s+ПРИМЕЧАНИЯ(?![\p{L}\p{N}_])/u.test(trimmed)) {
      inArchive = true;
      currentSection = 'ARCHIVE';
    } else if (/^РАЗДЕЛ\s+\d+(?![\p{L}\p{N}_])/u.test(trimmed)) {
      inArchive = false;
      currentSection = null;
    } else {
      const heading = SECTION_HEADING_RE.exec(trimmed);
      if (heading) {
        currentSection = heading[1];
        if (!/^АРХИВНЫЕ/u.test(heading[1])) inArchive = false;
      }
    }

    const codes = [...rawLine.matchAll(MIXED_CODE_RE)].map((m) => m[0]);
    if (codes.length === 0) continue;
    const inlineKeys = [...rawLine.matchAll(RECORD_KEY_RE)].map((m) => m[0]);
    const isLineArchive = inArchive || /Архивная\s+редакция/iu.test(rawLine);
    const anchor = inlineKeys[0] ?? (isLineArchive ? 'ARCHIVE' : currentSection);

    for (const code of codes) {
      assert(source.includes(code), `mixed code not source-bound: ${code}`);
      const entry = anchor ? `${anchor}: ${code}` : code;
      if (seen.has(entry)) continue;
      seen.add(entry);
      bindings.push(entry);
    }
  }
  return bindings;
}

function truncateAtLine(text, maxChars) {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return { text, truncated: false };
  const cut = chars.slice(0, maxChars).join('');
  const lastNewline = cut.lastIndexOf('\n');
  return {
    text: `${lastNewline > 0 ? cut.slice(0, lastNewline) : cut}\n`,
    truncated: true,
  };
}

/**
 * Compact source-only Russian factsheet v2.
 * Supports optional `excludeCategories` so ablations can avoid duplicating specific section tokens.
 *
 * @param {string} source
 * @param {{ maxChars?: number, fixtureId?: string, fixtureSha256?: string, excludeCategories?: string[] }} [options]
 */
export function extractCompactRussianFactsheet(source, options = {}) {
  assert(typeof source === 'string', 'source must be a string');
  const maxChars = options.maxChars ?? DEFAULT_FACTSHEET_V2_MAX_CHARS;
  assert(Number.isInteger(maxChars) && maxChars >= 512, 'maxChars must be an integer >= 512');
  const excluded = new Set(options.excludeCategories ?? []);

  const keyBindings = extractKeyCodeBindings(source);
  const categories = {};
  const droppedNoiseCounts = {};

  for (const [category, pattern] of Object.entries(COMPACT_CATEGORY_PATTERNS)) {
    if (excluded.has(category)) {
      categories[category] = [];
      continue;
    }
    const cap = category === 'rubles' ? MAX_RUBLE_ITEMS : MAX_ITEMS_PER_EXACT_CATEGORY;
    const { values, droppedForNoise } = uniqueBounded(source, pattern, cap);
    categories[category] = values;
    if (droppedForNoise > 0) droppedNoiseCounts[category] = droppedForNoise;
  }

  const sections = [
    'EVAL_RU_FACTSHEET_V2: compact source-only exact-spelling table (no answers selected; verify context in images).',
  ];

  if (keyBindings.length > 0) {
    sections.push(`MIXED_CODE_BINDINGS (${keyBindings.length})\n${keyBindings.join('\n')}`);
  }

  for (const [category, values] of Object.entries(categories)) {
    if (values.length === 0) continue;
    sections.push(`${CATEGORY_LABELS[category]} (${values.length}): ${values.join(' | ')}`);
  }

  const bounded = truncateAtLine(`${sections.join('\n\n')}\n`, maxChars);
  const provenance = {
    extractor: RUSSIAN_FACTSHEET_V2_VERSION,
    source_sha256: sha256(source),
    source_chars: Array.from(source).length,
    source_utf8_bytes: Buffer.byteLength(source, 'utf8'),
    fixture_id: typeof options.fixtureId === 'string' ? options.fixtureId : null,
    fixture_sha256: typeof options.fixtureSha256 === 'string' ? options.fixtureSha256 : null,
    question_aware: false,
    gold_aware: false,
    production_factsheet_module_used: false,
    excluded_categories: [...excluded],
    mixed_code_bindings_count: keyBindings.length,
    category_counts: Object.fromEntries(Object.entries(categories).map(([key, values]) => [key, values.length])),
    dropped_noise_categories: droppedNoiseCounts,
    max_chars: maxChars,
    truncated: bounded.truncated,
  };

  return {
    text: bounded.text,
    chars: Array.from(bounded.text).length,
    utf8_bytes: Buffer.byteLength(bounded.text, 'utf8'),
    sha256: sha256(bounded.text),
    keyBindings,
    categories,
    provenance,
  };
}
