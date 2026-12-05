import { createHash } from 'node:crypto';

export const RUSSIAN_FACTSHEET_VERSION = 'ru-factsheet-eval-1';
export const DEFAULT_FACTSHEET_MAX_CHARS = 64000;

const CATEGORY_PATTERNS = Object.freeze({
  rubles: /(?<![\w])(?:\d{1,3}(?: \d{3})+|\d+)(?:[.,]\d+)?\s*(?:₽|руб(?:\.|лей|ля|ь)?|р\.?)|₽\s*(?:\d{1,3}(?: \d{3})+|\d+)(?:[.,]\d+)?/giu,
  usernames: /(?<![\w@])@[A-Za-z0-9_]{3,32}\b/g,
  chat_ids: /(?<![\d-])-100\d{7,15}\b/g,
  clauses: /(?<![\w])п\.\s?\d+(?:\.\d+)+/giu,
  cyrillic_markdown_paths: /(?<![\w./\\-])(?=[\w./\\А-Яа-яЁё-]*[А-Яа-яЁё])[\w./\\А-Яа-яЁё-]+\.md\b/giu,
  dates: /(?<!\d)(?:20\d{2}-\d{2}-\d{2}|\d{2}\.\d{2}\.20\d{2})(?!\d)/g,
  percentages: /(?<![\w])(?:\d+(?:[.,]\d+)?)\s*%/gu,
  multipliers: /×\d+(?:[.,]\d+)?/g,
  exact_ids: /(?<![\w])(?:RU-\d{4}(?:-\d{2})?-\d{4}|req-\d{6}|build-\d{8}-\d+|TS\d{4}|E\d{4}|CI_EXIT=\d+)(?![\w])/gi,
  hashes: /(?<![0-9a-f])(?:[0-9a-f]{40}|[0-9a-f]{64})(?![0-9a-f])/gi,
  code_symbols: /(?:export\s+(?:async\s+)?function|pub\s+fn|def|class|interface|struct|enum)\s+([A-Za-z_][A-Za-z0-9_]*)/g,
  numbers: /(?<![\w])[-+]?\d+(?:[ .]\d{3})*(?:[.,]\d+)?(?![\w])/g,
});

const CATEGORY_LABELS = Object.freeze({
  rubles: 'RUBLES',
  usernames: 'USERNAMES',
  chat_ids: 'SIGNED_CHAT_IDS',
  clauses: 'CLAUSES',
  cyrillic_markdown_paths: 'CYRILLIC_MD_PATHS',
  dates: 'DATES',
  percentages: 'PERCENTS',
  multipliers: 'MULTIPLIERS',
  exact_ids: 'EXACT_IDS_AND_ERROR_CODES',
  hashes: 'HASHES',
  code_symbols: 'CODE_SYMBOLS',
  numbers: 'NUMBERS',
});

function assert(condition, message) {
  if (!condition) throw new Error(`[factsheet] ${message}`);
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function uniqueMatches(source, pattern, capture = false) {
  const values = [];
  const seen = new Set();
  for (const match of source.matchAll(pattern)) {
    const value = capture ? match[1] : match[0];
    if (!value || seen.has(value)) continue;
    assert(source.includes(value), `extracted value is not source-bound: ${value}`);
    seen.add(value);
    values.push(value);
  }
  return values;
}

function truncateAtLine(text, maxChars) {
  if (Array.from(text).length <= maxChars) return { text, truncated: false };
  let array = Array.from(text).slice(0, maxChars);
  const value = array.join('');
  const lastNewline = value.lastIndexOf('\n');
  if (lastNewline > 0) array = Array.from(value.slice(0, lastNewline));
  return { text: array.join(''), truncated: true };
}

/**
 * Eval-only extraction. Deliberately accepts no question or gold parameter: Arm B and
 * Arm C differ only by this deterministic projection of the same source corpus.
 */
export function extractRussianFactsheet(source, options = {}) {
  assert(typeof source === 'string', 'source must be a string');
  const maxChars = options.maxChars ?? DEFAULT_FACTSHEET_MAX_CHARS;
  assert(Number.isInteger(maxChars) && maxChars >= 1024, 'maxChars must be an integer >= 1024');
  const categories = {};
  for (const [category, pattern] of Object.entries(CATEGORY_PATTERNS)) {
    categories[category] = uniqueMatches(source, pattern, category === 'code_symbols');
  }
  const sections = [
    'EVAL_RU_FACTSHEET: source-only deterministic extraction; values are not answer selections.',
    'Copy exact spelling, signs, letter case, punctuation, and whitespace shown inside each value.',
  ];
  for (const [category, values] of Object.entries(categories)) {
    if (values.length === 0) continue;
    sections.push(`${CATEGORY_LABELS[category]} (${values.length})\n${values.map((value) => `- ${value}`).join('\n')}`);
  }
  const bounded = truncateAtLine(`${sections.join('\n\n')}\n`, maxChars);
  const provenance = {
    extractor: RUSSIAN_FACTSHEET_VERSION,
    source_sha256: sha256(source),
    source_chars: Array.from(source).length,
    source_utf8_bytes: Buffer.byteLength(source, 'utf8'),
    fixture_id: typeof options.fixtureId === 'string' ? options.fixtureId : null,
    fixture_sha256: typeof options.fixtureSha256 === 'string' ? options.fixtureSha256 : null,
    question_aware: false,
    gold_aware: false,
    production_factsheet_module_used: false,
    category_counts: Object.fromEntries(Object.entries(categories).map(([key, values]) => [key, values.length])),
    max_chars: maxChars,
    truncated: bounded.truncated,
  };
  return {
    text: bounded.text,
    chars: Array.from(bounded.text).length,
    utf8_bytes: Buffer.byteLength(bounded.text, 'utf8'),
    sha256: sha256(bounded.text),
    categories,
    provenance,
  };
}
