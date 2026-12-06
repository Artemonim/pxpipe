import { indexArchive } from './w1-memory-fixtures.mjs';

export const ARMS = ['Text-C2', 'BM25-top3', 'Selective', 'No-context'];
export const POLICY = { wordWeight: 0.35, minCoverage: 0.31, minLead: 0.035, minPeak: 0.28 };

// * Index word-internal trigrams with a left boundary. A shared prefix survives inflection.
function terms(text) {
  const words = text.toLowerCase().replaceAll('ё', 'е').match(/[а-яa-z0-9]{4,}/gu) ?? [];
  return [...new Set(words)].map((word) => {
    const s = '^' + word;
    return [...new Set(Array.from({ length: s.length - 2 }, (_, i) => s.slice(i, i + 3)))];
  });
}

/** Only the original card texts enter either index. The score is independent of price labels. */
export function selector(cards, arm) {
  const all = cards.map((_, index) => index);
  if (arm === 'Text-C2') return () => ({ branch: 'full', shown: all });
  if (arm === 'No-context') return () => ({ branch: 'prior', shown: [] });
  const words = indexArchive(cards);
  if (arm === 'BM25-top3') return (question) => {
    const top3 = words.top3(question);
    return { branch: 'top3', top3, shown: top3 };
  };
  if (arm !== 'Selective') throw new Error('Unregistered text arm.');
  const sets = cards.map((card) => new Set(terms(card).flat()));
  return (question) => {
    const query = terms(question);
    const lexical = words.top3(question);
    // * Weight trigram coverage by BM25 rank. Rank alone contributes no evidence.
    const ranked = sets.map((set, index) => {
      const overlap = query.map((grams) => grams.filter((g) => set.has(g)).length / grams.length);
      const strength = overlap.reduce((sum, x) => sum + x ** 2, 0) / Math.max(1, query.length);
      const rank = lexical.indexOf(index);
      const weight = rank < 0 ? 0 : POLICY.wordWeight / (1 + rank);
      return { index, overlap, score: strength * (1 + weight) };
    }).sort((a, b) => b.score - a.score || a.index - b.index);
    const first = ranked.slice(0, 3);
    const top3 = first.map((entry) => entry.index);
    const best = query.map((_, i) => Math.max(...first.map((entry) => entry.overlap[i])));
    const peak = Math.max(0, ...best);
    const coverage = best.reduce((sum, x) => sum + x ** 2, 0) / Math.max(1, query.length);
    const lead = ranked[0].score - (ranked[3]?.score ?? 0);
    if (peak < POLICY.minPeak) return { branch: 'zero', top3, shown: [], peak, coverage, lead };
    const expand = coverage < POLICY.minCoverage || lead < POLICY.minLead;
    return { branch: expand ? 'expanded' : 'top3', top3, shown: expand ? all : top3, peak, coverage, lead };
  };
}
