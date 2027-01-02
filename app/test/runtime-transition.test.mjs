import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const marker = '.runtime-transition.json';
const history = 'history-exclusions.json';

function fixture(t) {
  const parent = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, 'bot-runtime-checkpoint-'));
  t.after(() => {
    assert.equal(fs.realpathSync(dir), dir);
    assert.equal(path.dirname(dir), parent);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const config = { runtime: { paused: true }, asr: { provider: 'openai' } };
  const intervals = [
    { afterExclusiveMs: 10, throughInclusiveMs: 20 },
    { afterExclusiveMs: 30, throughInclusiveMs: null }
  ];
  fs.writeFileSync(path.join(dir, history), JSON.stringify({ version: 1, intervals }));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config));
  return dir;
}

// Child processes evaluate inline modules. Resolve each import relative to this fixture.
const transitionModule = JSON.stringify(new URL('../src/core/runtime-transition.js', import.meta.url).href);
const configModule = JSON.stringify(new URL('../src/core/config.js', import.meta.url).href);
const historyModule = JSON.stringify(new URL('../src/core/history-exclusions.js', import.meta.url).href);
const accessModule = JSON.stringify(new URL('../src/core/access.js', import.meta.url).href);
const appModule = JSON.stringify(new URL('../src/console/app.js', import.meta.url).href);

const prefix = [
  "import fs from 'node:fs';",
  "import assert from 'node:assert/strict';",
  "import path from 'node:path';",
  `import { beginRuntimeTransition as begin, recoverRuntimeTransition as recover, getRuntimeRecovery as status } from ${transitionModule};`,
  `import { getConfig, updateConfig, reloadConfig, readConfigSnapshot } from ${configModule};`,
  `import { readHistoryExclusions, isExcludedHistoryTime } from ${historyModule};`,
  'const dir = process.env.QQ_AGENT_DATA_DIR;',
  "const target = path.join(dir, '.runtime-transition.json');",
  "const history = path.join(dir, 'history-exclusions.json');",
  "const config = path.join(dir, 'config.json');",
  "const code = { code: 'RUNTIME_TRANSITION' };",
  "const install = () => updateConfig({ runtime: { paused: false } }, { protectedWrite: true });"
].join('\n') + '\n';

function child(dir, body, signal = null) {
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', prefix + body], {
    cwd: root,
    env: { ...process.env, QQ_AGENT_DATA_DIR: dir },
    encoding: 'utf8', timeout: 10000
  });
  assert.ifError(out.error);
  assert.equal(out.signal, signal, out.stderr);
  if (!signal) assert.equal(out.status, 0, out.stderr);
}

