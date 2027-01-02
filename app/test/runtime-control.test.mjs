import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'control-fake-'));
process.env.QQ_AGENT_DATA_DIR = dir;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
const file = path.join(dir, 'config.json');
const history = path.join(dir, 'history-exclusions.json');
const marker = path.join(dir, '.runtime-transition.json');
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const { getConfig, getConfigGeneration, updateConfig, reloadConfig } = await import('../src/core/config.js');
const { ChatStore } = await import('../src/core/store.js');
const { Orchestrator } = await import('../src/core/orchestrator.js');
const { registerChatRoutes } = await import('../src/console/routes/chats.js');
const { registerSessionRoutes } = await import('../src/console/routes/sessions.js');
const { registerStatusRoutes } = await import('../src/console/routes/status.js');
const { deviceGuard } = await import('../src/console/config/device-guard.js');
const { runtimeStatus } = await import('../src/console/runtime-control.js');
const { getRuntimeRecovery } = await import('../src/core/runtime-transition.js');
const { historyExcludesOneBotEvent } = await import('../src/core/history-exclusions.js');

const sentinel = 'private-only-content';
const pause = 'POST/api/pause';
const late = 'DELETE/api/pause';
const change = 'POST/api/runtime';
const preview = 'POST/api/runtime/preview';
const commit = 'POST/api/runtime/commit';
const modes = ['resume', 'resume-skip', 'activate', 'activate-skip'];
const none = { pending: 0, deferred: 0 };
const openWindow = () => fs.writeFileSync(history,
  JSON.stringify({ version: 1, intervals: [{ afterExclusiveMs: Date.now() - 90_000, throughInclusiveMs: null }] }));
const status = h => runtimeStatus(h.router, h.runner, getConfig());
const disk = () => JSON.parse(fs.readFileSync(file)).runtime;

function harness(t, { mode = 'observe', paused = true } = {}) {
  getConfig();
  updateConfig({ runtime: { mode, paused } });
  const store = new ChatStore(0, { dataDir: fs.mkdtempSync(path.join(dir, 'queue-')) });
  t.after(() => store.close());
  const events = [];
  const handlers = new Map();
  const router = { add(m, p, fn) { handlers.set(m + p, fn); } };
  const emit = name => events.push(name);
  const runner = Object.assign(Object.create(Orchestrator.prototype), {
    controllers: new Map(), paused, wakeQueue: { drain() { emit('cancel'); return []; } }, emit,
    drainBacklogAfterResume() { emit('drain'); },
    statusSummary() { return { mode: getConfig().runtime.mode, paused: this.paused }; }
  });
  const deps = {
    getConfig, store, orchestrator: runner, sender: {}, onebot: {}, effects: { stats: () => ({}) },
    sessions: { todayUsage: () => ({}), storageStats: () => ({}) }, incidentPilotStatus: () => ({}),
    uiDir: dir, version: 'fixture', getConfigConflict: () => null, buildUsageBreakdown: () => ({}),
    buildUsageStats: () => ({ totals: {} }), isStopping: () => false,
    groupDigest: { reconfigure: () => emit('digest') }, adminBriefing: { reconfigure: () => emit('brief') },
    emit, log: {}, buildSessionView: () => ({}), getIncidentPilot: () => null,
    getSlangPilot: () => ({ resumeQueued: () => emit('research'), abortResearch: () => emit('abort') }),
    updateConfig(patch, opts) {
      assert.deepEqual(opts, { protectedWrite: true, runtimeOnly: true });
      events.push('install');
      return updateConfig(patch, opts);
    },
    json: (res, code, body) => {
      if (res.lost) throw new Error('lost response');
      return { code, body };
    },
    readBody: req => req.body
  };
  registerChatRoutes(router, deps);
  registerSessionRoutes(router, deps);
  registerStatusRoutes(router, deps);
  const call = (route, body, req = {}, res = {}) => handlers.get(route)({ body, ...req }, res);
  let mid = 0;
  const append = (key = 'group:404', deferred = false) => {
    const { id } = store.appendIncoming(key, {
      mid: ++mid, ts: Date.now(), senderId: '654321', senderName: 'fixture', text: sentinel, media: []
    }, { deferred });
    const read = () => store.db.prepare('SELECT state FROM messages WHERE chat_key=? AND id=?').get(key, id).state;
    return Object.assign(read, { key, id });
  };
  return { call, runner, store, append, events, router, guard: deviceGuard(router, deps) };
}

