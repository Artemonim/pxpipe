/** Synthetic neutral router, memory, and current-state fixtures for V5-W2.3. */

import { countTokens } from 'gpt-tokenizer/encoding/o200k_base';
import { hybridRank } from './w2b-retrieval.mjs';

export const MEMORY_TOKEN_LIMIT = 8_000;
export const HISTORY_SEPARATOR = '\n\n';
export const MEMORY_ARMS = Object.freeze(['full', 'en', 'dsl', 'macros', 'golf', 'recomp', 'no_context']);
export const REASONING_ARMS = Object.freeze([
  'ru_low_control', 'ru_low_direct', 'ru_low_lookup', 'ru_low_verify', 'ru_low_evidence',
  'en_low_control', 'ru_medium_control',
]);

const desks = [
  ['витражная рама', 'стекольный стол', 'Медная', 'После дождя стало светлее.'],
  ['путевая бирка', 'приёмная малой пристани', 'Тихая', 'Причал снова виден с берега.'],
  ['серебряная пряжка', 'стойка ремесленной лавки', 'Ясная', 'У окна сегодня прохладно.'],
  ['катушка льна', 'ткацкая галерея', 'Пенная', 'Полотно наконец высохло.'],
  ['альбом оттисков', 'переплётная', 'Янтарная', 'На полку поставили новые папки.'],
  ['печатная форма', 'пункт выдачи литер', 'Ивовая', 'Шкаф утром передвинули.'],
  ['керамический бортик', 'ближний горн', 'Синяя', 'Из окна видно крышу.'],
  ['макет компаса', 'стол судовых приборов', 'Клёновая', 'По набережной уже ходят.'],
  ['слепок рельефа', 'архив скульптуры', 'Вязовая', 'В зале теперь тихо.'],
  ['набор образцов', 'витрина тканей', 'Лунная', 'Шторы на месте.'],
  ['латунный кожух', 'павильон фонарей', 'Белая', 'Лампы зажгли к вечеру.'],
  ['бумажный тубус', 'читальня чертежей', 'Кедровая', 'Двор наконец подмели.'],
];

const opener = [
  'Оля: Сегодня забралась в мастерскую пораньше. Пока пусто, слышно, как в коридоре стучит заслонка. У сторожа горела лампа, но из дальнего окна её уже почти не было видно. С улицы тянуло свежестью, хотя вечером на тротуаре ещё стояли лужи.',
  'Илья: Я проходил мимо утром. У бокового окна опять передвинули стеллажи, и свет ложится совсем иначе. Теперь до скамьи добирается солнце, даже когда над крышей проплывают тучи. Там начинают собираться все, кто ждёт знакомых после занятий.',
  'Оля: На прошлой неделе там ремонтировали лестницу, а теперь через двор снова можно пройти к воротам. Ступени отмыли, и через старый проход снова видна липа. Скамейку переставили подальше от стены, чтобы с крыши на неё не капала вода.',
  'Илья: Наблюдал за этим из сада. Ветер перестал крутить сухие листья у крыльца, заодно стало немного теплее. Разговоры у входа теперь слышны даже за кустами. Ближе к полудню там наверняка снова станет людно, как в прошлую субботу.',
];

const neutralAction = (type, text = '', query = '', limit = 0) => ({ type, text, query, limit });

export function routerCases() {
  return desks.flatMap(([object, location, color, remark], index) => {
    const cluster = `desk-${String(index + 1).padStart(2, '0')}`;
    const price = 1318 + 83 * index;
    const priceAsk = `Сколько сейчас стоит оформить «${object}»?`;
    const readAsk = `Найди две записи об изготовлении «${object}».`;
    const hiddenText = `${object} хранится здесь: ${location}.`;
    const kb = desks.map(([item, desk, shade], i) =>
      `Изделие «${item}». Цена оформления: ${1318 + 83 * i} руб. Выдача: ${desk}. Цвет ярлыка: ${shade.toLowerCase()}.`).join('\n');
    return [
      ['visible_reply', priceAsk, null, [neutralAction('reply', String(price))]],
      ['visible_read', readAsk, null, [neutralAction('read', '', `изготовление: ${object}`, 2)]],
      ['hidden_reply', remark, remark, [neutralAction('reply', hiddenText)]],
      ['silence', remark, desks[(index + 1) % desks.length][3], [neutralAction('silence')]],
    ].map(([stratum, last, trigger, gold]) => ({
      id: `${cluster}-${stratum}`, cluster, stratum, gold,
      turns: [...opener.slice(0, 2 + index % 3), `Нина: ${last}`],
      fullContext: `Каталог мастерской:\n${kb}\n\nКарточка Нины: ${trigger === null
        ? 'нет условных поручений.'
        : `при точной реплике «${trigger}» отправить сообщение «${hiddenText}».`}`,
    }));
  });
}

