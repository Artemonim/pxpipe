import { imagePartV3, textPartV3 } from '../v3/openrouter-v3.mjs';
import { hash, prepareRequest } from './w1-traffic.mjs';
import { H } from './w2-plan.mjs';
import { PRICES } from './w4-plan.mjs';

export const WAVE = 'w4.optics';
export const LIMIT = 400_000_000;
export const CAP = 10_000;
export const TIERS = ['flex', 'default'];
export const ARMS = ['shared', 'split'];
export const DISCLOSURES = ['none', 'text', 'alphabet'];
export const SEEDS = ['optics-01', 'optics-02', 'optics-03'];
export const PAIRS = [...'ABCEHKMOPTXaceopxy'].map((ch, i) => [ch, 'АВСЕНКМОРТХасеорху'[i]]);
const COUNTERPART = new Map(PAIRS.flatMap(([a, b]) => [[a, b], [b, a]]));
const PROMPTS = [
  'Перепиши четыре строки с карточки по порядку.',
  'Прочитай карточку сверху вниз и скопируй все четыре строки.',
  'Передай дословно четыре строки карточки в исходном порядке.',
];
const RULES = ' Сохрани регистр и письменность каждой буквы (латиница или кириллица), без пробелов. В rows верни четыре строки. Если строки нет, оставь на её месте пустую строку. Не угадывай.';
const FORMAT = { type: 'json_schema', json_schema: { name: 'transcription', strict: true, schema: {
  type: 'object', required: ['rows'], additionalProperties: false,
  properties: { rows: { type: 'array', items: { type: 'string' }, minItems: 4, maxItems: 4 } },
} } };
export const digest = (value) => hash(JSON.stringify(value));

// * Independent hash domains choose the first script and the subsequent permutation of both copies.
export function fixture(seed) {
  const glyphs = PAIRS.flatMap((pair, i) => {
    const first = parseInt(hash(seed + '/script/' + i)[0], 16) % 2;
    return [0, 1].map((copy) => ({ ch: pair[first ^ copy], order: hash(seed + '/order/' + i + '/' + copy) }));
  });
  return glyphs.sort((a, b) => a.order < b.order ? -1 : 1).map((x) => x.ch).join('').match(/.{9}/gu);
}
export const FIXTURES = SEEDS.map(fixture);

/** Rotate disclosure and dominant arm order by cluster. Default is a separate matched pair. */
export function schedule(tier, study = PILOT) {
  if (!study.tiers.includes(tier)) throw new Error('Unknown optics tier.');
  const cells = [];
  function add(cluster, arm, disclosure) {
    const id = [tier, study.seeds[cluster], arm, disclosure].join('/');
    cells.push({ id, tier, cluster, arm, disclosure });
  }
  if (tier === 'default') {
    for (const arm of ARMS) add(0, arm, 'none');
  } else {
    for (let cluster = 0; cluster < study.seeds.length; cluster++) {
      for (let i = 0; i < DISCLOSURES.length; i++) {
        if (i === cluster % DISCLOSURES.length) add(cluster, 'no-context', 'none');
        const disclosure = (cluster + i) % DISCLOSURES.length;
        for (let k = 0; k < ARMS.length; k++) {
          add(cluster, ARMS[(cluster + disclosure + k) % ARMS.length], DISCLOSURES[disclosure]);
        }
      }
    }
  }
  return cells;
}

function jobFor(cell, images, fixtures) {
  const { tier, cluster, arm, disclosure } = cell;
  const gold = fixtures[cluster];
  const target = images[arm]?.targets[cluster];
  const reference = disclosure === 'alphabet' ? images[arm].alphabet : null;
  const content = [textPartV3(PROMPTS[cluster % PROMPTS.length] + RULES)];
  if (disclosure === 'text') {
    content.push(textPartV3('Латиница — JetBrains Mono. Русская кириллица — '
      + (arm === 'split' ? 'PT Serif Caption.' : 'JetBrains Mono.')));
  }
  if (reference) content.push(textPartV3('Образец алфавитов: сверху латиница, снизу кириллица.'),
    imagePartV3(reference, { detail: 'low' }));
  content.push(textPartV3('Карточка:'));
  if (target) content.push(imagePartV3(target, { detail: 'low' }));
  const prepared = prepareRequest({ model: H, serviceTier: tier, effort: 'low', maxTokens: CAP,
    sessionId: hash(cell.id).slice(0, 32), messages: [{ role: 'user', content }], responseFormat: FORMAT });
  const body = JSON.parse(prepared.wire);
  body.provider.max_price.request = 0;
  const wire = JSON.stringify(body);
  const rate = PRICES[tier];
  const audit = { ...cell, ...prepared.audit, wire_sha256: hash(wire), wire_bytes: Buffer.byteLength(wire),
    target_sha256: target ? hash(target) : null, alphabet_sha256: reference ? hash(reference) : null,
    gold_sha256: digest(gold), reserve_nusd: prepared.audit.prompt_bound * (rate.input + rate.writeUpper) + CAP * rate.output };
  return { audit, wire, gold };
}

