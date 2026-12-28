import fs from 'node:fs';
import path from 'node:path';

export async function testCandidate({ workDir, networkSettings }, { command }) {
  const npm = String(
    process.env.QQ_AGENT_UPDATE_NPM
    || path.join(path.dirname(process.execPath), 'npm')
  );
  if (!fs.existsSync(npm)) throw new Error('The deployed Node.js runtime does not include npm');
  const runtimeEnv = {};
  await command(npm, [
    'ci',
    // devDeps（eslint/globals）只服务本仓开发与 CI；更新器临时目录装运行时依赖即可，
    // 否则每次自动更新都多拉几十 MB（改进方案 D6）。测试需要 devDeps 的用例必须自带缺件跳过。
    '--omit=dev',
    '--ignore-scripts',
    '--prefer-offline',
    '--no-audit',
    '--fund=false',
    `--fetch-retries=${networkSettings.networkRetries}`,
    `--fetch-retry-mintimeout=${networkSettings.retryBaseMs}`,
    `--fetch-retry-maxtimeout=${networkSettings.retryMaxMs}`
  ], {
    cwd: workDir,
    timeout: 10 * 60 * 1000,
    env: runtimeEnv
  });
  const tests = fs.readdirSync(path.join(workDir, 'test'))
    .filter((name) => name.endsWith('.test.mjs'))
    .sort()
    .map((name) => path.join('test', name));
  if (!tests.length) throw new Error('Missing candidate tests');
  const testDataDir = path.join(workDir, '.auto-update-test-data');
  // 用例自己的临时目录走 os.tmpdir()：指到工作目录里，随工作目录一起删掉。
  // 不然每次更新都会给系统 /tmp 留十几个 qq-* 残渣目录（用例跑挂了就没有 after 钩子清理）。
  const testTmpDir = path.join(workDir, '.auto-update-test-tmp');
  fs.mkdirSync(testDataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(testTmpDir, { recursive: true, mode: 0o700 });
  const testEnv = {
    ...runtimeEnv,
    NODE_ENV: 'test',
    QQ_AGENT_DATA_DIR: testDataDir,
    TMPDIR: testTmpDir,
    TMP: testTmpDir,
    TEMP: testTmpDir,
    // 与 scripts/test-suite.mjs（CI/Release 走它）同口径：关掉启动期真实索引/网络探测，
    // 并限制并发，避免更新器在离线/小机器上因端口和探测超时被误判为候选版本坏了。
    QQ_AGENT_SKIP_INDEX_WARM: '1',
    QQ_AGENT_SKIP_NETWORK_PROBES: '1'
  };
  // 强制 TAP：默认 reporter 在管道里可能是 spec（✔/✖），failureDetail 解析不到失败项，
  // 只能回退成输出尾部——#50 的日志就是这样把「install-oneclick 假红」显示成狼人杀用例。
  await command(process.execPath, ['--test-concurrency=4', '--test', '--test-reporter=tap', ...tests], {
    cwd: workDir,
    timeout: 20 * 60 * 1000,
    env: testEnv
  });
  await command(process.execPath, ['--check', 'src/server.js'], { cwd: workDir });
  await command(process.execPath, ['--check', 'scripts/auto-update.mjs'], { cwd: workDir });

  // ── 与 CI（.github/workflows/ci.yml 的 test job）对齐的其余门禁 ──
  // 原来只跑 `node --test test/*.test.mjs`，于是"提示词 / 渲染 / 滚动 / 用量端到端"这几条
  // 与 UI 直接相关的回归**在更新器这一层没有任何覆盖**：它们都是纯 Node + 本仓源码
  // （不 import happy-dom / eslint 这些 devDeps），--omit=dev 下照样能跑，却漏在门外
  // ——UI 类回归因此能绕过自动更新直接上线（2026-10；CI 早就拦得住，更新器没有）。
  // 逐个按文件是否存在执行：真实候选树是完整 checkout，只有测试替身的最小树会缺文件；
  // 真缺了，发布前置闸门（release.yml 的 verify job）与 CI 也会红，这里不重复兜底。
  //
  // 这里**刻意不跑 `npm run lint`**：按 D6 更新器用 `npm ci --omit=dev`，装不了 eslint，
  // 硬加会让每次自动更新都失败。lint 由 CI 的 lint job 与发布前置闸门
  // （release.yml 的 verify job，用完整依赖跑 `npm run lint`）覆盖；更新器部署的又只可能是
  // "已经过发布闸门"的 Release——所以这条不是漏测（别下一个人再提一遍）。
  for (const [script, timeout] of [
    ['test/test-prompt.mjs', 5 * 60 * 1000],
    ['test/render-test.mjs', 10 * 60 * 1000],
    ['test/scroll-test.mjs', 5 * 60 * 1000],
    ['test/usage-e2e.mjs', 10 * 60 * 1000],
    ['test/local/run.mjs', 10 * 60 * 1000]
  ]) {
    if (!fs.existsSync(path.join(workDir, script))) {
      console.log(`[auto-update] 跳过 ${script}（候选树里没有这个文件）`);
      continue;
    }
    await command(process.execPath, [script], { cwd: workDir, timeout, env: testEnv });
  }
  // CI 的静态门禁：未定义调用扫描（node src/ops.js scan --strict）。纯 Node，不依赖 devDeps。
  if (fs.existsSync(path.join(workDir, 'src', 'ops.js'))) {
    await command(process.execPath, ['src/ops.js', 'scan', '--strict'], {
      cwd: workDir,
      timeout: 5 * 60 * 1000
    });
  } else {
    console.log('[auto-update] 跳过 src/ops.js scan --strict（候选树里没有这个文件）');
  }
  // 两个目录必须在 deploy.sh 之前删掉：它 rsync 的是整个 checkout（根目录多什么就被部署什么）
  fs.rmSync(testDataDir, { recursive: true, force: true });
  fs.rmSync(testTmpDir, { recursive: true, force: true });
  return runtimeEnv;
}
