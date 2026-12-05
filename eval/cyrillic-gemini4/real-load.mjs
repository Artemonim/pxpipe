import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { PATHS } from './config.mjs';
import { atomicJson } from './budget.mjs';
import { FIXTURE_DIR, FIXTURE_SEED, generateFixtures, validateFixtures } from './fixtures.mjs';

const DEFAULT_INPUT = 'G:/GitHub/NotArtemonim/.ci_cache/logs/sessions/20261201T175111Z_bbf2080c/llm-responses.jsonl';
const STATS_PATH = join(PATHS.root, 'real-load-stats.json');
const REAL_STATIC_PATH = join(FIXTURE_DIR, 'real-static-v1.json');
const REAL_SCALE_PATH = join(FIXTURE_DIR, 'real-scale-v1.json');
const MAJORITY_PROBE_CHARS = 70000;
const MIN_PREFIX_CHARS = 60000;
const MAX_BOUNDARY_ROLLBACK = 4096;
const KNOWN_MODELS = ['google/gemini-4-hydrogen', 'google/gemini-4-neon', 'google/gemini-4-carbon'];

function fail(code) {
  const error = new Error(`[real-load] ${code}`);
  error.code = code;
  return error;
}
function assert(condition, code) {
  if (!condition) throw fail(code);
}
function mean(sum, count) {
  return count > 0 ? sum / count : null;
}
function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * p;
  const lo = Math.floor(position);
  const hi = Math.ceil(position);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (position - lo);
}
function composition(text) {
  const total = Math.max(1, Array.from(text).length);
  return {
    cyrillic_ratio: Array.from(text).filter((ch) => /^\p{Script=Cyrillic}$/u.test(ch)).length / total,
    latin_ratio: Array.from(text).filter((ch) => /^[A-Za-z]$/u.test(ch)).length / total,
    json_ratio: Array.from(text).filter((ch) => '{}[]":,'.includes(ch)).length / total,
  };
}
function sha256(text) {
  // Fixture hash is content integrity, not an entity/token identifier.
  return requireHash(text);
}
function requireHash(text) {
  return createHash('sha256').update(text).digest('hex');
}

function directText(record, key) {
  const value = record?.[key];
  return typeof value === 'string' ? value : typeof value === 'number' ? String(value) : null;
}
function directNumeric(record, key) {
  const value = record?.[key];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return null;
}
function knownEnum(value, known) {
  return known.includes(value) ? value : value === null ? 'unknown' : 'other';
}
function requestShape(value) {
  if (value === 'fresh_full') return 'fresh_full';
  if (value === 'continuation_growing_transcript') return 'continuation_growing_transcript';
  return null;
}

function emptyShape() {
  return {
    n: 0, cache_hit: 0, cache_miss: 0, cache_unknown: 0,
    prompt_tokens_sum: 0, cached_tokens_sum: 0, actual_input_cost_sum: 0, actual_cost_sum: 0, latency_ms_sum: 0,
    prompt_tokens_n: 0, cached_tokens_n: 0, actual_input_cost_n: 0, actual_cost_n: 0, latency_ms_n: 0,
  };
}
function addNumeric(shape, field, value) {
  if (value === null) return;
  shape[`${field}_sum`] += value;
  shape[`${field}_n`]++;
}
function finalizeShape(shape) {
  return {
    n: shape.n, cache_hit: shape.cache_hit, cache_miss: shape.cache_miss, cache_unknown: shape.cache_unknown,
    prompt_tokens: { sum: shape.prompt_tokens_sum, mean: mean(shape.prompt_tokens_sum, shape.prompt_tokens_n) },
    cached_tokens: { sum: shape.cached_tokens_sum, mean: mean(shape.cached_tokens_sum, shape.cached_tokens_n) },
    actual_input_cost: { sum: shape.actual_input_cost_sum, mean: mean(shape.actual_input_cost_sum, shape.actual_input_cost_n) },
    actual_cost: { sum: shape.actual_cost_sum, mean: mean(shape.actual_cost_sum, shape.actual_cost_n) },
    latency_ms: { sum: shape.latency_ms_sum, mean: mean(shape.latency_ms_sum, shape.latency_ms_n) },
  };
}

