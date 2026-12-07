import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { percentile } from '../v3/p0-audit.mjs';
import { ciCells, DIAGNOSTIC, STAGE_A } from './w1-ci.mjs';
import { memoryCells } from './w1-memory.mjs';
import { OUTPUT_BOUND } from './w1-repeat-10k.mjs';
import { charged, fileFor, loadPhase, PHASE_LIMIT, W64_RESERVE } from './w1-runner.mjs';
import { stackCells, STACK_WAVE } from './w1-stack.mjs';
import { DIRECT, REPEATS, repeatCells } from './w2-repeat-plan.mjs';
import { cells as w3Cells, LOW_10K, RERUN, ticket } from './w3-plan.mjs';
import { buildPlan as w4Plan, REPEAT as W4_REPEAT, WAVE as W4 } from './w4-plan.mjs';
import { buildPlan as w5Plan, REPEAT as W5_REPEAT, WAVE as W5 } from './w5-plan.mjs';
import { LIMITS as FUNCTIONAL } from './w5-functional-plan.mjs';

const help = `Usage: node eval/cyrillic-gemini4/v4/cap-audit.mjs [--markdown | --help]
Read the complete local v4 phase. JSON by default, compact Markdown with --markdown.
Attempts count reservations, including uncertain delivery. No network or model calls.`;
const sum = (rows, value) => rows.reduce((total, row) => total + value(row), 0);
const count = (rows, predicate) => rows.filter(predicate).length;
const groups = (rows, key, summarize) => Object.fromEntries(
  [...Map.groupBy(rows, key)].map(([k, group]) => [k, summarize(group)]),
);
const usd = (amount) => amount / 1e9;
const ratio = (n, d) => d ? n / d : null;

// * Sum the decimal observations before any rounding. The operational ledger separately rounds each debit up.
function decimalTotal(rows) {
  const terms = rows.map(({ result }) => {
    const [mantissa, exponent = '0'] = String(result.observed_usd).split('e');
    const [whole, fraction = ''] = mantissa.split('.');
    return { units: BigInt(whole + fraction), power: Number(exponent) - fraction.length };
  });
  const scale = Math.min(0, ...terms.map((t) => t.power));
  const total = terms.reduce((s, t) => s + t.units * 10n ** BigInt(t.power - scale), 0n);
  return Number(`${total}e${scale}`);
}

function billing(rows) {
  const direct = rows.filter((r) => DIRECT.has(r.reserve.wave));
  const router = rows.filter((r) => !DIRECT.has(r.reserve.wave));
  const reported = router.filter((r) => r.result?.observed_usd != null);
  const provisional = (r) => ['ambiguous', 'policy_stop'].includes(r.result.status);
  const known = reported.filter((r) => !provisional(r));
  const estimated = direct.filter((r) => r.result?.estimated_nusd != null);
  const debit = sum(rows, charged);
  const rounded = sum(known, charged);
  return { attempts: rows.length, batch_gets: sum(direct, (r) => r.polls ?? 0),
    openrouter: { settled: known.length, measured_usd: decimalTotal(known), rounded_nusd: rounded, rounded_usd: usd(rounded),
      provisional: count(reported, provisional), provisional_usd: decimalTotal(reported.filter(provisional)),
      unknown: router.length - reported.length, held_nusd: sum(router, charged) - rounded },
    google: { attempts: direct.length, estimated: estimated.length, unknown: direct.length - estimated.length,
      estimated_usd: usd(sum(estimated, (r) => r.result.estimated_nusd)), held_nusd: sum(direct, charged) },
    held_nusd: debit - rounded, held_usd: usd(debit - rounded), accounted_nusd: debit, accounted_usd: usd(debit) };
}

// * Preserve transport, model finish and grading as separate axes. Direct Google includes thoughts in its normalized output.
function observation({ reserve: a, result: r }) {
  const output = DIRECT.has(a.wave) ? r?.completion_tokens : r?.usage.completion_tokens;
  const length = r?.diagnostics?.length === true || r?.outcome === 'truncated' || r?.reason === 'truncated'
    || [r?.finish, r?.native_finish, r?.incomplete_reason].some((v) => ['length', 'MAX_TOKENS', 'max_output_tokens'].includes(v));
  const completed = !length && (r?.model_completed ?? (r?.status === 'completed' || r?.status === 'unverified'
    || (r?.status === 'failed' && r.finish === 'stop')));
  let exact = r?.score?.exact ?? null;
  if (a.wave === W4 || a.wave === W4_REPEAT.wave) {
    exact = r?.status === 'completed' && a.targets.every((v, i) => r.slots[i] === (v === null ? 'refused' : 'matched'));
  }
  if (a.wave === W5 || a.wave === W5_REPEAT.wave || FUNCTIONAL.has(a.wave)) exact = r?.status === 'completed' && r.slots.exact;
  return { wave: a.wave, id: a.id, cap: a.completion_bound, arm: a.arm, status: r?.status ?? 'unresolved',
    reason: r?.reason ?? null, http: r?.http_status ?? null, verified: r?.route.verification === 'verified',
    length, at_cap: output === a.completion_bound, completed, exact: completed ? exact : null,
    output: output ?? null, reasoning: r?.usage.reasoning_tokens ?? null };
}

