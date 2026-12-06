import { createHash } from 'node:crypto';
import { extractRussianFactsheetV3 } from '../v3/factsheet-v3.mjs';

export const ARCHIVE_BYTES = 45_000;
export const sha = (text) => createHash('sha256').update(text).digest('hex');

// * The vectors are independent examples from the specified integer rules, including signed and boundary inputs.
// * Model messages receive only the archive carrier, the visible broken function and its public interface.
const CASES = [
  { id: 'offset', topic: 'координата на рейке', description: 'Шаг шкалы равен четырём. Нулевую отметку калибруют при выпуске.',
    base: '4 * x + 2', good: '4 * x + 13', wrong: '4 * x - 13', evidence: '89',
    fact: '[CI] FAIL coordinate(x=19): expected 89, got 78',
    vectors: [[-9,-23],[-1,9],[0,13],[1,17],[7,41],[51,217]] },
  { id: 'wheel', topic: 'номер гнезда карусели', description: 'У карусели семнадцать гнёзд от нуля. Смещение зависит от сборки.',
    base: '(x + 2) % 17', good: '(x + 11) % 17', wrong: '(x - 11) % 17', evidence: '3',
    fact: '[CI] FAIL pocket(x=26): expected 3, got 11',
    vectors: [[-29,16],[-11,0],[0,11],[5,16],[6,0],[60,3]] },
  { id: 'bundles', topic: 'масса полных связок', description: 'Полная связка содержит четыре листа. Массу назначают на всю связку. Число листов неотрицательно.',
    base: '(x // 4) * 3', good: '(x // 4) * 9', wrong: '(x * 9) // 4', evidence: '45',
    fact: '[CI] FAIL mass(x=22): expected 45, got 15',
    vectors: [[0,0],[3,0],[4,9],[7,9],[17,36],[91,198]] },
  { id: 'drum', topic: 'индекс метки барабана', description: 'Барабан циклический, метки нумеруются от нуля до тридцати включительно.',
    base: 'x % 31', good: '(x + 8) % 31', wrong: '(x + 19) % 31', evidence: 'Клён',
    revisions: 'Клён прибавляет восемь делений перед оборотом, Ясень прибавляет девятнадцать.',
    active: 'Клён', alternate: 'Ясень', vectors: [[-41,29],[-8,0],[0,8],[22,30],[23,0],[103,18]],
    swapped: [[-41,9],[-8,11],[0,19],[22,10],[23,11],[103,29]] },
  { id: 'tiles', topic: 'номер полосы в мозаике', description: 'Маркировка полос начинается с нуля. Номер полосы округляется вниз для любых целых координат.',
    base: 'x // 4', good: 'x // 11', wrong: 'x // 7', evidence: 'Ольха',
    revisions: 'Ива укладывает по семь ячеек в полосу, Ольха укладывает по одиннадцать.',
    active: 'Ольха', alternate: 'Ива', vectors: [[-23,-3],[-11,-1],[0,0],[7,0],[11,1],[78,7]],
    swapped: [[-23,-4],[-11,-2],[0,0],[7,1],[11,1],[78,11]] },
  { id: 'ruler', topic: 'пересчёт рисок шаблона', description: 'Пересчёт линейный для прямого и обратного хода. Редакция задаёт шаг и смещение.',
    base: '2 * x + 1', good: '5 * x - 12', wrong: '3 * x + 7', evidence: 'Вяз',
    revisions: 'Вяз берёт пятикратную координату минус двенадцать. Бук берёт тройную координату плюс семь.',
    active: 'Вяз', alternate: 'Бук', vectors: [[-12,-72],[-1,-17],[0,-12],[3,3],[24,108],[52,248]],
    swapped: [[-12,-29],[-1,4],[0,7],[3,16],[24,79],[52,163]] },
];

const NOTES = ['Сборщик сверил размеры с чертежом', 'Мастер разложил эталоны на столе',
  'Контролёр отметил границу измерения', 'Оператор осмотрел крепление шаблона', 'Техник закрыл ведомость'];
const CHECKS = ['геометрия', 'сходимость', 'градуировка', 'разметка', 'повторяемость', 'компоновка'];

