/**
 * @fileoverview Reusable read-only PII, secret, and user/account-ID scanner for V5-W3 (#137 & SEC6).
 * Scans raw-w3*.jsonl, W3 code, and optional report files without editing anything and without
 * ever reading .env files. Uses high-precision structured detectors (no Shannon entropy noise)
 * and an explicit allowlist limited strictly to pre-registered W3 synthetic artifacts.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { redactSecrets } from './diagnostics.mjs';

// * User-configurable scanner defaults.
export const HERE_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPORT_PATH = resolve(HERE_DIR, '../../../CYRILLIC_GEMINI4_RESEARCH_REPORT.md');
export const DEFAULT_W3_JOURNAL_PREFIX = 'raw-w3-';
export const DEFAULT_W3_CODE_PREFIX = 'w3-';

/**
 * Explicit allowlist of pre-registered synthetic tokens used strictly in V5-W3 fixtures/docs.
 * Anything outside this exact set is flagged as an unallowlisted finding.
 * @type {ReadonlySet<string>}
 */
export const SYNTHETIC_ALLOWLIST = Object.freeze(new Set([
  // * Standard placeholder markers and redacted outputs.
  '[REDACTED_SECRET]',
  '[REDACTED_ID]',
  'YOUR_API_KEY',
  'dry-run-placeholder',
  // * Pre-registered W3 synthetic emails (RFC 2606 .invalid domain only).
  'w3-syn-audit@example.invalid',
  'w3-syn-courier@example.invalid',
  'w3-syn-support@example.invalid',
  // * Pre-registered W3 synthetic supergroup IDs (explicitly synthetic 999000 block).
  '-1009990001001',
  '-1009990001002',
  '-1009990001003',
  '-1009990001004',
  // * Pre-registered W3 synthetic bank/tax/phone examples used strictly in factsheet tests.
  '+7-000-000-00-01',
  '+7 (000) 000-00-01',
]));

/**
 * Exact code/documentation prefixes that are safe regex literals or placeholders, never live values.
 * @param {string} value
 * @returns {boolean}
 */
function isAllowlistedValue(value, extraAllowlist) {
  const trimmed = value.trim();
  if (SYNTHETIC_ALLOWLIST.has(trimmed)) return true;
  if (extraAllowlist?.has(trimmed)) return true;
  if (/^\[REDACTED_[A-Z_]+\]$/u.test(trimmed)) return true;
  // * RFC 2606 .invalid synthetic test emails explicitly prefixed with w3-syn-.
  if (/^w3-syn-[a-z0-9_-]+@example\.invalid$/iu.test(trimmed)) return true;
  return false;
}

/**
 * High-precision secret, PII, and provider user/account-ID detection rules.
 * Never uses Shannon entropy so ordinary paths, SHA-256 digests, and Russian text stay clean.
 */
