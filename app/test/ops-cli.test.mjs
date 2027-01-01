// ops.js 子命令的参数透传（2026-09-30 审查 P2 回归护栏）。
//
// 背景：`audit-prune` 的 help 与 docs/OPS.md 都写了 `--data=目录`，但它原先用 `config({})`，
// 完全忽略该参数 —— 未知参数在这个 CLI 里不算错误，于是 `--data=/other/data` 会静默去删
// **默认**数据目录（或 /data/qq-agent/data）的审计文件。同类子命令都透传了 --data。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { checkSourceSyntax } from '../src/ops/audit.js';
import { KNOWN_IGNORE, scanDirectory } from '../src/ops/source-scan.js';

const repo = path.resolve('.');

function runOps(args, env = {}) {
  // 关键：清掉 QQ_AGENT_DATA_DIR 等回退来源 —— 否则 config({}) 会从环境变量取到同一目录，
  // 测试就分不出"--data 被透传"和"碰巧环境也是这个目录"，变异验证不会变红（实测踩到）。
  const base = { ...process.env, ...env };
  for (const k of ['QQ_AGENT_DATA_DIR', 'QQ_AGENT_DIR', 'QQ_AGENT_APP_DIR']) delete base[k];
  const r = spawnSync(process.execPath, [path.join(repo, 'src/ops.js'), ...args], {
    encoding: 'utf8',
    cwd: repo,
    env: base,
  });
  return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

test('audit-prune --data 透传：列出的是传入目录的文件（P2）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-ops-audit-'));
  const logDir = path.join(dir, 'audit-log');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(logDir, 'audit-202001.jsonl'), '{}\n');

  const r = runOps(['audit-prune', '--dry-run', `--data=${dir}`]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /audit-202001\.jsonl/, '应列出 --data 传入目录里的审计文件');
  assert.ok(fs.existsSync(path.join(logDir, 'audit-202001.jsonl')), 'dry-run 不得删除文件');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('audit-prune 无 --confirm 时拒绝执行（破坏性操作要有闸门）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-ops-audit2-'));
  fs.mkdirSync(path.join(dir, 'audit-log'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'audit-log', 'audit-202001.jsonl'), '{}\n');

  const r = runOps(['audit-prune', `--data=${dir}`]);
  assert.notEqual(r.code, 0, '无 --confirm 应拒绝（非 0 退出）');
  assert.match(r.out, /--confirm/);
  assert.ok(fs.existsSync(path.join(dir, 'audit-log', 'audit-202001.jsonl')), '拒绝时不得删除文件');
  fs.rmSync(dir, { recursive: true, force: true });
});