const kill = "process.kill(process.pid, 'SIGKILL');";
const close = 'tx.closeHistory();';
const write = 'install();';
const installed = 'tx.installed();';
const finish = "fs.unlinkSync = file => { assert.equal(file,target); " + kill + ' }; tx.finish();';
for (const [name, stage, steps] of [
  ['prepared', 'prepared', []],
  ['history rename before checkpoint', 'prepared', [
    'const rename = fs.renameSync; fs.renameSync = (a,b) => { rename(a,b); if (b === history) {' + kill + '} };', close
  ]],
  ['history', 'history', [close]],
  ['config rename before checkpoint', 'history', [close, write]],
  ['config', 'config', [close, write, installed]],
  ['committed', 'committed', [close, write, installed, finish]]
]) {
  test('killed at ' + name + ' remains paused across boots until a fresh plain resume', (t) => {
    const dir = fixture(t);
    child(dir, [
      'assert.equal(recover(), null); getConfig();',
      "const tx = begin('resume-skip');",
      ...steps,
      kill
    ].join('\n'), 'SIGKILL');
    const target = path.join(dir, marker);
    const record = JSON.parse(fs.readFileSync(target, 'utf8'));
    assert.deepEqual(Object.keys(record).sort(), ['action', 'id', 'stage', 'start', 'version']);
    assert.equal(record.stage, stage);
    assert.equal(record.start, 30);
    if (process.platform !== 'win32') assert.equal(fs.statSync(target).mode & 0o777, 0o600);
    const probe = [
      "const saved = [config, history, target].map(file => fs.readFileSync(file, 'utf8'));",
      "assert.deepEqual(recover(), { action: 'resume-skip', stage: " + JSON.stringify(stage) + ' });',
      'assert.equal(getConfig().runtime.paused, true);',
      'assert.equal(reloadConfig().runtime.paused, true);',
      'assert.equal(readConfigSnapshot().config.runtime.paused, true);',
      'assert.deepEqual(recover(),status());',
      'assert.equal(isExcludedHistoryTime(readHistoryExclusions(dir), Date.now()+10000), true);',
      "for (const mode of ['activate','activate-skip','resume-skip']) assert.throws(() => begin(mode), code);",
      "assert.deepEqual([config, history, target].map(file => fs.readFileSync(file, 'utf8')), saved);"
    ].join('\n');
    const files = [path.join(dir, 'config.json'), path.join(dir, history), target];
    const saved = files.map(file => fs.readFileSync(file, 'utf8'));
    child(dir, probe);
    // Include any deferred saves that run as the probe process drains.
    assert.deepEqual(files.map(file => fs.readFileSync(file, 'utf8')), saved);
    child(dir, probe + '\n' + [
      "const tx = begin('resume');",
      "assert.throws(() => begin('resume'), code);",
      'tx.closeHistory(); install(); tx.installed();',
      'assert.equal(getConfig().runtime.paused, true);',
      'tx.finish(); tx.fail(); assert.equal(status(), null);',
      'assert.equal(getConfig().runtime.paused, false);',
      'assert.equal(isExcludedHistoryTime(readHistoryExclusions(dir), Date.now()+10000), false);'
    ].join('\n'));
    assert.equal(fs.existsSync(target), false);
    const { intervals } = JSON.parse(fs.readFileSync(path.join(dir, history)));
    assert.equal(intervals.length, 2);
    assert.deepEqual(intervals[0], { afterExclusiveMs: 10, throughInclusiveMs: 20 });
    assert.equal(intervals[1].afterExclusiveMs, 30);
    assert.ok(intervals[1].throughInclusiveMs > 30);
    child(dir, 'assert.equal(recover(), null); assert.equal(getConfig().runtime.paused, false);');
  });
}

test('invalid, stale and nested operations cannot replace another checkpoint', (t) => {
  const dir = fixture(t);
  child(dir, [
    "for (const action of [undefined, null, '', 'constructor', 'pause']) assert.throws(() => begin(action), code);",
    'assert.equal(fs.existsSync(target), false);',
    "const old = begin('activate-skip');",
    'assert.throws(() => old.closeHistory(), code);',
    'assert.throws(() => old.finish(), code);',
    'assert.throws(() => recover(), code);',
    "const original = fs.readFileSync(history, 'utf8');",
    'old.installed(); old.fail(); old.fail();',
    "assert.deepEqual(status(), {action:'activate-skip',stage:'config'});",
    "assert.equal(fs.readFileSync(history,'utf8'), original);",
    "const tx = begin('resume'); old.fail(); assert.throws(() => old.finish(), code);",
    'tx.closeHistory(); tx.installed(); tx.finish(); old.fail(); tx.fail();',
    "const ok = begin('activate'); ok.installed(); ok.finish(); assert.equal(status(),null);"
  ].join('\n'));
});

test('rollback after config install preserves pause and history without rewriting either file', (t) => {
  const dir = fixture(t);
  child(dir, [
    'getConfig();',
    "const tx = begin('resume'); tx.closeHistory(); install(); tx.installed();",
    "const raw = [config,history,target].map(file => fs.readFileSync(file, 'utf8'));",
    "assert.equal(JSON.parse(raw[0]).runtime.paused,false);",
    'tx.fail(); tx.fail();',
    "assert.deepEqual(status(), { action: 'resume', stage: 'config' });",
    'assert.equal(getConfig().runtime.paused,true);',
    'assert.equal(readConfigSnapshot().config.runtime.paused,true);',
    'assert.equal(isExcludedHistoryTime(readHistoryExclusions(dir),Date.now()+10),true);',
    "assert.deepEqual([config,history,target].map(file => fs.readFileSync(file, 'utf8')), raw);"
  ].join('\n'));
});

