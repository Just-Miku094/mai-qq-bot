#!/usr/bin/env python3
"""Consistent compressed QQ agent backup (SQLite .backup() + ops + life-sim + systemd + git meta + restore drill)."""
from contextlib import closing
from pathlib import Path
import hashlib
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import time

from life_backup import capture_life_state, verify_life_member

ROOT = Path('/mnt/data/qq-agent')
BACKUPS = ROOT / 'backups'
BACKUPS.mkdir(parents=True, exist_ok=True)
os.chmod(BACKUPS, 0o700)

STAMP = 'verified-' + time.strftime('%Y%m%d-%H%M%S')
KEEP_VERIFIED = 5
LIFE_SIM_SKIP_PREFIXES = ('public.before-', 'server.before-', 'simulation.before-')

manifest = []
skipped_unreadable = []


def record(dst: Path, rel_label: str):
    os.chmod(dst, 0o600)
    h = hashlib.sha256()
    with dst.open('rb') as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b''):
            h.update(chunk)
    manifest.append({'path': rel_label, 'sha256': h.hexdigest()})


with tempfile.TemporaryDirectory(prefix='qq-backup-stage-', dir=str(BACKUPS)) as stage_raw:
    os.chmod(stage_raw, 0o700)
    OUT = Path(stage_raw) / STAMP
    OUT.mkdir(parents=True, exist_ok=True)
    os.chmod(OUT, 0o700)

    # 1. Backup data/ (SQLite via online .backup() + PRAGMA quick_check)
    data_root = ROOT / 'data'
    for p in sorted(data_root.rglob('*')):
        if not p.is_file() or p.name.endswith(('-wal', '-shm')):
            continue
        rel = p.relative_to(data_root)
        dst = OUT / 'data' / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        if p.suffix == '.sqlite':
            with closing(sqlite3.connect(f'file:{p}?mode=ro', uri=True)) as src, closing(sqlite3.connect(str(dst))) as d:
                src.backup(d)
                assert d.execute('PRAGMA quick_check').fetchone()[0] == 'ok'
        else:
            try:
                shutil.copy2(p, dst)
            except PermissionError as exc:
                # Root-owned legacy .bak* files may be unreadable by user service; log visibly rather than silently hiding
                if rel.name == 'config.json':
                    raise
                skipped_unreadable.append(f'data/{rel}: {exc}')
                print(f'[backup] WARNING skipped unreadable file data/{rel}: {exc}', file=sys.stderr)
                continue
        record(dst, 'data/' + str(rel))

    assert (OUT / 'data/config.json').exists(), 'live data/config.json missing'

    # 2. Backup ops/ excluding heavy archive/, __pycache__/, .git/
    ops_root = ROOT / 'ops'
    if ops_root.exists():
        for p in sorted(ops_root.rglob('*')):
            if not p.is_file():
                continue
            rel = p.relative_to(ops_root)
            parts = set(rel.parts)
            if parts & {'archive', '__pycache__', '.git'}:
                continue
            if p.name in {'agy-reload-pending'} or p.name.endswith('.pending'):
                continue
            dst = OUT / 'ops' / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(p, dst)
            record(dst, 'ops/' + str(rel))

    # 3. Backup life-sim/ excluding node_modules, .git, large static public/models, and *.before-* leftovers
    sim_root = ROOT / 'life-sim'
    if sim_root.exists():
        for p in sorted(sim_root.rglob('*')):
            if not p.is_file():
                continue
            rel = p.relative_to(sim_root)
            parts = set(rel.parts)
            if parts & {'node_modules', '.git'}:
                continue
            if any(part.startswith(LIFE_SIM_SKIP_PREFIXES) for part in rel.parts):
                continue
            if len(rel.parts) >= 2 and rel.parts[0] == 'public' and rel.parts[1] == 'models':
                continue
            dst = OUT / 'life-sim' / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(p, dst)
            record(dst, 'life-sim/' + str(rel))

    life_digest = capture_life_state(ROOT, OUT, record)

    # 4. Systemd user units snapshot
    systemd_dir = Path.home() / '.config/systemd/user'
    if systemd_dir.exists():
        shutil.copytree(systemd_dir, OUT / 'systemd-user', symlinks=True)

    # 5. App git metadata (if initialized)
    app_dir = ROOT / 'app'
    git_meta = {}
    if (app_dir / '.git').exists():
        for key, cmd in [
            ('head', ['git', '-C', str(app_dir), 'rev-parse', 'HEAD']),
            ('branch', ['git', '-C', str(app_dir), 'rev-parse', '--abbrev-ref', 'HEAD']),
            ('status', ['git', '-C', str(app_dir), 'status', '--short']),
        ]:
            r = subprocess.run(cmd, capture_output=True, text=True)
            git_meta[key] = r.stdout.strip()
    (OUT / 'app-git-meta.json').write_text(json.dumps(git_meta, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    (OUT / 'manifest.json').write_text(
        json.dumps({'files': manifest, 'skippedUnreadable': skipped_unreadable}, ensure_ascii=False, indent=2) + '\n',
        encoding='utf-8',
    )

    # 6. Temporary SQLite restoration drill
    with tempfile.TemporaryDirectory(prefix='qq-restore-drill-') as tmp:
        for p in (OUT / 'data').rglob('*.sqlite'):
            restored = Path(tmp) / p.name
            shutil.copy2(p, restored)
            with closing(sqlite3.connect(str(restored))) as c:
                assert c.execute('PRAGMA quick_check').fetchone()[0] == 'ok'

    # 7. Atomically pack into compressed 0600 tar.gz and verify archive readability
    archive_tmp = BACKUPS / f'.{STAMP}.tar.gz.tmp'
    archive_final = BACKUPS / f'{STAMP}.tar.gz'
    try:
        with tarfile.open(archive_tmp, 'w:gz', compresslevel=6) as tf:
            tf.add(OUT, arcname=STAMP)
        os.chmod(archive_tmp, 0o600)
        with tarfile.open(archive_tmp, 'r:gz') as tf:
            names = tf.getnames()
            verify_life_member(tf, STAMP, life_digest)
            assert f'{STAMP}/manifest.json' in names and f'{STAMP}/data/config.json' in names
        os.replace(archive_tmp, archive_final)
        os.chmod(archive_final, 0o600)
    except Exception:
        if archive_tmp.exists():
            archive_tmp.unlink()
        raise

print('BACKUP', archive_final, 'SIZE_MB', round(archive_final.stat().st_size / (1024 * 1024), 2), 'FILES', len(manifest), 'SQLITE_RESTORE_DRILL_PASS')

# 8. Keep newest KEEP_VERIFIED successful verified-* snapshots (tar.gz or legacy dirs); preserve manual snapshots
def is_valid_verified(p: Path) -> bool:
    if p.is_file() and p.name.endswith('.tar.gz') and p.stat().st_size > 1024:
        return True
    if p.is_dir() and (p / 'manifest.json').is_file():
        return True
    return False

valid = sorted(
    [p for p in BACKUPS.glob('verified-*') if is_valid_verified(p)],
    key=lambda p: p.name.removesuffix('.tar.gz'),
    reverse=True,
)
for stale in valid[KEEP_VERIFIED:]:
    if stale.is_dir():
        shutil.rmtree(stale)
    else:
        stale.unlink()
print(f'RETENTION successful verified snapshots <={KEEP_VERIFIED}; manual snapshots untouched')
