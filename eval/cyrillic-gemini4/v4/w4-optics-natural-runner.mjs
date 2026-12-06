import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual as same, parseArgs } from 'node:util';
import { append, charged, fileFor, loadPhase, lockPhase, PHASE_LIMIT, W64_RESERVE } from './w1-runner.mjs';
import { ENDPOINT, hash, localSender } from './w1-traffic.mjs';
import { catalogFor } from './w2-measure.mjs';
import { H } from './w2-plan.mjs';
import { checkCatalog } from './w4-journal.mjs';
import { CONFIRM } from './w4-optics-confirm-plan.mjs';
import { experiment, parseOpticsJournal, requireOpticsHistory, reservation, sealed } from './w4-optics-journal.mjs';
import { CAP } from './w4-optics-plan.mjs';
import { ANALYSIS, BASELINE, DENSE, GEOMETRY, HISTORY, LIMIT, SEED, WAVE, schedule } from './w4-optics-natural-design.mjs';
import { checkStudy, measureNatural, STUDY, validNaturalResult } from './w4-optics-natural-journal.mjs';
import { SIGNATURES } from './w4-optics-natural-manifest.mjs';
import { buildNaturalPlan } from './w4-optics-natural-plan.mjs';
import { saveNaturalSamples } from './w4-optics-natural-render.mjs';
import { naturalReport } from './w4-optics-natural-report.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HELP = `Usage: node eval/cyrillic-gemini4/v4/w4-optics-natural-runner.mjs MODE
  --offline [--samples]    Verify fixtures, PNGs, geometry and signatures. Optionally save fixed samples.
  --dry-run [--schedule]   Verify immutable requests and phase accounting. Optionally include all slot audits.
  --report                 Recompute scores, costs and comparisons from journals without rendering.
  --live-flex              Send only pending slots under the phase lock. A technical stop seals the series.
  --help                   Show this help.`;
const usd = (n) => n / 1e9;
const within = (root, path) => {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
};

function history() {
  const bytes = readFileSync(join(HERE, fileFor(CONFIRM.wave)));
  if (hash(bytes) !== HISTORY) throw new Error('Incomplete or changed optics confirmation.');
  const prior = parseOpticsJournal(bytes.toString('utf8'), charged, CONFIRM);
  if (prior.records.size !== CONFIRM.signatures.length || [...prior.records.values()].some((r) => r.result?.status !== 'completed')) {
    throw new Error('Unsettled historical optics confirmation.');
  }
  return prior.records;
}

function inspectJournal(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('A regular unshared journal is required.');
}

export async function runNatural({ mode, schedule: showSchedule = false, samples = false,
  directory = HERE, send, catalog, now = Date.now } = {}) {
  const live = mode === 'live-flex';
  if ((!live && !['offline', 'dry-run', 'report'].includes(mode)) || (samples && mode !== 'offline')
      || (showSchedule && mode !== 'dry-run')) throw new Error('Choose one natural optics mode. See --help.');
  const folder = realpathSync(directory);
  const canonical = relative(realpathSync(HERE), folder) === '';
  if (live && (canonical ? send !== undefined || catalog !== undefined || now !== Date.now
    : typeof send !== 'function' || typeof catalog !== 'function' || !within(realpathSync(tmpdir()), folder)
      || within(realpathSync(join(HERE, '../../..')), folder))) throw new Error('Unapproved natural optics transport or directory.');
  checkStudy();
  const old = history();
  const plan = mode === 'report' ? null : buildNaturalPlan();
  if (plan && !same(plan.signatures, SIGNATURES)) throw new Error('Natural optics manifest drift.');
  const jobs = plan?.jobs ?? schedule().map((audit) => ({ audit }));
  const header = { wave: WAVE, mode, plan_sha256: STUDY.id, historical_sha256: HISTORY, seed: SEED,
    endpoint: ENDPOINT, max_tokens: CAP, slots: jobs.length,
    layers: Object.fromEntries([...Map.groupBy(jobs, (j) => j.audit.layer)].map(([k, v]) => [k, v.length])) };
  if (mode === 'offline') {
    if (samples) saveNaturalSamples(plan.pages);
    return { ...header, geometry: GEOMETRY, dense: DENSE, pixels: plan.pixels, analysis: ANALYSIS };
  }
  const journal = join(folder, fileFor(WAVE));
  const release = live ? await lockPhase(folder) : null;
  try {
    if (canonical) requireOpticsHistory(folder, CONFIRM, charged);
    const read = () => {
      inspectJournal(journal);
      const state = loadPhase(journal, WAVE, []);
      if (canonical && state.phaseAccounted - state.accounted < BASELINE) throw new Error('Incomplete phase history.');
      return state;
    };
    let phase = read();
    const available = () => Math.min(LIMIT - phase.accounted, PHASE_LIMIT - W64_RESERVE - phase.phaseAccounted);
    const report = (stop = null) => ({
      ...header, stop, budget: { cap_usd: usd(LIMIT), accounted_usd: usd(phase.accounted), available_usd: usd(available()),
        phase_accounted_usd: usd(phase.phaseAccounted), phase_limit_usd: usd(PHASE_LIMIT), w64_reserved_usd: usd(W64_RESERVE),
        prior_bound_exceeded: phase.exceeded, started: phase.records.size,
        sealed: [...phase.records.values()].some(sealed),
        ...(plan ? { largest_reservation_usd: usd(Math.max(...jobs.map((j) => j.audit.reserve_nusd))),
          next_reservation_usd: usd(jobs[phase.records.size]?.audit.reserve_nusd ?? 0),
          all_reservations_usd: usd(jobs.reduce((n, j) => n + j.audit.reserve_nusd, 0)) } : {}) },
      ...(mode === 'dry-run' ? { analysis: ANALYSIS } : naturalReport(jobs, phase.records, old, charged)),
      ...(showSchedule ? { schedule: jobs.map((j) => j.audit) } : {}),
    });
    if (!live) return report();
    let sender, evidence;
    let lastAt = phase.lastAt ?? 0;
    const timestamp = () => {
      const value = now();
      if (!Number.isSafeInteger(value) || value < lastAt) throw new Error('Natural optics clock regression.');
      lastAt = value;
      return value;
    };
    const generations = new Set([...phase.records.values()].map((r) => r.result?.generation_id).filter(Boolean));
    for (;;) {
      if (phase.exceeded || available() < 0) return report('prior_billing_bound_exceeded');
      if ([...phase.records.values()].some(sealed)) return report('series_sealed');
      const index = phase.records.size;
      const job = jobs[index];
      if (!job) return report();
      const { id, wire_sha256, reserve_nusd } = job.audit;
      if (reserve_nusd > available()) return report('insufficient_unreserved_budget');
      if (hash(job.wire) !== wire_sha256) throw new Error('Natural optics request digest mismatch.');
      if (!sender) {
        try { evidence = checkCatalog(await (catalog ?? catalogFor)(H), 'flex'); }
        catch { return report('catalog_unconfirmed'); }
        sender = send ?? localSender();
      }
      inspectJournal(journal);
      if (!phase.nonce) append(journal, experiment(timestamp(), STUDY));
      const reserve = reservation(job.audit, evidence, timestamp(), STUDY);
      append(journal, reserve);
      const sent_at = timestamp();
      const observation = await measureNatural(sender, job, generations);
      const result = { event: 'result', wave: WAVE, id, wire_sha256, sent_at, at: timestamp(), ...observation };
      if (!validNaturalResult(result, reserve, generations)) throw new Error('Invalid natural optics settlement. Reservation retained.');
      inspectJournal(journal);
      append(journal, result);
      if (result.generation_id) generations.add(result.generation_id);
      phase = read();
      if (phase.records.size !== index + 1 || !same(phase.records.get(id)?.result, result)) {
        throw new Error('Journal changed while holding the phase lock.');
      }
      if (sealed(phase.records.get(id))) return report(result.reason);
    }
  } finally {
    if (release) await release();
  }
}

if (import.meta.main) {
  try {
    const modes = ['offline', 'dry-run', 'report', 'live-flex'];
    const { values } = parseArgs({ options: { ...Object.fromEntries(modes.map((k) => [k, { type: 'boolean' }])),
      schedule: { type: 'boolean' }, samples: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
    if (values.help) console.log(HELP);
    else {
      const selected = modes.filter((k) => values[k]);
      if (selected.length !== 1) throw new Error('Choose one natural optics mode. See --help.');
      const result = await runNatural({ mode: selected[0], schedule: values.schedule, samples: values.samples });
      console.log(JSON.stringify(result, null, 2));
      if (result.stop) process.exitCode = 2;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
