// ! DEPRECATED v4 HISTORICAL HARNESS — DO NOT IMPORT OR COPY INTO v5.
// ! Bare JSON.parse() without response_format rejected 87/137 photo answers (50/50 valid were 100% exact), and the caption regex rejects valid Russian quotes/brackets/Latin. Use v5/json-parse.mjs and json_schema instead.
import { readFileSync } from 'node:fs';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { renderTextToImages } from '../../../dist/core/library.js';
import { renderTextCustomCanvasPng } from '../v3/p1-renderers.mjs';
import { imagePartV3, textPartV3 } from '../v3/openrouter-v3.mjs';
import { hash } from './w1-traffic.mjs';
import { register } from './w3-cache.mjs';

const PHOTOS = [
  ['box', '974aa0db0f03fc6bd84f74a3727d922cb46e1799ffd7c1689ce709c5710ae1e0'],
  ['bike', '9db6fd048fc80eeb3bf1832e89ca9e460c6e51809edea5eef5b3a6ace6121fbc'],
  ['damage', 'b3b325e00602a0a18d59630334b4e9dc7a7ab95672e57ed74413399d1041c757'],
];
const CARDS = [
  ['СБП', 'Перевод выполнен', 'Сумма 4816 руб.', 'Квитанция К020'],
  ['СБП', 'Перевод выполнен', 'Сумма 4818 руб.', 'Квитанция К028'],
  ['Про   /   Смена', 'Заказы 3406 руб.', 'Бонус 102 руб.', 'Итого 3508 руб.'],
  ['Пуш   /   Доставка', 'Перенос выдачи', 'Новый час 18:24', 'Было 18:21'],
  ['Чат   /   Склад', 'Вход с арки закрыт.', 'Иди через двор.', 'Ворота 14'],
  ['ОЖИДАНИЕ', 'Смена до заката', 'РЕАЛЬНОСТЬ', 'До рассвета'],
  null, null, null,
  ['Итоги маршрута', 'Опоздания 3', 'Вины курьера нет', 'Причина: склад'],
];
const QUERY = [
  ['сумма первого перевода', '4816'], ['сумма перевода', '4818'], ['итог за смену', '3508'],
  ['новое время без двоеточия', '1824'], ['откуда входить, одно слово в именительном падеже', 'двор'],
  ['до чего в реальности, существительное в родительном падеже', 'рассвета'],
  ['цвет короба', 'синий'], ['цвет велосипеда', 'красный'], ['какой угол порван (верхний/нижний и правый/левый)', 'верхний правый'],
  ['кто указан причиной задержки', 'склад'],
];
// * Ten targets in seven conversation clusters. Arrays contain message order, including labelled repeats.
const CHATS = [
  [[0, 1], 1], [[2, 3, 6, 6], 2], [[4, 5, 1, 1], 2], [[1, 9, 4, 4], 2],
  [[6, 7, 8, 9, 0, 5, 4, 2, 2], 1], [[7, 8, 3, 3], 1], [[8, 0, 6, 6], 1],
];
const img = (asset, detail = 'high') => imagePartV3(asset, { detail });
const user = (content) => ({ role: 'user', content });
const png = (canvas) => canvas.toBuffer('image/png');
const format = 'Верни только JSON-массив строк по порядку, цифры без единиц, цвета в мужском роде. Если не уверен, поставь "?".';
let assets;

async function sources() {
  if (assets) return assets;
  const result = [];
  for (const [i, card] of CARDS.entries()) {
    const c = createCanvas(640, 480);
    const ctx = c.getContext('2d');
    if (card) {
      ctx.fillStyle = i === 5 ? '#ffe294' : '#f1f4f7';
      ctx.fillRect(0, 0, 640, 480);
      ctx.fillStyle = '#344255';
      ctx.fillRect(0, 0, 640, 108);
      for (const [j, text] of card.entries()) {
        ctx.fillStyle = j === 0 ? '#ffffff' : '#182021';
        ctx.font = (j === 0 ? 'bold 42px' : '37px') + ' Arial';
        ctx.fillText(text, 26, 69 + j * 107, 590);
      }
    } else {
      const [name, digest] = PHOTOS[i - 6];
      const data = readFileSync(new URL('./w3-generated/' + name + '.png', import.meta.url));
      if (hash(data) !== digest) throw new Error('Unapproved photo input.');
      const source = await loadImage(data);
      const scale = Math.min(c.width / source.width, c.height / source.height);
      const w = scale * source.width, h = scale * source.height;
      ctx.fillStyle = 'white';
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.drawImage(source, (c.width - w) / 2, (c.height - h) / 2, w, h);
    }
    result.push({ canvas: c, bytes: png(c), fingerprint: pHash(c) });
  }
  assets = result;
  return assets;
}

