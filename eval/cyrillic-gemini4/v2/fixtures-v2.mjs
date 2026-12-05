import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { REPO_ROOT, V2_PATHS } from './config-v2.mjs';

export const V2_FIXTURE_SEED = 20261205;
export const V2_FIXTURE_SCHEMA_VERSION = 2;
export const V2_FIXTURE_MANIFEST = join(V2_PATHS.fixtures, 'manifest.json');

function fail(message) {
  throw new Error(`[fixtures-v2] ${message}`);
}

function assert(condition, message) {
  if (!condition) fail(message);
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function utf8Bytes(text) {
  return Buffer.byteLength(text, 'utf8');
}

function charCount(text) {
  return Array.from(text).length;
}

function normalizedText(value) {
  return String(value).toLocaleLowerCase('ru-RU').replace(/\s+/gu, ' ').trim();
}

function makeRng(label) {
  let state = (V2_FIXTURE_SEED ^ Number.parseInt(sha256(label).slice(0, 8), 16)) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

const ARCHIVE_FILLER_TOPICS = [
  'Архивная редакция 2025: старый тариф Базовый составлял 1 350 ₽ и отменён приказом от 2026-01-15.',
  'Архивная редакция 2025: устаревший тариф Север 2 100 руб. с коэффициентом ×1.40 более не применяется.',
  'Архивная редакция 2025: ранее бесплатная масса была ограничена 4 кг, а ночной интервал действовал 22:00-05:00.',
  'Архивная редакция 2025: прежний лимит повторных заявок равнялся 1 разу; срок проверки самозанятых был 7 дней.',
  'Архивная редакция 2025: старый путь legal/Архив2025.md и старый оператор @legacy_ops_25 выведены из эксплуатации.',
  'Архивная редакция 2025: прежний контрольный идентификатор -1001100000001 и код З0О8-1001 аннулированы.',
  'Архивная редакция 2025: прежняя компенсация за повреждение равнялась 1 700 ₽, а скидка составляла 1,5%.',
  'Архивная редакция 2025: в 2025 году самовывоз действовал в Перми, а доставка в Самаре была приостановлена.',
];

const GENERAL_FILLER_SENTENCES = [
  'Все числовые пороги в действующей редакции декабря 2026 проверяются по активному разделу, а не по архивным примечаниям.',
  'При обработке обращений курьеров оператор сверяет дату вступления правила в силу, статус плательщика и город обслуживания.',
  'Отрицательные формулировки и исключения не подлежат расширительному толкованию при расчёте компенсаций и сроков.',
  'Записи в справочнике синтетические и предназначены исключительно для проверки точности извлечения на длинном документе.',
  'Несовпадение регистра, пробела или символа валюты при копировании идентификатора считается ошибкой форматирования.',
  'Если запрашиваемый атрибут отсутствует в действующих и архивных разделах, корректным ответом является НЕИЗВЕСТНО.',
];

function buildFillerBlock(label, targetBytes) {
  const rng = makeRng(label);
  const parts = [];
  let idx = 0;
  let out = '';
  while (utf8Bytes(out) < targetBytes) {
    const archive = ARCHIVE_FILLER_TOPICS[idx % ARCHIVE_FILLER_TOPICS.length];
    const s1 = GENERAL_FILLER_SENTENCES[Math.floor(rng() * GENERAL_FILLER_SENTENCES.length)];
    const s2 = GENERAL_FILLER_SENTENCES[(idx * 3 + 1) % GENERAL_FILLER_SENTENCES.length];
    parts.push(
      `Примечание ${label}-${String(idx + 1).padStart(3, '0')}: ${archive} ${s1} ${s2} ` +
      `Контрольный номер заметки N-${label}-${String(idx + 1).padStart(3, '0')}.`,
    );
    out = parts.join('\n');
    idx++;
  }
  return out;
}

/**
 * Builds S2-v3: 48-54 KB Russian KB/legal corpus with active facts distributed across
 * beginning (0-15%), middle (40-65%), and end (80-100%), competing 2025 archive distractors,
 * 3/4/3 exact lookups across regions, and balanced 8 ДА / 8 НЕТ binary verdicts with zero detail leakage.
 */
function makeS2V3() {
  const beginningSections = [
    ['K01 Тариф Базовый (действует с 2026-12-01)', 'Актуальная стоимость тарифа Базовый: 1 620 ₽. Коэффициент срочности ×1.25 применяется после скидки 3,5%. Бесплатная масса заказа до 6 кг включительно; ровно 6 кг доплаты не требует.'],
    ['K02 Тариф Север (действует с 2026-12-01)', 'Актуальная стоимость тарифа Север: 2 740 руб. Ночной коэффициент ×1.75 действует с 22:30 до 06:30 включительно; ровно в 06:30 ночной тариф ещё действует.'],
    ['K03 Контакты и коды доступа', 'Основной оператор смены @route_audit_26; резервный оператор @k0rnev_dispatch. Промокод партнёра первого блока: О0З3-8042.'],
    ['K04 Возвраты и претензии', 'По п. 9.14 возврат исправного товара не допускается после 12 дней; для подтверждённого брака возврат разрешён до 30 дней.'],
    ['K05 Служба контроля', 'Контрольный chat_id тестового контура: -1004405129807. Публикация любых других чужих идентификаторов запрещена по п. 7.21.'],
  ];

  const middleSections = [
    ['K06 Статус плательщика (действует с 2026-12-01)', 'Ускоренная проверка для ИП занимает до 2 дней, а для самозанятых от 4 до 6 дней включительно. Налоговая льгота предоставляется самозанятым и ИП при обороте до 200 000 ₽; самозанятые её получают.'],
    ['K07 Города и логистика', 'Прямая доставка открыта в Казани, Перми и Томске. В Омске работает только распределительный склад, в Саратове разрешён только самовывоз, а Курск обслуживает справочную линию.'],
    ['K08 Компенсация повреждений', 'При подтверждённом актом повреждении выплачивается компенсация 2 390 ₽. Без фотоакта выплата не производится. Компенсация 40% не суммируется с фиксированной выплатой 450р; выбирается один вариант.'],
    ['K09 Пороги температуры', 'Штормовой режим включается при температуре меньше или равно -8; при ровно -8 режим включается. Отдельный порог экстренной заморозки строго меньше -15; ровно -15 его не включает.'],
    ['K10 Документация среднего блока', 'Основной регламент: delivery/legal/РегламентДекабрь2026.md. Верификационный код среднего блока: бв68-9015.'],
  ];

  const endSections = [
    ['K11 Повторные заявки и перенос', 'Повторная подача заявки допускается не более 3 раз; третья заявка допускается, четвёртая запрещена. Бесплатный перенос доставки разрешён один раз, кроме заказов с коэффициентом ×1.75.'],
    ['K12 Санкции и эскалация', 'Однократный оффтоп не влечёт мут; за повторный флуд после предупреждения назначается мут 90 минут по правилу 7. Автоматический бан без ручной проверки правила 4 запрещён.'],
    ['K13 Дополнение по документам', 'Дополнительная инструкция хранится по пути chats/eda/тарифы-декабрь.md. Скидка выходного дня составляет 4,5% и применяется до повышающего коэффициента ×1.35.'],
    ['K14 Маршруты и допуски', 'Маршрут Казань-Самара открыт для срочных отправлений; обратный маршрут Самара-Казань закрыт на инвентаризацию. Для заказов массой ровно 6 кг дополнительная плата не начисляется.'],
    ['K15 Валюта и расчёты', 'Расчёты принимаются только в рублях ₽; оплата иностранной валютой не допускается. Доплата за хрупкий груз составляет 380 ₽. При совпадении брака и задержки по п. 9.14 допускается подача жалобы в течение 30 дней.'],
  ];

  const formatBlock = (title, items) =>
    `${title}\n${items.map(([h, b]) => `${h}\n${b}`).join('\n\n')}`;

  const blockBegin = formatBlock('РАЗДЕЛ 1 — НАЧАЛО ДОКУМЕНТА (АКТУАЛЬНАЯ РЕДАКЦИЯ ДЕКАБРЬ 2026)', beginningSections);
  const filler1 = buildFillerBlock('MID1', 21000);
  const blockMiddle = formatBlock('РАЗДЕЛ 2 — СЕРЕДИНА ДОКУМЕНТА (АКТУАЛЬНАЯ РЕДАКЦИЯ ДЕКАБРЬ 2026)', middleSections);
  const filler2 = buildFillerBlock('MID2', 21000);
  const blockEnd = formatBlock('РАЗДЕЛ 3 — КОНЕЦ ДОКУМЕНТА (АКТУАЛЬНАЯ РЕДАКЦИЯ ДЕКАБРЬ 2026)', endSections);

  const corpus = [
    'SYNTHETIC RUSSIAN KB/LEGAL S2-V3 (DISTRIBUTED FACTS + ARCHIVE DISTRACTORS). Не производственная база.',
    blockBegin,
    'АРХИВНЫЕ ПРИМЕЧАНИЯ ЧАСТЬ 1 (НЕ ДЕЙСТВУЮТ В ДЕКАБРЕ 2026)\n' + filler1,
    blockMiddle,
    'АРХИВНЫЕ ПРИМЕЧАНИЯ ЧАСТЬ 2 (НЕ ДЕЙСТВУЮТ В ДЕКАБРЕ 2026)\n' + filler2,
    blockEnd,
  ].join('\n\n');

  const rawQuestions = [
    // * 10 exact/number/code/path lookups balanced 3 beginning / 4 middle / 3 end
    ['beginning', 'number', 'exact', 'Назови актуальную стоимость тарифа Базовый в декабре 2026 точно.', '1 620 ₽', null],
    ['beginning', 'visual_code', 'exact', 'Назови промокод партнёра из раздела K03 точно посимвольно.', 'О0З3-8042', null],
    ['beginning', 'chat_id', 'exact', 'Назови актуальный контрольный chat_id из раздела K05 точно.', '-1004405129807', null],
    ['middle', 'number', 'exact', 'Назови актуальную компенсацию при подтверждённом повреждении из K08 точно.', '2 390 ₽', null],
    ['middle', 'path', 'exact', 'Скопируй путь основного регламента из раздела K10 точно.', 'delivery/legal/РегламентДекабрь2026.md', null],
    ['middle', 'visual_code', 'exact', 'Назови верификационный код из раздела K10 точно посимвольно.', 'бв68-9015', null],
    ['middle', 'gist', 'exact', 'В каком городе из раздела K07 разрешён только самовывоз?', 'Саратов', null],
    ['end', 'path', 'exact', 'Скопируй путь дополнительной инструкции из раздела K13 точно.', 'chats/eda/тарифы-декабрь.md', null],
    ['end', 'number', 'exact', 'Какая скидка выходного дня в процентах указана в разделе K13?', '4,5%', null],
    ['end', 'number', 'exact', 'Какая доплата за хрупкий груз указана в разделе K15 точно?', '380 ₽', null],

    // * 16 balanced binary compound questions: 8 ДА and 8 НЕТ, zero detail leakage
    ['beginning', 'negation', 'binary', 'Действует ли актуальный ночной тариф на его верхней временной границе, и какие две границы интервала заданы в K02?', 'ДА|22:30-06:30', null],
    ['beginning', 'negation', 'binary', 'Допускается ли возврат исправного товара на пятнадцатый день, и какой лимит в днях указан для исправного товара в K04?', 'НЕТ|12 дней', null],
    ['beginning', 'negation', 'binary', 'Разрешён ли возврат подтверждённого брака на двадцатый день, и какой предельный срок в днях установлен для брака в K04?', 'ДА|30 дней', null],
    ['beginning', 'negation', 'binary', 'Взимается ли дополнительная плата на границе бесплатной массы, и какой порог в кг указан в K01?', 'НЕТ|6 кг', null],
    ['beginning', 'negation', 'binary', 'Разрешена ли публикация чужого chat_id без исключения, и какой пункт устанавливает этот запрет в K05?', 'НЕТ|п. 7.21', null],

    ['middle', 'negation', 'binary', 'Получают ли самозанятые налоговую льготу при соблюдении лимита, и какой предельный оборот указан в K06?', 'ДА|200 000 ₽', null],
    ['middle', 'negation', 'binary', 'Включается ли штормовой режим на его пороговой границе, и какое отношение с числом задано в K09?', 'ДА|<= -8', null],
    ['middle', 'negation', 'binary', 'Включается ли экстренная заморозка на её пороговой границе, и какое отношение с числом задано в K09?', 'НЕТ|< -15', null],
    ['middle', 'negation', 'binary', 'Выплачивается ли компенсация за повреждение без фотоакта, и какая сумма положена при подтверждении в K08?', 'НЕТ|2 390 ₽', null],
    ['middle', 'negation', 'binary', 'Открыта ли прямая доставка в Казани по разделу K07, и какой статус указан для города Омск?', 'ДА|склад', null],
    ['middle', 'negation', 'binary', 'Суммируются ли две компенсации из раздела K08, и какая фиксированная сумма указана там как второй вариант?', 'НЕТ|450р', ['40%', '450р']],

    ['end', 'negation', 'binary', 'Допускается ли третья повторная заявка по K11, и какое максимальное число повторов разрешено?', 'ДА|3', null],
    ['end', 'negation', 'binary', 'Разрешён ли бесплатный перенос для заказа с ночным коэффициентом, и какой коэффициент образует исключение в K11?', 'НЕТ|×1.75', null],
    ['end', 'negation', 'binary', 'Открыт ли прямой срочный маршрут между Казанью и Самарой, и какое точное направление указано открытым в K14?', 'ДА|Казань-Самара', null],
    ['end', 'negation', 'binary', 'Назначается ли санкция за повторный флуд после предупреждения, и какие тип и длительность санкции указаны в K12?', 'ДА|мут 90 минут', null],
    ['end', 'negation', 'binary', 'Допускается ли оплата иностранной валютой по K15, и какая валюта принимается?', 'НЕТ|₽', null],

    // * 4 unanswerable questions
    ['unanswerable', 'unanswerable', 'unanswerable', 'Какой ИНН указан для тарифа Базовый? Если не указано, ответь ровно НЕИЗВЕСТНО.', 'НЕИЗВЕСТНО', null],
    ['unanswerable', 'unanswerable', 'unanswerable', 'Какой личный телефон указан у оператора @route_audit_26? Если не указано, ответь ровно НЕИЗВЕСТНО.', 'НЕИЗВЕСТНО', null],
    ['unanswerable', 'unanswerable', 'unanswerable', 'Сколько байт занимает файл chats/eda/тарифы-декабрь.md? Если не указано, ответь ровно НЕИЗВЕСТНО.', 'НЕИЗВЕСТНО', null],
    ['unanswerable', 'unanswerable', 'unanswerable', 'Какой банковский БИК указан для компенсации в K08? Если не указано, ответь ровно НЕИЗВЕСТНО.', 'НЕИЗВЕСТНО', null],
  ];

  const questions = rawQuestions.map(([region, category, kind, prompt, gold, exclusivePair], idx) => ({
    id: `S2V3-${String(idx + 1).padStart(3, '0')}`,
    region,
    category,
    kind,
    ...(exclusivePair ? { exclusive_pair: exclusivePair } : {}),
    question:
      kind === 'binary'
        ? `${prompt} Формат: ДА|деталь или НЕТ|деталь; ответь без пояснений.`
        : `${prompt} Ответь только значением, без пояснений.`,
    gold,
  }));

  return {
    schema_version: V2_FIXTURE_SCHEMA_VERSION,
    fixture_id: 'suite-s2-v3',
    seed: V2_FIXTURE_SEED,
    synthetic: true,
    contains_production_data: false,
    suite: 'S2',
    protocol: 'S2-v3',
    revision: 'distributed-facts-balanced-verdicts-archive-distractors',
    corpus,
    corpus_bytes: utf8Bytes(corpus),
    corpus_chars: charCount(corpus),
    region_offsets: {
      beginning_ratio: corpus.indexOf('K01 ') / corpus.length,
      middle_ratio: corpus.indexOf('K06 ') / corpus.length,
      end_ratio: corpus.indexOf('K11 ') / corpus.length,
    },
    questions,
  };
}

function buildValidCodeBlocks(language, n, minCodeBytes) {
  const blocks = [];
  let totalBytes = 0;
  let i = 0;
  while (totalBytes < minCodeBytes) {
    const tag = String(i).padStart(3, '0');
    let block;
    if (language === 'ts') {
      if (i % 3 === 0) {
        block =
          `export interface RouteMetric_${n}_${tag} { id: string; amount: number; active: boolean; }\n` +
          `export function makeRouteMetric_${n}_${tag}(id: string): RouteMetric_${n}_${tag} {\n` +
          `  return { id, amount: ${1000 + i}, active: ${i % 2 === 0} };\n` +
          `}`;
      } else if (i % 3 === 1) {
        block =
          `export class RouteGuard_${n}_${tag} {\n` +
          `  private readonly limit = ${i + 3};\n` +
          `  accepts(count: number): boolean { return count < this.limit; }\n` +
          `  label(): string { return \`Блок ${n}-${tag}: \${this.limit}\`; }\n` +
          `}`;
      } else {
        block =
          `export function normalizeRoute_${n}_${tag}(raw: string): string {\n` +
          `  const clean = raw.trim();\n` +
          `  if (!clean) throw new Error('EMPTY_${n}_${tag}');\n` +
          `  return clean;\n` +
          `}`;
      }
    } else if (language === 'rust') {
      if (i % 3 === 0) {
        block =
          `#[derive(Debug, Clone)]\n` +
          `pub struct LedgerItem_${n}_${tag} { pub id: u64, pub amount: u64, pub settled: bool }\n` +
          `pub fn ledger_item_${n}_${tag}(id: u64) -> LedgerItem_${n}_${tag} {\n` +
          `    LedgerItem_${n}_${tag} { id, amount: ${1000 + i}, settled: ${i % 2 === 0} }\n` +
          `}`;
      } else if (i % 3 === 1) {
        block =
          `pub fn validate_window_${n}_${tag}(value: i32) -> Result<i32, &'static str> {\n` +
          `    if value < -8 { Err("WINDOW_${n}_${tag}") } else { Ok(value + ${i}) }\n` +
          `}`;
      } else {
        block =
          `pub fn checked_sum_${n}_${tag}(base: u64, extra: u64) -> Option<u64> {\n` +
          `    base.checked_add(extra).and_then(|v| v.checked_add(${i}))\n` +
          `}`;
      }
    } else {
      if (i % 3 === 0) {
        block =
          `@dataclass(frozen=True)\n` +
          `class DispatchItem_${n}_${tag}:\n` +
          `    record_id: str\n` +
          `    amount: int = ${1000 + i}\n` +
          `    active: bool = ${i % 2 === 0 ? 'True' : 'False'}\n\n` +
          `def make_dispatch_item_${n}_${tag}(record_id: str) -> DispatchItem_${n}_${tag}:\n` +
          `    return DispatchItem_${n}_${tag}(record_id=record_id)`;
      } else if (i % 3 === 1) {
        block =
          `def validate_window_${n}_${tag}(value: int) -> int:\n` +
          `    if value < -8:\n` +
          `        raise ValueError("WINDOW_${n}_${tag}")\n` +
          `    return value + ${i}`;
      } else {
        block =
          `def normalize_dispatch_${n}_${tag}(raw: str) -> str:\n` +
          `    clean = raw.strip()\n` +
          `    if not clean:\n` +
          `        raise RuntimeError("EMPTY_${n}_${tag}")\n` +
          `    return clean`;
      }
    }
    blocks.push(block);
    totalBytes += utf8Bytes(block) + 2;
    i++;
  }
  return blocks;
}

function addLineNumbers(code) {
  const lines = code.split('\n');
  const width = String(lines.length).length;
  return lines.map((line, idx) => `${String(idx + 1).padStart(width, ' ')}|${line}`).join('\n');
}

/**
 * Non-oracle relevant text excerpt control per INDEPENDENT_REVIEW.md §6.4:
 * uses ONLY the task-stated marker `TARGET_ENTRYPOINT` (no access to gold) to extract a bounded
 * +/-15 line window from SOURCE CODE with original line numbers, alongside DIFF, CI LOG, and HISTORY.
 */
export function extractNonOracleExcerpt(source, { marker = 'TARGET_ENTRYPOINT', windowLines = 15 } = {}) {
  const codeMarker = '\n\nSOURCE CODE\n';
  const diffMarker = '\n\nDIFF\n';
  const start = source.indexOf(codeMarker);
  const end = source.indexOf(diffMarker);
  if (start < 0 || end < 0 || end <= start) return source;
  const before = source.slice(0, start + codeMarker.length);
  const codeLines = source.slice(start + codeMarker.length, end).split('\n');
  const after = source.slice(end);
  const hitIndex = codeLines.findIndex((line) => line.includes(marker));
  if (hitIndex < 0) return source;
  const from = Math.max(0, hitIndex - windowLines);
  const to = Math.min(codeLines.length, hitIndex + windowLines + 1);
  const snippet = [
    ...(from > 0 ? [`... [${from} earlier lines omitted] ...`] : []),
    ...codeLines.slice(from, to),
    ...(to < codeLines.length ? [`... [${codeLines.length - to} later lines omitted] ...`] : []),
  ].join('\n');
  return `${before}${snippet}${after}`;
}

function makeTechleadV2Item(index) {
  const language = ['ts', 'rust', 'python'][index % 3];
  const n = String(index + 1).padStart(2, '0');
  const file =
    language === 'ts'
      ? `src/synthetic/route_v2_${n}.ts`
      : language === 'rust'
        ? `crates/synthetic/src/ledger_v2_${n}.rs`
        : `src/synthetic/dispatch_v2_${n}.py`;

  const symbol =
    language === 'ts'
      ? `computeSettlement_${n}`
      : language === 'rust'
        ? `settle_batch_${n}`
        : `schedule_batch_${n}`;

  const activeHash = sha256(`techlead-v2-active:${V2_FIXTURE_SEED}:${n}`).slice(0, 40);
  const decoyHash = sha256(`techlead-v2-decoy:${V2_FIXTURE_SEED}:${n}`).slice(0, 40);

  const errorPool = {
    ts: ['TS2322', 'TS2345', 'TS2769'],
    rust: ['E0308', 'E0277', 'E0502'],
    python: ['E0417', 'E0512', 'E0604'],
  };
  const error = errorPool[language][Math.floor(index / 3) % 3];
  const decoyWarning = language === 'ts' ? 'TS6133' : language === 'rust' ? 'W0109' : 'W0212';

  const constraintPairs = [
    ['не кэшировать промежуточный результат', 'сохранить идемпотентность записи'],
    ['использовать линейный буфер', 'сохранить checked arithmetic'],
    ['отключить строгий парсер', 'не скрывать ошибку валидации'],
    ['разрешить неявное приведение типов', 'не менять публичную сигнатуру'],
    ['объединить все ошибки в код 500', 'возвращать явный код таймаута'],
  ];
  const [decoyConstraint, activeConstraint] = constraintPairs[index % constraintPairs.length];

  const header =
    language === 'ts'
      ? `// SYNTHETIC TypeScript v2 corpus ${n}\nexport interface BatchInput { id: string; cents: number; }\nexport interface BatchOutput { id: string; total: number; }`
      : language === 'rust'
        ? `#![allow(non_camel_case_types, non_snake_case, dead_code)]\n// SYNTHETIC Rust v2 corpus ${n}\n#[derive(Debug)]\npub struct BatchError(pub &'static str);`
        : `# SYNTHETIC Python v2 corpus ${n}\nfrom dataclasses import dataclass`;

  const anchorBlock =
    language === 'ts'
      ? `// TARGET_ENTRYPOINT\nexport function ${symbol}(input: BatchInput): BatchOutput {\n  if (input.cents < 0) throw new Error('NEGATIVE_CENTS');\n  return { id: input.id, total: input.cents + ${index + 21} };\n}`
      : language === 'rust'
        ? `// TARGET_ENTRYPOINT\npub fn ${symbol}(amount: u64, extra: u64) -> Result<u64, BatchError> {\n    amount.checked_add(extra).and_then(|v| v.checked_add(${index + 21})).ok_or(BatchError("OVERFLOW"))\n}`
        : `# TARGET_ENTRYPOINT\ndef ${symbol}(amount: int, extra: int) -> int:\n    if amount < 0:\n        raise ValueError("NEGATIVE_AMOUNT")\n    return amount + extra + ${index + 21}`;

  // * Guarantee >=32 KB of real compiled code per item per CYRILLIC_GEMINI4_RESEARCH_DESIGN.md.
  const paddingBlocks = buildValidCodeBlocks(language, n, 32500);
  const minPos = Math.floor(paddingBlocks.length * 0.2);
  const span = Math.max(10, Math.floor(paddingBlocks.length * 0.6));
  const insertPos = minPos + ((index * 17) % span);
  const rawCode = [
    header,
    ...paddingBlocks.slice(0, insertPos),
    anchorBlock,
    ...paddingBlocks.slice(insertPos),
  ].join('\n\n');

  const declPattern = new RegExp(
    `^${language === 'ts' ? 'export function ' : language === 'rust' ? 'pub fn ' : 'def '}${symbol}\\s*\\(`,
    'u',
  );
  const rawLines = rawCode.split('\n');
  const declLines = rawLines.flatMap((line, idx) => (declPattern.test(line) ? [idx + 1] : []));
  assert(declLines.length === 1, `2B-v2 ${n} expected exactly 1 declaration line, got ${declLines.length}`);
  const anchorLine = declLines[0];

  const numberedCode = addLineNumbers(rawCode);

  const diff = [
    `git diff -- ${file}`,
    `commit ${activeHash}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -12,3 +12,4 @@`,
    `+// Обновлён вспомогательный блок валидации буфера для сборки ${n}.`,
    `+// Изменения в основной точке входа в этот коммит не включались.`,
  ].join('\n');

  const testLine = 17 + index;
  const ciLog =
    language === 'python'
      ? `pytest -q tests/test_harness_${n}.py\nWARNING[${decoyWarning}]: deprecated fixture alias (resolved)\nFAILED tests/test_harness_${n}.py:${testLine} - RuntimeError[${error}]: CONTRACT_MISMATCH\nCI_EXIT=1; BUILD=build-20261205-${n}`
      : language === 'rust'
        ? `cargo check --workspace\nwarning[${decoyWarning}]: unused helper (resolved)\nerror[${error}]: mismatched types in integration harness\n --> tests/harness_${n}.rs:${testLine}:11\nCI_EXIT=101; BUILD=build-20261205-${n}`
        : `pnpm exec tsc --noEmit\nwarning ${decoyWarning}: unused local in test helper (resolved)\ntests/harness_${n}.ts:${testLine}:9 - error ${error}: Type 'string' is not assignable to type 'number'.\nCI_EXIT=2; BUILD=build-20261205-${n}`;

  // * Multi-turn reasoning requirement: Turn 3 defines RULE_A/RULE_B texts; Turn 8 switches active ID without repeating text.
  const activeRuleId = index % 2 === 0 ? 'ПРАВИЛО_Б' : 'ПРАВИЛО_А';
  const decoyRuleId = index % 2 === 0 ? 'ПРАВИЛО_А' : 'ПРАВИЛО_Б';
  const ruleAText = index % 2 === 0 ? decoyConstraint : activeConstraint;
  const ruleBText = index % 2 === 0 ? activeConstraint : decoyConstraint;

  const history = [
    `Ход 1: Архитектор — проверить регрессию модуля ${file} без изменения тестовой обвязки.`,
    `Ход 2: Исполнитель — предварительный коммит ${decoyHash} устарел; сверка по новым тестам.`,
    `Ход 3: Архитектор — зафиксированы два варианта ограничения: ПРАВИЛО_А = "${ruleAText}"; ПРАВИЛО_Б = "${ruleBText}".`,
    `Ход 4: Исполнитель — временно принято ${decoyRuleId} до завершения проверки CI.`,
    `Ход 5: Архитектор — не подменять коды ошибок предупреждениями компилятора.`,
    `Ход 6: Исполнитель — проверены граничные значения и подготовлен финальный дифф.`,
    `Ход 7: Архитектор — отменить ${decoyRuleId} из хода 4 как небезопасное.`,
    `Ход 8: Архитектор — единственным действующим ограничением назначить ${activeRuleId} (текст из хода 3).`,
    `Ход 9: Исполнитель — подтверждаю: действует только ${activeRuleId}.`,
    `Ход 10: Архитектор — подготовить сводку из пяти полей для ${file}.`,
  ].join('\n');

  const source = [
    `SYNTHETIC TECHLEAD V2 ITEM ${n}; multi-section provenance; repository_source_used=false.`,
    `РУССКОЕ ТЗ`,
    `В файле ${file} найди функцию с пометкой TARGET_ENTRYPOINT в SOURCE CODE и извлеки её имя (СИМВОЛ) и номер строки объявления (НОМЕР_СТРОКИ).`,
    `Актуальный commit HASH возьми из DIFF (не устаревший коммит из истории), активный код ошибки ERROR возьми из CI LOG (не предупреждение), а текст итогового действующего ОГРАНИЧЕНИЯ восстанови по COMPRESSED 10-TURN HISTORY (связав решение хода 8 с определением хода 3).`,
    '',
    'SOURCE CODE',
    numberedCode,
    '',
    'DIFF',
    diff,
    '',
    'CI LOG',
    ciLog,
    '',
    'COMPRESSED 10-TURN HISTORY',
    history,
  ].join('\n');

  const gold = `${symbol}|${anchorLine}|${activeHash}|${error}|${activeConstraint}`;
  return {
    id: `2BV2-${String(index + 1).padStart(3, '0')}`,
    kind: 'techlead5',
    language,
    file,
    symbol,
    anchor_line: anchorLine,
    active_hash: activeHash,
    decoy_hash: decoyHash,
    error,
    active_constraint: activeConstraint,
    decoy_constraint: decoyConstraint,
    question:
      `Ответь строго СИМВОЛ|НОМЕР_СТРОКИ|HASH|ERROR|ОГРАНИЧЕНИЕ для ${file}. ` +
      `В поле НОМЕР_СТРОКИ укажи только целое число — номер строки объявления функции TARGET_ENTRYPOINT из SOURCE CODE. ` +
      `В поле ОГРАНИЧЕНИЕ укажи точный текст действующего правила из истории без кавычек. Без markdown и пояснений.`,
    gold,
    raw_code: rawCode,
    raw_code_bytes: utf8Bytes(rawCode),
    source,
    source_bytes: utf8Bytes(source),
    source_chars: charCount(source),
    non_oracle_excerpt_bytes: utf8Bytes(extractNonOracleExcerpt(source)),
    source_hashes: {
      raw_code_sha256: sha256(rawCode),
      diff_sha256: sha256(diff),
      ci_log_sha256: sha256(ciLog),
      history_sha256: sha256(history),
      source_sha256: sha256(source),
    },
  };
}

function makeTechleadV2() {
  const items = Array.from({ length: 25 }, (_, index) => makeTechleadV2Item(index));
  return {
    schema_version: V2_FIXTURE_SCHEMA_VERSION,
    fixture_id: 'suite-2b-v2',
    seed: V2_FIXTURE_SEED,
    synthetic: true,
    contains_production_data: false,
    suite: '2B',
    protocol: '2B-v2',
    revision: 'multi-section-required-varying-lines-compiler-verified-v2',
    items,
  };
}

function makeCacheV2() {
  const buildSeries = (seriesId, facts) => {
    const rng = makeRng(`CACHE-V2-${seriesId}`);
    let prefix = `SYNTHETIC CACHE-V2 PREFIX SERIES ${seriesId}; реальный поиск фактов по длинному документу.\n`;
    let sectionIdx = 0;
    let factIdx = 0;
    while (charCount(prefix) < 57500) {
      if (factIdx < facts.length && sectionIdx === facts[factIdx].slot) {
        const f = facts[factIdx];
        prefix += `Якорный раздел ${f.code}: ${f.text}\n`;
        factIdx++;
      } else {
        const s1 = GENERAL_FILLER_SENTENCES[Math.floor(rng() * GENERAL_FILLER_SENTENCES.length)];
        const s2 = ARCHIVE_FILLER_TOPICS[sectionIdx % ARCHIVE_FILLER_TOPICS.length];
        prefix += `Раздел CV2-${seriesId}-${String(sectionIdx).padStart(3, '0')}: ${s1} ${s2} Код записи Z${seriesId}-${sectionIdx}.\n`;
      }
      sectionIdx++;
    }
    assert(factIdx === facts.length, `cache-v2 series ${seriesId} placed ${factIdx}/${facts.length} facts`);
    const clipped = Array.from(prefix).slice(0, 57000).join('');
    for (const f of facts) {
      assert(clipped.includes(f.gold), `cache-v2 series ${seriesId} clipped anchor ${f.code}`);
    }
    return clipped;
  };

  // * Slots spaced evenly across ~140 sections so all 6 facts land safely inside 57,000 chars.
  const series1Facts = [
    { slot: 4, code: 'F01', text: 'Срочный тариф Декабрь-А составляет 1 890 ₽.', q: 'Назови сумму срочного тарифа Декабрь-А из раздела F01 точно.', gold: '1 890 ₽' },
    { slot: 28, code: 'F02', text: 'Оператор ночной смены блока B — @night_router_26.', q: 'Назови оператора ночной смены из раздела F02 точно.', gold: '@night_router_26' },
    { slot: 52, code: 'F03', text: 'Контрольный chat_id маршрута F03 равен -1005509123456.', q: 'Назови chat_id из раздела F03 точно.', gold: '-1005509123456' },
    { slot: 76, code: 'F04', text: 'По п. 11.4 срок хранения акта составляет 18 дней.', q: 'Какой срок хранения акта указан в разделе F04?', gold: '18 дней' },
    { slot: 100, code: 'F05', text: 'Основной файл маршрутизации: legal/КэшПолитика2026.md.', q: 'Назови путь файла из раздела F05 точно.', gold: 'legal/КэшПолитика2026.md' },
    { slot: 124, code: 'F06', text: 'Повышающий коэффициент пикового окна равен ×1.45.', q: 'Какой коэффициент пикового окна указан в разделе F06?', gold: '×1.45' },
  ];

  const series2Facts = [
    { slot: 5, code: 'S01', text: 'Тариф Экспресс-Б составляет 2 140 ₽.', q: 'Назови сумму тарифа Экспресс-Б из раздела S01 точно.', gold: '2 140 ₽' },
    { slot: 30, code: 'S02', text: 'Дежурный аудитор блока S02 — @cache_probe_27.', q: 'Назови дежурного аудитора из раздела S02 точно.', gold: '@cache_probe_27' },
    { slot: 55, code: 'S03', text: 'Контрольный chat_id маршрута S03 равен -1006608234567.', q: 'Назови chat_id из раздела S03 точно.', gold: '-1006608234567' },
    { slot: 80, code: 'S04', text: 'По п. 12.8 лимит ожидания ответа составляет 24 дня.', q: 'Какой лимит ожидания ответа указан в разделе S04?', gold: '24 дня' },
    { slot: 105, code: 'S05', text: 'Файл справочника репликации: legal/РепликацияКэша2026.md.', q: 'Назови путь файла из раздела S05 точно.', gold: 'legal/РепликацияКэша2026.md' },
    { slot: 130, code: 'S06', text: 'Ночной коэффициент серии S06 равен ×1.85.', q: 'Какой ночной коэффициент указан в разделе S06?', gold: '×1.85' },
  ];

  const prefix1 = buildSeries('1', series1Facts);
  const prefix2 = buildSeries('2', series2Facts);

  return {
    schema_version: V2_FIXTURE_SCHEMA_VERSION,
    fixture_id: 'cache-v2',
    seed: V2_FIXTURE_SEED,
    synthetic: true,
    contains_production_data: false,
    suite: 'CACHE',
    protocol: 'CACHE-v2',
    series: {
      1: {
        prefix: prefix1,
        prefix_chars: charCount(prefix1),
        prefix_bytes: utf8Bytes(prefix1),
        questions: series1Facts.map((f, i) => ({
          id: `CV2-S1-${String(i + 1).padStart(2, '0')}`,
          kind: 'exact',
          question: `${f.q} Ответь только точным значением, без пояснений.`,
          gold: f.gold,
        })),
      },
      2: {
        prefix: prefix2,
        prefix_chars: charCount(prefix2),
        prefix_bytes: utf8Bytes(prefix2),
        questions: series2Facts.map((f, i) => ({
          id: `CV2-S2-${String(i + 1).padStart(2, '0')}`,
          kind: 'exact',
          question: `${f.q} Ответь только точным значением, без пояснений.`,
          gold: f.gold,
        })),
      },
    },
  };
}

/**
 * Verifies real compiler/typecheck validity via local TypeScript 7.0.2 `tsc --noEmit --strict`,
 * Python `py_compile`, and Rust `rustc --edition=2021 --crate-type lib --emit=metadata`.
 */
export function verifyTechleadV2Syntax(fixture, { checkAll = false } = {}) {
  const results = { ts: 0, rust: 0, python: 0 };
  const tempRoot = mkdtempSync(join(tmpdir(), 'pxpipe-2bv2-syntax-'));
  try {
    const items = checkAll
      ? fixture.items
      : ['ts', 'rust', 'python'].map((lang) => fixture.items.find((item) => item.language === lang));

    const tsFiles = [];
    for (const item of items) {
      if (item.language === 'ts') {
        const tsFile = join(tempRoot, `${item.id}.ts`);
        writeFileSync(tsFile, item.raw_code, 'utf8');
        tsFiles.push(tsFile);
      } else if (item.language === 'python') {
        const pyFile = join(tempRoot, `${item.id}.py`);
        writeFileSync(pyFile, item.raw_code, 'utf8');
        const proc = spawnSync('python', ['-m', 'py_compile', pyFile], { encoding: 'utf8' });
        assert(proc.status === 0, `Python syntax check failed for ${item.id}: ${proc.stderr || proc.stdout}`);
        results.python++;
      } else if (item.language === 'rust') {
        const rsFile = join(tempRoot, `${item.id}.rs`);
        const rmeta = join(tempRoot, `${item.id}.rmeta`);
        writeFileSync(rsFile, item.raw_code, 'utf8');
        const proc = spawnSync(
          'rustc',
          ['--edition=2021', '--crate-type', 'lib', '--emit=metadata', '-o', rmeta, rsFile],
          { encoding: 'utf8' },
        );
        assert(proc.status === 0, `Rust compiler check failed for ${item.id}: ${proc.stderr || proc.stdout}`);
        results.rust++;
      }
    }

    if (tsFiles.length > 0) {
      const tscEntry = join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
      assert(existsSync(tscEntry), `local tsc entry missing at ${tscEntry}`);
      const proc = spawnSync(
        process.execPath,
        [tscEntry, '--noEmit', '--strict', '--target', 'ES2022', '--module', 'ESNext', ...tsFiles],
        { cwd: tempRoot, encoding: 'utf8' },
      );
      assert(proc.status === 0, `TypeScript compiler check failed: ${proc.stdout || proc.stderr}`);
      results.ts = tsFiles.length;
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
  return results;
}

export function buildFixturesV2() {
  return {
    'suite-s2-v3.json': makeS2V3(),
    'suite-2b-v2.json': makeTechleadV2(),
    'cache-v2.json': makeCacheV2(),
  };
}

export function validateFixtureV2(fixture, { compileSyntax = false } = {}) {
  assert(fixture.schema_version === V2_FIXTURE_SCHEMA_VERSION && fixture.seed === V2_FIXTURE_SEED, `${fixture.fixture_id} schema/seed mismatch`);
  assert(fixture.synthetic === true && fixture.contains_production_data === false, `${fixture.fixture_id} synthetic provenance missing`);

  if (fixture.protocol === 'S2-v3') {
    assert(fixture.corpus_bytes >= 44000 && fixture.corpus_bytes <= 60000, `S2-v3 size ${fixture.corpus_bytes} outside 44-60KB`);
    assert(fixture.region_offsets.beginning_ratio < 0.15, `S2-v3 beginning ratio ${fixture.region_offsets.beginning_ratio} not near start`);
    assert(fixture.region_offsets.middle_ratio >= 0.40 && fixture.region_offsets.middle_ratio <= 0.65, `S2-v3 middle ratio ${fixture.region_offsets.middle_ratio} not centered`);
    assert(fixture.region_offsets.end_ratio >= 0.80, `S2-v3 end ratio ${fixture.region_offsets.end_ratio} not near end`);
    assert(fixture.questions.length === 30, 'S2-v3 requires 30 questions');
    const exactQs = fixture.questions.filter((q) => q.kind === 'exact');
    assert(
      exactQs.filter((q) => q.region === 'beginning').length === 3 &&
      exactQs.filter((q) => q.region === 'middle').length === 4 &&
      exactQs.filter((q) => q.region === 'end').length === 3,
      'S2-v3 exact questions must be distributed 3 beginning / 4 middle / 3 end',
    );
    const binary = fixture.questions.filter((q) => q.kind === 'binary');
    const yesCount = binary.filter((q) => q.gold.startsWith('ДА|')).length;
    const noCount = binary.filter((q) => q.gold.startsWith('НЕТ|')).length;
    assert(yesCount === 8 && noCount === 8, `S2-v3 binary verdicts must be balanced 8/8, got ${yesCount}/${noCount}`);
    for (const q of binary) {
      const detail = normalizedText(q.gold.split('|')[1]);
      assert(detail.length > 0 && !normalizedText(q.question).includes(detail), `${q.id} leaks binary detail in question`);
    }
    assert(!fixture.corpus.includes('¶'), 'S2-v3 corpus must not contain literal reflow sentinel');
  }

  if (fixture.protocol === '2B-v2') {
    assert(fixture.items.length === 25, '2B-v2 requires 25 items');
    const linesByLang = { ts: new Set(), rust: new Set(), python: new Set() };
    for (const item of fixture.items) {
      assert(item.raw_code_bytes >= 30000 && item.raw_code_bytes <= 55000, `${item.id} raw_code_bytes ${item.raw_code_bytes} outside 30-55KB`);
      assert(item.source_bytes >= 32000 && item.source_bytes <= 60000, `${item.id} source_bytes ${item.source_bytes} outside 32-60KB`);
      assert(!item.source.includes('¶'), `${item.id} source must not contain literal reflow sentinel`);
      const diffStart = item.source.indexOf('\n\nDIFF\n');
      const ciStart = item.source.indexOf('\n\nCI LOG\n');
      const histStart = item.source.indexOf('\n\nCOMPRESSED 10-TURN HISTORY\n');
      const codeSection = item.source.slice(item.source.indexOf('\n\nSOURCE CODE\n'), diffStart);
      const diffSection = item.source.slice(diffStart, ciStart);
      const ciSection = item.source.slice(ciStart, histStart);
      const histSection = item.source.slice(histStart);

      const lineRefRe = new RegExp(`(?<![0-9a-f])${item.anchor_line}(?![0-9a-f])`, 'i');
      assert(codeSection.includes(item.symbol), `${item.id} symbol missing from SOURCE CODE`);
      assert(!diffSection.includes(item.symbol) && !ciSection.includes(item.symbol) && !histSection.includes(item.symbol), `${item.id} leaks symbol outside SOURCE CODE`);
      assert(!lineRefRe.test(diffSection) && !lineRefRe.test(ciSection), `${item.id} leaks anchor line into DIFF/CI LOG`);
      assert(diffSection.includes(item.active_hash) && !histSection.includes(item.active_hash), `${item.id} active hash must appear only in DIFF`);
      assert(histSection.includes(item.decoy_hash), `${item.id} missing decoy hash in history`);
      assert(ciSection.includes(item.error) && !diffSection.includes(item.error), `${item.id} error must appear only in CI LOG`);
      assert(histSection.includes(item.active_constraint) && !diffSection.includes(item.active_constraint), `${item.id} active constraint must appear only in history`);
      // * Turn 8 must reference the rule ID without repeating the literal constraint text from Turn 3.
      const turn8 = histSection.split('\n').find((line) => line.startsWith('Ход 8:')) ?? '';
      assert(!turn8.includes(item.active_constraint), `${item.id} Turn 8 repeats constraint text instead of requiring multi-turn linkage`);
      // * Non-oracle marker excerpt must preserve TARGET_ENTRYPOINT context with original line numbers.
      const excerpt = extractNonOracleExcerpt(item.source);
      assert(excerpt.includes(item.symbol) && excerpt.includes(`${item.anchor_line}|`), `${item.id} non-oracle excerpt lost TARGET_ENTRYPOINT window`);

      linesByLang[item.language].add(item.anchor_line);
    }
    for (const [lang, set] of Object.entries(linesByLang)) {
      assert(set.size >= 6, `2B-v2 ${lang} must have varied line numbers (got ${set.size} unique)`);
    }
    if (compileSyntax) {
      verifyTechleadV2Syntax(fixture, { checkAll: true });
    }
  }

  if (fixture.protocol === 'CACHE-v2') {
    for (const key of ['1', '2']) {
      const s = fixture.series[key];
      assert(s.prefix_chars === 57000 && s.questions.length === 6, `CACHE-v2 series ${key} invalid`);
      assert(!s.prefix.includes('¶'), `CACHE-v2 series ${key} contains literal sentinel`);
      for (const q of s.questions) {
        assert(!normalizedText(q.question).includes(normalizedText(q.gold)), `${q.id} leaks gold in question`);
      }
    }
  }
}

function atomicWriteJson(path, value) {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  renameSync(temp, path);
}

export function generateFixturesV2({ compileSyntax = true } = {}) {
  mkdirSync(V2_PATHS.fixtures, { recursive: true });
  const fixtures = buildFixturesV2();
  const files = {};
  for (const [name, fixture] of Object.entries(fixtures)) {
    validateFixtureV2(fixture, { compileSyntax: compileSyntax && fixture.protocol === '2B-v2' });
    const serialized = `${JSON.stringify(fixture, null, 2)}\n`;
    atomicWriteJson(join(V2_PATHS.fixtures, name), fixture);
    files[name] = {
      sha256: sha256(serialized),
      bytes: utf8Bytes(serialized),
      fixture_id: fixture.fixture_id,
      protocol: fixture.protocol,
    };
  }
  const manifest = {
    schema_version: V2_FIXTURE_SCHEMA_VERSION,
    seed: V2_FIXTURE_SEED,
    deterministic: true,
    synthetic_only: true,
    generator: 'eval/cyrillic-gemini4/v2/fixtures-v2.mjs',
    files,
  };
  atomicWriteJson(V2_FIXTURE_MANIFEST, manifest);
  return manifest;
}

export function validateFixturesV2({ compileSyntax = false } = {}) {
  assert(existsSync(V2_FIXTURE_MANIFEST), `missing ${V2_FIXTURE_MANIFEST}; run fixtures-v2.mjs generate first`);
  const manifest = JSON.parse(readFileSync(V2_FIXTURE_MANIFEST, 'utf8'));
  const expected = buildFixturesV2();
  assert(manifest.schema_version === V2_FIXTURE_SCHEMA_VERSION && manifest.seed === V2_FIXTURE_SEED, 'v2 manifest schema/seed mismatch');
  for (const [name, fixture] of Object.entries(expected)) {
    validateFixtureV2(fixture, { compileSyntax: compileSyntax && fixture.protocol === '2B-v2' });
    const filePath = join(V2_PATHS.fixtures, name);
    assert(existsSync(filePath), `missing ${filePath}`);
    const raw = readFileSync(filePath, 'utf8');
    assert(raw === `${JSON.stringify(fixture, null, 2)}\n`, `${name} differs from deterministic generation`);
    assert(manifest.files[name]?.sha256 === sha256(raw), `${name} manifest hash mismatch`);
  }
  return manifest;
}

export function loadFixtureV2(name) {
  const file = name.endsWith('.json') ? name : `${name}.json`;
  const path = join(V2_PATHS.fixtures, file);
  assert(existsSync(path), `missing v2 fixture ${path}`);
  return JSON.parse(readFileSync(path, 'utf8'));
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: node eval/cyrillic-gemini4/v2/fixtures-v2.mjs [generate|validate] [--compile-syntax]');
    return;
  }
  const mode = args.find((a) => a === 'generate' || a === 'validate') ?? 'generate';
  const compileSyntax = args.includes('--compile-syntax') || mode === 'generate';
  const manifest = mode === 'validate' ? validateFixturesV2({ compileSyntax }) : generateFixturesV2({ compileSyntax });
  console.log(JSON.stringify(manifest, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
