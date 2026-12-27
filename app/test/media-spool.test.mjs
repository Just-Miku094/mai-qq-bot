import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { mediaInputParent, startMediaWorkspace, stopMediaWorkspace } from '../src/core/media-workspace.js';
import { withMediaSpool, mediaSpoolStats, isSpoolInput, mediaPrefix, readSpoolBuffer } from '../src/core/media-spool.js';
import { withMediaInput } from '../src/tools/media-process.js';
import { mediaBudgetStats, withMediaBudget } from '../src/core/media-budget.js';

const MiB = 1024 * 1024;
const floor = 512 * MiB;
const low = error => error.mediaReason === 'disk_space';
const input = error => error.mediaReason === 'input';
const capacity = bytes => ({ bsize: 1n, bavail: BigInt(bytes) });

function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spool-test-')));
  t.after(() => {
    stopMediaWorkspace();
    fs.rmSync(dir, { force: true, recursive: true });
    assert.equal(mediaSpoolStats().active, 0);
    assert.equal(mediaSpoolStats().reservedBytes, 0);
  });
  assert.equal(startMediaWorkspace(dir).active, true);
  const parent = mediaInputParent();
  assert.equal(path.dirname(parent), path.join(dir, '.media-workspace'));
  return () => assert.deepEqual(fs.readdirSync(parent), ['.owner.json']);
}

test('streamed inputs expire, preserve JPEG header edges and never write the same source twice', async t => {
  const idle = fixture(t);
  const before = mediaSpoolStats();
  let expired;
  const source = Buffer.alloc(2 * MiB + 45, 12);
  source[MiB + 7] = 34;
  source[source.length - 1] = 91;
  await withMediaSpool({ kind: 'video' }, async create => {
    const sink = create({ length: null });
    for (let at = 0; at < source.length; at += 32767) await sink.write(source.subarray(at, at + 32767));
    const file = expired = await sink.finish();
    assert.equal(file.length, source.length);
    assert.deepEqual(mediaPrefix(file), source.subarray(0, MiB + 16));
    assert.deepEqual(await readSpoolBuffer(file), source);
    assert(!isSpoolInput({ ...file }));
    assert.deepEqual(Object.keys(file), ['length']);
    await assert.rejects(readSpoolBuffer(file, null, 128), input);
    const first = await withMediaInput(file, null, name => {
      assert.equal(path.dirname(path.dirname(name)), mediaInputParent());
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(name).mode & 0o777, 0o600);
        assert.equal(fs.statSync(path.dirname(name)).mode & 0o777, 0o700);
      }
      assert.deepEqual(fs.readFileSync(name), source);
      return name;
    });
    await withMediaInput(file, null, name => assert.equal(name, first));
    await assert.rejects(withMediaInput({ ...file, path: first }, null, () => assert.fail()), input);
    await assert.rejects(sink.write(Buffer.of(1)), input);
    await assert.rejects(sink.finish(), input);
    assert.throws(() => create({ length: null }), input);
  });
  assert.equal(isSpoolInput(expired), false);
  await assert.rejects(withMediaInput(expired, null, () => assert.fail()), input);
  assert.throws(() => mediaPrefix(expired), input);
  const after = mediaSpoolStats();
  assert.equal(after.streamed - before.streamed, 1);
  assert.equal(after.streamedBytes - before.streamedBytes, source.length);
  assert.equal(after.writtenBytes - before.writtenBytes, source.length);
  assert(Object.values(after).every(x => Number.isSafeInteger(x) && x >= 0));
  idle();
});

test('small stills stay in memory, split GIF headers and large unknown images spill only once', async t => {
  const idle = fixture(t);
  const cases = [
    ['image', 'image/png', [Buffer.of(1, 2), Buffer.of(3)], false],
    ['image', '', [Buffer.from('G'), Buffer.from('IF89a')], true],
    ['image', 'image/gif', [Buffer.of(1)], true],
    ['image', '', [Buffer.alloc(MiB, 1), Buffer.alloc(32, 2)], true],
    ['large-image', '', [Buffer.of(1)], true]
  ];
  for (const [kind, contentType, blocks, spill] of cases) {
    const before = mediaSpoolStats();
    await withMediaSpool({ kind }, async create => {
      const sink = create({ length: null, contentType });
      for (const block of blocks) await sink.write(block);
      const value = await sink.finish();
      assert.equal(isSpoolInput(value), spill);
      assert.deepEqual(await readSpoolBuffer(value), Buffer.concat(blocks));
      assert.equal(mediaSpoolStats().writtenBytes - before.writtenBytes, spill ? value.length : 0);
    });
    idle();
  }
});

