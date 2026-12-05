import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(HERE, '../..');
export const PAGE_WIDTH = 1568;
export const PAGE_HEIGHT = 728;
export const PAD = 4;
export const STOCK_RUBLE_CP = 0x20bd;
export const FONT_PATH = join(ROOT, 'assets', 'JetBrainsMono-Regular.ttf');

export const PATHS = Object.freeze({
  root: HERE,
  atlases: join(HERE, 'atlases'),
  atlasManifest: join(HERE, 'atlases', 'manifest.json'),
  samples: join(HERE, 'samples'),
  preflight: join(HERE, 'preflight.json'),
});

export const ATLAS_CONFIGS = Object.freeze([
  Object.freeze({ id: 'G2', fontPx: 8, file: 'atlas-gray-g2.mjs' }),
  Object.freeze({ id: 'G3', fontPx: 10, file: 'atlas-gray-g3.mjs' }),
  Object.freeze({ id: 'G4', fontPx: 12, file: 'atlas-gray-g4.mjs' }),
  Object.freeze({ id: 'G5', fontPx: 14, file: 'atlas-gray-g5.mjs' }),
]);

export const CODEPOINT_RANGES = Object.freeze([
  Object.freeze({ name: 'ASCII printable', lo: 0x0020, hi: 0x007e }),
  Object.freeze({ name: 'Latin-1 Supplement', lo: 0x00a0, hi: 0x00ff }),
  Object.freeze({ name: 'Cyrillic', lo: 0x0400, hi: 0x04ff }),
  Object.freeze({ name: 'General Punctuation', lo: 0x2000, hi: 0x206f }),
  Object.freeze({ name: 'Currency Symbols', lo: 0x20a0, hi: 0x20cf }),
  Object.freeze({ name: 'Letterlike Symbols', lo: 0x2100, hi: 0x214f }),
  Object.freeze({ name: 'Arrows', lo: 0x2190, hi: 0x21ff }),
]);

const cps = (text) => Array.from(text, (ch) => ch.codePointAt(0));
const range = (lo, hi) => Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);

export const RUSSIAN_CODEPOINTS = Object.freeze([
  ...range(0x0410, 0x042f),
  ...range(0x0430, 0x044f),
  0x0401,
  0x0451,
]);
export const REQUIRED_CODEPOINTS = Object.freeze([
  ...RUSSIAN_CODEPOINTS,
  ...range(0x30, 0x39),
  ...cps('₽№«»—×%/@-_'),
]);
export const REQUIRED_NONSPACE_CODEPOINTS = Object.freeze([
  ...new Set([...range(0x21, 0x7e), ...REQUIRED_CODEPOINTS]),
].sort((a, b) => a - b));
export const STOCK_REQUIRED_CODEPOINTS = Object.freeze(
  REQUIRED_NONSPACE_CODEPOINTS.filter((cp) => cp !== STOCK_RUBLE_CP),
);

export const PROBE_CHARACTERS = Object.freeze(Array.from(new Set(Array.from(
  'ЁёЙйЩщЦцДдфур₽ABDHKMNOQ0123456789bdfhkltgjpqy{}[]()\\/|_@%×—',
))));

export const STOCK_COMPARISON_CODEPOINTS = Object.freeze(cps('ЖЩЁф₽'));
export const CRITICAL_PAIRS = Object.freeze([
  Object.freeze(['Ё', 'Е']),
  Object.freeze(['ё', 'е']),
  Object.freeze(['Й', 'И']),
  Object.freeze(['Щ', 'Ш']),
  Object.freeze(['₽', 'Р']),
].map((pair) => Object.freeze(pair.map((ch) => ch.codePointAt(0)))));

export function formatCodepoint(cp) {
  return `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
}

export function codepointLabel(cp) {
  return `${formatCodepoint(cp)} ${JSON.stringify(String.fromCodePoint(cp))}`;
}

export const SAMPLE_TEXT = `БАЗА ЗНАНИЙ / РОУТЕР — КОНТРОЛЬНЫЙ ФРАГМЕНТ № 042
Раздел: «Доставка и тарифы». Суммы точные; знак ₽ не заменять на Р или [U+20BD].
Оператор @mrgames_96, chat_id=-1003304015641; минус и цифры сохранять полностью.
Кириллица: А–Я а–я Ёё Йй Щщ Цц Дд ф у р Жж Шш. Цифры: 0123456789.

ТАРИФЫ НА 2026-12-04
№  | Услуга                  | База    | Коэффициент | Итог
01 | Заказ до 5 кг           | 1 500 ₽ | ×1.00       | 1 500 ₽
02 | Срочная доставка        | 2 000 ₽ | ×1.15       | 2 300 ₽
03 | Дополнительный килограмм | 200 ₽/кг | ×1.00      | 200 ₽/кг

ПРАВИЛА
- Пункт 8.19: оплата в ₽; скидка 2,5% применяется до ×1.15; возврат 50%.
- Пункт 6.13: «не допускается» и «допускается» — разные решения; исключение @k0rnev_pepsi.
- Для chat_id=-1003304015641 не терять знак -; для дроби 1/8 сохранять /.
- Контакты: @support_route, @quality-control; путь: legal/ОфертаКурьерскаяДоставка.md.

JSON SCHEMA / CONTRACT actions[]
{
  "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object",
  "required": ["request_id", "chat_id", "currency", "actions"],
  "properties": { "request_id": { "type": "string", "pattern": "^req-[0-9]{6}$" },
    "chat_id": { "type": "integer", "examples": [-1003304015641] },
    "currency": { "const": "₽" }, "order_number": { "examples": ["№ 042"] },
    "actions": { "type": "array", "items": { "type": "object",
      "required": ["type", "amount", "note"], "properties": {
        "type": { "enum": ["reply", "ask_consultant", "silence"] },
        "amount": { "type": "number", "minimum": 0 },
        "note": { "type": "string", "examples": ["1 500 ₽ — ×1.15, 2,5%"] }
      }, "additionalProperties": false } } },
  "additionalProperties": false }
Проверка: req-004281 / 1_500 / 2,5% / @mrgames_96 / -1003304015641 / «Ёлка» / «ёж».`;

export const BENCHMARK_ALPHABET = Object.freeze(Array.from(
  '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyzАБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯабвгдеёжзийклмнопрстуфхцчшщъыьэюя%/@-_',
));
