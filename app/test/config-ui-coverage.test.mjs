// 配置树 ↔ 控制台入口的覆盖率守卫（2026-11-04）。
//
// 背景：上一轮审查把“配置能保存、功能能跑”当成了“控制台有入口”，没有做配置树和 UI 的
// 全量对照，漏掉了一批只能手改 config.json 的功能。这里做两件事：
//   1) 叶子名扫描：默认配置里出现、但 UI 源码里完全没出现的键，必须显式列入白名单；
//      以后新增“唯一叶子名”的配置却忘了加入口，这条会直接红。
//   2) 关键入口点名：本轮补齐的控件必须有稳定 id，且保存代码必须读取同一个 id；
//      删除、改名或只删渲染保留保存都会红。
//
// 局限：叶子名扫描对 `enabled`/`mode`/`groups`/`apiKeyHost` 这类通用名会假绿，
// 所以本轮新增项另外由第 2 条的 required 控件与保存 selector 列表兜底；
// 实际保存映射由 test/render-test.mjs 的“新增入口的保存映射”用例负责。
import { settingsPage, settingsDom } from './helpers/settings-behavior.mjs';
import { appPage, appDom } from './helpers/app-behavior.mjs';
import assert from 'node:assert/strict';
import { parse } from 'espree';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG } from '../src/core/config-legacy.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UI = path.join(ROOT, 'ui');

// 故意的配置面：安全边界、部署参数、内部实现细节。
// 这些项不提供控制台入口是有意为之；新增项请先想清楚为什么不该在控制台改。
const CONFIG_ONLY = new Set([
  'tts.apiKeyService',                 // TTS Key 归属的内部标记
  'security.allowPrivateImageHosts',   // SSRF 例外：安全边界，只允许手改后重载
  'security.allowFakeIpDns',
  'security.fakeIpCidrs',
  'onebot.httpAccessToken',            // 控件存在，但字段名只在保存代码里出现（叶子名扫描的已知盲区）
  'customPersonas',                    // 人设页通过 /api/persona-templates 管理，不在 UI 源码里出现该键名
  'plugins.mirrorPrefixes',            // 包镜像源：供应链边界
  'store.batchLimit',                  // 未读扫描的内部上限，不是用户可理解的旋钮
  'store.batchMaxChars',
  'skills.allowPrivateIndex',          // 自建/局域网索引：安全边界
  'server.strictPort',                 // 监听/反代/单实例属于部署参数
  'server.trustedProxies',
  'server.singleInstanceLock',
  'platform.legacyToyTools'            // 杂项玩具工具（translate_text/dice）的裁减开关，仅手改
]);

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(file, out);
    else if (/\.(js|html)$/.test(entry.name)) out.push(file);
  }
  return out;
}

// Parse comments file by file. A glob in a line comment (roles/*.md)
// must never hide a control in a different module.
function codeWithoutComments(file) {
  const source = fs.readFileSync(file, 'utf8');
  if (file.endsWith('.html')) return source.replace(/<!--[\s\S]*?-->/g, ' ');
  const { comments } = parse(source, { ecmaVersion: 'latest', sourceType: 'module', comment: true, range: true });
  const parts = [];
  let from = 0;
  for (const { range: [start, end] } of comments) {
    parts.push(source.slice(from, start));
    from = end;
  }
  return [...parts, source.slice(from)].join(' ');
}

function leafPaths(value, prefix = '', out = []) {
  for (const [key, child] of Object.entries(value || {})) {
    const full = prefix ? `${prefix}.${key}` : key;
    if (child && typeof child === 'object' && !Array.isArray(child)) leafPaths(child, full, out);
    else out.push(full);
  }
  return out;
}

