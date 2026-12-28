import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import test from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-archive-test-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.once('exit', () => fs.rmSync(root, { recursive: true, force: true }));
const { SessionRegistry, sessionFile } = await import('../src/core/sessions.js');
const { tryArchiveLock } = await import('../src/core/sessions-archive-lock.js');
const { MAX_ARCHIVE_BYTES } = await import('../src/core/sessions-archive-io.js');
const dir = path.join(root, 'sessions');
const old = Date.now() - 40 * 24 * 60 * 60 * 1000;
const pack = raw => zlib.gzipSync(raw);
const unpack = file => zlib.gunzipSync(fs.readFileSync(file));
const tempCount = () => fs.readdirSync(dir).filter(s => s.endsWith('.tmp')).length;
const data = (id, patch = {}) => Buffer.from(JSON.stringify({
  id, status: 'done', startedAt: old, endedAt: old, ...patch
}));
function reset() {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { mode: 0o700 });
  return new SessionRegistry();
}

function stage(id, patch = {}) {
  const file = sessionFile(id);
  const raw = data(id, patch);
  fs.writeFileSync(file, raw, { mode: 0o600 });
  fs.utimesSync(file, new Date(old), new Date(old));
  return { file, raw, gz: file + '.gz' };
}

async function patchFs(name, create, run) {
  const orig = fs[name];
  fs[name] = create(orig);
  try { return await run(); }
  finally { fs[name] = orig; }
}

test('only an exact gzip may replace the original, even on a later TTL or budget pass', async () => {
  const registry = reset();
  const cases = [
    row => pack(row.raw).subarray(0, -4),
    () => Buffer.from('corrupt'),
    () => pack(data('other')),
    row => pack(Buffer.concat([row.raw, Buffer.alloc(1024)])),
    row => pack(Buffer.from(row.raw.toString().replace('done', 'stop'))),
    row => pack(Buffer.concat([row.raw, Buffer.from(' ')]))
  ];
  const rejects = cases.map((make, n) => {
    const row = stage('reject' + n);
    const bytes = make(row);
    fs.writeFileSync(row.gz, bytes);
    return { ...row, bytes };
  });
  const matching = stage('valid');
  fs.writeFileSync(matching.gz, pack(matching.raw), { mode: 0o600 });
  const isolated = stage('unrelated');
  const result = await registry.compressSessions();
  assert.equal(result.compressed, 2);
  assert.equal(result.conflicts, cases.length);
  for (const { file, gz, raw } of [matching, isolated]) {
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(unpack(gz), raw);
    if (process.getuid) assert.equal(fs.statSync(gz).mode & 0o777, 0o600);
  }
  registry.maxTotalBytes = 1;
  registry.pruneSessions(1);
  const cold = new SessionRegistry();
  for (const { file, gz, raw, bytes } of rejects) {
    assert.deepEqual(fs.readFileSync(file), raw);
    assert.deepEqual(fs.readFileSync(gz), bytes);
    assert.equal(cold.get(JSON.parse(raw).id).status, 'done');
  }
});

for (const point of ['full', 'short', 'sync', 'link', 'directory', 'unlink', 'late-sync']) {
  test('archive retains verified bytes through fault at ' + point, async () => {
    const registry = reset();
    const { file, raw, gz } = stage('fault');
    const fail = () => { throw Object.assign(new Error('injected'), { code: point === 'full' ? 'ENOSPC' : 'EACCES' }); };
    const run = () => registry.compressSessions();
    let dirs = 0;
    let result;
    if (point === 'full' || point === 'short') {
      result = await patchFs('writeFileSync', orig => (fd, bytes, ...args) =>
        typeof fd !== 'number' ? orig(fd, bytes, ...args)
          : point === 'full' ? fail() : orig(fd, bytes.subarray(0, -2)), run);
    } else if (point === 'link') {
      result = await patchFs('linkSync', () => fail, run);
    } else if (point === 'unlink') {
      result = await patchFs('unlinkSync', orig => name => name === file ? fail() : orig(name), run);
    } else {
      result = await patchFs('fsyncSync', orig => fd => {
        if (fs.fstatSync(fd).isDirectory()) {
          dirs++;
          if ((point === 'directory' && dirs === 1) || (point === 'late-sync' && dirs === 2)) fail();
        } else if (point === 'sync') fail();
        orig(fd);
      }, run);
    }
    assert.equal(result.compressed, 0);
    assert.equal(result.failed, 1);
    assert.equal(tempCount(), 0);
    if (point !== 'late-sync') assert.deepEqual(fs.readFileSync(file), raw);
    if (fs.existsSync(gz)) assert.deepEqual(unpack(gz), raw);
    const next = new SessionRegistry();
    assert.equal(next.get('fault').status, 'done');
    await next.compressSessions();
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(unpack(gz), raw);
  });
}

