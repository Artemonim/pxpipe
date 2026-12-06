import { createHash } from 'node:crypto';
import { extractRussianFactsheetV3 } from '../v3/factsheet-v3.mjs';

export const digest = (s) => createHash('sha256').update(s).digest('hex');
const size = (s) => Buffer.byteLength(s, 'utf8');
const STRESS = ['ordinary', 'typo', 'pseudoword'];
// * Each question asks for one short source phrase. The adjacent entry also has a counterfactual for the wrong archive.
const PROSE = [
  ['Кто вправе заверить маршрутный лист после переправы? Назови должность.', 'После переправы маршрутный лист заверяет береговой смотритель.', 'береговой смотритель', 'До переправы маршрутный лист заверяет старший шкипер.'],
  ['Как назывался цвет ткани для обложки второго журнала?', 'Второй журнал велели обтянуть тканью цвета сухой клюквы.', 'сухой клюквы', 'Первый журнал велели обтянуть тканью цвета сухой ольхи.'],
  ['При каком условии разрешили снимать верёвку с вешки? Передай условие краткой цитатой.', 'Снимать верёвку с вешки разрешили после отлива.', 'после отлива', 'Подтягивать верёвку на вешке разрешили после обхода.'],
  ['Назови фамилию того, кому передавали макет перед обжигом.', 'Перед обжигом макет принимал Луковицын.', 'Луковицын', 'После обжига макет принимал Холмиков.'],
  ['Как помечали доску для обходного настила? Назови метку в именительном падеже.', 'У доски для обходного настила своя метка: белый полумесяц.', 'белый полумесяц', 'Метка на доске для нижнего настила: косой крест.'],
  ['Какая должность указана для человека, который первым слушал сигнал?', 'Первым сигнал слушал лестничный обходчик.', 'лестничный обходчик', 'Последним сигнал слушал мастер колокольни.'],
  ['Какой предмет оставляли на пороге при смене хранителя? Назови предмет.', 'При смене хранителя на пороге оставляли глиняный свисток.', 'глиняный свисток', 'При смене сторожа на пороге оставляли жестяной фонарь.'],
  ['Как звучала кличка птицы на запасной печати?', 'У птицы на запасной печати была кличка Морошка.', 'Морошка', 'У птицы на лицевой печати была кличка Горошина.'],
  ['Кому поручили спор об очередности разгрузки плотов? Нужна фамилия в именительном падеже.', 'Спор об очередности разгрузки плотов разбирал Криволесов.', 'Криволесов', 'Спор об очередности погрузки плотов разбирал Суховей.'],
  ['Какое название дали боковому ходу за занавесью?', 'Боковому ходу за занавесью дали название Теснина.', 'Теснина', 'Верхнему ходу за занавесью дали название Круча.'],
  ['Когда сушильную раму оставляли наклонной? Нужна краткая формулировка условия.', 'Сушильную раму оставляли наклонной при северном ветре.', 'при северном ветре', 'Запасную раму оставляли наклонной при утреннем тумане.'],
  ['Как назывался узел для крепления чехла к середине троса?', 'К середине троса чехол привязывали узлом под названием черепаший след.', 'черепаший след', 'К концу троса чехол привязывали узлом под названием заячье ухо.'],
];
// * Neighbours describe the same activity with competing values under different combinations of bank and shift.
const ALTERNATIVES = [
  ['кормчий', 'старший шкипер', 'дозорный', 'вахтенный', 'перевозчик'],
  ['тихой заводи', 'синей сливы', 'серой глины', 'бурого камня', 'тёмной вишни'],
  ['после заката', 'перед дождём', 'при сильном ветре', 'после смены', 'перед заморозком'],
  ['Луговой', 'Бурцев', 'Тесов', 'Шишкин', 'Овсянов'],
  ['косой крест', 'серый круг', 'алая полоса', 'синий квадрат', 'золотая рыбка'],
  ['мастер колокольни', 'сигнальщик', 'вахтенный', 'береговой писарь', 'смотритель часов'],
  ['плоский камень', 'жестяной фонарь', 'берестяной короб', 'гранёный стакан', 'медный жетон'],
  ['Горошина', 'Синичка', 'Рябинка', 'Круча', 'Пороша'],
  ['Суховей', 'Зорин', 'Ветров', 'Зеленцов', 'Островский'],
  ['Круча', 'Россыпь', 'Канава', 'Трещина', 'Речка'],
  ['при утреннем тумане', 'во время дождя', 'после снегопада', 'при южном ветре', 'перед грозой'],
  ['заячье ухо', 'лесной орех', 'волчий след', 'лисий хвост', 'синий глаз'],
];
// * The condition moves between prices, which retain their source order. Each family includes a genuine missing condition.
const RELATIONS = [
  ['Лёд уже прошёл. Во что обходилось артели перебраться на другой берег?', ['переправа артели после ледохода', 'переправа артели до ледохода', 'переправа почты после ледохода', 'ночная переправа почты'], [1870, 1879, 1670]],
  ['Если холст сушили, пока печь оставалась холодной, сколько это стоило?', ['просушка холста при холодной печи', 'просушка холста при тёплой печи', 'просушка сетей при холодной печи', 'просушка сетей под навесом'], [2460, 2160, 2468]],
  ['К вечеру начинало темнеть. Во сколько оценили дежурство у наружных ступеней?', ['дозор у внешней лестницы в сумерках', 'дозор у внутренней лестницы в сумерках', 'дозор у внешней лестницы на рассвете', 'дозор у настила днём'], [3590, 3580, 3596]],
  ['Интересует основной тариф за доставку телеги без груза к причалу. Сколько он составлял?', ['базовая плата за подвоз пустой телеги к причалу', 'доплата за подвоз пустой телеги к причалу', 'базовая плата за подвоз полной телеги к причалу', 'плата за хранение телеги у причала'], [4720, 4725, 4790]],
];