test('默认配置的每个叶子键都能在控制台源码里找到，或显式声明为配置面', () => {
  const uiCode = walk(UI).map(codeWithoutComments).join('\n');
  const missing = leafPaths(DEFAULT_CONFIG).filter((full) => {
    const leaf = full.split('.').pop();
    return !uiCode.includes(leaf);
  });
  const unexpected = missing.filter((full) => !CONFIG_ONLY.has(full));
  assert.deepEqual(unexpected, [],
    `这些配置键在控制台源码里完全找不到，也没有列入 CONFIG_ONLY：${unexpected.join(', ')}`);
});

test('本轮补齐的设置入口都有稳定控件（删改会红）', () => {
  const required = {
    'pages/chat.js': [
      'cfg-failure-notice', 'cfg-failure-notice-cooldown',
      'cfg-pro-followup-delay', 'cfg-pro-followup-cooldown',
      'cfg-humanize-sleep-start', 'cfg-humanize-sleep-end', 'cfg-humanize-cap',
      'cfg-humanize-max-bubbles', 'cfg-humanize-actions-max',
      'cfg-humanize-cooldown-sticker', 'cfg-humanize-cooldown-poke',
      'cfg-humanize-cooldown-voice', 'cfg-humanize-cooldown-react',
      'cfg-context-layering', 'cfg-context-layer-messages', 'cfg-context-layer-chars',
      'cfg-sticker-collect-max-perchat',
      'cfg-direct-wake-delay', 'cfg-burst-merge-delay', 'cfg-burst-merge-enabled',
      'cfg-recall-sync-enabled', 'cfg-max-batch-wait', 'chat-decision-history'
    ],
    'pages/settings-extensions.js': [
      'cfg-admin-group-commands', 'cfg-admin-group-chats'
    ],
    'pages/moments.js': [
      'cfg-moments-visibility', 'cfg-moments-target-uins', 'cfg-moments-max-prompt', 'cfg-qzi-decision-rounds',
      'cfg-qzi-active-start', 'cfg-qzi-active-end', 'cfg-digest-max'
    ],
    'pages/life-feed.js': ['cfg-lifefeed-rss-urls', 'cfg-lifefeed-rss-per-forage', 'cfg-lifefeed-cooldown'],
    'pages/living-memory.js': ['lm-auto-capture', 'lm-capture-idle', 'lm-rrf-k', 'lm-recent-memory-count'],
    'pages/settings-voice.js': [
      'cfg-asr-max-perchat', 'cfg-tts-max', 'cfg-tts-max-perchat',
      'cfg-img-response-format', 'cfg-img-timeout'
    ]
  };
  for (const [file, ids] of Object.entries(required)) {
    const source = fs.readFileSync(path.join(UI, file), 'utf8');
    // settingCheck() 等辅助函数会动态拼 id，不能只匹配字面量 id="..."；
    // 但也不能退化成 source.includes(id) —— 那样只看保存代码 `$('#id')` 也会假绿。
    const rendered = (id) => source.includes(`id="${id}"`)
      || source.includes(`settingCheck('${id}'`)
      || source.includes(`settingCheck("${id}"`);
    const absent = ids.filter((id) => !rendered(id));
    assert.deepEqual(absent, [], `${file} 缺少控件：${absent.join(', ')}`);
  }
});

test('告警页按当前配置回填自动释放天数，保存读取同一控件且保留同级字段', appDom, async t => {
  const { w, state, $, $$ } = appPage(t);
  const writes = [];
  let refreshed = 0;
  state.config = { outbox: { unknownAutoReleaseDays: 6, other: 'unchanged' } };
  w.api = async (url, options) => {
    const config = JSON.parse(options.body);
    writes.push({ url, method: options.method, outbox: config.outbox });
    return { config };
  };
  w.loadIncidentFeaturePage = async () => { refreshed += 1; };
  for (const [initial, input, expected] of [[6, 0, 0], [0, 17, 17], [17, 91, 90]]) {
    w.renderIncidentFeaturePageImpl(state.config, {});
    const fields = $$('#incident-page #cfg-outbox-auto-release');
    assert.equal(fields.length, 1);
    assert.equal(fields[0].value, String(initial));
    fields[0].value = String(input);
    $('#incident-feature-save').click();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(writes.shift(), {
      url: '/api/config', method: 'POST', outbox: { unknownAutoReleaseDays: expected, other: 'unchanged' }
    });
    assert.equal(state.config.outbox.unknownAutoReleaseDays, expected);
  }
  assert.equal(writes.length, 0);
  assert.equal(refreshed, 3);
});