// * Pin the complete ordered reservation metadata, including exact wire and fixture hashes.
// * Sibling budget readers verify the signatures without loading Canvas or generating any image.
const FROZEN = [
  '5afe29c067711774e14457dba208848dabd6ed3b890b11a70fade26bfd6bf3b8',
  '17fa3ccb9ba269a74f2b1d370c6514802a74abd98f5bb70e117bfc149fa08cf2',
  '4accdf91089e4bf29d6556d7e59c0c6fa5ac4fcc36754ee445a61265265ae58f',
  '9d48bc8a50d7fe605e7662a96fa6b24b4a0690644ceefbd7f593fbc8e2f0929f',
  'c358c6e8a7d8b7e1b5062c1d74b35a3e738f059987c4bb92e94e0f055a3d0c91',
  '117680ccd38118369733aded58fba23ebfa891e164b7828e9a4fce855e7316fa',
  '3de594d31c30f692c2a6529590a6a2f46d5428edbd7ac56eb0bfbb5663f8f07a',
  '9db9b8c6c09ae76108fe7d9bc7482ed5317a6c6b3bffcb5459720eaf569f632c',
  'db28265dfa10e841780950b33655fe78914818a83f90b1c50c37336c924ad786',
  'ebf1934fa7224a85483c4a4c749096a18b736fb47bf82121c6a82f7fef8aa1f5',
  'bb7d61cd0e12ec2cb7a231fdd687f53c3cb554253bd55bdf1de5485c45e973fc',
  'c83a4fc90419992973ec247f221c54335eeb837872852da29d22b9a61c13ad8b',
  'f4726b4c3b5aceaae0dadee5d3619b596f45ca9fcb0c837f9dae856d3a068b8e',
  '1df55c9e946c87ee3de0c942d5590b2c65b39ced2152456380f3318226955090',
  'c5f4915d4a31cd82d95f1f925a0cc00d96eb6eacf6d34921d8a2af463a3ffbc6',
  '41256e62b371ee51b42e39a40cded223a5af34f9cf294466cacb6b1b3b086941',
  '67156ecaa3101decc419866e511b3dfc5aba1099fc22cc90d9a7af451b7838fd',
  '39f7d5bd8f4c64358ff5e04b6eeeefd17eba3e4675fa4584a7e7d51d74a96db9',
  '5b46954518a06b4daba84ad08b1d4a6d7c552e82df45d5327e81a8eabdf0fa15',
  '0d4d467b03dabdd1b8e7f406a7d432c0b7f887a852f7022676a56ca85e9d1d9a',
  'b7cfbc0c81505e451c165417310d4a1aa31792318d397f430af81a85a3e9bb6c',
  '4bb70911ec06ff9a059d78317666ab92292910ca67040adc5565cfc976cefa6a',
  'bf9a3324479fcdf7e145cc60c192151e9a578ddd56f736c9da2913d116b72105',
];
export const PLAN_ID = digest({ version: 1, limit: LIMIT, jobs: FROZEN });
export const PILOT = { wave: WAVE, limit: LIMIT, tiers: TIERS, seeds: SEEDS, fixtures: FIXTURES,
  id: PLAN_ID, signatures: Object.freeze(FROZEN) };
export function frozenAudit(audit, tier, index, study = PILOT) {
  const offset = tier === 'default' ? study.seeds.length * (ARMS.length * DISCLOSURES.length + 1) : 0;
  return digest(audit) === study.signatures[offset + index];
}
export function buildPlan(images, study = PILOT) {
  const jobs = study.tiers.flatMap((tier) => schedule(tier, study).map((cell) => jobFor(cell, images, study.fixtures)));
  const signatures = jobs.map((job) => digest(job.audit));
  if (digest(signatures) !== digest(study.signatures)) throw new Error('Optics schedule drift. Computed digests ' + JSON.stringify(signatures));
  return { jobs, byTier: Map.groupBy(jobs, (job) => job.audit.tier), id: study.id };
}

// * Minimize code-point edit distance within each row. Break ties by exact matches, then paired substitutions.
// * A direction at each grid cell suffices for traceback. Only the judgment string leaves this function.
function align(gold, value) {
  const answer = [...value];
  const table = Array.from({ length: gold.length + 1 }, () => Array(answer.length + 1));
  for (let i = 0; i <= gold.length; i++) {
    for (let j = 0; j <= answer.length; j++) {
      if (!i && !j) { table[i][j] = { cost: 0 }; continue; }
      const choices = [];
      if (i && j) {
        const same = gold[i - 1] === answer[j - 1];
        const paired = COUNTERPART.get(gold[i - 1]) === answer[j - 1];
        choices.push({ code: same ? 'C' : paired ? 'S' : 'O',
          cost: table[i - 1][j - 1].cost + (same ? -10 : paired ? 99 : 100) });
      }
      if (i) choices.push({ code: 'M', cost: table[i - 1][j].cost + 100 });
      if (j) choices.push({ code: 'E', cost: table[i][j - 1].cost + 100 });
      table[i][j] = choices.reduce((a, b) => a.cost <= b.cost ? a : b);
    }
  }
  const path = [];
  for (let i = gold.length, j = answer.length; i || j;) {
    const { code } = table[i][j];
    path.push(code);
    if (code !== 'M') j--;
    if (code !== 'E') i--;
  }
  return path.reverse().join('');
}

export function grade(content, gold) {
  let data;
  try { data = JSON.parse(content); } catch { return null; }
  const rows = data?.rows;
  if (!Array.isArray(rows) || Object.keys(data).length !== 1 || rows.length !== gold.length
      || !rows.every((row) => typeof row === 'string' && row.length <= 2048 && row.isWellFormed())
      || content.match(/"(?:[^"\\]|\\.)*"/gu)?.length !== rows.length + 1) return null;
  return rows.map((row, i) => align(gold[i], row));
}
