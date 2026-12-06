import { renderOpticsPages } from '../v3/optics-renderer.mjs';
import { imagePartV3 } from '../v3/openrouter-v3.mjs';
import { hash } from './w1-traffic.mjs';

const REVISION = [
  ['A0', 6712], ['A1', 6713], ['B0', 5730], ['B1', 5738], ['C0', 2096], ['C1', 2098],
  ['D0', 4802], ['D1', 4902], ['E0', 3406], ['E1', 3408], ['F0', 1657], ['F1', 1651],
];
const FORMAT = 'Файл rates.tsv. Применяй правки (- убрать, + добавить) по порядку. Верни 4 цифры или ? при нехватке данных.';
const TASKS = [
  ['A0', 6712], ['B1', 5738], ['A0', 6718], ['A1', 6713], ['B1', 5730], ['A0', 6712],
  ['C1', 2098], ['G0', null], ['D0', 4802], ['B1', 5738], ['E1', 3408], ['F0', 1657],
];
const EDITS = new Map([[3, ['A0', 6718]], [5, ['B1', 5730]], [6, ['A0', null]], [10, ['B1', null]]]);

// * The second archive permutes identifiers and prices. A fixed oracle is separate from the edits shown to the model.
function scene(session) {
  const code = (id) => session === 1 ? id : id[0] + (Number(id[1]) + 4);
  const value = (n) => n == null ? '?' : String(session === 1 ? n : n + 1100);
  const base = new Map(REVISION);
  const rows = Array.from({ length: 756 }, (_, i) =>
    ['Z' + (100 + i), 1000 + parseInt(hash('archive' + session + '/' + i).slice(0, 5), 16) % 9000]);
  for (const [i, row] of REVISION.entries()) rows.splice(30 + i * 64, 0, row);
  const line = ([id, n]) => (id.startsWith('Z') ? id + '=' + n : code(id) + '=' + value(n));
  const sections = [0, 1, 2, 3].map((i) =>
    'rates.tsv / ' + (i + 1) + '\n' + rows.slice(i * 192, (i + 1) * 192).map(line).join('\n'));
  const archive = sections.join('\n');
  // * Diffs are derived from successive source snapshots. A revert restores the base row.
  const current = new Map(rows);
  const changes = Array.from({ length: 12 }, (_, i) => {
    const edits = [['Z' + (100 + i), 2011 + 23 * i + session]];
    if (EDITS.has(i + 1)) edits.push(EDITS.get(i + 1));
    return edits.map(([id, n]) => {
      const before = line([id, current.get(id)]);
      current.set(id, n ?? base.get(id));
      return '-' + before + '\n+' + line([id, current.get(id)]);
    }).join('\n');
  });
  return { code, value, archive, sections, changes };
}

export async function turnRequest(cell, seed, state) {
  const { arm, session, turn } = cell;
  if (!state.has('scene')) state.set('scene', scene(session));
  const { code, value, archive, sections, changes } = state.get('scene');
  const [id, n] = TASKS[turn - 1];
  const expected = value(n);
  const question = (turn % 2 ? 'Какой тариф у ' : 'Текущее значение для ') + code(id) + '?';
  const history = state.get(arm) ?? [];
  const delta = arm === 'delta-fresh';
  const hasArchive = !delta || turn === 1;
  const prefix = [{ role: 'system', content: seed + '\n' + FORMAT }];
  if (arm === 'text-c2' || (delta && hasArchive)) prefix.push({ role: 'user', content: archive });
  else if (hasArchive) {
    const key = 'page-' + arm;
    if (!state.has(key)) {
      const pages = [];
      for (const section of sections) {
        const raster = await renderOpticsPages(section, { baseGeometryId: 'G3T', zeroStyle: 'hollow', wordWrap: false, codec: 'png' });
        if (raster.geometryId !== 'G3T_HOLLOW0' || raster.pagesCount !== 1) throw new Error('Invalid G3T archive.');
        pages.push(imagePartV3(raster.pages[0], { detail: 'high' }));
      }
      state.set(key, pages);
    }
    prefix.push({ role: 'user', content: state.get(key) });
  }
  const user = { role: 'user', content: 'Правка ' + turn + '\n' + changes[turn - 1] + '\n' + question };
  const past = delta ? [] : arm === 'continuation' ? history.slice(-2) : history;
  const messages = [...prefix, ...past.flat(), user];
  return { messages, sessionId: seed, context: { archive_sha256: hash(archive), prefix_sha256: hash(JSON.stringify(prefix)),
    task_sha256: hash(user.content), archive_sent: hasArchive, source_available: hasArchive || EDITS.has(turn),
    prior_turns: past.length, assistant_turns: past.filter((entry) => entry.length === 2).length, negative: n === null },
    settle(answer) {
      // * Only a bounded answer in the task alphabet can re-enter the next turn. No inference or repair from the oracle.
      const result = answer?.trim();
      const valid = /^(?:[0-9]{4}|\?)$/.test(result);
      const retained = /^(?:[0-9A-Za-zА-Яа-яЁё]{4}|\?)$/u.test(result);
      history.push(retained ? [user, { role: 'assistant', content: result }] : [user]);
      state.set(arm, history);
      return { valid, exact: valid && result === expected, retained, refused: result === '?',
        answer_sha256: retained ? hash(seed + ':' + result) : null };
    } };
}