test('新增控件的保存代码读取同一个 id（渲染删了/保存改名都会红）', () => {
  const selectors = new Set();
  // Parse only the save entry and its own leaf modules. Comments and examples are not reads.
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'CallExpression') {
      const first = node.arguments[0];
      if (first?.type === 'Literal' && typeof first.value === 'string' && first.value.startsWith('#cfg-')) {
        selectors.add(first.value.slice(1));
      }
    }
    if (node.type === 'UnaryExpression' && node.operator === 'delete') {
      const obj = node.argument.object;
      assert.ok(!(obj?.object?.name === 'patch' && obj?.property?.name === 'store'), '无效的存储补丁删除');
    }
    for (const child of Object.values(node)) visit(child);
  }
  for (const file of walk(path.join(UI, 'pages'))) {
    const rel = path.relative(path.join(UI, 'pages'), file).split(path.sep).join('/');
    if (rel !== 'settings-save.js' && !rel.startsWith('settings-save/')) continue;
    visit(parse(fs.readFileSync(file, 'utf8'), { sourceType: 'module', ecmaVersion: 'latest' }));
  }
  const saveIds = [
    'cfg-mt-enrich-timeout', 'cfg-lifefeed-rss-urls', 'cfg-lifefeed-rss-per-forage',
    'cfg-moments-visibility', 'cfg-moments-target-uins', 'cfg-moments-max-prompt',
    'cfg-qzi-decision-rounds', 'cfg-qzi-active-start', 'cfg-qzi-active-end',
    'cfg-digest-max', 'cfg-lifefeed-cooldown',
    'cfg-mem-handoff-ttl', 'cfg-mem-handoff-max',
    'cfg-mute-enabled', 'cfg-mute-dryrun', 'cfg-mute-max', 'cfg-mute-cooldown', 'cfg-mute-daily',
    'cfg-api-timeout', 'cfg-run-timeout',
    'cfg-asr-max-perchat', 'cfg-tts-max', 'cfg-tts-max-perchat',
    'cfg-img-response-format', 'cfg-img-timeout',
    'cfg-search-maxresults', 'cfg-ds-needcontent', 'cfg-tavily-depth',
    'cfg-denygroups', 'cfg-denyprivate', 'cfg-direct-wake-delay', 'cfg-max-batch-wait',
    'cfg-pro-followup-delay', 'cfg-pro-followup-cooldown',
    'cfg-humanize-sleep-start', 'cfg-humanize-sleep-end', 'cfg-humanize-cap',
    'cfg-humanize-max-bubbles', 'cfg-humanize-actions-max',
    'cfg-humanize-cooldown-sticker', 'cfg-humanize-cooldown-poke',
    'cfg-humanize-cooldown-voice', 'cfg-humanize-cooldown-react',
    'cfg-sticker-collect-max-perchat', 'cfg-context-layering',
    'cfg-context-layer-messages', 'cfg-context-layer-chars',
    'cfg-failure-notice', 'cfg-failure-notice-cooldown', 'cfg-catchup-count',
    'cfg-burst-merge-delay', 'cfg-burst-merge-enabled', 'cfg-recall-sync-enabled',
    'cfg-admin-group-commands', 'cfg-admin-group-chats'
  ];
  assert.equal(saveIds.length, 55);
  assert.deepEqual(saveIds.filter(id => !selectors.has(id)), [], '保存 selector 缺失');

  const living = fs.readFileSync(path.join(UI, 'pages', 'living-memory.js'), 'utf8');
  const livingIds = [
    'lm-auto-capture', 'lm-capture-idle', 'lm-enabled', 'lm-mode', 'lm-private',
    'lm-global', 'lm-shadow-semantic', 'lm-turn-retention', 'lm-max-chars',
    'lm-max-items', 'lm-recall-timeout', 'lm-capture-min', 'lm-groups'
  ];
  assert.deepEqual(livingIds.filter((id) => !living.includes(`'#${id}'`)), [], 'living-memory.js 有保存 selector 缺失');
});

