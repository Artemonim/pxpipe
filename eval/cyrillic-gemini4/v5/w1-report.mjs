/**
 * @fileoverview Deterministic Markdown ledger for the V5-W1 result table.
 * Reads sibling journals offline and prints insertion markers on stdout.
 * Spend, counts, and verdicts come from stored rows and the wave summarize functions.
 */

import { existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createJournal } from './journal-v5.mjs';
import { summarize as summarizePhotos } from './w1-photos.mjs';
import {
  buildB1V2Plan,
  gateStageA,
  stageBSummary,
  summarizeB1V2,
} from './w1-video.mjs';
import { summarize as summarizeCache, summarizeV2 } from './w1-cache.mjs';
import { buildFixtures, summarize as summarizeCascade } from './w1-cascade.mjs';
import { ARMS, summarizeRecords } from './w1-stack.mjs';

/** @type {string} Start marker for the table that replaces the V5-W1 result table. */
export const RESULTS_TABLE_START = '<!-- V5-W1-RESULTS-TABLE -->';

/** @type {string} End marker for the V5-W1 result table. */
export const RESULTS_TABLE_END = '<!-- /V5-W1-RESULTS-TABLE -->';

/** @type {string} Start marker for discarded HTTP 429 archive cost. */
export const DISCARDED_START = '<!-- V5-W1-DISCARDED-429 -->';

/** @type {string} End marker for discarded HTTP 429 archive cost. */
export const DISCARDED_END = '<!-- /V5-W1-DISCARDED-429 -->';

const HERE = dirname(fileURLToPath(import.meta.url));

const HELP = [
  'Usage: node eval/cyrillic-gemini4/v5/w1-report.mjs [--journal-dir DIR]',
  'Print a deterministic Markdown ledger for V5-W1 and V5-W1.1 on stdout.',
  'DIR defaults to the directory of this file. Only the named raw-w1 journals in that directory are read.',
  'Optional raw-w1-3-v2.jsonl and raw-w1-2-b1-v2.jsonl stay NOT MEASURED when the file is absent.',
  'Does not call the network, does not pass --live, and does not write journals.',
].join('\n');

/** @type {readonly string[]} */
const B1_ARM_ORDER = Object.freeze(['mp4_1fps', 'contact_sheet', 'detail_low']);

/** @type {readonly string[]} */
const B2_ARM_ORDER = Object.freeze(['mp4_low', 'mp4_high', 'vp8l_images']);

/** @type {readonly string[]} */
const COERCED_ARMS = Object.freeze(['step1_noschema', 'old_full_noschema', 'step1_schema']);

/** @type {readonly string[]} */
const PREFIX_ARMS = Object.freeze(['step1_schema', 'step1_noschema']);

/** @type {readonly { wave: string, file: string, kind: string }[]} */
const REQUIRED_JOURNALS = Object.freeze([
  Object.freeze({ wave: 'V5-W1.1 photos', file: 'raw-w1-1.jsonl', kind: 'photos' }),
  Object.freeze({ wave: 'V5-W1.2 video', file: 'raw-w1-2.jsonl', kind: 'video' }),
  Object.freeze({ wave: 'V5-W1.3 cache', file: 'raw-w1-3.jsonl', kind: 'cache' }),
  Object.freeze({ wave: 'V5-W1.4 cascade', file: 'raw-w1-4.jsonl', kind: 'cascade' }),
  Object.freeze({ wave: 'V5-W1.5 stack', file: 'raw-w1-5.jsonl', kind: 'stack' }),
  Object.freeze({ wave: 'batch probe', file: 'raw-batch-probe.jsonl', kind: 'batch' }),
]);

/** @type {readonly { wave: string, file: string, after: string }[]} */
const OPTIONAL_V2 = Object.freeze([
  Object.freeze({ wave: 'V5-W1.2 B1 follow-up', file: 'raw-w1-2-b1-v2.jsonl', after: 'raw-w1-2.jsonl' }),
  Object.freeze({ wave: 'V5-W1.3 cache v2', file: 'raw-w1-3-v2.jsonl', after: 'raw-w1-3.jsonl' }),
]);

/** @type {readonly string[]} Archive names. A missing file is omitted rather than booked as zero. */
const DISCARDED_FILES = Object.freeze([
  'raw-w1-1.discarded-429.jsonl',
  'raw-w1-2.discarded-429.jsonl',
  'raw-w1-3.discarded-429.jsonl',
  'raw-w1-4.discarded-429.jsonl',
  'raw-w1-5.discarded-429.jsonl',
]);

/**
 * @param {string} left
 * @param {string} right
 * @returns {number}
 */