function distribution(rows, field) {
  const measured = rows.filter((r) => Number.isSafeInteger(r[field]));
  const values = measured.map((r) => r[field]);
  const max = values.length ? Math.max(...values) : null;
  const peak = measured.find((r) => r[field] === max);
  return { n: values.length, missing: rows.length - values.length, p95: percentile(values, 0.95), max,
    example: peak ? { wave: peak.wave, id: peak.id } : null };
}

function generation(rows) {
  const pending = count(rows, (r) => r.status === 'unresolved');
  return { attempts: rows.length, results: rows.length - pending, pending,
    no_http_result: count(rows, (r) => r.http === null && r.status !== 'unresolved'),
    http_rejected: count(rows, (r) => r.http !== null && (r.http < 200 || r.http >= 300)),
    completed: count(rows, (r) => r.completed), completed_verified_route: count(rows, (r) => r.completed && r.verified),
    completed_with_failure: count(rows, (r) => r.completed && r.status === 'failed'),
    length: count(rows, (r) => r.length), at_cap: count(rows, (r) => r.at_cap),
    at_cap_without_length: count(rows, (r) => r.at_cap && !r.length),
    other_incomplete: count(rows, (r) => !r.length && !r.completed),
    output: distribution(rows, 'output'), reasoning: distribution(rows, 'reasoning') };
}

/** Reuse the registered manifests, including the conditional W3 legs and the unsent W1.3 control. */
function repeatPlans() {
  return new Map([
    ['w1.1', memoryCells()], [STAGE_A, ciCells(STAGE_A)], [DIAGNOSTIC, ciCells(DIAGNOSTIC)],
    [STACK_WAVE, stackCells().filter((c) => c.group === 'stack')],
    ...[...REPEATS.keys()].map((wave) => [wave.slice(0, -4), repeatCells(wave)]),
    ...[...RERUN.keys()].map((wave) => [wave, w3Cells(wave)]),
    [W4, w4Plan(W4_REPEAT.wave).jobs.map((j) => j.audit)],
    [W5, w5Plan(W5_REPEAT.wave).jobs.map((j) => j.audit)],
  ]);
}

const fields = ['model', 'provider_tag', 'endpoint', 'tier', 'api', 'arm', 'fixture', 'group', 'session', 'turn',
  'slot', 'attempt', 'effort', 'reasoning_wire', 'asset', 'resolution', 'processing', 'source_sha256', 'fs_sha256',
  'fixture_sha256', 'question_sha256', 'archive_sha256', 'schema_sha256', 'targets', 'sources', 'retrieval',
  'selection', 'chat', 'kind', 'bm25_chunk_indices', 'source_fixture_shown', 'target_page', 'g4t_pages',
  'answerable', 'reasoning', 'image_count', 'fallback', 'cache_off', 'prefix'];

// * The protocol changes wire/session hashes and can change earlier turns. The recorded task and treatment must agree.
function compareBindings(a, b) {
  for (const key of fields) {
    if (!isDeepStrictEqual(a[key], b[key])) throw new Error(`Changed ${key} for ${a.wave}/${a.id}.`);
  }
  for (const key of ['targets', 'task_sha256', 'archive_sha256', 'negative', 'archive_sent', 'source_images']) {
    if (!isDeepStrictEqual(a.context?.[key], b.context?.[key])) throw new Error(`Changed context.${key} for ${a.wave}/${a.id}.`);
  }
}

