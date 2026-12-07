import { randomBytes } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';
import { append, charged, fileFor, loadPhase, lockPhase, PHASE_LIMIT, W64_RESERVE } from './w1-runner.mjs';
import { requireHistory, validW2Block, validW2Reservation, validW2Result } from './w2-journal.mjs';
import { catalogFor, measure } from './w2-measure.mjs';
import { buildRequest } from './w2-plan.mjs';
import { preflight, researchTransport } from './w2-runner.mjs';
import { BATCH, branchStopped, DIRECT, PHASE_FLOOR, REPEATS, repeatCells, requireOriginals, STUDIES } from './w2-repeat-plan.mjs';
import { batchUrl, directCells, directRequest, GENERATE, START } from './w2-direct-plan.mjs';
import { measureDirect, pollable } from './w2-direct-measure.mjs';
import { recordDirect, validDirectResult } from './w2-direct-journal.mjs';
import { summarizeStudy } from './w2-repeat-report.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OFFLINE = ['plan', 'dry-run', 'report'];
const SPECIAL = ['batch-start', 'batch-status'];
const HELP = `Usage: node eval/cyrillic-gemini4/v4/w2-repeat-10k.mjs MODE [--wave WAVE]
  --plan | --dry-run | --report    Offline. Dry-run includes request hashes and full reservations.
  --live --wave WAVE              One study, no POST retries. Existing reservations are never resent.
  --batch-start                   Submit the single W3.2 Google Batch request once.
  --batch-status                  GET only. Poll an active job at least 10 seconds apart.
  --help                          Show this help. Exit 2 reports a stop or blocked work.
  WAVE: ${[...STUDIES.keys()].join(' | ')} (w3.2-batch online only via the two batch modes)`;
const usd = (n) => n / 1e9;

function googleTransport() {
  let key;
  try { key = parseEnv(readFileSync(new URL('../../../.env', import.meta.url), 'utf8')).GEMINI_API_KEY; }
  catch { throw new Error('Research credential file unavailable.'); }
  if (!key || /\s/.test(key)) throw new Error('Google research credential unavailable.');
  const headers = { 'x-goog-api-key': key, 'Content-Type': 'application/json' };
  return {
    send(wire, endpoint) {
      if (![START, GENERATE].includes(endpoint)) throw new Error('Invalid Google endpoint.');
      return fetch(endpoint, { method: 'POST', body: wire, headers, redirect: 'error', signal: AbortSignal.timeout(180000) });
    },
    status(endpoint) {
      const name = endpoint.slice(endpoint.lastIndexOf('batches/'));
      if (batchUrl(name) !== endpoint) throw new Error('Invalid Google status endpoint.');
      return fetch(endpoint, { headers, redirect: 'error', signal: AbortSignal.timeout(30000) });
    },
  };
}

function commit(journal, phase, record, result) {
  const direct = DIRECT.has(result.wave);
  if (!(direct ? validDirectResult(result, record) : validW2Result(result, record.reserve))) {
    throw new Error('Invalid measurement. Reservation remains held.');
  }
  append(journal, result);
  const before = charged(record);
  if (direct) recordDirect(record, result);
  else record.result = result;
  const delta = charged(record) - before;
  phase.accounted += delta;
  phase.phaseAccounted += delta;
  phase.exceeded ||= result.status === 'policy_stop';
}

function checkTransport({ canonical, transport, catalog, mode, direct }) {
  if (canonical ? transport != null || catalog != null : typeof transport?.[mode === 'batch-status' ? 'status' : 'send'] !== 'function'
      || (!direct && typeof catalog !== 'function')) throw new Error('Real traffic requires canonical journals. Test ledgers require fake HTTP.');
}

