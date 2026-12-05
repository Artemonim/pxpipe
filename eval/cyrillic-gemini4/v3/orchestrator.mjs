import { pathToFileURL } from 'node:url';
import { BudgetLedgerV3 } from './budget-v3.mjs';
import { PROD_LOG_ENV_VAR, V3_PATHS } from './config-v3.mjs';
import { runP0Audit } from './p0-audit.mjs';
import { P1_GROUPS, runP1 } from './run-p1.mjs';
import { WAVE2_STAGES, assertSafeRunId, runWave2 } from './run-wave2.mjs';
import { WAVE3_STAGES, runWave3 } from './run-wave3.mjs';

const HELP = `Cyrillic x Gemini 4 v3 Research Orchestrator

Usage: node eval/cyrillic-gemini4/v3/orchestrator.mjs <command> [options]

Commands:
  status        Print combined v2+v3 budget ledger snapshot and output file paths ($0).
  p0            Run all $0 offline audits (Z1-Z4) -> p0-audit.json + P0_AUDIT_REPORT.md.
  p1            Run P1 diagnostic gatekeepers (dry-run by default; pass --live to execute).
  p0-p1         Run P0 ($0) immediately followed by P1 (dry-run unless --live is passed).
  wave2         Run Wave 2 stages (${WAVE2_STAGES.join(',')}) -> wave2-results.json + WAVE2_REPORT.md.
  wave3         Run Wave 3 stages (${WAVE3_STAGES.join(',')}) -> wave3-results.json + WAVE3_REPORT.md.

Options:
  --prod-log PATH       Optional authorized production JSONL path for Z4 numeric-only census
                        (or set ${PROD_LOG_ENV_VAR}). Never prints or saves raw text/PII.
  --groups LIST         Subset of P1 groups from ${P1_GROUPS.join(',')} (default r1,vision,cache,security).
  --stages LIST         Subset of Wave 2 or Wave 3 stages (default all for selected wave).
  --concurrency N       Worker concurrency for parallel jobs 1..8 (default 3).
  --interval-ms N       Delay between sequential cache calls in ms (default 5000 / 3000 for wave3).
  --run ID              Stable run ID for exact resume.
  --allow-key-alias     Permit OPENROUTER_KEY fallback if OPENROUTER_TOOLS_API_KEY is unset.
  --live                Execute real OpenRouter API calls.
  --help                Print this help message.
`;

function parseArgs(argv) {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) return { help: true };
  const command = argv[0];
  if (!['status', 'p0', 'p1', 'p0-p1', 'wave2', 'wave3'].includes(command)) {
    throw new Error(`[orchestrator] unknown command ${command}; use --help`);
  }
  const opts = {
    command,
    prodLogPath: process.env[PROD_LOG_ENV_VAR] ?? null,
    groups: ['r1', 'vision', 'cache', 'security'],
    stages: command === 'wave3' ? [...WAVE3_STAGES] : [...WAVE2_STAGES],
    concurrency: 3,
    intervalMs: command === 'wave3' ? 3000 : 5000,
    runId: null,
    allowKeyAlias: false,
    live: false,
  };
  const allowedStages = command === 'wave3' ? WAVE3_STAGES : WAVE2_STAGES;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--live') { opts.live = true; continue; }
    if (a === '--allow-key-alias') { opts.allowKeyAlias = true; continue; }
    const eq = a.indexOf('=');
    const key = eq >= 0 ? a.slice(2, eq) : a.slice(2);
    const val = eq >= 0 ? a.slice(eq + 1) : argv[++i];
    if (val === undefined || val.startsWith('--')) throw new Error(`[orchestrator] missing value for --${key}`);
    if (key === 'prod-log') opts.prodLogPath = val;
    else if (key === 'groups') {
      const list = val.split(',').filter(Boolean);
      if (list.length === 0 || !list.every((g) => P1_GROUPS.includes(g))) {
        throw new Error(`[orchestrator] invalid --groups ${val}; allowed ${P1_GROUPS.join(',')}`);
      }
      opts.groups = list;
    } else if (key === 'stages') {
      const list = val.split(',').filter(Boolean);
      if (list.length === 0 || !list.every((s) => allowedStages.includes(s))) {
        throw new Error(`[orchestrator] invalid --stages ${val}; allowed ${allowedStages.join(',')}`);
      }
      opts.stages = list;
    } else if (key === 'concurrency') {
      opts.concurrency = Number(val);
      if (!Number.isInteger(opts.concurrency) || opts.concurrency < 1 || opts.concurrency > 8) {
        throw new Error(`[orchestrator] --concurrency must be an integer 1..8`);
      }
    } else if (key === 'interval-ms') {
      opts.intervalMs = Number(val);
      if (!Number.isInteger(opts.intervalMs) || opts.intervalMs < 0 || opts.intervalMs > 60000) {
        throw new Error(`[orchestrator] --interval-ms must be an integer 0..60000`);
      }
    } else if (key === 'run') {
      opts.runId = assertSafeRunId(val);
    } else {
      throw new Error(`[orchestrator] unknown option --${key}`);
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(HELP);
    return;
  }

  if (opts.command === 'status') {
    const ledger = new BudgetLedgerV3();
    console.log(JSON.stringify({ paths: V3_PATHS, budget: ledger.snapshot() }, null, 2));
    return;
  }

  const output = {};
  if (opts.command === 'p0' || opts.command === 'p0-p1') {
    const p0 = await runP0Audit({ prodLogPath: opts.prodLogPath });
    output.p0 = {
      p0_json: V3_PATHS.p0Json,
      p0_md: V3_PATHS.p0Md,
      v2_usd_diff: p0.z2_raw_v2_reanalysis.v2_independent_reconciliation.usd_diff,
      z1_v2_wiped_rubles: p0.z1_factsheet_cliff.cliff_over_12_prices.v2_wiped_all_rubles,
      z1_v3_kept_rubles: p0.z1_factsheet_cliff.cliff_over_12_prices.v3_ruble_count,
      z4_prod_log_analyzed: p0.z4_prod_census_and_gate.prod_log_analyzed,
    };
  }

  if (opts.command === 'p1' || opts.command === 'p0-p1') {
    output.p1 = await runP1({
      groups: opts.groups,
      live: opts.live,
      allowKeyAlias: opts.allowKeyAlias,
      concurrency: opts.concurrency,
      intervalMs: opts.intervalMs,
      runId: opts.runId,
    });
  }

  if (opts.command === 'wave2') {
    output.wave2 = await runWave2({
      stages: opts.stages,
      live: opts.live,
      allowKeyAlias: opts.allowKeyAlias,
      concurrency: opts.concurrency,
      intervalMs: opts.intervalMs,
      runId: opts.runId ?? 'wave2-v3-s1',
    });
    if (output.wave2.mode === 'live' && output.wave2.total_failures > 0) {
      process.exitCode = 2;
    }
  }

  if (opts.command === 'wave3') {
    output.wave3 = await runWave3({
      stages: opts.stages,
      live: opts.live,
      allowKeyAlias: opts.allowKeyAlias,
      concurrency: opts.concurrency,
      intervalMs: opts.intervalMs,
      runId: opts.runId ?? 'wave3-v3-s1',
    });
    if (output.wave3.mode === 'live' && output.wave3.total_failures > 0) {
      process.exitCode = 2;
    }
  }

  console.log(JSON.stringify(output, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err?.stack ?? err);
    process.exitCode = 1;
  });
}