function match(wave, cells, inventory) {
  const old = inventory.get(wave);
  const current = inventory.get(wave + '-10k');
  const keys = new Set();
  const pairs = cells.map((cell) => {
    const id = RERUN.has(wave) ? ticket(cell.id, 1)
      : wave === W4 ? [cell.chat, cell.kind, cell.arm].join('/') : cell.id;
    const repeatId = RERUN.has(wave) ? id + '-10k' : id;
    if (keys.has(repeatId)) throw new Error(`Duplicate planned slot in ${wave}.`);
    keys.add(repeatId);
    const a = old.get(id);
    const b = current.get(repeatId);
    if (a && b) compareBindings(a.reserve, b.reserve);
    if ((a && a.reserve.completion_bound >= OUTPUT_BOUND) || (b && b.reserve.completion_bound !== OUTPUT_BOUND)) {
      throw new Error(`Unexpected cap in ${wave}/${id}.`);
    }
    const source = a ? observation(a) : null;
    const repeat = b ? observation(b) : null;
    const route = !a || !b ? 'unpaired' : !source.verified || !repeat.verified ? 'unverified'
      : a.reserve.fallback && a.result.route.provider !== (b.result.route.provider ?? b.result.route.selected?.provider)
        ? 'changed' : 'verified';
    const band = !repeat?.completed || repeat.output === null || !source ? 'unknown'
      : repeat.output > source.cap ? 'over' : 'within';
    const { model, api, provider_tag: provider } = (a ?? b)?.reserve ?? cell;
    const historyDifference = a && b && wave === 'w3.3' && ['assistant_turns', 'source_available']
      .some((key) => a.reserve.context[key] !== b.reserve.context[key]);
    const task = wave === 'w3.1' ? cell.group.replace(/\d+$/, '') : null;
    return { id, arm: cell.arm, stratum: [model, api, provider, task, cell.arm].filter(Boolean).join('/'),
      source, repeat, route, band, history_metadata_changed: Boolean(historyDifference) };
  });
  if ([...current.keys()].some((key) => !keys.has(key))) throw new Error(`Unregistered repeat in ${wave}.`);
  return pairs;
}

// * Score only common dispatches, separately for each treatment. A caption is an intermediate step without an exact grade.
function quality(pairs) {
  const comparable = pairs.filter((p) => p.source && p.repeat && p.arm !== 'caption' && p.route !== 'changed');
  const scores = (side) => {
    const rows = comparable.map((p) => p[side]);
    const solved = count(rows, (r) => r.exact === true);
    const completed = count(rows, (r) => r.completed);
    const ungraded = count(rows, (r) => r.completed && r.exact === null);
    return { solved, completed, ungraded_completed: ungraded, exact_itt: ratio(solved, rows.length),
      accuracy_completed: ungraded ? null : ratio(solved, completed) };
  };
  const graded = comparable.filter((p) => [p.source, p.repeat].every((r) => !r.completed || r.exact !== null));
  return { paired_itt: comparable.length, source: scores('source'), repeat: scores('repeat'),
    ungraded_pairs: comparable.length - graded.length,
    gained: count(graded, (p) => p.repeat.exact && !p.source.exact),
    lost: count(graded, (p) => p.source.exact && !p.repeat.exact) };
}

function cohort(pairs) {
  const repeats = pairs.map((p) => p.repeat).filter(Boolean);
  return { source: pairs.length, route_verified_pairs: count(pairs, (p) => p.route === 'verified'),
    route_unknown_pairs: count(pairs, (p) => p.route === 'unverified'), route_changed: count(pairs, (p) => p.route === 'changed'),
    unstarted: pairs.length - repeats.length, repeat: generation(repeats),
    over: count(pairs, (p) => p.band === 'over'), within: count(pairs, (p) => p.band === 'within'),
    unknown: count(pairs, (p) => p.band === 'unknown') };
}

function comparison(pairs) {
  const source = pairs.map((p) => p.source).filter(Boolean);
  const repeat = pairs.map((p) => p.repeat).filter(Boolean);
  const censored = pairs.filter((p) => p.source?.length);
  return { planned: pairs.length, source: generation(source), repeat: generation(repeat),
    history_metadata_changed: count(pairs, (p) => p.history_metadata_changed),
    paired: count(pairs, (p) => p.source && p.repeat), source_only: pairs.filter((p) => p.source && !p.repeat).map((p) => p.id),
    repeat_only: pairs.filter((p) => !p.source && p.repeat).map((p) => p.id),
    previous_length: cohort(censored), by_arm: groups(pairs, (p) => p.stratum, (arm) => {
      const lengths = arm.filter((p) => p.source?.length);
      return { common: quality(arm), previous_length: quality(lengths),
        repeat: generation(arm.map((p) => p.repeat).filter(Boolean)) };
    }), transitions: censored };
}

