import { randomBytes } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleepMs } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { append, charged, fileFor, loadPhase, lockPhase, PHASE_LIMIT, validResult, W64_RESERVE } from './w1-runner.mjs';
import { hash, localSender, measureRequest } from './w1-traffic.mjs';
import { catalogFor, checkEndpoint } from './w2-measure.mjs';
import { rates, STUDIO } from './w2-plan.mjs';
import { ATTEMPTS, CACHE_EXTRA, CAP_PROTOCOL, cells, LEDGER_LIMITS, LIMITS, LOW_10K, LOW_GROUPS, LOW_PROTOCOL,
  lowCanaryState, lowVariant, nextLowCanary, RECOVERY_GROUPS, RECOVERY_ID, RERUN, ticket, verifiedLowLeg } from './w3-plan.mjs';
import { keyFor, prepare, recoveryStop, requireCacheHistory, requireW3History, validW3Block, validW3CanaryRecovery,
  validW3Reconciliation, validW3Reservation, w3EvidenceDigest } from './w3-journal.mjs';
import { photoRequest } from './w3-photos.mjs';
import { cacheRequest } from './w3-cache.mjs';
import { turnRequest } from './w3-turns.mjs';
import { compareCaps, summarize } from './w3-report.mjs';
import { requireHistory as requireW3Baselines } from './w4-journal.mjs';
import { WAVE as OPTICS_PILOT } from './w4-optics-plan.mjs';
import { PILOT_SHA256 } from './w4-optics-confirm-plan.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const KEEP_INTERVAL_MS = 300_000;
const routeRejected = (result) => result && !result.aborted && [400, 404, 415, 422].includes(result.http_status);
const HELP = `Usage: node eval/cyrillic-gemini4/v4/w3-runner.mjs [--wave w3.1|w3.2|w3.3] MODE [--group NAME[,NAME...]]
  --dry-run   Render synthetic inputs offline. Show per-group reservations, including conditional slots.
              Unknown future responses are omitted. Every live payload is separately priced before dispatch.
  --report    Recompute entire wave tables and open slots from journals offline.
  --live      Requires --wave. Checks catalog and ledgers. Resumes new slots only, never repeats a reserved POST.
              Untouched W3.3 pairs take priority. A pair forecast never replaces the per-POST reservation.
              Only legacy W3.3 permits interrupted pairs to restart within original attempt and cost caps.
  --cap-10k   Use independent W3.1/W3.3 journals, one POST per slot, and reserve each request at 10,000 tokens.
              W3.2 uses only low on untouched groups in the existing journal.
              Step 1 (offline, once after the independent default-tier route review):
              --wave w3.2 --reconcile segment-text2.warm@1 --evidence ${PILOT_SHA256} --canary-recovery
              Step 2 (live canary only):
              --wave w3.2 --cap-10k --live --group segment-text3
              Both warm and probe must complete on the verified route before selecting any remaining groups.
              Check --wave w3.2 --cap-10k --report for low_recovery. A stop exits live with status 2.
              low_recovery_forbidden closes this branch across invocations. low_canary_not_verified also
              prohibits further dispatch. Neither stop proves rate limiting. No automatic retries.
              Remaining groups: ${RECOVERY_GROUPS.slice(1).join(',')}.
  --skip-caption   With --wave w3.1 --cap-10k and --live or --dry-run, omit caption and dependent recall.
              Existing reservations and the complete offline report remain unchanged.
  --reconcile RESERVED-ID --evidence SHA256 [--canary-recovery]
              Requires --wave. Record an operator-verified billing and route review offline for one settled policy stop.
              With --canary-recovery, record independent route evidence for the active W3.2 low canary's blocking ID.
              First reconcile any policy stop on that ID with the ordinary command.
              Verify a successful independent request made after the failure on the same Hydrogen / low / AI Studio
              endpoint and default tier with its price reconciled. A success on Flex alone uses a different tier.
              Retain the independent evidence outside the project. Charges and reservations stay on the ledger.
  --group     Exact registered group names from --dry-run. All four keep groups take about ten minutes together.
  --low-recovery   Legacy W3.2 offline reproduction with --dry-run --group and max_tokens=320.
              Legacy live dispatch is paused in the canonical ledger. Groups: ${LOW_GROUPS.join(',')}.
  --help      Show usage. No remote content, prompt, credential or journal arguments are accepted.`;