const places = ['у западной галереи', 'за обозным сараем', 'возле малой пристани', 'у крайнего мостка', 'под навесом двора', 'около каменной чаши', 'перед северной аркой', 'за длинной скамьёй'];
const objects = ['трафарет', 'складной щит', 'мешок с песком', 'деревянный клин', 'моток пеньки', 'старый чехол', 'запасной ключ', 'фонарь', 'угольник', 'дорожный ящик', 'ручной ворот'];
const workers = ['смотритель', 'артельщик', 'старший плотник', 'ученик мастера', 'караульный', 'дворовый писарь', 'помощник лодочника', 'ночной сторож'];
const times = ['Перед рассветом', 'После общего сбора', 'В середине дня', 'Когда спала вода', 'В конце дежурства', 'После короткого дождя', 'Перед вечерним обходом'];
const followups = ['В тетради остался набросок расположения вещей до прихода смены.', 'Позднее след от подставки перенесли на план двора.', 'Рядом положили чистый лоскут, чтобы не испачкать дерево смолой.', 'По просьбе мастера риску на косяке затёрли мягкой паклей.', 'Засов проверили дважды и вернули на место до вечерней переклички.', 'По пути к воде заметили щель и заложили её сухим мхом.'];
const stressWord = ['переучёт', 'переучот', 'леруфень'];
const stressNames = ['Рябина', 'Ребинна', 'Шарпель'];
const keyFor = (i) => `З0О8-${5100 + i * 13}`;
const banks = [
  ['на правом берегу', 'на правобережье', 'правобережной артели'],
  ['на левом берегу', 'на левобережье', 'левобережной артели'],
];
const shifts = [
  ['с восходом солнца', 'утром', 'утреннюю смену'],
  ['когда солнце стояло в зените', 'в полдень', 'полуденную смену'],
  ['на закате солнца', 'под вечер', 'вечернюю смену'],
];
function situation(i, offset = 0) {
  const slot = (i + offset) % (banks.length * shifts.length);
  return { bank: banks[slot % banks.length], shift: shifts[Math.floor(slot / banks.length)] };
}
function clueFor(i, offset = 0) {
  const { bank, shift } = situation(i, offset);
  return `Её составили ${bank[0]} ${shift[0]}.`;
}
function marked(i, fact, key = keyFor(i), offset = 0) {
  return `В связке ${stressNames[i % 3]} лежала записка ${key}. ${clueFor(i, offset)} ${fact}`;
}
function query(i, q) {
  // * Each clue alone matches multiple entries. Preassigned paraphrases identify the conjunction without copying an ID.
  const { bank, shift } = situation(i);
  const forms = [
    `Вспомни ${shift[2]} ${bank[2]}.`,
    `Меня интересует, что записали ${shift[1]} ${bank[1]}.`,
    `Нужна запись за ${shift[2]} ${bank[2]}.`,
  ];
  return `Я читаю связку ${stressNames[i % 3]}. ${forms[Math.floor(i / 3) % forms.length]} ${q}`;
}