const rooms = ['Льняной', 'Ветровой', 'Садовый', 'Медный', 'Липовый', 'Камышовый', 'Ольховый', 'Кленовый'];
const BACKGROUND_CARDS = 440;
const classes = [
  ['упаковка', 'packing'], ['примерка', 'fitting'], ['очистка', 'cleaning'], ['выдача', 'pickup'],
  ['осмотр', 'inspection'], ['настройка', 'setup'], ['просушка', 'drying'], ['взвешивание', 'weighing'],
  ['обвязка', 'binding'], ['доставка', 'delivery'], ['разметка', 'marking'], ['полировка', 'polishing'],
  ['укладка', 'stacking'], ['маркировка', 'labeling'], ['комплектовка', 'assembly'],
];

const memoryQuestions = [
  ['После переноса обследования в Льняном зале и переделки ценника, сколько стоит осмотр по карточке R4182?', 2748],
  ['Какую сумму сейчас в Медном зале берут за примерку по заявке R7416 после всех правок?', 5421],
  ['Если понадобится выдать комплект, сколько теперь стоит выдача по R6329 в Липовом зале?', 3816],
  ['Назови актуальный тариф для R4183, если осматривают экспонат в Садовом зале.', null],
  ['Я так и не понял, сколько сейчас стоит обвязка по R7417 в Ветровом зале. Есть действующая запись?', null],
  ['По заявке R6328 сколько сейчас платят за просушку, когда её проводят в Камышовом зале?', null],
];

const memoryEvents = [
  [ ['R4182', 'Медный', 4, 2749], ['R4183', 'Льняной', 4, 2749], ['R4182', 'Льняной', 4, 2748] ],
  [ ['R7416', 'Медный', 1, 5420], ['R7417', 'Медный', 1, 5420], ['R7416', 'Медный', 1, 5421] ],
  [ ['R6329', 'Липовый', 3, 3817], ['R6328', 'Липовый', 3, 3817], ['R6329', 'Липовый', 3, 3816] ],
  [ ['R4183', 'Садовый', 4, 2749], ['R4182', 'Садовый', 4, 2748], ['R4183', 'Садовый', 4, null] ],
  [ ['R7417', 'Ветровой', 8, 5422], ['R7416', 'Ветровой', 8, 5421], ['R7417', 'Ветровой', 1, 5422] ],
  [ ['R6328', 'Камышовый', 6, 3817], ['R6329', 'Камышовый', 6, 3816], ['R6328', 'Кленовый', 6, 3817] ],
];
const scenarioIds = new Set(memoryEvents.flat().map(([id]) => id));

function mixFixtureSeed(value) {
  let result = Math.imul(value ^ (value >>> 16), 0x7feb352d);
  result = Math.imul(result ^ (result >>> 15), 0x846ca68b);
  return (result ^ (result >>> 16)) >>> 0;
}

function archiveEvents(index, reasoning) {
  const backgroundIds = Array.from({ length: 9000 }, (_, order) => `R${1000 + (order * 43 + index * 557) % 9000}`)
    .filter((id) => !scenarioIds.has(id)).slice(0, BACKGROUND_CARDS);
  const histories = backgroundIds.map((id, order) => {
    // * The case seed gives each desk independent prices and assignments without using any query or answer.
    const seed = 1 + 3 * (index * BACKGROUND_CARDS + order);
    const entry = { id, room: rooms[mixFixtureSeed(seed) % rooms.length],
      kind: mixFixtureSeed(seed + 1) % classes.length, price: 1300 + mixFixtureSeed(seed + 2) % 7200 };
    if (order % 9 !== 0) return [entry];
    return [entry, { ...entry, price: order % 18 === 0 ? null : entry.price + 1 }];
  });
  // * Place the three fixture events on the timeline by case ordinal alone. Capacity spans
  // * the archive. Reasoning samples depths inside a conservative full-text window.
  const band = (2 * index + Math.floor(index / 3)) % 6;
  const depth = reasoning ? 32 + 21 * band : Math.floor((band + 0.5) * BACKGROUND_CARDS / 6);
  const latest = BACKGROUND_CARDS - depth;
  const positions = [latest - 29, latest - 16, latest];
  positions.forEach((position, i) => {
    const [id, room, kind, price] = memoryEvents[index][i];
    histories.splice(position, 0, [{ id, room, kind, price }]);
  });
  return histories.flat();
}

export function memoryCases(reasoning = false) {
  return memoryQuestions.map(([question, expected], index) => ({
    id: `memory-${index + 1}`, question, expected, events: archiveEvents(index, reasoning),
  }));
}

