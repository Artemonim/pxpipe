import { createHash } from 'node:crypto';
import { layoutDenseText } from '../v2/dense-renderer.mjs';

export const RUSSIAN_FACTSHEET_V3_VERSION = 'ru-factsheet-eval-v3-budgeted';
export const DEFAULT_FACTSHEET_V3_MAX_CHARS = 4800;
export const DEFAULT_CATEGORY_SOFT_CAP = 64;

// * Visually confusable mixed-script / alphanumeric opaque codes (high OCR risk, zero redundancy).
const MIXED_CODE_RE = /(?<![\p{L}\p{N}_-])(?=[А-Яа-яЁёA-Za-z0-9-]*[А-Яа-яЁё])(?=[А-Яа-яЁёA-Za-z0-9-]*\d)[А-Яа-яЁёA-Za-z0-9]{2,}(?:-[А-Яа-яЁёA-Za-z0-9]+)+(?![\p{L}\p{N}_-])/gu;
const RECORD_KEY_RE = /(?<![A-Za-z0-9_-])(?:RU-\d{4}(?:-\d{2})?-\d{4}|req-\d{6}|K\d{2,3}|B\d{2,3}|Э\d{2,3})(?![A-Za-z0-9_-])/gu;
const SECTION_HEADING_RE = /^(K\d{2,3}|B\d{2,3}|Э\d{2,3}|РАЗДЕЛ\s+\d+|АРХИВНЫЕ\s+ПРИМЕЧАНИЯ(?![\p{L}\p{N}_])|={3}\s*[^\n=]+={3}|#{1,3}\s+[^\n]+|Ход\s+\d+|SOURCE CODE|DIFF|CI LOG)/u;

// * Priority-ordered category patterns. Never wipe an entire category when count exceeds soft cap.
const CATEGORY_PATTERNS_V3 = Object.freeze([
  ['hashes', 'HASHES', /(?<![0-9a-f])(?:[0-9a-f]{40}|[0-9a-f]{64})(?![0-9a-f])/gi],
  ['error_codes', 'ERROR_CODES', /(?<![A-Za-z0-9_])(?:TS\d{4}|E\d{4})(?![A-Za-z0-9_])/g],
  ['chat_ids', 'SIGNED_CHAT_IDS', /(?<![\d-])-100\d{7,15}\b/g],
  ['usernames', 'USERNAMES', /(?<![\w@])@[A-Za-z0-9_]{3,32}\b/g],
  ['cyrillic_markdown_paths', 'CYRILLIC_MD_PATHS', /(?<![\w./\\-])(?=[\w./\\А-Яа-яЁё-]*[А-Яа-яЁё])[\w./\\А-Яа-яЁё-]+\.md\b/giu],
  ['rubles', 'RUBLES', /(?<![\p{L}\p{N}_])(?:\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d+)(?:[.,]\d+)?\s*(?:₽|руб(?:\.|лей|ля|ь)?(?![\p{L}\p{N}_])|р\.?(?![\p{L}\p{N}_]))|₽\s*(?:\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d+)(?:[.,]\d+)?/giu],
  ['clauses', 'CLAUSES', /(?<![\p{L}\p{N}_])п\.\s?\d+(?:\.\d+)+/giu],
  ['multipliers', 'MULTIPLIERS', /×\d+(?:[.,]\d+)?/g],
  ['bank_and_tax_ids', 'BANK_TAX_IDS', /(?<![\p{L}\p{N}])(?:ИНН\s+\d{10,12}|БИК\s+\d{9}|р\/с\s+\d{20})(?![\p{L}\p{N}])/giu],
  ['phones', 'PHONES', /(?<![\p{L}\p{N}_-])(?:\+7|8)[\s(-]*\d{3}[\s)-]*\d{3}[\s-]*\d{2}[\s-]*\d{2}(?!\d)/gu],
  ['urls_emails', 'URLS_EMAILS', /(?:https?:\/\/[^\s<>"'()]+|\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b)/gi],
  ['dates_ru', 'DATES', /\b(?:\d{4}-\d{2}-\d{2}|\d{2}\.\d{2}\.\d{4})\b/g],
  ['times_ru', 'TIMES', /(?<![\d:])\d{2}:\d{2}(?:-\d{2}:\d{2})?(?![\d:])/g],
]);

// * Default categories included in compact mode; extended adds bank/phones/urls/dates/times.
const CORE_CATEGORIES = new Set([
  'hashes',
  'error_codes',
  'chat_ids',
  'usernames',
  'cyrillic_markdown_paths',
  'rubles',
  'clauses',
  'multipliers',
]);

function assert(condition, message) {
  if (!condition) throw new Error(`[factsheet-v3] ${message}`);
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function isArchiveHeading(line) {
  return /^АРХИВНЫЕ\s+ПРИМЕЧАНИЯ(?![\p{L}\p{N}_])/u.test(line);
}

function isActiveSectionReset(line) {
  return /^РАЗДЕЛ\s+\d+(?![\p{L}\p{N}_])/u.test(line);
}

function extractLineContexts(source) {
  const lines = source.split(/\r?\n/);
  const contexts = [];
  let currentSection = null;
  let inArchive = false;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (trimmed.length > 0) {
      if (isArchiveHeading(trimmed)) {
        inArchive = true;
        currentSection = 'ARCHIVE';
      } else if (isActiveSectionReset(trimmed)) {
        inArchive = false;
        currentSection = null;
      } else {
        const heading = SECTION_HEADING_RE.exec(trimmed);
        if (heading) {
          currentSection = heading[1].trim();
          if (!/^АРХИВНЫЕ/u.test(currentSection)) inArchive = false;
        }
      }
    }
    const lineArchive = inArchive || /Архивная\s+редакция/iu.test(rawLine);
    contexts.push({
      lineIndex: i,
      rawLine,
      section: lineArchive ? 'ARCHIVE' : currentSection,
      isArchive: lineArchive,
    });
  }
  return contexts;
}

/**
 * Priority-budgeted extractor that fixes the v2 cliff (where >12 rubles or >24 items
 * dropped the ENTIRE category to []). Keeps active (non-archive) tokens first, tracks
 * duplicate counts, and enforces a fair per-category quota before truncation.
 */
function extractCategoryPrioritized(source, lineContexts, pattern, {
  softCap,
  includeArchive = true,
  sectionAnchored = false,
  showCounts = false,
}) {
  const activeMap = new Map();
  const archiveMap = new Map();

  for (const ctx of lineContexts) {
    for (const match of ctx.rawLine.matchAll(pattern)) {
      const value = match[0];
      if (!value) continue;
      assert(source.includes(value), `extracted token is not source-bound: ${value}`);
      const target = ctx.isArchive ? archiveMap : activeMap;
      if (!target.has(value)) {
        target.set(value, { value, count: 1, section: ctx.section });
      } else {
        target.get(value).count++;
      }
    }
  }

  const ordered = [];
  const seen = new Set();

  const pushFrom = (map) => {
    for (const entry of map.values()) {
      if (seen.has(entry.value)) continue;
      seen.add(entry.value);
      ordered.push(entry);
    }
  };

  pushFrom(activeMap);
  if (includeArchive) pushFrom(archiveMap);

  const kept = ordered.slice(0, softCap);
  const formatted = kept.map((entry) => {
    const base = sectionAnchored && entry.section ? `${entry.section}: ${entry.value}` : entry.value;
    return showCounts && entry.count > 1 ? `${base} (×${entry.count})` : base;
  });

  return {
    values: kept.map((e) => e.value),
    formatted,
    totalUnique: ordered.length,
    activeUnique: activeMap.size,
    archiveUnique: archiveMap.size,
    truncatedCount: Math.max(0, ordered.length - kept.length),
  };
}

function extractKeyCodeBindingsV3(source, lineContexts) {
  const active = [];
  const archive = [];
  const seen = new Set();

  for (const ctx of lineContexts) {
    const codes = [...ctx.rawLine.matchAll(MIXED_CODE_RE)].map((m) => m[0]);
    if (codes.length === 0) continue;
    const inlineKeys = [...ctx.rawLine.matchAll(RECORD_KEY_RE)].map((m) => m[0]);
    const anchor = inlineKeys[0] ?? ctx.section;

    for (const code of codes) {
      assert(source.includes(code), `mixed code not source-bound: ${code}`);
      const entry = anchor ? `${anchor}: ${code}` : code;
      if (seen.has(entry)) continue;
      seen.add(entry);
      if (ctx.isArchive) archive.push(entry);
      else active.push(entry);
    }
  }
  return [...active, ...archive];
}

function fitSectionsFairly(header, blocks, maxChars) {
  const headerBlock = `${header}\n\n`;
  let remaining = maxChars - Array.from(headerBlock).length;
  assert(remaining > 128, 'maxChars too small for factsheet header');

  const nonEmpty = blocks.filter((b) => b.items.length > 0);
  if (nonEmpty.length === 0) {
    return { text: `${header}\n`, truncated: false, perBlockKept: {} };
  }

  // * Reserve a guaranteed minimum floor per non-empty category so an early large block cannot starve later categories.
  const floorPerBlock = Math.min(320, Math.floor(remaining / nonEmpty.length));
  const renderedBlocks = [];
  const perBlockKept = {};
  let anyTruncated = false;

  for (let i = 0; i < nonEmpty.length; i++) {
    const block = nonEmpty[i];
    const blocksLeftAfter = nonEmpty.length - i - 1;
    const maxForThisBlock = Math.max(floorPerBlock, remaining - blocksLeftAfter * floorPerBlock);
    const sep = block.multiline ? '\n' : ' | ';
    const prefix = block.multiline ? `${block.title}\n` : `${block.title}: `;
    let current = prefix;
    let kept = 0;

    for (const item of block.items) {
      const piece = kept === 0 ? item : `${sep}${item}`;
      if (Array.from(current).length + Array.from(piece).length + 2 > maxForThisBlock) {
        anyTruncated = true;
        break;
      }
      current += piece;
      kept++;
    }

    if (kept < block.items.length) {
      anyTruncated = true;
    }
    if (kept > 0) {
      renderedBlocks.push(current);
      remaining -= Array.from(current).length + 2;
    }
    perBlockKept[block.key] = { kept, offered: block.items.length };
  }

  const finalText = `${header}\n\n${renderedBlocks.join('\n\n')}\n`;
  return {
    text: finalText,
    truncated: anyTruncated,
    perBlockKept,
  };
}

/**
 * Budgeted, cliff-free Russian factsheet v3.
 * Never zeroes an entire category above a threshold; prefers active over archive sections;
 * guarantees fair character budget across categories so later categories (e.g. RUBLES) survive 100KB+ documents.
 *
 * @param {string} source
 * @param {{
 *   maxChars?: number,
 *   softCap?: number,
 *   extended?: boolean,
 *   includeArchive?: boolean,
 *   sectionAnchored?: boolean,
 *   showCounts?: boolean,
 *   excludeCategories?: string[],
 *   fixtureId?: string,
 *   fixtureSha256?: string,
 * }} [options]
 */
export function extractRussianFactsheetV3(source, options = {}) {
  assert(typeof source === 'string', 'source must be a string');
  const maxChars = options.maxChars ?? DEFAULT_FACTSHEET_V3_MAX_CHARS;
  const softCap = options.softCap ?? DEFAULT_CATEGORY_SOFT_CAP;
  assert(Number.isInteger(maxChars) && maxChars >= 512, 'maxChars must be integer >= 512');
  assert(Number.isInteger(softCap) && softCap >= 1, 'softCap must be integer >= 1');

  const extended = options.extended ?? false;
  const includeArchive = options.includeArchive ?? true;
  const sectionAnchored = options.sectionAnchored ?? false;
  const showCounts = options.showCounts ?? false;
  const excluded = new Set(options.excludeCategories ?? []);

  const lineContexts = extractLineContexts(source);
  const keyBindings = extractKeyCodeBindingsV3(source, lineContexts);

  const categories = {};
  const categoryStats = {};
  const blocks = [];

  if (keyBindings.length > 0) {
    blocks.push({
      key: 'mixed_code_bindings',
      title: `MIXED_CODE_BINDINGS (${keyBindings.length})`,
      items: keyBindings,
      multiline: true,
    });
  }

  for (const [key, label, pattern] of CATEGORY_PATTERNS_V3) {
    if (excluded.has(key)) {
      categories[key] = [];
      continue;
    }
    if (!extended && !CORE_CATEGORIES.has(key)) continue;

    const extracted = extractCategoryPrioritized(source, lineContexts, pattern, {
      softCap,
      includeArchive,
      sectionAnchored,
      showCounts,
    });
    categories[key] = extracted.values;
    categoryStats[key] = {
      kept: extracted.values.length,
      total_unique: extracted.totalUnique,
      active_unique: extracted.activeUnique,
      archive_unique: extracted.archiveUnique,
      truncated_by_soft_cap: extracted.truncatedCount,
    };
    if (extracted.formatted.length > 0) {
      blocks.push({
        key,
        title: `${label} (${extracted.formatted.length}/${extracted.totalUnique})`,
        items: extracted.formatted,
        multiline: false,
      });
    }
  }

  const header =
    'EVAL_RU_FACTSHEET_V3: source-only exact-spelling table (no answers selected; verify rules & context in images).';
  const fitted = fitSectionsFairly(header, blocks, maxChars);

  const provenance = {
    extractor: RUSSIAN_FACTSHEET_V3_VERSION,
    source_sha256: sha256(source),
    source_chars: Array.from(source).length,
    source_utf8_bytes: Buffer.byteLength(source, 'utf8'),
    fixture_id: typeof options.fixtureId === 'string' ? options.fixtureId : null,
    fixture_sha256: typeof options.fixtureSha256 === 'string' ? options.fixtureSha256 : null,
    question_aware: false,
    gold_aware: false,
    production_factsheet_module_used: false,
    extended,
    include_archive: includeArchive,
    section_anchored: sectionAnchored,
    show_counts: showCounts,
    soft_cap: softCap,
    max_chars: maxChars,
    excluded_categories: [...excluded],
    mixed_code_bindings_count: keyBindings.length,
    category_stats: categoryStats,
    budget_kept_by_block: fitted.perBlockKept,
    truncated: fitted.truncated,
  };

  return {
    text: fitted.text,
    chars: Array.from(fitted.text).length,
    utf8_bytes: Buffer.byteLength(fitted.text, 'utf8'),
    sha256: sha256(fitted.text),
    keyBindings,
    categories,
    provenance,
  };
}

/**
 * Builds a compact 1-based Page Index mapping section headings to their exact rendered page numbers.
 * Helps Gemini locate the relevant page quickly without transcribing unrelated pages.
 */
export function buildPageIndex(source, geometry, { maxChars = 900 } = {}) {
  assert(typeof source === 'string', 'source must be a string');
  const layout = layoutDenseText(source, geometry);
  const pages = layout.pages ?? [];
  const entries = [];
  const seen = new Set();

  for (let pageIdx = 0; pageIdx < pages.length; pageIdx++) {
    // * Preserve line boundaries on non-reflow geometries; allow leading spaces after page-break `¶ ` on reflowed pages.
    const pageJoined = layout.reflowed ? pages[pageIdx].join('') : pages[pageIdx].join('\n');
    const headingRegex = /(?:^|(?:\n|\u00b6))\s*(K\d{2,3}[^¶\n]{0,42}|B\d{2,3}[^¶\n]{0,42}|Э\d{2,3}[^¶\n]{0,42}|РАЗДЕЛ\s+\d+[^¶\n]{0,48}|АРХИВНЫЕ\s+ПРИМЕЧАНИЯ[^¶\n]{0,36}|={3}\s*[^¶=\n]{2,48}\s*={3}|#{1,3}\s+[^¶\n]{2,48}|Ход\s+\d+[^¶\n]{0,36}|SOURCE CODE[^¶\n]{0,32}|DIFF[^¶\n]{0,32}|CI LOG[^¶\n]{0,32})/gu;
    for (const m of pageJoined.matchAll(headingRegex)) {
      const label = m[1].trim().replace(/\s+/gu, ' ');
      const key = `${pageIdx + 1}:${label}`;
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({ page: pageIdx + 1, heading: label });
    }
  }

  const byPage = new Map();
  for (const e of entries) {
    if (!byPage.has(e.page)) byPage.set(e.page, []);
    byPage.get(e.page).push(e.heading);
  }

  const lines = [`PAGE_INDEX (${layout.pagesCount} pages, geometry=${geometry.id}):`];
  for (let p = 1; p <= layout.pagesCount; p++) {
    const heads = byPage.get(p) ?? ['(continuation)'];
    const line = `p.${p}: ${heads.slice(0, 8).join('; ')}`;
    if (Array.from(lines.join('\n')).length + Array.from(line).length + 2 > maxChars) break;
    lines.push(line);
  }
  const text = `${lines.join('\n')}\n`;
  return {
    text,
    chars: Array.from(text).length,
    pagesCount: layout.pagesCount,
    entries,
  };
}
