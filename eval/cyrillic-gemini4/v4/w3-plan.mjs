import { H, N } from './w2-plan.mjs';

export const LIMITS = new Map([['w3.1', 1400e6], ['w3.2', 950e6], ['w3.3', 1050e6]]);
export const RERUN = new Map([['w3.1', 'w3.1-10k'], ['w3.3', 'w3.3-10k']]);
export const CACHE_EXTRA = 2e9;
export const CACHE_HELD = 472_472_976;
export const LEDGER_LIMITS = new Map([...LIMITS, ['w3.2', CACHE_HELD + CACHE_EXTRA],
  [RERUN.get('w3.1'), 3e9], [RERUN.get('w3.3'), 5e9]]);
export const ATTEMPTS = new Map([['w3.1', 91], ['w3.2', 108], ['w3.3', 120],
  [RERUN.get('w3.1'), 91], [RERUN.get('w3.3'), 120]]);
export const CAP_PROTOCOL = 'cap-10k';
export const LOW_10K = 'low-10k';
export const OUTPUT_BOUND = 10_000;
export const originalWave = (wave) => wave.replace(/-10k$/, '');
export const ticket = (slot, attempt, protocol) => slot + '@' + attempt + (protocol === CAP_PROTOCOL ? '-10k' : '');
export const A = ['prior', 'high', 'age', 'low', 'reload', 'relevant', 'phash', 'caption', 'recall', 'sheet'];
export const TURNS = ['text-c2', 'g3t-hollow0'];
export const FRESH = ['delta-fresh', 'continuation'];

// * W3.2 recovery reuses untouched slots, never the failed none treatments or their siblings.
// * Approve the remaining independent groups only after the active text pair verifies the route.
const LOW_CANARIES = ['segment-text1', 'segment-text2', 'segment-text3', 'segment-text4'];
export const LOW_PROTOCOL = 'low-recovery';
export const LOW_GROUPS = [
  ...LOW_CANARIES,
  'segment-vp8l1', 'segment-vp8l2', 'segment-vp8l3', 'segment-vp8l4',
  'c2-1', 'c2-2', 'anchor-neutral1', 'anchor-explicit1', 'anchor-variable1', 'sweep-100000',
];

export const RECOVERY_GROUPS = LOW_GROUPS.slice(2);
export const RECOVERY_CANARY = RECOVERY_GROUPS[0];
export const RECOVERY_ID = 'segment-text2.warm@1';

export function lowVariant(cell, protocol = LOW_PROTOCOL) {
  if (!cell || !LOW_GROUPS.includes(cell.group)) return null;
  if (protocol === LOW_10K && RECOVERY_GROUPS.includes(cell.group)) {
    return { ...cell, protocol, effort: 'low', cap: OUTPUT_BOUND };
  }
  return protocol === LOW_PROTOCOL ? { ...cell, protocol, effort: 'low', cap: 320 } : null;
}

export function verifiedLowLeg(record) {
  return [LOW_PROTOCOL, LOW_10K].includes(record?.reserve.protocol) && record.result?.status === 'completed'
    && record.result.route.verification === 'verified';
}

export function lowCanaryState(records) {
  const receipts = [...records.values()].map((record) => record.canaryRecovery).filter(Boolean);
  const group = receipts.at(-1)?.next_group ?? LOW_CANARIES[0];
  const legs = ['warm', 'probe'].map((arm) => records.get(group + '.' + arm + '@1'));
  const blocker = legs.find((record) => record?.reserve.protocol && !verifiedLowLeg(record));
  return { group, receipts, blocker, verified: legs.every(verifiedLowLeg) };
}

export function nextLowCanary(records, group) {
  const started = new Set([...records.values()].map(({ reserve }) => reserve.group));
  return LOW_CANARIES.slice(LOW_CANARIES.indexOf(group) + 1).find((candidate) => !started.has(candidate));
}