// 2026-10-01 审查：qq-agent-backup.service 的五行 Environment= 原先整段是注释（health 与
// audit-prune 两个单元都带了），于是自定义部署下备份会打包**默认**数据目录、停**默认**服务名 ——
// 而备份正是"先停服务、打包、再拉起"，打错目录/停错服务是数据安全事故，不是参数没给全。
// 断言用 ^...$ 多行锚：`# Environment=...` 这种注释行不能算命中（否则原样也能过）。
test('install-timers --print：备份单元把路径/服务名/保留份数显式带进环境', () => {
  const rootDir = '/srv/qq-agent-custom';
  const r = spawnSync(process.execPath, [path.join(repo, 'src/ops.js'), 'install-timers', '--print'], {
    encoding: 'utf8',
    cwd: repo,
    env: {
      ...process.env,
      QQ_AGENT_DIR: rootDir,
      QQ_AGENT_DATA_DIR: `${rootDir}/mydata`,
      QQ_AGENT_BACKUP_DIR: `${rootDir}/mybackups`,
      QQ_AGENT_SERVICE: 'qq-agent-custom.service',
      QQ_AGENT_KEEP: '9',
      QQ_AGENT_BACKUP_KEY_FILE: `${rootDir}/keys/backup.key`,
    },
  });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  assert.equal(r.status, 0, out);

  const sections = new Map();
  for (const part of out.split('──────── ').slice(1)) {
    const [name, ...rest] = part.split(' ────────');
    sections.set(name.trim(), rest.join(' ────────'));
  }
  const backup = sections.get('qq-agent-backup.service') || '';
  assert.ok(backup.includes('backup --confirm'), `没取到备份单元内容：${out.slice(0, 300)}`);

  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const line of [
    `Environment="QQ_AGENT_DIR=${rootDir}"`,
    `Environment="QQ_AGENT_DATA_DIR=${rootDir}/mydata"`,
    `Environment="QQ_AGENT_BACKUP_DIR=${rootDir}/mybackups"`,
    'Environment="QQ_AGENT_SERVICE=qq-agent-custom.service"',
    'Environment="QQ_AGENT_KEEP=9"',
    `Environment="QQ_AGENT_BACKUP_KEY_FILE=${rootDir}/keys/backup.key"`,
  ]) {
    assert.ok(
      new RegExp(`^${escape(line)}$`, 'm').test(backup),
      `备份单元缺少生效行（注释不算）：${line}`
    );
  }
  // 备份和演练必须用同一把钥匙；否则备份用本地新生成的 key，演练用 off-host key，月月失败。
  const drill = sections.get('qq-agent-backup-drill.service') || '';
  assert.ok(drill.includes(`Environment="QQ_AGENT_BACKUP_KEY_FILE=${rootDir}/keys/backup.key"`),
    '演练单元必须与备份单元使用同一个 QQ_AGENT_BACKUP_KEY_FILE');
  // 值必须整体加引号：systemd 的 Environment= 未加引号时按空白切词，路径里有空格就会被拆开
  // （变成"目录只读到空格前"），而这里三个路径恰好都可以来自用户环境变量（另一条审查意见）。
  // 口径与 scripts/install-service.mjs 生成的单元一致。
  for (const unit of sections.values()) {
    const unquoted = unit.split('\n').filter((line) => /^Environment=QQ_AGENT_[A-Z_]+=[^"]/.test(line));
    assert.deepEqual(unquoted, [], `Environment 值必须加引号：${unquoted.join(' / ')}`);
  }
});

test('ops scan --strict 指向不存在的目录要退出非 0（CI 把关用；否则扫了空气还判绿）', async () => {
  const { spawnSync } = await import('node:child_process');
  const missing = path.join(os.tmpdir(), `qq-ops-missing-${Date.now()}`);
  const strict = spawnSync(process.execPath, ['src/ops.js', 'scan', missing, '--strict'], { encoding: 'utf8' });
  assert.notEqual(strict.status, 0, '目录写错时 --strict 必须让 CI 变红');
  assert.match(String(strict.stdout) + String(strict.stderr), /目录不存在/);
  const loose = spawnSync(process.execPath, ['src/ops.js', 'scan', missing], { encoding: 'utf8' });
  assert.equal(loose.status, 0, '不带 --strict 时只报告、不阻断（保持只读体检的用法）');
});

test('ops scan 识别拆分模块中的解构、回调参数和方法', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-scan-bindings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'sample.js'), [
    'function register({ route: add, config: { getLimit }, log = () => {} }) {',
    '  const { readBody, reply: json } = getLimit();',
    '  add(() => json(readBody()));',
    '  log();',
    '}',
    'class Runner {',
    '  tick(sendBatch) { return sendBatch(); }',
    '  #check() { return /^qq-agent-tools(?:_x)?$/.test(""); }',
    '  ready() { return this.#check(); }',
    '}',
    'const invoke = cb => cb();'
  ].join('\n'));
  const result = runOps(['scan', dir, '--no-ignore', '--strict']);
  assert.equal(result.code, 0, result.out);
});

test('ops scan 不把属性名、默认值中的调用或其他函数的回调当作声明', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-scan-missing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'bad.js'), [
    'function first({ route: add, handler = missingDefault() }) { add(handler); }',
    'function second() {',
    '  add();',
    '  route();',
    '}'
  ].join('\n'));
  const result = runOps(['scan', dir, '--no-ignore', '--strict']);
  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /missingDefault\(第1行\)/);
  assert.match(result.out, /add\(第3行\)/);
  assert.match(result.out, /route\(第4行\)/);
});

function scanFixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-scan-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dir = path.join(base, 'src');
  fs.mkdirSync(dir);
  return { base, dir };
}

function assertIncomplete(dir, reason, env = {}) {
  for (const strict of [true, false]) {
    const result = runOps(['scan', dir, ...(strict ? ['--strict'] : [])], env);
    assert.equal(result.code, strict ? 1 : 0, result.out);
    assert.match(result.out, /扫描未完成/);
    assert.match(result.out, reason);
  }
}

test('ops scan 分辨目录为空、没有目标、路径非目录和合法零字节文件', (t) => {
  const { dir } = scanFixture(t);
  assertIncomplete(dir, /无目标文件/);
  const other = path.join(dir, 'ignore.txt');
  fs.writeFileSync(other, 'notJavaScript();');
  assertIncomplete(dir, /非目标扩展名=1/);
  assertIncomplete(other, /路径非目录/);
  fs.writeFileSync(path.join(dir, 'empty.js'), '');
  const result = runOps(['scan', dir, '--strict']);
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /已完成 发现=1 成功读取=1 读取失败=0 跳过=0 目录失败=0/);
});

test('ops scan 纯 mjs 支持顶层 await，嵌套文件逐一检查，绝不执行脚本', (t) => {
  const { dir, base } = scanFixture(t);
  const marker = path.join(base, 'executed');
  fs.mkdirSync(path.join(dir, 'nested'));
  const script = path.join(dir, 'nested', 'run.mjs');
  fs.writeFileSync(script, `import fs from 'node:fs';\nawait Promise.resolve();\nfs.writeFileSync(${JSON.stringify(marker)}, 'ran');\n`);
  const good = runOps(['scan', dir, '--strict', '--no-ignore']);
  assert.equal(good.code, 0, good.out);
  assert.match(good.out, /已完成 发现=1 成功读取=1/);
  fs.appendFileSync(script, 'missingScriptCall();\n');
  const bad = runOps(['scan', dir, '--strict']);
  assert.equal(bad.code, 1, bad.out);
  assert.match(bad.out, /nested\/run\.mjs → missingScriptCall\(第4行\)/);
  assert.equal(runOps(['scan', dir]).code, 0);
  fs.writeFileSync(path.join(dir, 'run.js'), 'missingBackendCall();');
  fs.writeFileSync(path.join(dir, 'run.json'), 'mustNotAppear();');
  const report = scanDirectory(dir, new Set());
  assert.deepEqual(report.paths, ['nested/run.mjs', 'run.js']);
  assert.deepEqual(report.lines, ['nested/run.mjs → missingScriptCall(第4行)', 'run.js → missingBackendCall(第1行)']);
  assert.equal(report.total, 2);
  assert.equal(report.excluded, 1);
  assert.equal(fs.existsSync(marker), false);
});

