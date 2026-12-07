import { realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { append, charged, fileFor, loadPhase, lockPhase, PHASE_LIMIT, W64_RESERVE } from './w1-runner.mjs';
import { ENDPOINT, hash, localSender } from './w1-traffic.mjs';
import { H } from './w2-plan.mjs';
import { catalogFor } from './w2-measure.mjs';
import { buildPlan, CAP, REPEAT, STAGES, WAVE } from './w4-plan.mjs';
import { blocked, checkCatalog, experiment, measure, requireHistory, reservation, validResult } from './w4-journal.mjs';
import { summarize } from './w4-report.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PRIOR_PHASE_NUSD = 12_909_146_599;
const HELP = `Usage: node eval/cyrillic-gemini4/v4/w4-runner.mjs [--repeat-10k] MODE
  --repeat-10k            Separate 256-slot wave. Live accepts only --stage confirm ($3 stop).
  --dry-run [--schedule]  Offline digest, retrieval, budget and optional ordered manifest.
  --report                Offline reconstruction from the fixed W4 journal.
  --live --stage confirm|cache-flex|cache-default
                          Run one synthetic stratum. Resume only unsent slots after success.
                          A technical failure or lost reply seals that stratum. No retries.
  --help                  Show this help.`;

const total = (jobs) => jobs.reduce((sum, j) => sum + j.audit.reserve_nusd, 0);
const usd = (n) => n / 1e9;

/** Alternate ledgers require both test doubles. The CLI has no transport or path options. */
export async function runW4({ mode, stage, schedule = false, repeat10k = false, directory = HERE, send, catalog, now = Date.now } = {}) {
  const live = mode === 'live';
  const wave = repeat10k ? REPEAT.wave : WAVE;
  const allowedStage = repeat10k ? stage === 'confirm' : STAGES.includes(stage);
  if (typeof repeat10k !== 'boolean' || !['dry-run', 'report', 'live'].includes(mode) || (live ? !allowedStage : stage !== undefined)
      || (schedule && mode !== 'dry-run')) throw new Error('Select one W4 mode and an explicit stage only for live. See --help.');
  const canonical = realpathSync(directory) === realpathSync(HERE);
  if (live && (canonical ? send || catalog || now !== Date.now : typeof send !== 'function' || typeof catalog !== 'function')) {
    throw new Error('Unapproved W4 transport or directory.');
  }
  const journal = join(directory, fileFor(wave));
  const release = live ? await lockPhase(directory) : null;
  try {
    if (canonical) requireHistory(directory);
    const plan = buildPlan(wave);
    const phase = loadPhase(journal, wave, []);
    if (repeat10k && canonical && (phase.originalW4?.sha256 !== REPEAT.original_sha256
        || phase.phaseAccounted - phase.accounted < PRIOR_PHASE_NUSD)) {
      throw new Error('Missing or changed W4 baseline or incomplete phase accounting. Reconcile before dispatch.');
    }
    const { records } = phase;
    const phaseAvailable = () => PHASE_LIMIT - W64_RESERVE - phase.phaseAccounted;
    const available = () => Math.min(plan.limit - phase.accounted, phaseAvailable());
    const pending = () => plan.jobs.filter((j) => !records.has(j.audit.id));
    const report = (stop = null, remaining = pending()) => ({
      wave, mode, stage, stop, plan_sha256: plan.id, endpoint: ENDPOINT, max_tokens: repeat10k ? REPEAT.cap : CAP,
      budget: { cap_usd: usd(plan.limit), accounted_usd: usd(phase.accounted), available_usd: usd(available()),
        phase_accounted_usd: usd(phase.phaseAccounted), phase_limit_usd: usd(PHASE_LIMIT), w64_reserved_usd: usd(W64_RESERVE),
        phase_available_usd: usd(phaseAvailable()), reservation_policy: repeat10k ? 'next_slot' : 'all_remaining',
        ...(repeat10k && remaining.length ? { next_reservation_usd: usd(remaining[0].audit.reserve_nusd),
          next_reservation_fits: remaining[0].audit.reserve_nusd <= available() } : {}),
        prior_bound_exceeded: phase.exceeded, all_reservations_usd: usd(total(plan.jobs)),
        remaining_full_reservations_usd: usd(total(remaining)), all_remaining_fit: total(remaining) <= available(),
        stage_full_reservations_usd: Object.fromEntries([...plan.byStage].map(([key, jobs]) => [key, usd(total(jobs))])) },
      ...summarize(plan, records, charged, phase.originalW4),
      ...(schedule ? { schedule: plan.jobs.map((j) => j.audit) } : {}),
    });
    if (!live) return report();
    if (phase.exceeded || available() < 0) return report('prior_billing_bound_exceeded');
    const jobs = plan.byStage.get(stage);
    const prior = jobs.map((j) => records.get(j.audit.id)).filter(Boolean);
    if (prior.some(blocked)) return report('stratum_sealed');
    if (prior.length === jobs.length) return report();
    if (stage !== 'confirm' && prior.length) return report('interrupted_cache_pair');
    if ((repeat10k ? jobs[prior.length].audit.reserve_nusd : total(pending())) > available()) {
      return report('insufficient_unreserved_budget');
    }
    let evidence;
    try { evidence = checkCatalog(await (catalog ?? catalogFor)(H), jobs[0].audit.tier); }
    catch { return report('catalog_unconfirmed'); }
    const sender = send ?? localSender();
    if (!phase.nonce) append(journal, experiment(plan, now()));
    for (const job of jobs.slice(prior.length)) {
      const { id, wire_sha256, reserve_nusd } = job.audit;
      if (reserve_nusd > available()) return report('insufficient_unreserved_budget');
      if (hash(job.wire) !== wire_sha256) throw new Error('W4 wire digest mismatch.');
      const reserve = reservation(job, evidence, now(), wave);
      append(journal, reserve);
      const sent_at = now();
      const observation = await measure(sender, job);
      const result = { event: 'result', wave, id, wire_sha256, sent_at, at: now(), ...observation };
      if (!validResult(result, reserve, job.gold)
          || (result.generation_id && [...records.values()].some((r) => r.result?.generation_id === result.generation_id))) {
        throw new Error('Invalid or duplicate W4 settlement. Reservation retained.');
      }
      append(journal, result);
      const record = { reserve, result };
      records.set(id, record);
      phase.accounted += charged(record);
      phase.phaseAccounted += charged(record);
      phase.exceeded ||= result.reason === 'reservation_bound_exceeded';
      if (blocked(record)) return report(result.reason);
    }
    return report();
  } finally {
    if (release) await release();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const { values } = parseArgs({ options: {
      'dry-run': { type: 'boolean' }, report: { type: 'boolean' }, live: { type: 'boolean' },
      stage: { type: 'string' }, schedule: { type: 'boolean' }, 'repeat-10k': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    } });
    if (values.help) console.log(HELP);
    else {
      const modes = ['dry-run', 'report', 'live'].filter((key) => values[key]);
      if (modes.length !== 1) throw new Error('Pass exactly one W4 mode. See --help.');
      const report = await runW4({ mode: modes[0], stage: values.stage, schedule: values.schedule, repeat10k: values['repeat-10k'] });
      console.log(JSON.stringify(report, null, 2));
      if (report.stop) process.exitCode = 2;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
