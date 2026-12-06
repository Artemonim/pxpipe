import { isDeepStrictEqual } from 'node:util';
import { encodePagesParallel, loadDenseGeometry, rasterizeDenseText } from '../v2/dense-renderer.mjs';
import { extractRussianFactsheetV3 } from '../v3/factsheet-v3.mjs';
import { imagePartV3, textPartV3 } from '../v3/openrouter-v3.mjs';
import { summarizeMemory } from './w1-memory.mjs';
import { OUTPUT_BOUND } from './w1-repeat-10k.mjs';
import { buildJob, STACK_ARMS, stackCells } from './w1-stack.mjs';
import { STACK_ITEMS } from './w1-stack-fixtures.mjs';
import { stackMemoryStatistics } from './w1-stack-results.mjs';
import { hash, prepareRequest } from './w1-traffic.mjs';

export const IMPLICIT = 'w1.3-memory-10k';
export const IMPLICIT_LIMIT = 300_000_000;
const SCREEN_SHA256 = 'dcd89a089fe9c5c86b4f4ebc1b523a457ac22ede48c758f3b97cf54bad2355f6';
const VISUAL = 'Image-G4T-low';
const controls = STACK_ARMS.memory;
const arms = [...controls, VISUAL];
const sources = new Map(STACK_ITEMS.filter((item) => item.group === 'memory').map((item) => [item.id, item.memory.full]));

// * Shift the starting arm between blocks of three so a stratum does not always see the same carrier first.
const cells = stackCells().filter((cell) => cell.group === 'memory' && cell.arm === controls[0]).flatMap((cell, i) =>
  arms.map((_, j) => {
    const arm = arms[(i + Math.floor(i / 3) + j) % arms.length];
    return { ...cell, arm, id: `${IMPLICIT}/${cell.fixture}/${arm}` };
  }));
const byId = new Map(cells.map((cell) => [cell.id, cell]));

/** The frozen W1.1 screen admits a conditional pilot even when release evidence remains inconclusive. */
export function implicitGate(screen) {
  const complete = screen?.sha256 === SCREEN_SHA256 && screen.records.size === 288
    && [...screen.records.values()].every((r) => r.result?.status === 'completed');
  const decision = complete ? summarizeMemory(screen.records).decision_w1_1 : null;
  return { wave: 'w1.1-10k', sha256: screen?.sha256 ?? null, complete_frozen_screen: complete,
    pixel_screen_kill: decision?.pixel_screen_kill ?? null, screen: decision?.screen ?? null,
    eligible: decision?.pixel_screen_kill === false && decision.screen !== 'NO-GO' };
}

function jobFor(cell, nonce, images) {
  const source = sources.get(cell.fixture);
  const fs = images ? extractRussianFactsheetV3(source, { maxChars: 2400 }) : null;
  const job = buildJob(cell, `${nonce}/${IMPLICIT}`, {
    memoryParts: images ? [...images, textPartV3(fs.text)] : undefined,
  });
  return { ...job, source_sha256: hash(source), fs_sha256: fs?.sha256 ?? null,
    spec: { ...job.spec, maxTokens: OUTPUT_BOUND } };
}

async function build(nonce) {
  const geometry = await loadDenseGeometry('G4T');
  const jobs = [];
  for (const cell of cells) {
    if (cell.arm !== VISUAL) {
      jobs.push(jobFor(cell, nonce));
      continue;
    }
    const pages = await encodePagesParallel('png', rasterizeDenseText(sources.get(cell.fixture), geometry));
    const images = pages.map((page) => imagePartV3(page, { detail: 'low' }));
    jobs.push({ ...jobFor(cell, nonce, images), png_bytes: pages.map((page) => page.bytes.length) });
  }
  return jobs;
}

// * Pricing removes image payloads. Sibling reads check the exact prompt bound and base64 framing without encoding PNGs.
// * Active reports and resumes additionally regenerate every page and compare the actual wire digest.
export function validImplicitReservation(row, nonce) {
  const cell = byId.get(row.id);
  if (!cell) return false;
  let images;
  if (cell.arm === VISUAL) {
    if (!Array.isArray(row.png_bytes) || !row.image_count || row.image_count !== row.png_bytes.length
      || !row.png_bytes.every((n) => Number.isSafeInteger(n) && n > 0 && n < row.wire_bytes)) return false;
    images = row.png_bytes.map(() => ({ type: 'image_url', image_url: { url: 'data:image/png;base64,', detail: 'low' } }));
  } else if (row.png_bytes !== undefined) return false;
  const { spec, grade, ...meta } = jobFor(cell, nonce, images);
  const { audit } = prepareRequest(spec);
  if (images) {
    audit.wire_bytes += row.png_bytes.reduce((sum, n) => sum + 4 * Math.ceil(n / 3), 0);
    delete audit.wire_sha256;
  }
  return Object.entries({ ...meta, ...audit }).every(([key, value]) => isDeepStrictEqual(row[key], value));
}

export const implicitPlan = {
  cells: () => cells.map((cell) => ({ ...cell })), build,
  summarize: (records) => ({ max_tokens: OUTPUT_BOUND, ...stackMemoryStatistics(records, cells, controls, VISUAL) }),
};
