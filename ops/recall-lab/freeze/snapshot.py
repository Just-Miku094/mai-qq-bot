"""Create a private, consistent SQLite evaluation snapshot. Python 3.9+, stdlib only."""
import os
import sqlite3
import sys
from contextlib import ExitStack, closing
from pathlib import Path


def check(ok):
    if not ok:
        raise ValueError("invariant failed")


def snapshot(source, output):
    check(output.is_dir() and output.stat().st_uid == os.getuid())
    check(output.stat().st_mode & 0o077 == 0 and output != source)
    check(output not in source.parents and source not in output.parents)
    paths = [source / 'messages.sqlite', source / 'living-memory/living-memory.sqlite']
    policy = [source / 'config.json', source / 'history-exclusions.json']
    for p in paths + policy:
        check(p.resolve() == p and p.is_file())
    written = []
    try:
        with ExitStack() as stack:
            # Keep the read snapshots pinned together. data_version must not
            # advance on either connection while the snapshots are acquired.
            readers = [stack.enter_context(closing(sqlite3.connect(
                p.as_uri() + '?mode=ro', uri=True, timeout=2))) for p in paths]
            for db in readers:
                db.execute('PRAGMA query_only=ON')
                check(db.execute('PRAGMA query_only').fetchone() == (1,))

            def versions():
                return [db.execute("PRAGMA data_version").fetchone() for db in readers]
            prior = versions()
            policies = [p.read_bytes() for p in policy]
            for db in readers:
                db.execute('BEGIN')
                db.execute('SELECT count(*) FROM sqlite_schema').fetchone()
            for db, p in zip(readers, paths):
                dest = output / p.name
                with dest.open('xb'):
                    written.append(dest)
                with closing(sqlite3.connect(dest)) as dst:
                    db.backup(dst, pages=512)
                    check(dst.execute("PRAGMA quick_check").fetchall() == [('ok',)])
                    # Immutable read-only consumers never need WAL sidecars.
                    check(dst.execute("PRAGMA journal_mode=DELETE").fetchone() == ('delete',))
                    check(db.total_changes == 0)
            for db in readers:
                db.rollback()
            check(prior == versions() and policies == [p.read_bytes() for p in policy])
            for f in written:
                f.chmod(0o600)
                check(f.is_file() and f.stat().st_nlink == 1 and f.stat().st_mode & 0o077 == 0)
                check(not list(output.glob(f.name + '-*')))
    except BaseException:
        for f in written:
            if f.is_file() and f.stat().st_nlink == 1 and not f.is_symlink():
                f.unlink()
        raise


if __name__ == '__main__':
    os.umask(0o077)
    try:
        check(len(sys.argv) == 3)
        src, out = map(Path, sys.argv[1:])
        check(src.resolve() == src and out.resolve() == out)
        snapshot(src, out)
    except Exception:
        sys.exit('Snapshot refused. Require stable read-only sources and a separate private destination.')
    print('Snapshot complete. Two stable read transactions, quick checks passed, no source writes.')
