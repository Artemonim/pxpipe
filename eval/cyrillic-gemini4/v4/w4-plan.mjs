import { countTokens } from 'gpt-tokenizer/encoding/o200k_base';
import { hash, prepareRequest } from './w1-traffic.mjs';
import { H, STUDIO } from './w2-plan.mjs';
import { cacheDesk, textChats } from './w4-fixtures.mjs';
import { ARMS, POLICY, selector } from './w4-retrieval.mjs';

export const WAVE = 'w4.text';
export const LIMIT = 1_100_000_000;
export const CAP = 320;
const FROZEN_PLAN = '4c552c84c647a86aef35dc17062d05b1ba815201394c512ce5a5e4ee953b751f';
export const REPEAT = Object.freeze({ wave: 'w4.text-10k', limit: 3_000_000_000, cap: 10_000,
  original_sha256: 'e8ba312f2079471cbbe235361f123dc79268aede4f7e871bf44bc639aae5371f',
  plan_sha256: 'b0a02c54d282f64c2d4c451a2e6dbe27b4bcc8bdc492c38a050d8c77ff880d20' });
export const STAGES = ['confirm', 'cache-flex', 'cache-default'];
export const PRICES = {
  flex: { tag: STUDIO + '/flex', input: 750, read: 37.5, output: 3750, writeUpper: 42 },
  default: { tag: STUDIO, input: 1500, read: 75, output: 7500, writeUpper: 84 },
};
const SYSTEM = 'Ответь только по записям. Укажи цены в рублях по порядку услуг, без сложения. В values верни одно целое число на услугу или null на её месте, если цена неизвестна. Не подменяй услуги похожими.';
const FORMAT = { type: 'json_schema', json_schema: { name: 'prices', strict: true, schema: {
  type: 'object', required: ['values'], additionalProperties: false,
  properties: { values: { type: 'array', items: { type: ['integer', 'null'] } } },
} } };
const signature = (value) => hash(JSON.stringify(value));

/** All arms share the same framing, anchor and question. Card indices never enter the messages. */
function buildJob(cell, source, task, selection, timing, tier = 'flex', repeat = false) {
  const memory = selection.shown.map((i) => source.cards[i]).join('\n');
  const marker = repeat ? '[' + hash(REPEAT.wave + '/' + cell.id).slice(0, 16) + ']\n' : '';
  const cap = repeat ? REPEAT.cap : CAP;
  const prefix = [{ role: 'system', content: marker + SYSTEM + '\nЗаписи:\n' + memory },
    { role: 'user', content: 'Готовы?' }, { role: 'assistant', content: 'Да.' }];
  const messages = [...prefix, { role: 'user', content: task.question }];
  const prepared = prepareRequest({ model: H, serviceTier: tier, effort: 'low', maxTokens: cap,
    messages, responseFormat: FORMAT });
  const body = JSON.parse(prepared.wire);
  body.provider.max_price.request = 0;
  const wire = JSON.stringify(body);
  const rate = PRICES[tier];
  const audit = { ...cell, ...prepared.audit, wire_sha256: hash(wire), wire_bytes: Buffer.byteLength(wire),
    reserve_nusd: prepared.audit.prompt_bound * (rate.input + rate.writeUpper) + cap * rate.output,
    archive_sha256: signature(source.cards), prefix_sha256: signature(prefix), question_sha256: hash(task.question),
    prefix_content_o200k: prefix.reduce((n, m) => n + countTokens(m.content), 0),
    source_o200k: countTokens(source.cards.join('\n')), shown_o200k: countTokens(memory),
    selection, targets: task.targets };
  return { audit, gold: task.gold, timing, wire };
}

/** Rotate both question kind and first arm. Local timing is excluded from the reproducibility hash. */
export function buildPlan(wave = WAVE) {
  const repeat = wave === REPEAT.wave;
  if (!repeat && wave !== WAVE) throw new Error('Unknown W4 text protocol.');
  const jobs = [];
  for (const [i, source] of textChats().entries()) {
    const indexes = new Map(ARMS.map((arm) => {
      const start = performance.now();
      const select = selector(source.cards, arm);
      return [arm, { select, index_ms: performance.now() - start }];
    }));
    for (let q = 0; q < source.tasks.length; q++) {
      const task = source.tasks[(i + q) % source.tasks.length];
      for (let a = 0; a < ARMS.length; a++) {
        const arm = ARMS[(i + Math.floor(i / 4) + q + a) % ARMS.length];
        const { select, index_ms } = indexes.get(arm);
        const start = performance.now();
        const selection = select(task.question);
        const timing = { index_ms: q === 0 ? index_ms : 0, select_ms: performance.now() - start };
        const { chat } = source;
        const { kind } = task;
        jobs.push(buildJob({ stage: 'confirm', chat, kind, arm, id: [chat, kind, arm].join('/') },
          source, task, selection, timing, 'flex', repeat));
      }
    }
  }
  for (const tier of repeat ? [] : ['flex', 'default']) {
    const stage = 'cache-' + tier;
    const source = cacheDesk(tier);
    for (const [i, task] of source.tasks.entries()) {
      const arm = i ? 'repeat' : 'fresh';
      const job = buildJob({ stage, arm, id: stage + '/' + arm }, source, task,
        { branch: 'full', shown: source.cards.map((_, j) => j) }, { index_ms: 0, select_ms: 0 }, tier);
      if (job.audit.prefix_content_o200k < 4096) throw new Error('Cache probe prefix below the proxy threshold.');
      jobs.push(job);
    }
  }
  const protocol = repeat ? { wave, original: FROZEN_PLAN, limit: REPEAT.limit } : 2;
  const id = signature({ protocol, policy: POLICY, prices: PRICES, schedule: jobs.map(({ audit, gold }) => ({ audit, gold })) });
  if (id !== (repeat ? REPEAT.plan_sha256 : FROZEN_PLAN)) {
    throw new Error('W4 plan drift. Check the frozen methods and dependencies before dispatch. Computed SHA-256 ' + id);
  }
  const byStage = Map.groupBy(jobs, (job) => job.audit.stage);
  return { id, jobs, byStage, wave, limit: repeat ? REPEAT.limit : LIMIT };
}

/** Discard the raw answer. Preserve per-slot type and equality for audit, including a correctly absent slot. */
export function grade(content, gold) {
  let answer;
  try { answer = JSON.parse(content); } catch { return null; }
  const values = answer?.values;
  if (!Array.isArray(values) || Object.keys(answer).length !== 1 || values.length !== gold.length
      || !values.every((v) => v === null || (Number.isSafeInteger(v) && v >= 0))) return null;
  return values.map((v, i) => v === null ? 'refused' : v === gold[i] ? 'matched' : 'other');
}
