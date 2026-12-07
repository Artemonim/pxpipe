import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hash } from './w1-traffic.mjs';
import { cells } from './w2-plan.mjs';

export const REPEATS = new Map([['w2.1-10k', 1500e6], ['w2.3-10k', 800e6], ['w2.4-10k', 400e6]]);
export const RESOLUTION = 'w2.3-direct';
export const COMPRESSION = 'w2.4-direct';
export const BATCH = 'w3.2-batch';
export const DIRECT = new Map([[RESOLUTION, 450e6], [COMPRESSION, 700e6], [BATCH, 50e6]]);
export const STUDIES = new Map([...REPEATS, ...DIRECT]);
export const PHASE_FLOOR = 11_162_246_674;
export const POLICY_FINISHES = ['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII',
  'IMAGE_SAFETY', 'IMAGE_PROHIBITED_CONTENT', 'IMAGE_RECITATION', 'ESCALATION', 'PUP_LIMITED_DISABLED'];
export const PROMPT_BLOCKS = ['SAFETY', 'OTHER', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'IMAGE_SAFETY'];

const history = [
  'fbb552160293c12f3a945d2a35b6536daac53d5629a17640ac2a5f01280d4225',
  '57aac0cad6c9ae70fc221bec035dd586a1b0b509332d661da118d08bf6886b03',
  '69a9f8c3042039571dfda007501b189746e8b0954c4ad8ab9df5557bdedda37a',
  '5c0f756b790175a7651938fe410efc3ce090f2a1bceccd527361442431c265a1',
];

export function requireOriginals(directory) {
  for (const [i, digest] of history.entries()) {
    const bytes = readFileSync(join(directory, `raw-w2-${i + 1}.jsonl`));
    if (hash(bytes) !== digest) throw new Error('Missing or changed original W2 journal.');
  }
}

export function repeatCells(wave) {
  if (!REPEATS.has(wave)) throw new Error('Unknown W2 repeat.');
  return cells(wave.slice(0, 4)).filter((c) => !c.blocked && (wave !== 'w2.4-10k'
    || (c.arm === 'wsola' && c.asset !== 'voice-4'))).map((c) => ({ ...c, repeat10k: true }));
}

// * Failure containment follows the requested transport and modality, independent of successful OCR grading.
export function branch(cell) {
  const family = cell.prefix ? 'cache' : cell.arm === 'wsola' ? 'audio' : cell.asset.startsWith('pdf-') ? 'pdf'
    : cell.asset.startsWith('sheet') ? 'image' : cell.code && cell.arm !== 'plain' ? 'sandbox' : 'text';
  return [cell.model, cell.api, cell.provider_tag, family, Boolean(cell.fallback)].join('|');
}

export function branchStopped(cell, records) {
  const same = [...records.values()].filter(({ reserve }) => branch(reserve) === branch(cell));
  return same.length >= 2 && same.slice(-2).every(({ result }) => result?.transport_accepted === false
    || PROMPT_BLOCKS.includes(result?.prompt_block_reason)
    || [result?.finish, result?.native_finish, result?.incomplete_reason]
      .some((reason) => reason === 'content_filter' || POLICY_FINISHES.includes(reason)));
}
