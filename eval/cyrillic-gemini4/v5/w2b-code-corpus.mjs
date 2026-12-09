/** Independent synthetic retrieval, register, and tabular workloads. */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { strictObject } from './w2b-runner.mjs';
import { keysAre } from './w2b-code-sandbox.mjs';

const fixtureTool = fileURLToPath(new URL('./w2b-code-fixture.py', import.meta.url));
export function fixtureBytes(operation, trustedValue) {
  const args = ['-I', '-B', fixtureTool, operation];
  const options = {
    input: Buffer.from(JSON.stringify(trustedValue)), windowsHide: true, timeout: 15_000, maxBuffer: 256_000,
  };
  const linux = process.platform === 'linux';
  let proc = spawnSync(linux ? 'python3' : 'python', args, options);
  if (linux && proc.error?.code === 'ENOENT') proc = spawnSync('python', args, options);
  if (proc.error || proc.status !== 0) {
    throw new Error(`Fixture builder ${operation} failed (${proc.error?.code ?? proc.signal ?? proc.status})`, { cause: proc.error });
  }
  return proc.stdout;
}

function number(seed, range) {
  return createHash('sha256').update(seed).digest().readUInt32LE(0) % range;
}

// * Each paraphrase asks for an implied use of an object without naming the object.
const concepts = [
  ['призму из прозрачного стекла', 'разложить белый луч на цвета'],
  ['камертон с деревянной ручкой', 'настроить скрипку перед концертом'],
  ['карманный барометр', 'проследить перепад атмосферного давления'],
  ['набор литер для наборщика', 'отпечатать заголовок старинным способом'],
  ['грузик на длинном шнуре', 'проверить вертикаль стены'],
  ['свёрнутый парус', 'использовать ветер для движения лодки'],
  ['медный напёрсток', 'защитить палец при шитье'],
  ['льняной фитиль', 'зажечь масляный фонарь'],
  ['полярный планисферий', 'узнать расположение созвездий ночью'],
  ['гребень для шерсти', 'подготовить руно к прядению'],
  ['пипетку с делениями', 'перенести несколько капель реактива'],
  ['механический метроном', 'выдержать темп музыкальной пьесы'],
  ['портновское лекало', 'повторить изгиб проймы на ткани'],
  ['набор щупов', 'измерить узкий зазор между деталями'],
  ['походный секстант', 'определить широту в открытом море'],
  ['войлочный приглушитель', 'сделать звук медной трубы тише'],
  ['равноплечие весы', 'сопоставить массы двух образцов'],
  ['термос с пробкой', 'сохранить напиток горячим до привала'],
  ['лист копирки', 'получить второй экземпляр рукописной записи'],
  ['ручное стусло', 'распилить багет точно под углом'],
];
const places = ['в мастерской', 'на пристани', 'на складе', 'на выставке', 'на станции'];
const placeAliases = ['в ремонтном цехе', 'у причала', 'в хранилище', 'в экспозиции', 'на вокзале'];
const serial = (id, i) => 'К-' + String(10000 + number(`${id}/${i}/mark`, 90000));
export const answerSchema = strictObject({ answer: { type: ['string', 'null'] } });
export function retrievalCases() {
  return concepts.map(([, cue], index) => {
    const id = `nolima-${String(index + 1).padStart(2, '0')}`;
    const present = index % 4 < 2, siteIndex = index % places.length;
    const site = places[siteIndex], prefixes = new Set();
    // * Rotate the entire ledger so the requested site either holds the object or is missing from its two stops.
    const rotation = siteIndex + places.length - number(id + '/' + index + '/site', places.length) + Number(!present);
    const slips = [];
    for (let n = 0; n < concepts.length; n++) {
      const c = (index + n) % concepts.length, key = id + '/' + c;
      const first = (number(key + '/site', places.length) + rotation) % places.length;
      const second = (first + 1 + number(key + '/distance', places.length - 2)) % places.length;
      // * Each object has two Hamming-1 labels. Reserve the original case's gold before assigning distractor labels.
      let tag = serial(id, (c * 13 + 3) % 40);
      for (let salt = 1; prefixes.has(tag.slice(0, -1)); salt++) tag = serial(key + '/collision', salt);
      const prefix = tag.slice(0, -1);
      prefixes.add(prefix);
      const neighbour = prefix + (Number(tag.at(-1)) + (number(key + '/direction', 2) ? 1 : 9)) % 10;
      const labels = [placeAliases[first], (n % 2 === 0 ? placeAliases : places)[second]];
      for (const [leg, mark] of [tag, neighbour].entries()) {
        slips.push({ order: number(key + '/position/' + leg, 2 ** 32),
          text: labels[leg] + ' приняли ' + concepts[c][0] + '. Метка ' + mark + '.' });
      }
    }
    const lines = slips.sort((a, b) => a.order - b.order).map((s, i) => 'Запись ' + (17 + i) + ': ' + s.text);
    const pages = Array.from({ length: 4 }, (_, page) => lines.slice(page * 10, (page + 1) * 10).join('\n'));
    const question = `Какая метка была на предмете, принятом ${site}, который поможет ${cue}? Если такой записи нет, верни null.`;
    // * Read back the semantic match from the rendered rows, including both names for the requested place.
    const matches = lines.filter((line) => [site, placeAliases[siteIndex]].some((label) =>
      line.includes(': ' + label + ' приняли ' + concepts[index][0] + '. Метка ')));
    const expected = matches[0]?.match(/Метка (К-\d+)\.$/u)?.[1] ?? null;
    if (matches.length !== Number(present) || expected !== (present ? serial(id, (index * 13 + 3) % 40) : null)) {
      throw new Error('Ambiguous or missing NoLiMa source evidence in ' + id);
    }
    return { id, pages, question, expected, site, cue };
  });
}

