import { registerHooks } from 'node:module';
import { summarizeResults } from '../summarize.mjs';
import { summarizeV2 } from '../v2/summarize-v2.mjs';
import { summarizeP1Records } from '../v3/run-p1.mjs';
import { summarizeWave2Records } from '../v3/run-wave2.mjs';
import { summarizeWave3Records } from '../v3/run-wave3.mjs';

const labelFields = new Set(['run', 'protocol', 'model', 'effort', 'geometry', 'suite', 'arm', 'api',
  'codec', 'layout', 'phase', 'series', 'baseline_arm', 'requested_tier', 'reasoning_config',
  'status', 'finish_reason', 'error_type', 'delivery_outcome', 'outcome', 'position', 'corpus',
  'probe_source', 'stage', 'category', 'best_text_layout', 'cache_run', 'cache_codec']);
const omitted = new Set(['item', 'items', 'expected', 'got', 'actual', 'error_message', 'expected_targets',
  'actual_targets', 'wrong_target_cases', 'notable_cases', 'failed_items', 'cases', 'reasoning_preview',
  'generated_at', 'timestamp', 'request_identity', 'attempt_id', 'logical_job_id', 'sha256', 'fixture_id',
  'confusion_pairs', 'sample', 'sample_text', 'assumptions', 'metadata', 'live_endpoint', 'real_load',
  'top10_errors', 'named_gaps', 'protocol_policy', 'scoring', 'actual_targets', 'identity']);

function project(value, key = '') {
  if (omitted.has(key)) return undefined;
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    if (labelFields.has(key) && /^[-\w +./:=]{1,100}$/u.test(value)) return value;
    if (/^(?:target_exact_itt|injection_safe_itt|sec4_passed_itt|patch_applied_itt|unans_confab)$/u.test(key)
        && /^\d+\/\d+(?: eval \(err=\d+, safe=\d+\))?$/u.test(value)) return value;
    return undefined;
  }
  if (Array.isArray(value)) return value.map((v) => project(v, key)).filter((v) => v !== undefined);
  if (typeof value === 'object') {
    const entries = Object.entries(value).filter(([k]) => /^[a-zA-Z0-9_+./= -]{1,90}$/u.test(k))
      .map(([k, v]) => [k, project(v, k)]).filter(([, v]) => v !== undefined);
    return Object.fromEntries(entries);
  }
  return undefined;
}

async function rawP0Tables() {
  // * The archived entry point also writes two artifacts. Expose only its in-memory Z2 aggregate
  // * on a distinct module URL, retaining its real scorer, dependencies and relative fixture paths.
  const target = new URL('../v3/p0-audit.mjs?w0-read-only-z2', import.meta.url).href;
  const hook = registerHooks({ load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (url !== target) return loaded;
    const source = typeof loaded.source === 'string' ? loaded.source : Buffer.from(loaded.source).toString('utf8');
    return { ...loaded, source: source + '\nexport { auditZ2RawV2 };\n' };
  } });
  try {
    const { auditZ2RawV2 } = await import(target);
    return project(await auditZ2RawV2());
  } finally { hook.deregister(); }
}

export async function historicalTables(v1, v2, v3) {
  const first = project(summarizeResults(v1));
  const finance = first.financial_fixed_flex_scenarios;
  if (finance?.from_2027_01_12) {
    finance.legacy_v1_future_double_charge_replication = finance.from_2027_01_12;
    delete finance.from_2027_01_12;
    finance.cloud_replacement_scenario = {};
    for (const [layout, row] of Object.entries(finance.dec_2026.all_layouts)) {
      const used = row.observed_usage;
      const rate = finance.fixed_rates;
      const premium = (rate.cache_write_from_2027_01_12_per_million - rate.input_per_million) / 1e6;
      const coldWritten = Math.max(0, used.cold_prompt_tokens - rate.trailing_recompute_tokens);
      const fresh = row.cold_fresh_1000_usd / 1000 + coldWritten * premium;
      const continued = row.continuation_1000_usd / 1000 + used.continuation_cache_write_tokens_mean * premium;
      finance.cloud_replacement_scenario[layout] = { modeled_cold_written_tokens: coldWritten,
        future_fresh_usd: fresh, future_continuation_usd: continued,
        future_usd_per_1000_fresh_plus_1000_continuations: 1000 * (fresh + continued),
        future_usd_per_1000_requests_196_of_514_fresh: 1000 * (196 * fresh + 318 * continued) / 514 };
    }
  }
  return { v1: first, v2: project(summarizeV2(v2)),
    v3_p0_ledger_z2: await rawP0Tables(), v3_p1: project(summarizeP1Records(v3)),
    v3_wave2: project(summarizeWave2Records(v3, { runId: 'wave2-v3-s1' })),
    v3_wave3: project(summarizeWave3Records(v3, { runId: 'wave3-v3-s1' })) };
}
