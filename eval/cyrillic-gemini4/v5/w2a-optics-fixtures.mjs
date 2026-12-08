import { createHash } from 'node:crypto';
import { buildResolutionWedgeBands } from '../v3/p1-renderers.mjs';
import { buildDetailLowWedgeBands } from '../v3/optics-renderer.mjs';

export const range = (n) => Array.from({ length: n }, (_, i) => i);
export const digest = (data) => createHash('sha256').update(data).digest('hex');
export const fontText = (text, normalized) => normalized ? text.replaceAll('−', '-').replaceAll('\u202f', ' ') : text;
const number = (key, modulus) => parseInt(digest(key).slice(0, 8), 16) % modulus;
export const canonical = (s) => s.normalize('NFC').replaceAll('−', '-').replace(/\s+/gu, ' ').trim();
const goods = ['фанера', 'смола', 'пакля', 'парусина', 'охра', 'шпагат', 'пенька', 'латунь'];
const places = ['Волнорез', 'Лагуна', 'Затон', 'Прибой', 'Отмель', 'Бриз', 'Маяк', 'Порог'];
const notes = ['осмотр завершён перед передачей на склад', 'перевесить после просушки на крытой площадке',
  'сохранить упаковку для сверки с накладной', 'проверить маркировку перед повторным осмотром'];

function entry(seed, i) {
  const random = (label, n) => number(seed + '/' + i + '/' + label, n);
  const pair = seed + '/' + Math.floor(i / 2);
  const locator = places[random('place', places.length)] + '-' + (101 + i);
  const amount = (1100 + number(pair + 'rub', 7800)) + ',' + (20 + 10 * number(pair + 'kop', 7) + i % 2);
  const code = 'КД-' + (10000 + number(pair + 'code', 80000)) + (i % 2);
  const label = goods[random('item', goods.length)];
  const line = locator + ' | ' + label + ' | партия ' + code + ' | сумма ' + amount + ' ₽';
  return { locator, amount, code, line, note: notes[random('note', notes.length)] };
}

function lookup(row, field, present = true, paraphrase = false) {
  const kind = field === 'amount' ? 'сумму в рублях без знака валюты' : 'код партии';
  const [site, suffix] = row.locator.split('-');
  const alternate = places[(places.indexOf(site) + 1 + number(row.code, places.length - 1)) % places.length];
  const locator = present ? row.locator : alternate + '-' + suffix;
  return { field, locator, expected: present ? row[field] : '',
    question: paraphrase ? 'Для записи «' + locator + '» укажите ' + kind + '.' : 'Найдите ' + kind + ' по метке «' + locator + '».' };
}

export const NATIVE_SIZES = [[384, 384], [512, 512], [768, 384], [640, 480]];
export function opticalChart(kind, size) {
  const [width, height] = size;
  const dimensions = width + 'x' + height;
  const bands = kind === 'mira' ? [1, 2, 3, 4, 6, 8].map((px, i) => ({
    tag: 'M' + (i + 1), sizePx: px,
    code: range(5).map((j) => 'HVC'[number('mira/' + i + '/' + j, 3)]).join(''),
  })) : kind === 'v1' ? buildResolutionWedgeBands() : buildDetailLowWedgeBands();
  return { id: kind + '-' + dimensions, kind, width, height, bands, pages: [],
    questions: bands.map((b) => ({ field: b.tag, size_px: b.sizePx, expected: b.code,
      question: kind === 'mira' ? b.tag + ' слева направо. Запишите слитно пять латинских букв без пробелов и запятых. H — горизонтальные, V — вертикальные, C — шахматные.'
        : b.tag + ': перепишите значение поля Код, сохраняя регистр и алфавит.' })) };
}

