import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initializeSchema } from '../src/core/store-schema.js';
import { openDatabase } from '../src/core/sqlite.js';
import { buildTar } from './helpers/tar.mjs';
import { checkConfig, withCheckedBackup } from '../src/ops/restore-check.js';
import { installCheckedBackup, restoreTarget } from '../src/ops/restore-install.js';
import { identify, queuedKey, statOf } from '../src/ops/restore-files.js';
import { acquireMaintenanceLock } from '../src/core/maintenance.js';

function fixture(t, mode = 'existing') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'check-target-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const data = path.join(root, 'data');
  const old = path.join(data, 'keep');
  if (mode !== 'first') {
    fs.mkdirSync(data);
    fs.writeFileSync(old, 'old');
  }
  const dbFile = path.join(root, 'seed.sqlite');
  const db = openDatabase(dbFile);
  try {
    initializeSchema({ db, transactionDepth: 0 });
    db.exec("INSERT INTO chats(chat_key) VALUES('group:5')");
  } finally { db.close(); }
  const file = path.join(root, 'example.tar.gz');
  const entries = [{ name: 'config.json', data: '\ufeff{"server":{"port":"3210"}}' },
    { name: 'messages.sqlite', data: fs.readFileSync(dbFile) },
    { name: 'stack-credentials/config.json', data: 'not-data' },
    { name: 'sessions/demo', data: 'synthetic' }, { name: '.deploy.lock/pid', data: 'removed' }];
  fs.writeFileSync(file, buildTar(entries));
  const events = [];
  const cfg = { dataDir: data, service: 'fake' };
  const service = {
    loaded() { return true; },
    async wait() {},
    command(name, unit) {
      assert.equal(unit, 'fake');
      events.push(name);
      return { ok: true, stdout: 'active' };
    }
  };
  const run = (options = {}, hook) => {
    const target = restoreTarget(cfg.dataDir);
    return withCheckedBackup({ file, ...options }, async view => {
      hook?.(view);
      await installCheckedBackup(view, cfg, target, service);
    });
  };
  const checkOld = () => {
    assert.equal(fs.readFileSync(old, 'utf8'), 'old');
    assert.deepEqual(fs.readdirSync(data), ['keep']);
    assert.deepEqual(fs.readdirSync(root).filter(v => /restore-stage|pre-restore|maintenance/.test(v)), []);
  };
  return { root, data, old, file, events, cfg, service, entries, run, checkOld };
}

for (const mode of ['first', 'existing', 'linked']) {
  test('restore prepares complete isolated tree before stop / ' + mode, async t => {
    const { data, cfg, events, root, service, run } = fixture(t, mode);
    if (mode === 'linked') {
      cfg.dataDir = path.join(root, 'linked');
      fs.symlinkSync(data, cfg.dataDir, 'junction');
    }
    let prepared = false;
    service.loaded = () => {
      const stage = fs.readdirSync(root).find(x => x.startsWith('.restore-stage-'));
      prepared = fs.readFileSync(path.join(root, stage, 'ready/sessions/demo'), 'utf8') === 'synthetic';
      return true;
    };
    assert.equal((await run()).count, 1);
    assert.equal(prepared, true);
    assert.deepEqual(events, ['stop', 'start', 'is-active']);
    if (mode === 'linked') assert.ok(fs.lstatSync(cfg.dataDir).isSymbolicLink());
    assert.deepEqual(fs.readdirSync(data).sort(), ['config.json', 'messages.sqlite', 'sessions']);
    if (mode !== 'first') {
      const pre = fs.readdirSync(root).find(name => name.includes('pre-restore-'));
      assert.equal(fs.readFileSync(path.join(root, pre, 'keep'), 'utf8'), 'old');
    }
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(data).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(data, 'config.json')).mode & 0o777, 0o600);
    }
  });
}

for (const kind of ['identity', 'replace', 'truncate', 'verified', 'prepared', 'busy', 'timeout', 'cancel', 'space', 'read', 'partial', 'earlier-file']) {
  test('restore pre-stop rejection / ' + kind, async t => {
    const { file, data, root, events, service, run, checkOld } = fixture(t);
    const options = {};
    const controller = new AbortController();
    options.signal = controller.signal;
    if (kind === 'identity') options.sourceIdentity = 'wrong';
    if (kind === 'timeout') options.limits = { timeoutMs: 0 };
    if (kind === 'space') options.limits = { minFreeBytes: Number.MAX_SAFE_INTEGER };
    const lock = kind === 'busy' && acquireMaintenanceLock(data, { kind: 'backup' });
    let injected = false;
    service.loaded = () => {
      if (kind === 'prepared') {
        const stage = fs.readdirSync(root).find(x => x.startsWith('.restore-stage-'));
        fs.writeFileSync(path.join(root, stage, 'ready/config.json'), '[]');
        injected = true;
      }
      if (kind === 'cancel') controller.abort();
      return true;
    };
    const write = fs.createWriteStream;
    const read = fs.createReadStream;
    try {
      await assert.rejects(run(options, view => {
        if (kind === 'replace') {
          fs.renameSync(file, file + '.saved');
          fs.copyFileSync(file + '.saved', file);
        }
        if (kind === 'truncate') fs.truncateSync(file, 0);
        if (kind === 'verified') fs.writeFileSync(path.join(view.dataRoot, 'config.json'), '[]');
        if (kind === 'partial' || kind === 'earlier-file') {
          fs.createWriteStream = (name, ...args) => {
            if (name.endsWith('demo')) {
              if (kind === 'earlier-file') {
                fs.writeFileSync(path.resolve(path.dirname(name), '../config.json'), '[]');
                injected = true;
                return write(name, ...args);
              }
              fs.writeFileSync(name, 'partial');
              injected = true;
              throw Object.assign(Error('disk'), { code: 'ENOSPC' });
            }
            return write(name, ...args);
          };
        }
        if (kind === 'read') fs.createReadStream = () => { injected = true; throw Error('fixture'); };
      }));
    } finally {
      fs.createWriteStream = write;
      fs.createReadStream = read;
      if (lock) lock.release();
    }
    if (['read', 'partial', 'prepared', 'earlier-file'].includes(kind)) assert.ok(injected);
    checkOld();
    assert.deepEqual(events, []);
  });
}

