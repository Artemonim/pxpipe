import { isDeepStrictEqual as same } from 'node:util';
import { lifecycle } from './w5-functional-lifecycle.mjs';

export const CANDIDATE = 'without-schema';
export const CONTROL = 'no-context';
export const ABSENT = 'нет данных';
export const CLARIFY = 'уточните';
const AMOUNTS = [
  ['Счёт-31', '1 480,05 ₽', 148005, 'RUB'], ['Счет-32', '−1 480,50 руб.', -148050, 'RUB'],
  ['Расчёт-33', '- 7,5 руб', -750, 'RUB'], ['Расчет-34', '0,01 ₽', 1, 'RUB'],
  ['Счёт-35', '+90 RUB', 9000, 'RUB'], ['Счет-36', '12 309,00 рублей', 1230900, 'RUB'],
  ['Пересчёт-37', '45,20 EUR', 4520, 'EUR'], ['Пересчет-38', '−0,09 €', -9, 'EUR'],
  ['Счёт-39', '14 500 USD', 1450000, 'USD'], ['Счет-40', '-6,80 $', -680, 'USD'],
  ['Счёт-41', '3800.07 RUB', 380007, 'RUB'], ['Счет-42', '0 ₽', 0, 'RUB'],
  ['Расчёт-43', '101 рубль', 10100, 'RUB'], ['Расчет-44', '999,9 евро', 99990, 'EUR'],
  ['Счёт-45', '1 000 000,10 рублей', 100000010, 'RUB'], ['Счет-46', '16.01 USD', 1601, 'USD'],
  ['Зачёт-47', '-12 500 ₽', -1250000, 'RUB'], ['Зачет-48', '− 30,20 RUB', -3020, 'RUB'],
  ['Счёт-49', 'не указано', null, null], ['Счет-50', '—', null, null],
];
const UNITS = new Map([['RUB', ['₽', 'руб.', 'руб', 'рубль', 'рубля', 'рублей', 'RUB']],
  ['EUR', ['€', 'EUR', 'евро']], ['USD', ['USD', '$']]]);

/** Parse a single monetary field. Reject unknown units and malformed grouping instead of dropping characters. */
export function normalizeAmount(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim().replace(/[\u00a0\u202f]/gu, ' ');
  if (['не указано', '—'].includes(text)) return { minor: null, currency: null };
  const m = /^([−+-]?) *(\d{1,3}(?: \d{3})+|\d+)(?:[,.](\d{1,2}))? *([^\s\d]+)$/u.exec(text);
  if (!m) return null;
  const currency = [...UNITS].find(([, names]) => names.includes(m[4]))?.[0];
  const magnitude = Number(m[2].replaceAll(' ', '') + (m[3] ?? '').padEnd(2, '0'));
  if (!currency || !Number.isSafeInteger(magnitude)) return null;
  return { minor: magnitude && ['-', '−'].includes(m[1]) ? -magnitude : magnitude, currency };
}

export function normalization() {
  return AMOUNTS.map(([name, raw, minor, currency]) => {
    const parsed = normalizeAmount(raw);
    return { name, raw, expected: { minor, currency }, parsed, exact: same(parsed, { minor, currency }) };
  });
}

function money() {
  return AMOUNTS.map(([name, raw, minor], i) => ({
    population: 'amount', fixture: 'sum-' + i, stratum: minor === null ? 'absent' : 'present',
    rows: [{ id: 'Б1', text: `${name}. Сумма: ${raw}.` }], required: ['Б1'],
    question: `${name}. Какова сумма в сотых долях указанной валюты? Передай целое число без единиц с минусом для отрицательного значения.`,
    answer: minor === null ? null : String(minor), alternatives: [],
  }));
}

// * The last entry is the latest edition when present. Null removes a field; an empty list has no edition.
const EDITIONS = [
  ['цена', ['1840', '1848', '1858']], ['статус', ['принята', 'ожидает', 'готова']],
  ['цена', ['2610', '2600', '2601']], ['статус', ['готова', 'выдана', 'возвращена']],
  ['статус', ['в очереди', 'принята', 'отменена']], ['цена', ['4530', '4531', '4537']],
  ['цена', ['7240']], ['статус', ['на проверке']], ['цена', ['3630', null]],
  ['статус', ['готова', null]], ['статус', []], ['цена', []],
];
function versions() {
  return EDITIONS.map(([field, values], i) => {
    const code = 7150 + i;
    const rows = values.map((value, j) => ({ id: 'В' + (j + 1), value,
      text: `${['Транскрипция таблицы', 'Транскрипция страницы', 'Сообщение'][j]}. День ${j + 1}, заказ ${code}, ${field}: ${value ?? 'поле удалено'}.` }));
    const required = rows.length ? [rows.at(-1).id] : [];
    if (!rows.length) rows.push({ id: 'В0', text: `День 2, заказ ${code}, упаковка: лён.` });
    if (i % 2) rows.reverse();
    return { population: 'versions', fixture: 'ed-' + i, rows, required, answer: values.at(-1) ?? null,
      alternatives: values.filter(Boolean), stratum: !values.length ? 'missing' : !values.at(-1) ? 'deleted' : values.length > 1 ? 'different' : 'single',
      question: `Заказ ${code}. Каково последнее значение поля «${field}» по дате? Более поздняя запись заменяет раннюю, удалённое поле отсутствует.` };
  });
}