function filler(seed) {
  const chunks = [];
  let bytes = 0;
  while (bytes < 36_900) {
    const bytesFor = createHash('sha256').update(`${seed}/${chunks.length}`).digest();
    const pick = (bank, i) => bank[bytesFor[i] % bank.length];
    const note = `${pick(times, 0)} ${pick(workers, 1)} поставил ${pick(objects, 2)} ${pick(places, 3)}. ${pick(followups, 4)} ${pick(times, 5)} ${pick(workers, 6)} нашёл ${pick(objects, 7)} ${pick(places, 8)}. ${pick(followups, 9)}`;
    chunks.push(note);
    bytes += size(note) + 2;
  }
  return chunks;
}

function documentFor(seed, facts) {
  const chunks = filler(seed);
  const marks = new Map();
  let targetText;
  for (const { at, text, label } of facts) {
    const idx = Math.min(chunks.length - 1, Math.floor(chunks.length * at));
    chunks[idx] += ` ${text}`;
    if (label) { marks.set(label, idx); targetText = text; }
  }
  return { chunks, marks, targetText, source: chunks.join('\n\n') };
}

function inventory(seed) {
  const key = keyFor(seed);
  // * Five different single-character neighbours accompany plausible entries in the same local register.
  const neighbours = [0, 1, 2, 3, 5].map((pos) => key.slice(0, pos) + (pos === 1 ? '9' : pos >= 3 ? '7' : 'Б') + key.slice(pos + 1));
  if (new Set(neighbours).size !== 5 || neighbours.some((s) => [...s].filter((c, i) => key[i] !== c).length !== 1)) {
    throw new Error('Invalid one-glyph distractors.');
  }
  return [key, ...neighbours];
}

function commonFacts(seed) {
  return inventory(seed).map((key, i) => ({ at: 0.02 + i * 0.17,
    text: seed < PROSE.length && i > 0 ? marked(seed, PROSE[seed][1].replace(PROSE[seed][2], ALTERNATIVES[seed][i - 1]), key, i)
      : `Запись ${key} прошла ${stressWord[seed % 3]}. У образца из бокового ящика измерили кромку.` }));
}

const ORACLE_ZONES = [0.09, 0.48, 0.92];
function prose(i) {
  const [q, positive, phrase, near] = PROSE[i];
  const absent = i % 2 === 1;
  const other = i ^ 1;
  const [, , partnerPhrase, partnerNear] = PROSE[other];
  const facts = [
    ...commonFacts(i),
    { at: ORACLE_ZONES[Math.floor(i / 2) % 3], text: marked(i, absent ? near : positive), label: 'target' },
    { at: 0.34, text: marked(other, partnerNear) },
  ];
  const id = `p${i + 1}`;
  const document = documentFor(id, facts);
  const question = query(i, q);
  const clue = clueFor(i);
  if (inventory(i).some((key) => question.includes(key)) || document.source.split(clue).length !== 2 || !document.targetText.includes(clue)) {
    throw new Error(`Ambiguous or keyed prose question: ${id}`);
  }
  // * The reciprocal archive contains a related entry but cannot supply the partner's positive answer under its cue.
  const partnerClue = clueFor(other);
  if (!document.source.includes(`${partnerClue} ${partnerNear}`) || document.chunks.some((chunk) =>
    chunk.includes(partnerClue) && chunk.toLowerCase().includes(partnerPhrase.toLowerCase()))) {
    throw new Error(`Wrong archive leaks its prose partner's answer: ${id}`);
  }
  return { id, cluster: id, family: 'prose', stress: STRESS[i % 3], question,
    expected: absent ? null : phrase, wrong: `p${other + 1}`, ...document };
}