async function intent(h, action, version = status(h).version) {
  const body = { version, action };
  const skip = action.endsWith('-skip');
  if (skip) {
    const result = await h.call(preview, { action, version });
    assert.equal(result.code, 200);
    assert.deepEqual(Object.keys(result.body).sort(), ['action', 'deferred', 'ok', 'pending', 'ticket']);
    body.ticket = result.body.ticket;
  }
  if (action.startsWith('activate')) Object.assign(body, { mode: 'active', confirmExclusive: true, skipBacklog: skip });
  if (action === 'resume') body.paused = false;
  return body;
}

function unchanged(h) {
  return [getConfigGeneration(), fs.readFileSync(file, 'utf8'), fs.existsSync(marker),
    fs.existsSync(history) && fs.readFileSync(history, 'utf8'), h.runner.paused, h.events.slice(),
    h.store.db.prepare('SELECT chat_key,id,state FROM messages ORDER BY rowid').all()];
}

async function denied(h, route, body, code) {
  const before = unchanged(h);
  const r = await h.call(route, body);
  assert.equal(r.code, code);
  assert.equal(r.body.ok, false);
  assert.deepEqual(unchanged(h), before);
  assert.doesNotMatch(JSON.stringify(r), /private-only|654321|group:404|\\.json|fixture|SQLITE/i);
}

for (const action of modes) {
  test('runtime control commits exactly once and keeps both axes: ' + action, async t => {
    const h = harness(t);
    const pending = h.append();
    const deferred = h.append('private:2', true);
    const first = (await h.call('GET/api/status')).body.runtimeControl;
    const again = status(h);
    assert.notEqual(again.version, first.version);
    assert.equal(first.recovery, false);
    assert.equal(first.mode, 'observe');
    assert.equal(first.paused, true);
    const body = await intent(h, action, first.version);
    const resume = action.startsWith('resume');
    const skip = action.endsWith('-skip');
    const old = getConfigGeneration();
    const r = await h.call(commit, body);
    assert.equal(r.code, 200);
    assert.deepEqual(r.body, { ok: true, mode: resume ? 'observe' : 'active', paused: !resume,
      pending: skip ? 1 : 0, deferred: skip && !resume ? 1 : 0 });
    assert.equal(pending(), skip ? 'acked' : 'pending');
    assert.equal(deferred(), skip && !resume ? 'acked' : 'deferred');
    assert.equal(getConfigGeneration(), old + 1);
    assert.equal(fs.existsSync(marker), false);
    assert.deepEqual(disk(), { paused: !resume, mode: r.body.mode });
    assert.deepEqual(h.events, resume ? ['install', 'status', 'research', skip ? 'chat-update' : 'drain']
      : ['install', 'digest', 'brief', 'research', 'status']);
    const next = h.append();
    await denied(h, commit, body, 409);
    assert.equal(next(), 'pending');
  });

  test('stale device: slow upload and config generation fence ' + action, async t => {
    const h = harness(t);
    h.append();
    const request = await intent(h, action);
    let release;
    const pending = h.call(commit, new Promise(resolve => { release = resolve; }));
    updateConfig({ runtime: { mode: 'observe' } });
    const before = unchanged(h);
    release(request);
    assert.equal((await pending).code, 409);
    assert.deepEqual(unchanged(h), before);
    const newer = await intent(h, action);
    const foreign = harness(t);
    await denied(foreign, commit, newer, 409);
    await denied(foreign, commit, await intent(h, action), 409);
    await denied(h, commit, { ...await intent(h, action), extra: true }, 400);
  });

  test('serialized after other settings and denied during shutdown ' + action, async t => {
    const h = harness(t);
    const body = await intent(h, action);
    let unblock;
    const pending = h.guard.serialize(() => new Promise(resolve => { unblock = resolve; }))();
    const a = h.call(commit, body);
    await new Promise(resolve => setImmediate(resolve));
    h.runner.draining = true;
    unblock();
    await pending;
    assert.equal((await a).code, 503);
    assert.deepEqual(h.events, []);
    h.runner.draining = false;
    h.guard.stopping = () => true;
    assert.equal((await h.call(commit, body)).code, 503);
    h.guard.stopping = () => false;
    assert.equal((await h.call(commit, body, { aborted: true })).code, 503);
    assert.deepEqual(h.events, []);
  });

  test('already committed and disconnected response never replays ' + action, async t => {
    const h = harness(t);
    const body = await intent(h, action);
    await assert.rejects(h.call(commit, body, {}, { lost: true }), /lost response/);
    assert.equal(h.events.filter(x => x === 'install').length, 1);
    assert.equal(fs.existsSync(marker), false);
    h.append();
    await denied(h, commit, body, 409);
  });
}

