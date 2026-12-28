"""Deterministic synthetic acceptance checks. No production stores, tokens or network."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
TESTS = ('audit-test', 'write-test', 'trigger-test', 'anchor-test', 'ack-test', 'probe-test',
         'probe-edge', 'probe-literal', 'probe-recall')


def check(flag):
    if not flag:
        raise ValueError('Offline invariant failed')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--app', required=True, type=Path)
    parser.add_argument('--work-root', required=True, type=Path)
    parser.add_argument('--reverse', action='store_true')
    args = parser.parse_args()
    root, app = args.work_root, args.app
    for directory in (app, root):
        check(directory.is_dir() and directory.is_absolute() and directory.resolve() == directory)
    check(root not in app.parents and app not in root.parents and app != root)
    check(not any((p / '.git').exists() for p in (root, *root.parents)))
    check(root.stat().st_uid == os.getuid() and (root.stat().st_mode & 0o077) == 0)
    os.umask(0o077)
    results = {}
    for name in reversed(TESTS) if args.reverse else TESTS:
        with tempfile.TemporaryDirectory(dir=root) as temp:
            base = Path(temp)
            script = HERE / (name + '.mjs')
            check(script.is_file() and not script.is_symlink())
            argv = [shutil.which('node'), '--no-warnings', '--require', str(HERE.parent / 'offline.cjs'),
                    str(script), str(app)]
            if args.reverse and name not in ('write-test', 'audit-test', 'probe-edge', 'trigger-test'):
                argv.append('--reverse')
            env = dict(PATH=os.environ['PATH'], HOME=temp, TMPDIR=temp, LANG='C.UTF-8',
                       QQ_AGENT_DATA_DIR=str(base / 'empty'), QQ_AGENT_SKIP_INDEX_WARM='1',
                       QQ_AGENT_SKIP_NETWORK_PROBES='1', QQ_AGENT_SKIP_ACP_AUTO_PRUNE='1')
            result = subprocess.run(argv, env=env, cwd=base, capture_output=True, timeout=180)
            check(result.returncode == 0)
            results[name] = json.loads(result.stdout)
    for scope in ('group', 'private'):
        write = results['write-test'][scope]
        check(len(write) == 13 and all(x == 1 for x in write.values()))
        ack = results['ack-test'][scope]
        check(ack['earlyDenied'] == ack['replayDenied'] == ack['cases'] == 31)
        check((ack['confirmed'], ack['denied'], ack['invalidated']) == (7, 20, 4))
        probe = results['probe-test'][scope]
        check((probe['n'], probe['positive'], probe['negative']) == (84, 14, 70))
        check(probe['validWrong'] == 0)
        entries = results['probe-recall'][scope]
        check(sum(x['n'] for x in entries.values()) == 31)
        check(entries['positive']['visible'] == 3)
        check(entries['recall']['visible'] == entries['replyCorrection']['visible'] == 0)
    # Explicitly report known context errors, even if mechanical checks passed.
    results['contextRisk'] = sum(v['visible'] for b in results['probe-recall'].values()
                                 for k, v in b.items() if k != 'positive')
    print(json.dumps(results, sort_keys=True, separators=(',', ':')))


if __name__ == '__main__':
    try:
        main()
    except Exception:
        raise SystemExit('Offline checks unavailable. Check your copies and prerequisites.') from None