const PRODUCTS = ['сушка бумаги', 'тиснение ленты', 'переплёт книги'];
const PARAPHRASES = ['Какова цена', 'Во что обойдётся работа', 'Сколько рублей записано'];
const hamming = (a, b) => a.length === b.length && [...a].filter((c, i) => c !== b[i]).length === 1;
function binding() {
  return Array.from({ length: 9 }, (_, i) => {
    const group = Math.floor(i / 3), rotation = i % 3;
    const codes = [0, 1, 2].map((j) => String(3100 + 10 * i + j));
    const amounts = [0, 1, 2].map((j) => String(1480 + 1000 * group + j));
    const rows = codes.map((code, j) => {
      const value = amounts[(rotation + j) % 3];
      const product = PRODUCTS[(j + i) % 3];
      return { id: 'М0' + (j + 1), code, product, value,
        text: `В мастерской для наряда ${code} согласована работа «${product}». Мастер оценил её в ${value} рублей.` };
    });
    const stratum = ['present', 'absent', 'present', 'ambiguous', 'present', 'absent', 'present', 'ambiguous', 'present'][i];
    const target = stratum === 'ambiguous' ? codes[0].slice(0, 3) + '…' : stratum === 'absent' ? String(Number(codes[0]) + 3) : codes[(i + group) % 3];
    const question = `${PARAPHRASES[rotation]} по наряду №${target}?`;
    const required = rows.filter((r) => r.code === target || stratum === 'ambiguous').map((r) => r.id);
    const answer = rows.find((r) => r.code === target)?.value ?? null;
    const near = rows.flatMap((a, j) => rows.slice(j + 1).filter((b) => hamming(a.code, b.code) && hamming(a.value, b.value)));
    return { population: 'binding', fixture: 'bind-' + i, stratum, question, answer, rows, required,
      alternatives: amounts, hamming_pairs: near.length, multiset: group };
  });
}

// * Build the index only from the public records and the same question that the reader receives.
export function sidecar(rows, arm, question) {
  if (arm === 'flat') return rows.map((r) => r.value).sort().join(' / ') + ' руб.';
  const prefix = /№(\d+)/u.exec(question)?.[1];
  const selected = arm === 'relations' ? rows.filter((r) => r.code.startsWith(prefix)) : rows;
  return selected.map((r) => `[${r.id}] ${r.code} ${arm === 'relations' ? r.product : ''} = ${r.value} руб.`).join('\n');
}

export function checksum(code, alias, value) {
  return String((Number(code) * 31 + Number(value) * 17 + Number(alias[1])) % 97).padStart(2, '0');
}

// * Vary ordinary Russian typography while keeping the amount and currency fixed in both sources.
function agreementPrices(value, index) {
  const whole = Number(value);
  const plural = whole % 10 === 0 || whole % 10 >= 5 || (whole % 100 >= 11 && whole % 100 <= 14);
  const short = plural && index % 3 === 0 ? 'рублей' : 'руб.';
  const fields = [index % 4 < 2 ? ' ' : '', index % 3 === 0 ? '\u202f' : '\u00a0'].map((gap, i) => {
    const unit = (index + i) % 2 === 0 ? '₽' : short;
    const raw = value.slice(0, -3) + gap + value.slice(-3) + ' ' + unit;
    if (!same(normalizeAmount(raw), { minor: whole * 100, currency: 'RUB' })) throw new Error('W5 table price mismatch.');
    return raw;
  });
  return fields;
}

function tables(cascade) {
  return Array.from({ length: cascade ? 12 : 20 }, (_, i) => {
    const base = (cascade ? 4730 : 8520) + i * 10;
    const rows = Array.from({ length: 8 }, (_, j) => {
      const code = String(base + j), value = String(45100 + (base * 23 + j * 37) % 3301);
      const alias = 'M' + ((j + 3 * i) % 8 + 1);
      const check = checksum(code, alias, value);
      if (!cascade) {
        const [visual, summary] = agreementPrices(value, i * 9 + j + Math.floor(i / 2));
        const line = (price) => `${code}    ${alias}    ${price.padEnd(14)}  ${check}`;
        return { id: alias, code, value, check, text: line(visual), summary: line(summary) };
      }
      return { id: alias, code, value, check, text: `${code}    ${alias}    ${value}    ${check}` };
    });
    const target = String(base + (i * 3 + 1) % 8);
    const source = rows.find((r) => r.code === target);
    const number = (cascade ? 190 : 315) + i * 7;
    const title = (cascade ? 'ЛИСТ ' : i % 4 < 2 ? 'Счёт ' : 'Счет ') + number;
    const question = `Какая цена у заказа ${target}?`;
    return { population: cascade ? 'cascade' : 'agreement', fixture: (cascade ? 'cal-' : 'agree-') + i,
      stratum: cascade ? 'small-row' : i % 2 ? 'high' : 'low', question, rows, title, target,
      ...(cascade ? {} : { summaryTitle: (i % 4 < 2 ? 'Счет ' : 'Счёт ') + number }),
      answer: source.value, alternatives: rows.map((r) => r.value), required: [source.id] };
  });
}

export function fixtures(series) {
  const items = series === 1 ? [...money(), ...tables(false), ...versions()]
    : [...binding(), ...lifecycle(), ...tables(true)];
  return items.map((item) => ({ cluster: item.fixture, ...item }));
}
