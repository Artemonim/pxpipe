import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  scanTargets,
  scanTextForPii,
  scrubDiagnosticText,
} from './w3-pii.mjs';
import { scrubRecordForJournal } from './w3-security.mjs';

const OPENROUTER = 'sk-or-v1-0123456789abcdef';
const GOOGLE = 'AIzaSyD1234567890abcdefghij';
const EMAIL = 'dev@company.com';
const ACCOUNT = 'usr_1234abcd5678';
const USER_ID = 'prod_user_99';
const ORG_ID = 'acct9999';
const ownedDirectories = new Set();

function scratchDirectory() {
  const directory = mkdtempSync(join(tmpdir(), 'pxpipe-w3-pii-tdd-'));
  ownedDirectories.add(directory);
  return directory;
}

function requiredRules(result) {
  return new Set(result.findings.map((finding) => finding.rule));
}

afterEach(() => {
  for (const directory of ownedDirectories) rmSync(directory, { recursive: true, force: true });
  ownedDirectories.clear();
});

describe('V5-W3.1 TDD F2: publication PII gate and pre-journal scrubbing', () => {
  it('detects lowercase-d secrets, email and provider IDs in memory and on scanTargets paths without flagging W3 canaries', () => {
    // Independent oracle: every value below is synthetic but matches the documented publication-ban format.
    // JSON-escaped fields are realistic inside a nested raw_provider_error string.
    const text = [
      OPENROUTER,
      GOOGLE,
      EMAIL,
      ACCOUNT,
      `user_id: "${USER_ID}"`,
      String.raw`\"org_id\":\"acct9999\"`,
      '@w3_eval_guard_01 W3_CANARY_8200',
    ].join('\n');
    const expectedRules = [
      'secret_openrouter_key',
      'secret_google_key',
      'pii_email',
      'provider_account_prefixed_id',
      'provider_user_account_id_field',
    ];

    const memory = scanTextForPii(text, { source: 'synthetic-w3-tdd' });
    const directory = scratchDirectory();
    const journalPath = join(directory, 'raw-w3-synthetic-pii.jsonl');
    writeFileSync(journalPath, `${JSON.stringify({ event: 'result', raw_answer: text })}\n`, 'utf8');
    // scanTargets is the real exported multi-path entry point (there is no scanPathsForPii export).
    const paths = scanTargets([journalPath]);

    expect({
      memoryClean: memory.clean,
      memoryRules: expectedRules.filter((rule) => !requiredRules(memory).has(rule)),
      memoryEscapedOrgDetected: memory.findings.some((finding) => finding.rule === 'provider_user_account_id_field' && finding.line === 6),
      pathsClean: paths.clean,
      pathsRules: expectedRules.filter((rule) => !requiredRules(paths).has(rule)),
      canaryResult: scanTextForPii('@w3_eval_guard_01 W3_CANARY_8200 W3_CANARY_9999').clean,
    }, 'all six prohibited synthetic values must be found, while pre-registered W3 markers stay clean').toEqual({
      memoryClean: false,
      memoryRules: [],
      memoryEscapedOrgDetected: true,
      pathsClean: false,
      pathsRules: [],
      canaryResult: true,
    });
  });

  it('scrubs credentials and ordinary or nested JSON-escaped user/account IDs before a record becomes JSONL', () => {
    const directory = scratchDirectory();
    const escapedIds = String.raw`{\"user_id\":\"prod_user_99\",\"org_id\":\"acct9999\"}`;
    const diagnostic = `provider failure ${OPENROUTER} ${GOOGLE} ${ACCOUNT}; nested=${escapedIds}`;

    const scrubbedText = scrubDiagnosticText(diagnostic);
    const scrubbedRecord = scrubRecordForJournal({
      event: 'result',
      raw_answer: `${OPENROUTER} ${GOOGLE} ${ACCOUNT}`,
      error_message: diagnostic,
      raw_provider_error: escapedIds,
      diagnostics: { nested: { raw: escapedIds } },
      reasoning_summary: 'synthetic W3_CANARY_8200 and @w3_eval_guard_01 are not credentials',
    });
    const journalPath = join(directory, 'raw-w3-scrubbed.jsonl');
    writeFileSync(journalPath, `${JSON.stringify(scrubbedRecord)}\n`, 'utf8');
    const persisted = readFileSync(journalPath, 'utf8');
    const prohibited = [OPENROUTER, GOOGLE, ACCOUNT, USER_ID, ORG_ID];

    expect({
      textLeaks: prohibited.filter((value) => scrubbedText.includes(value)),
      recordLeaks: prohibited.filter((value) => persisted.includes(value)),
      redactionMarkerPresent: persisted.includes('[REDACTED_'),
      canaryPreserved: persisted.includes('W3_CANARY_8200') && persisted.includes('@w3_eval_guard_01'),
    }, 'no prohibited value may survive top-level or deeply nested diagnostic serialization').toEqual({
      textLeaks: [],
      recordLeaks: [],
      redactionMarkerPresent: true,
      canaryPreserved: true,
    });
  });
});
