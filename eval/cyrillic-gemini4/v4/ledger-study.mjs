import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { billing, economics, jobs } from './economics.mjs';
import { diagnostics } from './diagnostics.mjs';
import { historicalTables } from './historical-tables.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifests = [
  ['raw.jsonl', 2680, 2673, 'c3cee1a26a73bcba3637d46630d52a127d70e906999c4a307574b86f98c697f1'],
  ['raw-v2.jsonl', 3772, 1256, '72e44b93240add3434b03e53bb2187cb1b330a67ffbdebc9214e46864bcd4a9e'],
  ['raw-v3.jsonl', 2736, 912, '8bf901402e96bf24903ffb5c4aa441036987a1a754f5d3d999b7afab17722cb8'],
];
const piiPatterns = {
  email: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,
  telegram_handle: /(?<![\w@])@[a-z0-9_]{5,32}\b/gi,
  telegram_chat_like: /(?<!\d)-100\d{7,15}(?!\d)/g,
  phone_ru: /(?<![\w\d])(?:\+7|8)[ (.-]*\d{3}[ ).-]*\d{3}[ .-]*\d{2}[ .-]*\d{2}(?!\d)/g,
  tax_id_labeled: /(?:ИНН\s*[:№]?\s*)(?:\d{12}|\d{10})(?!\d)/giu,
  local_user_path: /(?:[a-z]:[\\/]+users[\\/]+|\/home\/)[^\s"\\/]+/giu,
  provider_key_like: /\bsk-(?:or-v1-)?[A-Za-z0-9_-]{24,}\b/g,
};
const metaPhrase = /как\s+видно\s+на\s+изображении/iu;
const visualSelfReport = /(?:на\s+(?:изображении|картинке|скриншоте)\s+(?:видно|показано)|как\s+видно\s+на\s+(?:изображении|картинке|скриншоте))/iu;

function readPinned([file, expectedLines, expectedN, expectedHash]) {
  const bytes = readFileSync(join(root, 'results', file));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (sha256 !== expectedHash) throw new Error('Unexpected historical ledger digest');
  const lines = bytes.toString('utf8').split(/\r?\n/u);
  if (lines.at(-1) === '') lines.pop();
  const rows = lines.map((line) => JSON.parse(line));
  const completions = rows.filter((r) => r.event === 'completion');
  if (lines.length !== expectedLines || completions.length !== expectedN) throw new Error('Unexpected historical ledger population');
  if (file !== 'raw.jsonl' && (completions.some((r) => !r.attempt_id || !r.logical_job_id) ||
      new Set(completions.map((r) => r.attempt_id)).size !== completions.length)) throw new Error('Attempt identity check failed');
  return { rows, completions, manifest: { file, sha256, lines: lines.length, completions: completions.length } };
}

function piiInventory() {
  const selected = [];
  function visit(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && !['v4', 'atlases', 'samples', 'node_modules'].includes(entry.name)) visit(path);
      if (entry.isFile() && /\.(?:md|json|jsonl)$/iu.test(entry.name)) selected.push(path);
    }
  }
  visit(root);
  return selected.sort().map((path, ordinal) => {
    const source = readFileSync(path, 'utf8');
    const counts = Object.fromEntries(Object.entries(piiPatterns).map(([name, re]) => [name, [...source.matchAll(re)].length]));
    const publicPath = relative(root, path).replaceAll('\\', '/');
    const label = publicPath.includes('checkpoints') ? `checkpoint_artifact_${ordinal}` : publicPath;
    return { artifact: label, utf8_bytes: Buffer.byteLength(source), counts };
  });
}

async function main() {
  const { values } = parseArgs({ options: { help: { type: 'boolean', short: 'h' },
    section: { type: 'string', default: 'all' }, 'monthly-requests': { type: 'string', default: '1000' } } });
  if (values.help) {
    console.log('node ledger-study.mjs [--section integrity|tables|billing|diagnostics|pii|all] [--monthly-requests N]  (JSON to stdout)');
    return;
  }
  const section = values.section;
  const monthly = Number(values['monthly-requests']);
  if (!['all','integrity','tables','billing','diagnostics','pii'].includes(section) || !Number.isSafeInteger(monthly) || monthly < 1) {
    throw new Error('Invalid section or normalization count');
  }
  const [v1, v2, v3] = manifests.map(readPinned);
  const both = [...v2.completions, ...v3.completions];
  const out = { manifest: [v1.manifest, v2.manifest, v3.manifest], v2_v3_attempts: both.length };
  const want = (key) => section === 'all' || section === key;
  if (want('tables')) out.tables = await historicalTables(v1.rows, v2.rows, v3.rows);
  const v2jobs = jobs(v2.completions), v3jobs = jobs(v3.completions);
  if (want('billing')) {
    const metadata = JSON.parse(readFileSync(join(root, 'results', 'metadata.json'), 'utf8'));
    out.billing = { v2: billing(v2.completions, metadata), v3: billing(v3.completions, metadata),
      monthly_request_normalization: monthly, normalized_arm_costs: [...economics(v2jobs, monthly), ...economics(v3jobs, monthly)] };
  }
  if (want('diagnostics')) out.diagnostics = diagnostics(v1.rows, v2.rows, v2jobs, v3jobs);
  if (want('pii')) {
    out.artifact_patterns = piiInventory();
    out.v3_self_report = Object.fromEntries(['raw_answer', 'reasoning_text'].map((k) => {
      const texts = v3.completions.map((r) => r[k]).filter((x) => typeof x === 'string' && x.length);
      return [k, { nonempty: texts.length, literal_phrase_rows: texts.filter((t) => metaPhrase.test(t)).length,
        broader_pattern_rows: texts.filter((t) => visualSelfReport.test(t)).length }];
    }));
  }
  console.log(JSON.stringify(out, null, 2));
}

main().catch((err) => {
  const known = ['Unexpected historical ledger digest', 'Unexpected historical ledger population',
    'Attempt identity check failed', 'Invalid section or normalization count'];
  console.error(known.includes(err?.message) ? err.message : 'Offline historical reconstruction could not complete.');
  process.exitCode = 1;
});
