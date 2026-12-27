"""Offline driver. Trusted app and dependencies only, in a network-isolated worker."""
import argparse
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile

TOOLS = Path(__file__).resolve().parent
sys.path.insert(0, str(TOOLS))
from summarize import MODES, combine, require, synthetic  # noqa: E402


def directory(path):
    require(path.is_absolute() and path.resolve() == path and path.is_dir())
    return path


def policies(data):
    result = []
    for name in ('config.json', 'history-exclusions.json'):
        f = data / name
        require(f.is_file() and f.resolve() == f)
        result.append(f.read_bytes())
    return result


def reduced(settings):
    cfg = json.loads(settings)
    return {'livingMemory': cfg['livingMemory'], 'blocklist': cfg.get('blocklist', {}),
            'store': {'blacklistKeywords': cfg['store'].get('blacklistKeywords', [])}}


def run(work, app, data):
    trees = work / 'trees'
    policy = work / 'policy'
    frozen = work / 'frozen'
    for p in (policy, frozen, work / 'tmp', work / 'home', work / 'data'):
        p.mkdir(mode=0o700)
    node = Path(shutil.which('node')).resolve()
    env = dict(PATH=str(node.parent) + ':/usr/bin:/bin', HOME=str(work / 'home'),
               TMPDIR=str(work / 'tmp'), LANG='C.UTF-8', QQ_AGENT_DATA_DIR=str(work / 'data'),
               QQ_AGENT_SKIP_NETWORK_PROBES='1', QQ_AGENT_SKIP_INDEX_WARM='1',
               QQ_AGENT_SKIP_ACP_AUTO_PRUNE='1', NODE_OPTIONS='--require="' + str(TOOLS / 'offline.cjs') + '"')

    def launch(*args):
        return subprocess.run(args, cwd=work, env=env, capture_output=True,
                              stdin=subprocess.DEVNULL, check=True).stdout

    def script(name, *args):
        return launch(node, '--no-warnings', TOOLS / name, *args)

    require(launch(node, '--version').startswith(b'v22.'))
    launch(node, '--test', TOOLS / 'solutions/rerank.test.mjs')
    script('solutions/build.mjs', app, trees)
    for mode in ('guard', 'exact'):
        script('solutions/' + mode + '.mjs', trees / 'baseline', trees / mode)
    for probe in ('probe', 'guard-probe'):
        script('solutions/' + probe + '.mjs', trees)
    if data is None:
        # No real data, only deterministic development fixtures.
        out = {}
        for mode in MODES:
            row = json.loads(script('safety/synthetic.mjs', '--app', trees / mode, '--split', 'dev'))
            quality, perf, _ = synthetic(row, 'dev')
            out[mode] = dict(quality, performance=perf)
        return {'syntheticDev': out}

    before = policies(data)
    launch(sys.executable, '-IB', TOOLS / 'freeze/snapshot.py', data, frozen)
    require(before == policies(data))
    (policy / 'config.json').write_text(json.dumps(reduced(before[0])), encoding='utf8')
    (policy / 'history-exclusions.json').write_bytes(before[1])
    del before
    script('freeze/freeze.mjs', trees / 'baseline', policy, frozen)
    for phase in ('dev', 'holdout'):
        launch('/bin/bash', TOOLS / 'matrix.sh', trees, policy, frozen, work / phase, phase)
    return combine(work)


def interrupt(*_):
    raise InterruptedError()


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--app', type=Path, required=True)
    parser.add_argument('--work-root', type=Path, required=True)
    parser.add_argument('--data', type=Path, help='Use two local databases, config and exclusions')
    parser.add_argument('--replay-locked', action='store_true',
                        help='Run both splits for locked diagnostic comparisons, never deploy')
    args = parser.parse_args()
    require(bool(args.data) == args.replay_locked)
    app = directory(args.app)
    base = directory(args.work_root)
    data = directory(args.data) if args.data else None
    require(base.stat().st_uid == os.getuid() and not base.stat().st_mode & 0o077)
    require(not any((p / '.git').exists() for p in (base, *base.parents)))
    for source in (app, TOOLS, data):
        if source is not None:
            require(base != source and base not in source.parents and source not in base.parents)
    signal.signal(signal.SIGTERM, interrupt)
    with tempfile.TemporaryDirectory(dir=base, prefix='recall-') as tmp:
        result = run(Path(tmp), app, data)
    print(json.dumps(result, separators=(',', ':'), allow_nan=False))


if __name__ == '__main__':
    try:
        main()
    except (Exception, KeyboardInterrupt):
        sys.exit('Replay refused or interrupted. Check isolated paths, trusted inputs, tool versions and invariants.')