test('cross-registry prune, concurrent compression and a changed source cannot race a commit', async () => {
  const a = reset();
  const { file, gz, raw } = stage('shared');
  const b = new SessionRegistry();
  const job = a.compressSessions();
  assert.equal(tryArchiveLock('shared'), null);
  const duplicate = b.compressSessions();
  assert.equal(b.pruneSessions(1).removed, 0);
  const replacement = Buffer.from(raw.toString().replace('done', 'stop'));
  fs.writeFileSync(file, replacement);
  fs.utimesSync(file, new Date(old), new Date(old));
  assert.equal((await duplicate).compressed, 0);
  assert.equal((await job).compressed, 0);
  assert.deepEqual(fs.readFileSync(file), replacement);
  assert.equal(fs.existsSync(gz), false);
  stage('shared');
  const retry = await Promise.all([a.compressSessions(), b.compressSessions()]);
  assert.equal(retry.reduce((n, r) => n + r.compressed, 0), 1);
  assert.deepEqual(unpack(gz), raw);
});

test('late conflicting target never overwritten or accepted', async () => {
  const registry = reset();
  const { file, gz, raw } = stage('late');
  const bytes = pack('earlier');
  const result = await patchFs('linkSync', orig => (tmp, target) => {
    fs.writeFileSync(target, bytes, { flag: 'wx' });
    return orig(tmp, target);
  }, () => registry.compressSessions());
  assert.equal(result.compressed, 0);
  assert.equal(tempCount(), 0);
  assert.deepEqual(fs.readFileSync(file), raw);
  assert.deepEqual(fs.readFileSync(gz), bytes);
});

test('no symlink, hard link, stale temp lookalike or path traversal targets', { skip: !process.getuid }, async () => {
  const registry = reset();
  const keep = path.join(root, 'outside');
  const bytes = pack(data('linked'));
  fs.writeFileSync(keep, bytes);
  const linked = stage('linked');
  fs.symlinkSync(keep, linked.gz);
  fs.linkSync(keep, sessionFile('hard'));
  fs.symlinkSync(keep, sessionFile('symlink'));
  fs.symlinkSync(keep, path.join(dir, 'fake.json.9.tmp'));
  fs.symlinkSync(keep, path.join(dir, 'fake.json.gz.9.' + '0'.repeat(24) + '.arc.tmp'));
  const unknown = path.join(dir, 'unknown.tmp');
  fs.writeFileSync(unknown, 'unknown');
  fs.utimesSync(unknown, new Date(old), new Date(old));
  const index = path.join(dir, '.sessions-index.jsonl');
  fs.rmSync(index, { force: true });
  fs.symlinkSync(keep, index);
  assert.equal((await registry.compressSessions()).compressed, 0);
  registry.maxTotalBytes = 1;
  assert.equal(registry.pruneSessions(1).removed, 0);
  const next = new SessionRegistry();
  for (const id of ['hard', 'symlink', '../outside', '.']) assert.equal(next.get(id), null);
  assert.equal(fs.lstatSync(index).isSymbolicLink(), true);
  assert.equal(tempCount(), 3);
  assert.deepEqual(fs.readFileSync(keep), bytes);
  assert.deepEqual(fs.readFileSync(linked.file), linked.raw);
});

test('oversized, malformed, nonterminal and wrong-ID sources excluded', async () => {
  const registry = reset();
  const invalid = [
    stage('oversize'), stage('waiting', { status: 'waiting' }), stage('active', { status: 'running' }),
    stage('spoof', { id: 'other' }), stage('broken')
  ];
  fs.truncateSync(invalid[0].file, MAX_ARCHIVE_BYTES + 1);
  fs.writeFileSync(invalid.at(-1).file, '{');
  for (const row of invalid) fs.utimesSync(row.file, new Date(old), new Date(old));
  assert.equal((await registry.compressSessions()).compressed, 0);
  for (const row of invalid) {
    assert.equal(fs.existsSync(row.file), true);
    assert.equal(fs.existsSync(row.gz), false);
  }
});

test('cold recovery skips running archives with a conflicting counterpart or pending settlement', async () => {
  reset();
  const queue = path.join(root, '.usage-pending');
  fs.mkdirSync(queue, { recursive: true, mode: 0o700 });
  const receipts = [];
  try {
    const pending = stage('pending', { status: 'running' });
    const terminal = stage('unsettled');
    for (const id of ['pending', 'unsettled']) {
      const receipt = path.join(queue, id + '.json');
      fs.writeFileSync(receipt, '{}', { mode: 0o600 });
      receipts.push(receipt);
    }
    const different = stage('different', { status: 'running' });
    const other = pack(data('different'));
    fs.writeFileSync(different.gz, other);
    const corrupt = stage('damaged', { status: 'running' });
    fs.writeFileSync(corrupt.gz, 'broken');
    const keep = [pending, terminal, different, corrupt];
    if (process.getuid) {
      const linked = stage('linked-running', { status: 'running' });
      fs.symlinkSync(different.gz, linked.gz);
      keep.push(linked);
    }
    const registry = new SessionRegistry();
    assert.equal((await registry.compressSessions()).compressed, 0);
    registry.maxTotalBytes = 1;
    assert.equal(registry.pruneSessions(1).removed, 0);
    for (const { file, raw } of keep) assert.deepEqual(fs.readFileSync(file), raw);
    assert.deepEqual(fs.readFileSync(different.gz), other);
    assert.equal(fs.readFileSync(corrupt.gz, 'utf8'), 'broken');
    if (process.getuid) assert.equal(fs.lstatSync(keep.at(-1).gz).isSymbolicLink(), true);
  } finally {
    for (const receipt of receipts) fs.unlinkSync(receipt);
  }
});