// 不依赖宿主权限。只给被测 CLI 子进程预加载故障，保留原有的 NODE_OPTIONS。
for (const fault of ['目录拒读', '文件拒读', '列出后消失']) {
  test(`ops scan ${fault}即使其余文件都已读也要报告未完成`, (t) => {
    const { dir } = scanFixture(t);
    const directory = fault === '目录拒读';
    const file = path.join(dir, directory ? 'hidden' : 'hidden.mjs');
    if (directory) fs.mkdirSync(file);
    fs.writeFileSync(directory ? path.join(file, 'bad.js') : file, 'hiddenCall();');
    fs.writeFileSync(path.join(dir, 'ok.js'), '');
    const method = directory ? 'readdirSync' : 'openSync';
    const preload = `
      import fs from 'node:fs';
      const original = fs.${method};
      fs.${method} = (name, ...args) => {
        if (name === ${JSON.stringify(file)}) {
          if (${fault === '列出后消失'}) fs.unlinkSync(name);
          else throw Object.assign(new Error('denied'), { code: 'EACCES' });
        }
        return original(name, ...args);
      };`;
    const env = { NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --import=data:text/javascript;base64,${Buffer.from(preload).toString('base64')}` };
    for (const strict of [true, false]) {
      if (fault === '列出后消失') fs.writeFileSync(file, 'hiddenCall();');
      const result = runOps(['scan', dir, ...(strict ? ['--strict'] : [])], env);
      assert.equal(result.code, strict ? 1 : 0, result.out);
      assert.match(result.out, /扫描未完成/);
      assert.match(result.out, directory
        ? /发现=1 成功读取=1 读取失败=0 跳过=0 目录失败=1/
        : /发现=2 成功读取=1 读取失败=1 跳过=0 目录失败=0/);
      assert.match(result.out, fault === '列出后消失' ? /hidden\.mjs \(ENOENT\)/ : /hidden(?:\.mjs)? \(EACCES\)/);
      assert.doesNotMatch(result.out, /hiddenCall/);
    }
  });
}

test('ops scan 拒绝链接根和子链接，明确跳过，不能读到外部文件', (t) => {
  const { dir, base } = scanFixture(t);
  const outside = path.join(base, 'outside');
  const link = path.join(dir, 'link');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'bad.mjs'), 'outsideCall();');
  fs.writeFileSync(path.join(dir, 'ok.js'), '');
  fs.symlinkSync(outside, link, 'junction');
  if (process.platform !== 'win32') fs.symlinkSync(path.join(outside, 'bad.mjs'), path.join(dir, 'alias.js'));
  const report = scanDirectory(dir, new Set());
  assert.deepEqual(report.paths, ['ok.js']);
  assert.equal(report.total, 0);
  assert.equal(report.skipped.length, process.platform === 'win32' ? 1 : 2);
  assert.equal(report.discovered, report.files + report.readErrors.length + report.skipped.length);
  assertIncomplete(dir, /跳过: link \(SYMLINK\)/);
  assertIncomplete(link, /目录枚举失败: \. \(SYMLINK\)/);
});

test('ops scan 识别内建构造器和同块多变量声明，另一作用域的同名调用仍报警', (t) => {
  const { dir } = scanFixture(t);
  fs.writeFileSync(path.join(dir, 'calls.js'), [
    'function first() { let listener, timer, settle; settle(); }',
    'new DOMException(); new Float32Array(2);',
    'function second() { settle(); }'
  ].join('\n'));
  assert.deepEqual(scanDirectory(dir, new Set()).lines, ['calls.js → settle(第3行)']);
});

test('ops audit 语法巡检仅检查 src、ui 的 js/mjs，拒绝语法错误且不运行顶层代码', (t) => {
  const { dir, base } = scanFixture(t);
  for (const name of ['ui', 'scripts']) fs.mkdirSync(path.join(base, name));
  fs.writeFileSync(path.join(dir, 'good.mjs'), 'await Promise.resolve(); throw Error("must not run");');
  fs.writeFileSync(path.join(base, 'ui', 'good.js'), 'export default 1;');
  fs.writeFileSync(path.join(base, 'ui', 'bad.mjs'), 'export const ;');
  fs.writeFileSync(path.join(base, 'scripts', 'ignored.mjs'), 'export const ;');
  const { reports, errors } = checkSourceSyntax(base, process.execPath);
  assert.deepEqual(reports.map((report) => report.paths), [['good.mjs'], ['bad.mjs', 'good.js']]);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^ui\/bad\.mjs/);
});

test('ops scan 后端与发布脚本逐根对照独立清单，门禁分别严格检查', () => {
  const gate = fs.readFileSync(path.join(repo, 'scripts/release-check.mjs'), 'utf8');
  assert.match(gate, /\['src\/ops\.js', 'scan', '--strict'\]/);
  assert.match(gate, /\['src\/ops\.js', 'scan', 'scripts', '--strict'\]/);
  for (const name of ['src', 'scripts']) {
    const dir = path.join(repo, name);
    const expected = fs.readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.(?:js|mjs)$/.test(entry.name))
      .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join('/')).sort();
    const report = scanDirectory(dir, new Set(KNOWN_IGNORE));
    assert.ok(expected.some((file) => file.endsWith('.mjs')));
    assert.deepEqual(report.paths, expected);
    assert.equal(report.complete, true);
    assert.equal(report.discovered, expected.length);
    assert.equal(report.total, 0, report.lines.join('\n'));
    const result = runOps(['scan', ...(name === 'scripts' ? [name] : []), '--strict']);
    assert.equal(result.code, 0, result.out);
    assert.ok(result.out.includes(`扫描根 ${dir} [.js, .mjs] 已完成 发现=${expected.length} 成功读取=${expected.length} `), result.out);
  }
});

test('ops scan 允许根的父目录别名，但列出后目录被换成外链仍拒绝', (t) => {
  const { base, dir } = scanFixture(t);
  const target = path.join(dir, 'nested');
  const alias = path.join(base, 'alias');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(target);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(target, 'ok.js'), '');
  fs.writeFileSync(path.join(outside, 'ok.js'), 'outsideCall();');
  fs.symlinkSync(dir, alias, 'junction');
  const good = runOps(['scan', path.join(alias, 'nested'), '--strict']);
  assert.equal(good.code, 0, good.out);
  const list = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (name, options) => {
    const entries = list(name, options);
    if (name === target) {
      fs.renameSync(target, path.join(base, 'original'));
      fs.symlinkSync(outside, target, 'junction');
    }
    return entries;
  });
  const report = scanDirectory(dir, new Set());
  assert.equal(report.complete, false);
  assert.equal(report.directoryErrors.length, 1);
  assert.deepEqual(report.paths, []);
  assert.equal(report.total, 0);
});

test('ops scan 打开时核对身份，文件被换掉也不能计入成功读取', (t) => {
  const { base, dir } = scanFixture(t);
  const target = path.join(dir, 'ok.js');
  const replacement = path.join(base, 'replacement.js');
  fs.writeFileSync(target, '');
  fs.writeFileSync(replacement, 'replacementCall();');
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (file, flags, mode) => {
    if (file === target) {
      if (fs.constants.O_NONBLOCK) assert.ok(flags & fs.constants.O_NONBLOCK);
      if (fs.constants.O_NOFOLLOW) assert.ok(flags & fs.constants.O_NOFOLLOW);
      fs.renameSync(target, path.join(base, 'old'));
      fs.renameSync(replacement, target);
    }
    return open(file, flags, mode);
  });
  const report = scanDirectory(dir, new Set());
  assert.equal(report.complete, false);
  assert.deepEqual(report.skipped, [{ file: 'ok.js', code: 'REPLACED' }]);
  assert.equal(report.files, 0);
  assert.equal(report.total, 0);
});

test('ops scan 枚举无异常但漏项或重项，独立目录清单仍拒绝', (t) => {
  const { dir } = scanFixture(t);
  fs.writeFileSync(path.join(dir, 'good.js'), '');
  fs.writeFileSync(path.join(dir, 'hidden.mjs'), 'hiddenCall();');
  for (const duplicate of [true, false]) {
    const preload = `
      import fs from 'node:fs';
      const list = fs.readdirSync;
      fs.readdirSync = (name, options) => {
        const entries = list(name, options);
        if (name !== ${JSON.stringify(dir)}) return entries;
        const good = entries.find((entry) => entry.name === 'good.js');
        return ${duplicate} ? [good, good] : [good];
      };`;
    assertIncomplete(dir, /INVENTORY_MISMATCH/, {
      NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --import=data:text/javascript;base64,${Buffer.from(preload).toString('base64')}`
    });
  }
});

test('ops scan 文件已打开但内容读取失败，不得按空文件计入成功', (t) => {
  const { dir } = scanFixture(t);
  fs.writeFileSync(path.join(dir, 'denied.mjs'), 'hiddenCall();');
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (fd, ...args) => {
    if (typeof fd === 'number') throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return read(fd, ...args);
  });
  const report = scanDirectory(dir, new Set());
  assert.equal(report.complete, false);
  assert.equal(report.discovered, 1);
  assert.equal(report.files, 0);
  assert.deepEqual(report.readErrors, [{ file: 'denied.mjs', code: 'EACCES' }]);
});
