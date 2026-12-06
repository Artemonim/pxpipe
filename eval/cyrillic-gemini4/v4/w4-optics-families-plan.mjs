import { readFileSync } from 'node:fs';
import { imagePartV3, textPartV3 } from '../v3/openrouter-v3.mjs';
import { hash, prepareRequest } from './w1-traffic.mjs';
import { H } from './w2-plan.mjs';
import { PRICES } from './w4-plan.mjs';
import { ARMS, ASSETS, KEYS, STRICT, schedule } from './w4-optics-families-design.mjs';
import { FIXTURES, HINTS } from './w4-optics-natural-design.mjs';
import { CAP, digest } from './w4-optics-plan.mjs';

const MAIN = 'Перепиши две строки с карточки по порядку в массив rows. Сохрани регистр, письменность каждой буквы (латиница или кириллица), пробелы, отступы и все знаки. Если строки нет, оставь на её месте пустую строку. Не угадывай.';
const CONTROL = 'Перепиши четыре строки с карточки по порядку. Сохрани регистр и письменность каждой буквы (латиница или кириллица), без пробелов. В rows верни четыре строки. Если строки нет, оставь на её месте пустую строку. Не угадывай.';
const image = (png) => imagePartV3(png, { detail: 'low' });
export const samples = {
  'quote-3-georgia-roboto.png': 'quote-3/Georgia+Roboto',
  'button-1-consolas-segoe-ui.png': 'button-1/Consolas+Segoe UI',
  'alphabet-arial-times.png': 'alphabet/Arial+Times New Roman',
};

export function readPages(expected) {
  const manifest = JSON.parse(readFileSync(new URL('manifest.json', ASSETS), 'utf8'));
  if (digest(manifest) !== expected) throw new Error('Changed families manifest.');
  const pack = readFileSync(new URL('cards.pack', ASSETS));
  if (hash(pack) !== manifest.pack_sha256) throw new Error('Changed families PNG pack.');
  const images = new Map();
  for (const { key, arm, offset, bytes, sha256, width, height } of manifest.pages) {
    const data = pack.subarray(offset, offset + bytes);
    if (hash(data) !== sha256 || data.readUInt32BE(16) !== width || data.readUInt32BE(20) !== height) {
      throw new Error('Invalid packed image for ' + arm + '/' + key);
    }
    images.set(key + '/' + arm, data);
  }
  for (const [name, id] of Object.entries(samples)) {
    if (!readFileSync(new URL(name, ASSETS)).equals(images.get(id))) throw new Error('Sample drift for ' + name);
  }
  return { images, manifest, pack };
}

export function request(cell, images, control = false, sessionId = hash(cell.id).slice(0, 32)) {
  const { key, arm, latin, cyrillic, disclosure } = cell;
  const gold = FIXTURES.get(key).rows;
  const format = { type: 'json_schema', json_schema: { name: 'transcription', strict: true, schema: {
    type: 'object', required: ['rows'], additionalProperties: false,
    properties: { rows: { type: 'array', items: { type: 'string' }, minItems: gold.length, maxItems: gold.length } },
  } } };
  const content = [textPartV3(key === STRICT ? CONTROL : MAIN)];
  const target = control ? null : images.get(key + '/' + arm);
  const alphabet = ['alphabet', 'both'].includes(disclosure) ? images.get('alphabet/' + arm) : null;
  if (['text', 'both'].includes(disclosure)) {
    content.push(textPartV3('Латиница — ' + latin + '. Русская кириллица — ' + cyrillic + '.'));
  }
  if (alphabet) content.push(textPartV3('Образец алфавитов: сверху латиница, снизу кириллица.'), image(alphabet));
  content.push(textPartV3('Карточка:'));
  if (!control) content.push(image(target));
  const prepared = prepareRequest({ model: H, serviceTier: 'flex', effort: 'low', maxTokens: CAP,
    sessionId, messages: [{ role: 'user', content }], responseFormat: format });
  const body = JSON.parse(prepared.wire);
  body.provider.max_price.request = 0;
  const wire = JSON.stringify(body), rate = PRICES.flex;
  const audit = { ...cell, ...prepared.audit, wire_sha256: hash(wire), wire_bytes: Buffer.byteLength(wire),
    target_sha256: target ? hash(target) : null, alphabet_sha256: alphabet ? hash(alphabet) : null,
    gold_sha256: digest(gold), reserve_nusd: prepared.audit.prompt_bound * (rate.input + rate.writeUpper) + CAP * rate.output };
  return { audit, wire, gold };
}

export function buildFamiliesPlan(images) {
  const jobs = schedule().map((cell) => request(cell, images));
  return { jobs, signatures: jobs.map((j) => digest(j.audit)) };
}

// * Replay the exact historical session IDs to check both the no-context control and every matched anchor wire.
export function verifyAnchors(images, history) {
  const verify = (key, disclosure, control) => {
    const record = history.find((r) => r.key === key && r.disclosure === disclosure
      && r.arm === (control ? 'no-context' : 'split'));
    const { audit } = request({ id: record.id, key, disclosure, ...ARMS[0] }, images, control);
    if (audit.wire_sha256 !== record.wire_sha256 || audit.gold_sha256 !== record.gold_sha256) {
      throw new Error('Historical wire or reference drift for ' + record.id);
    }
  };
  for (const key of [...KEYS, STRICT]) {
    verify(key, 'none', true);
    for (const hint of key === STRICT ? ['text'] : HINTS) verify(key, hint, false);
  }
}
