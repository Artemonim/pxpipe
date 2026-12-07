import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { append, charged, fileFor, loadPhase, lockPhase, PHASE_LIMIT, W64_RESERVE } from './w1-runner.mjs';
import { ENDPOINT, hash, localSender } from './w1-traffic.mjs';
import { catalogFor } from './w2-measure.mjs';
import { H } from './w2-plan.mjs';
import { checkCatalog } from './w4-journal.mjs';
import { experiment, reservation, sealed } from './w5-journal.mjs';
import { measure, nextJob, validResult } from './w5-functional-journal.mjs';
import { buildPlan, CAP, LIMITS, SERIES } from './w5-functional-plan.mjs';
import { summarize } from './w5-functional-report.mjs';

const HERE = import.meta.dirname;
const PRIOR = 13_588_719_436;
const BASELINE = 'd4aa1dec1df553ccbcb9fea6d11e1f66ec6f330604ed775d9eb7f519a6ae6274';
const HELP = `Usage: node eval/cyrillic-gemini4/v4/w5-functional-runner.mjs --series 1|2 MODE
  --plan [--schedule]   Offline counts, wire commitments, debit limits and optional ordered manifest.
  --report              Offline replay, outcomes, uncertainty, conditional branches and costs.
  --live                Paid sequential dispatch under the phase lock. Never retries an ambiguous POST.
  --help                Show this help.`;
const inside = (root, path) => {
  const rel = relative(root, path);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
};

function checkHistory(folder, inventory) {
  let prior = 0;
  for (const [wave, records] of inventory) {
    if (!LIMITS.has(wave)) for (const r of records.values()) prior += charged(r);
  }
  if (prior < PRIOR || hash(readFileSync(join(folder, fileFor('w5.0-10k')))) !== BASELINE) {
    throw new Error('Missing or changed phase baseline.');
  }
}

function summary(plan, phase, mode, stop, schedule) {
  const { jobs, wave, items } = plan;
  const next = nextJob(plan, phase.records);
  const remaining = PHASE_LIMIT - W64_RESERVE - phase.phaseAccounted;
  const available = Math.min(plan.limit - phase.accounted, remaining);
  const counts = Object.fromEntries([...Map.groupBy(jobs, ({ audit: a }) => [a.population, a.stratum, a.arm].join('/'))]
    .map(([key, group]) => [key, group.length]));
  const costs = jobs.map((j) => j.audit.reserve_nusd);
  return { wave, mode, stop, plan_sha256: plan.id, endpoint: ENDPOINT, max_tokens: CAP, max_slots: jobs.length,
    unconditional: jobs.filter((j) => !j.audit.after).length, by_condition: counts,
    hamming_pairs: items.reduce((n, item) => n + (item.hamming_pairs ?? 0), 0), normalization: plan.normalizer,
    budget_nusd: { limit: plan.limit, accounted: phase.accounted, available, phase_limit: PHASE_LIMIT,
      phase_accounted: phase.phaseAccounted, phase_available: remaining, protected_w64: W64_RESERVE,
      min_reserve: Math.min(...costs), max_reserve: Math.max(...costs), sum_reserves: costs.reduce((s, x) => s + x, 0),
      next_reserve: next?.audit.reserve_nusd ?? null, phase_stop: phase.exceeded || phase.boundExceeded },
    ...(schedule ? { schedule: jobs.map((j) => j.audit) } : {}),
    ...(mode === 'plan' ? {} : summarize(plan, phase.records, charged)) };
}