test('faults before/after checkpoint rename and during marker removal fail closed', (t) => {
  const dir = fixture(t);
  child(dir, [
    'const rename = fs.renameSync;',
    "const error = () => { throw new Error('private-sentinel'); };",
    "const clean = err => err.code === code.code && !String(err).includes('sentinel') && !err.cause;",
    'fs.renameSync = error;',
    "assert.throws(() => begin('resume'), clean); assert.equal(status(), null);",
    "fs.renameSync = (a,b) => { rename(a,b); error(); };",
    "assert.throws(() => begin('resume'), clean);",
    "assert.deepEqual(status(), { action:'resume', stage:'prepared' });",
    'fs.renameSync = rename;',
    "const tx = begin('resume');",
    'fs.renameSync = error;',
    "assert.throws(() => tx.closeHistory(), { code: 'HISTORY_EXCLUSION_STATE_ERROR' }); tx.fail();",
    'fs.renameSync = rename;',
    "const tx2 = begin('resume'); tx2.closeHistory(); tx2.installed();",
    'const unlink = fs.unlinkSync; fs.unlinkSync = error;',
    'assert.throws(() => tx2.finish(), clean); tx2.fail(); fs.unlinkSync = unlink;',
    "assert.deepEqual(status(), { action:'resume', stage:'committed' });",
    'assert.equal(fs.readdirSync(dir).some(x => x.endsWith(".tmp")), false);'
  ].join('\n'));
});

test('malformed or foreign checkpoint is never silently replaced or removed', (t) => {
  const dir = fixture(t);
  child(dir, [
    "const tx = begin('resume');",
    "fs.writeFileSync(target,'private-sentinel');",
    'assert.throws(() => tx.closeHistory(), code); tx.fail(); tx.fail();',
    'assert.throws(() => recover(), code);',
    "assert.throws(() => begin('resume'), code);",
    "assert.equal(fs.readFileSync(target, 'utf8'), 'private-sentinel');"
  ].join('\n'));
  child(dir, "assert.throws(() => recover(), code);");
  if (process.platform !== 'win32') {
    fs.unlinkSync(path.join(dir, marker));
    fs.symlinkSync(history, path.join(dir, marker));
    child(dir, "assert.throws(() => recover(), code); assert.throws(() => begin('activate'), code);");
  }
});

test('a reinstalled copy with the same contents has no authority over this operation', (t) => {
  const dir = fixture(t);
  child(dir, [
    "const tx = begin('resume'); tx.closeHistory(); tx.installed();",
    "const other = path.join(dir,'other-marker');",
    'fs.copyFileSync(target,other); fs.renameSync(other,target);',
    'assert.throws(() => tx.finish(), code); tx.fail(); tx.fail();',
    'assert.throws(() => recover(), code);',
    "assert.throws(() => begin('resume'), code);",
    'assert.equal(fs.existsSync(target), true);'
  ].join('\n'));
});

test('a replaced history range cannot be closed by a stale operation', (t) => {
  const dir = fixture(t);
  child(dir, [
    "const tx = begin('resume');",
    "const newer = JSON.parse(fs.readFileSync(history,'utf8'));",
    'newer.intervals[1].afterExclusiveMs += 10;',
    'fs.writeFileSync(history,JSON.stringify(newer));',
    'assert.throws(() => tx.closeHistory(), code); tx.fail();',
    "assert.throws(() => recover(), { code: 'HISTORY_EXCLUSION_STATE_ERROR' });",
    "assert.deepEqual(JSON.parse(fs.readFileSync(history,'utf8')),newer);"
  ].join('\n'));
});