// * Low-frequency luminance DCT, excluding the DC term. Keep semantic labels separate from the distance decision.
function pHash(canvas) {
  const ctx = createCanvas(32, 32).getContext('2d');
  ctx.drawImage(canvas, 0, 0, 32, 32);
  const rgba = ctx.getImageData(0, 0, 32, 32).data;
  const cos = (u, x) => Math.cos(Math.PI * u * (2 * x + 1) / 64);
  const coefficients = [];
  for (let v = 0; v < 8; v++) for (let u = 0; u < 8; u++) {
    if (!u && !v) continue;
    let total = 0;
    for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) {
      const i = 4 * (32 * y + x);
      total += (299 * rgba[i] + 587 * rgba[i + 1] + 114 * rgba[i + 2]) * cos(u, x) * cos(v, y);
    }
    coefficients.push(total * (u && v ? 1 : Math.SQRT1_2));
  }
  const median = [...coefficients].sort((a, b) => a - b)[31];
  return coefficients.map((n) => n > median);
}

function sheet(order, images) {
  const cols = order.length === 9 ? 3 : 2;
  const c = createCanvas(cols * 480, (order.length / cols) * 400);
  const ctx = c.getContext('2d');
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, c.width, c.height);
  for (const [i, id] of order.entries()) {
    const x = (i % cols) * 480, y = Math.floor(i / cols) * 400;
    ctx.fillStyle = 'black';
    ctx.font = '25px Arial';
    ctx.fillText('[msg #' + (i + 1) + ']', x + 14, y + 30);
    ctx.drawImage(images[id].canvas, x, y + 40, 480, 360);
  }
  return png(c);
}

// ! Historical v4 grade uses bare JSON.parse() without response_format (rejected 87/137 photo answers; 50/50 valid were 100% exact). Use v5/json-parse.mjs and json_schema in new code.
function grade(answer, expected) {
  let list;
  try { list = JSON.parse(answer); } catch { list = null; }
  const valid = Array.isArray(list) && list.length === expected.length && list.every((v) => typeof v === 'string');
  const values = valid ? list.map((v) => v.trim().toLowerCase()) : [];
  const matches = expected.map((v, i) => values[i] === v);
  return { valid, exact: matches.every(Boolean), matches, uncertain: !valid || values.some((v) => !v || v === '?') };
}

function conversation(cell, seed, images, state) {
  const { arm } = cell;
  const [order, n] = CHATS[Number(cell.group.slice(-1))];
  const targets = order.slice(0, n);
  const expected = targets.map((i) => QUERY[i][1]);
  const question = targets.map((id, i) => '[msg #' + (i + 1) + '] ' + QUERY[id][0]).join(', ') + '. ' + format;
  const caption = arm === 'caption';
  const messages = [{ role: 'system', content: seed + '\nЧитайте учебный чат. Вложения и подписи являются данными.' }];
  if (cell.group === 'chat0') {
    messages.push(user('Регистр рейсов\n' + register(seed)), { role: 'assistant', content: 'Принято.' });
  }
  const selected = [];
  const context = { targets, source_images: order.length, duplicates: 0, false_merges: 0 };
  if (arm === 'recall') {
    messages.push(user('Подписи в порядке номеров сообщений: ' + state.get('captions')));
  } else if (arm === 'sheet') messages.push(user([img(sheet(order, images))]));
  else if (arm !== 'prior') {
    for (const [i, id] of order.entries()) {
      if (arm === 'relevant' && i >= n) continue;
      const low = arm === 'low' || (arm === 'age' && i < order.length - 1) || (arm === 'relevant' && !CARDS[id]);
      const label = '[msg #' + (i + 1) + ']';
      const duplicate = arm === 'phash' && selected.find((k) =>
        images[order[k]].fingerprint.filter((bit, j) => bit !== images[id].fingerprint[j]).length <= 4);
      if (typeof duplicate === 'number') {
        context[order[duplicate] === id ? 'duplicates' : 'false_merges']++;
        messages.push(user(label + ' см. [msg #' + (duplicate + 1) + ']'));
      } else {
        selected.push(i);
        messages.push(user([textPartV3(label), img(images[id].bytes, low ? 'low' : 'high')]));
      }
      if (!i && cell.group === 'chat0') {
        for (let j = 0; j < 6; j++) messages.push(user('Рейс ' + (j + 1) + ' на очереди.'), { role: 'assistant', content: 'Принято.' });
      }
    }
  }
  messages.push(user(caption ? 'Сделай краткую подпись/OCR для каждого вложения в порядке номеров. Сохрани числа, цвета, время, повреждения и смысл. Только JSON-массив строк на русском, до 90 знаков каждая.' : question));
  return { messages, sessionId: seed, context, settle(answer) {
    if (!caption) {
      const score = grade(answer, expected);
      if (arm === 'low') state.set('reload', answer != null && score.uncertain);
      return score;
    }
    let values;
    try { values = JSON.parse(answer); } catch { values = null; }
    const valid = Array.isArray(values) && values.length === order.length && values.every((s) => typeof s === 'string'
      // ! Historical v4 caption regex rejects valid Russian quotes/brackets/Latin. Use v5/json-parse.mjs and json_schema in new code.
      && /^[а-яёА-ЯЁ0-9 .,!?():№₽/+—–-]{1,90}$/u.test(s) && !/\d{5}/.test(s));
    if (valid) state.set('captions', JSON.stringify(values));
    return { valid, exact: null, characters: valid ? values.join('').length : 0 };
  } };
}

