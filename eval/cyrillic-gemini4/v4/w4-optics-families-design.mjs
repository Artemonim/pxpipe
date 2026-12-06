import { hash } from './w1-traffic.mjs';
import { CONFIRM } from './w4-optics-confirm-plan.mjs';
import { FIXTURES, GEOMETRY, HINTS } from './w4-optics-natural-design.mjs';
import { digest, PAIRS } from './w4-optics-plan.mjs';

export const WAVE = 'w4.optics-families';
export const SEED = 'families-01/2026-12-06';
export const LIMIT = 3_000_000_000;
export const BASELINE = 8_323_905_743;
export const HISTORY = 'a4f46fec9e379f828c2e15ff029ffc926c8a3f054315438372cb7a4db344ede4';
export const STRONG = ['quote-1', 'name-1', 'assert-1', 'button-1'];
export const WEAK = ['quote-3', 'quote-5'];
export const KEYS = [...STRONG, ...WEAK];
export const STRICT = CONFIRM.seeds[0];
export const LATIN = ['JetBrains Mono', 'Arial', 'Georgia', 'Consolas'];
export const CYRILLIC = ['PT Serif Caption', 'Times New Roman', 'Roboto', 'Segoe UI'];
export const ARMS = LATIN.flatMap((latin) => CYRILLIC.map((cyrillic) => ({ arm: latin + '+' + cyrillic, latin, cyrillic })));
export const GEOMETRIES = { main: GEOMETRY.main, strict: { ...GEOMETRY.main, pitch: 32 } };
export const ANALYSIS = {
  metrics: ['ambiguous', 'cards'],
  comparisons: [
    ...LATIN.slice(1).map((name) => ['latin', name, LATIN[0]]),
    ...CYRILLIC.slice(1).map((name) => ['cyrillic', name, CYRILLIC[0]]),
    ['disclosure', 'both', 'text'], ['disclosure', 'both', 'alphabet'],
  ],
  requires_valid: 384, clusters: KEYS, adjustment: 'Holm', alpha: 0.05,
  test: 'two_sided_exact_sign_without_ties', median_ranks: [1, 6], tie_p: 1,
};
export const ASSETS = new URL('./w4-optics-families-assets/', import.meta.url);
const order = (scope, values) => values.map((value) => ({ value, rank: hash([SEED, scope, value].join('/')) }))
  .sort((a, b) => a.rank < b.rank ? -1 : 1).map((x) => x.value);

// * Interleave one matched quartet per card per round. Rotate each card's hint order through all four positions.
export function schedule() {
  const cells = [];
  const arms = ARMS.map((a) => a.arm);
  const add = (key, arm, disclosure) => {
    const layer = key === STRICT ? 'strict' : 'main';
    const id = [WAVE, layer, key, arm, disclosure].join('/');
    cells.push({ id, layer, key, ...ARMS.find((pair) => pair.arm === arm), disclosure });
  };
  const permutations = new Map(KEYS.map((key) => [key, order(key + '/arms', arms)]));
  for (let i = 0; i < arms.length; i++) {
    for (const key of order('round/' + i, KEYS)) {
      const hints = order(key + '/hints', HINTS);
      for (let j = 0; j < hints.length; j++) add(key, permutations.get(key)[i], hints[(i + j) % hints.length]);
    }
  }
  for (const arm of order(STRICT, arms)) add(STRICT, arm, 'text');
  if (cells.length !== 400 || new Set(cells.map((c) => c.id)).size !== 400) throw new Error('Incomplete families plan.');
  return cells;
}

export const studyId = (manifest, signatures) => digest({
  version: 1, wave: WAVE, seed: SEED, limit: LIMIT, baseline: BASELINE, history: HISTORY, confirm: CONFIRM.id,
  strong: STRONG, weak: WEAK, fixtures: [...KEYS, STRICT].map((key) => FIXTURES.get(key)), pairs: PAIRS,
  arms: ARMS, neutral: LATIN[0], geometry: GEOMETRIES, analysis: ANALYSIS, manifest, signatures,
});
