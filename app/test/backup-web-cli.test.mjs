import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildTar } from './helpers/tar.mjs';
import { bootConsole } from './helpers/console-boot.mjs';

test('authenticated web preflight checks a synthetic archive via the CLI without installing it', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'synthetic-web-cli-'));
  process.env.QQ_AGENT_BACKUP_DIR = folder;
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const { request, root } = await bootConsole(t);
  for (const kind of ['run', 'verify', 'restore', 'status']) {
    const res = await request(kind === 'status' ? 'GET' : 'POST', '/api/backup/' + kind,
      kind === 'status' ? undefined : {}, { 'x-console-token': '' });
    assert.equal(res.status, 401);
  }
  const { ChatStore } = await import('../src/core/store.js');
  const model = path.join(folder, 'source');
  new ChatStore(0, { dataDir: model }).db.close();
  const file = 'synthetic.tar.gz';
  const source = path.join(folder, file);
  const sentinel = 'WEB_CHECK_CLI_CANARY';
  const create = text => fs.writeFileSync(source, buildTar([
    { name: 'config.json', data: text },
    { name: 'messages.sqlite', data: fs.readFileSync(path.join(model, 'messages.sqlite')) },
    { name: sentinel, data: sentinel }
  ]));
  const verify = async () => {
    const status = await request('GET', '/api/backup/status');
    const { sourceToken } = status.body.files.find(f => f.name === file);
    const result = await request('POST', '/api/backup/verify', { file, sourceToken });
    assert.ok(!JSON.stringify(result).includes(sentinel));
    assert.equal(fs.existsSync(path.join(root, sentinel)), false);
    return result;
  };
  create('{"server":{"token":"' + sentinel + '"}}');
  const valid = await verify();
  assert.equal(valid.status, 200);
  assert.equal(valid.body.verification, 'full-v1');
  assert.equal(valid.body.entries, 3);
  assert.equal(valid.body.count, 1);
  create('{"api":"' + sentinel + '"}');
  const invalid = await verify();
  assert.equal(invalid.body.code, 'config');
  assert.equal(invalid.body.ok, false);
});