// * Admission forecasts cover the entire cohort. A prior complete pair supplies the same arm/turn prices.
// * Without one, estimate cold inputs from the archive shape and charge the full output cap.
function forecast(cohort, records, firstReserve) {
  const first = cohort[0];
  const prior = [...Map.groupBy([...records.values()], ({ reserve }) => reserve.group + '@' + reserve.attempt).values()]
    .findLast((group) => group.length === cohort.length && group.every(({ reserve, result }) =>
      reserve.model === first.model && reserve.group !== 'fresh' && first.group !== 'fresh'
      && ['completed', 'failed'].includes(result?.status) && result.route.verification === 'verified'));
  const rate = rates(first.model);
  const estimate = (cell) => {
    if (prior) return charged(prior.find(({ reserve }) => reserve.arm === cell.arm && reserve.turn === cell.turn));
    const archive = cell.arm === 'delta-fresh' && cell.turn > 1 ? 0
      : ['text-c2', 'delta-fresh'].includes(cell.arm) ? 768 * 6 : 4 * 1080;
    const turns = cell.arm === 'delta-fresh' ? 1 : cell.arm === 'continuation' ? Math.min(3, cell.turn) : cell.turn;
    return (archive + 100 + 50 * turns) * (rate.input + rate.write) + cell.cap * rate.output;
  };
  return { basis: prior ? 'observed_pair' : 'cold_shape_estimate',
    reference: prior ? prior[0].reserve.group + '@' + prior[0].reserve.attempt : null,
    forecast_nusd: cohort.slice(1).reduce((total, cell) => total + estimate(cell), firstReserve) };
}

async function measure(send, job, reserve, now) {
  const start = now();
  const abort = reserve.group === 'keep-abort' && reserve.arm === 'ping';
  const signal = abort ? AbortSignal.timeout(400) : undefined;
  const call = (wire, id) => send(wire, id, signal);
  // * Twelve identical logical subscribers share one in-flight request. No remote reply is persisted.
  let flight;
  const single = (wire, id) => {
    const request = () => (flight ??= call(wire, id));
    return Array.from({ length: 12 }, request)[0];
  };
  let answer;
  const result = await measureRequest(reserve.group === 'singleflight' ? single : call, job.wire, reserve, reserve.id,
    { grade(content) { answer = content; return null; }, timeApi: true,
      diagnostics: [CAP_PROTOCOL, LOW_10K].includes(reserve.protocol) });
  delete result.generation_id;
  if (result.usage.reasoning_tokens > reserve.completion_bound) {
    result.status = 'policy_stop'; result.reason = 'reservation_bound_exceeded'; result.score = null;
  } else if (result.reason === 'request_denied' && result.route.verification === 'mismatch') {
    result.reason = 'route_mismatch';
  } else if (result.reason === 'request_denied' || (result.usage.unpriced_components
      && ['completed', 'failed', 'unverified'].includes(result.status))) {
    result.status = 'ambiguous'; result.reason = 'invalid_response';
  }
  // * Commit exactly one user turn. Only a verified completion can supply subsequent assistant context.
  const score = job.settle(result.status === 'completed' ? answer : null);
  if (result.status === 'completed') result.score = score;
  return { event: 'result', wave: reserve.wave, id: reserve.id, sent_at: start, at: now(), ...result,
    abort_requested: abort, aborted: Boolean(signal?.aborted && result.status === 'ambiguous') };
}

function reconcilePolicyStop(journal, record, evidence, now) {
  const result = record?.result;
  if (result?.status !== 'policy_stop') throw new Error('The reservation has no settled W3 policy stop.');
  if (record.reconciliation) {
    if (record.reconciliation.evidence_sha256 !== evidence) throw new Error('Reconciliation already has different evidence.');
    return false;
  }
  const row = { event: 'policy_reconciled', wave: result.wave, id: result.id, at: now(),
    result_sha256: hash(JSON.stringify(result)), evidence_sha256: evidence };
  if (!validW3Reconciliation(row, record)) throw new Error('Invalid W3 reconciliation. Check the settlement time.');
  append(journal, row);
  return true;
}