function compareText(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/**
 * @param {readonly string[]} order
 * @param {string} name
 * @returns {number}
 */
function rank(order, name) {
  const index = order.indexOf(name);
  return index === -1 ? order.length : index;
}

/**
 * @param {unknown} value
 * @returns {number|null}
 */
function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * @param {number} nano
 * @returns {string}
 */
function formatUsd(nano) {
  const sign = nano < 0 ? '-' : '';
  const abs = Math.abs(nano);
  const whole = Math.trunc(abs / 1e9);
  const frac = String(abs % 1e9).padStart(9, '0').replace(/0+$/u, '');
  return frac.length === 0 ? `${sign}$${whole}` : `${sign}$${whole}.${frac}`;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function formatMaybeUsd(value) {
  const amount = finiteNumber(value);
  if (amount == null) return 'n/a';
  return formatUsd(Math.round(amount * 1e9));
}

/**
 * Groups the integer part. The fractional comma is the report decimal mark.
 * @param {unknown} value
 * @param {number} digits
 * @returns {string}
 */
function formatCount(value, digits) {
  const amount = finiteNumber(value);
  if (amount == null) return 'n/a';
  const negative = amount < 0;
  const factor = 10 ** digits;
  const rounded = Math.round(Math.abs(amount) * factor) / factor;
  const [whole, fracRaw = ''] = rounded.toFixed(digits).split('.');
  const frac = fracRaw.replace(/0+$/u, '');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/gu, ' ');
  const body = frac.length === 0 ? grouped : `${grouped},${frac}`;
  return negative ? `-${body}` : body;
}

/**
 * @param {unknown} value
 * @param {number} [digits]
 * @returns {string}
 */
function formatFixed(value, digits = 4) {
  const amount = finiteNumber(value);
  if (amount == null) return 'n/a';
  return amount.toFixed(digits).replace('.', ',');
}

/**
 * @param {unknown} ratio
 * @param {number} digits
 * @param {boolean} signed
 * @returns {string}
 */
function formatRatioPct(ratio, digits, signed) {
  const amount = finiteNumber(ratio);
  if (amount == null) return 'n/a';
  const pct = amount * 100;
  const body = Math.abs(pct).toFixed(digits).replace('.', ',');
  if (!signed) return `${body}%`;
  if (pct > 0) return `+${body}%`;
  if (pct < 0) return `-${body}%`;
  return `${body}%`;
}

/**
 * @param {unknown} pct Percent points already, not a ratio.
 * @param {number} digits
 * @returns {string}
 */
function formatPoints(pct, digits) {
  const amount = finiteNumber(pct);
  if (amount == null) return 'n/a';
  const body = Math.abs(amount).toFixed(digits).replace('.', ',');
  if (amount > 0) return `+${body}%`;
  if (amount < 0) return `-${body}%`;
  return `${body}%`;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function md(value) {
  return String(value).replace(/\|/gu, '/').replace(/\r?\n/gu, ' ').replace(/\s+/gu, ' ').trim();
}

/**
 * One billed amount. Observed wins, then estimated, then an explicit hold.
 * A missing amount stays unpriced and is not entered as zero.
 * @param {object} row
 * @returns {{ kind: 'observed'|'estimatedDirect'|'estimatedOther'|'held', usd: number, both: boolean }|null}
 */
function classifySpend(row) {
  if (!row || typeof row !== 'object') return null;
  const observed = finiteNumber(row.observed_usd);
  const estimated = finiteNumber(row.estimated_usd);
  const held = Object.hasOwn(row, 'held_usd') ? finiteNumber(row.held_usd) : null;
  if (observed == null && estimated == null && held == null) return null;
  const both = observed != null && estimated != null;
  if (observed != null) return { kind: 'observed', usd: observed, both };
  if (estimated != null) {
    const route = typeof row.route === 'string' ? row.route : '';
    const direct = route === 'direct' || route.startsWith('direct-');
    return { kind: direct ? 'estimatedDirect' : 'estimatedOther', usd: estimated, both };
  }
  return { kind: 'held', usd: held, both: false };
}

/**
 * Prices each `result` once. Submit, poll, stop, gate, and summary rows stay in the event counts.
 * Those metadata rows are neither a priced API result nor an unpriced API result.
 * @param {object[]} records
 * @returns {object}
 */
function ledgerOf(records) {
  /** @type {Map<string, number>} */
  const events = new Map();
  let resultRows = 0;
  let attemptsSum = 0;
  let attemptsSeen = 0;
  let unpriced = 0;
  let both = 0;
  // * Sum stored amounts first and round once. Per-row nano rounding drifts off the journal total.
  const sums = {
    observed: 0,
    estimatedDirect: 0,
    estimatedOther: 0,
    held: 0,
  };
  let chosen = 0;
  const counts = {
    observed: 0,
    estimatedDirect: 0,
    estimatedOther: 0,
    held: 0,
  };
  /** @type {Set<string>} */
  const otherRoutes = new Set();
  for (const row of records) {
    const event = typeof row?.event === 'string' && row.event.length > 0 ? row.event : 'unknown';
    events.set(event, (events.get(event) ?? 0) + 1);
    if (event !== 'result') continue;
    resultRows += 1;
    const attempts = finiteNumber(row.attempts);
    if (attempts != null) {
      attemptsSum += attempts;
      attemptsSeen += 1;
    }
    const spend = classifySpend(row);
    if (!spend) {
      unpriced += 1;
      continue;
    }
    if (spend.both) both += 1;
    sums[spend.kind] += spend.usd;
    chosen += spend.usd;
    counts[spend.kind] += 1;
    if (spend.kind === 'estimatedOther') otherRoutes.add(typeof row.route === 'string' ? row.route : 'unknown');
  }
  return {
    records: records.length,
    events,
    resultRows,
    attemptsSum,
    attemptsSeen,
    unpriced,
    both,
    nanos: {
      observed: roundNano(sums.observed),
      estimatedDirect: roundNano(sums.estimatedDirect),
      estimatedOther: roundNano(sums.estimatedOther),
      held: roundNano(sums.held),
    },
    chosenNano: roundNano(chosen),
    counts,
    otherRoutes,
  };
}

/**
 * Nearest nano-USD, the same quantum the daily guard uses for one accumulated sum.
 * @param {number} value
 * @returns {number}
 */
function roundNano(value) {
  const sign = value < 0 ? -1 : 1;
  return sign * Math.round(Math.abs(value) * 1e9);
}

/**
 * @param {object} ledger
 * @returns {number}
 */
function chosenNano(ledger) {
  return ledger.chosenNano;
}

/**
 * @param {object} ledger
 * @returns {string}
 */
function recordsClause(ledger) {
  /** @type {string[]} */
  const parts = [`events ${ledger.records}`, `result rows ${ledger.resultRows}`];
  const others = [...ledger.events.keys()].filter((name) => name !== 'result').sort(compareText);
  if (others.length > 0) {
    parts.push(others.map((name) => `${name} ${ledger.events.get(name)}`).join(', '));
  }
  if (ledger.attemptsSeen > 0) {
    parts.push(`attempts-field sum ${ledger.attemptsSum} on ${ledger.attemptsSeen} result rows`);
  }
  return parts.join('; ');
}

/**
 * @param {object} ledger
 * @returns {string}
 */
function spendClause(ledger) {
  /** @type {string[]} */
  const parts = [`chosen ${formatUsd(chosenNano(ledger))}`];
  if (ledger.counts.observed > 0) parts.push(`observed ${formatUsd(ledger.nanos.observed)}`);
  if (ledger.counts.estimatedDirect > 0) {
    parts.push(`estimated Direct ${formatUsd(ledger.nanos.estimatedDirect)} (${ledger.counts.estimatedDirect} records)`);
  }
  if (ledger.counts.estimatedOther > 0) {
    const routes = [...ledger.otherRoutes].sort(compareText).join(',');
    parts.push(`estimated non-Direct ${formatUsd(ledger.nanos.estimatedOther)} routes ${routes}`);
  }
  if (ledger.counts.held > 0) parts.push(`held ${formatUsd(ledger.nanos.held)} (${ledger.counts.held} records)`);
  if (ledger.unpriced > 0) parts.push(`unpriced records ${ledger.unpriced}`);
  if (ledger.both > 0) parts.push(`observed kept on ${ledger.both} records that also have estimated`);
  return parts.join('; ');
}

/**
 * @param {string} directory
 * @param {string} name
 * @param {boolean} required
 * @returns {object[]|null}
 */
function readJournal(directory, name, required) {
  const filePath = join(directory, name);
  if (!existsSync(filePath)) {
    if (required) throw new Error(`missing journal ${name}`);
    return null;
  }
  try {
    return createJournal(filePath).readAll();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`malformed journal ${name}: ${message}`);
  }
}

/**
 * @param {object|undefined} previous
 * @param {object} row
 * @returns {boolean}
 */
function preferLaterMeasurement(previous, row) {
  if (!previous) return true;
  const accepted = (item) => item?.ok === true
    && Number.isInteger(item.http_status)
    && item.http_status >= 200
    && item.http_status < 300;
  const nextOk = accepted(row);
  const previousOk = accepted(previous);
  if (nextOk !== previousOk) return nextOk;
  const nextAt = finiteNumber(row.at) ?? 0;
  const previousAt = finiteNumber(previous.at) ?? -1;
  return nextAt >= previousAt;
}

/**
 * @param {object} row
 * @returns {'offset'|'short'|'steady'|null}
 */
function timingOf(row) {
  if (row.timing === 'offset' || row.timing === 'short' || row.timing === 'steady') return row.timing;
  const clipId = typeof row.clip_id === 'string' ? row.clip_id : '';
  if (clipId.includes('-offset')) return 'offset';
  if (clipId.includes('-short')) return 'short';
  if (clipId.includes('-steady')) return 'steady';
  return null;
}

/**
 * @param {object[]} rows
 * @returns {string}
 */
function cerSpan(rows) {
  const measured = rows
    .map((row) => finiteNumber(row.cer))
    .filter((value) => value != null);
  if (rows.length === 0) return 'not in journal';
  if (measured.length === 0) return `rows ${rows.length}, CER unmeasured`;
  const max = Math.max(...measured);
  const values = [...new Set(measured.map((value) => formatFixed(value, 4)))].sort(compareText);
  return `max CER ${formatFixed(max, 4)} on ${measured.length}/${rows.length}; values ${values.join(', ')}`;
}

/**
 * Stored stage A CER outside the steady gate. The gate function does not score these clips.
 * @param {object[]} records
 * @param {'offset'|'short'} timing
 * @returns {string}
 */
function timingCer(records, timing) {
  /** @type {Map<string, object>} */
  const chosen = new Map();
  for (const row of records) {
    if (!row || row.event !== 'result' || row.stage !== 'A') continue;
    if (timingOf(row) !== timing) continue;
    const clipId = typeof row.clip_id === 'string' ? row.clip_id : '';
    const route = typeof row.route === 'string' ? row.route : 'unknown';
    const key = `${route}|${clipId}`;
    const previous = chosen.get(key);
    if (preferLaterMeasurement(previous, row)) chosen.set(key, row);
  }
  const rows = [...chosen.values()];
  const routes = [...new Set(rows.map((row) => (typeof row.route === 'string' ? row.route : 'unknown')))].sort(compareText);
  if (routes.length === 0) return `${timing} CER not in journal`;
  const parts = routes.map((route) => {
    const group = rows.filter((row) => (typeof row.route === 'string' ? row.route : 'unknown') === route);
    return `${route} ${cerSpan(group)}`;
  });
  return `${timing} CER ${parts.join('; ')}`;
}

/**
 * @param {object} gate
 * @returns {string}
 */
function stageAClause(gate) {
  const routes = Object.keys(gate.routes).sort(compareText);
  const parts = routes.map((route) => {
    const row = gate.routes[route];
    return [
      route,
      row.verdict,
      `reason ${row.reason}`,
      `steady ${row.steady_present}/${row.steady_expected}`,
      `canary ${formatFixed(row.canary_rate, 4)}`,
      `median CER ${formatFixed(row.median_cer, 4)}`,
      `max CER ${formatFixed(row.max_cer, 4)}`,
      `max tok/frame ${formatCount(row.max_video_tokens_per_frame, 2)}`,
    ].join(' ');
  });
  return `stage A gate ${gate.verdict} on steady clips only; ${parts.join('; ')}`;
}

/**
 * @param {object} row
 * @returns {string}
 */
function storedSpendLabel(row) {
  const spend = classifySpend(row);
  if (!spend) return 'unpriced';
  const label = spend.kind === 'observed'
    ? 'observed'
    : spend.kind === 'estimatedDirect'
      ? 'estimated Direct'
      : spend.kind === 'estimatedOther'
        ? 'estimated non-Direct'
        : 'held';
  return `${label} ${formatUsd(Math.round(spend.usd * 1e9))}`;
}

/**
 * @param {object[]} records
 * @returns {object[]}
 */
function stageBCells(records) {
  /** @type {Map<string, object>} */
  const chosen = new Map();
  for (const row of records) {
    if (!row || row.event !== 'result') continue;
    if (row.stage !== 'B1' && row.stage !== 'B2') continue;
    if (typeof row.cell_id !== 'string') continue;
    const previous = chosen.get(row.cell_id);
    if (preferLaterMeasurement(previous, row)) chosen.set(row.cell_id, row);
  }
  return [...chosen.values()].sort((left, right) => {
    const stage = compareText(String(left.stage), String(right.stage));
    if (stage !== 0) return stage;
    const route = compareText(String(left.route), String(right.route));
    if (route !== 0) return route;
    const leftSize = finiteNumber(left.set_size) ?? finiteNumber(left.page_count) ?? Number.POSITIVE_INFINITY;
    const rightSize = finiteNumber(right.set_size) ?? finiteNumber(right.page_count) ?? Number.POSITIVE_INFINITY;
    if (leftSize !== rightSize) return leftSize - rightSize;
    const order = left.stage === 'B1' ? B1_ARM_ORDER : B2_ARM_ORDER;
    const arm = rank(order, String(left.arm)) - rank(order, String(right.arm));
    if (arm !== 0) return arm;
    return compareText(String(left.cell_id), String(right.cell_id));
  });
}

/**
 * @param {object} row
 * @returns {string}
 */
function storedStageCell(row) {
  const exact = finiteNumber(row.targets_exact);
  const total = finiteNumber(row.targets_total);
  const size = finiteNumber(row.set_size) ?? finiteNumber(row.page_count);
  const tally = exact == null || total == null ? 'n/a' : `${exact}/${total}`;
  const sizeLabel = size == null ? 'n/a' : String(size);
  return `${row.stage} ${row.route} ${row.arm} size ${sizeLabel} stored ${tally} tok/frame ${formatCount(row.tokens_per_frame, 2)} ${storedSpendLabel(row)}`;
}

/**
 * @param {object[]} records
 * @returns {string}
 */
function videoOutcome(records) {
  const gate = gateStageA(records);
  const rollup = [...stageBSummary(records)].sort((left, right) => {
    const stage = compareText(left.stage, right.stage);
    if (stage !== 0) return stage;
    const route = compareText(left.route, right.route);
    if (route !== 0) return route;
    const order = left.stage === 'B1' ? B1_ARM_ORDER : B2_ARM_ORDER;
    const arm = rank(order, left.arm) - rank(order, right.arm);
    if (arm !== 0) return arm;
    return compareText(left.arm, right.arm);
  });
  const rollupText = rollup.length === 0
    ? 'stage B rollup none'
    : `stage B rollup ${rollup.map((row) => `${row.stage} ${row.route} ${row.arm} cells ${row.cells} accuracy ${formatFixed(row.accuracy, 4)} max tok/frame ${formatCount(row.max_tokens_per_frame, 2)}`).join('; ')}`;
  const cells = stageBCells(records);
  const archive = cells.filter((row) => row.stage === 'B1' && row.arm === 'contact_sheet');
  const archiveText = archive.length === 0
    ? 'archive contact_sheet not in journal'
    : `archive contact_sheet ${archive.map((row) => storedStageCell(row)).join('; ')}`;
  const otherB = cells.filter((row) => !(row.stage === 'B1' && row.arm === 'contact_sheet'));
  const otherText = otherB.length === 0 ? '' : `; other stored stage B ${otherB.map((row) => storedStageCell(row)).join('; ')}`;
  return [
    stageAClause(gate),
    timingCer(records, 'offset'),
    timingCer(records, 'short'),
    archiveText,
    rollupText + otherText,
  ].join('. ');
}

/**
 * @param {object[]|null} records
 * @returns {string}
 */
function b1FollowUpOutcome(records) {
  // * An absent or empty follow-up is not a measured zero and is not a GO.
  if (records == null) return 'NOT MEASURED. Journal absent. No N, accuracy, tokens, USD, or GO are inferred.';
  if (records.length === 0) return 'NOT MEASURED. Journal is present and empty. No GO is inferred.';
  const plan = buildB1V2Plan();
  const summary = summarizeB1V2(plan, { mode: 'report', records, journalPresent: true });
  const planned = new Set(plan.cells.map((cell) => cell.cell_id));
  const outside = records.filter((row) => row?.event === 'result' && !planned.has(row.cell_id)).length;
  const groups = [...summary.groups].sort((left, right) => {
    const size = left.set_size - right.set_size;
    if (size !== 0) return size;
    return rank(B1_ARM_ORDER, left.arm) - rank(B1_ARM_ORDER, right.arm);
  });
  const lines = groups.map((group) => {
    const state = group.samples === group.n ? 'measured' : 'incomplete';
    return [
      state,
      group.arm,
      `size ${group.set_size}`,
      `samples ${group.samples}/${group.n}`,
      `accuracy ${group.itt_exact ?? 'n/a'}/${group.itt_total} (${formatFixed(group.itt_accuracy, 4)})`,
      `tok/source-frame ${formatCount(group.modality_tokens_per_source_frame, 2)}`,
      `usd ${formatMaybeUsd(group.usd)}`,
      `usd/source-frame ${formatMaybeUsd(group.usd_per_source_frame)}`,
      `errors ${group.errors.length}`,
    ].join(' ');
  });
  const outsideText = outside > 0 ? ` Result rows outside the plan: ${outside}.` : '';
  return `protocol ${summary.protocol}; route ${summary.route}; billing denominator ${summary.billing_denominator}; ${lines.join('; ')}.${outsideText}`;
}

/**
 * @param {object} row
 * @returns {string}
 */
function segmentClause(row) {
  const partial = Array.isArray(row.partial_ratios) && row.partial_ratios.length > 0
    ? row.partial_ratios.map((ratio) => `${formatFixed(ratio, 4)} (${formatRatioPct(ratio, 1, false)})`).join(', ')
    : 'none';
  return `${row.carrier} any ${row.any_hits}/${row.n} full ${row.full_hits}/${row.n} any_hit_ratio ${formatFixed(row.any_hit_ratio, 4)} full_hit_ratio ${formatFixed(row.full_hit_ratio, 4)} hit_ratio ${formatFixed(row.hit_ratio, 4)} partial ${partial} ${row.verdict}`;
}

/**
 * @param {object} summary
 * @returns {string}
 */
function legacyCacheOutcome(summary) {
  const segments = [...summary.segment].sort((left, right) => compareText(String(left.carrier), String(right.carrier)));
  const ttl = [...summary.ttl];
  const measured = ttl.filter((row) => finiteNumber(row.median_cached_ratio) != null);
  const zeros = measured.filter((row) => row.median_cached_ratio === 0);
  const nonzero = measured
    .filter((row) => row.median_cached_ratio !== 0)
    .sort((left, right) => compareText(String(left.tier), String(right.tier))
      || compareText(String(left.carrier), String(right.carrier))
      || left.delay_min - right.delay_min);
  const nonzeroText = nonzero.length === 0
    ? 'none'
    : nonzero.map((row) => `${row.tier}/${row.carrier}/${row.delay_min}=${formatFixed(row.median_cached_ratio, 4)}`).join(', ');
  const gaps = [...summary.stale_chain_gap]
    .sort((left, right) => compareText(String(left.carrier), String(right.carrier)))
    .map((gap) => `${gap.carrier} ${gap.verdict}`)
    .join(', ');
  const reasons = Array.isArray(summary.verdict_reasons) && summary.verdict_reasons.length > 0
    ? `; reasons ${summary.verdict_reasons.join('; ')}`
    : '';
  return [
    `verdict ${summary.verdict}`,
    `segments ${segments.map((row) => segmentClause(row)).join('; ')}`,
    `archive TTL groups ${ttl.length}; median cached/prompt 0 on ${zeros.length}/${measured.length}; non-zero medians ${nonzeroText}`,
    `stale_chain_gap ${gaps}`,
    `keep_warm ${summary.keep_warm?.verdict}`,
    `stampede ${summary.stampede?.verdict} cached_positive ${summary.stampede?.cached_positive}/${summary.stampede?.n}`,
    `singleflight ${summary.singleflight?.verdict} api_calls ${summary.singleflight?.api_calls ?? 'n/a'}`,
    `probes_outside_grace ${summary.probes_outside_grace?.length ?? 0}${reasons}`,
  ].join('; ');
}

/**
 * @param {object|undefined} row
 * @returns {string}
 */
function reasonText(row) {
  return Array.isArray(row?.reasons) && row.reasons.length > 0 ? row.reasons.join(',') : 'unspecified';
}

/**
 * @param {object} row
 * @returns {string}
 */
function pilotTtlClause(row) {
  // * An unattempted conditional Direct pair was never sent. It is not a transport failure.
  if (row.measured === false) {
    const state = row.conditional === true ? 'conditional not attempted' : 'missing group';
    return `${row.route} ${row.carrier} ${state}; no measurement`;
  }
  if (row.usable === true) {
    return `${row.route} ${row.carrier} usable cached/prompt ${formatFixed(row.cached_ratio, 4)} cached ${formatCount(row.cached_tokens, 1)}`;
  }
  const reasons = reasonText(row);
  if (row.transport_error === true) return `${row.route} ${row.carrier} transport error ${reasons}`;
  return `${row.route} ${row.carrier} unusable ${reasons}`;
}

/**
 * @param {object} gap
 * @returns {string}
 */
function gapClause(gap) {
  const ratio = (slot) => formatFixed(slot?.median_cached_ratio, 4);
  const cached = (slot) => formatCount(slot?.median_cached_tokens, 1);
  return `${gap.tier}/${gap.carrier} ${gap.verdict} ratio5 ${ratio(gap.delay_5)} ratio30 ${ratio(gap.delay_30)} cached5 ${cached(gap.delay_5)} cached30 ${cached(gap.delay_30)}`;
}

/**
 * @param {object|undefined} row
 * @returns {string}
 */
function probeUsage(row) {
  const request = row?.request;
  if (!request) return 'usage no measurement';
  return `usage prompt ${formatCount(request.prompt_tokens, 0)} completion ${formatCount(request.completion_tokens, 0)} cached ${formatCount(request.cached_tokens, 0)}`;
}

/**
 * @param {object} summary
 * @returns {string}
 */
function keepClause(summary) {
  const keep = summary.keep_warm ?? {};
  const rows = Array.isArray(keep.measurements) ? keep.measurements : [];
  const body = rows.length === 0
    ? 'probes none'
    : rows.map((row) => `${row.logical_id} ${row.measured === false ? 'no measurement' : row.bucket} ${probeUsage(row)}`).join('; ');
  return `keep_warm ${keep.verdict ?? 'n/a'}; ${body}`;
}

/**
 * A usable identical control below 0.50 leaves later mutations unverified.
 * @param {object[]} rows
 * @returns {boolean}
 */
function identicalIsValidNegative(rows) {
  const control = rows.find((row) => row.arm === 'identical');
  return control?.usable === true && !(control.cached_ratio >= 0.5);
}

/**
 * @param {object[]} rows
 * @returns {string}
 */
function invalidationClause(rows) {
  const list = [...rows].sort((left, right) => compareText(String(left.logical_id), String(right.logical_id)));
  if (list.length === 0) return 'invalidation map none';
  const control = list.find((row) => row.arm === 'identical');
  const negative = identicalIsValidNegative(list);
  let controlText = 'positive control absent';
  if (control && control.usable !== true) controlText = `positive control ${control.logical_id} unusable ${reasonText(control)}`;
  else if (control && negative) {
    controlText = `positive control ${control.logical_id} measured negative cached/prompt ${formatFixed(control.cached_ratio, 4)}`;
  } else if (control) {
    controlText = `positive control ${control.logical_id} cached/prompt ${formatFixed(control.cached_ratio, 4)}`;
  }
  const arms = list.map((row) => {
    if (negative && row.arm !== 'identical') return `${row.logical_id} unverified reasons ${reasonText(row)}`;
    if (row.measured === false) return `${row.logical_id} no measurement`;
    if (row.usable === true) return `${row.logical_id} ${row.bucket} cached/prompt ${formatFixed(row.cached_ratio, 4)}`;
    return `${row.logical_id} unusable ${reasonText(row)}`;
  });
  const caveat = negative ? '; mutations unverified' : '';
  return `invalidation ${controlText}; ${arms.join('; ')}${caveat}`;
}

/**
 * @param {object[]} rows
 * @returns {string}
 */
function partialClause(rows) {
  const list = [...rows].sort((left, right) => compareText(String(left.logical_id), String(right.logical_id)));
  if (list.length === 0) return 'partial none';
  const body = list.map((row) => {
    if (row.measured === false) return `${row.logical_id} no measurement`;
    return `${row.logical_id} bucket ${row.bucket} cached/prompt ${formatFixed(row.cached_ratio, 4)}`;
  }).join('; ');
  return `partial ${body}`;
}

/**
 * @param {object} row
 * @returns {string}
 */
function wordingClause(row) {
  if (row.complete !== true) return `${row.route} wording no measurement`;
  return [
    `${row.route} wording`,
    `prompt ${formatCount(row.neutral?.prompt_tokens, 0)} observed ${formatCount(row.legacy?.prompt_tokens, 0)}`,
    `delta_prompt_tokens ${formatCount(row.pair?.delta_prompt_tokens, 0)}`,
    `delta_completion_tokens ${formatCount(row.delta_completion_tokens, 0)}`,
    `delta_candidate_tokens ${formatCount(row.delta_candidate_tokens, 0)}`,
    `delta_cached_tokens ${formatCount(row.delta_cached_tokens, 0)}`,
    'causal mechanism unresolved',
  ].join(' ');
}

/**
 * @param {object} summary
 * @returns {string}
 */
function missingClause(summary) {
  const ids = Array.isArray(summary.missing_probes) ? summary.missing_probes : [];
  if (ids.length === 0) return 'missing probes 0';
  /** @type {Map<string, object>} */
  const known = new Map();
  const pools = [
    ...(summary.unusable_ttl ?? []),
    ...(summary.invalidation_map ?? []),
    ...(summary.partial ?? []),
    ...(summary.keep_warm?.measurements ?? []),
  ];
  for (const row of pools) {
    if (row?.logical_id) known.set(row.logical_id, row);
  }
  const parts = [...ids].sort(compareText).map((id) => {
    const row = known.get(id);
    if (!row || row.measured === false || !row.request) return `${id} missing group; no measurement`;
    if (row.transport_error === true) return `${id} transport error ${reasonText(row)}`;
    return `${id} unusable ${reasonText(row)}`;
  });
  return `missing probes ${ids.length}; ${parts.join('; ')}`;
}

/**
 * @param {object[]|null} records
 * @returns {string}
 */
function cacheV2Outcome(records) {
  // * Pilot and refined TTL are reported only from a present journal. Absence is not ratio 0 and not GO.
  if (records == null) return 'NOT MEASURED. Journal absent. Pilot TTL, refined TTL, and GO are not inferred.';
  if (records.length === 0) return 'NOT MEASURED. Journal is present and empty. No GO is inferred.';
  const summary = summarizeV2(records);
  const pilotTtl = [...(summary.pilot?.ttl ?? [])].sort((left, right) => compareText(String(left.route), String(right.route))
    || compareText(String(left.carrier), String(right.carrier))
    || compareText(String(left.cell_id ?? ''), String(right.cell_id ?? '')));
  const limitations = Array.isArray(summary.pilot?.route_limitations) ? summary.pilot.route_limitations : [];
  const refined = [...(summary.ttl ?? [])].filter((row) => row.meters > 0);
  const refinedText = refined.length === 0
    ? `refined TTL ${summary.stage_2_status}; usable meters 0; no cached ratio is reported`
    : `refined TTL ${summary.stage_2_status}; ${refined.map((row) => `${row.tier} ${row.carrier} ${row.delay_min}min meters ${row.meters}/${row.planned} median cached/prompt ${formatFixed(row.median_cached_ratio, 4)}`).join('; ')}`;
  const limitationText = limitations.length > 0 ? [...limitations].sort(compareText).join(',') : 'none';
  const gaps = [...(summary.stale_chain_gap ?? [])].sort((left, right) => compareText(String(left.carrier), String(right.carrier))
    || compareText(String(left.tier), String(right.tier)));
  const wording = [...(summary.pilot?.wording ?? [])].sort((left, right) => compareText(String(left.route), String(right.route)));
  const gapText = gaps.length === 0 ? 'stale_chain_gap none' : `stale_chain_gap ${gaps.map((gap) => gapClause(gap)).join('; ')}`;
  const wordingText = wording.length === 0 ? 'wording none' : wording.map((row) => wordingClause(row)).join('; ');
  return [
    `pilot ${summary.pilot?.verdict ?? 'n/a'}`,
    `route limitations ${limitationText}`,
    pilotTtl.length === 0 ? 'pilot TTL none' : `pilot TTL ${pilotTtl.map((row) => pilotTtlClause(row)).join('; ')}`,
    refinedText,
    gapText,
    keepClause(summary),
    invalidationClause(summary.invalidation_map ?? []),
    partialClause(summary.partial ?? []),
    wordingText,
    missingClause(summary),
  ].join('; ');
}

/**
 * @param {object} summary
 * @param {string} id
 * @returns {object|null}
 */
function photoArm(summary, id) {
  return summary.policies?.[id] ?? summary.extras?.[id] ?? null;
}

/**
 * @param {object} summary
 * @returns {string}
 */
function photosOutcome(summary) {
  const winner = photoArm(summary, summary.winner);
  const allHigh = photoArm(summary, 'all_high');
  const sheet = photoArm(summary, 'contact_sheet');
  const caption = photoArm(summary, 'caption_recall');
  const phash = photoArm(summary, 'phash_dedup');
  const age = photoArm(summary, 'age_high_low');
  const winnerText = winner
    ? `winner ${summary.winner} exact ${formatFixed(winner.exact_rate, 4)} saving vs all_high ${formatRatioPct(winner.photo_token_saving_vs_all_high, 2, false)} basis ${winner.photo_token_saving_basis ?? 'n/a'} cost_per_solved ${formatMaybeUsd(winner.cost_per_solved)}`
    : `winner ${summary.winner ?? 'none'}`;
  const ageText = age
    ? `age_high_low cache hits ${age.cache_control_hits}/${age.cache_paired_chats} -> ${age.cache_aged_hits}/${age.cache_paired_chats}; spend delta ${formatRatioPct(age.cache_spend_delta_ratio, 2, true)}; paired ${age.cache_paired_chats}; below_floor ${age.cache_below_floor}; broken ${age.cache_prefix_broken === true}`
    : 'age_high_low absent';
  const interference = Object.values(summary.extras ?? {})
    .filter((arm) => typeof arm?.arm === 'string' && arm.arm.startsWith('interference_'))
    .sort((left, right) => Number(left.arm.slice('interference_'.length)) - Number(right.arm.slice('interference_'.length)));
  const interferenceText = interference.length === 0
    ? 'interference absent'
    : `interference ${interference.map((arm) => `${arm.arm} exact ${formatFixed(arm.exact_rate, 4)} cost_per_solved ${formatMaybeUsd(arm.cost_per_solved)}`).join('; ')}`;
  const diagnosis = Array.isArray(summary.diagnosis_required) && summary.diagnosis_required.length > 0
    ? `; diagnosis ${summary.diagnosis_required.join(',')}`
    : '';
  return [
    `verdict ${summary.verdict}`,
    winnerText,
    `all_high cost_per_solved ${formatMaybeUsd(allHigh?.cost_per_solved)} exact ${formatFixed(allHigh?.exact_rate, 4)}`,
    `contact_sheet cost_per_solved ${formatMaybeUsd(sheet?.cost_per_solved)} exact ${formatFixed(sheet?.exact_rate, 4)}`,
    `caption_recall exact ${formatFixed(caption?.exact_rate, 4)}`,
    `phash_dedup false_merges ${phash?.false_merges ?? 'n/a'}`,
    ageText,
    interferenceText + diagnosis,
  ].join('; ');
}

/**
 * @param {object[]} records
 * @param {string} arm
 * @returns {string}
 */
function storedPromptSpan(records, arm) {
  /** @type {number[]} */
  const values = [];
  for (const row of records) {
    if (!row || row.event !== 'result' || row.arm !== arm || row.ok !== true) continue;
    if (!Number.isInteger(row.http_status) || row.http_status < 200 || row.http_status >= 300) continue;
    const tokens = finiteNumber(row.usage?.prompt_tokens);
    if (tokens != null) values.push(tokens);
  }
  if (values.length === 0) return `${arm} stored prompt_tokens n=0`;
  values.sort((left, right) => left - right);
  const min = values[0];
  const max = values[values.length - 1];
  const mid = Math.floor(values.length / 2);
  const median = values.length % 2 === 1 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
  const body = min === max
    ? formatCount(min, 4)
    : `median ${formatCount(median, 4)} range ${formatCount(min, 4)}..${formatCount(max, 4)}`;
  return `${arm} stored prompt_tokens n=${values.length} ${body}`;
}

/**
 * @returns {number|null}
 */
function cascadeTableRows() {
  const first = buildFixtures().cascade?.[0];
  if (Array.isArray(first?.plainLines) && first.plainLines.length > 0) return first.plainLines.length;
  return null;
}

/**
 * @param {object} summary
 * @param {object[]} records
 * @returns {string}
 */
function cascadeOutcome(summary, records) {
  const rows = cascadeTableRows();
  const rowText = rows == null ? 'table rows unavailable' : `small ${rows}-row tables`;
  const low = summary.cascade?.observed_low;
  const toHigh = summary.cascade?.escalated_to_high;
  const toText = summary.cascade?.escalated_to_text;
  const escalation = !low
    ? `escalations unmeasured (observed low ${low ?? 'n/a'})`
    : toHigh === 0 && toText === 0
      ? `no escalations (high 0/${low}, text 0/${low})`
      : `escalations to high ${toHigh}/${low}, to text ${toText}/${low}`;
  const reasons = Array.isArray(summary.reasons) && summary.reasons.length > 0
    ? `; reasons ${summary.reasons.join(',')}`
    : '';
  return [
    `verdict ${summary.verdict}`,
    `limitation: ${rowText}; ${escalation}`,
    storedPromptSpan(records, 'direct_text'),
    storedPromptSpan(records, 'cascade_low'),
    `cascade vs direct ${formatPoints(summary.percent_delta_vs_direct, 2)}`,
    `cascade vs g4t ${formatPoints(summary.percent_delta_vs_g4t, 2)}`,
    `cost_per_solved cascade ${formatMaybeUsd(summary.cascade?.usd_per_solved)} direct ${formatMaybeUsd(summary.direct_text?.usd_per_solved)} g4t ${formatMaybeUsd(summary.g4t_low_noesc?.usd_per_solved)}`,
    `false conflicts neutral ${formatFixed(summary.false_conflict_rate?.neutral, 4)} reference ${formatFixed(summary.false_conflict_rate?.reference, 4)}`,
    `checksum collisions ${summary.cascade?.collision_stops ?? 'n/a'}`,
    `SEC3 reasoning-delta median ${formatCount(summary.sec3?.reasoning_delta_median, 1)} on ${summary.sec3?.pairs_with_reasoning ?? 'n/a'}/${summary.sec3?.pairs_observed ?? 'n/a'} pairs${reasons}`,
  ].join('; ');
}

/**
 * @param {object} arm
 * @param {string} id
 * @returns {string}
 */
function prefixClause(arm, id) {
  if (!arm) return `${id} absent`;
  const floor = arm.prefix_below_4096 == null
    ? 'unmeasured'
    : arm.prefix_below_4096
      ? 'measured cached median below floor'
      : 'measured cached median not below floor';
  return [
    id,
    `prompt median ${formatCount(arm.prompt_tokens?.median, 4)}`,
    `cached median ${formatCount(arm.cached_tokens_median, 4)}`,
    `prefix_est median ${formatCount(arm.prefix_tokens_est?.median, 4)} (${arm.prefix_tokens_est?.measures ?? 'chars/2.86'})`,
    `compared cached ${formatCount(arm.cached_prefix?.compared_to_floor, 4)}`,
    `floor ${formatCount(arm.cached_prefix?.floor, 0)}`,
    floor,
  ].join(' ');
}

/**
 * @param {object} summary
 * @returns {string}
 */
function stackOutcome(summary) {
  const sameExact = ARMS.every((id) => {
    const arm = summary.arms?.[id];
    const first = summary.arms?.[ARMS[0]];
    return arm && first && arm.n === first.n && arm.exact_count === first.exact_count;
  });
  const first = summary.arms?.[ARMS[0]];
  const exactText = sameExact && first
    ? `exact ${first.exact_count}/${first.n} on ${ARMS.length} arms`
    : ARMS.map((id) => {
      const arm = summary.arms?.[id];
      return arm ? `${id} ${arm.exact_count}/${arm.n}` : `${id} absent`;
    }).join(', ');
  const coerced = COERCED_ARMS.map((id) => {
    const arm = summary.arms?.[id];
    if (!arm) return `${id} absent`;
    const ratio = arm.n > 0 ? arm.type_coerced_count / arm.n : null;
    return `${id} type_coerced ${arm.type_coerced_count}/${arm.n} (${formatRatioPct(ratio, 1, false)})`;
  }).join('; ');
  const prefixes = PREFIX_ARMS.map((id) => prefixClause(summary.arms?.[id], id)).join('; ');
  const warned = Array.isArray(summary.prefix_below_4096?.arms) && summary.prefix_below_4096.arms.length > 0
    ? summary.prefix_below_4096.arms.join(',')
    : 'none';
  const provenance = summary.retrieval_provenance;
  const caveat = typeof provenance?.caveat === 'string' ? provenance.caveat : 'n/a';
  return [
    `verdict ${summary.verdict}`,
    exactText,
    `savings step1_schema vs old_full_schema ${formatPoints(summary.savings_pct?.step1_schema_vs_old_full_schema, 2)}`,
    `cost_per_solved step1_schema ${formatMaybeUsd(summary.arms?.step1_schema?.cost_per_solved)} old_full_schema ${formatMaybeUsd(summary.arms?.old_full_schema?.cost_per_solved)}`,
    coerced,
    prefixes,
    `prefix_below_floor warning ${summary.prefix_below_4096?.warning === true} arms ${warned}`,
    summary.prefix_below_4096?.basis ?? 'floor basis n/a',
    `false_sanctions ${summary.gate?.candidate_false_sanctions?.count ?? 'n/a'}`,
    `retrieval ${provenance?.source ?? 'n/a'}; conv-meadow/K03 shown on exact rows ${provenance?.conv_meadow_k03_shown_on_exact_rows ?? 'n/a'}`,
    `BM25 caveat: ${caveat}`,
  ].join('; ');
}

/**
 * @param {object[]} records
 * @returns {string}
 */
function batchOutcome(records) {
  const results = records.filter((row) => row?.event === 'result');
  const exact = results.filter((row) => row.exact === true).length;
  const cachedNull = results.filter((row) => row.usage?.cached_tokens == null).length;
  const summaries = records.filter((row) => row?.event === 'summary');
  const turnaround = summaries.length === 0 ? null : finiteNumber(summaries[summaries.length - 1].turnaround_ms);
  const turnaroundText = turnaround == null ? 'turnaround_ms n/a' : `stored summary turnaround_ms ${turnaround}`;
  return `stored exact flag ${exact}/${results.length} result rows; ${turnaroundText}; cached_tokens null ${cachedNull}/${results.length}. Exact is the stored flag, not a second grade.`;
}

/**
 * @param {string} kind
 * @param {object[]} records
 * @param {object} summary
 * @returns {string}
 */
function outcomeFor(kind, records, summary) {
  if (kind === 'photos') return photosOutcome(summary);
  if (kind === 'video') return videoOutcome(records);
  if (kind === 'cache') {
    return Array.isArray(summary.segment) ? legacyCacheOutcome(summary) : cacheV2Outcome(records);
  }
  if (kind === 'cascade') return cascadeOutcome(summary, records);
  if (kind === 'stack') return stackOutcome(summary);
  if (kind === 'batch') return batchOutcome(records);
  throw new Error(`unknown journal kind ${kind}`);
}

/**
 * @param {string} kind
 * @param {object[]} records
 * @returns {object|null}
 */
function summarizeKind(kind, records) {
  if (kind === 'photos') return summarizePhotos(records);
  if (kind === 'video') return null;
  if (kind === 'cache') return summarizeCache(records);
  if (kind === 'cascade') return summarizeCascade(records);
  if (kind === 'stack') return summarizeRecords(records);
  if (kind === 'batch') return null;
  throw new Error(`unknown journal kind ${kind}`);
}

/**
 * @param {{ wave: string, file: string, ledger: object, outcome: string }} row
 * @returns {string}
 */
function tableRow(row) {
  return `| ${md(row.wave)} | ${md(row.file)} | ${md(`${recordsClause(row.ledger)}; ${spendClause(row.ledger)}`)} | ${md(row.outcome)} |`;
}

/**
 * Builds the Markdown insertion block for one journal directory.
 * @param {string} journalDir Directory that holds the raw-w1 journals. Defaults to this file's directory when the CLI omits --journal-dir.
 * @returns {string}
 */
export function renderW1Report(journalDir) {
  if (typeof journalDir !== 'string' || journalDir.length === 0) {
    throw new TypeError('journalDir must be a non-empty string');
  }
  let info;
  try {
    info = statSync(journalDir);
  } catch {
    throw new Error('journal directory is missing or not a directory');
  }
  if (!info.isDirectory()) throw new Error('journal directory is missing or not a directory');

  /** @type {Map<string, { records: object[], ledger: object, outcome: string }>} */
  const loaded = new Map();
  for (const spec of REQUIRED_JOURNALS) {
    const records = readJournal(journalDir, spec.file, true);
    const summary = summarizeKind(spec.kind, records);
    loaded.set(spec.file, {
      records,
      ledger: ledgerOf(records),
      outcome: outcomeFor(spec.kind, records, summary),
    });
  }

  /** @type {{ wave: string, file: string, ledger: object, outcome: string }[]} */
  const rows = [];
  for (const spec of REQUIRED_JOURNALS) {
    const item = loaded.get(spec.file);
    rows.push({ wave: spec.wave, file: spec.file, ledger: item.ledger, outcome: item.outcome });
    const follow = OPTIONAL_V2.find((entry) => entry.after === spec.file);
    if (!follow) continue;
    const records = readJournal(journalDir, follow.file, false);
    const outcome = follow.file === 'raw-w1-2-b1-v2.jsonl'
      ? b1FollowUpOutcome(records)
      : cacheV2Outcome(records);
    const ledger = records == null
      ? {
        records: 0,
        events: new Map(),
        resultRows: 0,
        attemptsSum: 0,
        attemptsSeen: 0,
        unpriced: 0,
        both: 0,
        nanos: { observed: 0, estimatedDirect: 0, estimatedOther: 0, held: 0 },
        chosenNano: 0,
        counts: { observed: 0, estimatedDirect: 0, estimatedOther: 0, held: 0 },
        otherRoutes: new Set(),
        absent: true,
      }
      : ledgerOf(records);
    rows.push({ wave: follow.wave, file: follow.file, ledger, outcome });
  }

  const lines = [
    RESULTS_TABLE_START,
    '<!-- Replace the Markdown table under "### Результаты V5-W1" in CYRILLIC_GEMINI4_RESEARCH_REPORT.md. Leave the methodology paragraphs. This block is the measured ledger, not a second methods section. -->',
    '',
    '| Wave | Journal | Records / spend | Measured outcome |',
    '|---|---|---|---|',
  ];
  for (const row of rows) {
    if (row.ledger.absent) {
      lines.push(`| ${md(row.wave)} | ${md(row.file)} | journal absent | ${md(row.outcome)} |`);
      continue;
    }
    lines.push(tableRow(row));
  }
  const requiredNano = REQUIRED_JOURNALS.reduce((sum, spec) => sum + chosenNano(loaded.get(spec.file).ledger), 0);
  const v2Rows = rows.filter((row) => OPTIONAL_V2.some((entry) => entry.file === row.file));
  const presentV2 = v2Rows.filter((row) => !row.ledger.absent);
  const v2Nano = presentV2.reduce((sum, row) => sum + chosenNano(row.ledger), 0);
  const v2State = presentV2.length === 0
    ? 'no present v2 journal is added'
    : `present v2 journals ${presentV2.map((row) => row.file).join(', ')} chosen ${formatUsd(v2Nano)}`;
  lines.push('');
  lines.push(`Required journals raw-w1-1..5 and raw-batch-probe chosen ${formatUsd(requiredNano)}. ${v2State}. Discarded-429 cost is outside this table.`);
  lines.push(RESULTS_TABLE_END);

  /** @type {{ file: string, ledger: object }[]} */
  const discarded = [];
  for (const name of DISCARDED_FILES) {
    const records = readJournal(journalDir, name, false);
    if (records == null) continue;
    discarded.push({ file: name, ledger: ledgerOf(records) });
  }
  if (discarded.length > 0) {
    lines.push('');
    lines.push(DISCARDED_START);
    lines.push('<!-- Archive cost only. These rows are not wave verdicts and are not included in the result-table chosen sum. -->');
    lines.push('');
    lines.push('| Archive | Records / spend |');
    lines.push('|---|---|');
    for (const row of discarded) {
      lines.push(`| ${md(row.file)} | ${md(`${recordsClause(row.ledger)}; ${spendClause(row.ledger)}`)} |`);
    }
    const discardedNano = discarded.reduce((sum, row) => sum + chosenNano(row.ledger), 0);
    lines.push('');
    lines.push(`Discarded-429 chosen ${formatUsd(discardedNano)}. Not included in the wave ledger above.`);
    lines.push(DISCARDED_END);
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * @param {string[]} argv
 * @returns {{ help: boolean, dir: string|null }}
 */
function parseArgs(argv) {
  let dir = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') return { help: true, dir: null };
    if (arg === '--live' || arg === '--network') throw new Error(`refused ${arg}`);
    if (arg === '--journal-dir') {
      const value = argv[index + 1];
      if (typeof value !== 'string' || value.length === 0 || value.startsWith('--')) {
        throw new Error('--journal-dir requires a directory');
      }
      dir = value;
      index += 1;
      continue;
    }
    throw new Error(`unknown argument ${arg}`);
  }
  return { help: false, dir };
}

/**
 * @returns {boolean}
 */
function isDirectCli() {
  const entry = process.argv[1];
  if (typeof entry !== 'string' || entry.length === 0) return false;
  const here = fileURLToPath(import.meta.url);
  const absolute = entry.startsWith('\\\\') || /^[a-zA-Z]:[\\/]/u.test(entry) ? entry : join(process.cwd(), entry);
  return here.replace(/\\/gu, '/').toLowerCase() === absolute.replace(/\\/gu, '/').toLowerCase();
}

if (isDirectCli()) {
  try {
    const parsed = parseArgs(process.argv.slice(2));
    if (parsed.help) {
      process.stdout.write(`${HELP}\n`);
    } else {
      const directory = parsed.dir ?? HERE;
      process.stdout.write(renderW1Report(directory));
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
