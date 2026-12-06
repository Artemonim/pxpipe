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
import { parseFamiliesJournal, STUDY as FAMILIES } from './w4-optics-families-journal.mjs';
import { experiment, requireOpticsHistory, reservation, sealed } from './w4-optics-journal.mjs';
import { measureNatural, validTranscription } from './w4-optics-natural-journal.mjs';
import { CAP } from './w4-optics-plan.mjs';
import { ANCHOR, BASELINE, CARDS, FONTS, LIMIT, PRIOR, ROUNDS, SEED, WAVE } from './w4-optics-families-dash-design.mjs';
import { checkStudy, gradeDash, STUDY, validDash } from './w4-optics-families-dash-journal.mjs';
import { MANIFEST, NONCES, SIGNATURES } from './w4-optics-families-dash-manifest.mjs';
import { buildDashPlan, probeSummary, readDashPages } from './w4-optics-families-dash-plan.mjs';
import { dashReport } from './w4-optics-families-dash-report.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HELP = `Usage: node eval/cyrillic-gemini4/v4/w4-optics-families-dash-runner.mjs MODE
  --offline [--verify-render]  Check frozen PNGs, historical controls and wires. Optionally rebuild all font probes.
  --dry-run [--schedule]       Check budget and optionally show the ordered reservation audits.
  --report                     Recompute the descriptive paired results and costs from the ledger.
  --live-flex                  Send unstarted slots once under the shared phase lock.
  --help                       Show this help.`;
const usd = (n) => n / 1e9;
const within = (root, path) => {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
};

function verifyHistory() {
  const raw = readFileSync(join(HERE, fileFor(FAMILIES.wave)));
  const snapshot = readFileSync(join(HERE, 'w4-optics-families-aggregate.json'));
  if (hash(raw) !== PRIOR.raw || hash(snapshot) !== PRIOR.aggregate) throw new Error('Changed Families history.');
  const prior = parseFamiliesJournal(raw.toString('utf8'), charged);
  const report = JSON.parse(snapshot);
  if (prior.accounted !== PRIOR.accounted || prior.records.size !== 400
      || [...prior.records.values()].some((r) => r.result?.status !== 'completed')
      || report.plan_sha256 !== PRIOR.plan || report.budget.accounted_usd !== usd(prior.accounted)
      || report.budget.phase_accounted_usd !== usd(BASELINE)) throw new Error('Incomplete Families baseline.');
}

function inspectJournal(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('A regular unshared dash journal is required.');
}

export async function runDash({ mode, schedule = false, verifyRender = false,
  directory = HERE, send, catalog, now = Date.now } = {}) {
  const live = mode === 'live-flex';
  if ((!live && !['offline', 'dry-run', 'report'].includes(mode)) || (verifyRender && mode !== 'offline')
      || (schedule && mode !== 'dry-run')) throw new Error('Choose one dash mode. See --help.');
  const folder = realpathSync(directory);
  const canonical = relative(realpathSync(HERE), folder) === '';
  if (live && (canonical ? send !== undefined || catalog !== undefined || now !== Date.now
    : typeof send !== 'function' || typeof catalog !== 'function' || !within(realpathSync(tmpdir()), folder)
      || within(realpathSync(join(HERE, '../../..')), folder))) throw new Error('Unapproved dash transport or directory.');
  checkStudy();
  const pages = readDashPages(MANIFEST);
  const { jobs, signatures } = buildDashPlan(pages.images, NONCES, pages.controls);
  if (!same(signatures, SIGNATURES)) throw new Error('Dash request drift.');
  const header = { wave: WAVE, mode, plan_sha256: STUDY.id, manifest_sha256: MANIFEST, prior: PRIOR,
    seed: SEED, endpoint: ENDPOINT, max_tokens: CAP, slots: jobs.length, keys: CARDS, anchor: ANCHOR,
    dash_fonts: FONTS, rounds: ROUNDS, disclosure: 'none' };
  const journal = join(folder, fileFor(WAVE));
  const release = live ? await lockPhase(folder) : null;
  try {
    verifyHistory();
    if (mode === 'offline') {
      if (verifyRender) {
        const { renderDash } = await import('./w4-optics-families-dash-render.mjs');
        const rebuilt = renderDash();
        if (!same(rebuilt.manifest, pages.manifest) || !same(rebuilt.images, pages.images)) throw new Error('Dash render drift.');
      }
      const summary = Object.fromEntries(CARDS.map((key) => [key, probeSummary(pages.manifest.probes[key])]));
      return { ...header, verified_render: verifyRender, probe_summary: summary, ...pages.manifest };
    }
    if (canonical) requireOpticsHistory(folder, CONFIRM, charged);
    const read = () => {
      inspectJournal(journal);
      const state = loadPhase(journal, WAVE, []);
      if (canonical && state.phaseAccounted - state.accounted < BASELINE) throw new Error('Incomplete phase history.');
      return state;
    };
    let phase = read();
    const available = () => Math.min(LIMIT - phase.accounted, PRIOR.limit - PRIOR.accounted - phase.accounted,
      PHASE_LIMIT - W64_RESERVE - phase.phaseAccounted);
    const report = (stop = null) => ({
      ...header, stop, budget: { cap_usd: usd(LIMIT), accounted_usd: usd(phase.accounted), available_usd: usd(available()),
        families_cap_usd: usd(PRIOR.limit), families_including_dash_usd: usd(PRIOR.accounted + phase.accounted),
        phase_accounted_usd: usd(phase.phaseAccounted), phase_limit_usd: usd(PHASE_LIMIT), w64_reserved_usd: usd(W64_RESERVE),
        prior_bound_exceeded: phase.exceeded, started: phase.records.size, sealed: [...phase.records.values()].some(sealed),
        largest_reservation_usd: usd(Math.max(...jobs.map((j) => j.audit.reserve_nusd))),
        next_reservation_usd: usd(jobs[phase.records.size]?.audit.reserve_nusd ?? 0),
        all_reservations_usd: usd(jobs.reduce((n, j) => n + j.audit.reserve_nusd, 0)) },
      ...(mode === 'dry-run' ? {} : dashReport(jobs, phase.records, charged)),
      ...(schedule ? { schedule: jobs.map((j) => j.audit) } : {}),
    });
    if (!live) return report();
    let sender, evidence;
    let lastAt = phase.lastAt ?? 0;
    const timestamp = () => {
      const value = now();
      if (!Number.isSafeInteger(value) || value < lastAt) throw new Error('Dash clock regression.');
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
      if (hash(job.wire) !== wire_sha256) throw new Error('Dash request digest mismatch.');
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
      const observation = await measureNatural(sender, job, generations, gradeDash);
      const result = { event: 'result', wave: WAVE, id, wire_sha256, sent_at, at: timestamp(), ...observation };
      if (!validTranscription(result, reserve, generations, WAVE, validDash)) {
        throw new Error('Invalid dash settlement. Reservation retained.');
      }
      inspectJournal(journal);
      append(journal, result);
      if (result.generation_id) generations.add(result.generation_id);
      phase = read();
      if (phase.records.size !== index + 1 || !same(phase.records.get(id)?.result, result)) {
        throw new Error('Dash journal changed while holding the phase lock.');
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
      schedule: { type: 'boolean' }, 'verify-render': { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
    if (values.help) console.log(HELP);
    else {
      const selected = modes.filter((k) => values[k]);
      if (selected.length !== 1) throw new Error('Choose one dash mode. See --help.');
      const result = await runDash({ mode: selected[0], schedule: values.schedule, verifyRender: values['verify-render'] });
      console.log(JSON.stringify(result, null, 2));
      if (result.stop) process.exitCode = 2;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