test('process-only pause gates live reads and canRun, changes generation once and does not survive restart', (t) => {
  const dir = fixture(t);
  child(dir, `
    import { holdRuntimePause, getConfigGeneration, loadConfig } from ${configModule};
    import { canRun } from ${accessModule};
    getConfig();
    updateConfig({
      runtime: { paused: false, mode: 'active' },
      allow: { groups: ['12345'] }, timeControl: { enabled: false }
    }, { protectedWrite: true });
    const raw = fs.readFileSync(config, 'utf8');
    const generation = getConfigGeneration();
    assert.equal(canRun('group:12345'), true);
    holdRuntimePause(false);
    assert.equal(getConfigGeneration(), generation);
    holdRuntimePause(true);
    holdRuntimePause(true);
    assert.equal(getConfigGeneration(), generation + 1);
    assert.equal(getConfig().runtime.paused, true);
    assert.equal(loadConfig().runtime.paused, true);
    assert.equal(readConfigSnapshot().config.runtime.paused, true);
    assert.equal(readConfigSnapshot().diskText, raw);
    assert.equal(canRun('group:12345'), false);
    assert.equal(status(), null);
    holdRuntimePause(false);
    holdRuntimePause(false);
    assert.equal(getConfigGeneration(), generation + 2);
    assert.equal(canRun('group:12345'), true);
    holdRuntimePause(true);
    assert.equal(reloadConfig().runtime.paused, true);
    assert.equal(fs.readFileSync(config, 'utf8'), raw);
    assert.equal(fs.existsSync(target), false);
  `);
  child(dir, 'assert.equal(recover(), null); assert.equal(getConfig().runtime.paused, false);');
});

test('clearing the process pause cannot release a pending transition', (t) => {
  const dir = fixture(t);
  child(dir, `
    import { holdRuntimePause } from ${configModule};
    getConfig(); install();
    holdRuntimePause(true);
    const tx = begin('resume'); tx.closeHistory(); tx.fail();
    holdRuntimePause(false);
    assert.equal(getConfig().runtime.paused, true);
    assert.equal(reloadConfig().runtime.paused, true);
    assert.equal(readConfigSnapshot().config.runtime.paused, true);
    assert.equal(JSON.parse(fs.readFileSync(config, 'utf8')).runtime.paused, false);
    const retry = begin('resume'); retry.closeHistory(); retry.installed(); retry.finish();
    assert.equal(getConfig().runtime.paused, false);
  `);
});

test('a second open window or a reinstalled history file invalidates the entire pending close', (t) => {
  for (const change of [
    `const state = JSON.parse(fs.readFileSync(history, 'utf8'));
     state.intervals.push({ afterExclusiveMs: 60, throughInclusiveMs: null });
     fs.writeFileSync(history, JSON.stringify(state));`,
    `fs.copyFileSync(history, history + '.other');
     fs.renameSync(history + '.other', history);`
  ]) {
    const dir = fixture(t);
    child(dir, `
      const tx = begin('resume');
      ${change}
      const raw = fs.readFileSync(history, 'utf8');
      assert.throws(() => tx.closeHistory(), code);
      tx.fail();
      assert.equal(fs.readFileSync(history, 'utf8'), raw);
      assert.equal(status().stage, 'prepared');
    `);
  }
});

test('a history edit during temporary file flush is preserved and blocks the transition', (t) => {
  const dir = fixture(t);
  child(dir, `
    const tx = begin('resume');
    const newer = JSON.parse(fs.readFileSync(history, 'utf8'));
    newer.intervals[0].throughInclusiveMs = 25;
    const fsync = fs.fsyncSync;
    fs.fsyncSync = fd => {
      fsync(fd); fs.fsyncSync = fsync;
      fs.writeFileSync(history, JSON.stringify(newer));
    };
    assert.throws(() => tx.closeHistory());
    tx.fail();
    assert.deepEqual(JSON.parse(fs.readFileSync(history, 'utf8')), newer);
    assert.equal(fs.readdirSync(dir).some(file => file.endsWith('.tmp')), false);
  `);
});

