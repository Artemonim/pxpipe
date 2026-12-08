import { realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { levenshtein } from '../../lib/diff.mjs';
import { DailyBudgetGuard, DEFAULT_MAX_TOKENS, estimateDirectCostUsd } from './budget-v5.mjs';
import { dispatchDirectGoogle, MODELS, pacedRetry, PACING_CHARS_PER_TOKEN } from './client-v5.mjs';
import { assertBudget, createJournal, loadBudgetFromJournals, makeResultRecord, withJournalLock } from './journal-v5.mjs';
import { parseModelJson } from './json-parse.mjs';
import { budgetJournalPaths, INVALID_MIN_N, INVALID_RATE } from './w2a-direct.mjs';
import { cer } from './w1-video.mjs';
import { denseLayout, geometry, HYBRID_TAIL_LIMIT, prepareSubstrate } from './w2a-optics-render.mjs';
import { canonical, digest, documentFixture, fontText, NATIVE_SIZES, opticalChart, range, receiptFixture } from './w2a-optics-fixtures.mjs';

export const HERE = fileURLToPath(new URL('.', import.meta.url));
export const WAVE = 'V5-W2.2', PROTOCOL = 'V5-W2.2-optics-1';
const STAGE_ARMS = {
  native: ['low', 'medium'],
  portrait: ['landscape_low', 'portrait_low', 'landscape_medium', 'portrait_medium', 'text'],
  footer: ['raster_low', 'footer_low', 'external_fs_low', 'raster_medium', 'footer_medium', 'external_fs_medium', 'text'],
  dense: ['text', 'low', 'high', 'cascade', 'mixed', 'tile_2low', 'hybrid'],
  fonts: ['g3t', 'hollow0', 'pt_arial', 'pt_normalized_arial', 'georgia_arial', 'times_segoe', 'text'],
  batch: ['batch5', 'single', 'text'],
  depth: ['low', 'text'],
  receipts: ['low_reload_high', 'mp4_1fps', 'contact_sheet_high', 'contact_sheet_medium', 'text', 'no_context'],
};
export const JOURNALS = Object.freeze(Object.fromEntries(Object.keys(STAGE_ARMS)
  .map((s) => [s, 'raw-w2a-optics-' + s + '.jsonl'])));
const SYSTEM = 'Читайте только предоставленные материалы. На каждый вопрос по порядку верните value (точная строка), ' +
  'page (исходный номер листа с 1), evidence (дословная метка записи и название поля со значением). Разделяйте фрагменты многоточием (…). ' +
  'При отсутствии сведений или нечитаемости оставьте value и evidence пустыми и укажите page 0. ' +
  'В candidates перечислите до трёх исходных номеров листов с видимыми признаками искомой записи для уточнения. Иначе верните [].';
export const RESPONSE_SCHEMA = { type: 'OBJECT', required: ['answers', 'candidates'], properties: {
  answers: { type: 'ARRAY', items: { type: 'OBJECT', required: ['value', 'page', 'evidence'], properties: {
    value: { type: 'STRING' }, page: { type: 'INTEGER' }, evidence: { type: 'STRING' } } } },
  candidates: { type: 'ARRAY', items: { type: 'INTEGER' } },
} };
const TOKENS = { low: 266, medium: 528, high: 1081 };
// * Chart controls cover all three patterns; portrait controls cross document type and fact presence.
const PRIOR_CONTROLS = { native: 3, portrait: 4, footer: 1, dense: 1, fonts: 1, batch: 1, depth: 1 };
const quote = (tokens) => estimateDirectCostUsd({ model: MODELS.hydrogen, promptTokens: tokens, outputTokens: 512 });
const questionText = (qs) => qs.map((q, j) => (j + 1) + '. ' + q.question).join('\n');

function forecast(job, arm) {
  const f = job.fixture;
  const n = f.dense_pages ?? Math.max(1, f.pages.length);
  let media = n * (TOKENS[arm] ?? (arm.endsWith('medium') ? 528 : arm.endsWith('high') ? 1081 : 266));
  if (arm === 'low_reload_high') media = n * TOKENS.low;
  if (arm === 'reload_high') media = Math.min(3, n) * TOKENS.high;
  if (arm === 'mp4_1fps') media = n * 68;
  if (arm.startsWith('contact_sheet_')) media /= n;
  if (arm === 'mixed') media = TOKENS.low + TOKENS.high;
  if (arm === 'tile_2low') media *= 2;
  const chars = SYSTEM.length + questionText(job.questions).length;
  let text = Math.ceil(chars / 2.86) + 128;
  if (arm.startsWith('external_fs_')) text += 400;
  if (arm === 'hybrid') text += Math.ceil(f.pages[0].length * .25 / 2.86);
  if (arm === 'text') text += Math.ceil(f.pages.join('\n').length / 2.86);
  return Math.ceil(text + (arm === 'text' || arm === 'no_context' ? 0 : media));
}

export async function buildProgram() {
  const g = await geometry();
  const fixtures = {
    native: NATIVE_SIZES.flatMap((s) => ['mira', 'v1', 'p5a'].map((kind) => opticalChart(kind, s))),
    depth: [8, 32].flatMap((n) => range(3).map((i) => documentFixture('depth', i, g.rows, n))),
    receipts: [10, 26].flatMap((n) => range(4).map((i) => receiptFixture(n, i))),
  };
  for (const [s, count] of Object.entries({ portrait: 16, footer: 4, dense: 4, fonts: 2, batch: 3 })) {
    fixtures[s] = range(count).map((i) => documentFixture(s, i, g.rows));
  }
  return Object.fromEntries(Object.entries(STAGE_ARMS).map(([stage, arms]) => [stage, fixtures[stage].flatMap((f, i) => {
    const tailFill = stage === 'dense' ? denseLayout(f, g).tail_fill : null;
    const rotated = arms.slice(i % arms.length).concat(arms.slice(0, i % arms.length));
    const ordered = stage === 'dense' ? ['text', ...rotated.filter((a) => a !== 'text' &&
      !(f.dense_pages === 1 && ['mixed', 'hybrid'].includes(a)) && !(f.dense_pages > 1 && a === 'tile_2low'))] : rotated;
    if (i < (PRIOR_CONTROLS[stage] ?? 0)) ordered.push('no_context');
    return ordered.flatMap((arm) => (arm === 'single' ? f.questions.map((q) => [q]) : [f.questions]).map((questions, j) => {
      const cell_id = ['w2a.optics', stage, f.id, arm, ...(arm === 'single' ? [j + 1] : [])].join('.');
      const job = { cell_id, stage, arm, group_id: f.id, cluster: stage === 'depth' ? 'depth-seed-' + (i % 3) : f.id, fixture: f, questions };
      if (stage === 'dense') job.tail_fill = tailFill;
      if (arm === 'hybrid' && tailFill >= HYBRID_TAIL_LIMIT) {
        return { ...job, screen_reason: 'tail_at_or_above_60_percent', control_arm: 'low', planning_prompt_tokens: 0, planning_usd: 0 };
      }
      const tokens = forecast(job, arm);
      return { ...job, planning_prompt_tokens: tokens, planning_usd: quote(tokens) };
    }));
  })]));
}

export function planSummary(jobs) {
  const paid = jobs.filter((j) => !j.screen_reason).length;
  const extra = jobs.flatMap((j) => (j.arm === 'cascade' ? ['high', 'text'] : j.arm === 'low_reload_high' ? ['reload_high'] : [])
    .map((leg) => quote(forecast(j, leg))));
  const base = jobs.reduce((sum, j) => sum + j.planning_usd, 0);
  return { logical: jobs.length, screened: jobs.length - paid, calls: [paid, paid + extra.length],
    planning_usd: [base, base + extra.reduce((a, b) => a + b, 0)].map((n) => +n.toFixed(4)),
    planning_minutes_at_15s_per_call: [paid / 4, (paid + extra.length) / 4] };
}

function validReply(v, n) {
  return Array.isArray(v?.answers) && v.answers.length === n && v.answers.every((a) =>
    typeof a?.value === 'string' && Number.isSafeInteger(a.page) && typeof a.evidence === 'string')
    && Array.isArray(v.candidates) && v.candidates.every(Number.isSafeInteger);
}

export const isMiraReading = (job) => job.stage === 'native' && job.fixture?.kind === 'mira' && job.arm !== 'no_context';

// * Only separators between chart symbols are formatting. Other punctuation and alphabets remain visible to CER.
function miraSymbols(value) {
  return /^[HVC](?:[,\s]*[HVC])*$/u.test(value) ? value.replace(/[,\s]+/gu, '') : value;
}

export function scoreOpticalValues(job, parsed, ok) {
  if (!parsed.ok || !validReply(parsed.value, job.questions.length)) return null;
  const mira = isMiraReading(job);
  return job.questions.map((q, i) => {
    const expected = job.arm === 'no_context' ? '' : canonical(q.expected);
    const value = canonical(parsed.value.answers[i].value);
    const answer = mira ? miraSymbols(value) : value;
    return { value_exact: ok && answer === expected, cer: ok ? cer(expected, answer) : null };
  });
}

function column(kind, field) {
  if (kind === 'receipts') return field === 'amount' ? 'Отгрузка ' : 'Партия отгрузки ';
  return { amount: 'сумма ', code: 'партия ', adjustment: 'поправка ' }[field];
}

// * Routing only sees the question, delivered page IDs and the model's own quoted evidence.
function readableClaim(kind, q, a, delivered) {
  const value = canonical(a.value), evidence = canonical(a.evidence);
  return value !== '' && delivered.includes(a.page) && evidence.includes(q.locator) &&
    (evidence + ' ').includes(column(kind, q.field) + value + ' ');
}

// * After choosing the next leg, independently check quotations against the synthetic source on the cited page.
function supports(q, a, f, substrate) {
  if (!readableClaim(f.kind, q, a, substrate.meta.page_ids)) return false;
  const lines = substrate.pages[a.page - 1].split('\n').map(canonical);
  const fragments = a.evidence.split(/[\n…]/u).map(canonical).filter(Boolean);
  if (!fragments.length || !fragments.every((s) => lines.some((l) => l.includes(s)))) return false;
  const binding = column(f.kind, q.field) + canonical(a.value);
  if (f.kind === 'receipts') return lines.includes('Пункт ' + q.locator) && lines.includes(binding);
  return lines.some((l) => l.includes(q.locator) && (l + ' ').includes(binding + ' '));
}

export function evaluate(job, leg, parsed, ok, substrate) {
  const v = parsed.value;
  const values = scoreOpticalValues(job, parsed, ok);
  const valid = values !== null;
  const delivered = substrate.meta.page_ids;
  const observations = valid ? v.answers.map((a, i) => ({
    blank: !a.value.trim(), readable: job.fixture.bands ? null : readableClaim(job.stage, job.questions[i], a, delivered),
    page: a.page, unobserved: (a.page !== 0 || a.value !== '' || a.evidence !== '') && !delivered.includes(a.page),
  })) : [];
  const unresolved = !valid || observations.some((a) => a.blank || a.readable === false);
  let next = null, reload = [];
  if (ok && unresolved && job.arm === 'cascade' && leg !== 'text') next = leg === 'high' ? 'text' : 'high';
  if (ok && unresolved && leg === 'low_reload_high' && parsed.ok) {
    const candidates = Array.isArray(v?.candidates) ? v.candidates : [];
    reload = [...new Set([...candidates, ...observations.map((a) => a.page)])]
      .filter((p) => substrate.meta.page_ids.includes(p)).slice(0, 3);
    if (reload.length) next = 'reload_high';
  }
  const fields = job.questions.map((q, i) => {
    const expected = job.arm === 'no_context' ? '' : q.expected;
    const answer = valid ? v.answers[i].value : '';
    const valueExact = values?.[i].value_exact ?? false;
    const supported = valid && ok && !job.fixture.bands && answer !== '' ? supports(q, v.answers[i], job.fixture, substrate) : null;
    const grounded = valueExact && (expected === '' ? v.answers[i].page === 0 && v.answers[i].evidence.trim() === '' : supported === true);
    const literal = {};
    if (job.stage === 'fonts' && job.arm !== 'no_context' && q.field === 'adjustment') {
      literal.literal_form = substrate.meta.normalized ? 'normalized' : 'raw';
      literal.literal_expected = fontText(q.expected, substrate.meta.normalized);
      literal.literal_exact = valid && ok ? answer === literal.literal_expected : null;
      literal.literal_cer = valid && ok ? levenshtein(literal.literal_expected, answer) / [...literal.literal_expected].length : null;
    }
    return { field: q.field, size_px: q.size_px, present: expected !== '', source_present: q.expected !== '',
      supported, grounded, value_exact: valueExact, exact: job.stage === 'receipts' ? grounded : valueExact,
      prior_hit: job.arm === 'no_context' && q.expected !== '' && valid && ok ? canonical(answer) === canonical(q.expected) : null,
      cer: values?.[i].cer ?? null,
      ...observations[i], ...literal };
  });
  return { schema_valid: valid, exact: fields.every((f) => f.exact), fields, next_leg: next, reload_pages: reload,
    needs_clarification: unresolved, value_exact: fields.every((f) => f.value_exact), grounded: fields.every((f) => f.grounded) };
}

function request(job, substrate) {
  return [...substrate.parts, { text: questionText(job.questions) }];
}

function measuredDensity(rows, job) {
  const ref = rows.findLast((r) => r.event === 'result' && r.group_id === job.group_id && r.arm === 'text');
  if (!ref) return { tokens: null, reason: 'text_reference_missing' };
  if (!ref.ok || ref.invalid_format || !(ref.http_status >= 200 && ref.http_status < 300)) return { tokens: null, reason: 'text_reference_failed' };
  const tokens = ref.usage?.text_tokens;
  if (!Number.isSafeInteger(tokens) || tokens < 0) return { tokens: null, reason: 'text_reference_unmetered' };
  return { tokens, reason: tokens > 2000 ? null : 'text_reference_at_or_below_2000' };
}

/** External test boundaries are the journal directory, fetch, time, env file and video encoder executable. */
export async function runLive({ stage, directory = HERE, envPath, fetchImpl, clock = Date.now, ffmpeg, resume = false }) {
  if (!Object.hasOwn(JOURNALS, stage)) throw new Error('Select one optical stage');
  const jobs = (await buildProgram())[stage];
  const path = join(directory, JOURNALS[stage]);
  return withJournalLock(path, async () => {
    const journal = createJournal(path), rows = journal.readAll();
    if (rows.length && !resume) throw new Error('Existing journal. Use --resume to continue this stage.');
    const ids = new Set(jobs.map((j) => j.cell_id));
    const plannedByArm = Map.groupBy(jobs.filter((j) => !j.screen_reason), (j) => j.arm);
    if (rows.some((r) => r.protocol !== PROTOCOL || !ids.has(r.logical_id))) throw new Error('Journal protocol or plan mismatch');
    const guard = new DailyBudgetGuard({ now: clock });
    const paths = [...new Set([HERE, directory].flatMap(budgetJournalPaths).map((p) => realpathSync(p)))];
    loadBudgetFromJournals(guard, paths);
    // * Pending exchanges in any optical journal carry one planning hold until their outcome is reconciled.
    for (const ledger of paths.filter((p) => Object.values(JOURNALS).includes(basename(p)))) {
      const pending = new Map();
      for (const r of createJournal(ledger).readAll()) {
        if (r.event === 'start') pending.set(r.cell_id, r);
        if (r.event === 'result' || r.event === 'interrupted') pending.delete(r.cell_id);
      }
      for (const r of pending.values()) guard.recordSpend({ at: r.at, heldUsd: r.hold });
    }
    function append(data) {
      const row = journal.append({ at: clock(), wave: WAVE, protocol: PROTOCOL, stage, ...data });
      rows.push(row);
      return row;
    }
    function book(row) {
      guard.recordSpend({ at: row.at, observedUsd: row.observed_usd, estimatedUsd: row.estimated_usd, heldUsd: row.held_usd });
    }
    for (const job of jobs) {
      const identity = { logical_id: job.cell_id, group_id: job.group_id, arm: job.arm };
      let prev = rows.findLast((r) => r.logical_id === job.cell_id && ['start', 'result', 'ineligible', 'interrupted'].includes(r.event));
      if (prev?.event === 'start') {
        // * An interrupted HTTP exchange cannot safely be repeated or counted as measured.
        append({ ...identity, event: 'interrupted', cell_id: prev.cell_id, leg: prev.leg,
          held_usd: prev.hold, at: prev.at, billing_unknown: true });
        continue;
      }
      if (prev && !prev.next_leg) continue;
      if (job.screen_reason) {
        append({ ...identity, event: 'ineligible', reason: job.screen_reason, tail_fill: job.tail_fill, control_arm: job.control_arm });
        continue;
      }
      const density = stage === 'dense' ? measuredDensity(rows, job) : null;
      if (density?.reason && !['text', 'no_context'].includes(job.arm)) {
        append({ ...identity, event: 'ineligible', reason: density.reason, reference_tokens: density.tokens });
        continue;
      }
      let leg = prev?.next_leg ?? job.arm;
      while (leg) {
        const preparedAt = performance.now();
        const substrate = await prepareSubstrate(job, leg, prev?.reload_pages?.length ? prev.reload_pages : null, { ffmpeg });
        const parts = request(job, substrate);
        const renderMs = Math.round(performance.now() - preparedAt);
        const tokens = Math.ceil((SYSTEM.length + parts.reduce((s, p) => s + (p.text?.length ?? 0), 0)) / 2.86) + 128 +
          substrate.meta.media.reduce((s, m) => s + (m.frames ? m.frames * 68 : TOKENS[m.level]), 0);
        const hold = quote(tokens);
        let attempt = 0, lastEnd = clock();
        await pacedRetry(async () => {
          assertBudget(guard, hold);
          const cell_id = job.cell_id + '.' + leg + '.' + (++attempt);
          const at = clock(), wait = Math.max(0, at - lastEnd);
          let requestHash;
          const result = await dispatchDirectGoogle({ model: MODELS.hydrogen, systemInstruction: SYSTEM, parts,
            thinkingLevel: 'LOW', responseSchema: RESPONSE_SCHEMA, maxOutputTokens: DEFAULT_MAX_TOKENS,
            syntheticConfirmed: true, envPath, promptCharsEstimate: Math.ceil(tokens * PACING_CHARS_PER_TOKEN),
            pacing: { enabled: false, maxRetries: 0 },
            fetchImpl: (url, init) => {
              requestHash = digest(init.body);
              append({ ...identity, event: 'start', cell_id, leg, hold, at, request_body_sha256: requestHash });
              return (fetchImpl ?? globalThis.fetch)(url, init);
            } });
          if (!requestHash) throw new Error('Missing physical request');
          const base = makeResultRecord({ ...result, wave: WAVE, arm: job.arm, cell_id, at, estimatedHoldUsd: hold });
          const score = evaluate(job, leg, parseModelJson(base.raw_answer), base.ok, substrate);
          const invalidFormat = !base.transport_error && !score.schema_valid;
          let format = null;
          if (!base.transport_error) {
            const prior = rows.filter((r) => r.event === 'result' && r.arm === job.arm && r.http_status >= 200 && r.http_status < 300);
            const n = prior.length + 1, invalid = prior.filter((r) => r.invalid_format).length + Number(invalidFormat);
            const planned = plannedByArm.get(job.arm).length;
            const minN = planned === 1 ? 1 : planned <= INVALID_MIN_N ? Math.max(2, Math.ceil(planned / 2)) : INVALID_MIN_N;
            format = { n, invalid, rate: invalid / n, min_n: minN, planned };
          }
          prev = append({ ...base, ...identity, leg, attempt, queue_wait_ms: wait, ...score,
            error_diagnostics: result.diagnostics,
            render_ms: attempt === 1 ? renderMs : 0, request_body_sha256: requestHash,
            substrate: substrate.meta, reference_tokens: density?.tokens ?? null, planning_hold_usd: hold,
            billing_unknown: base.observed_usd == null && base.estimated_usd == null,
            invalid_format: invalidFormat, arm_format: format });
          book(prev);
          if (invalidFormat) console.warn('Invalid format', job.arm, format.invalid + '/' + format.n,
            '(' + (format.rate * 100).toFixed(1) + '%), minimum n=' + format.min_n, 'scrubbed raw_answer in', cell_id);
          lastEnd = clock();
          return result;
        }, { promptCharsEstimate: Math.ceil(tokens * PACING_CHARS_PER_TOKEN) });
        const fatal = prev.should_stop_batch || [400, 401, 402, 403, 429].includes(prev.http_status);
        const format = prev.arm_format;
        const priorStop = rows.findLast((r) => r.event === 'stopped' && r.arm === job.arm && r.reason === 'format_above_5_percent');
        if (fatal || (format && format.n >= format.min_n && format.rate > INVALID_RATE && format.invalid > (priorStop?.invalid ?? 0))) {
          const reason = fatal ? 'http_' + prev.http_status : 'format_above_5_percent';
          append({ ...identity, event: 'stopped', cell_id: prev.cell_id, reason, invalid: format?.invalid, http_2xx: format?.n,
            arm_format: format, invalid_cells: rows.filter((r) => r.event === 'result' && r.arm === job.arm && r.invalid_format).map((r) => r.cell_id) });
          return { stage, stopped: reason, journal: path };
        }
        leg = prev.next_leg;
      }
    }
    return { stage, stopped: null, journal: path };
  });
}

const HELP = 'node w2a-optics.mjs [--help | --plan | --dry-run | --report | --live --stage NAME [--resume]] [--journal-dir DIR]\n' +
  'The default prints the plan offline. Dry-run encodes each substrate locally. Promote one live stage at a time.\n' +
  Object.entries(STAGE_ARMS).map(([s, a]) => s + '   ' + a.join(', ') + (PRIOR_CONTROLS[s] ? ', no_context (sample)' : '')).join('\n');

export async function main(args = process.argv.slice(2)) {
  const opts = Object.fromEntries(['help', 'plan', 'dry-run', 'report', 'live', 'resume'].map((k) => [k, { type: 'boolean' }]));
  const { values: v } = parseArgs({ args, options: { ...opts, stage: { type: 'string' }, 'journal-dir': { type: 'string' } } });
  if (v.help) return console.log(HELP);
  if (['plan', 'dry-run', 'report', 'live'].filter((k) => v[k]).length > 1 || (v.resume && !v.live)) throw new Error(HELP);
  if (v.stage && !Object.hasOwn(JOURNALS, v.stage)) throw new Error(HELP);
  if (v.live) {
    const outcome = await runLive({ stage: v.stage, directory: v['journal-dir'], resume: v.resume });
    console.log(JSON.stringify(outcome));
    if (outcome.stopped) process.exitCode = 1;
    return;
  }
  if (v.report) return console.log(await (await import('./w2-report.mjs')).renderW2Report(v['journal-dir'], v.stage));
  const program = await buildProgram();
  const jobs = v.stage ? program[v.stage] : Object.values(program).flat();
  if (!v['dry-run']) {
    for (const s of new Set(jobs.map((j) => j.stage))) console.log(s, JSON.stringify(planSummary(program[s])));
    console.log('total', JSON.stringify(planSummary(jobs)), 'Direct Standard, 512 output tokens for planning, live cap 10000. Excludes transport retries.');
    return;
  }
  for (const job of jobs) {
    if (job.screen_reason) {
      console.log(job.cell_id, JSON.stringify({ ineligible: job.screen_reason, tail_fill: job.tail_fill, control_arm: job.control_arm, calls: 0 }));
      continue;
    }
    const s = await prepareSubstrate(job);
    console.log(job.cell_id, JSON.stringify({ pages: s.meta.pages, media: s.meta.media.length,
      questions: job.questions.length, parts_sha256: digest(JSON.stringify(request(job, s))),
      levels: [...new Set(s.meta.media.map((m) => m.level ?? m.mime))],
      bytes: s.meta.media.reduce((n, m) => n + m.bytes, 0), dimensions: [...new Set(s.meta.media.map((m) => m.width + 'x' + m.height))],
      tail_fill: s.meta.tail_fill, tail_text_chars: s.meta.tail_text_chars, fs_chars: s.meta.fs_chars,
      normalized: s.meta.normalized, font_id: s.meta.font_id, dash_font_id: s.meta.dash_font_id, footer_font_id: s.meta.footer_font_id }));
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((e) => { console.error(e.message); process.exitCode = 1; });
}