test('主动禁言：缺控件使用已有值，输入越界按字段分别限幅', settingsDom, t => {
  const { config, field, patch } = settingsPage(t, 'mute');
  config.mute = { enabled: true, dryRun: false, maxMinutes: 12, cooldownMinutes: 35, dailyLimit: 6 };
  for (const id of ['max', 'cooldown', 'daily']) field('cfg-mute-' + id).value = '99999';
  assert.deepEqual(patch().mute, { enabled: field('cfg-mute-enabled').checked,
    dryRun: field('cfg-mute-dryrun').checked, maxMinutes: 1440, cooldownMinutes: 10080, dailyLimit: 20 });
  for (const id of ['enabled', 'dryrun', 'max', 'cooldown', 'daily']) field('cfg-mute-' + id).remove();
  assert.deepEqual(patch().mute, config.mute);
});

test('MCP 改名仍按旧 ID 保留沙箱；空路径和缺字段分别处理', settingsDom, t => {
  const { $, config, render, patch, collect } = settingsPage(t);
  const sandbox = { kind: 'fixture', writablePaths: ['work'] };
  config.mcp = { servers: [{ id: 'alpha', command: 'fixture', sandbox }] };
  render('mcp');
  const control = id => $('#mcp-servers .mcp-' + id);
  const server = () => patch().mcp.__replace__.servers[0];
  control('id').value = 'beta';
  control('cwd').value = ' sandbox ';
  control('sandbox-mode').value = 'off';
  control('permission-isolation').checked = true;
  const paths = control('writable-paths');
  paths.value = '["other"]';
  assert.equal(server().cwd, 'sandbox');
  assert.equal(server().permissionIsolation, true);
  assert.equal(server().sandbox.mode, 'required');
  assert.deepEqual(server().sandbox.writablePaths, ['other']);
  paths.value = '[0]';
  assert.throws(collect, /可写目录必须是字符串/);
  paths.value = '[]';
  assert.deepEqual(server().sandbox.writablePaths, []);
  paths.remove();
  control('permission-isolation').checked = false;
  control('network-isolation').checked = true;
  assert.equal(server().id, 'beta');
  assert.deepEqual(server().sandbox, { ...sandbox, mode: 'required', network: 'none' });
});

test('采集原始对象：凭据目录意图独立，未改时省略，校验同步抛错', settingsDom, t => {
  const { config, field, collect } = settingsPage(t, 'api');
  config.api.provider = 'fixture';
  const key = field('cfg-apikey');
  key.value = '******';
  assert.deepEqual(Object.keys(collect()), ['section', 'patch']);
  key.value = ' fixture ';
  const draft = collect();
  assert.deepEqual(Object.keys(draft), ['section', 'patch', 'keyIntent']);
  assert.equal(Object.hasOwn(draft.patch.api, 'apiKey'), false);
  assert.ok(draft.keyIntent.providerId === 'fixture' && draft.keyIntent.key === 'fixture');
  field('cfg-baseurl').value = 'https://changed.invalid/v1';
  assert.throws(collect, e => !!e.reviewHint && e.reviewHint === e.message);
});

test('时控草稿深拷贝保留未定义属性，覆盖项独立于原对象', settingsDom, t => {
  const { state, collect } = settingsPage(t, 'time-control');
  const overrides = { item: { sample: undefined } };
  state.timeControlDraft = { overrides };
  const copy = collect().patch.timeControl.overrides.__replace__;
  assert.notEqual(copy, overrides);
  assert.notEqual(copy.item, overrides.item);
  assert.equal(Object.hasOwn(copy.item, 'sample'), true);
  assert.equal(copy.item.sample, undefined);
});