test('multiple unsorted open windows stay excluded until explicit resume, preserving closed ranges and gaps', (t) => {
  const dir = fixture(t);
  const intervals = [
    { afterExclusiveMs: 80, throughInclusiveMs: null },
    { afterExclusiveMs: 10, throughInclusiveMs: 20 },
    { afterExclusiveMs: 30, throughInclusiveMs: null },
    { afterExclusiveMs: 30, throughInclusiveMs: 45 }
  ];
  fs.writeFileSync(path.join(dir, history), JSON.stringify({ version: 1, intervals }));
  child(dir, `
    Date.now = () => 100;
    const tx = begin('resume'); tx.closeHistory(); tx.fail();
    assert.equal(isExcludedHistoryTime(readHistoryExclusions(dir), 101), true);
  `);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, marker))).start, 30);
  child(dir, `
    recover();
    const state = readHistoryExclusions(dir);
    for (const time of [11, 20, 31, 80, 101, 200]) assert.equal(isExcludedHistoryTime(state, time), true);
    for (const time of [10, 21, 30]) assert.equal(isExcludedHistoryTime(state, time), false);
    Date.now = () => 200;
    const tx = begin('resume'); tx.closeHistory(); tx.installed(); tx.finish();
    const done = readHistoryExclusions(dir);
    assert.equal(isExcludedHistoryTime(done, 200), true);
    assert.equal(isExcludedHistoryTime(done, 201), false);
    assert.ok(done.intervals.every(row => row.throughInclusiveMs !== null));
    assert.deepEqual(done.intervals[1], { afterExclusiveMs: 10, throughInclusiveMs: 20 });
    assert.deepEqual(done.intervals[3], { afterExclusiveMs: 30, throughInclusiveMs: 45 });
  `);
});

test('a backwards clock on retry cannot shorten an already excluded window', (t) => {
  const dir = fixture(t);
  child(dir, `
    Date.now = () => 200;
    const tx = begin('resume'); tx.closeHistory(); tx.fail();
    Date.now = () => 150;
    const retry = begin('resume'); retry.closeHistory(); retry.installed(); retry.finish();
    assert.equal(isExcludedHistoryTime(readHistoryExclusions(dir), 200), true);
    assert.equal(isExcludedHistoryTime(readHistoryExclusions(dir), 201), false);
  `);
});

test('a same-inode, same-id stage rewrite cannot be adopted on failure', (t) => {
  const dir = fixture(t);
  child(dir, `
    const tx = begin('resume');
    const forged = JSON.parse(fs.readFileSync(target, 'utf8'));
    forged.stage = 'committed';
    fs.writeFileSync(target, JSON.stringify(forged) + '\\n');
    assert.throws(() => tx.closeHistory(), code); tx.fail();
    assert.equal(status().stage, 'prepared');
    assert.throws(() => recover(), code);
    assert.throws(() => begin('resume'), code);
    assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), forged);
  `);
});

test('a copy swapped in at history rename cannot become the new trusted baseline', (t) => {
  const dir = fixture(t);
  child(dir, `
    const tx = begin('resume');
    const rename = fs.renameSync;
    fs.renameSync = (a,b) => {
      rename(a,b);
      if (b === history) {
        fs.copyFileSync(history, history + '.other');
        rename(history + '.other', history);
      }
    };
    assert.throws(() => tx.closeHistory());
    tx.fail();
    assert.equal(status().stage, 'prepared');
    assert.equal(isExcludedHistoryTime(readHistoryExclusions(dir), Date.now() + 1000), true);
  `);
});

test('a substituted checkpoint during history flush blocks the history rename', (t) => {
  const dir = fixture(t);
  child(dir, `
    const tx = begin('resume');
    const raw = fs.readFileSync(history, 'utf8');
    const fsync = fs.fsyncSync;
    fs.fsyncSync = fd => {
      fsync(fd); fs.fsyncSync = fsync;
      fs.copyFileSync(target, target + '.other');
      fs.renameSync(target + '.other', target);
    };
    assert.throws(() => tx.closeHistory());
    tx.fail();
    assert.equal(fs.readFileSync(history, 'utf8'), raw);
    assert.throws(() => begin('resume'), code);
  `);
});