test('low-space rejection happens before scratch creation and does not poison subsequent work', async t => {
  const idle = fixture(t);
  const before = mediaSpoolStats();
  const prior = mediaBudgetStats().failures.disk_space;
  const parent = mediaInputParent();
  const fake = t.mock.method(fs.promises, 'statfs', async dir => {
    assert.equal(dir, parent);
    return capacity(floor);
  });
  const fail = () => assert.fail('low-space admission');
  await assert.rejects(withMediaBudget({ bytes: 16 }, () => withMediaInput(Buffer.alloc(16), null, fail)), low);
  await assert.rejects(withMediaSpool({ kind: 'video' }, create => create({ length: 10 }).write(Buffer.of(1))), low);
  idle();
  assert.equal(mediaSpoolStats().lowSpace - before.lowSpace, 2);
  assert.equal(mediaSpoolStats().writtenBytes, before.writtenBytes);
  assert.equal(mediaBudgetStats().failures.disk_space - prior, 1);
  fake.mock.restore();
  await withMediaInput(Buffer.of(1), null, name => assert(fs.existsSync(name)));
  idle();
});

test('parallel disk reservations admit one exact fit without overcommitting the floor', async t => {
  const idle = fixture(t);
  const declared = 3 * MiB;
  t.mock.method(fs.promises, 'statfs', async () => capacity(floor + declared));
  const before = mediaSpoolStats();
  await withMediaSpool({ kind: 'video' }, async create => {
    const sink = create({ length: declared });
    await sink.write(Buffer.of(1));
    assert.equal(mediaSpoolStats().reservedBytes, declared);
    await assert.rejects(withMediaSpool({ kind: 'video' }, next =>
      next({ length: null }).write(Buffer.alloc(1))), low);
    assert.equal(mediaSpoolStats().reservedBytes, declared);
    await sink.abort();
    await sink.abort();
    await assert.rejects(sink.finish(), input);
  });
  assert.equal(mediaSpoolStats().failed - before.failed, 2);
  assert.equal(mediaSpoolStats().lowSpace - before.lowSpace, 1);
  idle();
});

test('space is rechecked on growth and during a declared stream, without filling the host', async t => {
  const idle = fixture(t);
  for (const length of [null, 2 * MiB]) {
    const before = mediaSpoolStats();
    let calls = 0;
    const mock = t.mock.method(fs.promises, 'statfs', async () => capacity(floor + (calls++ ? 0 : 2 * MiB)));
    await assert.rejects(withMediaSpool({ kind: 'video' }, async create => {
      const sink = create({ length });
      await sink.write(Buffer.alloc(MiB));
      await sink.write(Buffer.of(2));
    }), low);
    assert.equal(mediaSpoolStats().writtenBytes - before.writtenBytes, MiB);
    assert.equal(mediaSpoolStats().lowSpace - before.lowSpace, 1);
    mock.mock.restore();
    idle();
  }
});

test('statfs failure and real write error codes are fail-closed and anonymous', async t => {
  const idle = fixture(t);
  const old = mediaSpoolStats();
  const fail = () => assert.fail('disk was not available');
  const probe = t.mock.method(fs.promises, 'statfs', async () => { throw new Error('private-canary'); });
  await assert.rejects(withMediaInput(Buffer.of(1), null, fail), low);
  probe.mock.restore();
  const open = fs.promises.open;
  for (const code of ['ENOSPC', 'EDQUOT']) {
    const mock = t.mock.method(fs.promises, 'open', async (...args) => {
      const fd = await open(...args);
      fd.write = async () => { throw Object.assign(new Error('private-canary'), { code }); };
      return fd;
    });
    await assert.rejects(withMediaInput(Buffer.of(1), null, fail), error => low(error) && !error.message.includes('private-canary'));
    mock.mock.restore();
    idle();
  }
  assert.equal(mediaSpoolStats().lowSpace - old.lowSpace, 3);
  assert.equal(mediaSpoolStats().writtenBytes, old.writtenBytes);
});