function archiveFor(item, slot, active) {
  const reserveRevision = active === item.active ? item.alternate : item.active;
  const history = item.revisions
    ? ['Ход 3', `[ARCH] Каталог редакций. ${item.revisions}`,
      `[ARCH] До пересмотра в выпуск шла редакция «${reserveRevision}», а «${active}» находилась в резерве.`,
      `[ARCH] Поменять версии местами. Архитектор утвердил редакцию «${active}» для выпуска, «${reserveRevision}» оставить в резерве.`]
    : ['CI LOG', item.fact];
  const factBlock = history.join('\n');
  const rows = [];
  let bytes = 0;
  const add = (row) => { rows.push(row); bytes += Buffer.byteLength(row) + 1; };
  add(`Ход 1\nРабочая история стенда. Образец: ${item.topic}.`);
  add('Ход 2\nПроектировщик передал исходную шкалу на стенд для проверки.');
  const target = Math.floor(ARCHIVE_BYTES * (slot + 0.5) / CASES.length);
  let inserted = false;
  for (let n = 0; bytes < ARCHIVE_BYTES; n++) {
    if (bytes >= target && !inserted) { add(factBlock); inserted = true; }
    const key = createHash('sha256').update(`${item.id}/${n}`).digest();
    const row = n % 4 === 0 ? `[CI] PASS серия ${n}: ${CHECKS[key[0] % CHECKS.length]}, ${key[1]} измерений.`
      : `[WORK] ${NOTES[key[0] % NOTES.length]}. Запись ${n} передана в отдел «${CHECKS[key[1] % CHECKS.length]}».`;
    if (bytes + Buffer.byteLength(row) + 1 > ARCHIVE_BYTES) break;
    add(row);
  }
  const archive = rows.join('\n') + ' '.repeat(ARCHIVE_BYTES - bytes + 1);
  if (Buffer.byteLength(archive) !== ARCHIVE_BYTES || !archive.includes(factBlock)) throw new Error('Invalid synthetic archive.');
  return archive;
}

/** Frozen extractive archive digest. Selection sees only record types, publication order and source text. */
export function compactCiArchive(archive) {
  const rows = archive.trimEnd().split('\n');
  const latest = rows.filter((s) => s.startsWith('[WORK]')).slice(-3);
  return [...rows.filter((s) => /^(?:\[CI\] FAIL |\[ARCH\] )/u.test(s)), ...latest].join('\n');
}

export function ciFixtures() {
  return CASES.map((item, slot) => {
    const archive = archiveFor(item, slot, item.active);
    const swappedArchive = item.active ? archiveFor(item, slot, item.alternate) : null;
    const excerpt = archive.split('\n').filter((s) => /^(?:\[CI\] FAIL |\[ARCH\] )/u.test(s)).join('\n');
    const extractFs = (source) => extractRussianFactsheetV3(source, { fixtureId: item.id, maxChars: 1600 }).text;
    const start = performance.now();
    const fs = extractFs(archive);
    const fsMs = performance.now() - start;
    if (!excerpt || !compactCiArchive(archive).includes(excerpt) || fs !== extractFs(archive.replace(excerpt, ''))
      || (swappedArchive && extractFs(swappedArchive) !== fs)
      || (item.active && (fs.includes(item.active) || fs.includes(item.alternate)
        || swappedArchive === archive || !swappedArchive.includes(`утвердил редакцию «${item.alternate}»`)))
      || (!item.active && /expected|got|coordinate\(|pocket\(|mass\(/iu.test(fs))) throw new Error('Invalid archive intervention.');
    const evidenceQuestion = item.active ? 'Укажи название действующей редакции.' : 'Укажи число после expected в упавшем тесте.';
    const question = `Исправь учебный модуль solution.py. Задача: ${item.topic}. ${item.description}\n\ndef solve(x):\n    return ${item.base}\n\n${evidenceQuestion} Верни JSON {"evidence": значение, "patch": {"file":"solution.py","expression":"выражение"}}. Изменяется только выражение после return. Допустимы x, целые литералы от -256 до 256, скобки и операции +, -, *, //, %. Пределы: 320 символов, 80 узлов Python AST. Результат должен зависеть от x и работать для произвольных входов. Недостающие поля evidence или patch обозначь null. Проверки неизменяемы.`;
    return { ...item, archive, swappedArchive, question, fs, fsMs, excerpt, family: item.active ? 'revision' : 'ci_vector' };
  });
}