/** Literal case-insensitive grep over words from the query, without fixture labels. */
export function grepContext(item) {
  const terms = [item.site, ...item.cue.split(/\s+/u).filter((w) => w.length >= 5)];
  return item.pages.flatMap((page) => page.split('\n')).filter((line) =>
    terms.some((term) => line.toLowerCase().includes(term.toLowerCase()))).join('\n');
}

const notes = ['Мастер принял журнал и сверил цветные отметки с ведомостью смены.',
  'Дежурный передал образцы на соседний стол и пересчитал свободные ячейки.',
  'После осмотра детали вернули в ящик, а карточки разложили в порядке поступления.',
  'Утром контролёр поставил дату на полях и направил копию в отдел измерений.',
  'В конце смены оператор сравнил отметки с чертежом и закрыл рабочую ведомость.'];
const depots = ['Лира', 'Овал', 'Луч'];
const aggregateFields = ['count', 'sum', 'quote'];
export const aggregateSchema = strictObject({ count: { type: ['integer', 'null'] },
  sum: { type: ['integer', 'null'] }, quote: { type: ['string', 'null'] } });
export function aggregateCases() {
  return Array.from({ length: 6 }, (_, k) => {
    const id = `book-${k + 1}`, depot = depots[k % 3];
    const catalog = Array.from({ length: 12 }, (__, j) => ({ sku: `M${110 + j}`, depot: depots[(j + k) % 3] }));
    const records = Array.from({ length: 24 }, (__, j) => ({ sku: catalog[number(id + '/sku/' + j, 12)].sku,
      units: 2 + number(id + '/qty/' + j, 97) }));
    const receipts = Array.from({ length: 3 }, (__, j) => ({
      key: `Акт-${k * 10 + j + 40}`,
      quote: `В ведомость внесли партию № ${100 + number(id + '/batch/' + j, 800)}. `
        + Array.from({ length: 4 }, (___, n) => notes[(j + k + 2 * n) % notes.length]).join(' '),
    }));
    const target = receipts[(k + 1) % receipts.length];
    const match = records.filter((r) => catalog.find((sku) => sku.sku === r.sku).depot === depot);
    const pages = [catalog.map((r) => r.sku + ' | ' + r.depot).join('\n'),
      ...[0, 12].map((start) => records.slice(start, start + 12).map((r, j) =>
        `Накладная ${start + j + 1} | ${r.sku} | ${r.units} шт.`).join('\n')),
      ...receipts.map((r) => r.key + '\n' + r.quote)];
    return { id, pages, question: `По каталогу сопоставь артикулы со складом «${depot}». Посчитай все накладные этого склада (count) и суммарное количество штук (sum). Дословно перепиши весь абзац из «${target.key}» (quote), без заголовка. Для отсутствующих сведений верни null.`,
      expected: { count: match.length, sum: match.reduce((s, r) => s + r.units, 0), quote: target.quote } };
  });
}

