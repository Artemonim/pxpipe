// * Day numbers are both turn IDs and knowledge dates. A correction may have an earlier effective date.
const STEPS = [
  [1, 'цена', '2400'], [2, 'согласование', 'одобрено'], [3, 'заявка', 'ожидает'],
  [4, 'цена', '2410'], [5, 'цена', '2450'], [6, 'цена', '2455'],
  [7, 'цена', '2190'], [8, 'цена', '2180'], [9, 'цена', '2160'],
  [10, 'цена', '2165'], [11, 'цена', '2175'], [12, 'цена', null],
  [13, 'эскиз', 'белый'], [14, 'эскиз', 'серый'], [15, 'эскиз', 'синий'],
  [16, 'цена', '2320'], [17, 'цена', '2328'], [18, 'цена', '2338'],
  [19, 'заявка', 'принята'], [20, 'эскиз', 'лиловый'], [21, 'заявка', 'готовится'],
  [22, 'согласование', 'отменено', 2], [23, 'эскиз', 'жёлтый'], [24, 'заявка', 'приостановлена'],
  [25, 'эскиз', 'зелёный'], [26, 'цена', null], [27, 'эскиз', 'розовый'],
  [28, 'цена', '2538'], [29, 'заявка', 'готовится'], [30, 'заявка', 'готова'],
];
const LOG = STEPS.map(([day, field, value, effective = day]) => ({
  day, field, value, effective, id: 'Д' + day,
  text: `Заказ 6041. Записано в день ${day}, действует с дня ${effective}. ${field} — ${value ?? 'поле удалено'}.`,
}));
const QUESTIONS = [
  [3, 'заявка', 'ожидает'], [6, 'цена', '2455'], [9, 'цена', '2160'], [12, 'цена', null],
  [15, 'заявка', 'ожидает'], [18, 'цена', '2400', 18, 1], [21, 'заявка', 'готовится'], [24, 'заявка', 'приостановлена'],
  [27, 'цена', null], [30, 'заявка', 'готова'],
  [30, 'согласование', 'одобрено', 2, 2], [30, 'согласование', 'отменено', 30, 2],
];
const RESEGMENT = 6;
const state = (log, field, known, effective) => log.findLast((r) =>
  r.field === field && r.day <= known && r.effective <= effective);

// * Retain the latest state per field (including tombstones), the approval history and the unfinished tail.
// * The compactor sees neither the question nor its expected answer.
function reflow(log) {
  const cut = Math.floor(log.length / RESEGMENT) * RESEGMENT;
  const prefix = log.slice(0, cut);
  const last = new Map(prefix.map((r) => [r.field, r]));
  return log.filter((r) => r.day > cut || r.field === 'согласование' || last.get(r.field) === r);
}

export function lifecycle() {
  return QUESTIONS.map(([turn, field, answer, known = turn, effective = turn], i) => {
    const rows = LOG.slice(0, turn);
    const compact = reflow(rows);
    const origin = state(rows, field, known, effective);
    const historicalPrice = turn === 18;
    const retained = state(compact, field, known, effective);
    if (answer !== origin.value || (historicalPrice ? origin.id !== 'Д1' || retained || compact.includes(origin)
      : retained?.id !== origin.id)) {
      throw new Error('State or compacted history disagrees with the checkpoint.');
    }
    const temporal = historicalPrice ? 'По записям на конец дня 18 какая цена действовала в день 1?'
      : i === 10 ? 'Что было известно к концу вторника (день 2) о состоянии на этот день?'
      : i === 11 ? 'Что действовало во вторник (день 2) с учётом последующих уточнений на день 30?'
      : `Какое значение действует к концу дня ${turn}?`;
    const versions = rows.filter((r) => r.field === field && r.value !== null);
    return { population: 'lifecycle', fixture: 'turn-' + (i + 1), cluster: 'chat-6041', rows, compact,
      question: `Заказ 6041, поле «${field}». ${temporal} Уточнения заменяют прежние данные, удалённое поле считается отсутствующим.`,
      answer, required: [origin.id], alternatives: versions.map((r) => r.value),
      stratum: historicalPrice ? 'historical-price' : i >= 10 ? 'retro' : answer === null ? 'deleted' : field,
      history: { turn, known, effective, field, checkpoint: i < 10 ? i + 1 : null,
        pending: state(rows, 'заявка', turn, turn).value === 'ожидает',
        reflow_removed: rows.filter((r) => !compact.includes(r)).map((r) => r.id) } };
  });
}

export function patchTrace() {
  return LOG.map(({ day }) => {
    const rows = LOG.slice(0, day);
    const compact = reflow(rows);
    return { day, patch: day >= 4 && day <= 18 ? day - 3 : null, compacted: day % RESEGMENT === 0,
      retained: compact.map((r) => r.id), initial_price_retained: compact.includes(LOG[0]),
      pending_retained: compact.includes(LOG[2]), current_price_id: state(rows, 'цена', day, day).id };
  });
}

// * Read-only downstream simulation. A wrong record opens a discrepancy, a missing answer leaves a review
// * pending, and the next confirmed value reconciles it. Observations never rewrite the shared source log.
const TRANSITIONS = {
  clear: { confirmed: 'clear', discrepancy: 'disputed', missing: 'pending' },
  pending: { confirmed: 'clear', discrepancy: 'disputed', missing: 'pending' },
  disputed: { confirmed: 'clear', discrepancy: 'disputed', missing: 'disputed' },
};
export function simulate(rows) {
  let status = 'clear';
  return rows.filter((r) => r.history.checkpoint).map((r) => {
    const prior = status;
    const event = !r.settled ? null : r.solved ? 'confirmed' : r.asserted ? 'discrepancy' : 'missing';
    status = prior && event ? TRANSITIONS[prior][event] : null;
    return { turn: r.history.turn, prior, event, status };
  });
}