/** Build a reservation-level audit of a complete offline phase. Poll results already replace their Batch submission. */
export function auditCaps() {
  const active = 'w1.1-10k';
  const { inventory, phaseAccounted } = loadPhase(join(import.meta.dirname, fileFor(active)), active,
    memoryCells(), { captureInventory: true });
  const records = [...inventory.values()].flatMap((ledger) => [...ledger.values()]);
  const phase = billing(records);
  if (phase.accounted_nusd !== phaseAccounted) throw new Error('Phase debit does not reconcile.');
  const plans = repeatPlans();
  const comparisons = Object.fromEntries([...plans].map(([wave, cells]) => [wave, comparison(match(wave, cells, inventory))]));
  const category = ({ reserve: a }) => {
    if (a.protocol === LOW_10K) return 'cache_10k';
    if (DIRECT.has(a.wave)) return 'google_direct_and_batch';
    if (a.wave.startsWith('w4.optics')) return 'optics';
    if (FUNCTIONAL.has(a.wave)) return 'functional';
    if (!a.wave.endsWith('-10k')) return 'baseline';
    return plans.has(a.wave.slice(0, -4)) ? 'repeats' : 'supplements';
  };
  const rows = records.map((r) => ({ ...observation(r), category: category(r) }));
  if (rows.some((r) => (r.cap === OUTPUT_BOUND) !== (r.category !== 'baseline'))) throw new Error('Inconsistent cap group.');
  const baseline = rows.filter((r) => r.category === 'baseline');
  const bounded = rows.filter((r) => r.category !== 'baseline');
  const previous = Object.values(comparisons).flatMap((c) => c.transitions);
  const covered = new Set(previous.map(({ source: r }) => JSON.stringify([r.wave, r.id])));
  const missing = baseline.filter((r) => r.length && !covered.has(JSON.stringify([r.wave, r.id])));
  const overall = generation(bounded);
  const free = PHASE_LIMIT - W64_RESERVE - phaseAccounted;
  return { phase: { ...phase, protected_nusd: W64_RESERVE, free_nusd: free, free_usd: usd(free),
    by_wave: groups(records, (r) => r.reserve.wave, billing) },
    baseline: { ...generation(baseline), by_wave: groups(baseline, (r) => r.wave, generation) }, uncovered_length: missing,
    cap_10k: { ...overall, observed_insufficient: overall.length > 0 || bounded.some((r) => r.output > OUTPUT_BOUND),
      by_category: groups(bounded, (r) => r.category, generation),
      by_wave: groups(bounded, (r) => r.wave, generation),
      incomplete: bounded.filter((r) => !r.completed) },
    previous_length: { ...cohort(previous), by_route: groups(previous, (p) => p.route, cohort) },
    comparisons,
    limitations: [
      'Reservations are attempts. A missing HTTP response does not establish whether the request reached the provider.',
      'Output includes reasoning. P95 is linearly interpolated over measured rows. A missing counter stays unknown.',
      'Completed denotes model finish, including invalid answers and tool failures. Only observed exact grades count as solved.',
      'Google usage estimates are informational and already covered by held debits. Batch GETs are not new POSTs.',
      'Pairing preserves assigned routes. Unknown actual routes, timing, fresh prefixes, selection and changed W3 histories limit causal attribution.',
      'Quality is per common attempted arm only. W3 photo calls are individual legs, not end-to-end policies. No pooled accuracy or deployment verdict.',
    ] };
}

function markdown(report) {
  const tokens = (d) => d.n ? `${d.n} · ${Number(d.p95.toFixed(2))} / ${d.max}` : '0 · —';
  const row = (name, group) => {
    const r = group.repeat;
    return `| ${name} | ${group.source} | ${group.route_verified_pairs} | ${r.attempts} / ${r.completed} / ${r.length} | ${group.over} / ${group.within} / ${group.unknown} | ${tokens(r.output)} | ${tokens(r.reasoning)} |`;
  };
  return [
    '| Прежние усечения | Исходно | Маршрут подтверждён в паре | Повторено / завершено / length | Выше / в пределах / неизвестно | Выход n · p95 / max | Reasoning n · p95 / max |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...Object.entries(report.comparisons).map(([key, data]) => row(key, data.previous_length)),
    row('Всего в плане повторов', report.previous_length),
    '', `Исходных length вне плана повторов — ${report.uncovered_length.length}.`,
    '', '| Все попытки с лимитом 10 000 | Попытки / завершения / length | Выход n · p95 / max | Reasoning n · p95 / max |',
    '| --- | ---: | ---: | ---: |',
    ...Object.entries({ ...report.cap_10k.by_category, 'Всего': report.cap_10k }).map(([key, r]) =>
      `| ${key} | ${r.attempts} / ${r.completed} / ${r.length} | ${tokens(r.output)} | ${tokens(r.reasoning)} |`),
  ].join('\n');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const { values } = parseArgs({ options: { markdown: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
    if (values.help) console.log(help);
    else {
      const report = auditCaps();
      console.log(values.markdown ? markdown(report) : JSON.stringify(report, null, 2));
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
