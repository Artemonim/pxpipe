import { CONFIRM } from './w4-optics-confirm-plan.mjs';
import { ARMS, PAIRS } from './w4-optics-plan.mjs';
import { hash } from './w1-traffic.mjs';

export const WAVE = 'w4.optics-natural';
export const LIMIT = 3_000_000_000;
export const BASELINE = 7_810_071_734;
export const HISTORY = 'ef61fc491cdec9f55ca40446aa239a9a6e2233bdebff7765a9e0bebd0a77ba2c';
export const SEED = 'natural-01/2026-12-06';
export const HINTS = ['none', 'text', 'alphabet', 'both'];
export const STRATA = ['prose', 'code'];
export const DENSE = ['quote-1', 'quote-2', 'name-1', 'name-2', 'assert-1', 'assert-2', 'button-1', 'button-2'];
export const GEOMETRY = {
  main: { fontPx: 24, pitch: 22, line: 36, baseline: 26, pad: 16 },
  dense: { fontPx: 10, pitch: 8, line: 14, baseline: 10, pad: 8 },
};
export const ANALYSIS = {
  endpoint: 'episode_mean_paired_delta_ambiguous_itt_pp',
  pairs: [['split/text', 'shared/text'], ['split/both', 'split/text'], ['split/both', 'split/alphabet']],
  strata: STRATA, family: 'main', requires_valid: 192, test: 'exact_two_sided_sign_without_ties',
  alpha: 0.05, adjustment: 'Holm', median_ranks: [3, 10], tie_p: 1,
  strongest: 'higher_episode_mean_split_text_or_alphabet_ties_text',
  alignment: ['minimum_edits', 'maximum_exact', 'maximum_paired', 'diagonal', 'deletion', 'insertion'],
  secondary: ['words', 'english', 'literal', 'lines', 'cards', 'dense', 'historical'],
};
export const MATE = new Map(PAIRS.flatMap(([a, b]) => [[a, b], [b, a]]));

// * Each entry fixes both visual lines and the exact English span or Russian literal before rendering.
const corpus = {
  quote: [
    ['В ответе было сказано:', '«Please try again later».', 'Please try again later'],
    ['У входа висела табличка', '«Keep the gate closed».', 'Keep the gate closed'],
    ['«Your seat is ready»,', '— сообщил мне терминал.', 'Your seat is ready'],
    ['На экране появилось', '«Access denied».', 'Access denied'],
    ['«Can we meet at six?»', '— спросили в чате.', 'Can we meet at six?'],
    ['В письме есть приписка:', '«Save a copy first».', 'Save a copy first'],
  ],
  name: [
    ['Откройте карту в', 'Open Street Atlas.', 'Open Street Atlas'],
    ['Заказали столик на вечер', 'в кафе Copper Pot.', 'Copper Pot'],
    ['Вышел новый выпуск', 'подкаста Tech Echo.', 'Tech Echo'],
    ['Сохраните отчёт в папке', 'Project Archive.', 'Project Archive'],
    ['В магазине Oak Market', 'сегодня скидка на чай.', 'Oak Market'],
    ['Поезд до East Park', 'отправится после обеда.', 'East Park'],
  ],
  assert: [
    ['text = page.title()', 'assert text == "Мои заказы"', 'Мои заказы'],
    ['state = cart.status', 'assert state == "Пусто"', 'Пусто'],
    ['const hint = input.title;', 'assert.equal(hint, "Поиск");', 'Поиск'],
    ['msg = response.text', 'assert "Нет доступа" in msg', 'Нет доступа'],
    ['label = tabs[0].text', 'assert label == "Счета"', 'Счета'],
    ['const item = menu.first();', 'assert(item.name === "Выход");', 'Выход'],
  ],
  button: [
    ['const save = new Button();', 'save.text = "Сохранить";', 'Сохранить'],
    ['cancel = Button("Отмена")', 'panel.add(cancel)', 'Отмена'],
    ['<button type="submit">', '  Отправить</button>', 'Отправить'],
    ['const link = createLink();', 'link.title = "Подробнее";', 'Подробнее'],
    ['tab = Tab("Настройки")', 'toolbar.append(tab)', 'Настройки'],
    ['<label for="city">', '  Город</label>', 'Город'],
  ],
};

export const EPISODES = Object.entries(corpus).flatMap(([kind, cases]) => cases.map(([a, b, span], i) => {
  const rows = [a, b], key = kind + '-' + (i + 1);
  const stratum = ['quote', 'name'].includes(kind) ? 'prose' : 'code';
  const line = rows.findIndex((s) => s.includes(span));
  const text = rows.join('\n');
  const ambiguous = [...text].filter((ch) => MATE.has(ch));
  if (text.split(span).length !== 2 || line < 0 || /[а-яё][a-z]|[a-z][а-яё]/iu.test(text)
      || ![/[a-z]/iu, /[а-яё]/iu].every((re) => ambiguous.filter((ch) => re.test(ch)).length >= 2)) {
    throw new Error('Invalid mixed-script fixture ' + key);
  }
  return { key, kind, stratum, rows, span: { line, start: [...rows[line].split(span)[0]].length, text: span } };
}));
export const STRICT = CONFIRM.seeds.map((key, i) => ({ key, kind: 'strict', stratum: 'strict', rows: CONFIRM.fixtures[i] }));
export const FIXTURES = new Map([...EPISODES, ...STRICT].map((e) => [e.key, e]));

// * Randomize within strata and rotate the order of adjacent matched font pairs independently per episode.
export function schedule() {
  const order = (scope, values) => values.map((key) => ({ key, rank: hash([SEED, scope, key].join('/')) }))
    .sort((a, b) => a.rank < b.rank ? -1 : 1).map((entry) => entry.key);
  const groups = STRATA.map((s) => order(s, EPISODES.filter((e) => e.stratum === s).map((e) => e.key)));
  const cells = [];
  function block(layer, key) {
    const hints = layer === 'strict' ? ['both'] : order(key + '/' + layer, [...HINTS, 'control']);
    for (const hint of hints) {
      for (const arm of hint === 'control' ? ['no-context'] : order([key, layer, hint].join('/'), ARMS)) {
        const disclosure = hint === 'control' ? 'none' : hint;
        const id = [WAVE, layer, key, arm, disclosure].join('/');
        cells.push({ id, layer, key, arm, disclosure });
      }
    }
  }
  for (let i = 0; i < 12; i++) {
    for (const group of i % 2 ? groups.toReversed() : groups) block('main', group[i]);
  }
  for (const key of order('strict', CONFIRM.seeds)) block('strict', key);
  for (const key of order('dense', DENSE)) block('dense', key);
  if (new Set(cells.map((c) => c.id)).size !== 312) throw new Error('Incomplete optics schedule.');
  return cells;
}
