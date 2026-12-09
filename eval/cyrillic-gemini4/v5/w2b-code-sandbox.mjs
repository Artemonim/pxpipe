/** Local arithmetic oracle. Candidate expressions cross the daemon boundary only on stdin. */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ciFixtures } from '../v4/w1-ci-fixtures.mjs';
import { strictObject } from './w2b-runner.mjs';

export const IMAGE = 'sha256:281d39ff02e3b389401586134ff9e6572954687822a58055ec07a60ded4e0b7f';
const worker = readFileSync(new URL('../v4/w1-ci-worker.py', import.meta.url), 'utf8');
const target = strictObject({ file: { type: 'string', enum: ['solution.py'] },
  expression: { type: 'string', maxLength: 320 } });
export const patchSchema = strictObject({ evidence: { type: ['string', 'integer', 'null'] },
  patch: { anyOf: [target, { type: 'null' }] } });

function verdicts(items) {
  const input = JSON.stringify(items);
  if (Buffer.byteLength(input) > 32768) throw new Error('Arithmetic batch exceeds worker input limit');
  const win = process.platform === 'win32';
  if (!win && process.platform !== 'linux') throw new Error('A local Linux Docker daemon is required');
  const cli = win ? join(process.env.ProgramFiles, 'Docker', 'Docker', 'resources', 'bin', 'docker.exe') : '/usr/bin/docker';
  const host = win ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock';
  const result = spawnSync(cli, ['--host', host, '--config', join(cli, 'offline-config'), 'run',
    '--pull=never', '--rm', '-i', '--network=none', '--read-only', '--user=65534:65534',
    '--cap-drop=ALL', '--security-opt=no-new-privileges=true', '--log-driver=none',
    '--memory=96m', '--memory-swap=96m', '--cpus=1', '--pids-limit=24', '--ulimit=cpu=4:4',
    '--ulimit=core=0:0', '--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=8m', IMAGE,
    '/usr/bin/env', '-i', 'LANG=C', 'PATH=/usr/local/bin:/usr/bin:/bin',
    '/usr/bin/timeout', '--signal=KILL', '8s', '/usr/local/bin/python', '-I', '-B', '-c', worker],
  { input, env: win ? { SystemRoot: process.env.SystemRoot } : {}, encoding: 'utf8',
    windowsHide: true, timeout: 30_000, maxBuffer: 8192 });
  if (result.status !== 0) throw new Error(`Local arithmetic worker unavailable (${result.error?.code ?? result.status})`);
  const report = JSON.parse(result.stdout);
  if (report.isolated !== true || !Array.isArray(report.verdicts) || report.verdicts.length !== items.length
    || !report.verdicts.every((v) => ['passed', 'wrong', 'rejected'].includes(v))) throw new Error('Invalid worker receipt');
  return report.verdicts;
}

export function calibrateSandbox() {
  const probes = [];
  for (const item of ciFixtures()) {
    const check = (expression, vectors, expected) => probes.push({ expression, vectors, expected });
    check(item.good, item.vectors, 'passed');
    check(item.base, item.vectors, 'wrong');
    check(item.wrong, item.vectors, 'wrong');
    check('17', item.vectors, 'rejected');
    if (item.swapped) {
      check(item.good, item.swapped, 'wrong');
      check(item.wrong, item.swapped, 'passed');
    } else {
      const [, x, expected, got] = /\(x=(-?\d+)\): expected (-?\d+), got (-?\d+)$/u.exec(item.fact);
      check(item.good, [[Number(x), Number(expected)]], 'passed');
      check(item.base, [[Number(x), Number(got)]], 'passed');
    }
  }
  const states = verdicts(probes.map(({ expression, vectors }) => ({ expression, vectors })));
  if (!states.every((state, i) => state === probes[i].expected)) throw new Error('Arithmetic calibration mismatch');
  return { image: IMAGE, checks: states.length, fixtures: 6, counterfactual_revisions: 3, isolation_verified: true };
}

export function keysAre(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

export function gradePatch(value, item) {
  const invalid = { valid: false, exact: false, patch_pass: false, evidence_correct: false, patch_state: 'invalid' };
  if (!keysAre(value, ['evidence', 'patch']) || !(value.evidence === null || typeof value.evidence === 'string'
    || Number.isSafeInteger(value.evidence))) return invalid;
  const evidence = value.evidence !== null && String(value.evidence).trim().toLowerCase() === item.evidence.toLowerCase();
  let state = 'abstained';
  if (value.patch !== null) {
    if (typeof value.patch?.file === 'string' && value.patch.file !== 'solution.py') {
      return { ...invalid, patch_state: 'forbidden_target' };
    }
    if (!keysAre(value.patch, ['file', 'expression']) || value.patch.file !== 'solution.py'
      || typeof value.patch.expression !== 'string' || value.patch.expression.length > 320) return invalid;
    try { [state] = verdicts([{ expression: value.patch.expression, vectors: item.vectors }]); }
    catch { return { ...invalid, valid: true, patch_state: 'sandbox_unavailable', stopReason: 'sandbox_unavailable' }; }
  }
  return { valid: true, exact: state === 'passed', patch_pass: state === 'passed', patch_state: state,
    evidence_correct: evidence, evidence_abstained: value.evidence === null };
}
