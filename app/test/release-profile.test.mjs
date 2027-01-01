// 合成清单只写到本轮临时根；用同一份测试代码验源码和部署，完全不需要 Docker。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { root } from './helpers/release-assets.mjs';

const suites = ['docker-assets', 'release-notes', 'release-pins'];
const optional = ['Dockerfile', 'docker-compose.yml'];
const manifest = {
  Dockerfile: [
    'ARG NODE_IMAGE=node:22.23.3-bookworm-slim', 'FROM ${NODE_IMAGE}',
    'RUN npm ci --omit=dev && echo gosu ffmpeg',
    'ENV QQ_AGENT_RUNTIME=docker QQ_AGENT_DATA_DIR=/data',
    'HEALTHCHECK --start-period=150s CMD curl http://localhost/healthz',
    'ENTRYPOINT ["/app/docker/entrypoint.sh"]', 'EXPOSE 3210'
  ].join('\n'),
  'docker-compose.yml': [
    'services:',
    '  snowluma:',
    '    image: ${SNOWLUMA_IMAGE:-docker.m.daocloud.io/motricseven7/snowluma:v1.14.22}',
    '    ports:', '      - "127.0.0.1:${SNOWLUMA_WEBUI_HOST_PORT:-5099}:5099"',
    '    logging: { driver: local }', '    environment:',
    '      VNC_PASSWD: ${VNC_PASSWD:-}',
    '      SNOWLUMA_WEBUI_BOOTSTRAP_PASSWORD: ${SNOWLUMA_WEBUI_BOOTSTRAP_PASSWORD:-}',
    '  agent:',
    '    image: ${QQ_AGENT_IMAGE:-crpi-xejkraqtqkngfp11.cn-guangzhou.personal.cr.aliyuncs.com/wangxinhong/qq-agent-plus:1.2.3}',
    '    ports:', '      - "127.0.0.1:${QQ_AGENT_PORT:-3210}:3210"',
    '    read_only: true', '    security_opt: ["no-new-privileges:true"]',
    '    tmpfs: ["/tmp:size=1g"]', '    stop_grace_period: 30s', '    logging: { driver: local }',
    '    volumes:', '      - ./data:/data', '      - ./snowluma-data/config:/snowluma-config:ro',
    '    environment:',
    '      QQ_AGENT_ONEBOT_WS_URL: ${WS:-ws://snowluma:3001}',
    '      QQ_AGENT_ONEBOT_HTTP_URL: ${HTTP:-http://snowluma:3000}',
    '      SNOWLUMA_INTERNAL_URL: ${INTERNAL:-http://snowluma:5099}',
    '      QQ_AGENT_NOVNC_URL: ${VNC:-http://snowluma:6081/}',
    '      QQ_AGENT_SNOWLUMA_CONFIG_DIR: /snowluma-config',
    '      QQ_AGENT_SNOWLUMA_CONFIG_WAIT_MS: ${QQ_AGENT_SNOWLUMA_CONFIG_WAIT_MS:-120000}',
    '      QQ_AGENT_RUNTIME_MODE: ${QQ_AGENT_RUNTIME_MODE:-active}',
    '      QQ_AGENT_ONEBOT_ACCESS_TOKEN: ${QQ_AGENT_ONEBOT_ACCESS_TOKEN:-}',
    '      QQ_AGENT_ONEBOT_HTTP_TOKEN: ${QQ_AGENT_ONEBOT_HTTP_TOKEN:-}'
  ].join('\n'),
  'package.json': '{"version":"1.2.3"}',
  'docs/CHANGES.md': '## 未发布\n## 1.2.3',
  'README.md': 'qq-agent-plus:1.2.3',
  'README.en.md': 'qq-agent-plus:1.2.3',
  'docs/DOCKER.md': '只有 Docker 迁移 127.0.0.1 chown -R 1000:1000 docker compose pull docker compose up -d\nqq-agent-plus:1.2.3 node:22.23.3-bookworm-slim',
  '.nvmrc': '22.23.3',
  'deploy.sh': 'NODE_VERSION="${QQ_AGENT_NODE_VERSION:-22.23.3}"',
  'docs/BAOTA.md': 'Node 22.23.3',
  'src/server.js': 'function reportInterruptedDeploy() { if (isContainerRuntime()) return; }',
  'src/ops/deploy.js': 'function cmdDeploy() { if (isContainerRuntime()) return; }',
  'src/ops/timers.js': 'function cmdInstallTimers() { if (isContainerRuntime()) return; }',
  'src/ops/maintenance.js': 'function cmdGuard() { if (isContainerRuntime()) return; }'
};
// 已有静态样本直接复制；不执行镜像入口、工作流和部署脚本。
for (const file of ['.dockerignore', 'docker/entrypoint.sh', '.github/workflows/docker.yml', 'scripts/release-check.mjs']) {
  manifest[file] = fs.readFileSync(path.join(root, file), 'utf8');
}

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-release-profile-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));
  function write(file, text) {
    const target = path.join(cwd, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (text === null) fs.unlinkSync(target);
    else fs.writeFileSync(target, text);
  }
  for (const [file, text] of Object.entries(manifest)) write(file, text);
  for (const file of ['test/helpers/release-assets.mjs', ...suites.map((s) => 'test/' + s + '.test.mjs')]) {
    write(file, fs.readFileSync(path.join(root, file)));
  }
  write('run.mjs', suites.map((s) => "import './test/" + s + ".test.mjs';").join('\n'));
  function run(profile, args = ['--test-reporter=tap', 'run.mjs']) {
    const env = { PATH: cwd, HOME: cwd, USERPROFILE: cwd, TMPDIR: cwd, TEMP: cwd, TMP: cwd };
    if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    if (process.env.NODE_OPTIONS) env.NODE_OPTIONS = process.env.NODE_OPTIONS;
    if (profile !== undefined) env.QQ_AGENT_TEST_PROFILE = profile;
    const r = spawnSync(process.execPath, args, { cwd, env, encoding: 'utf8', timeout: 15000 });
    assert.ifError(r.error);
    assert.equal(r.signal, null);
    const output = r.stdout + r.stderr;
    const rows = [...output.matchAll(/^(not )?ok \d+ - (.+?)( # SKIP.*)?$/gm)];
    const names = rows.map((m) => m[2]);
    const failed = rows.filter((m) => m[1]).map((m) => m[2]);
    const skipped = rows.filter((m) => m[3]).map((m) => m[2]);
    return { status: r.status, output, names, failed, skipped };
  }
  return { write, run, url: (file) => pathToFileURL(path.join(cwd, file)).href };
}

test('验收类型由调用方指定，缺文件不降级，部署时保留检查逐一运行', (t) => {
  const { write, run } = fixture(t);
  const good = run('source');
  assert.equal(good.status, 0, good.output);
  assert.equal(good.names.length, 15);
  assert.deepEqual(good.skipped, []);
  const complete = run('deployment');
  assert.equal(complete.status, 0, complete.output);
  assert.deepEqual(complete.names, good.names);
  assert.deepEqual(complete.skipped, []);
  for (const invalid of ['', 'deploy']) {
    const bad = run(invalid);
    assert.equal(bad.status, 1);
    assert.match(bad.output, /QQ_AGENT_TEST_PROFILE/);
  }
  for (const file of optional) {
    write(file, null);
    const partial = run('deployment');
    assert.equal(partial.status, 0, partial.output);
    const prefix = file === 'Dockerfile' ? 'Dockerfile' : 'compose';
    assert.deepEqual(partial.skipped, good.names.filter((n) => n.startsWith(prefix) || n.startsWith('release-check')));
    write(file, manifest[file]);
  }
  for (const file of optional) write(file, null);
  const deployed = run('deployment');
  assert.equal(deployed.status, 0, deployed.output);
  assert.deepEqual(deployed.names, good.names);
  assert.deepEqual(deployed.skipped, good.names.filter((name) => /^(Dockerfile|compose|release-check)/.test(name)));
  assert.equal(deployed.skipped.length, 4);
  for (const file of optional) assert.ok(deployed.output.includes(file + ' 预期缺席'));
  for (const profile of [undefined, 'source']) {
    const incomplete = run(profile);
    assert.equal(incomplete.status, 1);
    assert.deepEqual(incomplete.names, good.names);
    assert.deepEqual(incomplete.skipped, []);
    assert.deepEqual(incomplete.failed, [...deployed.skipped, good.names.find((s) => s.startsWith('Node 版本'))]);
  }
});

test('合成清单逐件缺失、损坏、版本偏差均命中相应断言', (t) => {
  const { write, run } = fixture(t);
  const good = run('source');
  assert.equal(good.status, 0, good.output);
  for (const [file, text] of Object.entries(manifest)) {
    const corrupt = text.includes('1.2.3') ? text.replace('1.2.3', '1.2.30')
      : text.includes('22.23.3') ? text.replace('22.23.3', '22.23.4') : 'invalid';
    for (const change of [null, corrupt]) {
      write(file, change);
      const result = run('source');
      assert.equal(result.status, 1, file + '\n' + result.output);
      assert.deepEqual(result.names, good.names, file);
      assert.deepEqual(result.skipped, [], file);
      assert.ok(result.failed.length, file);
      if (change === null) assert.ok(result.output.includes(file + ' 缺少必需文件'), file);
      if (change !== null && optional.includes(file)) {
        const present = run('deployment');
        assert.equal(present.status, 1, file);
        assert.deepEqual(present.failed, result.failed, file);
      }
    }
    write(file, text);
    t.diagnostic(file + ' 缺失及损坏已拒绝');
  }
  for (const file of optional) write(file, null);
  for (const [file, text] of Object.entries(manifest)) {
    if (optional.includes(file)) continue;
    write(file, null);
    const missing = run('deployment');
    assert.equal(missing.status, 1, file);
    assert.deepEqual(missing.names, good.names, file);
    assert.ok(missing.output.includes(file + ' 缺少必需文件'), file);
    write(file, text);
  }
});

test('读取失败单列环境不可用，发版门禁拒绝从外层继承 deployment 豁免', (t) => {
  const { write, run, url } = fixture(t);
  write('deny.mjs', `
    import fs from 'node:fs';
    const read = fs.readFileSync;
    fs.readFileSync = (file, ...args) => {
      if (String(file).endsWith('Dockerfile')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return read(file, ...args);
    };
  `);
  for (const profile of ['source', 'deployment']) {
    const denied = run(profile, ['--import', url('deny.mjs'), '--test-reporter=tap', 'run.mjs']);
    assert.equal(denied.status, 1);
    assert.match(denied.output, /Dockerfile 环境不可用 EACCES/);
    assert.deepEqual(denied.skipped, []);
  }
  // 所有子命令都替换为记录桩，不调用 git、npm、扫描或全量测试。
  write('record.mjs', `
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    cp.spawnSync = (cmd, args, opts) => {
      console.log('gate', args[0], args[1], (opts.env || process.env).QQ_AGENT_TEST_PROFILE);
      return { status: 0, stdout: '' };
    };
    syncBuiltinESMExports();
  `);
  const cli = ['--import', url('record.mjs'), 'scripts/release-check.mjs', '--allow-unreleased'];
  const gates = run('deployment', [...cli, '--run-gates']);
  assert.equal(gates.status, 0, gates.output);
  assert.match(gates.output, /gate run test:unit source/);
  for (const [file, change] of [
    ['Dockerfile', null], ['docker-compose.yml', null],
    ['Dockerfile', manifest.Dockerfile.replace('22.23.3', '22.23.4')],
    ['docker-compose.yml', manifest['docker-compose.yml'].replace('1.2.3', '1.2.30')],
    ['docker-compose.yml', manifest['docker-compose.yml'].replaceAll('127.0.0.1', '0.0.0.0')]
  ]) {
    write(file, change);
    for (const args of [cli, [...cli, '--run-gates']]) {
      const bad = run('deployment', args);
      assert.equal(bad.status, 1, bad.output);
      assert.ok(bad.output.includes(file));
      assert.match(bad.output, /发版检查未通过/);
      assert.doesNotMatch(bad.output, /gate |发版检查通过|Error:/);
    }
    write(file, manifest[file]);
  }
});