test('设置表单：从实际分区修改数值、选项、名单，再核对草稿映射', settingsDom, t => {
  const { field, input, render, patch } = settingsPage(t, 'api');
  assert.equal(field('vision-scan-btn').tagName, 'BUTTON');
  input('cfg-api-timeout', 25);
  input('cfg-run-timeout', 95);
  assert.equal(patch().api.timeoutMs, 25000);
  assert.equal(patch().api.runTimeoutMs, 95000);

  render('allow');
  input('cfg-denygroups', '11,22');
  input('cfg-denyprivate', '33 44');
  assert.deepEqual(patch().deny, { groups: ['11', '22'], private: ['33', '44'] });

  render('messageTypes');
  input('cfg-mt-enrich-timeout', 1300);
  assert.equal(patch().messageTypes.enrichTimeoutMs, 1300);
  render('onebot');
  input('cfg-catchup-count', 70);
  assert.equal(patch().onebot.catchupHistoryCount, 70);

  render('search');
  input('cfg-search-maxresults', 7);
  input('cfg-tavily-depth', 'advanced');
  const need = field('cfg-ds-needcontent');
  const before = need.checked;
  need.click();
  const search = patch().webSearch;
  assert.equal(search.deepseek.needContent, !before);
  assert.equal(search.maxResults, 7);
  assert.equal(search.tavily.searchDepth, 'advanced');

  render('memory');
  input('cfg-mem-handoff-ttl', 47);
  input('cfg-mem-handoff-max', 2500);
  assert.equal(patch().memory.handoffTtlMinutes, 47);
  assert.equal(patch().memory.handoffMaxChars, 2500);

  render('mute');
  const enabled = field('cfg-mute-enabled').checked;
  const dryRun = field('cfg-mute-dryrun').checked;
  field('cfg-mute-enabled').click();
  field('cfg-mute-dryrun').click();
  input('cfg-mute-max', 23);
  input('cfg-mute-cooldown', 91);
  input('cfg-mute-daily', 4);
  assert.deepEqual(patch().mute, {
    enabled: !enabled, dryRun: !dryRun, maxMinutes: 23, cooldownMinutes: 91, dailyLimit: 4
  });
});

test('控制页压缩按钮只发一次，等待时禁用，成功与失败都恢复', appDom, async t => {
  const { w, $, $$ } = appPage(t);
  const calls = [];
  const pending = [];
  w.api = async (url, opts = {}) => {
    calls.push([url, opts.method || 'GET', opts.body]);
    if (url !== '/api/storage/compress') return {};
    const entry = Promise.withResolvers();
    pending.push(entry);
    return entry.promise;
  };
  w.renderControlHub({});
  w.renderControlHub({});
  const btn = $('#control-page #control-storage-compress');
  const output = $('#control-storage-output');
  assert.equal($$('#control-storage-compress').length, 1);
  assert.equal(btn.tagName, 'BUTTON');
  btn.click();
  assert.equal(btn.disabled, true);
  assert.match(output.textContent, /正在压缩/);
  assert.equal(pending.length, 1);
  pending[0].resolve({ compressed: 3, bytesBefore: 2 ** 21, bytesAfter: 2 ** 20, storage: { files: 4 } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(btn.disabled, false);
  assert.match(output.textContent, /3 个留档.*1\.0 MB.*4 个文件/);
  assert.ok(output.classList.contains('success'));
  btn.click();
  assert.equal(pending.length, 2);
  pending[1].reject(new Error('模拟失败'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(btn.disabled, false);
  assert.ok(output.classList.contains('error'));
  assert.match(output.textContent, /压缩失败：模拟失败/);
  assert.deepEqual(calls, [
    ['/api/backup/status', 'GET', undefined], ['/api/group-policy', 'GET', undefined],
    ['/api/storage/compress', 'POST', '{}'], ['/api/storage/compress', 'POST', '{}']
  ]);
});