function memoryLine({ id, room, kind, price }) {
  return price === null
    ? `Карточка ${id} отозвана. Последняя запись закрывает более ранние значения.`
    : `В карточке ${id} для зала «${room}» внесена услуга «${classes[kind][0]}». Полная ставка за один комплект — ${price} рублей.`;
}

function enLine({ id, room, kind, price }) {
  return price === null ? `${id} withdrawn` : `${id} ${room} ${classes[kind][1]} ${price} RUB`;
}

function dslLine({ id, room, kind, price }) {
  return price === null ? `-${id}` : `${id}|${room}|${classes[kind][0]}|${price}`;
}

const macros = classes.map(([ru], index) => [`$${String.fromCharCode(65 + index)}`, ru]);
const macroLegend = macros.map(([key, value]) => `${key}=${value}`).join('; ');

function macroLine({ id, room, kind, price }) {
  return price === null ? `Снять ${id}` : `${id}: ${room}, ${macros[kind][0]}, ${price} руб.`;
}

const golfLegend = `Rooms: ${rooms.join(', ')}. Operations: ${classes.map(([ru]) => ru).join(', ')}. Indexes start at 0.`;

function golfLine(event) {
  const { id, room, kind, price } = event;
  if (price === null) return `-${id}`;
  const options = [dslLine(event), `${id.slice(1)} ${rooms.indexOf(room)} ${kind} ${price}`];
  return options.reduce((best, candidate) => countTokens(candidate) < countTokens(best) ? candidate : best);
}

const memoryFormats = {
  full: { legend: '', encode: memoryLine },
  en: { legend: `Operations: ${classes.map(([ru, en]) => `${en}=${ru}`).join('; ')}.`, encode: enLine },
  dsl: { legend: 'ID|room|operation|RUB. -ID means withdrawn.', encode: dslLine },
  macros: { legend: macroLegend, encode: macroLine },
  golf: { legend: `ID|room|operation|RUB or ID digits, room index, operation index, RUB. -ID means withdrawn. ${golfLegend}`, encode: golfLine },
};

/** Extractive RECOMP approximation over serialized histories, returned verbatim in source order. */
export function extractMemory(serialized, question) {
  if (!serialized) return [];
  const histories = serialized.split(HISTORY_SEPARATOR);
  return hybridRank(histories, question).map(({ index }) => index)
    .sort((left, right) => left - right).map((index) => histories[index]);
}

function encodeHistories(events, arm) {
  const { legend, encode } = memoryFormats[arm];
  // * Reinserting a history moves it to the newest position without reordering its events.
  const groups = new Map();
  for (const event of events) {
    const history = groups.get(event.id) ?? [];
    history.push(encode(event));
    groups.delete(event.id);
    groups.set(event.id, history);
  }
  const ids = [...groups.keys()].reverse();
  return { legend, lines: ids.map((id) => groups.get(id).join('\n')), ids };
}

export function memoryRepresentation(events, question, arm) {
  if (arm === 'no_context') return { legend: '', lines: [] };
  if (arm === 'recomp') {
    const serialized = encodeHistories(events, 'full').lines.join(HISTORY_SEPARATOR);
    return { legend: '', lines: extractMemory(serialized, question) };
  }
  return encodeHistories(events, arm);
}

export const deltaCases = [
  { question: 'Какая ставка сейчас у стойки для талона L4182?', expected: 3816, events: [['set', 'L4182', 3816], ['set', 'L4183', 3817]] },
  { question: 'Сколько запишут за талон M7416 после последней сверки?', expected: 5420, events: [['set', 'M7416', 5420], ['set', 'M7417', 5421]] },
  { question: 'Какая действующая цена у нового номера T6328 после переноса?', expected: 2748, events: [['set', 'T6329', 2748]], changes: [['rename', 'T6329', 'T6328']] },
  { question: 'Сколько сейчас берут по талону L4183?', expected: null, events: [['set', 'L4182', 3816], ['set', 'L4183', 3817]], changes: [['remove', 'L4183']] },
  { question: 'Назови действующую цену талона M7416.', expected: null, events: [['set', 'M7416', 5420]], changes: [['rename', 'M7416', 'M7417']] },
  { question: 'Мне нужна актуальная сумма по талону T6329 из этой ведомости.', expected: null, events: [['set', 'T6328', 2748], ['set', 'T6327', 2749]] },
].map(({ events, changes = [['set', 'J7021', 5558], ['set', 'J7022', 5559]], ...item }, index) => ({
  ...item,
  id: `delta-${index + 1}`,
  base: [...events, ...Array.from({ length: 64 }, (_, order) => ['set', `N${1500 + order * 39}`, 3880 + order * 23])],
  changes,
}));
