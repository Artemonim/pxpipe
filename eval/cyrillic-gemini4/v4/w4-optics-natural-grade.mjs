import { grade } from './w4-optics-plan.mjs';
import { MATE } from './w4-optics-natural-design.mjs';

const word = /[\p{L}\p{M}\p{N}_]/u;
export const category = (ch) => word.test(ch) ? 'W' : /\s/u.test(ch) ? 'B' : /[\p{P}\p{S}]/u.test(ch) ? 'P' : 'X';
const better = (a, b) => a.edits !== b.edits ? a.edits < b.edits
  : a.matches !== b.matches ? a.matches > b.matches : a.pairs > b.pairs;

// * Tracepoint order breaks ties only after all three lexicographic objectives. Store no answer text.
function align(text, answer) {
  const gold = [...text], value = [...answer];
  const trace = [];
  let prior;
  for (let i = 0; i <= gold.length; i++) {
    const row = [], directions = [];
    for (let j = 0; j <= value.length; j++) {
      if (!i || !j) {
        row.push({ edits: i + j, matches: 0, pairs: 0 });
        directions.push(i ? 'M' : 'E');
        continue;
      }
      const a = gold[i - 1], b = value[j - 1];
      let code = a === b ? 'C' : MATE.get(a) === b ? 'S' : 'O';
      const diag = prior[j - 1];
      let best = { edits: diag.edits + Number(code !== 'C'), matches: diag.matches + Number(code === 'C'),
        pairs: diag.pairs + Number(code === 'S') };
      const del = { ...prior[j], edits: prior[j].edits + 1 };
      const ins = { ...row[j - 1], edits: row[j - 1].edits + 1 };
      if (better(del, best)) { best = del; code = 'M'; }
      if (better(ins, best)) { best = ins; code = 'E'; }
      row.push(best);
      directions.push(code);
    }
    prior = row;
    trace.push(directions);
  }
  const codes = [], classes = [];
  for (let i = gold.length, j = value.length; i || j;) {
    const code = trace[i][j];
    codes.push(code);
    if (code === 'E' || code === 'O') classes.push(category(value[j - 1]));
    if (code !== 'M') j--;
    if (code !== 'E') i--;
  }
  return { path: codes.reverse().join(''), classes: classes.reverse().join('') };
}

export function parseRows(content, gold) {
  let data;
  try { data = JSON.parse(content); } catch { return null; }
  const rows = data?.rows;
  if (!Array.isArray(rows) || Object.keys(data).length !== 1 || rows.length !== gold.length
      || !rows.every((row) => typeof row === 'string' && row.length <= 2048 && row.isWellFormed())
      || content.match(/"(?:[^"\\]|\\.)*"/gu)?.length !== rows.length + 1) return null;
  return rows;
}

export function gradeNatural(content, gold) {
  if (gold.length === 4) return grade(content, gold);
  return parseRows(content, gold)?.map((row, i) => align(gold[i], row)) ?? null;
}

export function validSlots(slots, gold) {
  const strict = gold.length === 4;
  return Array.isArray(slots) && slots.length === gold.length && slots.every((slot, i) => {
    const path = strict ? slot : slot?.path;
    if (typeof path !== 'string' || !/^[CSOME]+$/u.test(path) || path.replaceAll('M', '').length > 2048) return false;
    if (!strict && (Object.keys(slot).length !== 2 || typeof slot.classes !== 'string'
        || !/^[WBPX]*$/u.test(slot.classes) || slot.classes.length !== path.replace(/[CSM]/gu, '').length)) return false;
    const source = [...gold[i]];
    let pos = 0;
    for (const code of path) {
      if (code === 'S' && !MATE.has(source[pos])) return false;
      if (code !== 'E') pos++;
    }
    return pos === source.length;
  });
}

// * Exact words must also retain their output word boundaries. Quoted spans count insertions at either edge.
export function inspectLine(text, slot, focus) {
  const source = [...text], events = [], aligned = [], output = [];
  const path = typeof slot === 'string' ? slot : slot?.path;
  let pos = 0, index = 0;
  for (const code of path ?? '') {
    const ch = code === 'E' ? null : source[pos];
    const type = code === 'E' || code === 'O' ? slot.classes?.[index++] ?? 'X' : category(ch);
    if (ch !== null) aligned.push({ code, j: output.length });
    if (code !== 'M') output.push(type);
    if (code !== 'C') {
      const inside = focus && pos >= focus.start && (code === 'E' ? pos <= focus.end : pos < focus.end);
      events.push({ pos, code, ch, type: code === 'M' ? null : type, inside: Boolean(inside) });
    }
    if (ch !== null) pos++;
  }
  function exact(start, end, isWord) {
    if (!path) return false;
    const j = aligned[start].j;
    for (let k = start; k < end; k++) {
      if (aligned[k].code !== 'C' || aligned[k].j !== j + k - start) return false;
    }
    return isWord ? output[j - 1] !== 'W' && output[j + end - start] !== 'W'
      : !events.some((e) => e.inside && e.code === 'E');
  }
  const words = [];
  for (let i = 0; i < source.length;) {
    if (!word.test(source[i])) { i++; continue; }
    const start = i++;
    while (i < source.length && word.test(source[i])) i++;
    words.push(exact(start, i, true));
  }
  const ambiguous = source.flatMap((ch, i) => MATE.has(ch) ? [{ ch, code: aligned[i]?.code ?? null }] : []);
  return { events, ambiguous, words, any: output.length > 0, exact: Boolean(path && !events.length),
    span: focus ? exact(focus.start, focus.end, false) : null };
}