for (const action of ['resume-skip', 'activate-skip']) {
  test('preview binds count, selection, action and version: ' + action, async t => {
    const h = harness(t);
    const old = h.append();
    const d = h.append('private:12', true);
    const v = status(h).version;
    const r = await h.call(preview, { version: v, action });
    assert.deepEqual(r.body, { action, ok: true, pending: 1, deferred: action === 'resume-skip' ? 0 : 1,
      ticket: r.body.ticket });
    const body = { ...await intent(h, action, v), ticket: r.body.ticket };
    const other = await intent(h, action === 'resume-skip' ? 'activate-skip' : 'resume-skip', v);
    await denied(h, commit, { ...other, ticket: body.ticket }, 409);
    await denied(h, commit, { ...body, version: status(h).version }, 409);
    h.store.markRead(old.key, [old.id]);
    const next = h.append('private:500');
    await denied(h, commit, body, 409);
    assert.equal(old(), 'acked');
    assert.equal(d(), 'deferred');
    assert.equal(next(), 'pending');
    const locked = await intent(h, action);
    h.append('group:73');
    await denied(h, commit, locked, 409);
  });

  test('preview timeout, including expiry inside the SQLite transaction: ' + action, async t => {
    const h = harness(t);
    const pending = h.append();
    let now = 1000;
    t.mock.method(performance, 'now', () => now);
    const first = await intent(h, action);
    now += 60_000;
    await denied(h, commit, first, 409);
    const second = await intent(h, action);
    const commitBacklog = h.store.commitBacklog.bind(h.store);
    h.store.commitBacklog = (op, selection, install) => commitBacklog(op, selection, () => {
      now += 60_000;
      install();
    });
    await denied(h, commit, second, 409);
    assert.equal(pending(), 'pending');
    now += 600_000;
    await denied(h, preview, { action, version: second.version }, 409);
  });

  test('late confirm after same-state transition or fresh upload cannot affect a new message ' + action, async t => {
    const h = harness(t);
    const body = await intent(h, action);
    const resume = action === 'resume-skip';
    assert.equal((await h.call(commit, await intent(h, resume ? 'resume' : 'activate'))).code, 200);
    const next = h.append();
    await denied(h, commit, body, 409);
    await denied(h, commit, { ...body, version: status(h).version }, 409);
    const stopper = new AbortController();
    h.runner.controllers.set('mock', stopper);
    const response = await h.call(resume ? pause : change, resume ? { paused: true } : { mode: 'observe' });
    assert.deepEqual(response.body, { ok: true, paused: true, mode: 'observe', ...none });
    assert.equal(stopper.signal.aborted, true);
    await denied(h, commit, body, 409);
    await denied(h, late, {}, 409);
    await denied(h, change, { mode: 'active', confirmExclusive: true, skipBacklog: true }, 409);
    assert.equal(next(), 'pending');
  });
}

