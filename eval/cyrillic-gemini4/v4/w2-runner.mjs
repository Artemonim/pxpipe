import { randomBytes } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';
import { append, charged, fileFor, loadPhase, lockPhase, PHASE_LIMIT, W64_RESERVE } from './w1-runner.mjs';
import { API, buildRequest, cells, providerTags, W2_LIMIT, W2_LIMITS } from './w2-plan.mjs';
import { catalogFor, checkEndpoint, EndpointBlocked, measure } from './w2-measure.mjs';
import { requireHistory, validW2Block, validW2Reservation, validW2Result } from './w2-journal.mjs';
import { summarizeW2 } from './w2-report.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HELP = `Usage: node eval/cyrillic-gemini4/v4/w2-runner.mjs [--wave w2.1|w2.2|w2.3|w2.4] MODE
  --plan     List the registered IDs, controls, evidence and blocked cells offline.
  --dry-run  Build and hash all eligible requests offline. Show reservations in nano-USD.
  --report   Reconstruct observations and gates from phase journals offline.
  --live     Requires --wave. Check history and public rates, then reserve and send each new ID once.
             No retries. Exit 2 signals a stop. A repeat skips all previously reserved IDs.
  --help     Print this help.`;

const usd = (n) => n / 1e9;

export function researchTransport() {
  let key;
  try { key = parseEnv(readFileSync(new URL('../../../.env', import.meta.url), 'utf8')).OPENROUTER_KEY; }
  catch { throw new Error('Research credential file unavailable.'); }
  if (!key || /\s/.test(key)) throw new Error('Designated OpenRouter research credential unavailable.');
  const headers = { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json',
    'X-OpenRouter-Cache': 'false', 'X-OpenRouter-Metadata': 'enabled' };
  return {
    send: (wire, endpoint) => {
      if (![API + '/responses', API + '/chat/completions'].includes(endpoint)) throw new Error('Invalid model endpoint.');
      return fetch(endpoint, { method: 'POST', body: wire, headers, redirect: 'error', signal: AbortSignal.timeout(120000) });
    },
    generation: async (id) => {
      const r = await fetch(API + '/generation?id=' + encodeURIComponent(id), { headers, redirect: 'error', signal: AbortSignal.timeout(12000) });
      if (!r.ok) return null;
      const g = (await r.json())?.data;
      return g?.id === id ? g : null;
    },
  };
}

function textControls(directory) {
  return ['w2.1', 'w2.3'].flatMap((wave) => {
    const plan = cells(wave);
    const ledger = loadPhase(join(directory, fileFor(wave)), wave, plan);
    return plan.filter((c) => c.arm === 'text').map((c) => ({ ...c, ...ledger.records.get(c.id) }));
  });
}

export async function preflight(cell, catalogs, fetchCatalog) {
  // * Cache a single catalog snapshot, including retrieval failure, for all routes of this model in this invocation.
  if (!catalogs.has(cell.model)) {
    try { catalogs.set(cell.model, await fetchCatalog(cell.model)); }
    catch { catalogs.set(cell.model, null); }
  }
  const doc = catalogs.get(cell.model);
  const evidence = [];
  for (const tag of providerTags(cell)) {
    if (!doc) return { reason: 'catalog_unavailable', tag, catalog_status: null };
    try { evidence.push(checkEndpoint(doc, cell.model, tag)); }
    catch (error) {
      if (!(error instanceof EndpointBlocked)) throw error;
      return { reason: error.message, tag, catalog_status: error.status };
    }
  }
  return { catalog: evidence[0], ...(cell.fallback ? { fallback_catalog: evidence[1] } : {}) };
}

/** Fake HTTP is available only on a separate local ledger. The CLI has no transport or journal overrides. */
export async function runW2({ mode, wave, directory = HERE, transport, catalog, now = Date.now } = {}) {
  if (!W2_LIMITS.has(wave) || !['plan', 'dry-run', 'live', 'report'].includes(mode)) throw new Error('Invalid mode or wave. See --help.');
  const live = mode === 'live';
  const canonical = realpathSync(directory) === realpathSync(HERE);
  if (live && (canonical ? (transport || catalog) : (!transport?.send || !catalog))) {
    throw new Error('Only the canonical ledger may use real traffic. A test ledger requires fake transport and catalog.');
  }
  const journal = join(directory, fileFor(wave));
  const plan = cells(wave);
  const limit = W2_LIMITS.get(wave);
  const release = live ? await lockPhase(directory) : null;
  try {
    if (canonical) requireHistory(directory);
    const phase = loadPhase(journal, wave, plan);
    const nonce = phase.nonce ?? (live ? randomBytes(16).toString('hex') : '0'.repeat(32));
    let stop = null;
    const summary = () => ({ wave, mode, stop, journal: fileFor(wave),
      budget: { wave_limit_usd: usd(limit), wave_accounted_usd: usd(phase.accounted),
        w2_limit_usd: usd(W2_LIMIT), w2_accounted_usd: usd(phase.w2Accounted),
        phase_limit_usd: usd(PHASE_LIMIT), phase_accounted_usd: usd(phase.phaseAccounted),
        reserved_w64_usd: usd(W64_RESERVE), prior_policy_stop: phase.exceeded },
      ...summarizeW2(wave, phase, textControls(directory)) });
    if (mode === 'plan' || mode === 'report') return summary();
    const jobs = plan.filter((c) => !c.blocked).map((cell) => ({ cell, request: buildRequest(cell, nonce) }));
    // * Collect the text and no-context controls before any scan can consume a large unresolved reservation.
    if (wave === 'w2.1') {
      const isControl = (job) => ['text', 'prior'].includes(job.cell.arm);
      jobs.sort((a, b) => Number(isControl(b)) - Number(isControl(a)));
    }
    if (mode === 'dry-run') return { ...summary(), preview_nonce: !phase.nonce,
      full_price_reservations_usd: usd(jobs.reduce((s, j) => s + j.request.audit.reserve_nusd, 0)),
      requests: jobs.map(({ cell, request }) => ({ id: cell.id, ...request.audit })) };
    const catalogs = new Map();
    for (const { cell, request } of jobs) {
      if (phase.records.has(cell.id)) continue;
      if (cell.dependsOn && !phase.records.get(cell.dependsOn)?.result?.model_completed) continue;
      const amount = request.audit.reserve_nusd;
      if (phase.exceeded || phase.accounted > limit || phase.w2Accounted > W2_LIMIT
          || phase.phaseAccounted > PHASE_LIMIT - W64_RESERVE) { stop = 'prior_billing_or_route_stop'; break; }
      const fits = phase.accounted + amount <= limit && phase.w2Accounted + amount <= W2_LIMIT
        && phase.phaseAccounted + amount <= PHASE_LIMIT - W64_RESERVE;
      const evidence = fits ? await preflight(cell, catalogs, catalog ?? catalogFor)
        : { reason: 'insufficient_unreserved_budget', tag: null, catalog_status: null };
      if (!phase.nonce) {
        append(journal, { event: 'experiment', version: 2, wave, nonce, at: now() });
        phase.nonce = nonce;
      }
      if (evidence.reason) {
        const blocked = { event: 'preflight_blocked', wave, id: cell.id, model: cell.model, at: now(), ...evidence };
        if (!validW2Block(blocked, cell)) throw new Error('Invalid W2 preflight state.');
        const previous = phase.preflights.get(cell.id);
        if (!previous || !Object.entries(evidence).every(([k, v]) => previous[k] === v)) {
          append(journal, blocked);
          phase.preflights.set(cell.id, blocked);
        }
        if (!fits) stop ??= cell.id + ': insufficient_unreserved_budget';
        continue;
      }
      transport ??= researchTransport();
      const reserve = { event: 'reserve', wave, ...cell, ...request.audit, ...evidence, at: now() };
      if (!validW2Reservation(reserve, cell, nonce)) throw new Error('Invalid W2 reservation.');
      append(journal, reserve);
      phase.preflights.delete(cell.id);
      const sentAt = now();
      const measured = await measure(transport, cell, request);
      const result = { event: 'result', wave, id: cell.id, sent_at: sentAt, at: now(), ...measured };
      if (!validW2Result(result, reserve)) throw new Error('Invalid settlement; reservation remains held.');
      append(journal, result);
      const record = { reserve, result };
      phase.records.set(cell.id, record);
      const debit = charged(record);
      phase.accounted += debit;
      phase.phaseAccounted += debit;
      phase.w2Accounted += debit;
      if (result.status === 'policy_stop' || [401, 402, 403, 429].includes(result.http_status)
          || (result.status === 'ambiguous' && ![400, 404, 415, 422].includes(result.http_status))) {
        phase.exceeded ||= result.status === 'policy_stop';
        stop = cell.id + ': ' + result.reason; break;
      }
    }
    return summary();
  } finally {
    if (release) await release();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const { values } = parseArgs({ options: {
      wave: { type: 'string' }, plan: { type: 'boolean' }, 'dry-run': { type: 'boolean' },
      report: { type: 'boolean' }, live: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    } });
    if (values.help) console.log(HELP);
    else {
      const modes = ['plan', 'dry-run', 'report', 'live'].filter((k) => values[k]);
      if (modes.length !== 1 || (values.live && !values.wave)) throw new Error('Choose one mode and specify --wave for live. See --help.');
      const results = [];
      for (const wave of values.wave ? [values.wave] : W2_LIMITS.keys()) results.push(await runW2({ mode: modes[0], wave }));
      console.log(JSON.stringify(values.wave ? results[0] : results, null, 2));
      if (results.some((r) => r.stop)) process.exitCode = 2;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
