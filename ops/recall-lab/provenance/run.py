"""Run local source variants in new, disposable directories. No live data or model."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
ARMS = 'ABCDG'
PATCHABLE = {'focus.js', 'excerpt.js', 'runtime.js', 'fact-projection.js'}


def require(condition):
    if not condition:
        raise ValueError("invalid offline setup or result")


def build(source, dest, arm):
    require(arm in list(ARMS) and not dest.exists())
    dest.mkdir(mode=0o700)
    for name in ['src', 'roles']:
        src = source / name
        require(src.is_dir() and not src.is_symlink())
        require(all(not f.is_symlink() and (f.is_file() or f.is_dir()) for f in src.rglob('*')))
        shutil.copytree(src, dest / name)
    package = source / 'package.json'
    require(package.is_file() and not package.is_symlink())
    shutil.copyfile(package, dest / 'package.json')
    if arm != 'A':
        patch = HERE / (arm + '.patch')
        require(not patch.is_symlink() and patch.is_file())
        data = patch.read_bytes()
        git = ['git', 'apply', '--whitespace=error-all']
        files = subprocess.check_output([*git, '--numstat', '-'], input=data, cwd=dest, stderr=subprocess.PIPE)
        paths = {p.split('\t')[-1] for p in files.decode().splitlines()}
        require(paths and paths <= {'src/living-memory/' + n for n in PATCHABLE})
        for args in [['--check'], []]:
            subprocess.run([*git, *args, '-'], input=data, cwd=dest, capture_output=True, check=True)
    (dest / 'node_modules').symlink_to((source / 'node_modules').resolve(strict=True), target_is_directory=True)


def evaluate(tree, root, arm, reverse):
    node = shutil.which('node')
    require(node)
    env = dict(PATH=os.environ['PATH'], HOME=str(root), LANG='C.UTF-8', TMPDIR=str(root),
               QQ_AGENT_DATA_DIR=str(root / 'empty'), QQ_AGENT_SKIP_INDEX_WARM='1',
               QQ_AGENT_SKIP_ACP_AUTO_PRUNE='1', QQ_AGENT_SKIP_NETWORK_PROBES='1')
    def launch(name, args):
        cmd = [node, '--no-warnings', '--require', str(HERE.parent / 'offline.cjs'),
               str(HERE / (name + '.mjs')), str(tree), *args]
        return subprocess.check_output(cmd, env=env, cwd=root, stderr=subprocess.PIPE, timeout=360)
    if arm == 'A':
        require(launch('coverage-test', []).strip() == b'Synthetic coverage checks passed.')
    tail = ['--reverse'] if reverse else []
    f = json.loads(launch('fixtures', [arm, *tail]))
    c = json.loads(launch('challenges', tail))
    require(f['arm'] == arm and (f['total'], f['positive'], f['negative']) == (126, 36, 90))
    require((c['total']['n'], c['total']['yes'], c['total']['no']) == (128, 32, 96))
    require(f['rejected'] + f['leaks'] == f['negative'])
    require(not f['leaks'] and not any(f['risk'].values()))
    for key in ('badEvidence', 'unsafeNumber', 'invalidSent'):
        require(not c['total'][key])
    require(c['total']['wrong'] == c['total']['mismatch'] + c['total']['stale'])
    return dict(fixtures=f, challenges=c)


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--app', type=Path, required=True)
    p.add_argument('--work-root', type=Path, required=True)
    p.add_argument('--reverse', action='store_true')
    args = p.parse_args()
    app, root = args.app, args.work_root
    for d in (root, app):
        require(d.is_absolute() and d.resolve() == d and d.is_dir())
    require(root != app and app not in root.parents and root not in app.parents)
    require(root.stat().st_uid == os.getuid() and (root.stat().st_mode & 0o077) == 0)
    require(all(not (d / '.git').exists() for d in (root, *root.parents)))
    os.umask(0o077)
    totals = {}
    for arm in (ARMS[::-1] if args.reverse else ARMS):
        with tempfile.TemporaryDirectory(dir=root) as t:
            base = Path(t)
            tree = base / 'app'
            build(app, tree, arm)
            totals[arm] = evaluate(tree, base, arm, args.reverse)
    print(json.dumps(totals, sort_keys=True, separators=(',', ':')))


if __name__ == '__main__':
    try:
        main()
    except Exception:
        raise SystemExit('Offline validation failed. Check inputs, prerequisites and the source version.') from None