function reconcileLowCanary(journal, records, id, evidence, now) {
  const record = records.get(id);
  if (record?.canaryRecovery) {
    if (record.canaryRecovery.evidence_sha256 !== evidence) throw new Error('Canary recovery already has different evidence.');
    return false;
  }
  const { group, blocker } = lowCanaryState(records);
  if (!record || record !== blocker) throw new Error('Select the blocking reservation from the active W3.2 low canary.');
  if (record.result?.status === 'policy_stop' && !record.reconciliation) throw new Error('Reconcile the policy stop first.');
  const next = nextLowCanary(records, group);
  if (!next) throw new Error('No untouched W3.2 low canary pair remains.');
  const row = { event: 'low_canary_recovered', wave: 'w3.2', id, at: now(), next_group: next,
    reserve_sha256: hash(JSON.stringify(record.reserve)),
    result_sha256: record.result ? hash(JSON.stringify(record.result)) : null, evidence_sha256: evidence };
  if (!validW3CanaryRecovery(row, records)) throw new Error('Invalid canary recovery. Check the timestamp and evidence digest.');
  append(journal, row);
  return true;
}

/** Live calls to a separate ledger require a fake catalog and sender. The CLI uses the canonical ledger. */
export async function runW3({
  wave, mode, group, cap10k = false, skipCaption = false, lowRecovery = false, reconcile, evidence, canaryRecovery = false,
  directory = HERE, send, catalog, now = Date.now, sleep = sleepMs,
} = {}) {
  if (!LIMITS.has(wave) || !['dry-run', 'live', 'report', 'reconcile'].includes(mode)) throw new Error('Invalid W3 mode or wave.');
  const live = mode === 'live';
  if (skipCaption && (wave !== 'w3.1' || !cap10k || !(live || mode === 'dry-run'))) {
    throw new Error('--skip-caption requires --wave w3.1 --cap-10k and --live or --dry-run.');
  }
  const reconciling = mode === 'reconcile';
  const rerun = cap10k && RERUN.has(wave);
  const ledger = rerun ? RERUN.get(wave) : wave;
  const extended = cap10k && wave === 'w3.2';
  const protocol = extended ? LOW_10K : LOW_PROTOCOL;
  if (canaryRecovery && (!reconciling || wave !== 'w3.2')) throw new Error('Canary recovery requires W3.2 reconciliation. See --help.');
  const evidenceSha256 = reconciling ? w3EvidenceDigest(evidence) : null;
  if (reconciling) {
    if (typeof reconcile !== 'string' || !reconcile || !evidenceSha256 || group !== undefined || send !== undefined || catalog !== undefined) {
      throw new Error('Reconcile one reserved ID with an evidence SHA-256 and no group or transport. See --help.');
    }
  } else if (reconcile !== undefined || evidence !== undefined) {
    throw new Error('A reserved ID and evidence require reconciliation mode. See --help.');
  }
  const canonical = realpathSync(directory) === realpathSync(HERE);
  if (live && (canonical ? send || catalog : !send || !catalog)) throw new Error('Unapproved ledger or transport.');
  const chosenGroups = group?.split(',') ?? (extended && mode === 'dry-run' ? RECOVERY_GROUPS : undefined);
  if (extended && (live || mode === 'dry-run')) lowRecovery = true;
  if (lowRecovery && (wave !== 'w3.2' || !(live || mode === 'dry-run')
      || !chosenGroups?.every((g) => (extended ? RECOVERY_GROUPS : LOW_GROUPS).includes(g)))) {
    throw new Error('Low recovery requires explicit eligible W3.2 groups in live or dry-run mode. See --help.');
  }
  const plan = cells(ledger).map((cell) => lowRecovery && chosenGroups.includes(cell.group) ? lowVariant(cell, protocol) : cell);
  const groups = Map.groupBy(plan, (c) => c.group);
  const chosen = chosenGroups ?? [...groups.keys()];
  if (chosen.some((g) => !groups.has(g)) || (mode === 'report' && group !== undefined)) throw new Error('Unknown group or filtered report.');
  const journal = join(directory, fileFor(ledger));
  const release = live || reconciling ? await lockPhase(directory) : null;
  try {
    if (canonical) {
      if (cap10k || canaryRecovery) requireW3Baselines(directory);
      else requireW3History(directory);
      if (wave === 'w3.2' || rerun) requireCacheHistory(join(directory, fileFor('w3.2')));
      if ((extended || (canaryRecovery && reconcile === RECOVERY_ID))
          && hash(readFileSync(join(directory, fileFor(OPTICS_PILOT)))) !== PILOT_SHA256) {
        throw new Error('Incomplete or changed optics pilot evidence.');
      }
    }
    let phase = loadPhase(journal, ledger, plan);
    let reconciliation;
    if (reconciling) {
      if (canonical && canaryRecovery && !phase.records.get(reconcile)?.canaryRecovery
          && (reconcile !== RECOVERY_ID || evidenceSha256 !== PILOT_SHA256)) {
        throw new Error('Only the attested segment-text2 recovery is authorized.');
      }
      const added = canaryRecovery ? reconcileLowCanary(journal, phase.records, reconcile, evidenceSha256, now)
        : reconcilePolicyStop(journal, phase.records.get(reconcile), evidenceSha256, now);
      reconciliation = { id: reconcile, appended: added };
      if (added) phase = loadPhase(journal, ledger, plan);
    }
    const { records } = phase;
    const canary = wave === 'w3.2' ? lowCanaryState(records) : null;
    const cacheExtended = extended || (canary && [...records.values()].some((r) => r.reserve.protocol === LOW_10K));
    const historical = cacheExtended ? [...records.values()].filter((r) => r.reserve.protocol !== LOW_10K)
      .reduce((total, r) => total + charged(r), 0) : 0;
    const limit = cacheExtended ? Math.min(LEDGER_LIMITS.get(ledger), historical + CACHE_EXTRA)
      : rerun ? LEDGER_LIMITS.get(ledger) : LIMITS.get(wave);
    const nonce = phase.nonce ?? (live ? randomBytes(16).toString('hex') : '0'.repeat(32));
    const skipped = [], preview = [], catalogs = new Map(), states = new Map();
    const available = () => Math.min(limit - phase.accounted, PHASE_LIMIT - W64_RESERVE - phase.phaseAccounted);
    let stop = null;
    const report = () => ({ wave, mode, stop, ledger, budget: { cap_usd: limit / 1e9, accounted_usd: phase.accounted / 1e9,
      ...(cacheExtended ? { historical_usd: historical / 1e9, additional_limit_usd: CACHE_EXTRA / 1e9,
        additional_accounted_usd: (phase.accounted - historical) / 1e9 } : {}),
      remaining_usd: (limit - phase.accounted) / 1e9, available_usd: available() / 1e9,
      phase_accounted_usd: phase.phaseAccounted / 1e9, phase_limit_usd: PHASE_LIMIT / 1e9,
      w64_reserved_usd: W64_RESERVE / 1e9, prior_policy_stop: phase.exceeded }, ...summarize(wave, plan, records, charged),
      ...(rerun ? { cap_comparison: compareCaps(wave, phase.legacyRecords, records, charged) } : {}),
      blocked_budget: [...phase.preflights.values()], skipped, ...(reconciliation ? { reconciliation } : {}) });
    if (mode === 'report' || reconciling) return report();
    if (live && wave === 'w3.2') {
      const prior = [...records.values()];
      const extendedStop = extended && recoveryStop(records);
      if (extendedStop) stop = extendedStop;
      else if (phase.exceeded || available() < 0) stop = 'prior_billing_or_route_stop';
      else if (!extended && (canonical || cacheExtended || records.get(RECOVERY_ID)?.canaryRecovery?.evidence_sha256 === PILOT_SHA256)) {
        stop = 'legacy_route_paused';
      } else if (lowRecovery && prior.some(({ reserve }) => chosen.includes(reserve.group) && reserve.protocol
          && reserve.protocol !== protocol)) stop = 'incompatible_low_protocol';
      else if (!lowRecovery && prior.some(({ reserve, result }) => reserve.protocol || routeRejected(result))) {
        stop = 'legacy_route_paused';
      } else if (lowRecovery && prior.some(({ reserve }) => chosen.includes(reserve.group) && !reserve.protocol)) {
        stop = 'legacy_group_already_started';
      } else if (lowRecovery && canary.receipts.some((receipt) => chosen.includes(records.get(receipt.id).reserve.group))) {
        stop = 'retired_low_canary';
      } else if (lowRecovery && !canary.verified && (chosen.length !== 1 || chosen[0] !== canary.group || canary.blocker)) {
        stop = 'verified_low_canary_required';
      }
      if (stop) return report();
    }
    const build = { 'w3.1': photoRequest, 'w3.2': cacheRequest, 'w3.3': turnRequest }[wave];
    async function request(cell, attempt) {
      if (!states.has(cell.group)) states.set(cell.group, new Map());
      const state = states.get(cell.group);
      const spec = await build(cell, keyFor(wave, nonce, cell, attempt), state);
      return { cell, attempt, ...prepare(cell, spec) };
    }
    const skip = (cell, reason, required) => skipped.push({ slot: cell.id, reason, required_nusd: required });
    const startJournal = () => {
      if (phase.nonce) return;
      append(journal, { event: 'experiment', version: 3, wave: ledger, nonce, at: now() });
      phase.nonce = nonce;
    };
    const attempts = new Map();
    for (const name of chosen) {
      const past = [...records.values()].filter(({ reserve }) => reserve.group === name);
      let attempt = 1;
      if (wave === 'w3.3' && past.length) {
        const last = past.at(-1).reserve.attempt;
        const previous = past.filter(({ reserve }) => reserve.attempt === last);
        const settled = previous.length === groups.get(name).length && previous.every((r) => r.result);
        attempt = settled || rerun ? 0 : last + 1;
        if (live && rerun && !settled) {
          for (const cell of groups.get(name)) {
            if (!records.has(ticket(cell.id, 1, cell.protocol))) skip(cell, 'interrupted_pair_history_unavailable');
          }
        }
      }
      attempts.set(name, attempt);
    }
    const visited = new Set();
    const paired = wave === 'w3.3';
    const schedule = paired && live ? plan.toSorted((a, b) =>
      Number(attempts.get(a.group) > 1) - Number(attempts.get(b.group) > 1)) : plan;
    for (const cell of schedule) {
      const name = cell.group;
      if (!attempts.has(name)) continue;
      if (cell.blocked) { skip(cell, cell.blocked); continue; }
      const attempt = attempts.get(name);
      if (skipCaption && ['caption', 'recall'].includes(cell.arm)) {
        if (!records.has(ticket(cell.id, attempt, cell.protocol))) skip(cell, 'caption_excluded_by_operator');
        continue;
      }
      if (!live) {
        const { audit, settle } = await request(cell, attempt || 1);
        settle(null);
        preview.push({ group: name, slot: cell.id, protocol: cell.protocol, effort: cell.effort, ...audit });
        continue;
      }
      if (!attempt) continue;
      const prior = records.get(ticket(cell.id, attempt, cell.protocol));
      if (prior) {
        // * A resumed low cohort must reproduce the original payload from the ledger nonce and slot.
        if (lowRecovery && prior.reserve.wire_sha256 !== (await request(cell, attempt)).audit.wire_sha256) {
          stop = 'changed_recovery_payload'; break;
        }
        continue;
      }
      if (phase.exceeded || available() < 0) { stop = 'prior_billing_or_route_stop'; break; }
      const cohort = groups.get(name);
      const left = ATTEMPTS.get(wave) - records.size;
      if (paired && !visited.has(name)) {
        const started = new Set([...records.values()].map((r) => r.reserve.group));
        const untouched = attempt > 1 ? plan.filter((c) => !started.has(c.group)).length : 0;
        if (left < cohort.length + untouched) {
          attempts.set(name, 0); skip(cell, 'insufficient_attempts_for_new_pair'); continue;
        }
      }
      if (name === 'stampede' && cohort.some((c) => records.has(c.id + '@1'))) {
        attempts.set(name, 0); skip(cell, 'incomplete_concurrent_batch'); continue;
      }
      const state = states.get(name);
      const find = (arm) => records.get(ticket(name + '.' + arm, 1, cell.protocol))?.result;
      if (cell.arm === 'reload' && !(rerun ? find('low')?.score?.uncertain : state?.get('reload'))) {
        skip(cell, 'no_live_low_trigger'); continue;
      }
      if (cell.arm === 'recall' && !state?.has('captions')) {
        skip(cell, find('caption')?.score?.valid ? 'caption_history_unavailable' : 'no_live_caption'); continue;
      }
      if (['age', 'high-repeat'].includes(cell.arm) && find('high')?.status !== 'completed') {
        skip(cell, 'no_high_control'); continue;
      }
      if (name.startsWith('c2-') && !['cold', 'hot'].includes(cell.arm)
          && !(find('hot')?.route.verification === 'verified' && (extended ? ['completed'] : ['completed', 'failed']).includes(find('hot').status)
            && find('hot').usage.cached_tokens > 0)) {
        skip(cell, 'warm_hit_unconfirmed'); continue;
      }
      const keep = name.startsWith('keep-');
      if (wave === 'w3.2' && (cell.arm === 'probe' || cell.arm === 'ping' || cell.arm === 'hot')) {
        const previous = find(keep && cell.arm === 'probe' ? 'ping' : cell.arm === 'hot' ? 'cold' : 'warm');
        if (!previous || (!previous.aborted && (previous.route.verification !== 'verified'
            || !(extended ? ['completed'] : ['completed', 'failed']).includes(previous.status)))) { skip(cell, 'no_verified_predecessor'); continue; }
        if (keep) {
          const delay = previous.at + KEEP_INTERVAL_MS - now();
          if (delay > 0) await sleep(delay);
        }
      }
      const batch = [];
      for (const c of name === 'stampede' ? cohort : [cell]) batch.push(await request(c, attempt));
      let required = batch.reduce((s, j) => s + j.audit.reserve_nusd, 0);
      let admission;
      if (paired && !rerun && !visited.has(name)) {
        admission = forecast(cohort, records, required);
        batch[0].audit.admission = admission;
        required = admission.forecast_nusd;
      } else if (wave === 'w3.2' && !extended && (cell.arm === 'cold' || (cell.arm === 'warm' && !keep))) {
        required += (await request(cohort[1], attempt)).audit.reserve_nusd;
      } else if (keep && cell.arm === 'warm') {
        // * Keep groups warm concurrently. Protect pending pings and probes when admitting another group.
        for (const pending of plan.filter((c) => c.group.startsWith('keep-') && c.arm !== 'warm'
          && (c.group === name || visited.has(c.group)) && !records.has(c.id + '@1'))) {
          required += (await request(pending, attempt)).audit.reserve_nusd;
        }
      }
      if (required > available() || batch.length > left) {
        skip(cell, required > available() ? 'insufficient_unreserved_budget' : 'attempt_limit', required);
        if (required > available()) {
          const id = ticket(cell.id, attempt, cell.protocol);
          const block = { event: 'preflight_blocked', wave: ledger, id, slot: cell.id, protocol: cell.protocol, attempt, at: now(),
            reason: 'insufficient_unreserved_budget', required_nusd: required, available_nusd: available(),
            ...(admission ? { admission } : {}) };
          if (!validW3Block(block)) throw new Error('Invalid budget preflight.');
          if (!phase.preflights.has(id)) {
            startJournal();
            append(journal, block);
            phase.preflights.set(id, block);
          }
        }
        if (cap10k) { stop = skipped.at(-1).reason; break; }
        if (paired || name === 'stampede' || keep) attempts.set(name, 0);
        continue;
      }
      if (!catalogs.has(cell.model)) {
        try { catalogs.set(cell.model, checkEndpoint(await (catalog ?? catalogFor)(cell.model), cell.model, STUDIO)); }
        catch { stop = 'unverified_catalog_or_price'; break; }
      }
      send ??= localSender();
      startJournal();
      // * Reserve every member before dispatch. A crash leaves all fsynced reservations fully charged.
      for (const job of batch) {
        const reserve = { event: 'reserve', wave: ledger, ...job.cell, ...job.audit, catalog: catalogs.get(cell.model),
          slot: job.cell.id, id: ticket(job.cell.id, attempt, job.cell.protocol), attempt, at: now() };
        if (!validW3Reservation(reserve, records, nonce) || hash(job.wire) !== reserve.wire_sha256 || records.has(reserve.id)) {
          throw new Error('Invalid W3 reservation.');
        }
        append(journal, reserve);
        phase.preflights.delete(reserve.id);
        records.set(reserve.id, { reserve });
        job.reserve = reserve;
        phase.accounted += reserve.reserve_nusd;
        phase.phaseAccounted += reserve.reserve_nusd;
      }
      visited.add(name);
      const results = await Promise.allSettled(batch.map((job) => measure(send, job, job.reserve, now)));
      for (const [i, settled] of results.entries()) {
        const reserve = batch[i].reserve;
        const result = settled.value;
        if (settled.status !== 'fulfilled' || !validResult(result, reserve)) { stop = 'unsettled_reservation'; continue; }
        append(journal, result);
        const record = records.get(reserve.id);
        record.result = result;
        const delta = charged(record) - reserve.reserve_nusd;
        phase.accounted += delta;
        phase.phaseAccounted += delta;
        if (result.status === 'policy_stop') phase.exceeded = true;
        const branchStop = extended && recoveryStop(records);
        if (branchStop) stop = branchStop;
        else if (phase.exceeded || [401, 402, 403, 429].includes(result.http_status)
          || (lowRecovery && name === canary.group && !verifiedLowLeg(record))
          || (result.status === 'ambiguous' && !result.aborted && (paired || wave === 'w3.2' || !routeRejected(result)))) {
          stop = reserve.id + '/' + result.reason;
        }
      }
      if (stop) break;
    }
    if (!live) return { ...report(), preview: [...Map.groupBy(preview, (r) => r.group)].map(([name, rows]) => ({
      group: name, slots: rows.length, full_price_nusd: rows.reduce((s, r) => s + r.reserve_nusd, 0),
      max_reservation_nusd: Math.max(...rows.map((r) => r.reserve_nusd)),
      completion_bounds: [...new Set(rows.map((r) => r.completion_bound))],
      ...(paired && !rerun ? { admission: forecast(groups.get(name), records, rows[0].reserve_nusd) } : {}),
      max_prompt_bound: Math.max(...rows.map((r) => r.prompt_bound)), max_wire_bytes: Math.max(...rows.map((r) => r.wire_bytes)),
      ...(group ? { requests: rows } : {}) })) };
    return report();
  } finally { if (release) await release(); }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const { values } = parseArgs({ options: { wave: { type: 'string', multiple: true }, group: { type: 'string' },
      reconcile: { type: 'string', multiple: true }, evidence: { type: 'string', multiple: true },
      'cap-10k': { type: 'boolean' }, 'canary-recovery': { type: 'boolean' }, 'low-recovery': { type: 'boolean' },
      'skip-caption': { type: 'boolean' }, 'dry-run': { type: 'boolean' }, live: { type: 'boolean' },
      report: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
    if (values.help) console.log(HELP);
    else {
      const modes = ['dry-run', 'live', 'report'].filter((key) => values[key]);
      if (values.reconcile) modes.push('reconcile');
      const selectedWave = values.wave?.at(-1);
      if (modes.length !== 1 || (!selectedWave && (values.live || values.group || values.reconcile || values['skip-caption']))) {
        throw new Error('Choose mode and wave. See --help.');
      }
      if (values.reconcile && (values.wave.length !== 1 || values.reconcile.length !== 1 || values.evidence?.length !== 1)) {
        throw new Error('Specify --wave, --reconcile and --evidence once each. See --help.');
      }
      const summaries = [];
      for (const wave of selectedWave ? [selectedWave] : LIMITS.keys()) {
        const result = await runW3({ wave, mode: modes[0], group: values.group, cap10k: values['cap-10k'], lowRecovery: values['low-recovery'],
          skipCaption: values['skip-caption'],
          reconcile: values.reconcile?.[0], evidence: values.evidence?.[0], canaryRecovery: values['canary-recovery'] });
        summaries.push(result);
        if (result.stop) process.exitCode = 2;
      }
      console.log(JSON.stringify(summaries, null, 2));
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
