import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

// 每个场景使用新进程，避免 ESM 模块缓存掩盖初始化顺序或修改测试进程环境。
test('项目根目录跟随源码，数据目录与两层旧入口一致，保留相对路径和空值语义', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-paths-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const source = `
    import assert from 'node:assert/strict';
    import { join } from 'node:path';
    const paths = await import(process.argv[1]);
    const expected = process.env.QQ_AGENT_DATA_DIR || join(process.argv[2], 'data');
    assert.equal(paths.ROOT, process.argv[2]);
    assert.equal(paths.DATA_DIR, expected);
    assert.equal(paths.CONFIG_FILE, join(expected, 'config.json'));
    for (const file of ['config.js', 'config-legacy.js']) {
      const mod = await import(new URL(file, process.argv[1]));
      for (const key of ['ROOT', 'DATA_DIR', 'CONFIG_FILE']) assert.equal(mod[key], paths[key]);
    }
  `;
  const pathsUrl = new URL('../src/core/paths.js', import.meta.url);
  for (const value of ['', './state/../local', path.join(cwd, '数据 目录')]) {
    execFileSync(process.execPath, [
      '--input-type=module', '--eval', source, pathsUrl.href, path.resolve(root)
    ], { cwd, env: { ...process.env, QQ_AGENT_DATA_DIR: value } });
  }
  assert.deepEqual(fs.readdirSync(cwd), []);
});
