import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-write-order-'));
const previous = process.env.QQ_AGENT_DATA_DIR;
process.env.QQ_AGENT_DATA_DIR = root;
after(() => {
  if (previous == null) delete process.env.QQ_AGENT_DATA_DIR;
  else process.env.QQ_AGENT_DATA_DIR = previous;
  fs.rmSync(root, { recursive: true, force: true });
});
const { SessionRegistry, sessionFile } = await import('../src/core/sessions.js');

function gate() {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  return { entered, release };
}

// Stop the writer after the temporary file exists but before the generation check.
// The real filesystem and rename operation are used throughout.
async function withWrites(status, body) {
  const registry = new SessionRegistry(0, { persistIntervalMs: 2000 });
  const session = registry.create({ chatKey: 'group:1', trigger: 'message', status });
  const file = sessionFile(session.id);
  const gates = [gate(), gate()];
  const snapshots = [];
  const original = fs.promises.writeFile;
  fs.promises.writeFile = async function controlled(target, payload, ...args) {
    await original.call(this, target, payload, ...args);
    if (!String(target).startsWith(file + '.')) return;
    const barrier = gates[snapshots.length];
    snapshots.push(JSON.parse(payload).activity);
    if (barrier) {
      barrier.entered.resolve();
      await barrier.release.promise;
    }
  };
  const update = activity => {
    registry._lastPersistAt?.delete(session.id);
    registry.setActivity(session.id, activity);
  };
  try {
    update('first');
    await gates[0].entered.promise;
    await body({ registry, session, file, gates, snapshots, update });
  } finally {
    for (const barrier of gates) barrier.release.resolve();
    fs.promises.writeFile = original;
    await registry.drainWrites();
  }
  assert.deepEqual(registry.pendingWrites(), []);
  assert.equal(registry._writeStates.has(session.id), false);
  assert.equal(registry._lastPersistAt.has(session.id), false);
  assert.equal(fs.readdirSync(path.dirname(file)).some(name => name.endsWith('.tmp')), false);
}

test('drain follows the dirty successor while another session finishes independently', async () => {
  await withWrites('running', async ({ registry, session, file, gates, snapshots, update }) => {
    const first = registry.pendingWrites();
    assert.equal(first.length, 1);
    assert.equal(registry.discard(session.id), false);
    const other = registry.create({ chatKey: 'group:2' });
    registry.setActivity(other.id, 'independent');
    await Promise.all(registry.pendingWrites().filter(p => !first.includes(p)));
    assert.equal(JSON.parse(fs.readFileSync(sessionFile(other.id))).activity, 'independent');
    registry.finish(other.id, 'done');
    update('middle');
    update('latest');
    let drained = false;
    const draining = registry.drainWrites().then(() => { drained = true; });
    gates[0].release.resolve();
    await first[0];
    await gates[1].entered.promise;
    assert.equal(drained, false);
    assert.equal(registry.pendingWrites().length, 1);
    assert.deepEqual(snapshots, ['first', 'latest']);
    assert.equal(JSON.parse(fs.readFileSync(file)).activity, undefined);
    gates[1].release.resolve();
    await draining;
    assert.equal(JSON.parse(fs.readFileSync(file)).activity, 'latest');
    registry.finish(session.id, 'done');
  });
});

for (const status of ['running', 'waiting']) {
  for (const generation of [0, 1]) {
    test(status + ' closes during blocked write ' + (generation + 1), async () => {
      await withWrites(status, async ({ registry, session, file, gates, update, snapshots }) => {
        update('later');
        if (generation) {
          gates[0].release.resolve();
          await gates[1].entered.promise;
          update('never');
        }
        if (status === 'running') assert.equal(registry.finish(session.id, 'done'), session);
        else assert.equal(registry.discard(session.id), true);
        const verify = () => {
          assert.equal(registry.current.has(session.id), false);
          if (status === 'running') assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(session));
          else {
            assert.equal(fs.existsSync(file), false);
            assert.equal(registry.listSummaries().some(s => s.id === session.id), false);
          }
        };
        verify();
        gates[generation].release.resolve();
        await registry.drainWrites();
        verify();
        assert.equal(snapshots.length, generation + 1);
      });
    });
  }
}
