/**
 * @fileoverview Shared logical-prefix identity and Gemini implicit-cache token sentinel.
 * This module intentionally depends only on node:crypto so W2 and W3 can share it.
 */

import { createHash } from 'node:crypto';

/** @type {number} */
export const CACHE_SAME_POOL_DELTA_MAX = 50;

/** @type {number} */
export const CACHE_SHIFT_POOL_MIN = 680;

/** @type {number} */
export const CACHE_SHIFT_POOL_MAX = 720;

/**
 * Hashes the canonical chat prefix before the final user question. Direct transport
 * conversion (systemInstruction and assistant -> model) must happen after this identity
 * is computed, never in place of it.
 * @param {Array<{ role: string, content: unknown }>} messages
 * @returns {string}
 */
export function logicalPrefixSha256(messages) {
  if (!Array.isArray(messages) || messages.length < 3) {
    throw new TypeError('cache messages require at least [system, user(prefix), assistant, user(question)]');
  }
  const prefix = messages.slice(0, -1);
  return createHash('sha256').update(JSON.stringify(prefix)).digest('hex');
}

/**
 * Accepts the same-pool delta or the discrete Google +/-700 pool shift. A cache
 * pass always requires identical logical hashes and a positive cached-token counter.
 * @param {{ logical_prefix_sha256?: string|null, usage?: { prompt_tokens?: number|null } }} warm
 * @param {{ logical_prefix_sha256?: string|null, usage?: { prompt_tokens?: number|null, cached_tokens?: number|null } }} probe
 */
export function evaluateCacheSentinel(warm, probe) {
  const warmHash = warm?.logical_prefix_sha256 ?? null;
  const probeHash = probe?.logical_prefix_sha256 ?? null;
  const hashMatch = Boolean(warmHash && probeHash && warmHash === probeHash);
  const warmPt = warm?.usage?.prompt_tokens ?? null;
  const probePt = probe?.usage?.prompt_tokens ?? null;
  const cachedTokens = probe?.usage?.cached_tokens ?? null;
  const deltaPt = Number.isFinite(warmPt) && Number.isFinite(probePt) ? probePt - warmPt : null;
  const absDelta = deltaPt == null ? null : Math.abs(deltaPt);

  let poolShift = 'unknown';
  let deltaPtValid = false;
  if (absDelta != null) {
    if (absDelta <= CACHE_SAME_POOL_DELTA_MAX) {
      poolShift = 'same_pool';
      deltaPtValid = true;
    } else if (absDelta >= CACHE_SHIFT_POOL_MIN && absDelta <= CACHE_SHIFT_POOL_MAX) {
      poolShift = deltaPt > 0 ? 'pool_plus_700' : 'pool_minus_700';
      deltaPtValid = hashMatch;
    } else {
      poolShift = 'drift_invalid';
      deltaPtValid = false;
    }
  }
  const cacheHit = Number.isFinite(cachedTokens) && cachedTokens > 0
    && Number.isFinite(probePt) && cachedTokens <= probePt;
  const passed = hashMatch && deltaPtValid && cacheHit;
  return {
    passed,
    hash_match: hashMatch,
    warm_prompt_tokens: warmPt,
    probe_prompt_tokens: probePt,
    delta_pt: deltaPt,
    abs_delta_pt: absDelta,
    pool_shift: poolShift,
    delta_pt_valid: deltaPtValid,
    cached_tokens: cachedTokens,
    cache_hit: cacheHit,
  };
}
