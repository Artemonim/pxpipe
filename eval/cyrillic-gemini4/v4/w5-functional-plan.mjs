import { readFileSync } from 'node:fs';
import { GlobalFonts, createCanvas } from '@napi-rs/canvas';
import { FONT_PATH } from '../config.mjs';
import { TrueTypeFont } from '../ttf-provenance.mjs';
import { imagePartV3, textPartV3 } from '../v3/openrouter-v3.mjs';
import { buildJob } from './w1-stack.mjs';
import { collection } from './w1-stack-fixtures.mjs';
import { hash, prepareRequest } from './w1-traffic.mjs';
import { H } from './w2-plan.mjs';
import { FONTS } from './w4-optics-render.mjs';
import { PRICES } from './w4-plan.mjs';
import { FACTORS } from './w5-plan.mjs';
import { ABSENT, CANDIDATE, CLARIFY, CONTROL, fixtures, normalization, sidecar } from './w5-functional-data.mjs';

export const SERIES = [
  { wave: 'w5.1-functional-10k', limit: 1_300_000_000, series: 1, size: 78,
    sha256: 'fac67abdaa55b4771deb02fde5e3c137704ea621570459f979224b6a5b913e03' },
  { wave: 'w5.2-functional-10k', limit: 2_500_000_000, series: 2, size: 138,
    sha256: '37f50f01cfe97587c6abc62ba286eabc50f031ddd399eaa97ab40540558c3d3c' },
];
export const LIMITS = new Map(SERIES.map((x) => [x.wave, x.limit]));
export const CAP = 10_000;
export const POLICY = { ni: -0.03, loss: { incorrect: 10, review: 1, correct: 0 }, version: 1 };
const PROBES = new Set(['sum-1', 'sum-10', 'agree-2', 'agree-13', 'ed-1', 'ed-4',
  'turn-2', 'turn-5', 'turn-12', 'cal-0', 'cal-2', 'cal-4', 'cal-7', 'cal-9', 'cal-11']);
const HEADER = 'Заказ   Код   Цена    КС';
const AGREEMENT_HEADER = 'Заказ   Код   Цена            КС';
const digest = (v) => hash(JSON.stringify(v));
const rotate = (arms, n) => arms.slice(n % arms.length).concat(arms.slice(0, n % arms.length));
const ORDER = {
  amount: [CANDIDATE], versions: [CANDIDATE], agreement: ['neutral', 'reference'],
  binding: [CANDIDATE, 'flat', 'linked', 'relations'], lifecycle: [CANDIDATE, 'timeline', 'reflow'],
};
const ID = (x, arm) => x.fixture + '/' + arm;

function image(item, index) {
  const family = 'PxW5_Mono';
  if (!GlobalFonts.has(family)) {
    const bytes = readFileSync(FONT_PATH);
    const font = new TrueTypeFont(bytes);
    if (hash(bytes) !== FONTS.mono || [...'Счёт₽рублей'].some((ch) => !font.glyphId(ch.codePointAt(0)))
        || !GlobalFonts.register(bytes, family) || !GlobalFonts.has(family)) {
      throw new Error('W5 table typeface unavailable.');
    }
  }
  const page = createCanvas(540, 360);
  const ctx = page.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, 540, 360);
  ctx.fillStyle = '#121212';
  const line = (s, y, px) => {
    ctx.font = `${px}px "${family}"`;
    if (ctx.measureText(s).width > 480) throw new Error('W5 table clipped.');
    ctx.fillText(s, 30, y);
  };
  line(item.title, 48, 36);
  const px = item.population === 'agreement' ? 21 : [9, 12, 15, 10, 14][index % 5];
  line(item.population === 'agreement' ? AGREEMENT_HEADER : HEADER, 88, px);
  item.rows.forEach((r, i) => line(r.text, 117 + 30 * i, px));
  return { bytes: page.toBuffer('image/png'), px };
}

function tableJob(item, arm, sessionId, raster) {
  const agreement = item.population === 'agreement';
  const source = (agreement ? [item.summaryTitle, AGREEMENT_HEADER, ...item.rows.map((r) => r.summary)]
    : [item.title, HEADER, ...item.rows.map((r) => r.text)]).join('\n');
  const system = agreement
    ? 'Сравни сводку и таблицу. ' + (arm === 'reference' ? 'Основной источник — числовая сводка, таблица для сверки. ' : '')
      + 'Верни только JSON {"value":"цена цифрами","conflict":false}. conflict=true только при расхождении цен. Если цена неизвестна, value="?".'
    : 'Верни только JSON со строками {"title":"заголовок листа","alias":"код","value":"цена цифрами","check":"КС"}. Перепиши строку нужного заказа. Для нечитаемого поля поставь "?", при отсутствии данных — "нет данных".';
  const probe = arm === CONTROL;
  const detail = probe || ['direct', 'fallback'].includes(arm) ? null : agreement ? item.stratum : arm;
  const parts = [];
  if (!probe && (agreement || !detail)) parts.push(textPartV3(source));
  if (detail) parts.push(imagePartV3(raster.bytes, { detail }));
  parts.push(textPartV3(item.question));
  return { spec: { model: H, effort: 'low', serviceTier: 'flex', sessionId,
    messages: [{ role: 'system', content: system }, { role: 'user', content: parts }] },
    meta: { detail, png_sha256: detail ? hash(raster.bytes) : null, font_px: detail ? raster.px : null,
      shown_ids: probe ? [] : item.rows.map((r) => r.id), question_sha256: hash(item.question) } };
}