/** One locked pass. Test transports operate exclusively on separate ledgers, without opening the project credentials. */
export async function runStudy({ mode, wave = SPECIAL.includes(mode) ? BATCH : undefined,
  directory = HERE, transport, catalog, now = Date.now } = {}) {
  const offline = OFFLINE.includes(mode);
  const direct = DIRECT.has(wave);
  if (!STUDIES.has(wave) || (!offline && !(wave === BATCH ? SPECIAL.includes(mode) : mode === 'live'))) {
    throw new Error('Invalid W2 study or operation.');
  }
  const canonical = realpathSync(directory) === realpathSync(HERE);
  if (!offline) checkTransport({ canonical, transport, catalog, mode, direct });
  const release = offline ? null : await lockPhase(directory);
  try {
    if (canonical) { requireHistory(directory); requireOriginals(directory); }
    const journal = join(directory, fileFor(wave));
    const plan = direct ? directCells(wave) : repeatCells(wave);
    const limit = STUDIES.get(wave);
    const phase = loadPhase(journal, wave, plan);
    const nonce = phase.nonce ?? (offline ? '0'.repeat(32) : randomBytes(16).toString('hex'));
    const relatedCost = [...phase.related].filter(([id]) => STUDIES.has(id)).reduce((s, [, p]) => s + p.accounted, 0);
    if (canonical && phase.phaseAccounted - phase.accounted - relatedCost < PHASE_FLOOR) throw new Error('Phase history below verified floor.');
    const stops = [];
    const summary = () => ({ wave, mode, journal: fileFor(wave), stop: stops[0] ?? null, stops,
      budget: { wave_limit_usd: usd(limit), wave_accounted_usd: usd(phase.accounted),
        studies_accounted_usd: usd(phase.accounted + relatedCost), phase_limit_usd: usd(PHASE_LIMIT),
        phase_accounted_usd: usd(phase.phaseAccounted), reserved_w64_usd: usd(W64_RESERVE), policy_stop: phase.exceeded },
      ...summarizeStudy(wave, phase, plan, charged) });
    if (mode === 'plan' || mode === 'report') return summary();
    if (mode === 'batch-status') {
      const record = phase.records.get(plan[0].id);
      if (pollable(record?.result)) {
        const sent_at = now();
        if (sent_at - record.result.at < 10000) stops.push('poll_interval');
        else {
          const measured = await measureDirect(transport ?? googleTransport(), null, record.reserve, record.result);
          const row = { event: 'poll', wave, id: record.reserve.id, sent_at, at: now(), ...measured };
          commit(journal, phase, record, row);
          if (!row.transport_accepted || !['pending', 'completed'].includes(row.status)) stops.push(row.reason);
        }
      } else if (!record?.result?.batch?.name) stops.push('no_acknowledged_batch');
      return summary();
    }
    const jobs = plan.map((cell) => ({ cell, request: direct ? directRequest(cell, nonce) : buildRequest(cell, nonce) }));
    if (REPEATS.has(wave)) {
      const control = (job) => ['text', 'prior'].includes(job.cell.arm);
      jobs.sort((a, b) => Number(control(b)) - Number(control(a)));
    }
    if (mode === 'dry-run') return { ...summary(), preview_nonce: !phase.nonce,
      full_price_reservations_usd: usd(jobs.reduce((s, j) => s + j.request.audit.reserve_nusd, 0)),
      requests: jobs.map(({ cell, request }) => ({ id: cell.id, ...request.audit })) };
    const catalogs = new Map();
    for (const { cell, request } of jobs) {
      const { id } = cell;
      if (phase.records.has(id)) {
        if (wave === BATCH && !phase.records.get(id).result?.batch?.name) stops.push('batch_already_reserved_without_handle');
        continue;
      }
      if (phase.exceeded) { stops.push('prior_billing_or_route_stop'); break; }
      if (cell.dependsOn && !phase.records.get(cell.dependsOn)?.result?.model_completed) { stops.push(id + ': dependency_incomplete'); continue; }
      if (branchStopped(cell, phase.records)) { stops.push(id + ': repeated_failure'); continue; }
      const amount = request.audit.reserve_nusd;
      if (phase.accounted + amount > limit || phase.phaseAccounted + amount > PHASE_LIMIT - W64_RESERVE) {
        stops.push(id + ': insufficient_unreserved_budget');
        continue;
      }
      const evidence = direct ? {} : await preflight(cell, catalogs, catalog ?? catalogFor);
      if (!phase.nonce) {
        append(journal, { event: 'experiment', version: direct ? 1 : 2, wave, nonce, at: now() });
        phase.nonce = nonce;
      }
      if (evidence.reason) {
        const block = { event: 'preflight_blocked', wave, id, model: cell.model, at: now(), ...evidence };
        if (!validW2Block(block, cell)) throw new Error('Invalid W2 preflight.');
        if (!Object.entries(evidence).every(([k, v]) => phase.preflights.get(id)?.[k] === v)) {
          append(journal, block);
          phase.preflights.set(id, block);
        }
        stops.push(id + ': ' + evidence.reason);
        continue;
      }
      transport ??= direct ? googleTransport() : researchTransport();
      const reserve = { event: 'reserve', wave, ...cell, ...request.audit, ...evidence, at: now() };
      if (!direct && !validW2Reservation(reserve, cell, nonce)) throw new Error('Invalid W2 reservation.');
      append(journal, reserve);
      const record = { reserve };
      phase.records.set(id, record);
      phase.preflights.delete(id);
      phase.accounted += amount;
      phase.phaseAccounted += amount;
      const sent_at = now();
      const measured = direct ? await measureDirect(transport, request, reserve) : await measure(transport, cell, request);
      const row = { event: 'result', wave, id, sent_at, at: now(), ...measured };
      commit(journal, phase, record, row);
      const formatRejected = [400, 404, 415, 422].includes(row.http_status);
      if (phase.exceeded || (!formatRejected && (!row.transport_accepted || row.status === 'ambiguous'))) {
        stops.push(id + ': ' + row.reason); break;
      }
      if (row.status === 'ambiguous') stops.push(id + ': ' + row.reason);
      if (wave === BATCH && !row.batch.name) stops.push('no_acknowledged_batch');
    }
    return summary();
  } finally {
    if (release) await release();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const modes = [...OFFLINE, 'live', ...SPECIAL];
    const { values } = parseArgs({ options: { wave: { type: 'string' }, help: { type: 'boolean', short: 'h' },
      ...Object.fromEntries(modes.map((m) => [m, { type: 'boolean' }])) } });
    if (values.help) console.log(HELP);
    else {
      const selected = modes.filter((m) => values[m]);
      const mode = selected[0];
      if (selected.length !== 1 || (values.live && !values.wave) || (SPECIAL.includes(mode) && values.wave)) {
        throw new Error('Specify one mode and an appropriate study.');
      }
      const waves = SPECIAL.includes(mode) ? [BATCH] : values.wave ? [values.wave] : [...STUDIES.keys()];
      const results = [];
      for (const wave of waves) results.push(await runStudy({ wave, mode }));
      console.log(JSON.stringify(waves.length === 1 ? results[0] : results, null, 2));
      if (results.some((r) => r.stop)) process.exitCode = 2;
    }
  } catch (error) {
    console.error('Study stopped. Check arguments, credentials and journal integrity. See --help.', error.code ?? error.name);
    process.exitCode = 1;
  }
}
