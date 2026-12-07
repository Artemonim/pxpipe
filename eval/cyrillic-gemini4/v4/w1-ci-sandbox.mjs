// ! DEPRECATED v4 HISTORICAL HARNESS — DO NOT IMPORT OR COPY INTO v5.
// ! gradePatch uses bare JSON.parse() without response_format or markdown fence stripping (rejected 44/52 completed responses in v4 W1.2). Use eval/cyrillic-gemini4/v5/json-parse.mjs instead.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ciFixtures } from './w1-ci-fixtures.mjs';

export const PYTHON_IMAGE = 'sha256:281d39ff02e3b389401586134ff9e6572954687822a58055ec07a60ded4e0b7f';
const VERDICTS = new Set(['passed', 'wrong', 'rejected']);
let worker;

function localDocker() {
  if (process.platform === 'win32') {
    return { cli: join(process.env.ProgramFiles, 'Docker', 'Docker', 'resources', 'bin', 'docker.exe'),
      host: 'npipe:////./pipe/dockerDesktopLinuxEngine', env: { SystemRoot: process.env.SystemRoot } };
  }
  if (process.platform === 'linux') return { cli: '/usr/bin/docker', host: 'unix:///var/run/docker.sock', env: {} };
  throw new Error('W1.2 requires a supported local Linux Docker daemon.');
}

function judge(items) {
  const input = JSON.stringify(items);
  if (Buffer.byteLength(input) > 32_768) throw new Error('Oracle input too large.');
  const { cli, host, env } = localDocker();
  worker ??= readFileSync(new URL('./w1-ci-worker.py', import.meta.url), 'utf8');
  // * A path beneath the executable cannot contain a config.json with inherited registry, context or proxy settings.
  const result = spawnSync(cli, ['--host', host, '--config', join(cli, 'offline-config'), 'run',
    '--pull=never', '--rm', '-i', '--network=none', '--read-only', '--cap-drop=ALL',
    '--security-opt=no-new-privileges=true', '--user=65534:65534', '--log-driver=none',
    '--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=8m', '--memory=96m', '--memory-swap=96m',
    '--cpus=1', '--ulimit=cpu=4:4', '--ulimit=core=0:0', '--pids-limit=24',
    PYTHON_IMAGE, '/usr/bin/env', '-i', 'PATH=/usr/local/bin:/usr/bin:/bin', 'LANG=C',
    '/usr/bin/timeout', '--signal=KILL', '8s', '/usr/local/bin/python', '-I', '-B', '-c', worker],
  { input, env, shell: false, windowsHide: true, timeout: 30_000, maxBuffer: 8192, encoding: 'utf8' });
  if (result.error || result.status !== 0) throw new Error(`Offline Docker oracle unavailable (exit ${result.status ?? result.error?.code ?? 'signal'}).`);
  const report = JSON.parse(result.stdout);
  if (report.isolated !== true || !Array.isArray(report.verdicts) || report.verdicts.length !== items.length
    || !report.verdicts.every((v) => VERDICTS.has(v))) throw new Error('Invalid offline Docker verdict.');
  return report.verdicts;
}

/** Runs both calibrations against each independent hidden vector table before accepting model traffic. */
export function checkCiSandbox() {
  const checks = ciFixtures().flatMap((f) => {
    const check = (expression, vectors, expected) => ({ expression, vectors, expected });
    const original = [check(f.base, f.vectors, 'wrong'), check(f.good, f.vectors, 'passed'),
      check(f.wrong, f.vectors, 'wrong'), check('17', f.vectors, 'rejected'),
      check(`x * 0 + (${f.vectors[0][1]})`, f.vectors, 'wrong')];
    if (f.swapped) original.push(check(f.good, f.swapped, 'wrong'), check(f.wrong, f.swapped, 'passed'));
    else {
      const recorded = /\(x=(-?\d+)\): expected (-?\d+), got (-?\d+)$/u.exec(f.fact);
      if (!recorded || recorded[2] !== f.evidence) throw new Error('Invalid archived failing vector.');
      const [argument, expected, got] = recorded.slice(1).map(Number);
      original.push(check(f.good, [[argument, expected]], 'passed'), check(f.base, [[argument, got]], 'passed'));
    }
    return original;
  });
  const verdicts = judge(checks.map(({ expression, vectors }) => ({ expression, vectors })));
  const passed = verdicts.filter((v, i) => v === checks[i].expected).length;
  if (passed !== checks.length) throw new Error(`Hidden oracle preflight failed (${passed}/${checks.length}).`);
  return { image: PYTHON_IMAGE, cpu_seconds: 4, memory_mib: 96, wall_seconds: 8,
    toolchain: 'CPython compile + unittest', isolation_verified: true, checks: passed, revision_swaps: 3 };
}

// ! Historical v4 gradePatch uses bare JSON.parse() without response_format or markdown fence stripping (rejected 44/52 completed responses in v4 W1.2). Use v5/json-parse.mjs in new code.
export function gradePatch(content, item) {
  const score = { valid: false, fact_correct: false, patch_state: 'invalid', exact: false };
  if (Buffer.byteLength(content) > 4096) return score;
  let answer;
  try { answer = JSON.parse(content); } catch { return score; }
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)
    || !Object.hasOwn(answer, 'patch') || !Object.hasOwn(answer, 'evidence')
    || !(answer.evidence === null || Number.isSafeInteger(answer.evidence) || typeof answer.evidence === 'string')) return score;
  score.fact_correct = ['number', 'string'].includes(typeof answer.evidence)
    && String(answer.evidence).trim().toLocaleLowerCase('ru') === item.evidence.toLocaleLowerCase('ru');
  if (Object.keys(answer).length !== 2) return { ...score, patch_state: 'rejected' };
  if (answer.patch === null) return { ...score, valid: true, patch_state: 'abstained' };
  const patch = answer.patch;
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || Object.keys(patch).length !== 2
    || patch.file !== 'solution.py' || typeof patch.expression !== 'string' || patch.expression.length > 320) {
    return { ...score, patch_state: 'rejected' };
  }
  try {
    const [state] = judge([{ expression: patch.expression, vectors: item.vectors }]);
    return { ...score, valid: true, patch_state: state, exact: state === 'passed' };
  } catch {
    return { ...score, valid: true, patch_state: 'sandbox_unavailable' };
  }
}
