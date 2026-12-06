import { hash } from './w1-traffic.mjs';
import { ARMS, CYRILLIC, GEOMETRIES, LATIN, LIMIT as FAMILY_LIMIT, WEAK, schedule as families }
  from './w4-optics-families-design.mjs';
import { PLAN_ID as FAMILY_PLAN } from './w4-optics-families-manifest.mjs';
import { FIXTURES } from './w4-optics-natural-design.mjs';
import { digest } from './w4-optics-plan.mjs';

export const WAVE = 'w4.optics-families-dash';
export const LIMIT = 200_000_000;
export const BASELINE = 9_022_868_251;
export const PRIOR = {
  plan: FAMILY_PLAN, limit: FAMILY_LIMIT, accounted: 698_962_508,
  raw: 'b41bbf488cc054d07a531c1599a22b7a91b0399eb027acafb5d391ec80e078c0',
  aggregate: '27631b16f13c089057e7cfac206f24ac906bc8b989389559ddbe39e9b301657f',
};
export const ASSETS = new URL('./w4-optics-families-dash-assets/', import.meta.url);
export const SPEC = GEOMETRIES.main;
export const ANCHOR = ARMS[0];
export const FONTS = [...LATIN, ...CYRILLIC];
export const CARDS = WEAK;
export const PROBES = { 'U+002D': '-', 'U+2013': '–', 'U+2014': '—', 'U+2212': '−' };
export const SEED = 'families-dash/2026-12-06';
export const ROUNDS = 3;
export const COUNT = 48;
export const filename = (key, font) => key + '-' + font.toLowerCase().replaceAll(' ', '-') + '.png';

for (const key of CARDS) {
  const rows = FIXTURES.get(key).rows;
  if (rows.length !== 2 || !rows[1].startsWith('— ') || rows.join('').split('—').length !== 2) {
    throw new Error('Expected exactly one initial em dash on the second line.');
  }
}

// * Reverse the matched card's order so each font averages rank 4.5 per round. Alternate the leading card.
export function schedule(nonces) {
  const used = new Set(families().map((cell) => hash(cell.id).slice(0, 32)));
  const rank = (name) => hash(SEED + '/' + name);
  const order = FONTS.toSorted((a, b) => rank(a) < rank(b) ? -1 : 1);
  const cells = [];
  for (let r = 0; r < ROUNDS; r++) {
    const shift = 3 * r;
    const rotated = [...order.slice(shift), ...order.slice(0, shift)];
    for (const key of r % 2 ? CARDS.toReversed() : CARDS) {
      for (const dash of key === CARDS[0] ? rotated : rotated.toReversed()) {
        const nonce = nonces[cells.length];
        if (typeof nonce !== 'string' || !/^[0-9a-f]{32}$/u.test(nonce) || used.has(nonce)) {
          throw new Error('Missing or reused dash session.');
        }
        used.add(nonce);
        cells.push({ id: [WAVE, r + 1, key, dash].join('/'), round: r + 1, key, dash, nonce,
          layer: 'main', ...ANCHOR, disclosure: 'none' });
      }
    }
  }
  if (cells.length !== COUNT || nonces.length !== COUNT || new Set(cells.map((c) => c.id)).size !== COUNT) {
    throw new Error('Incomplete dash schedule.');
  }
  return cells;
}

export const studyId = (manifest, nonces, signatures) => digest({
  version: 1, wave: WAVE, seed: SEED, limit: LIMIT, baseline: BASELINE, prior: PRIOR,
  geometry: SPEC, probes: PROBES, cards: CARDS.map((key) => FIXTURES.get(key)),
  analysis: 'exact_second_line_tail_and_paired_round_itt_v1', manifest, nonces, signatures,
});