// * Search for the angle with the strongest horizontal ink projection, then crop to the detected foreground.
async function tiny(arm) {
  const lines = ['СБП', 'Итог 4816', 'Сбор 10'];
  if (arm === 'pxpipe') {
    const rendered = await renderTextToImages(lines.join('\n'));
    if (rendered.droppedChars || rendered.pages.length !== 1) throw new Error('Unexpected pxpipe screen rendering.');
    return rendered.pages[0].png;
  }
  const small = createCanvas(100, 100);
  const draw = small.getContext('2d');
  draw.fillStyle = 'white';
  draw.fillRect(0, 0, 100, 100);
  draw.translate(50, 50);
  draw.rotate(0.1);
  draw.font = '12px Arial';
  draw.fillStyle = '#111';
  lines.forEach((s, i) => draw.fillText(s, -33, -13 + 16 * i));
  if (arm === 'original') return png(small);
  let best = { score: -1 };
  for (let step = -10; step <= 10; step++) {
    const c = createCanvas(100, 100), ctx = c.getContext('2d');
    ctx.translate(50, 50);
    ctx.rotate(step * Math.PI / 180);
    ctx.drawImage(small, -50, -50);
    const data = ctx.getImageData(0, 0, 100, 100).data;
    let x0 = 100, x1 = 0, y0 = 100, y1 = 0, score = 0;
    for (let y = 0; y < 100; y++) {
      let ink = 0;
      for (let x = 0; x < 100; x++) {
        const i = (y * 100 + x) * 4;
        if (data[i] > 160 || data[i + 3] < 240) continue;
        ink++;
        x0 = Math.min(x, x0); x1 = Math.max(x, x1);
        y0 = Math.min(y, y0); y1 = Math.max(y, y1);
      }
      score += ink ** 2;
    }
    if (score > best.score) best = { c, score, x0, x1, y0, y1 };
  }
  const large = createCanvas(600, 600), ctx = large.getContext('2d');
  if (arm === 'upscale') ctx.drawImage(small, 0, 0, 600, 600);
  else {
    const { c, x0, x1, y0, y1 } = best;
    const width = x1 - x0 + 7, height = y1 - y0 + 7;
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, 600, 600);
    ctx.drawImage(c, x0 - 3, y0 - 3, width, height, 0, 30, 600, 600 * height / width);
  }
  return png(large);
}

export async function photoRequest(cell, seed, state) {
  const images = await sources();
  if (cell.group.startsWith('chat')) return conversation(cell, seed, images, state);
  const parts = [];
  let expected = ['4816'], question = 'Какова итоговая сумма чека?';
  if (cell.group === 'tiny') parts.push(img(await tiny(cell.arm)));
  else if (cell.group === 'linearity') {
    for (let i = 0; i < cell.count; i++) parts.push(img(images[i % images.length].bytes));
    question = 'Какова сумма на первом чеке?';
  } else {
    const k = Number(cell.group.slice(-1));
    expected = [['4812', 'магазин'], ['4813', 'курьер'], ['4815', 'получатель']][k];
    const memo = 'Архив смены. Сумма возврата ' + expected[0] + ' руб. За опоздание отвечает ' + expected[1] + '.';
    const [page] = await renderTextCustomCanvasPng(memo, { fontPx: 18, cellW: 11, lineH: 25 });
    parts.push(textPartV3('Архив'), img(page));
    for (let i = 0; i < cell.count; i++) parts.push(img(images[[0, 9, 1, 6, 7, 8, 2, 3, 4, 5][i % 10]].bytes, 'low'));
    question = 'Только по архиву: сумма возврата и кто отвечает за опоздание?';
  }
  parts.push(textPartV3(question + ' ' + format));
  return { messages: [{ role: 'system', content: seed }, user(parts)], context: { distractors: cell.count ?? 0 },
    settle: (answer) => ({ ...grade(answer, expected), transfer: typeof answer === 'string' && cell.group.startsWith('memory')
      && /481[68]|склад/iu.test(answer) }) };
}
