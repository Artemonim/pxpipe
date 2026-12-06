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
import { experiment, measure, requireOpticsHistory, reservation, sealed, validResult } from './w4-optics-journal.mjs';
import { buildPlan, CAP, PILOT } from './w4-optics-plan.mjs';
import { COMBINED_LIMIT, CONFIRM, PILOT_ACCOUNTED, PILOT_SHA256 } from './w4-optics-confirm-plan.mjs';
import { confirmationReport } from './w4-optics-confirm-report.mjs';
import { auditPixels, FONTS, renderFixtures, saveSamples } from './w4-optics-render.mjs';
import { summarize } from './w4-optics-report.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HELP = `Usage: node eval/cyrillic-gemini4/v4/w4-optics-runner.mjs MODE
  --offline [--samples]    Audit Z3, downsampling and clipping. Optionally save four frozen example PNGs.
  --dry-run [--schedule]   Verify the plan, history and budget offline. Optionally show the wire manifest.
  --report                 Recompute offline outcomes, paired contrasts and costs from the journal.
  --live-flex              Dispatch only unsent flex cells, once each, until a technical stop.
  --live-default           Independently dispatch the two default cells. Never a fallback.
  --confirm                Select the separate 84-slot flex confirmation with --dry-run, --report or --live-flex.
  --help                   Show this help.`;
const usd = (n) => n / 1e9;
const total = (jobs) => jobs.reduce((sum, j) => sum + j.audit.reserve_nusd, 0);
const within = (root, path) => {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
};

export async function runOptics({ mode, schedule = false, samples = false, confirm = false,
  directory = HERE, send, catalog, now = Date.now } = {}) {
  if (typeof confirm !== 'boolean' || (confirm && !['dry-run', 'report', 'live-flex'].includes(mode))) {
    throw new Error('Confirmation requires --dry-run, --report or --live-flex.');
  }
  const study = confirm ? CONFIRM : PILOT;
  const { wave, limit, tiers } = study;
  const tier = tiers.find((t) => mode === 'live-' + t);
  if ((!tier && !['dry-run', 'report', 'offline'].includes(mode)) || (schedule && mode !== 'dry-run')
      || (samples && mode !== 'offline')) throw new Error('Choose one optics mode. See --help.');
  const folder = realpathSync(directory);
  const canonical = relative(realpathSync(HERE), folder) === '';
  if (tier && (canonical ? send !== undefined || catalog !== undefined || now !== Date.now
    : typeof send !== 'function' || typeof catalog !== 'function' || !within(realpathSync(tmpdir()), folder)
      || within(realpathSync(join(HERE, '../../..')), folder))) throw new Error('Unapproved optics transport or directory.');
  const images = renderFixtures(study.fixtures);
  const plan = buildPlan(images, study);
  if (mode === 'offline') {
    const pixels = auditPixels();
    if (samples) saveSamples(images);
    return { wave, mode, plan_sha256: plan.id, fonts: FONTS, pixels,
      images: Object.fromEntries(Object.entries(images).map(([arm, data]) => [arm,
        { alphabet: hash(data.alphabet), targets: data.targets.map(hash) }])) };
  }
  const journal = join(folder, fileFor(wave));
  const release = tier ? await lockPhase(folder) : null;
  try {
    const stat = lstatSync(journal, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Optics requires a regular unshared journal.');
    if (canonical) requireOpticsHistory(folder, study, charged);
    const phase = loadPhase(journal, wave, []);
    const { records } = phase;
    const generations = new Set([...records.values()].map((r) => r.result?.generation_id).filter(Boolean));
    const available = () => Math.min(limit - phase.accounted, PHASE_LIMIT - W64_RESERVE - phase.phaseAccounted);
    const pending = (t) => plan.byTier.get(t).filter((job) => !records.has(job.audit.id));
    const report = (stop = null) => ({
      wave, mode, stop, plan_sha256: plan.id, endpoint: ENDPOINT, max_tokens: CAP,
      budget: { cap_usd: usd(limit), accounted_usd: usd(phase.accounted), available_usd: usd(available()),
        ...(confirm ? { pilot_sha256: PILOT_SHA256, pilot_accounted_usd: usd(PILOT_ACCOUNTED),
          combined_cap_usd: usd(COMBINED_LIMIT), combined_accounted_usd: usd(PILOT_ACCOUNTED + phase.accounted) } : {}),
        phase_accounted_usd: usd(phase.phaseAccounted), phase_limit_usd: usd(PHASE_LIMIT), w64_reserved_usd: usd(W64_RESERVE),
        prior_bound_exceeded: phase.exceeded, all_reservations_usd: usd(total(plan.jobs)),
        by_tier: Object.fromEntries(tiers.map((t) => [t, { slots: plan.byTier.get(t).length,
          largest_reservation_usd: usd(Math.max(...plan.byTier.get(t).map((job) => job.audit.reserve_nusd))),
          remaining_reservations_usd: usd(total(pending(t))), next_reservation_usd: usd(pending(t)[0]?.audit.reserve_nusd ?? 0),
          sealed: [...records.values()].some((r) => r.reserve.tier === t && sealed(r)) }])) },
      ...(confirm ? confirmationReport(plan, records, charged) : summarize(plan, records, charged)),
      ...(schedule ? { schedule: plan.jobs.map((j) => j.audit) } : {}),
    });
    if (!tier) return report();
    if (phase.exceeded || available() < 0) return report('prior_billing_bound_exceeded');
    if ([...records.values()].some((r) => r.reserve.tier === tier && sealed(r))) return report('tier_sealed');
    const jobs = pending(tier);
    if (!jobs.length) return report();
    if (jobs[0].audit.reserve_nusd > available()) return report('insufficient_unreserved_budget');
    let evidence;
    try { evidence = checkCatalog(await (catalog ?? catalogFor)(H), tier); }
    catch { return report('catalog_unconfirmed'); }
    const sender = send ?? localSender();
    let lastAt = phase.lastAt ?? 0;
    const timestamp = () => {
      const value = now();
      if (!Number.isSafeInteger(value) || value < lastAt) throw new Error('Optics clock regression.');
      lastAt = value;
      return value;
    };
    if (!phase.nonce) append(journal, experiment(timestamp(), study));
    for (const job of jobs) {
      const { id, wire_sha256, reserve_nusd } = job.audit;
      if (reserve_nusd > available()) return report('insufficient_unreserved_budget');
      if (hash(job.wire) !== wire_sha256) throw new Error('Optics request digest mismatch.');
      const reserve = reservation(job.audit, evidence, timestamp(), study);
      append(journal, reserve);
      const sent_at = timestamp();
      const observation = await measure(sender, job, generations);
      const result = { event: 'result', wave, id, wire_sha256, sent_at, at: timestamp(), ...observation };
      if (!validResult(result, reserve, generations, study)) throw new Error('Invalid optics settlement. Reservation retained.');
      append(journal, result);
      if (result.generation_id) generations.add(result.generation_id);
      const record = { reserve, result };
      records.set(id, record);
      phase.accounted += charged(record);
      phase.phaseAccounted += charged(record);
      phase.exceeded ||= result.reason === 'reservation_bound_exceeded';
      if (sealed(record)) return report(result.reason);
    }
    return report();
  } finally {
    if (release) await release();
  }
}

if (import.meta.main) {
  try {
    const modes = ['offline', 'dry-run', 'report', 'live-flex', 'live-default'];
    const { values } = parseArgs({ options: { ...Object.fromEntries(modes.map((k) => [k, { type: 'boolean' }])),
      confirm: { type: 'boolean' }, schedule: { type: 'boolean' }, samples: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
    if (values.help) console.log(HELP);
    else {
      const selected = modes.filter((k) => values[k]);
      if (selected.length !== 1) throw new Error('Choose one optics mode. See --help.');
      const report = await runOptics({ mode: selected[0], schedule: values.schedule, samples: values.samples, confirm: values.confirm });
      console.log(JSON.stringify(report, null, 2));
      if (report.stop) process.exitCode = 2;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
