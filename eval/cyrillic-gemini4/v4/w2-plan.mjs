import { readFileSync } from 'node:fs';
import { brotliCompressSync, brotliDecompressSync, gzipSync, gunzipSync } from 'node:zlib';
import { hash } from './w1-traffic.mjs';
import { memoryFixtures } from './w1-memory-fixtures.mjs';

export const W2_LIMITS = new Map([['w2.1', 450e6], ['w2.2', 280e6], ['w2.3', 320e6], ['w2.4', 250e6]]);
export const W2_LIMIT = 1300e6;
export const API = 'https://openrouter.ai/api/v1';
export const STUDIO = 'google-ai-studio';
export const VERTEX = 'google-vertex/global';
export const H = 'google/gemini-4-hydrogen';
export const N = 'google/gemini-4-neon';
export const BUNDLE_HASH = 'dc633f80dcd6c9b08880e5ad57dc828725fe3e70517fdf1322930fbae722ee4b';
export const QUESTION = 'По бюллетеню верни только JSON-массив из пяти элементов по порядку: тариф цифрами как строку, дословное исключение из расписания, цвет ящика, точный код партии с исходным алфавитом и регистром, имя кладовщика. Для отсутствующего поля используй null.';
const VIDEO_QUESTION = 'Перепиши по порядку каждую отдельную карточку. Ответ — только JSON-массив объектов с полями card (крупный код) и line (весь мелкий текст, включая тариф). Объедини переносы строк одним пробелом.';
let fixtures;
let compressionSource;

export function corpus() {
  if (!fixtures) {
    const bytes = readFileSync(new URL('./w2-fixtures/media.json.gz', import.meta.url));
    if (hash(bytes) !== BUNDLE_HASH) throw new Error('W2 fixture bundle digest mismatch.');
    fixtures = JSON.parse(gunzipSync(bytes, { maxOutputLength: 16e6 }));
    for (const asset of Object.values(fixtures.assets)) {
      const decoded = Buffer.from(asset.data, 'base64');
      if (decoded.length !== asset.bytes || hash(decoded) !== asset.sha256) throw new Error('Invalid W2 fixture.');
    }
    // * The digest-pinned ReportLab scan embeds five image XObjects, one per source line.
    fixtures.assets['pdf-scan'].image_xobjects = 5;
  }
  return fixtures;
}

/** The manifest uses flat fields so a journal reservation can be matched to a registered cell. */
export function cells(wave) {
  const all = [];
  function add(arm, asset, options = {}) {
    all.push({ id: `${wave}.${String(all.length + 1).padStart(2, '0')}`, arm, asset,
      model: H, api: 'responses', provider_tag: STUDIO, ...options });
  }
  if (wave === 'w2.1') {
    for (const model of [H, N]) for (const api of ['chat/completions', 'responses']) {
      for (const kind of ['embedded', 'scan', 'outlines', 'accessible']) add(kind, 'pdf-' + kind, { model, api });
    }
    add('text', 'text', { api: 'chat/completions' });
    add('prior', 'none', { api: 'chat/completions' });
    add('text', 'text', { model: N });
    add('processing', 'pdf-embedded', { processing: 'static' });
    add('homoglyph', 'pdf-homoglyph');
    for (const size of [10000, 40000, 60000]) add('scale', 'pdf-scale' + size, { resolution: 'low' });
  } else if (wave === 'w2.2') {
    for (const codec of ['h264', 'av1']) for (const h of [384, 768]) for (const d of [45, 90]) {
      add('steady', `video-${codec}-${h}-${d}-steady`, { processing: 'static' });
    }
    for (const timing of ['steady', 'offset', 'short']) add(timing, 'video-h264-768-70-' + timing, { processing: 'static' });
    add('dense', 'video-h264-384-140-steady', { processing: 'static' });
    add('short', 'video-av1-384-70-short', { processing: 'static' });
    add('subtitles', 'video-h264-768-70-steady-srt', { processing: 'static' });
  } else if (wave === 'w2.3') {
    for (const provider_tag of [STUDIO, VERTEX]) {
      add('default', 'sheet2', { provider_tag });
      add('medium', 'sheet2', { provider_tag, resolution: 'medium' });
      for (const n of [2, 4]) add('ultra', 'sheet' + n, { provider_tag, resolution: 'ultra_high' });
    }
    add('off-first', 'text', { prefix: 'A', cache_off: true });
    add('default-first', 'text', { prefix: 'B' });
    add('off-repeat', 'text', { prefix: 'A', dependsOn: 'w2.3.09', delayMs: 0 });
    add('default-repeat', 'text', { prefix: 'B', dependsOn: 'w2.3.10', delayMs: 0 });
    add('fallback-enabled', 'sheet2', { fallback: true });
    add('text', 'text');
    add('direct-resolution', 'sheet2', { api: 'generateContent', provider_tag: 'direct-google', blocked: 'direct_research_credential_unavailable' });
    add('direct-explicit-cache', 'text', { api: 'cachedContents', provider_tag: 'direct-google', blocked: 'direct_credential_unavailable_gemini4_implicit_only' });
  } else if (wave === 'w2.4') {
    add('svg-image', 'svg', { as_image: true });
    add('svg-file', 'svg');
    for (const ext of ['txt', 'html', 'csv', 'docx', 'xlsx']) add(ext, ext);
    for (const speed of [1.5, 2, 3, 4, 6, 8]) add('wsola', 'voice-' + speed, { api: 'chat/completions' });
    for (const ext of ['webp', 'gif', 'png']) add('animation', 'anim-' + ext);
    for (const ext of ['brotli', 'gzip']) add(ext, ext, { blocked: 'no_priced_server_code_execution' });
  } else throw new Error('Choose a registered W2 wave.');
  return all;
}

