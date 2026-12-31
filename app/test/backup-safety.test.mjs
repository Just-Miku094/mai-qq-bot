import os from 'node:os';
import { restoreTarget } from '../src/ops/restore-install.js';
// 备份路径的安全锚点：软链数据目录、损坏密钥文件、服务原本停止状态。
// 恢复语义另用独立目录和假服务做行为回归。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const backup = fs.readFileSync(path.join(repo, 'src', 'ops', 'backup.js'), 'utf8');
const timers = fs.readFileSync(path.join(repo, 'src', 'ops', 'timers.js'), 'utf8');
const tarSource = fs.readFileSync(path.join(repo, 'src', 'core', 'backup-tar.js'), 'utf8');
const keySource = fs.readFileSync(path.join(repo, 'src', 'core', 'backup-key.js'), 'utf8');

test('备份：数据目录软链按真实目录打包，恢复替换真实目录', () => {
  assert.match(tarSource, /fs\.realpathSync\(dataDir\)[\s\S]{0,160}path\.dirname\(sourceDir\)/,
    'tar 打包必须解析 dataDir 软链，否则会归档 symlink 条目');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-target-'));
  try {
    const target = path.join(root, 'volume'), link = path.join(root, 'data');
    fs.mkdirSync(target);
    fs.symlinkSync(target, link, 'junction');
    const identity = restoreTarget(link);
    assert.equal(identity.target, fs.realpathSync(target));
    identity.verify();
    fs.renameSync(target, path.join(root, 'before'));
    fs.mkdirSync(target);
    assert.throws(identity.verify, { code: 'target' });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('备份密钥：只在文件不存在时生成，绝不覆盖已损坏的旧密钥', () => {
  assert.match(keySource, /error\?\.code !== 'ENOENT'/, '非 ENOENT 的读取失败必须中止');
  assert.match(keySource, /fs\.openSync\(file, 'wx', 0o600\)/, '生成密钥必须用 wx 防覆盖');
  assert.match(keySource, /不会覆盖原密钥/, '格式错误时要给出明确原因');
});

test('备份：只恢复备份前原本在跑的服务，重启失败按失败返回', () => {
  assert.match(backup, /serviceWasActive/, '要记录备份前的服务状态');
  assert.match(backup, /if \(serviceManaged && serviceWasActive\)/, '原本停止的服务不能被备份拉起');
  assert.match(backup, /restartFailed = true/, '重启失败要记账');
  assert.match(backup, /if \(restartFailed\)[\s\S]{0,120}return 1/, '重启失败不能返回 0');
});

test('install-timers 启用恢复演练 timer', () => {
  assert.match(timers, /qq-agent-backup-drill\.timer/, '生成或启用列表里必须有恢复演练 timer');
});