test('partial writes resume at the precise offset and abort waits for an in-flight block', async t => {
  const idle = fixture(t);
  const open = fs.promises.open;
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  let calls = 0;
  t.mock.method(fs.promises, 'open', async (...args) => {
    const fd = await open(...args);
    const write = fd.write.bind(fd);
    fd.write = async (data, offset, bytes) => {
      assert(bytes <= 64 * 1024);
      if (++calls === 2) { entered.resolve(); await gate.promise; }
      return write(data, offset, Math.min(7, bytes));
    };
    return fd;
  });
  const c = new AbortController();
  const before = mediaSpoolStats();
  await withMediaSpool({ kind: 'video' }, async create => {
    const sink = create({ length: null });
    const block = Buffer.from('streaming-test');
    const promise = sink.write(block);
    await entered.promise;
    const done = sink.abort();
    gate.resolve();
    await Promise.all([done, promise]);
    assert.equal(mediaSpoolStats().writtenBytes - before.writtenBytes, block.length);
    idle();
  });
  const block = Buffer.from('write-test-cancel');
  await withMediaInput(block, c.signal, name => assert.deepEqual(fs.readFileSync(name), block));
  await assert.rejects(withMediaSpool({ kind: 'video', signal: c.signal }, async create => {
    const sink = create({ length: null });
    await sink.write(block);
    c.abort();
    await sink.write(block);
  }), { name: 'AbortError' });
  idle();
});

test('short and long bodies never escape spool ownership, even on a failed consumer', async t => {
  const idle = fixture(t);
  for (const length of [2, 5]) {
    await assert.rejects(withMediaSpool({ kind: 'video' }, async create => {
      const sink = create({ length });
      await sink.write(Buffer.of(1));
      await sink.write(Buffer.of(2, 3));
      await sink.finish();
    }), input);
    idle();
  }
  await assert.rejects(withMediaSpool({ kind: 'image' }, async create => {
    const sink = create({ length: 3, contentType: 'image/gif' });
    await sink.write(Buffer.from('GIF'));
    const v = await sink.finish();
    await withMediaInput(v, null, () => { throw new Error('mock codec failure'); });
  }), /mock codec failure/);
  idle();
});

test('a link to the same inode cannot stand in for the owned scratch directory or input', async t => {
  if (process.platform === 'win32') return;
  const idle = fixture(t);
  await withMediaSpool({ kind: 'video' }, async create => {
    const sink = create({ length: 4 });
    await sink.write(Buffer.from('test'));
    const v = await sink.finish();
    const file = await withMediaInput(v, null, name => name);
    const scratch = path.dirname(file);
    const moved = scratch + '-moved';
    const fail = () => assert.fail('an alias was accepted');
    fs.renameSync(scratch, moved);
    fs.symlinkSync(moved, scratch);
    try {
      await assert.rejects(withMediaInput(v, null, fail), /unsafe media workspace/);
      await assert.rejects(readSpoolBuffer(v), /unsafe media workspace/);
    } finally {
      fs.unlinkSync(scratch);
      fs.renameSync(moved, scratch);
    }
    const alias = file + '-link';
    fs.linkSync(file, alias);
    try {
      await assert.rejects(withMediaInput(v, null, fail), /unsafe media workspace/);
      await assert.rejects(readSpoolBuffer(v), /unsafe media workspace/);
    } finally { fs.unlinkSync(alias); }
    assert.equal((await readSpoolBuffer(v)).toString(), 'test');
  });
  idle();
});

test('materialization above the inline image limit requires an explicit bounded cap', async t => {
  const idle = fixture(t);
  const length = 12 * MiB + 1;
  await withMediaSpool({ kind: 'video' }, async create => {
    const sink = create({ length });
    const block = Buffer.alloc(MiB, 123);
    for (let i = 0; i < 12; ++i) await sink.write(block);
    await sink.write(Buffer.of(7));
    const value = await sink.finish();
    await assert.rejects(readSpoolBuffer(value), input);
    await assert.rejects(readSpoolBuffer(value, null, 65 * MiB), input);
    const restored = await readSpoolBuffer(value, null, length);
    assert.equal(restored.length, length);
    assert.equal(restored[0], 123);
    assert.equal(restored.at(-1), 7);
  });
  idle();
});
