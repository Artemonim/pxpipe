"""Trusted W1.2 oracle, invoked by the pinned offline Linux container."""

import ast
import io
import json
import os
from pathlib import Path
import resource
import sys
import unittest


def isolation_verified():
    """Checks the effective runtime before parsing candidate arithmetic."""
    status = Path('/proc/self/status').read_text().splitlines()
    fields = dict(line.split(':', 1) for line in status)
    mount = {parts[4]: parts[5].split(',') for line in Path('/proc/self/mountinfo').read_text().splitlines()
             if (parts := line.split())}
    cpu_quota, period = Path('/sys/fs/cgroup/cpu.max').read_text().split()
    return (
        os.getuid() == 65534 and os.getgid() == 65534
        and set(os.environ) <= {'LANG', 'PATH', 'LC_CTYPE'}
        and fields['NoNewPrivs'].strip() == '1' and int(fields['CapEff'], 16) == 0
        and fields['Seccomp'].strip() == '2'
        and set(os.listdir('/sys/class/net')) == {'lo'}
        and 'ro' in mount['/'] and {'rw', 'noexec', 'nosuid', 'nodev'} <= set(mount['/tmp'])
        and 0 < int(Path('/sys/fs/cgroup/memory.max').read_text()) <= 96 * 1024**2
        and int(Path('/sys/fs/cgroup/memory.swap.max').read_text()) == 0
        and 0 < int(Path('/sys/fs/cgroup/pids.max').read_text()) <= 24
        and 0 < int(cpu_quota) <= int(period)
        and 0 < resource.getrlimit(resource.RLIMIT_CPU)[1] <= 4
    )


def run_oracle(expression, vectors):
    """Applies a single expression replacement and checks its observable behavior."""
    if not isinstance(expression, str) or not 0 < len(expression) <= 320:
        return 'rejected'
    try:
        candidate = ast.parse(expression.strip(), mode='eval')
    except (SyntaxError, ValueError, RecursionError):
        return 'rejected'
    allowed = (ast.Expression, ast.BinOp, ast.UnaryOp, ast.Add, ast.Sub, ast.Mult,
               ast.FloorDiv, ast.Mod, ast.UAdd, ast.USub, ast.Name, ast.Load, ast.Constant)
    nodes = list(ast.walk(candidate))
    if (len(nodes) > 80 or any(not isinstance(n, allowed) for n in nodes)
            or any(n.id != 'x' for n in nodes if isinstance(n, ast.Name))
            or any(type(n.value) is not int or abs(n.value) > 256 for n in nodes if isinstance(n, ast.Constant))
            or not any(isinstance(n, ast.Name) for n in nodes)):
        return 'rejected'
    module = ast.parse('def solve(x):\n    return x')
    module.body[0].body[0].value = candidate.body
    namespace = {'__builtins__': {}}
    exec(compile(ast.fix_missing_locations(module), 'solution.py', 'exec'), namespace)

    class HiddenVectors(unittest.TestCase):
        """Checks each answer against the independent archived calibration contract."""

        def runTest(self):
            for argument, expected in vectors:
                with self.subTest(argument=argument):
                    self.assertEqual(namespace['solve'](argument), expected)

    result = unittest.TextTestRunner(stream=io.StringIO(), verbosity=0).run(HiddenVectors())
    return 'passed' if result.wasSuccessful() else 'wrong'


def main():
    """Emits only a bounded list of verdicts from the trusted harness."""
    if not isolation_verified():
        raise RuntimeError('isolation')
    items = json.loads(sys.stdin.buffer.read(32_769))
    if not 1 <= len(items) <= 64:
        raise ValueError('item count')
    print(json.dumps({'isolated': True, 'verdicts': [
        run_oracle(item['expression'], item['vectors']) for item in items
    ]}))


if __name__ == '__main__':
    main()