function entropy(value) {
  const counts = new Map();
  for (const ch of value) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let result = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    result -= p * Math.log2(p);
  }
  return result;
}
function matches(text, regex) {
  return [...text.matchAll(regex)].map((match) => match[0]);
}
function broadScan(text) {
  const urls = [...matches(text, /https?:\/\/[^\s<>"'()\[\]]+/giu), ...matches(text, /(?:t\.me|telegram\.me|tg:\/\/)[^\s<>"'()\[\]]*/giu)];
  const emails = matches(text, /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu);
  const usernames = matches(text, /(?<![\w@])@[A-Za-z0-9_]{3,32}\b/g);
  const ids = matches(text, /(?<![\d.])-?\d{9,15}(?![\d.])/g);
  const phones = matches(text, /(?<![\w])\+?\d[\d\s().-]{7,}\d/g);
  const ips = matches(text, /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g);
  const hosts = matches(text, /\b(?:localhost|(?:[a-z0-9-]+\.)+(?:local|internal|lan))\b(?::\d+)?/giu);
  const absolutePaths = [
    ...matches(text, /\b[A-Za-z]:[\\/](?:[^\s<>"'|]+)/g),
    ...matches(text, /\/(?:home|Users|var|tmp|etc|opt|srv|mnt|media)(?:\/[^\s<>"']+)+/g),
  ];
  const longTokens = matches(text, /\b[A-Za-z0-9_-]{32,}\b/g).filter((value) => /[A-Za-z]/.test(value) && /\d/.test(value) && entropy(value) >= 3.5);
  const assignedSecrets = matches(text, /(?:api[_-]?key|secret|password|passwd|authorization|access[_-]?token|refresh[_-]?token)\s*[:=]\s*['"]?[^\s,'"]{8,}/giu);
  const pem = matches(text, /-----BEGIN [^-]+-----/g);
  const jwt = matches(text, /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g);
  const botTokens = matches(text, /\b\d{6,}:[A-Za-z0-9_-]{30,}\b/g);
  const bearer = matches(text, /\bBearer\s+[^\s]+/giu);
  const liveMedia = matches(text, /data:image\//giu).length + matches(text, /https?:\/\/[^\s<>"'()]+\.(?:png|jpe?g|webp|gif|mp4|mov|mp3)(?:\?[^\s]*)?/giu).length;
  return {
    counts: { urls: urls.length, emails: emails.length, usernames: usernames.length, telegram_ids: ids.length, phones: phones.length, ips: ips.length, hosts: hosts.length, absolute_paths: absolutePaths.length, long_tokens: longTokens.length },
    uniqueIds: new Set(ids).size,
    secrets: assignedSecrets.length + pem.length + jwt.length + botTokens.length + bearer.length + longTokens.length,
    liveMedia,
  };
}

function dynamicEntitiesFromText(text) {
  return [
    ...matches(text, /https?:\/\/[^\s<>"'()]+/giu),
    ...matches(text, /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu),
    ...matches(text, /(?<![\w@])@[A-Za-z0-9_]{3,32}\b/g),
    ...matches(text, /(?<![\d.])-?\d{9,15}(?![\d.])/g),
    ...matches(text, /\b[A-Za-z]:[\\/][^\s<>"']+/g),
    ...matches(text, /\b[A-Za-z0-9_-]{24,}\b/g),
  ];
}
function collectMetadataEntities(root, output) {
  const seen = new Set();
  const visit = (value, key = '') => {
    if (typeof value === 'string') {
      if (key !== 'prompt_text') for (const entity of dynamicEntitiesFromText(value)) output.add(entity);
      return;
    }
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    for (const [childKey, child] of Object.entries(value)) visit(child, childKey);
  };
  visit(root);
}

function redact(text) {
  let normalized = text.normalize('NFC').replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  const report = {};
  let sourceChars = 0;
  const apply = (category, regex) => {
    const placeholders = new Map();
    normalized = normalized.replace(regex, (value) => {
      if (!placeholders.has(value)) placeholders.set(value, `[${category}_${String(placeholders.size + 1).padStart(3, '0')}]`);
      sourceChars += value.length;
      report[category] = (report[category] ?? 0) + 1;
      return placeholders.get(value);
    });
  };
  apply('URL', /https?:\/\/[^\s<>"'()\[\]]+|(?:t\.me|telegram\.me|tg:\/\/)[^\s<>"'()\[\]]*/giu);
  apply('EMAIL', /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu);
  apply('USERNAME', /(?<![\w@])@[A-Za-z0-9_]{3,32}\b/g);
  apply('ABS_PATH', /\b[A-Za-z]:[\\/](?:[^\s<>"'|]+)|\/(?:home|Users|var|tmp|etc|opt|srv|mnt|media)(?:\/[^\s<>"']+)+/g);
  apply('IP', /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g);
  apply('PHONE', /(?<![\w])\+?\d[\d\s().-]{7,}\d/g);
  apply('TELEGRAM_ID', /(?<![\d.])-?\d{9,15}(?![\d.])/g);
  apply('HOST', /\b(?:localhost|(?:[a-z0-9-]+\.)+(?:local|internal|lan))\b(?::\d+)?/giu);
  return { text: normalized.normalize('NFC'), report, redactionRatio: sourceChars / Math.max(1, Array.from(text).length) };
}

function structureValid(text) {
  if (!text.endsWith('\n\n') || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text)) return false;
  if ((text.match(/```/g)?.length ?? 0) % 2 !== 0) return false;
  const stack = [];
  let quote = null;
  let escaped = false;
  for (const ch of text) {
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '{' || ch === '[') stack.push(ch);
    else if (ch === '}' || ch === ']') {
      const expected = ch === '}' ? '{' : '[';
      if (stack.pop() !== expected) return false;
    }
  }
  return stack.length === 0 && quote === null;
}

function choosePrefix(candidates, freshChatCount) {
  const groups = new Map();
  for (const candidate of candidates) {
    if (candidate.text.length < MAJORITY_PROBE_CHARS || !candidate.chat) continue;
    const key = candidate.text.slice(0, MAJORITY_PROBE_CHARS);
    if (!groups.has(key)) groups.set(key, { prefix: key, records: [], chats: new Set() });
    const group = groups.get(key);
    group.records.push(candidate.text);
    group.chats.add(candidate.chat);
  }
  const majority = [...groups.values()].sort((a, b) => b.chats.size - a.chats.size || b.records.length - a.records.length)[0] ?? null;
  const counts = {
    fresh_records: candidates.length, fresh_unique_chats: freshChatCount,
    majority_records: majority?.records.length ?? 0, majority_chats: majority?.chats.size ?? 0,
  };
  if (!majority) return { stop: 'no_usable_fresh_prefix', counts };
  if (majority.chats.size < 3) return { stop: 'insufficient_cross_chat_cardinality', counts };
  if (majority.chats.size <= freshChatCount / 2) return { stop: 'no_cross_chat_majority', counts };
  let common = majority.prefix;
  for (const text of majority.records) {
    let length = 0;
    const limit = Math.min(common.length, text.length);
    while (length < limit && common[length] === text[length]) length++;
    common = common.slice(0, length);
  }
  const boundary = common.lastIndexOf('\n\n');
  counts.common_prefix_chars = common.length;
  counts.boundary_chars = boundary + 2;
  if (boundary + 2 < MIN_PREFIX_CHARS || common.length - (boundary + 2) > MAX_BOUNDARY_ROLLBACK) return { stop: 'no_safe_structural_boundary', counts };
  return { stop: null, counts, text: common.slice(0, boundary + 2) };
}

function makeRealScale(target) {
  const sources = ['suite-s2.json', 'suite-1b.json', 'suite-1c.json'].map((name) => JSON.parse(readFileSync(join(FIXTURE_DIR, name), 'utf8')).corpus);
  const fragments = sources.flatMap((source) => source.split(/\n\n+/)).filter((fragment) => fragment.trim().length > 40);
  let text = 'SYNTHETIC REAL-SCALE CALIBRATION CORPUS; no production text.\n\n';
  let index = 0;
  while (Array.from(text).length < target + 4096) {
    const selected = Array.from({ length: 4 }, (_, slot) => fragments[(index * 11 + slot * 17 + (index % 5)) % fragments.length]);
    text += `SYNTHETIC SCALE SECTION ${String(index + 1).padStart(4, '0')} / numeric calibration only\n${selected.join('\n\n')}\n\n`;
    index++;
  }
  let chars = Array.from(text);
  if (chars.length > target) {
    let cut = text.lastIndexOf('\n\n', target);
    if (cut < target * 0.98) cut = target;
    text = Array.from(text).slice(0, cut).join('').replace(/[^\n]*$/u, '') + '\n\n';
  }
  const sanitized = redact(text).text;
  return {
    schema_version: 1, fixture_id: 'real-scale-v1', seed: FIXTURE_SEED,
    synthetic: true, contains_production_data: false,
    suite: 'REAL_STATIC', protocol: 'real-scale-v1',
    static_context: sanitized, static_sha256: sha256(sanitized),
    static_chars: Array.from(sanitized).length, static_bytes: Buffer.byteLength(sanitized, 'utf8'),
    composition: composition(sanitized),
    role_qualification: 'user-role token calibration; not S1/system quality',
    calibration: { target_chars: target, numeric_p50_only: true },
    provenance: {
      contains_production_data: false, derived_from_authorized_real_static_prefix: false,
      synthetic_user_suffixes: true, calibrated_from_numeric_aggregates: true,
      construction: 'Existing synthetic varied KB/legal fragments, deterministic reordering and unique section labels; no real text or images.',
    },
  };
}

function referenceChecks(stats) {
  const fresh = stats.request_shapes.fresh_full;
  const continuation = stats.request_shapes.continuation_growing_transcript;
  const definitions = [
    ['records.total', stats.records.total, 694, 0, true],
    ['models.hydrogen', stats.models['google/gemini-4-hydrogen'], 517, 0, true],
    ['models.other', stats.models.other, 177, 0, true],
    ['images.requests_with_images', stats.images.requests_with_images, 693, 0, true],
    ['images.count_max', stats.images.count_max, 55, 0, true],
    ['images.payload_bytes_max', stats.images.payload_bytes_max, 1472255, 0, true],
    ['fresh.n', fresh.n, 196, 0, true],
    ['continuation.n', continuation.n, 318, 0, true],
    ['fresh.prompt_tokens', fresh.prompt_tokens.sum, 12971334, 0, true],
    ['fresh.cached_tokens', fresh.cached_tokens.sum, 474281, 0, true],
    ['continuation.prompt_tokens', continuation.prompt_tokens.sum, 25907701, 0, true],
    ['continuation.cached_tokens', continuation.cached_tokens.sum, 22298496, 0, true],
    ['fresh.actual_cost', fresh.actual_cost.sum, 9.590990287500006, 1e-9, true],
    ['continuation.actual_cost', continuation.actual_cost.sum, 3.775263599999999, 1e-9, true],
    ['fresh.llm_request_ms', fresh.latency_ms.sum, 820697.0536289737, 1e-9, true],
    ['continuation.llm_request_ms', continuation.latency_ms.sum, 1281316.1953636445, 1e-9, true],
    ['fresh.cache_hit', fresh.cache_hit, 16, 0, true],
    ['fresh.cache_miss', fresh.cache_miss, 180, 0, true],
    ['continuation.cache_hit', continuation.cache_hit, 289, 0, true],
    ['continuation.cache_miss', continuation.cache_miss, 29, 0, true],
    ['fresh.unique_chats', stats.fresh.unique_chats, 44, 0, true],
    ['prompt_chars.max', stats.prompt_chars.max, 293836, 0, true],
    ['prompt_chars.p50.reference_only', stats.prompt_chars.p50, 198183, null, false],
    ['prompt_chars.p95.reference_only', stats.prompt_chars.p95, 224497, null, false],
    ['images.count_p95.reference_only', stats.images.count_p95, 26, null, false],
    ['images.payload_bytes_p95.reference_only', stats.images.payload_bytes_p95, 835071, null, false],
  ];
  return definitions.map(([metric, actual, expected, relativeTolerance, enforced]) => ({
    metric, actual, expected, relative_tolerance: relativeTolerance, enforced,
    matches: actual === null ? false : relativeTolerance === null ? null : Math.abs(actual - expected) <= relativeTolerance * Math.max(1, Math.abs(expected)),
  }));
}

async function generate(input) {
  assert(existsSync(input), 'source_unavailable');
  const stream = createReadStream(input);
  stream.on('error', () => { throw fail('source_read_failed'); });
  const reader = createInterface({ input: stream, crlfDelay: Infinity });
  const stats = {
    schemaVersion: 1,
    source: { label: 'authorized-llm-responses-jsonl', bytes: statSync(input).size },
    records: { total: 0, valid: 0, bad: 0 },
    models: Object.fromEntries([...KNOWN_MODELS, 'other', 'unknown'].map((model) => [model, 0])),
    call_stages: { router_main: 0, other: 0, unknown: 0 },
    service_tiers: { flex: 0, other: 0, unknown: 0 },
  };
  const promptLengths = [];
  const imageCounts = [];
  const imagePayloads = [];
  let requestsWithImages = 0;
  const shapes = { fresh_full: emptyShape(), continuation_growing_transcript: emptyShape() };
  let skippedShapeRecords = 0;
  const freshChats = new Set();
  const candidates = [];
  const denylist = new Set();
  for await (const line of reader) {
    if (line.length === 0) continue;
    stats.records.total++;
    let record;
    try { record = JSON.parse(line); } catch { stats.records.bad++; continue; }
    if (!record || typeof record !== 'object' || Array.isArray(record)) { stats.records.bad++; continue; }
    stats.records.valid++;
    collectMetadataEntities(record, denylist);
    const continuation = record.continuation && typeof record.continuation === 'object' && !Array.isArray(record.continuation) ? record.continuation : {};
    const prompt = directText(record, 'prompt_text');
    if (prompt !== null) promptLengths.push(prompt.length);
    const imageCount = directNumeric(continuation, 'wire_input_image_count');
    const imagePayload = directNumeric(record, 'image_payload_bytes_total');
    if (imageCount !== null) {
      imageCounts.push(imageCount);
      if (imageCount > 0) requestsWithImages++;
    }
    if (imagePayload !== null) imagePayloads.push(imagePayload);
    const model = knownEnum(directText(record, 'llm_model'), KNOWN_MODELS);
    stats.models[model]++;
    const stage = knownEnum(directText(record, 'call_stage'), ['router_main']);
    stats.call_stages[stage]++;
    const tier = knownEnum(directText(continuation, 'actual_service_tier'), ['flex']);
    stats.service_tiers[tier]++;
    if (model !== 'google/gemini-4-hydrogen' || stage !== 'router_main') continue;
    const shapeName = requestShape(directText(continuation, 'request_shape'));
    if (shapeName === null) {
      skippedShapeRecords++;
      continue;
    }
    const shape = shapes[shapeName];
    shape.n++;
    const usage = record.usage && typeof record.usage === 'object' && !Array.isArray(record.usage) ? record.usage : {};
    const promptTokens = directNumeric(usage, 'prompt_tokens') ?? directNumeric(continuation, 'actual_prompt_tokens');
    const cachedTokens = directNumeric(usage, 'cached_tokens') ?? directNumeric(continuation, 'actual_cached_tokens');
    const actualInputCost = directNumeric(continuation, 'actual_input_cost_usd');
    const actualCost = directNumeric(continuation, 'actual_cost_usd');
    const latency = directNumeric(record, 'llm_request_ms');
    addNumeric(shape, 'prompt_tokens', promptTokens);
    addNumeric(shape, 'cached_tokens', cachedTokens);
    addNumeric(shape, 'actual_input_cost', actualInputCost);
    addNumeric(shape, 'actual_cost', actualCost);
    addNumeric(shape, 'latency_ms', latency);
    if (cachedTokens === null) shape.cache_unknown++;
    else if (cachedTokens > 0) shape.cache_hit++;
    else shape.cache_miss++;
    const chat = directText(record, 'chat_id');
    if (shapeName === 'fresh_full' && chat !== null) freshChats.add(chat);
    if (shapeName === 'fresh_full' && prompt !== null) {
      candidates.push({ text: prompt, chat });
      if (prompt.length > MAJORITY_PROBE_CHARS) for (const entity of dynamicEntitiesFromText(prompt.slice(MAJORITY_PROBE_CHARS))) denylist.add(entity);
    }
  }
  stats.request_shape_records_skipped = skippedShapeRecords;
  const selection = choosePrefix(candidates, freshChats.size);
  const candidate = { ...selection.counts, dynamic_denylist_count: denylist.size, status: 'stop', stop_code: selection.stop };
  let frozen = null;
  if (selection.text) {
    const rawScan = broadScan(selection.text);
    if (rawScan.secrets > 0) candidate.stop_code = 'secret_detected';
    else if (rawScan.liveMedia > 0) candidate.stop_code = 'live_media_detected';
    else if (rawScan.uniqueIds > 1) candidate.stop_code = 'multiple_suspicious_personal_ids';
    else {
      const redacted = redact(selection.text);
      candidate.redaction_ratio = redacted.redactionRatio;
      candidate.redaction_categories = redacted.report;
      if (redacted.redactionRatio > 0.02) candidate.stop_code = 'redaction_over_2_percent';
      else if (!structureValid(redacted.text)) candidate.stop_code = 'broken_structure';
      else {
        const post = broadScan(redacted.text);
        let dynamicHits = 0;
        const lower = redacted.text.toLocaleLowerCase('ru-RU');
        for (const entity of denylist) if (entity.length > 0 && lower.includes(entity.toLocaleLowerCase('ru-RU'))) dynamicHits++;
        candidate.post_scan_hits = post.secrets + post.liveMedia + Object.values(post.counts).reduce((a, b) => a + b, 0);
        candidate.dynamic_denylist_hits = dynamicHits;
        if (candidate.post_scan_hits > 0 || dynamicHits > 0) candidate.stop_code = 'post_redaction_scan_or_dynamic_denylist_hit';
        else {
          const normalized = redacted.text.normalize('NFC');
          frozen = {
            schema_version: 1, fixture_id: 'real-static-v1', seed: FIXTURE_SEED,
            synthetic: true, contains_production_data: false,
            suite: 'REAL_STATIC', protocol: 'real-static-v1',
            static_context: normalized, static_sha256: sha256(normalized),
            static_chars: Array.from(normalized).length, static_bytes: Buffer.byteLength(normalized, 'utf8'),
            composition: composition(normalized),
            role_qualification: 'user-role token calibration; not S1/system quality',
            provenance: {
              contains_production_data: false, derived_from_authorized_real_static_prefix: true,
              synthetic_user_suffixes: true, calibrated_from_numeric_aggregates: true,
            },
          };
          candidate.status = 'accepted';
          candidate.stop_code = null;
        }
      }
    }
  }
  stats.prompt_chars = {
    count: promptLengths.length, p50: percentile(promptLengths, 0.5), p95: percentile(promptLengths, 0.95),
    max: promptLengths.length ? Math.max(...promptLengths) : null,
    measurement: 'direct_prompt_text_utf16_code_units',
    percentile_method: 'linear_interpolation_between_order_statistics',
  };
  stats.images = {
    requests_with_images: requestsWithImages,
    count_p95: percentile(imageCounts, 0.95), count_max: imageCounts.length ? Math.max(...imageCounts) : null,
    payload_bytes_p95: percentile(imagePayloads, 0.95), payload_bytes_max: imagePayloads.length ? Math.max(...imagePayloads) : null,
  };
  stats.request_shapes = Object.fromEntries(Object.entries(shapes).map(([name, shape]) => [name, finalizeShape(shape)]));
  stats.fresh = { records: candidates.length, unique_chats: freshChats.size };
  stats.candidate = candidate;
  stats.aggregation_gaps = [];
  if (shapes.continuation_growing_transcript.n === 0) stats.aggregation_gaps.push('continuation_growing_transcript_missing');
  if (Object.values(shapes).every((shape) => shape.latency_ms_n === 0)) stats.aggregation_gaps.push('latency_field_unavailable');
  stats.reference_checks = referenceChecks(stats);
  atomicJson(STATS_PATH, stats);
  if (frozen) {
    atomicJson(REAL_STATIC_PATH, frozen);
    generateFixtures();
  } else {
    const target = Math.max(100000, Math.round(stats.prompt_chars.p50 ?? 198000));
    atomicJson(REAL_SCALE_PATH, makeRealScale(target));
    generateFixtures();
  }
  return {
    status: candidate.status, stop_code: candidate.stop_code,
    records: stats.records, prompt_chars: stats.prompt_chars,
    fresh: stats.fresh, candidate,
    fixture: frozen ? 'real-static-v1' : 'real-scale-v1',
    fixture_sha256: frozen?.static_sha256 ?? sha256(JSON.parse(readFileSync(REAL_SCALE_PATH, 'utf8')).static_context),
  };
}

function validate() {
  assert(existsSync(STATS_PATH), 'stats_unavailable');
  const stats = JSON.parse(readFileSync(STATS_PATH, 'utf8'));
  assert(stats.schemaVersion === 1 && stats.source?.label === 'authorized-llm-responses-jsonl', 'stats_schema_invalid');
  assert(Number.isFinite(stats.records?.total) && Number.isFinite(stats.prompt_chars?.p50), 'stats_numeric_profile_invalid');
  const checks = stats.reference_checks ?? [];
  assert(checks.length > 0 && checks.every((check) => !check.enforced || check.matches === true), 'aggregation_reference_mismatch');
  validateFixtures();
  const paths = [REAL_STATIC_PATH, REAL_SCALE_PATH].filter(existsSync);
  for (const path of paths) {
    const fixture = JSON.parse(readFileSync(path, 'utf8'));
    const scan = broadScan(fixture.static_context);
    assert(scan.secrets === 0 && scan.liveMedia === 0 && Object.values(scan.counts).every((count) => count === 0), 'sanitized_fixture_post_scan_hit');
    assert(structureValid(fixture.static_context) || fixture.protocol === 'real-scale-v1', 'sanitized_fixture_structure_invalid');
    assert(fixture.static_sha256 === sha256(fixture.static_context), 'sanitized_fixture_hash_invalid');
  }
  if (stats.candidate.status === 'accepted') assert(existsSync(REAL_STATIC_PATH), 'accepted_real_static_missing');
  else assert(existsSync(REAL_SCALE_PATH), 'stopped_real_scale_missing');
  return {
    status: 'valid', candidate_status: stats.candidate.status, stop_code: stats.candidate.stop_code,
    records: stats.records.total,
    reference_checks: { total: checks.length, enforced: checks.filter((check) => check.enforced).length },
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: node eval/cyrillic-gemini4/real-load.mjs [generate|validate] [--input PATH]\n\ngenerate: stream authorized JSONL into numeric-only stats and gate optional sanitized/synthetic calibration fixture.\nvalidate: verify frozen artifacts without reading the original raw source. No network or credentials. Raw values are never printed.');
    return;
  }
  let mode = 'generate';
  let input = DEFAULT_INPUT;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === 'generate' || arg === 'validate') mode = arg;
    else if (arg === '--input') {
      assert(index + 1 < args.length, 'input_path_missing');
      input = args[++index];
    } else throw fail('unknown_arguments');
  }
  const result = mode === 'validate' ? validate() : await generate(input);
  console.log(JSON.stringify(result, null, 2));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main(); } catch (error) { console.error(JSON.stringify({ status: 'error', stop_code: typeof error.code === 'string' ? error.code : 'real_load_failed' })); process.exitCode = 1; }
}
