import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hash } from './w1-traffic.mjs';
import { buildRequest, providerTags } from './w2-plan.mjs';
import { assessRoute, checkEndpoint } from './w2-measure.mjs';

const history = [
  ['raw-w1-0.jsonl', 31890, 'fc08cc5e07fc20b8402fff8121745ea995d99c21e55df2592775d5a6acfef22a'],
  ['raw-w1-1.jsonl', 478021, '883dad12e7446382b4fcc5a37762ffc5975581f15f45f089562ba7ed9b4ed8ce'],
  ['raw-w1-2-diagnostic.jsonl', 20937, '61a1c2f98b2453d3dab3d828da1cec18fd666fc7415956ba772c953a477fde54'],
  ['raw-w1-2.jsonl', 56298, '2f3c5920e1015e15028e7d2c5e9ce7a6e211b8a3c178d25d85045d0b6c584655'],
  ['raw-w1-3.jsonl', 392670, '7fe164a1813903663fb83ea2ae84b4078d47e8fdbe94eddd7f1248987c7af417'],
];

/** A later W1 settlement or new reservation may append to the independently verified historical floor. */
export function requireHistory(folder) {
  for (const [name, size, digest] of history) {
    const bytes = readFileSync(join(folder, name));
    if (bytes.length < size || hash(bytes.subarray(0, size)) !== digest) throw new Error('Missing or changed W1 history: ' + name);
  }
}

export function validW2Block(r, cell) {
  if (!cell || cell.blocked || r.model !== cell.model) return false;
  if (r.reason === 'insufficient_unreserved_budget') return r.tag === null && r.catalog_status === null;
  return providerTags(cell).includes(r.tag)
    && ['catalog_unavailable', 'invalid_catalog', 'endpoint_missing_or_ambiguous', 'endpoint_unavailable', 'price_or_cap_unverified'].includes(r.reason)
    && (r.catalog_status === null || (r.reason === 'endpoint_unavailable' && Number.isSafeInteger(r.catalog_status) && r.catalog_status !== 0));
}

function validCatalog(e, model, tag) {
  if (e?.model !== model || e.tag !== tag || e.request_fee_usd !== 0) return false;
  try {
    checkEndpoint({ data: { id: model, endpoints: [{ tag: e.tag, model_id: e.model, provider_name: e.provider,
      service_tier: e.catalog_tier, status: 0, pricing: e.pricing, supported_parameters: e.supported_parameters }] } }, model, tag);
    return true;
  } catch { return false; }
}

export function validW2Reservation(r, cell, nonce) {
  if (!cell || cell.blocked || r.repeat10k !== cell.repeat10k || r.fallback !== cell.fallback
      || !Object.entries(cell).every(([k, v]) => r[k] === v)) return false;
  const { audit } = buildRequest(cell, nonce);
  if (!Object.entries(audit).every(([k, v]) => r[k] === v)) return false;
  const evidence = cell.fallback ? [r.catalog, r.fallback_catalog] : [r.catalog];
  return providerTags(cell).every((tag, i) => validCatalog(evidence[i], cell.model, tag));
}

const integer = (v) => Number.isSafeInteger(v) && v >= 0;
const price = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;

export function validW2Result(r, reserve) {
  if (!integer(r.sent_at) || r.sent_at < reserve.at || r.sent_at > r.at || !price(r.api_ms)
      || !r.route || !['unknown', 'verified', 'mismatch'].includes(r.route.verification)
      || typeof r.model_completed !== 'boolean' || !r.usage || !(r.http_status === null || integer(r.http_status))
      || r.transport_accepted !== (r.http_status >= 200 && r.http_status < 300)
      || !['observed_usd', 'response_cost_usd', 'generation_cost_usd'].every((k) => r[k] === null || price(r[k]))
      || !Object.entries(r.usage).every(([k, v]) => v === null || (k.endsWith('_usd') ? price(v) : integer(v)))
      || !['prompt_tokens', 'completion_tokens', 'cached_tokens', 'write_tokens', 'reasoning_tokens'].every((k) => k in r.usage)) return false;
  const prices = [r.response_cost_usd, r.generation_cost_usd].filter(price);
  if (r.observed_usd !== (prices.length ? Math.max(...prices) : null)) return false;
  if (reserve.repeat10k && typeof r.route.selected?.conflict !== 'boolean') return false;
  const route = assessRoute(reserve, r.route, r.usage, r.observed_usd);
  if (route.verification !== r.route.verification || route.evidence !== r.route.evidence) return false;
  const overrun = Math.ceil((r.observed_usd ?? 0) * 1e9) > reserve.reserve_nusd
    || [r.usage.prompt_tokens, r.usage.generation_prompt_tokens].some((v) => v > reserve.prompt_bound)
    || [r.usage.completion_tokens, r.usage.generation_completion_tokens, r.usage.reasoning_tokens,
      reserve.repeat10k && r.usage.generation_reasoning_tokens].some((v) => v > reserve.completion_bound);
  if (overrun) return r.status === 'policy_stop' && r.reason === 'reservation_bound_exceeded';
  if (r.route.verification === 'mismatch') return r.status === 'policy_stop' && r.reason === 'route_mismatch';
  if (prices.length === 2 && Math.abs(prices[0] - prices[1]) > 1e-8) return r.status === 'policy_stop' && r.reason === 'conflicting_billing';
  if (r.model_completed && (!r.transport_accepted || !['completed', 'stop'].includes(r.finish))) return false;
  const graded = r.model_completed && (!reserve.fallback || route.verification === 'verified');
  if (graded ? typeof r.score?.exact !== 'boolean' || typeof r.score?.valid !== 'boolean' : r.score !== null) return false;
  if (r.observed_usd === null || r.http_status === null || (reserve.repeat10k && (r.http_status === 408 || r.http_status >= 500))) {
    return r.status === 'ambiguous' && r.reason === 'unknown_billing_or_transport';
  }
  return r.model_completed ? r.status === 'completed' && r.reason === null
    : r.status === 'failed' && r.reason === (r.transport_accepted ? 'incomplete_model_output' : 'transport_rejected');
}
