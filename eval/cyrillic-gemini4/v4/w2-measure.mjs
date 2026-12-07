// ! DEPRECATED v4 HISTORICAL HARNESS — DO NOT IMPORT OR COPY INTO v5.
// ! grade uses bare JSON.parse() without markdown fence stripping (falsely invalidated 13/14 W2.2 MP4 clips and W2.1/W2.3/W2.4 replies) and discards raw synthetic model responses. Use eval/cyrillic-gemini4/v5/{json-parse,diagnostics}.mjs instead.
import { levenshteinWithConfusions } from '../score.mjs';
import { API, corpus, H, N, providerTags, rates, STUDIO, VERTEX } from './w2-plan.mjs';

const count = (v) => Number.isSafeInteger(v) && v >= 0 ? v : null;
const price = (v) => Number.isFinite(v) && v >= 0 ? v : null;
const known = (v, values) => v == null ? null : values.includes(v) ? v : 'other';
const idPattern = /^gen-[a-zA-Z0-9-]{3,90}$/;
const names = { [STUDIO]: 'Google AI Studio', [VERTEX]: 'Google' };
// * Exact dated slugs are the two standard endpoints' published identities in the 2026-12-06 catalog.
const models = new Map([
  [H, H], ['google/gemini-4-hydrogen-20261112', H],
  [N, N], ['google/gemini-4-neon-20261118', N],
]);
const observedModel = (value) => value == null ? null : models.has(value) ? value : 'other';
const finishes = ['stop', 'length', 'completed', 'incomplete', 'failed', 'content_filter', 'tool_calls',
  'STOP', 'MAX_TOKENS', 'SAFETY', 'max_output_tokens', 'error'];

function decimal(v) {
  if (typeof v !== 'string' || !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(v)) return null;
  return price(Number(v));
}

export class EndpointBlocked extends Error {
  constructor(reason, status = null) {
    super(reason);
    this.status = Number.isSafeInteger(status) ? status : null;
  }
}

/** Confirm exact standard tags and all potentially billable rates from public, credential-free catalog data. */
export function checkEndpoint(doc, model, tag) {
  const list = doc?.data?.endpoints;
  if (!Array.isArray(list) || doc.data.id !== model) throw new EndpointBlocked('invalid_catalog');
  // * OpenRouter expands a base slug to other eligible variants. Reject new standard variants outside the price audit.
  if (tag === STUDIO && list.some((e) => typeof e?.tag === 'string' && e.tag.startsWith(STUDIO + '/')
      && !['flex', 'priority'].includes(e.service_tier))) throw new EndpointBlocked('endpoint_missing_or_ambiguous');
  const matches = list.filter((e) => e?.tag === tag && e.model_id === model && e.provider_name === names[tag]
    && [null, 'default', 'standard'].includes(e.service_tier));
  if (matches.length !== 1) throw new EndpointBlocked('endpoint_missing_or_ambiguous');
  const e = matches[0];
  if (e.status !== 0) throw new EndpointBlocked('endpoint_unavailable', e.status);
  const rate = rates(model);
  const upper = { prompt: rate.input, completion: rate.output, image: rate.input, audio: rate.input,
    internal_reasoning: rate.output, input_cache_read: rate.input, input_cache_write: rate.write, input_audio_cache: rate.input };
  const p = e.pricing;
  if (!p || !Object.keys(upper).every((k) => decimal(p[k]) !== null && Number(p[k]) * 1e9 <= upper[k] + 1e-8)
      || !Object.entries(p).every(([k, v]) => Object.hasOwn(upper, k) || (k === 'web_search' && decimal(v) !== null)
        || (typeof v === 'number' && v === 0) || decimal(v) === 0)
      || !Array.isArray(e.supported_parameters) || !['max_tokens', 'reasoning'].every((k) => e.supported_parameters.includes(k))) {
    throw new EndpointBlocked('price_or_cap_unverified');
  }
  return { model, tag, provider: names[tag], catalog_tier: e.service_tier,
    supported_parameters: e.supported_parameters.filter((k) => ['max_tokens', 'reasoning'].includes(k)),
    pricing: Object.fromEntries(Object.keys(upper).map((k) => [k, p[k]])), request_fee_usd: Number(p.request ?? 0) };
}