for (const kind of ['stop', 'live', 'rename', 'start', 'rollback', 'first', 'target', 'transient']) {
  test('restore service rollback / ' + kind, async t => {
    const { run, service, root, old, data, events } = fixture(t, kind === 'first' ? 'first' : 'existing');
    const command = service.command;
    service.command = (name, unit) => {
      const reply = command(name, unit);
      if (kind === 'stop' && name === 'stop') reply.ok = false;
      if (['start', 'first'].includes(kind) && name === 'start' && events.length === 2) reply.ok = false;
      return reply;
    };
    if (kind === 'target') service.loaded = () => {
      fs.renameSync(data, path.join(root, 'stored'));
      fs.mkdirSync(data);
      fs.writeFileSync(path.join(data, 'sentinel'), 'new');
      return true;
    };
    if (kind === 'live' || kind === 'transient') {
      fs.writeFileSync(path.join(data, '.server.lock'), kind === 'live'
        ? JSON.stringify({ pid: process.ppid, hostname: os.hostname(), startedAt: Date.now() }) : '');
    }
    const rename = fs.renameSync;
    if (kind === 'rename' || kind === 'rollback') fs.renameSync = (a, b) => {
      if (b === data && (a.endsWith('ready') || kind === 'rollback')) throw Error('rename blocked');
      return rename(a, b);
    };
    try { await assert.rejects(run()); } finally { fs.renameSync = rename; }
    if (kind === 'target') {
      assert.deepEqual(events, []);
      assert.equal(fs.readFileSync(path.join(data, 'sentinel'), 'utf8'), 'new');
      return;
    }
    if (kind === 'rollback') {
      assert.deepEqual(events, ['stop']);
      const pre = fs.readdirSync(root).find(name => name.includes('pre-restore-'));
      assert.equal(fs.readFileSync(path.join(root, pre, 'keep'), 'utf8'), 'old');
      return;
    }
    if (kind === 'first') {
      assert.deepEqual(events, ['stop', 'start', 'stop']);
      assert.equal(fs.readFileSync(path.join(data, 'sessions/demo'), 'utf8'), 'synthetic');
      return;
    }
    assert.equal(fs.readFileSync(old, 'utf8'), 'old');
    assert.deepEqual(events, kind === 'stop' ? ['stop', 'start'] : kind === 'start'
      ? ['stop', 'start', 'stop', 'start', 'is-active'] : ['stop', 'start', 'is-active']);
  });
}

test('strict archived config shapes without rewriting or defaults', t => {
  const { root } = fixture(t);
  const f = path.join(root, 'test.json');
  for (const bad of ['[]', 'null', '{}x', '{"server":{"port":0}}', '{"api":false}', '{"runtime":{"mode":"x"}}',
    '{"server":{"host":"0.0.0.0"}}', '{"allow":{"groups":"bad"}}', '{"persona":[]}', '{"providers":[null]}',
    '{"providerKeys":{"x":10}}', '{"onebot":{"accessToken":{}}}', '{"__proto__":{}}', Buffer.from([123,34,255,34,58,49,125])]) {
    fs.writeFileSync(f, bad);
    assert.throws(() => checkConfig(f), { code: 'config' });
    assert.deepEqual(fs.readFileSync(f), Buffer.from(bad));
  }
  for (const good of ['{}', '\ufeff{"snowluma":{},"dshProviderKeys":{},"runtime":{"mode":"active"}}']) {
    fs.writeFileSync(f, good);
    checkConfig(f);
  }
});

test('queued key is owner-only, pinned and never silently replaced', { skip: process.platform !== 'linux' }, t => {
  const { root } = fixture(t);
  const key = path.join(root, 'key');
  const env = process.env.QQ_AGENT_BACKUP_KEY;
  try {
    delete process.env.QQ_AGENT_BACKUP_KEY;
    const ticket = queuedKey(key, 'missing', true);
    assert.equal(ticket.stamp, identify(statOf(key)));
    assert.deepEqual(queuedKey(key, ticket.stamp).key, ticket.key);
    assert.throws(() => queuedKey(key, 'missing', true));
    fs.chmodSync(key, 0o644);
    assert.throws(() => queuedKey(key, identify(statOf(key))));
    fs.chmodSync(key, 0o600);
    fs.renameSync(key, key + '.old');
    fs.copyFileSync(key + '.old', key);
    assert.throws(() => queuedKey(key, ticket.stamp));
    process.env.QQ_AGENT_BACKUP_KEY = 'env-only';
    assert.throws(() => queuedKey(key, identify(statOf(key))));
  } finally {
    if (env === undefined) delete process.env.QQ_AGENT_BACKUP_KEY;
    else process.env.QQ_AGENT_BACKUP_KEY = env;
  }
});