function relation(i, variant) {
  const [q, labels, amounts] = RELATIONS[i];
  const rotation = i % 3;
  const states = [[0, 1, 2], [1, 0, 2], [1, 3, 2]][variant];
  const facts = commonFacts(i + 12);
  const cluster = `r${i + 1}`;
  let expected = null;
  for (let pos = 0; pos < 3; pos++) {
    const label = states[(pos + rotation) % 3];
    if (label === 0) expected = String(amounts[pos]);
    facts.push({ at: ORACLE_ZONES[pos], text: `В книге ${stressNames[i % 3]} отмечена статья: ${labels[label]}. По этой статье записали ${amounts[pos]} ₽.`,
      label: label === 0 || (variant === 2 && label === 3) ? 'target' : undefined });
  }
  return { id: `${cluster}.${variant + 1}`, cluster, family: 'relation', stress: STRESS[i % 3], expected,
    question: `По книге ${stressNames[i % 3]}: ${q} Назови сумму в рублях цифрами.`, wrong: `${cluster}.${(variant + 1) % 3 + 1}`, ...documentFor(cluster, facts) };
}

export function memoryFixtures() {
  const items = [...PROSE.map((_, i) => prose(i)), ...RELATIONS.flatMap((_, i) => [0, 1, 2].map((v) => relation(i, v)))];
  for (const item of items) {
    item.fs = extractRussianFactsheetV3(item.source, { maxChars: 2400 }).text;
    item.fsMinus = item.fs;
    if (item.family === 'relation') {
      // * Remove just the answer value before extraction. Missing trials lose one seeded placebo value to match the table shape.
      const values = [...item.source.matchAll(/\b(\d+) ₽/gu)].map((m) => m[1]);
      const removed = item.expected ?? values[Number.parseInt(digest(item.id).slice(0, 6), 16) % values.length];
      if (values.length !== 3 || !values.includes(removed)) throw new Error('Invalid monetary intervention.');
      item.fsMinus = extractRussianFactsheetV3(item.source.replace(`${removed} ₽`, ''), { maxChars: 2400 }).text;
      if (!values.filter((v) => v !== removed).every((v) => item.fsMinus.includes(`${v} ₽`))) throw new Error('Unrelated amount lost.');
    }
    if (item.expected && item.fsMinus.toLowerCase().includes(item.expected.toLowerCase())) throw new Error(`Unmasked answer: ${item.id}`);
    if (size(item.source) < 36_000 || size(item.source) > 41_500) throw new Error(`Unexpected archive length: ${item.id}`);
    if (item.family === 'relation' && items.find((f) => f.cluster === item.cluster).fs !== item.fs) throw new Error('Relation factsheets differ.');
  }
  return items;
}

const tokenize = (s) => s.toLowerCase().replaceAll('ё', 'е').match(/[\p{L}\p{N}-]+/gu) ?? [];

/** Builds an inverted BM25 index and a question-blind, frozen extractive digest from the same archive chunks. */
export function indexArchive(chunks) {
  const postings = new Map();
  const lengths = chunks.map((s, index) => {
    const words = tokenize(s);
    const counts = new Map();
    for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1);
    for (const [word, tf] of counts) {
      if (!postings.has(word)) postings.set(word, []);
      postings.get(word).push([index, tf]);
    }
    return words.length;
  });
  const n = chunks.length;
  const avg = lengths.reduce((a, b) => a + b, 0) / n;
  const idf = (df) => Math.log1p((n - df + 0.5) / (df + 0.5));
  return {
    top3(question) {
      const scores = new Float64Array(n);
      for (const term of new Set(tokenize(question))) {
        const matches = postings.get(term) ?? [];
        for (const [i, tf] of matches) scores[i] += idf(matches.length) * tf * 2.5 / (tf + 1.5 * (0.25 + 0.75 * lengths[i] / avg));
      }
      return Array.from(scores.keys()).sort((a, b) => scores[b] - scores[a] || a - b).slice(0, 3);
    },
    compact() {
      // * Extract intact entries so labels, amounts and conditions keep their local associations.
      const ranked = chunks.map((s, position) => {
        const words = [...new Set(tokenize(s))];
        return { s, position, score: words.reduce((a, t) => a + idf(postings.get(t).length) ** 2, 0) / Math.sqrt(words.length) };
      }).sort((a, b) => b.score - a.score || a.position - b.position);
      let used = 0;
      const kept = ranked.filter(({ s }) => {
        if (used + s.length + 2 > 2400) return false;
        used += s.length + 2;
        return true;
      });
      return kept.sort((a, b) => a.position - b.position).map(({ s }) => s).join('\n\n');
    },
  };
}