export function compressionPayload(algorithm) {
  compressionSource ??= memoryFixtures().find((f) => f.family === 'prose' && f.stress === 'ordinary');
  const source = Buffer.from(compressionSource.source);
  const gzip = algorithm === 'gzip';
  const packed = (gzip ? gzipSync : brotliCompressSync)(source);
  const restored = (gzip ? gunzipSync : brotliDecompressSync)(Buffer.from(packed.toString('base64'), 'base64'));
  if (!source.equals(restored)) throw new Error('Local compression round trip failed.');
  return { source, packed };
}

export function compressionEvidence(algorithm) {
  const { source, packed } = compressionPayload(algorithm);
  return { source_fixture: compressionSource.id, source_bytes: source.length, packed_bytes: packed.length, base64_bytes: packed.toString('base64').length,
    source_sha256: hash(source), equal: true, source_over_base64: source.length / packed.toString('base64').length };
}

function contentPart(cell, asset) {
  const chat = cell.api === 'chat/completions';
  const url = `data:${asset.mime};base64,${asset.data}`;
  if (asset.kind === 'audio') return { type: 'input_audio', input_audio: { format: 'flac', data: asset.data } };
  if (asset.kind === 'video') return { type: 'input_video', video_url: url, processing: 'static' };
  if (cell.as_image || ['image', 'animation'].includes(asset.kind)) {
    return { type: 'input_image', image_url: url, ...(cell.resolution ? { media_resolution: cell.resolution } : {}) };
  }
  const file = { filename: asset.kind === 'pdf' ? 'bulletin.pdf' : asset.file, file_data: url,
    ...(cell.processing ? { processing: cell.processing } : {}), ...(cell.resolution ? { media_resolution: cell.resolution } : {}) };
  return chat ? { type: 'file', file } : { type: 'input_file', ...file };
}

function modalityBound(asset) {
  if (!asset) return 0;
  switch (asset.kind) {
    case 'audio': return Math.ceil(asset.duration + 1) * 64;
    case 'video': return Math.max(asset.timestamps.length, Math.ceil(asset.duration)) * 560 + 512;
    case 'pdf': return 2240 * (asset.pages + (asset.image_xobjects ?? 0)) + asset.text_bytes + 128;
    case 'animation': return 2240 * asset.frames;
    case 'image': return 2240;
    case 'file': return Math.max(asset.text_bytes, Math.ceil(asset.bytes / 3) * 4) + 2240;
    default: throw new Error('Unpriced W2 modality.');
  }
}

/** Pin standard route ceilings as nano-USD/token, including a conservative simultaneous cache-write allowance. */
export function rates(model) {
  if (![H, N].includes(model)) throw new Error('Unpriced W2 model.');
  return { input: model === H ? 1500 : 3000, output: model === H ? 7500 : 15000, write: 84 };
}

export function providerTags(cell) {
  return cell.fallback ? [STUDIO, VERTEX] : [cell.provider_tag];
}

export function buildRequest(cell, nonce) {
  if (cell.blocked || !/^[a-f0-9]{32}$/.test(nonce)) throw new Error('Unregistered dispatch or invalid nonce.');
  const data = corpus();
  const asset = data.assets[cell.asset];
  if (!asset && !['text', 'none'].includes(cell.asset)) throw new Error('W2 asset missing.');
  const chat = cell.api === 'chat/completions';
  const question = asset?.kind === 'video' ? VIDEO_QUESTION : QUESTION;
  const prefix = cell.prefix ? Array.from({ length: 640 }, (_, i) =>
    hash(`${nonce}|${cell.prefix}|${i}`).slice(0, 24)).join(' ') + '\n' : '';
  const context = cell.asset === 'text' ? data.source + '\n' : '';
  const text = prefix + context + question;
  const parts = [{ type: chat ? 'text' : 'input_text', text }];
  if (asset) parts.push(contentPart(cell, asset));
  const cap = cell.repeat10k ? 10000 : cell.model === N ? 1024 : 640;
  const rate = rates(cell.model);
  const tags = providerTags(cell);
  const body = { model: cell.model, service_tier: 'default', stream: false, temperature: 0,
    reasoning: { effort: cell.model === N ? 'high' : 'low' },
    provider: { only: tags, ...(cell.fallback ? { order: tags } : {}), allow_fallbacks: Boolean(cell.fallback), require_parameters: true,
      max_price: { prompt: rate.input / 1000, completion: rate.output / 1000, request: 0 } },
    plugins: asset?.kind === 'pdf' ? [{ id: 'file-parser', pdf: { engine: 'native' } }] : [],
    ...(cell.cache_off ? { cacheControl: { mode: 'off' } } : {}),
    ...(chat ? { max_tokens: cap, messages: [{ role: 'user', content: parts }] }
      : { max_output_tokens: cap, input: [{ role: 'user', content: parts }], store: false }) };
  const wire = JSON.stringify(body);
  const inputBound = Buffer.byteLength(text) + 768 + modalityBound(asset);
  const audit = { endpoint: API + '/' + cell.api, tier: 'default', wire_sha256: hash(wire), wire_bytes: Buffer.byteLength(wire),
    ...(asset?.kind === 'pdf' ? { pdf_pages: asset.pages, image_xobjects: asset.image_xobjects ?? 0 } : {}),
    fixture_sha256: asset?.sha256 ?? hash(context), prompt_bound: inputBound, completion_bound: cap,
    input_nusd_per_token: rate.input, output_nusd_per_token: rate.output, cache_write_nusd_per_token: rate.write,
    reserve_nusd: inputBound * (rate.input + rate.write) + cap * rate.output };
  return { audit, wire };
}