export function documentFixture(stage, i, rowsPerPage, depth = null) {
  const seed = stage + '-' + i;
  const n = { portrait: 20, footer: 26, dense: rowsPerPage + (i < 2 ? 0 : i === 2 ? 16 : Math.ceil(rowsPerPage * .78)),
    fonts: 40, batch: 40, depth: depth * 12 }[stage];
  if (!Number.isInteger(n)) throw new Error('Unknown document suite ' + stage);
  const entries = range(n).map((j) => entry(seed, j));
  const variant = stage === 'portrait' && i % 2 === 0 ? 'dialogue' : 'table';
  const lines = entries.map((row, j) => {
    if (variant === 'dialogue') return 'Кладовщик: Что приняли по ' + row.locator + '?\nПриёмщик: ' + row.line + '. ' + row.note + '.';
    if (stage === 'fonts') return row.line + ' — поправка −' + (j + 1) + ' 000 ₽. ' + row.note;
    if (stage === 'footer') return row.line + ' | акт E' + (1000 + number(seed + j, 9000)) + ' | п. 7.' + (j + 1) + '. ' + row.note;
    if (stage !== 'dense') return row.line + '. ' + row.note + '.';
    return row.line + ' | ' + row.note + ' | остаток ' + (30 + j % 19) + ' единиц | ' +
      (j < rowsPerPage ? 'Мастер проверил состояние груза и передал документы дежурному по пристани. Пломбы ' +
        range(4).map((k) => number(seed + '/seal/' + j + '/' + k, 10000)).join(' ') + '.' :
        'ячейки ' + range(12).map((k) => number(seed + '/' + j + '/' + k, 10000)).join(' '));
  });
  const pages = stage === 'depth' ? range(depth).map((p) => lines.slice(p * 12, (p + 1) * 12).join('\n')) : [lines.join('\n')];
  const position = stage === 'depth' ? [0, Math.floor(depth / 2), depth - 1][i] : null;
  const selected = position == null ? (stage === 'dense' ? n - 2 - i : number(seed + '/target', n)) : position * 12 + 5;
  const present = stage !== 'portrait' || Math.floor(i / 2) % 2 === 0;
  const questions = stage === 'batch' ? range(5).map((j) => lookup(entries[(selected + 7 * j) % n],
    j % 2 ? 'code' : 'amount', (j + i) % 4 !== 0, j % 2 === 0))
    : [lookup(entries[selected], i % 2 ? 'amount' : 'code', present, i % 3 === 0)];
  if (stage === 'fonts') questions.push({ field: 'adjustment', locator: entries[selected].locator,
    expected: '−' + (selected + 1) + ' 000', question: 'Перепишите поправку по метке «' + entries[selected].locator + '» без знака валюты, сохраняя знак числа и пробел как в источнике.' });
  return { id: seed + (depth ? '-' + depth : ''), kind: stage, pages, variant, position, questions,
    dense_pages: stage === 'dense' ? Math.ceil(n / rowsPerPage) : null };
}

export function receiptFixture(count, replicate) {
  const seed = 'receipt-' + count + '-' + replicate;
  const target = [count === 10 ? 0 : 1, Math.floor(count / 3), count - 2, Math.floor(2 * count / 3)][replicate];
  const frames = range(count).map((j) => {
    const ticket = entry(seed, j);
    const pair = entry(seed, j ^ 1);
    const lines = ['ПРИСТАНЬ   /   ТОВАРНЫЙ ЧЕК', 'Пункт ' + ticket.locator, 'Операция: отпуск со склада',
      'Материал          сумма, руб.', 'Резерв            ' + pair.amount, 'Отгрузка          ' + ticket.amount,
      'Партия резерва    ' + pair.code, 'Партия отгрузки   ' + ticket.code,
      'Подпись смены     ' + (317 + number(seed + j, 681)), 'Экземпляр кладовой'];
    return { ...ticket, lines, px: [8, 10, 12][(j + replicate) % 3], noise: number(seed + j, 0x7fffffff) };
  });
  const present = replicate % 2 === 0;
  const questions = ['amount', 'code'].map((field) => {
    const q = lookup(frames[target], field, present, replicate >= 2);
    return { ...q, question: q.question + ' Используйте строки отгрузки.' };
  });
  return { id: seed, kind: 'receipts', frames, pages: frames.map((frame) => frame.lines.join('\n')),
    questions, position: present ? target : null, count, variant: count + '-photo' };
}