/** Each group owns an independent prefix. A number of planned slots are conditional or gated. */
export function cells(wave) {
  if (wave !== originalWave(wave) && LEDGER_LIMITS.has(wave)) {
    return cells(originalWave(wave)).map((cell) => ({ ...cell, protocol: CAP_PROTOCOL, cap: OUTPUT_BOUND }));
  }
  const list = [];
  function add(group, arm, extra = {}) {
    list.push({ id: [group, arm, extra.turn].filter(Boolean).join('.'), group, arm, model: H,
      effort: 'low', cap: 384, ...extra });
  }
  if (wave === 'w3.1') {
    for (let i = 0; i < 7; i++) {
      // * The oldest receipt has a positive repeat control before the detail mutation.
      const arms = i === 0 ? ['high', 'high-repeat', ...A.slice(2)] : A;
      for (const arm of arms) add('chat' + i, arm, { cap: arm === 'caption' ? 768 : 448 });
    }
    for (let i = 0; i < 3; i++) for (const count of [0, 6, 26, 42, 55]) add('memory' + i, String(count), { count });
    for (const count of [1, 26]) add('linearity', String(count), { count });
    for (const arm of ['original', 'upscale', 'crop-deskew', 'pxpipe']) add('tiny', arm);
  } else if (wave === 'w3.2') {
    function cache(group, arm, extra = {}) { add(group, arm, { cap: 96, effort: 'none', ...extra }); }
    function pair(group, extra = {}, change = {}) {
      cache(group, 'warm', extra);
      cache(group, 'probe', { ...extra, ...change });
    }
    // * Run low-cost pairs before the long profiles. A pair needs room for both uncached reservations.
    for (const carrier of ['text', 'vp8l']) for (let i = 0; i < 5; i++) pair('segment-' + carrier + i, { carrier });
    for (const effort of ['none', 'low', 'medium', 'high']) pair('effort-' + effort, {}, { effort });
    for (const variant of ['tools', 'json-schema', 'key-order', 'canonical']) pair(variant);
    for (let run = 0; run < 3; run++) {
      const variants = ['identical', 'lossless', 'one-pixel', 'low-detail'];
      for (const arm of ['cold', 'hot', ...variants.slice(run), ...variants.slice(0, run)]) cache('c2-' + run, arm);
    }
    for (const style of ['neutral', 'explicit', 'variable']) for (let run = 0; run < 2; run++) {
      pair('anchor-' + style + run, { style, cap: 192 });
    }
    for (const order of ['before', 'after']) pair('tail-' + order, { order });
    pair('sweep-2500', { size: 2500 });
    for (let i = 0; i < 12; i++) cache('stampede', 'chat' + i);
    cache('singleflight', 'shared');
    cache('batch', 'google', { blocked: 'dedicated_google_key_unavailable' });
    for (const arm of ['warm', 'ping', 'probe']) for (const variant of ['untouched', 'refresh', 'abort', 'cross-chat']) {
      cache('keep-' + variant, arm, { cap: arm === 'ping' ? 1 : 96 });
    }
    for (const size of [16383, 16385, 100000]) pair('sweep-' + size, { size });
    for (const shared of [70900, 185500]) pair('partial-' + shared, { shared, size: 198000 });
  } else if (wave === 'w3.3') {
    // * Alternate which carrier leads. Never share model outputs across carriers.
    for (const session of [1, 2]) for (const model of [N, H]) {
      const group = (model === N ? 'neon' : 'hydrogen') + session;
      for (let turn = 1; turn <= 12; turn++) for (const arm of session === 1 ? TURNS : [...TURNS].reverse()) {
        add(group, arm, { session, model, effort: model === N ? 'high' : 'low', cap: model === N ? 640 : 320, turn });
      }
    }
    for (let turn = 1; turn <= 12; turn++) for (const arm of FRESH) add('fresh', arm, { session: 1, turn, cap: 320 });
  }
  if (list.length !== ATTEMPTS.get(wave) || new Set(list.map((c) => c.id)).size !== list.length) throw new Error('Invalid W3 manifest.');
  return list;
}