function textJob(item, arm, sessionId) {
  const probe = arm === CONTROL;
  const user = item.question + ` Верни один reply с точным значением поля. Если сведений нет, напиши «${ABSENT}», если подходят разные наряды — «${CLARIFY}».`;
  const entries = (arm === 'reflow' ? item.compact : item.rows).map((r) => [r.id, r.text]);
  const context = item.population === 'binding' && ![CANDIDATE, CONTROL].includes(arm) ? sidecar(item.rows, arm, user) : '';
  const source = { user, context, capRefs: [], kbRefs: item.required };
  const factors = { ...FACTORS[CANDIDATE], bm25: !['timeline', 'reflow'].includes(arm) };
  const { spec, grade, ...meta } = buildJob({ group: 'stack', arm, id: ID(item, arm) }, null,
    { ...factors, item: source, sessionId, kb: collection(entries), noContext: probe });
  return { spec, meta: { ...meta, question_sha256: hash(user), shown_ids: meta.retrieval.kb?.shown_ids ?? [] } };
}

function slot(wave, item, arm, raster, order) {
  const conditional = { high: 'low', fallback: 'high' }[arm];
  const sessionId = 'w5f-' + hash([wave, item.population, arm, arm === CONTROL ? item.fixture : ''].join('/')).slice(0, 24);
  const { spec, meta } = raster ? tableJob(item, arm, sessionId, raster) : textJob(item, arm, sessionId);
  const prepared = prepareRequest({ ...spec, maxTokens: CAP });
  const body = JSON.parse(prepared.wire);
  body.provider.max_price.request = 0;
  const wire = JSON.stringify(body);
  const rate = PRICES.flex;
  if (body.max_tokens !== CAP || body.model !== H || body.reasoning?.effort !== 'low' || body.service_tier !== 'flex'
      || body.tools || body.response_format || body.plugins.length || body.provider.allow_fallbacks
      || body.provider.only.length !== 1 || body.provider.only[0] !== rate.tag) throw new Error('Unapproved W5 functional wire.');
  const { population, fixture, cluster, stratum, required } = item;
  const audit = { ...meta, ...prepared.audit, id: ID(item, arm), order, population, fixture, cluster, arm, stratum,
    after: conditional ? ID(item, conditional) : null, answerable: item.answer !== null,
    source_ids: item.rows.map((r) => r.id), source_sha256: digest(item.rows), required_ids: required,
    session_sha256: hash(sessionId), wire_sha256: hash(wire), wire_bytes: Buffer.byteLength(wire),
    reserve_nusd: prepared.audit.prompt_bound * (rate.input + rate.writeUpper) + CAP * rate.output };
  return { wave, audit, wire, gold: item };
}

/** Rotate paired conditions, keeping the two conditional stages adjacent to their own low-detail dispatch. */
export function buildPlan(wave) {
  const def = SERIES.find((s) => s.wave === wave);
  if (!def) throw new Error('Unknown W5 functional series.');
  const items = fixtures(def.series);
  const jobs = [];
  for (const [population, group] of Map.groupBy(items, (x) => x.population)) {
    for (const [i, item] of group.entries()) {
      const raster = ['agreement', 'cascade'].includes(population) ? image(item, i) : null;
      const arms = population === 'cascade' ? rotate([['direct'], ['low', 'high', 'fallback']], i).flat()
        : rotate(ORDER[population], population === 'agreement' ? Math.floor(i / 2) : i);
      if (population === 'binding' || PROBES.has(item.fixture)) arms.unshift(CONTROL);
      for (const arm of arms) jobs.push(slot(wave, item, arm, raster, jobs.length + 1));
    }
  }
  const normalizer = def.series === 1 ? normalization() : [];
  if (jobs.length !== def.size || new Set(jobs.map((j) => j.audit.id)).size !== jobs.length
      || (def.series === 2 && items.reduce((s, x) => s + (x.hamming_pairs ?? 0), 0) < 15)) throw new Error('Invalid W5 schedule.');
  const id = digest({ wave, limit: def.limit, policy: POLICY, items, normalizer, jobs: jobs.map((j) => j.audit) });
  if (id !== def.sha256) throw new Error('W5 functional plan drift. Computed SHA-256 ' + id);
  return { id, wave, limit: def.limit, jobs, normalizer, items };
}
