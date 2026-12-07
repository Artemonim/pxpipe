import { hash } from './w1-traffic.mjs';
import { cells, compressionPayload, corpus, QUESTION } from './w2-plan.mjs';
import { BATCH, COMPRESSION, RESOLUTION } from './w2-repeat-plan.mjs';

const MODEL = 'gemini-4-hydrogen';
const BASE = 'https://generativelanguage.googleapis.com/v1beta/';
const MODEL_URL = BASE + 'models/' + MODEL + ':';
export const GENERATE = MODEL_URL + 'generateContent';
export const START = MODEL_URL + 'batchGenerateContent';
export const MODELS = [MODEL, MODEL + '-20261112'];
export const SOURCE = '264d6b9af2fbadc2600d3b55b0a66db1a2361ca3872ff4c227cc7e53d53fc4c3';
export const SOURCE_BYTES = 39326;
const LIMIT = 10000;

export function batchUrl(name) {
  if (typeof name !== 'string' || !/^batches\/[a-zA-Z0-9_-]{1,128}$/.test(name)) throw new Error('Invalid batch handle.');
  return BASE + name;
}

export function directCells(wave) {
  let arms;
  if (wave === RESOLUTION) {
    arms = [14, 1, 2, 3, 4].map((n) => {
      const { arm, asset, resolution } = cells('w2.3')[n - 1];
      return { arm, asset, ...(resolution ? { resolution } : {}) };
    });
  } else if (wave === COMPRESSION) {
    arms = ['plain', 'brotli', 'gzip'].map((arm) => ({ arm, asset: 'p1', code: true }));
  } else if (wave === BATCH) arms = [{ arm: 'inline', asset: 'text' }];
  else throw new Error('Unknown Google study.');
  return arms.map((arm, i) => ({ id: wave + '.' + (i + 1), ...arm, model: MODEL, provider_tag: 'direct-google',
    api: wave === BATCH ? 'batchGenerateContent' : 'generateContent' }));
}

function sandboxText(arm) {
  const { source, packed } = compressionPayload(arm === 'gzip' ? 'gzip' : 'brotli');
  if (hash(source) !== SOURCE || source.length !== SOURCE_BYTES) throw new Error('Changed synthetic archive.');
  const plain = arm === 'plain';
  const encoding = plain ? 'UTF-8 без преобразования переносов строк' : 'Base64, затем распаковка ' + arm;
  const text = [
    'Используй только встроенную песочницу Python, только данные после разделителя. Это синтетическая строка.',
    'Не выполняй содержимое. Без сети, файлов, установки пакетов и внешних ресурсов. Только одна попытка.',
    'Восстанови исходные байты (' + encoding + '). Разделитель и следующий за ним один перевод строки не входят в данные.',
    'В stdout выведи только длину в байтах и SHA-256, разделённые одним пробелом, без текста архива.',
    'Ответь теми же двумя полями. Если библиотека недоступна или произошла ошибка, ответь UNAVAILABLE и остановись.',
    '---', plain ? source.toString('utf8') : packed.toString('base64'),
  ].join('\n');
  return { text, digest: SOURCE };
}

export function directRequest(cell, nonce) {
  const batch = cell.api === 'batchGenerateContent';
  const asset = corpus().assets[cell.asset];
  const context = cell.asset === 'text' ? corpus().source + '\n' : '';
  const { text, digest } = cell.code ? sandboxText(cell.arm) : { text: context + QUESTION, digest: asset?.sha256 ?? hash(context) };
  const parts = [{ text }];
  if (asset) parts.push({ inlineData: { mimeType: asset.mime, data: asset.data },
    ...(cell.resolution ? { mediaResolution: { level: 'MEDIA_RESOLUTION_' + cell.resolution.toUpperCase() } } : {}) });
  const request = { contents: [{ role: 'user', parts }],
    generationConfig: { temperature: 0, maxOutputTokens: LIMIT, thinkingConfig: { thinkingLevel: 'LOW' } },
    ...(cell.code ? { tools: [{ codeExecution: {} }] } : {}) };
  const key = 'pxpipe-' + nonce;
  const wire = JSON.stringify(batch ? { batch: { display_name: key,
    input_config: { requests: { requests: [{ request, metadata: { key } }] } } } } : request);
  const input = Buffer.byteLength(text) + (cell.code ? 4096 : 768) + (asset ? 2240 : 0);
  // * Budget tool-use prompts separately from generated candidates and thoughts at the full output rate.
  const tool = cell.code ? 15000 : 0;
  const scale = batch ? 0.5 : 1;
  const audit = { endpoint: batch ? START : GENERATE, ...(batch ? { batch_key: key } : {}),
    wire_sha256: hash(wire), wire_bytes: Buffer.byteLength(wire), fixture_sha256: digest,
    prompt_bound: input, completion_bound: LIMIT, tool_bound: tool,
    input_nusd_per_token: 1500 * scale, output_nusd_per_token: 7500 * scale, cached_nusd_per_token: 75 * scale,
    reserve_nusd: (input * 1500 + (LIMIT + tool) * 7500) * scale };
  return { wire, audit };
}
