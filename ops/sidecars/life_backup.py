"""Preserve the optional life simulator's durable state in verified backups."""
import hashlib
import json
import math
import os
from pathlib import Path
import stat

STATE = 'life-data/state.json'
_MAX_BYTES = 2 * 1024 * 1024


def _validate(blob):
    if not blob or len(blob) > _MAX_BYTES:
        raise ValueError('Life state size is invalid')
    obj = json.loads(blob)
    if (not isinstance(obj, dict) or obj.get('version') != 1
            or obj.get('activity') not in ('sleep', 'desk', 'rest')
            or not isinstance(obj.get('events'), list)):
        raise ValueError('Life state schema is invalid')
    for field in ('energy', 'hunger', 'cleanliness', 'mood', 'startedAt', 'endsAt', 'updatedAt'):
        value = obj.get(field)
        if type(value) not in (int, float) or not math.isfinite(value):
            raise ValueError('Life state contains an invalid number')
    if obj['endsAt'] < obj['startedAt']:
        raise ValueError('Life state timestamps are invalid')


def capture_life_state(root: Path, out: Path, record):
    # State is replaced atomically by the simulator. Open a single inode, then
    # validate and save precisely those bytes. No browser cookie, temporary
    # files, broken state or derived context are included.
    folder = root / 'life-data'
    try:
        directory = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except FileNotFoundError:
        return None  # optional service was never provisioned
    try:
        fd = os.open('state.json', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        with os.fdopen(fd, 'rb') as handle:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                raise ValueError('Life state must be a regular file')
            blob = handle.read(_MAX_BYTES + 1)
    finally:
        os.close(directory)
    _validate(blob)
    target = out / STATE
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with target.open('xb') as handle:
        os.fchmod(handle.fileno(), 0o600)
        handle.write(blob)
    record(target, STATE)
    return hashlib.sha256(blob).digest()


def verify_life_member(archive, name, expected):
    if expected is None:
        return
    candidates = [m for m in archive.getmembers() if m.name == name + '/' + STATE]
    if len(candidates) != 1:
        raise ValueError('Expected a single life state in the archive')
    member = candidates[0]
    if not member.isfile() or member.mode & 0o077 or member.size > _MAX_BYTES:
        raise ValueError('Unexpected life state archive member')
    with archive.extractfile(member) as stream:
        blob = stream.read(_MAX_BYTES + 1)
    if hashlib.sha256(blob).digest() != expected:
        raise ValueError('Life state archive mismatch')
    _validate(blob)
