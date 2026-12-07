import { lstatSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { append, charged, fileFor, loadPhase, lockPhase, PHASE_LIMIT, W64_RESERVE } from './w1-runner.mjs';
import { ENDPOINT, hash, localSender } from './w1-traffic.mjs';
import { catalogFor } from './w2-measure.mjs';
import { H } from './w2-plan.mjs';
import { checkCatalog } from './w4-journal.mjs';
import { PRICES } from './w4-plan.mjs';
import { experiment, historicalBaseline, measure, reservation, sealed, validResult } from './w5-journal.mjs';
import { buildPlan, CONTROL, NO_CONTEXT, REPEAT, STACK, WAVE } from './w5-plan.mjs';
import { summarize } from './w5-report.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PRIOR_PHASE_NUSD = 13_289_368_855;
const HELP = `Usage: node eval/cyrillic-gemini4/v4/w5-runner.mjs [--repeat-10k] MODE
  --repeat-10k             Independent 48-slot repeat with 10,000 output tokens and a $1.80 stop.
  --dry-run [--schedule]   Offline W1.3 reconstruction, bounds and optional ordered manifest.
  --report                 Recompute the offline screening decision from the W5.0 ledger.
  --live                   Dispatch only the unsent suffix under the phase lock.
                           A technical failure or outstanding reservation seals the run.
  --help                   Show this help.`;
const total = (jobs) => jobs.reduce((s, j) => s + j.audit.reserve_nusd, 0);
const usd = (n) => n / 1e9;
function historicalProxy(history, jobs) {
  if (!history) return {};
  let cost = 0, peak = 0, cold = 0;
  for (const { audit } of jobs) {
    peak = Math.max(peak, cost + usd(audit.reserve_nusd));
    // * W1.3 has no comparable document-free run. Keep its full reservation in both projections.
    if (audit.arm === NO_CONTEXT) {
      cost += usd(audit.reserve_nusd);
      cold += usd(audit.reserve_nusd);
      continue;
    }
    const mean = history[[CONTROL, 'without-BM25'].includes(audit.arm) ? CONTROL : STACK];
    cost += mean.mean_usd;
    cold += usd(mean.mean_prompt * PRICES.flex.input + mean.mean_completion * PRICES.flex.output);
  }
  return { historical_proxy_usd: cost, historical_proxy_peak_with_reserve_usd: peak, historical_proxy_uncached_usd: cold };
}
const within = (root, path) => {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
};

/** Live traffic is confined to the project ledger. Injected boundaries require an isolated temporary folder. */
export async function runW5({ mode, schedule = false, repeat10k = false, directory = HERE, send, catalog, now = Date.now } = {}) {
  const live = mode === 'live';
  if (typeof repeat10k !== 'boolean' || !['dry-run', 'report', 'live'].includes(mode) || (schedule && mode !== 'dry-run')) {
    throw new Error('Choose one W5 mode. See --help.');
  }
  const folder = realpathSync(directory);
  const canonical = relative(realpathSync(HERE), folder) === '';
  if (live && (canonical ? send !== undefined || catalog !== undefined || now !== Date.now
    : typeof send !== 'function' || typeof catalog !== 'function' || !within(realpathSync(tmpdir()), folder)
      || within(realpathSync(join(HERE, '../../..')), folder))) throw new Error('Unapproved W5 transport or directory.');
  const wave = repeat10k ? REPEAT.wave : WAVE;
  const journal = join(folder, fileFor(wave));
  const release = live ? await lockPhase(folder) : null;
  try {
    const stat = lstatSync(journal, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('W5 requires a regular unshared journal.');
    const plan = buildPlan(wave);
    const history = canonical ? historicalBaseline(folder) : null;
    const phase = loadPhase(journal, wave, []);
    if (repeat10k && canonical && (phase.originalW5?.sha256 !== REPEAT.original_sha256
        || phase.phaseAccounted - phase.accounted < PRIOR_PHASE_NUSD)) {
      throw new Error('Missing or changed W5 baseline or incomplete phase accounting. Reconcile before dispatch.');
    }
    const { records } = phase;
    const generations = new Set([...records.values()].map((r) => r.result?.generation_id).filter(Boolean));
    const phaseAvailable = () => PHASE_LIMIT - W64_RESERVE - phase.phaseAccounted;
    const available = () => Math.min(plan.limit - phase.accounted, phaseAvailable());
    const pending = () => plan.jobs.slice(records.size);
    const report = (stop = null) => ({
      wave, mode, stop, plan_sha256: plan.id, endpoint: ENDPOINT, max_tokens: plan.cap, w13: history,
      budget: { cap_usd: usd(plan.limit), accounted_usd: usd(phase.accounted), available_usd: usd(available()),
        phase_accounted_usd: usd(phase.phaseAccounted), phase_limit_usd: usd(PHASE_LIMIT), w64_reserved_usd: usd(W64_RESERVE),
        phase_available_usd: usd(phaseAvailable()), reservation_policy: 'next_slot',
        prior_bound_exceeded: phase.boundExceeded, prior_policy_or_budget_stop: !phase.boundExceeded && (phase.exceeded || available() < 0),
        all_reservations_usd: usd(total(plan.jobs)),
        smallest_reservation_usd: usd(Math.min(...plan.jobs.map((j) => j.audit.reserve_nusd))),
        largest_reservation_usd: usd(Math.max(...plan.jobs.map((j) => j.audit.reserve_nusd))),
        remaining_full_reservations_usd: usd(total(pending())), all_remaining_fit: total(pending()) <= available(),
        next_reservation_usd: usd(pending()[0]?.audit.reserve_nusd ?? 0),
        next_reservation_fits: pending().length ? pending()[0].audit.reserve_nusd <= available() : null,
        ...historicalProxy(history, plan.jobs) },
      ...summarize(plan, records, charged, phase.originalW5),
      ...(schedule ? { schedule: plan.jobs.map((j) => j.audit) } : {}),
    });
    if (!live) return report();
    if (phase.boundExceeded) return report('prior_billing_bound_exceeded');
    if (phase.exceeded || available() < 0) return report('prior_policy_or_budget_stop');
    if ([...records.values()].some(sealed)) return report('run_sealed');
    if (!pending().length) return report();
    if (pending()[0].audit.reserve_nusd > available()) return report('insufficient_unreserved_budget');
    let evidence;
    try { evidence = checkCatalog(await (catalog ?? catalogFor)(H), 'flex'); }
    catch { return report('catalog_unconfirmed'); }
    const sender = send ?? localSender();
    let lastAt = phase.lastAt ?? 0;
    const timestamp = () => {
      const value = now();
      if (!Number.isSafeInteger(value) || value < lastAt) throw new Error('W5 clock regression.');
      lastAt = value;
      return value;
    };
    if (!phase.nonce) append(journal, experiment(plan, timestamp()));
    for (const job of pending()) {
      const { id, wire_sha256, reserve_nusd } = job.audit;
      if (reserve_nusd > available()) return report('insufficient_unreserved_budget');
      if (hash(job.wire) !== wire_sha256) throw new Error('W5 request digest mismatch.');
      const reserve = reservation(job, evidence, timestamp());
      append(journal, reserve);
      const sent_at = timestamp();
      const observation = await measure(sender, job, generations);
      const result = { event: 'result', wave, id, wire_sha256, sent_at, at: timestamp(), ...observation };
      if (!validResult(result, reserve, job.gold, generations)) throw new Error('Invalid W5 settlement. Reservation retained.');
      append(journal, result);
      if (result.generation_id) generations.add(result.generation_id);
      const record = { reserve, result };
      records.set(id, record);
      phase.accounted += charged(record);
      phase.phaseAccounted += charged(record);
      phase.exceeded ||= result.status === 'policy_stop';
      phase.boundExceeded ||= result.reason === 'reservation_bound_exceeded';
      if (sealed(record)) return report(result.reason);
    }
    return report();
  } finally {
    if (release) await release();
  }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: {
      'dry-run': { type: 'boolean' }, report: { type: 'boolean' }, live: { type: 'boolean' },
      schedule: { type: 'boolean' }, 'repeat-10k': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    } });
    if (values.help) console.log(HELP);
    else {
      const modes = ['dry-run', 'live', 'report'].filter((k) => values[k]);
      if (modes.length !== 1) throw new Error('Choose one W5 mode. See --help.');
      const report = await runW5({ mode: modes[0], schedule: values.schedule, repeat10k: values['repeat-10k'] });
      console.log(JSON.stringify(report, null, 2));
      if (report.stop) process.exitCode = 2;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