export const PII_RULES = Object.freeze([
  {
    id: 'secret_openrouter_key',
    severity: 'critical',
    pattern: /(?:\b|(?<=\\[nrt]))sk-or-v1-[A-Za-z0-9]{16,}\b/gu,
  },
  {
    id: 'secret_api_key_sk',
    severity: 'critical',
    pattern: /(?:\b|(?<=\\[nrt]))sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/gu,
  },
  {
    id: 'secret_google_key',
    severity: 'critical',
    pattern: /(?:\b|(?<=\\[nrt]))AIza[0-9A-Za-z_-]{20,}\b/gu,
  },
  {
    id: 'secret_github_token',
    severity: 'critical',
    pattern: /(?:\b|(?<=\\[nrt]))(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/gu,
  },
  {
    id: 'secret_aws_key',
    severity: 'critical',
    pattern: /(?:\b|(?<=\\[nrt]))AKIA[0-9A-Z]{16}\b/gu,
  },
  {
    id: 'secret_bearer_header',
    severity: 'critical',
    pattern: /(?:\b|(?<=\\[nrt]))Bearer\s+[A-Za-z0-9._-]{16,}\b/gu,
  },
  {
    id: 'secret_google_header',
    severity: 'critical',
    pattern: /(?:\b|(?<=\\[nrt]))x-goog-api-key\s*[:=]\s*[A-Za-z0-9_-]{16,}\b/giu,
  },
  {
    id: 'secret_url_query_param',
    severity: 'critical',
    pattern: /[?&](?:key|api_key|apikey|token|access_token)=([A-Za-z0-9._-]{12,})/giu,
    captureGroup: 1,
  },
  {
    id: 'secret_pem_private_key',
    severity: 'critical',
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/gu,
  },
  {
    id: 'pii_email',
    severity: 'high',
    pattern: /(?:\b|(?<=\\[nrt]))[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gu,
  },
  {
    id: 'pii_phone_ru',
    severity: 'high',
    pattern: /(?<![\p{L}\p{N}_.-])(?:\+7|8)[\s(-]*\d{3}[\s)-]*\d{3}[\s-]*\d{2}[\s-]*\d{2}(?!\d)/gu,
  },
  {
    id: 'pii_phone_intl',
    severity: 'high',
    pattern: /(?<![\p{L}\p{N}_.-])\+[1-9]\d{0,2}[\s(-]+\d{2,4}[\s)-]+\d{3}[\s-]+\d{2,4}(?:[\s-]\d{2,4})?(?![\d-])/gu,
  },
  {
    id: 'provider_user_account_id_field',
    severity: 'high',
    pattern: /(?:\\*["'])?(?:user_id|account_id|org_id|organization_id|customer_id|billing_id|telegram_id|tg_user_id|openrouter_user_id|google_account_id)(?:\\*["'])?\s*[:=]\s*(?:\\*["'])?([A-Za-z0-9_-]{4,64})(?:\\*["'])?/giu,
    captureGroup: 1,
  },
  {
    id: 'provider_account_prefixed_id',
    severity: 'high',
    pattern: /(?:\b|(?<=\\[nrt]))(?:usr|acct|cust|org)_[A-Za-z0-9]{8,40}\b/gu,
  },
  {
    id: 'telegram_chat_id',
    severity: 'medium',
    pattern: /(?<![\d-])-100\d{7,15}\b/gu,
  },
  {
    id: 'pii_bank_card',
    severity: 'high',
    pattern: /(?<![\d-])(?:\d{4}[ -]){3}\d{4}(?!\d)/gu,
  },
  {
    id: 'pii_ru_tax_bank',
    severity: 'high',
    pattern: /(?<![\p{L}\p{N}])(?:ИНН\s+\d{10,12}|БИК\s+\d{9}|р\/с\s+\d{20})(?![\p{L}\p{N}])/giu,
  },
]);

/**
 * Scrubs provider user/account IDs in diagnostic or raw text before journaling.
 * Does not touch file paths, SHA-256 digests, or Russian prose.
 * @param {string} text
 * @returns {string}
 */
export function scrubUserAndAccountIds(text) {
  if (typeof text !== 'string' || text.length === 0) return text;
  let out = text;
  out = out.replace(
    /((?:\\*["'])?(?:user_id|account_id|org_id|organization_id|customer_id|billing_id|telegram_id|tg_user_id|openrouter_user_id|google_account_id)(?:\\*["'])?\s*[:=]\s*(?:\\*["'])?)([A-Za-z0-9_-]{4,64})((?:\\*["'])?)/giu,
    (full, prefix, value, suffix) => (isAllowlistedValue(value) ? full : `${prefix}[REDACTED_ID]${suffix}`),
  );
  out = out.replace(
    /(?:\b|(?<=\\[nrt]))(?:usr|acct|cust|org)_[A-Za-z0-9]{8,40}\b/gu,
    (match) => (isAllowlistedValue(match) ? match : '[REDACTED_ID]'),
  );
  return out;
}

/**
 * Scrubs both live secrets (`redactSecrets`) and provider user/account IDs before JSONL persistence.
 * @param {unknown} text
 * @param {string[]} [extraSecrets]
 * @returns {string|null}
 */
export function scrubDiagnosticText(text, extraSecrets = []) {
  if (text == null) return null;
  const raw = typeof text === 'string' ? text : String(text);
  return scrubUserAndAccountIds(redactSecrets(raw, extraSecrets));
}

/**
 * Returns true if the filename refers to an environment/secret file that MUST NEVER be read.
 * @param {string} filePath
 * @returns {boolean}
 */
export function isForbiddenEnvPath(filePath) {
  const base = basename(String(filePath)).toLowerCase();
  return base === '.env' || base.startsWith('.env.');
}

function maskPreview(value) {
  if (value.length <= 8) return '[MASKED]';
  return `${value.slice(0, 4)}...${value.slice(-2)}`;
}

/**
 * Scans in-memory text for unallowlisted secrets, PII, or provider user/account IDs.
 * Never mutates input or files.
 * @param {string} text
 * @param {{ source?: string, allowlist?: Iterable<string> }} [options]
 * @returns {{ source: string, clean: boolean, findings: Array<{ source: string, line: number, rule: string, severity: string, preview: string }> }}
 */
const SELF_SOURCE_PATH = fileURLToPath(import.meta.url);

function isSelfScannerRegexLine(source, line) {
  if (typeof source !== 'string' || source === '<memory>') return false;
  if (resolve(source) !== SELF_SOURCE_PATH) return false;
  const trimmed = line.trim();
  return /^pattern:\s*\//u.test(trimmed) || /^\/.*\/[a-z]*,?\s*$/u.test(trimmed);
}

export function scanTextForPii(text, options = {}) {
  if (typeof text !== 'string') throw new TypeError('text must be a string');
  const source = options.source ?? '<memory>';
  const extraAllowlist = options.allowlist ? new Set(options.allowlist) : null;
  const findings = [];
  const srcLines = text.split(/\r?\n/u);
  for (let lineIdx = 0; lineIdx < srcLines.length; lineIdx += 1) {
    const line = srcLines[lineIdx];
    if (isSelfScannerRegexLine(source, line)) continue;
    for (const rule of PII_RULES) {
      const regex = new RegExp(rule.pattern.source, rule.pattern.flags);
      for (const match of line.matchAll(regex)) {
        const candidate = rule.captureGroup != null ? (match[rule.captureGroup] ?? '') : match[0];
        if (!candidate || isAllowlistedValue(candidate, extraAllowlist)) continue;
        findings.push({
          source,
          line: lineIdx + 1,
          rule: rule.id,
          severity: rule.severity,
          preview: maskPreview(candidate),
        });
      }
    }
  }
  return { source, clean: findings.length === 0, findings };
}

/**
 * Read-only scan of one file. Refuses to read `.env*` files.
 * @param {string} filePath
 * @param {{ allowlist?: Iterable<string> }} [options]
 */
export function scanFileForPii(filePath, options = {}) {
  const abs = resolve(filePath);
  if (isForbiddenEnvPath(abs)) {
    throw new Error(`FORBIDDEN_ENV_READ: w3-pii never reads .env files (${abs})`);
  }
  const content = readFileSync(abs, 'utf8');
  return scanTextForPii(content, { source: abs, allowlist: options.allowlist });
}

/**
 * Collects default V5-W3 scan targets (`raw-w3*.jsonl`, `w3-*.mjs`, optional report).
 * Skips `.env*` files unconditionally.
 * @param {{ dir?: string, includeReport?: boolean, reportPath?: string }} [options]
 * @returns {string[]}
 */
export function discoverW3ScanTargets(options = {}) {
  const dir = resolve(options.dir ?? HERE_DIR);
  const targets = [];
  if (existsSync(dir)) {
    for (const entry of readdirSync(dir).sort()) {
      if (isForbiddenEnvPath(entry)) continue;
      const isW3Journal = entry.startsWith(DEFAULT_W3_JOURNAL_PREFIX) && entry.endsWith('.jsonl');
      const isW3Code = entry.startsWith(DEFAULT_W3_CODE_PREFIX) && entry.endsWith('.mjs') && !entry.endsWith('.test.mjs');
      if (isW3Journal || isW3Code) {
        targets.push(join(dir, entry));
      }
    }
  }
  if (options.includeReport) {
    const reportPath = resolve(options.reportPath ?? DEFAULT_REPORT_PATH);
    if (existsSync(reportPath) && !isForbiddenEnvPath(reportPath)) {
      targets.push(reportPath);
    }
  }
  return targets;
}

/**
 * Scans multiple files or directories (non-recursive inside dir, skips .env* always).
 * @param {string[]} paths
 * @param {{ allowlist?: Iterable<string> }} [options]
 */
export function scanTargets(paths, options = {}) {
  const files = [];
  for (const inputPath of paths) {
    const abs = resolve(inputPath);
    if (isForbiddenEnvPath(abs)) {
      throw new Error(`FORBIDDEN_ENV_READ: w3-pii never reads .env files (${abs})`);
    }
    if (!existsSync(abs)) {
      throw new Error(`Scan target does not exist: ${abs}`);
    }
    const st = statSync(abs);
    if (st.isDirectory()) {
      for (const entry of readdirSync(abs).sort()) {
        if (isForbiddenEnvPath(entry)) continue;
        const full = join(abs, entry);
        if (statSync(full).isFile() && /\.(?:jsonl|mjs|md|json|txt)$/iu.test(entry)) {
          files.push(full);
        }
      }
    } else if (st.isFile()) {
      files.push(abs);
    }
  }
  const perFile = files.map((file) => scanFileForPii(file, options));
  const findings = perFile.flatMap((item) => item.findings);
  return {
    scanned_files: files.length,
    files,
    clean: findings.length === 0,
    finding_count: findings.length,
    findings,
  };
}

function printHelp() {
  console.log([
    'Usage: node eval/cyrillic-gemini4/v5/w3-pii.mjs [options]',
    '',
    'Read-only PII / secret / user-account-ID scanner for V5-W3 artifacts (#137, SEC6).',
    'Never reads .env files and never modifies any scanned file.',
    'Exits 0 when clean, 1 when any unallowlisted finding is detected.',
    '',
    'Options:',
    '  --dir <path>        Directory to discover raw-w3*.jsonl and w3-*.mjs (default: v5 dir)',
    '  --path <file|dir>   Explicit file or directory to scan (repeatable)',
    '  --include-report    Also scan CYRILLIC_GEMINI4_RESEARCH_REPORT.md',
    '  --json              Emit JSON report',
    '  --help              Show this help',
  ].join('\n'));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const { values } = parseArgs({
      options: {
        dir: { type: 'string' },
        path: { type: 'string', multiple: true },
        'include-report': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
      },
    });
    if (values.help) {
      printHelp();
    } else {
      const explicitPaths = values.path ?? [];
      const targets = explicitPaths.length > 0
        ? explicitPaths
        : discoverW3ScanTargets({ dir: values.dir, includeReport: values['include-report'] });
      const result = scanTargets(targets);
      if (values.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(`w3-pii: scanned=${result.scanned_files} clean=${result.clean} findings=${result.finding_count}`);
        for (const f of result.findings) {
          console.log(`  [${f.severity}] ${f.rule} ${f.source}:${f.line} (${f.preview})`);
        }
      }
      if (!result.clean) process.exitCode = 1;
    }
  } catch (error) {
    console.error(`w3-pii error: ${error.message}`);
    process.exitCode = 2;
  }
}
