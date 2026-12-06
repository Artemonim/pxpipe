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
import { ANALYSIS, BASELINE, GEOMETRIES, HISTORY, KEYS, LIMIT, SEED, STRICT, STRONG, WAVE, WEAK, schedule }
  from './w4-optics-families-design.mjs';
import { checkStudy, STUDY } from './w4-optics-families-journal.mjs';
import { MANIFEST, SIGNATURES } from './w4-optics-families-manifest.mjs';
import { buildFamiliesPlan, readPages, verifyAnchors } from './w4-optics-families-plan.mjs';
import { familiesReport } from './w4-optics-families-report.mjs';
import { experiment, parseOpticsJournal, requireOpticsHistory, reservation, sealed } from './w4-optics-journal.mjs';
import { HISTORY as CONFIRM_HISTORY, WAVE as NATURAL } from './w4-optics-natural-design.mjs';
import { measureNatural, parseNaturalJournal, validTranscription } from './w4-optics-natural-journal.mjs';
import { cell, observation } from './w4-optics-natural-report.mjs';
import { CAP } from './w4-optics-plan.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HELP = `Usage: node eval/cyrillic-gemini4/v4/w4-optics-families-runner.mjs MODE
  --offline [--verify-render]  Verify pinned pages and wires. Optionally re-render with the exact Windows fonts.
  --dry-run [--schedule]       Check the plan and phase budget. Optionally print all reservation audits.
  --report                     Recompute ITT, usage and paired comparisons from journals.
  --live-flex                  Dispatch unstarted slots once under the shared v4 phase lock.
  --help                       Show this help.`;
const usd = (n) => n / 1e9;
const within = (root, path) => {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
};

function history() {
  const read = (wave, expected) => {
    const bytes = readFileSync(join(HERE, fileFor(wave)));
    if (hash(bytes) !== expected) throw new Error('Missing or changed history for ' + wave);
    return bytes.toString('utf8');
  };
  const natural = parseNaturalJournal(read(NATURAL, HISTORY), charged);
  const confirm = parseOpticsJournal(read(CONFIRM.wave, CONFIRM_HISTORY), charged, CONFIRM);
  const main = [...natural.records.values()].filter((r) => r.reserve.layer === 'main')
    .map((r) => observation(r.reserve, r));
  const targets = main.filter((r) => !r.control);
  const grouped = Map.groupBy(targets, (r) => r.key);
  const exact = (key) => grouped.get(key).filter((r) => r.solved).length;
  const strong = ['quote', 'name', 'assert', 'button'].map((kind) =>
    [...grouped.keys()].filter((key) => key.startsWith(kind + '-') && exact(key) === 8).sort()[0]);
  const weak = [...grouped.keys()].sort().sort((a, b) => exact(a) - exact(b)).slice(0, 2);
  if (targets.length !== 192 || targets.some((r) => r.hit !== r.denominator)
      || !same(strong, STRONG) || !same(weak, WEAK) || !same(weak.map(exact), [0, 1])) {
    throw new Error('Unexpected Natural selection.');
  }
  const prior = main.filter((r) => KEYS.includes(r.key));
  const strict = [...confirm.records.values()].filter((r) => r.reserve.cluster === 0 && r.reserve.tier === 'flex')
    .map((r) => observation({ ...r.reserve, key: STRICT }, r));
  const controls = (rows) => cell(rows.filter((r) => r.control), charged);
  return { rows: [...prior, ...strict], selection: { strong, weak, strict: STRICT,
    exact_of_8: Object.fromEntries(KEYS.map((key) => [key, exact(key)])),
    previous_no_context: { main: controls(prior), strict: controls(strict) } } };
}

function inspectJournal(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('A regular unshared journal is required.');
}

export async function runFamilies({ mode, schedule: showSchedule = false, verifyRender = false,
  directory = HERE, send, catalog, now = Date.now } = {}) {
  const live = mode === 'live-flex';
  if ((!live && !['offline', 'dry-run', 'report'].includes(mode)) || (verifyRender && mode !== 'offline')
      || (showSchedule && mode !== 'dry-run')) throw new Error('Choose one families mode. See --help.');
  const folder = realpathSync(directory);
  const canonical = relative(realpathSync(HERE), folder) === '';
  if (live && (canonical ? send !== undefined || catalog !== undefined || now !== Date.now
    : typeof send !== 'function' || typeof catalog !== 'function' || !within(realpathSync(tmpdir()), folder)
      || within(realpathSync(join(HERE, '../../..')), folder))) throw new Error('Unapproved families transport or directory.');
  checkStudy();
  const prior = history();
  const pages = mode === 'report' ? null : readPages(MANIFEST);
  if (pages) verifyAnchors(pages.images, prior.rows);
  const plan = pages ? buildFamiliesPlan(pages.images) : null;
  if (plan && !same(plan.signatures, SIGNATURES)) throw new Error('Families request drift.');
  const jobs = plan?.jobs ?? schedule().map((audit) => ({ audit }));
  const header = { wave: WAVE, mode, plan_sha256: STUDY.id, manifest_sha256: MANIFEST, historical_sha256: HISTORY,
    seed: SEED, endpoint: ENDPOINT, max_tokens: CAP, slots: jobs.length, selection: prior.selection,
    layers: Object.fromEntries([...Map.groupBy(jobs, (j) => j.audit.layer)].map(([k, v]) => [k, v.length])) };
  if (mode === 'offline') {
    if (verifyRender) {
      const { renderFamilies } = await import('./w4-optics-families-render.mjs');
      const rebuilt = renderFamilies();
      if (!same(rebuilt.manifest, pages.manifest) || !rebuilt.pack.equals(pages.pack)) throw new Error('Render drift.');
    }
    return { ...header, geometry: GEOMETRIES, verified_render: verifyRender, analysis: ANALYSIS, ...pages.manifest };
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
        prior_bound_exceeded: phase.exceeded, started: phase.records.size, sealed: [...phase.records.values()].some(sealed),
        ...(plan ? { largest_reservation_usd: usd(Math.max(...jobs.map((j) => j.audit.reserve_nusd))),
          next_reservation_usd: usd(jobs[phase.records.size]?.audit.reserve_nusd ?? 0),
          all_reservations_usd: usd(jobs.reduce((n, j) => n + j.audit.reserve_nusd, 0)) } : {}) },
      ...(mode === 'dry-run' ? { analysis: ANALYSIS } : familiesReport(jobs, phase.records, charged)),
      ...(showSchedule ? { schedule: jobs.map((j) => j.audit) } : {}),
    });
    if (!live) return report();
    let sender, evidence;
    let lastAt = phase.lastAt ?? 0;
    const timestamp = () => {
      const value = now();
      if (!Number.isSafeInteger(value) || value < lastAt) throw new Error('Families clock regression.');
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
      if (hash(job.wire) !== wire_sha256) throw new Error('Families request digest mismatch.');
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
      if (!validTranscription(result, reserve, generations, WAVE)) throw new Error('Invalid settlement. Reservation retained.');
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
      schedule: { type: 'boolean' }, 'verify-render': { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
    if (values.help) console.log(HELP);
    else {
      const selected = modes.filter((k) => values[k]);
      if (selected.length !== 1) throw new Error('Choose one families mode. See --help.');
      const result = await runFamilies({ mode: selected[0], schedule: values.schedule, verifyRender: values['verify-render'] });
      console.log(JSON.stringify(result, null, 2));
      if (result.stop) process.exitCode = 2;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
