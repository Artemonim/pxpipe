import { readFileSync } from 'node:fs';
import { imagePartV3, textPartV3 } from '../v3/openrouter-v3.mjs';
import { hash, prepareRequest } from './w1-traffic.mjs';
import { H } from './w2-plan.mjs';
import { PRICES } from './w4-plan.mjs';
import { CONFIRM } from './w4-optics-confirm-plan.mjs';
import { buildPlan as historicalPlan, CAP, digest } from './w4-optics-plan.mjs';
import { renderFixtures } from './w4-optics-render.mjs';
import { FIXTURES, schedule } from './w4-optics-natural-design.mjs';
import { renderNatural } from './w4-optics-natural-render.mjs';

const INSTRUCTION = 'Перепиши две строки с карточки по порядку в массив rows. Сохрани регистр, письменность каждой буквы (латиница или кириллица), пробелы, отступы и все знаки. Если строки нет, оставь на её месте пустую строку. Не угадывай.';
const FORMAT = { type: 'json_schema', json_schema: { name: 'transcription', strict: true, schema: {
  type: 'object', required: ['rows'], additionalProperties: false,
  properties: { rows: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 2 } },
} } };
const image = (png) => imagePartV3(png, { detail: 'low' });

function request(cell, sources, pages) {
  const { key, layer, arm, disclosure, id } = cell;
  const gold = FIXTURES.get(key).rows;
  const strict = layer === 'strict';
  const exemplar = sources.get([strict ? key : CONFIRM.seeds[0], arm].join('/'));
  const withText = ['text', 'both'].includes(disclosure);
  const withImage = ['alphabet', 'both'].includes(disclosure);
  const target = strict ? exemplar.target : pages.get([layer, key, arm].join('/'));
  if (Boolean(target) !== (arm !== 'no-context')) throw new Error('Missing or unexpected card.');
  const content = [strict ? exemplar.instruction : textPartV3(INSTRUCTION)];
  if (withText) content.push(exemplar.description);
  if (withImage) content.push(exemplar.legend, image(exemplar.alphabet));
  content.push(textPartV3('Карточка:'));
  if (target) content.push(image(target));
  const prepared = prepareRequest({ model: H, serviceTier: 'flex', effort: 'low', maxTokens: CAP,
    sessionId: hash(id).slice(0, 32), messages: [{ role: 'user', content }],
    responseFormat: strict ? exemplar.format : FORMAT });
  const body = JSON.parse(prepared.wire);
  body.provider.max_price.request = 0;
  if (strict) {
    const original = structuredClone(exemplar.body);
    original.session_id = body.session_id;
    original.messages[0].content.splice(1, 0, exemplar.description);
    if (digest(body) !== digest(original)) throw new Error('Historical prompt drift.');
  }
  const wire = JSON.stringify(body), rate = PRICES.flex;
  const audit = { ...cell, ...prepared.audit, wire_sha256: hash(wire), wire_bytes: Buffer.byteLength(wire),
    target_sha256: target ? hash(target) : null, alphabet_sha256: withImage ? hash(exemplar.alphabet) : null,
    gold_sha256: digest(gold), reserve_nusd: prepared.audit.prompt_bound * (rate.input + rate.writeUpper) + CAP * rate.output };
  return { audit, wire, gold };
}

// * Recover the two disclosures from independently frozen historical bodies, including the exact reference PNG.
export function buildNaturalPlan() {
  const old = renderFixtures(CONFIRM.fixtures);
  const history = historicalPlan(old, CONFIRM);
  const sources = new Map();
  for (const [arm, images] of Object.entries(old)) {
    const disk = readFileSync(new URL('./w4-optics-assets/' + arm + '-alphabet.png', import.meta.url));
    if (!images.alphabet.equals(disk)) throw new Error('Reference image drift.');
    for (const [i, key] of CONFIRM.seeds.entries()) {
      const source = (hint) => JSON.parse(history.jobs.find(({ audit }) =>
        audit.arm === arm && audit.cluster === i && audit.disclosure === hint).wire);
      const body = source('alphabet');
      const [instruction, legend] = body.messages[0].content;
      sources.set(key + '/' + arm, { body, format: body.response_format, instruction, legend,
        description: source('text').messages[0].content[1], target: images.targets[i], alphabet: images.alphabet });
    }
  }
  const { pages, pixels } = renderNatural();
  const jobs = schedule().map((cell) => request(cell, sources, pages));
  return { jobs, pages, pixels, signatures: jobs.map(({ audit }) => digest(audit)) };
}