function editDistance(reference, candidate) {
  const target = [...reference], actual = [...candidate];
  let previous = Array.from({ length: target.length + 1 }, (_, i) => i);
  for (let j = 0; j < actual.length; j++) {
    const next = [j + 1];
    for (let i = 0; i < target.length; i++) next.push(Math.min(previous[i + 1] + 1,
      next[i] + 1, previous[i] + Number(target[i] !== actual[j])));
    previous = next;
  }
  return previous[target.length];
}

export function gradeAggregate(value, item) {
  const valid = keysAre(value, aggregateFields) && [value.count, value.sum].every((n) => n === null || Number.isSafeInteger(n))
    && (value.quote === null || typeof value.quote === 'string');
  const quote = valid ? value.quote ?? '' : '';
  const edits = editDistance(item.expected.quote, quote);
  const missing = valid ? aggregateFields.filter((k) => value[k] === null || (k === 'quote' && !quote.trim())).length : 0;
  return { valid, exact: valid && aggregateFields.every((k) => value[k] === item.expected[k]),
    answerable: true, abstained: missing > 0, abstained_any: missing > 0, abstained_all: missing === aggregateFields.length,
    count_correct: valid && value.count === item.expected.count, sum_correct: valid && value.sum === item.expected.sum,
    quote_edits: edits, quote_chars: [...item.expected.quote].length, cer: edits / [...item.expected.quote].length };
}

export const fileMime = { csv: 'text/csv', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  txt: 'text/plain', html: 'text/html' };
export const fileSchema = strictObject({ count: { type: 'integer' }, sum: { type: 'integer' } });
export function tableCases() {
  return Array.from({ length: 8 }, (_, i) => {
    const id = `ledger-${i + 1}`, depot = depots[i % 3];
    const rows = Array.from({ length: 21 }, (__, j) => [`Р-${i + 1}-${101 + j}`,
      depots[number(id + '/depot/' + j, 3)], number(id + '/qty/' + j, 79) + 1]);
    const match = rows.filter((r) => r[1] === depot);
    return { id, rows: [['Партия', 'Склад', 'Количество'], ...rows], question:
      `Сколько партий у склада «${depot}» (count) и сколько единиц они содержат всего (sum)?`,
    expected: { count: match.length, sum: match.reduce((s, r) => s + r[2], 0) } };
  });
}

export function tableContent(rows, ext) {
  if (ext === 'xlsx') return fixtureBytes('xlsx', rows);
  if (ext === 'html') return Buffer.from('<!doctype html><meta charset="utf-8"><table>'
    + rows.map((r) => '<tr>' + r.map((c) => '<td>' + c + '</td>').join('') + '</tr>').join('\n') + '</table>');
  if (!['csv', 'txt'].includes(ext)) throw new Error('Unknown file representation');
  return Buffer.from(rows.map((r) => r.join(ext === 'csv' ? ',' : '\t')).join('\r\n'));
}