/** Only isolated directories under the OS temporary root accept a synthetic transport. */
export async function runFunctional({ series, mode, schedule = false, directory = HERE, send, catalog, now = Date.now } = {}) {
  const def = SERIES.find((s) => s.series === series);
  if (!def || !['plan', 'report', 'live'].includes(mode) || (schedule && mode !== 'plan')) {
    throw new Error('Choose series 1 or 2 and one mode. See --help.');
  }
  const folder = realpathSync(directory), live = mode === 'live';
  const canonical = relative(realpathSync(HERE), folder) === '';
  if (live && (canonical ? send !== undefined || catalog !== undefined || now !== Date.now
    : typeof send !== 'function' || typeof catalog !== 'function' || !inside(realpathSync(tmpdir()), folder)
      || inside(realpathSync(join(HERE, '../../..')), folder))) throw new Error('Unapproved W5 functional transport or directory.');
  const { wave } = def;
  const journal = join(folder, fileFor(wave));
  const release = live ? await lockPhase(folder) : null;
  try {
    for (const key of LIMITS.keys()) {
      const stat = lstatSync(join(folder, fileFor(key)), { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('W5 requires regular unshared journals.');
    }
    const plan = buildPlan(wave);
    const phase = loadPhase(journal, wave, [], { captureInventory: canonical });
    if (canonical) checkHistory(folder, phase.inventory);
    const { records } = phase;
    const report = (stop = null) => summary(plan, phase, mode, stop, schedule);
    if (!live) return report();
    if (plan.id !== def.sha256) throw new Error('Unregistered W5 manifest.');
    if ([...records.values()].some(sealed)) return report('run_sealed');
    if (phase.exceeded || phase.boundExceeded) return report('phase_stop');
    const generations = new Set([...records.values()].map((r) => r.result.generation_id));
    const available = () => Math.min(plan.limit - phase.accounted, PHASE_LIMIT - W64_RESERVE - phase.phaseAccounted);
    let lastAt = phase.lastAt ?? 0;
    const timestamp = () => {
      const t = now();
      if (!Number.isSafeInteger(t) || t < lastAt) throw new Error('Invalid W5 clock.');
      lastAt = t;
      return t;
    };
    let sender, evidence;
    for (let job = nextJob(plan, records); job; job = nextJob(plan, records)) {
      const { id, wire_sha256, reserve_nusd } = job.audit;
      if (reserve_nusd > available()) return report('insufficient_unreserved_budget');
      if (hash(job.wire) !== wire_sha256) throw new Error('W5 wire mismatch.');
      if (!sender) {
        try { evidence = checkCatalog(await (catalog ?? catalogFor)(H), 'flex'); }
        catch { return report('catalog_unconfirmed'); }
        sender = send ?? localSender();
        if (!phase.nonce) append(journal, experiment(plan, timestamp()));
      }
      const reserve = reservation(job, evidence, timestamp());
      append(journal, reserve);
      const sent_at = timestamp();
      const observation = await measure(sender, job, generations);
      const result = { event: 'result', wave, id, wire_sha256, sent_at, at: timestamp(), ...observation };
      if (!validResult(result, reserve, job.gold, generations)) throw new Error('Invalid W5 settlement. Reservation retained.');
      append(journal, result);
      const record = { reserve, result };
      records.set(id, record);
      if (result.generation_id) generations.add(result.generation_id);
      phase.accounted += charged(record);
      phase.phaseAccounted += charged(record);
      if (sealed(record)) {
        phase.exceeded = true;
        return report(result.reason);
      }
    }
    return report();
  } finally {
    if (release) await release();
  }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { plan: { type: 'boolean' }, report: { type: 'boolean' },
      live: { type: 'boolean' }, schedule: { type: 'boolean' }, series: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
    if (values.help) console.log(HELP);
    else {
      const modes = ['plan', 'report', 'live'].filter((k) => values[k]);
      if (modes.length !== 1 || !['1', '2'].includes(values.series)) throw new Error('Invalid options.');
      const output = await runFunctional({ mode: modes[0], series: Number(values.series), schedule: values.schedule });
      console.log(JSON.stringify(output, null, 2));
      if (output.stop) process.exitCode = 2;
    }
  } catch (error) {
    if (/^W5 functional plan drift\. Computed SHA-256 [a-f0-9]{64}$/u.test(error?.message)) console.error(error.message);
    else console.error('W5 functional run failed. Check --help, manifest and phase ledger before proceeding.');
    process.exitCode = 1;
  }
}