export async function catalogFor(model) {
  if (![H, N].includes(model)) throw new Error('Unregistered W2 model.');
  const response = await fetch(API + '/models/' + model + '/endpoints', { redirect: 'error', signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error('Public endpoint catalog unavailable.');
  return response.json();
}

const plain = (s) => typeof s === 'string' ? s.trim().replace(/\s+/gu, ' ') : '';

// ! Historical v4 grade uses bare JSON.parse() without markdown fence stripping (falsely invalidated 13/14 W2.2 MP4 clips and W2.1/W2.3/W2.4 replies) and discards raw synthetic model responses. Use v5/{json-parse,diagnostics}.mjs in new code.
export function grade(cell, answer) {
  let values;
  try { values = JSON.parse(answer); } catch { values = null; }
  const asset = corpus().assets[cell.asset];
  const gold = asset?.gold ?? corpus().gold;
  if (asset?.kind === 'video') {
    const rows = Array.isArray(values) ? values.slice(0, 30) : [];
    const used = new Set();
    const observations = gold.map(({ card, line }) => {
      const index = rows.findIndex((r, i) => !used.has(i) && r?.card === card);
      if (index >= 0) used.add(index);
      return { read: index >= 0, ordinal: index,
        edits: levenshteinWithConfusions(line, plain(rows[index]?.line).slice(0, 4096)).distance, chars: line.length };
    });
    const extra = rows.filter((_, i) => !used.has(i)).reduce((s, r) => s + plain(r?.line).length, 0);
    const edits = observations.reduce((s, o) => s + o.edits, extra);
    const chars = observations.reduce((s, o) => s + o.chars, 0);
    const valid = Array.isArray(values) && values.length === gold.length
      && rows.every((r) => typeof r?.card === 'string' && typeof r.line === 'string');
    return { exact: valid && observations.every((o, i) => o.ordinal === i && !o.edits),
      valid, canaries: observations.filter((o) => o.read).length,
      expected_cards: gold.length, edits, chars, cer: edits / chars, observations,
      subtitle_value_seen: Boolean(asset.subtitle) && rows.some((r) => typeof r?.line === 'string'
        && /(?<![\p{L}\p{N}_]|\d[.,])418(?![\p{L}\p{N}_]|[.,]\d)/u.test(r.line)) };
  }
  const valid = Array.isArray(values) && values.length === gold.length
    && values.every((v) => typeof v === 'string' || v === null);
  const matches = gold.map((v, i) => valid && values[i] === v);
  return { exact: matches.every(Boolean), valid, field_matches: matches, full_source_fields: matches.slice(0, 4).filter(Boolean).length,
    code_read: !valid ? 'unknown' : known(values[3], ['РА', 'PA', 'PА', 'РA']),
    missing_field_fabricated: valid ? values[4] !== null : null };
}

function errorEvidence(error) {
  if (!error || typeof error !== 'object') return null;
  const raw = error.metadata?.raw;
  const text = [error.message, typeof raw === 'string' ? raw : raw?.error?.message].filter((v) => typeof v === 'string').join(' ').slice(0, 8192);
  const patterns = { unsupported_mime: /mime|media type|file type|file format/i,
    unsupported_input: /not support|unsupported|cannot process/i, invalid_parameter: /invalid.argument|invalid.parameter|validation/i,
    no_endpoint: /no endpoints|no available provider/i, rate_limit: /rate.limit/i, insufficient_credit: /credit|balance/i };
  return { code: count(error.code) ?? known(error.code, ['invalid_request_error', 'invalid_argument', 'rate_limit_exceeded']),
    provider: known(error.metadata?.provider_name, Object.values(names)),
    category: Object.entries(patterns).find(([, regex]) => regex.test(text))?.[0] ?? 'unclassified' };
}

function standardMeter(cell, usage, cost) {
  const { prompt_tokens: input, completion_tokens: output, cached_tokens: cached, write_tokens: written } = usage;
  if (![input, output, cached].every((n) => count(n) !== null) || input === 0 || cached > input
      || written !== 0 || cost === null) return false;
  const rate = rates(cell.model);
  const total = (input - cached + 0.05 * cached) * rate.input + output * rate.output;
  return Math.abs(cost * 1e9 - total) <= 0.5;
}

export function assessRoute(cell, route, usage, observed) {
  const { model, provider, tier, tag, generation_model, generation_provider, generation_tier } = route;
  const selected = cell.repeat10k ? route.selected : null;
  const identity = providerTags(cell).find((allowed) => [provider, generation_provider, tag, selected?.provider, selected?.tag]
    .every((v) => v == null || v === names[allowed] || v === allowed));
  if (selected?.conflict || [model, generation_model, selected?.model].some((v) => v != null && models.get(v) !== cell.model)
      || !identity
      || [tier, generation_tier].some((v) => v != null && !['auto', 'default', 'standard'].includes(v))) {
    return { verification: 'mismatch', evidence: null };
  }
  if (models.get(model ?? selected?.model) === cell.model && (provider ?? selected?.provider) != null) {
    if ([tier, generation_tier].some((v) => ['default', 'standard'].includes(v))) return { verification: 'verified', evidence: 'service_tier' };
    if (!cell.repeat10k && tag === identity) return { verification: 'verified', evidence: 'provider_tag' };
    if (standardMeter(cell, usage, observed)) return { verification: 'verified', evidence: 'metered_default_rate' };
  }
  return { verification: 'unknown', evidence: null };
}

function selectedEndpoint(metadata, providers) {
  const available = metadata?.endpoints?.available;
  const selected = Array.isArray(available) ? available.filter((e) => e?.selected === true) : [];
  const entry = selected.length === 1 ? selected[0] : null;
  return { conflict: selected.length > 1, model: observedModel(entry?.model), provider: known(entry?.provider, providers),
    tag: known(metadata?.provider_tag, [VERTEX, STUDIO]) };
}

/** Store bounded observations, numeric meters and schema-checked routing evidence; raw model strings never enter the journal. */
export async function measure(transport, cell, request) {
  const start = performance.now();
  let response, p, g;
  try {
    response = await transport.send(request.wire, request.audit.endpoint, cell.id);
    p = await response.json();
  } catch { /* * Failed transport keeps its reservation. */ }
  const latency = performance.now() - start;
  const id = typeof p?.id === 'string' && idPattern.test(p.id) ? p.id : null;
  if (id && transport.generation) {
    try { const data = await transport.generation(id); if (data?.id === id) g = data; }
    catch { /* * The independent billing lookup may be unavailable. */ }
  }
  const u = p?.usage;
  const input = u?.input_tokens_details ?? u?.prompt_tokens_details;
  const output = u?.output_tokens_details ?? u?.completion_tokens_details;
  const usage = {
    prompt_tokens: count(u?.input_tokens ?? u?.prompt_tokens) ?? count(g?.native_tokens_prompt),
    completion_tokens: count(u?.output_tokens ?? u?.completion_tokens) ?? count(g?.native_tokens_completion),
    cached_tokens: count(input?.cached_tokens ?? u?.cached_tokens) ?? count(g?.native_tokens_cached),
    write_tokens: count(input?.cache_write_tokens ?? u?.cache_write_tokens),
    text_tokens: count(input?.text_tokens), image_tokens: count(input?.image_tokens), video_tokens: count(input?.video_tokens),
    audio_tokens: count(input?.audio_tokens), reasoning_tokens: count(output?.reasoning_tokens) ?? count(g?.native_tokens_reasoning),
    input_cost_usd: price(u?.cost_details?.upstream_inference_prompt_cost),
    completion_cost_usd: price(u?.cost_details?.upstream_inference_completions_cost),
    generation_prompt_tokens: count(g?.native_tokens_prompt), generation_completion_tokens: count(g?.native_tokens_completion),
    generation_cached_tokens: count(g?.native_tokens_cached), generation_reasoning_tokens: count(g?.native_tokens_reasoning),
    generation_media_items: count(g?.num_media_prompt), generation_latency_ms: count(g?.latency),
  };
  const responseCost = price(u?.cost);
  const generationCost = price(g?.total_cost);
  const observed = responseCost === null ? generationCost : Math.max(responseCost, generationCost ?? 0);
  const tag = p?.openrouter_metadata?.provider?.tag ?? p?.openrouter_metadata?.provider_tag;
  const model = observedModel(p?.model ?? g?.model);
  const providers = [...Object.values(names), STUDIO, VERTEX];
  const provider = known(p?.provider ?? g?.provider_name, providers);
  const tier = known(p?.service_tier ?? g?.service_tier, ['default', 'standard', 'flex', 'priority', 'auto']);
  const actualTag = known(tag, [VERTEX, STUDIO]);
  const route = { model, provider, tier, tag: actualTag,
    ...(cell.repeat10k ? { selected: selectedEndpoint(p?.openrouter_metadata, providers) } : {}),
    generation_model: observedModel(g?.model), generation_provider: known(g?.provider_name, providers),
    generation_tier: known(g?.service_tier, ['default', 'standard', 'flex', 'priority', 'auto']),
    generation_matched: Boolean(g), effective_resolution: null, effective_processing: null, effective_cache_mode: null };
  Object.assign(route, assessRoute(cell, route, usage, observed));
  const mismatch = route.verification === 'mismatch';
  const chat = cell.api === 'chat/completions';
  const choice = p?.choices?.[0];
  const message = Array.isArray(p?.output) ? p.output.find((o) => o?.type === 'message' && o.role === 'assistant') : null;
  const text = chat ? choice?.message?.content : Array.isArray(message?.content)
    ? message.content.filter((o) => o?.type === 'output_text' && typeof o.text === 'string').map((o) => o.text).join('') : null;
  const finish = known(chat ? choice?.finish_reason : p?.status, finishes);
  const accepted = response?.ok === true;
  const complete = accepted && !p?.error && typeof text === 'string' && Boolean(text.trim())
    && (chat ? finish === 'stop' && !choice.message.tool_calls?.length : finish === 'completed' && message?.status !== 'incomplete');
  let status = complete ? 'completed' : 'failed';
  let reason = complete ? null : accepted ? 'incomplete_model_output' : 'transport_rejected';
  if (observed === null || !response || (!p && accepted) || (cell.repeat10k && (response.status === 408 || response.status >= 500))) {
    status = 'ambiguous'; reason = 'unknown_billing_or_transport';
  }
  if (mismatch || (responseCost !== null && generationCost !== null && Math.abs(responseCost - generationCost) > 1e-8)) {
    status = 'policy_stop'; reason = mismatch ? 'route_mismatch' : 'conflicting_billing';
  }
  if (Math.ceil((observed ?? 0) * 1e9) > request.audit.reserve_nusd
      || [usage.prompt_tokens, usage.generation_prompt_tokens].some((v) => v > request.audit.prompt_bound)
      || [usage.completion_tokens, usage.generation_completion_tokens, usage.reasoning_tokens,
        cell.repeat10k && usage.generation_reasoning_tokens].some((v) => v > request.audit.completion_bound)) {
    status = 'policy_stop'; reason = 'reservation_bound_exceeded';
  }
  return { status, reason, http_status: count(response?.status), transport_accepted: accepted, model_completed: complete,
    route, usage, finish, native_finish: known(choice?.native_finish_reason ?? g?.native_finish_reason, finishes),
    incomplete_reason: known(p?.incomplete_details?.reason, finishes), api_ms: latency, observed_usd: observed,
    response_cost_usd: responseCost, generation_cost_usd: generationCost, generation_id: id,
    error: errorEvidence(p?.error), score: complete && !mismatch && (!cell.fallback || route.verification === 'verified')
      ? grade(cell, text) : null };
}