for (const [route, body, code] of [
  [pause, {}, 400], [pause, null, 400], [pause, [], 400], [pause, { paused: 'false' }, 400],
  [pause, { paused: false }, 409], [pause, { paused: true, skipBacklog: false }, 400],
  [change, { mode: 'observe', skipBacklog: true }, 400], [change, { mode: 'active' }, 409],
  [change, { mode: 'enable' }, 400], [preview, { action: 'activate', version: '' }, 400],
  [preview, { action: 'resume-skip', version: '', ticket: 'old' }, 400],
  [commit, { action: 'resume', version: '', paused: 'false' }, 400],
  [commit, { action: 'resume', version: '', paused: false, ticket: 'wrong' }, 400],
  [commit, { action: 'activate', version: '', mode: 'active', skipBacklog: false }, 409],
  [commit, { action: 'activate', version: '', mode: 'active', skipBacklog: true, confirmExclusive: true }, 400],
  [commit, { action: 'resume-skip', version: '' }, 409], [commit, { action: 'constructor', version: '' }, 400]
]) {
  test('rejected before mutation: ' + route + ' ' + JSON.stringify(body), async t => {
    const h = harness(t);
    h.append();
    await denied(h, route, body, code);
  });
}

test('preview is bounded, never returns chat identities, and empty selection does not mean all', async t => {
  const h = harness(t);
  const action = 'activate-skip';
  const first = await intent(h, action);
  const v = status(h).version;
  for (let n = 0; n < 128; n++) {
    const { code, body } = await h.call(preview, { version: v, action });
    assert.equal(code, 200);
    assert.match(body.ticket, /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(body, { action, ok: true, ticket: body.ticket, ...none });
  }
  await denied(h, commit, first, 409);
  const last = await intent(h, action);
  h.append();
  await denied(h, commit, last, 409);
});

test('legacy observation without skip and emergency pause still work without a fresh view', async t => {
  const h = harness(t, { mode: 'active', paused: false });
  const message = h.append();
  const controller = new AbortController();
  h.runner.controllers.set('running', controller);
  const r = await h.call(change, { mode: 'observe', confirmExclusive: false, skipBacklog: false });
  assert.deepEqual(r.body, { ok: true, mode: 'observe', paused: false, ...none });
  assert.equal(controller.signal.aborted, true);
  assert.deepEqual(h.events, ['install', 'cancel', 'abort', 'digest', 'brief', 'status']);
  assert.equal((await h.call(pause, { paused: true })).code, 200);
  assert.equal(message(), 'pending');
  assert.equal(h.runner.paused, true);
  assert.deepEqual(disk(), { mode: 'observe', paused: true });
});

test('both groups rollback before history close or config write when a later chat fails', async t => {
  const h = harness(t);
  h.append();
  h.append('private:8', true);
  const body = await intent(h, 'activate-skip');
  h.store.db.exec("CREATE TRIGGER block BEFORE UPDATE OF state ON messages WHEN OLD.state='deferred'"
    + " BEGIN SELECT RAISE(ABORT,'private-only-content'); END");
  await denied(h, commit, body, 500);
  assert.equal(getRuntimeRecovery(), null);
});

test('observed disk conflict and stale operations cannot write a backup, close history or ack', async t => {
  const h = harness(t);
  openWindow();
  h.append();
  const bodies = await Promise.all(modes.map(action => intent(h, action)));
  const files = fs.readdirSync(dir);
  fs.appendFileSync(file, '\n');
  for (const body of bodies) await denied(h, commit, body, 409);
  assert.deepEqual(fs.readdirSync(dir), files);
  reloadConfig();
});

for (const stop of ['pause', 'observe']) {
  test('emergency ' + stop + ' blocks callbacks even if persistence is unavailable', async t => {
    const h = harness(t, { mode: 'active', paused: false });
    const c = new AbortController();
    h.runner.controllers.set('running', c);
    const call = () => stop === 'pause' ? h.call(pause, { paused: true }) : h.call(change, { mode: 'observe' });
    fs.appendFileSync(file, '\n');
    const r = await call();
    assert.equal(r.code, 409);
    assert.equal(c.signal.aborted, true);
    assert.equal(h.runner.paused, true);
    assert.equal(getConfig().runtime.paused, true);
    assert.deepEqual(disk(), { mode: 'active', paused: false });
    reloadConfig();
    assert.equal(getConfig().runtime.paused, true);
    assert.equal((await h.call(commit, await intent(h, 'resume'))).code, 200);
    assert.equal(getConfig().runtime.paused, false);
  });
}

for (const point of ['history', 'config', 'flush', 'commit', 'late-commit', 'finish']) {
  test('fault at ' + point + ' requires a fresh resume and preserves post-confirmation arrivals', async t => {
    const h = harness(t, { mode: 'active', paused: true });
    openWindow();
    const p = h.append();
    const original = await intent(h, 'resume-skip');
    const fail = () => { throw new Error(sentinel); };
    const { renameSync, unlinkSync, writeFileSync } = fs;
    const exec = h.store.db.exec.bind(h.store.db);
    const mocks = [];
    if (point === 'history' || point === 'config') {
      mocks.push(t.mock.method(fs, 'renameSync', (a, b) =>
        b === (point === 'history' ? history : file) ? fail() : renameSync(a, b)));
    } else if (point === 'flush') {
      mocks.push(t.mock.method(fs, 'writeFileSync', (name, ...args) => {
        writeFileSync(name, ...args);
        if (typeof name === 'string' && name.startsWith(file + '.')) fs.appendFileSync(file, '\n');
      }));
    } else if (point === 'finish') {
      mocks.push(t.mock.method(fs, 'unlinkSync', name => name === marker ? fail() : unlinkSync(name)));
    } else {
      mocks.push(t.mock.method(h.store.db, 'exec', sql => {
        if (sql === 'COMMIT' && point === 'commit') fail();
        const result = exec(sql);
        if (sql === 'COMMIT') fail();
        return result;
      }));
    }
    const r = await h.call(commit, original);
    mocks.forEach(m => m.mock.restore());
    const installed = ['commit', 'late-commit', 'finish'].includes(point);
    const acked = ['late-commit', 'finish'].includes(point);
    assert.equal(r.code, point === 'flush' ? 409 : 500);
    assert.doesNotMatch(JSON.stringify(r.body), /private-only|sqlite|group:|\.json/i);
    assert.equal(p(), acked ? 'acked' : 'pending');
    assert.equal(h.events.some(name => ['drain', 'research', 'chat-update'].includes(name)), false);
    assert.equal(h.runner.paused, true);
    assert.equal(getConfig().runtime.paused, true);
    assert.equal(disk().paused, !installed);
    const stopped = status(h);
    assert.equal(stopped.recovery, true);
    assert.equal(stopped.recoveryStage, point === 'finish' ? 'committed' : installed ? 'config'
      : point === 'history' ? 'prepared' : 'history');
    assert.equal(historyExcludesOneBotEvent(dir, { time: Date.now() + 3000 }), true);
    if (point === 'flush') reloadConfig();
    const afterFailure = h.append();
    await denied(h, commit, original, 409);
    await denied(h, preview, { action: 'resume-skip', version: status(h).version }, 409);
    await denied(h, commit, await intent(h, 'activate'), 409);
    assert.equal((await h.call(commit, await intent(h, 'resume'))).code, 200);
    assert.equal(getRuntimeRecovery(), null);
    assert.equal(fs.existsSync(marker), false);
    assert.equal(getConfig().runtime.paused, false);
    assert.equal(h.runner.paused, false);
    assert.equal(afterFailure(), 'pending');
    assert.equal(p(), acked ? 'acked' : 'pending');
    assert.equal(historyExcludesOneBotEvent(dir, { time: Date.now() + 3000 }), false);
    assert.equal(h.events.filter(v => v === 'drain').length, 1);
  });
}

test('status that disagrees with the real send gate is never a basis for activation or resume', async t => {
  const h = harness(t, { paused: false, mode: 'observe' });
  h.runner.paused = true;
  for (const action of ['resume', 'activate']) await denied(h, commit, await intent(h, action), 409);
  await denied(h, preview, { action: 'activate-skip', version: status(h).version }, 409);
});

for (const action of [...modes, 'pause', 'observe']) {
  test('runtime-only ' + action + ' cannot notify a time-rule listener or retire extra messages', async t => {
    const h = harness(t, { paused: action.startsWith('resume'), mode: action === 'observe' ? 'active' : 'observe' });
    const { onTimeControlChange } = await import('../src/core/config.js');
    h.runner.store = h.store;
    h.runner.wakeQueue.take = () => null;
    const pending = h.append();
    const later = h.append();
    h.store.db.prepare('UPDATE messages SET available_at=? WHERE chat_key=? AND id=?')
      .run(Date.now() + 3600_000, later.key, later.id);
    const prior = JSON.parse(fs.readFileSync(file));
    prior.timeControl = { enabled: true, schedule: { mode: 'custom', windows: [] },
      overrides: { [pending.key]: { mode: 'inherit' } } };
    fs.writeFileSync(file, JSON.stringify(prior));
    reloadConfig();
    let notified = 0;
    const remove = onTimeControlChange(() => { notified++; h.runner.enforceTimeControl(); });
    t.after(() => { remove(); updateConfig({ timeControl: { enabled: false } }); });
    const r = action === 'pause' ? await h.call(pause, { paused: true })
      : action === 'observe' ? await h.call(change, { mode: 'observe' })
        : await h.call(commit, await intent(h, action));
    assert.equal(r.code, 200);
    assert.equal(later(), action === 'activate-skip' ? 'acked' : 'pending');
    assert.equal(pending(), action.endsWith('-skip') ? 'acked' : 'pending');
    assert.equal(notified, 0);
    const next = JSON.parse(fs.readFileSync(file));
    assert.deepEqual({ ...next, runtime: prior.runtime }, prior);
  });
}

test('a direct wake cannot cross observation into a fresh ordinary message', async t => {
  const h = harness(t, { mode: 'active', paused: false });
  const { WakeScheduler } = await import('../src/core/wake-scheduler.js');
  const queue = h.runner.wakeQueue = new WakeScheduler();
  const old = h.append();
  const seen = [];
  const waiting = { id: 'first', status: 'waiting', chatKey: old.key };
  const current = new Map([[waiting.id, waiting]]);
  h.runner.sessions = { current, discard: id => current.delete(id) };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const schedule = direct => queue.schedule(old.key, {
    direct, random: () => direct ? 0.9 : 0.1, config: {}, delay: direct ? 50 : 100,
    preview: batch => { if (direct) batch.waitingSessionId = waiting.id; },
    dispatch: ({ waitingSessionId, pendingRoll }) => seen.push([direct, waitingSessionId, pendingRoll.roll])
  });
  schedule(true);
  assert.equal((await h.call(change, { mode: 'observe' })).code, 200);
  assert.equal((await h.call(commit, await intent(h, 'activate-skip'))).code, 200);
  const fresh = h.append();
  schedule(false);
  t.mock.timers.tick(55);
  assert.deepEqual(seen, []);
  assert.equal(current.size, 0);
  assert.equal(h.events.filter(e => e === 'session-end').length, 1);
  t.mock.timers.tick(55);
  assert.deepEqual(seen, [[false, null, 10]]);
  assert.equal(old(), 'acked');
  assert.equal(fresh(), 'pending');
});

for (const point of ['config-checkpoint', 'sqlite-committed', 'final-checkpoint']) {
  test('external disk edit at ' + point + ' never auto-replays settlement', async t => {
    const h = harness(t, { mode: 'active' });
    const selected = h.append();
    const body = await intent(h, 'resume-skip');
    const original = fs.renameSync;
    const exec = h.store.db.exec.bind(h.store.db);
    const edit = () => fs.appendFileSync(file, '\n');
    const final = point === 'final-checkpoint';
    const hook = point !== 'sqlite-committed' ? t.mock.method(fs, 'renameSync', (a, b) => {
      original(a, b);
      if (b === marker && JSON.parse(fs.readFileSync(marker)).stage === (final ? 'committed' : 'config')) edit();
    }) : t.mock.method(h.store.db, 'exec', sql => {
      const result = exec(sql);
      if (sql === 'COMMIT') edit();
      return result;
    });
    const result = await h.call(commit, body);
    hook.mock.restore();
    assert.equal(result.code, 409);
    assert.equal(getRuntimeRecovery().stage, final ? 'committed' : 'config');
    assert.equal(fs.readFileSync(file, 'utf8').endsWith('\n'), true);
    assert.equal(h.runner.paused, true);
    const inDb = point === 'config-checkpoint' ? 'pending' : 'acked';
    assert.equal(selected(), inDb);
    const next = h.append();
    reloadConfig();
    await denied(h, commit, body, 409);
    assert.equal((await h.call(commit, await intent(h, 'resume'))).code, 200);
    assert.equal(next(), 'pending');
    assert.equal(selected(), inDb);
    assert.equal(getRuntimeRecovery(), null);
  });
}
