import { accounting } from './w4-optics-natural-report.mjs';
import { ANCHOR, CARDS, FONTS, filename } from './w4-optics-families-dash-design.mjs';

const count = (rows, predicate) => rows.filter(predicate).length;
const ratio = (a, b) => b ? a / b : null;
const tally = (rows, key) => Object.fromEntries([...Map.groupBy(rows, key)].map(([k, group]) => [k, group.length]));

function summary(rows, charged) {
  const cards = accounting(rows, charged);
  const retained = count(rows, (r) => r.retained);
  return { ...cards, first_exact: count(rows, (r) => r.first_exact), dash: tally(rows, (r) => r.mark),
    retained, retention_itt: ratio(retained, cards.planned), retention_completed: ratio(retained, cards.completed),
    retention_valid: ratio(retained, cards.valid) };
}

function paired(rows, controls) {
  const rounds = rows.map((r) => {
    const anchor = controls.find((a) => a.round === r.round);
    return { round: r.round, anchor: anchor.mark, trial: r.mark, both_valid: anchor.valid && r.valid,
      retention_delta_itt: Number(r.retained) - Number(anchor.retained),
      exact_delta_itt: Number(r.solved) - Number(anchor.solved) };
  });
  const comparison = (metric) => ({
    gained: count(rounds, (r) => r[metric] === 1), lost: count(rounds, (r) => r[metric] === -1),
    ties: count(rounds, (r) => r[metric] === 0),
  });
  return { rounds, both_valid: count(rounds, (r) => r.both_valid),
    retention_itt: comparison('retention_delta_itt'), exact_itt: comparison('exact_delta_itt') };
}

export function dashReport(jobs, records, charged) {
  const rows = jobs.map(({ audit }) => {
    const record = records.get(audit.id);
    const result = record?.result;
    const valid = result?.status === 'completed';
    const slots = valid ? result.slots : null;
    const mark = slots?.dash ?? 'unscored';
    const retained = mark === 'retained';
    const first_exact = slots?.first_exact ?? null;
    const outcome = result?.reason ?? result?.status ?? (record ? 'pending' : 'unstarted');
    return { ...audit, ...record, valid, outcome, first_exact, mark, retained, solved: retained && first_exact };
  });
  const first = rows[0].reserve?.at ?? null;
  const last = rows[records.size - 1];
  const end = last?.result?.at ?? last?.reserve.at ?? null;
  const stats = (group) => summary(group, charged);
  const byFont = (group, withPairs) => {
    const controls = group.filter((r) => r.dash === ANCHOR.latin);
    return Object.fromEntries(FONTS.map((font) => {
      const arm = group.filter((r) => r.dash === font);
      return [font, { ...stats(arm), ...(withPairs ? { sample: filename(arm[0].key, font),
        vs_anchor: font === ANCHOR.latin ? null : paired(arm, controls) } : {}) }];
    }));
  };
  return {
    verdict: 'INCONCLUSIVE', card_clusters: CARDS.length,
    overall: { ...stats(rows), first_reservation_at: first, last_event_at: end,
      elapsed_including_pauses_ms: first === null ? null : end - first },
    fonts: byFont(rows, false),
    cards: Object.fromEntries(CARDS.map((key) => {
      const group = rows.filter((r) => r.key === key);
      return [key, { ...stats(group), fonts: byFont(group, true) }];
    })),
    observations: rows.map((r) => ({ id: r.id, round: r.round, key: r.key, font: r.dash, outcome: r.outcome,
      dash: r.mark, first_exact: r.first_exact, exact_itt: r.solved, finish: r.result?.finish ?? null,
      usage: r.result?.usage ?? null, observed_usd: r.result?.observed_usd ?? null, api_ms: r.result?.api_ms ?? null,
      route: r.result?.route ?? null, http: r.result?.http_status ?? null })),
  };
}
