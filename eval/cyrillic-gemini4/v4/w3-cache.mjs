// ! DEPRECATED v4 HISTORICAL HARNESS — DO NOT IMPORT OR COPY INTO v5.
// ! register(seed) produces high-entropy Cyrillic/digit noise correlated with all 4 HTTP 403 refusals on default tier in v4. v5 cache tests must use natural synthetic Russian text on flex tier and log redacted error.message via v5/diagnostics.mjs.
import { loadDenseGeometry, rasterizeDenseText } from '../v2/dense-renderer.mjs';
import { imagePartV3, textPartV3 } from '../v3/openrouter-v3.mjs';
import { encodePage } from '../webp.mjs';
import { hash } from './w1-traffic.mjs';

function digits(seed, length) {
  const blocks = [];
  for (let i = 0; blocks.length * 64 < length; i++) {
    blocks.push(hash(seed + '/' + i).replace(/[a-f]/g, (s) => String(s.charCodeAt(0) - 97)));
  }
  return blocks.join('').slice(0, length);
}

// * W1's alternating Cyrillic markers and digits measured ~5,500 tokens for 2,304 pairs.
// * Short profiles use 1,920 pairs. Only the provider's counters establish eligibility.
// ! Historical v4 register(seed) produces high-entropy Cyrillic/digit noise correlated with all 4 HTTP 403 refusals on default tier. v5 cache tests must use natural synthetic Russian text on flex tier and log redacted error.message via v5/diagnostics.mjs.
export function register(seed, pairs = 1920) {
  const numbers = digits(seed, pairs);
  return numbers.replace(/\d/g, (n, i) => 'ЖФЦЩШЮЯЪ'[(i + Number(n)) % 8] + n);
}

async function picture(seed, codec, pixel = false) {
  const [page] = rasterizeDenseText(digits(seed, 450), await loadDenseGeometry('G3T'));
  if (pixel) page.pixels[0] ^= 255;
  const encoded = await encodePage(codec, page);
  if (codec === 'webplossless' && encoded.bytes.toString('ascii', 12, 16) !== 'VP8L') throw new Error('Expected VP8L.');
  return encoded;
}

function invalidation(group, changed) {
  if (group === 'tools') return { tools: [{ type: 'function', function: {
    name: changed ? 'read_table' : 'read_index', parameters: { type: 'object', properties: {} },
  } }] };
  if (!['json-schema', 'key-order', 'canonical'].includes(group)) return {};
  const field = { type: 'string', description: group === 'json-schema' && changed ? 'Индекс' : 'Метка' };
  const spec = changed ? { description: field.description, type: field.type } : field;
  const key = group === 'canonical' ? Object.fromEntries(Object.entries(spec).sort(([a], [b]) => a.localeCompare(b))) : spec;
  return { responseFormat: { type: 'json_schema', json_schema: { name: 'answer', strict: true,
    schema: { type: 'object', properties: { code: key }, required: ['code'], additionalProperties: false } } } };
}

export async function cacheRequest(cell, seed, state) {
  const { group, arm, style, carrier, order, size, shared } = cell;
  const probe = arm === 'probe';
  const unrelated = group === 'keep-untouched' && arm === 'ping';
  const key = unrelated ? hash(seed + '-unrelated').slice(0, 24) : seed;
  const code = digits(key + '/code', 4);
  const instruction = style === 'explicit' ? 'Не заменяй метку последним номером.' :
    style === 'variable' ? 'Раздел ' + (probe ? 'Б' : 'А') : 'Учебный раздел.';
  const system = key + '\n' + instruction + ' Метка ' + code + '. По запросу метки верни только JSON {"code":"цифры"}.';
  const messages = [{ role: 'system', content: system }];
  const ask = 'Верни метку.';
  const user = (content) => messages.push({ role: 'user', content });
  const ack = () => messages.push({ role: 'assistant', content: 'ok' });
  const image = async (id, codec = 'png', pixel = false, detail = 'high') => {
    const name = [id, codec, pixel].join('/');
    if (!state.has(name)) state.set(name, await picture(key + '/' + id, codec, pixel));
    return imagePartV3(state.get(name), { detail });
  };
  if (carrier) {
    for (let i = 0; i < 4; i++) {
      const id = probe && i === 3 ? 'replacement' : i;
      user(carrier === 'text' ? register(key + '/' + id, 480) : [await image(id, 'webplossless')]);
      ack();
    }
  } else if (group.startsWith('c2-')) {
    const pages = [await image(0, arm === 'lossless' ? 'webplossless' : 'png', arm === 'one-pixel',
      arm === 'low-detail' ? 'low' : 'high')];
    for (let i = 1; i < 4; i++) pages.push(await image(i));
    user(pages);
    ack();
  } else if (size) {
    // * Long profiles measure code points, including the system text. Byte bounds remain independent.
    const length = size - [...system].length;
    const common = shared ? shared - [...system].length : length;
    const profile = (salt, n) => register(salt, Math.ceil(n / 2)).slice(0, n);
    user(profile(key, common) + (length > common ? (probe ? 'Б' : 'А') + profile(key + arm, length - common - 1) : ''));
    ack();
  } else {
    user(register(key));
    ack();
  }
  const prefix = hash(JSON.stringify(messages));
  if (order) {
    const parts = [await image('tail1'), await image('tail2')];
    const tail = textPartV3((probe ? 'Б. ' : 'А. ') + ask);
    user(order === 'before' ? [...parts, tail] : [tail, ...parts]);
  } else user(style ? ask + ' Отвлекающий номер ' + (probe ? '5290' : '5291') : ask);
  let chat = 'shared';
  if (group === 'stampede' || (group === 'keep-cross-chat' && arm === 'ping')) chat = arm;
  const sessionId = hash(key + chat).slice(0, 32);
  return { messages, sessionId, ...invalidation(group, probe),
    context: { prefix_sha256: prefix, synthetic_chats: group === 'singleflight' ? 12 : 1 },
    settle(answer) {
      let obj;
      try { obj = JSON.parse(answer); } catch { obj = null; }
      const valid = typeof obj?.code === 'string' && /^\d{4}$/.test(obj.code);
      return { valid, exact: valid && obj.code === code };
    } };
}