test('a history swap during the committed checkpoint keeps the marker and process paused', (t) => {
  const dir = fixture(t);
  child(dir, `
    const tx = begin('resume'); tx.closeHistory(); tx.installed();
    const rename = fs.renameSync;
    fs.renameSync = (a,b) => {
      rename(a,b);
      if (b === target) {
        fs.copyFileSync(history, history + '.other');
        rename(history + '.other', history);
      }
    };
    assert.throws(() => tx.finish(), code);
    tx.fail();
    assert.equal(status().stage, 'committed');
    assert.equal(fs.existsSync(target), true);
  `);
});

test('createApp reads pending stop before a debounced migration can change disk', (t) => {
  const dir = fixture(t);
  const configFile = path.join(dir, 'config.json');
  const source = JSON.stringify({ runtime: { mode: 'active', paused: false },
    asr: { provider: 'openai' }, api: { priceRemoteUrl: 'off' } });
  fs.writeFileSync(configFile, source);
  child(dir, "begin('resume-skip');" + kill, 'SIGKILL');
  child(dir, [
    `const { createApp } = await import(${appModule});`,
    "const app = createApp({ log() {} });",
    "try {",
    "  assert.equal(app.orchestrator.paused, true);",
    "  assert.equal(app.getConfig().runtime.paused, true);",
    "  assert.ok(app.getConfig() === app.getConfig());",
    "  await new Promise(resolve => setTimeout(resolve, 550));",
    "} finally { await app.stop(); }"
  ].join('\n'));
  assert.equal(fs.readFileSync(configFile, 'utf8') === source, true);
});

for (const [why, value] of [
  ['syntax', 'not-json'], ['shape', '[]'], ['missing', null],
  ['bad-mode', '{"runtime":{"mode":"unknown"}}'], ['bad-pause', '{"runtime":{"paused":"false"}}']
]) {
  test('cold boot refuses a ' + why + ' configuration with an interrupted control', t => {
    const dir = fixture(t);
    const configFile = path.join(dir, 'config.json');
    child(dir, "begin('resume-skip');" + kill, 'SIGKILL');
    const pending = fs.readFileSync(path.join(dir, marker));
    if (value === null) fs.unlinkSync(configFile);
    else fs.writeFileSync(configFile, value);
    const files = fs.readdirSync(dir).sort();
    child(dir, [
      'recover();',
      'assert.throws(() => getConfig(), code);',
      'assert.throws(() => getConfig(), code);'
    ].join('\n'));
    assert.deepEqual(fs.readdirSync(dir).sort(), files);
    assert.deepEqual(fs.readFileSync(path.join(dir, marker)), pending);
    if (value === null) assert.equal(fs.existsSync(configFile), false);
    else assert.equal(fs.readFileSync(configFile, 'utf8'), value);
  });
}

test('a confirmed fresh install may lack configuration only until installation', t => {
  const dir = fixture(t);
  const configFile = path.join(dir, 'config.json');
  fs.unlinkSync(configFile);
  child(dir, "getConfig(); begin('activate', true);" + kill, 'SIGKILL');
  child(dir, [
    "assert.equal(recover().stage, 'prepared');",
    'assert.equal(getConfig().runtime.paused, true);',
    'assert.equal(readConfigSnapshot().diskText, null);',
    "const tx = begin('resume', true); tx.closeHistory(); install(); tx.installed();",
    kill
  ].join('\n'), 'SIGKILL');
  assert.equal(JSON.parse(fs.readFileSync(configFile)).runtime.paused, false);
  fs.unlinkSync(configFile);
  child(dir, "assert.equal(recover().stage, 'config'); assert.throws(() => getConfig(), code);");
  assert.equal(fs.existsSync(configFile), false);
});
