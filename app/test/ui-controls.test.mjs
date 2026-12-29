// 新增控制台开关的接线守卫：控件 id、渲染端、保存端必须同时存在。
// 这类缺口只有真机点保存才看得见（界面显示"已保存"、配置却没变），用实际草稿与渲染控件共同验证。
import { settingsPage, settingsDom } from './helpers/settings-behavior.mjs';
import { pluginPage, pluginDom } from './helpers/plugins-page.mjs';
import { readConsoleCss } from './helpers/console-css.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...p) => fs.readFileSync(path.join(repo, ...p), 'utf8');
const chat = read('ui/pages/chat.js');
const voice = read('ui/pages/settings-voice.js');
const moments = read('ui/pages/moments.js');
const platform = read('ui/pages/platform.js');
const memory = read('ui/pages/memory.js');
const extensions = read('ui/pages/settings-extensions.js');
const format = read('ui/core/format.js');
const pluginSettings = read('ui/pages/plugin-settings.js');

test('插件控制台扫码轮询：两个 poll 都带 channel=console（issue #21）', () => {
  const polls = pluginSettings.match(/action: 'poll'/g) || [];
  const withChannel = pluginSettings.match(/action: 'poll', channel: 'console'/g) || [];
  assert.equal(polls.length, 2, '控制台应只有两处 poll 调用');
  assert.equal(withChannel.length, 2, '两处 poll 都必须带 channel=console，否则旧的 poll 判定会把它当成聊天内非管理员');
});

test('聊天设置：回复纠正 / 拍一拍 / 自主节奏 / 数据保留控件与保存接线', () => {
  for (const id of ['cfg-reply-guard', 'cfg-poke-reply', 'cfg-pacing-enabled',
    'cfg-pacing-default', 'cfg-pacing-min', 'cfg-pacing-max', 'cfg-pacing-instant',
    'cfg-store-maxmessages', 'cfg-store-keepsessions', 'cfg-store-ioprofile',
    'cfg-store-iocustom', 'cfg-store-persistms', 'cfg-store-sqlitesync',
    'cfg-proactive', 'cfg-pro-group', 'cfg-pro-private', 'cfg-pro-followup', 'cfg-pro-selfwake',
    'pro-add-window', 'cfg-humanize-enabled', 'cfg-humanize-preset',
    'cfg-humanize-delay-enabled',
    'cfg-humanize-delay-min', 'cfg-humanize-delay-max', 'cfg-humanize-delay-perchar',
    'cfg-humanize-antaienabled', 'cfg-humanize-blocksevere',
    'cfg-humanize-state-enabled', 'cfg-humanize-relationship-enabled',
    'cfg-humanize-meme-level',
    'cfg-humanize-respect-card', 'humanize-state-text']) {
    assert.ok(chat.includes(`id="${id}"`), `缺少控件 ${id}`);
  }
  assert.match(memory, /function relationshipText/, '人物记忆应展示关系档位');
  assert.match(memory, /relationshipText\(m\.relationship\)/);
  for (const id of ['cfg-mcp-enabled', 'mcp-add-server', 'mcp-reload', 'mcp-status',
    'cfg-knowledge-enabled', 'cfg-knowledge-dir', 'cfg-knowledge-maxresults',
    'cfg-knowledge-chunk', 'cfg-knowledge-overlap', 'knowledge-status',
    'knowledge-file-name', 'knowledge-file-content', 'knowledge-file-save', 'knowledge-reindex', 'knowledge-files',
    'knowledge-file-upload', 'knowledge-file-upload-name', 'mcp-registry-query', 'mcp-registry-search', 'mcp-registry-results', 'mcp-preset-search',
    'mcp-preset-list', 'mcp-registry-default',
    'cfg-moderation-enabled', 'cfg-moderation-ban', 'cfg-moderation-kick',
    'cfg-moderation-recall', 'cfg-moderation-admin', 'cfg-moderation-groups']) {
    assert.ok(extensions.includes(`id="${id}"`), `缺少扩展设置控件 ${id}`);
  }
  assert.match(extensions, /mcp-permission-isolation/, 'MCP 表单要有 Node 权限隔离开关');
  assert.match(extensions, /mcp-memory/, 'MCP 表单要有堆上限输入');
  assert.match(extensions, /mcp-cwd/, 'MCP 表单要有 cwd 输入');
  // 默认勾选状态与保存端 fallback 必须同口径：群聊默认开、私聊默认关
  assert.match(chat, /id="cfg-pro-group"[^\n]*groupEnabled !== false/);
  assert.match(chat, /id="cfg-pro-private"[^\n]*privateEnabled === true/);
  assert.match(chat, /群聊（独立节奏，按群白名单）/);
  assert.match(chat, /私聊（独立节奏，按私聊白名单）/);
  assert.match(chat, /群聊和私聊各自独立计时/);
  assert.match(chat, /每个群\/私聊独立判定/);
  for (const [key, ms, sync] of [['balanced', 10000, 'FULL'], ['low', 30000, 'NORMAL'], ['minimal', 60000, 'NORMAL']]) {
    assert.match(format, new RegExp(`${key}: \\{ persistMs: ${ms}, synchronous: '${sync}' \\}`), `${key} 档位映射`);
  }
});

test('图片生成和群游戏：独立开关与时长上限', settingsDom, t => {
  assert.ok(voice.includes('id="cfg-img-autosend"'));
  assert.ok(moments.includes('id="cfg-game-maxtime"'));
  const { field, render, patch, collect } = settingsPage(t, 'asr');
  const status = field('cfg-tts-service').dataset;
  status.presetStatus = 'loading';
  assert.throws(collect, e => Boolean(e.reviewHint));
  status.presetStatus = 'ready';
  field('cfg-asr-mode').value = 'local';
  for (const enabled of [false, true]) {
    field('cfg-img-autosend').checked = enabled;
    assert.equal(patch().imageGen.autoSend, enabled);
  }
  render('groupGame');
  field('cfg-game-maxtime').value = '82';
  assert.equal(patch().groupGame.maxDurationMin, 82);
});

test('聊天草稿：范围、主动窗口、人性化、节奏和存储映射', settingsDom, t => {
  const { field, patch, render, config } = settingsPage(t);
  config.proactive = { ...config.proactive, activeHours: { windows: [{ start: '08:00', end: '15:00' }] } };
  render('chat');
  for (const [name, checked] of [['pro-group', false], ['pro-private', true], ['reply-guard', true],
    ['poke-reply', false], ['pacing-enabled', true], ['humanize-enabled', true]]) {
    field('cfg-' + name).checked = checked;
  }
  for (const [name, value] of [['pro-mode', 'perChat'], ['pro-per-max', '7'], ['humanize-meme-level', 'heavy'],
    ['pacing-default', '17'], ['store-maxmessages', '1002000'], ['store-keepsessions', '0']]) {
    field('cfg-' + name).value = value;
  }
  field('pro-windows').querySelector('.pro-end').value = '17:00';
  const { proactive, conversation, pacing, humanize, store } = patch();
  assert.deepEqual([proactive.groupEnabled, proactive.privateEnabled, proactive.scopeMode, proactive.perChatMaxPerTick],
    [false, true, 'perChat', 7]);
  assert.deepEqual(proactive.activeHours.windows, [{ start: '08:00', end: '17:00' }]);
  assert.deepEqual([conversation.replyGuardEnabled, conversation.pokeReplyEnabled], [true, false]);
  assert.deepEqual([pacing.enabled, pacing.defaultWakeMinutes], [true, 17]);
  assert.deepEqual([humanize.enabled, humanize.memeUse.level], [true, 'heavy']);
  assert.deepEqual([store.maxMessagesPerChat, store.keepSessionFiles], [1000000, 0]);
  for (const [name, ms, sync] of [['balanced', 10000, 'FULL'], ['low', 30000, 'NORMAL'], ['minimal', 60000, 'NORMAL']]) {
    field('cfg-store-ioprofile').value = name;
    const p = patch().store;
    assert.deepEqual([p.sessionPersistMs, p.sqliteSynchronous], [ms, sync]);
  }
  render('knowledge');
  field('cfg-knowledge-dir').value = 'fixture';
  assert.equal(patch().knowledge.dir, 'fixture');
  render('moderation');
  field('cfg-moderation-ban').checked = false;
  assert.equal(patch().moderation.actions.ban, false);
});

test('平台能力：插件宿主高级项有控件、保存时只提交这几个键', settingsDom, t => {
  for (const id of ['cfg-plugin-memory', 'cfg-plugin-calls', 'cfg-plugin-netiso', 'cfg-plugin-requirenetiso']) {
    assert.ok(platform.includes(`id="${id}"`), `缺少控件 ${id}`);
  }
  const { field, patch } = settingsPage(t, 'platform');
  for (const iso of [true, false]) {
    field('cfg-plugin-netiso').checked = iso;
    field('cfg-plugin-requirenetiso').checked = !iso;
    const plugins = patch().plugins;
    assert.deepEqual(Object.keys(plugins), ['limits', 'networkIsolation', 'requireNetworkIsolation']);
    assert.deepEqual([plugins.networkIsolation, plugins.requireNetworkIsolation], [iso, !iso]);
  }
});

test('搜索设置：显示真实搜索链路，并提供搜索自测入口', () => {
  assert.match(read('ui/pages/search-test.js'), /\/api\/web-search\/test/);
  assert.match(read('src/console/routes/search.js'), /'\/api\/web-search\/test'/);
});

test('群梗库：控制台有添加/列表/删除入口，并接到 API', () => {
  for (const id of ['settings-memes', 'memes-chat-search', 'memes-chat-options', 'memes-select-visible', 'memes-clear-selected', 'memes-chat-chips', 'memes-selected-count', 'meme-chatkey-manual', 'meme-term', 'meme-meaning', 'meme-usage', 'meme-aliases', 'memes-add', 'memes-list']) {
    assert.ok(extensions.includes(`id="${id}"`), `缺少梗库控件 ${id}`);
  }
  assert.match(read('src/console/routes/memes.js'), /'\/api\/memes'/);
  assert.match(read('src/memes/store.js'), /export function rememberMeme/);
});

test('QQ空间：内容来源与草稿/自动发布接到保存端', settingsDom, t => {
  const { field, patch } = settingsPage(t, 'moments');
  for (const source of ['self', 'group', 'mixed']) {
    field('cfg-moments-source').value = source;
    field('cfg-moments-autopublish').value = source === 'mixed' ? 'auto' : 'draft';
    const d = patch().dailyMoments;
    assert.deepEqual([d.source, d.autoPublish], [source, source === 'mixed']);
  }
  assert.match(moments, /id="cfg-moments-source"/);
  assert.match(moments, /id="cfg-moments-autopublish"/);
});

test('插件待批徽标：绝对定位不占行高、带 aria、可点进待批', () => {
  const html = read('ui/index.html');
  const css = readConsoleCss();
  const pendingUi = read('ui/pages/plugin-pending.js');
  // 徽标必须在 .tab-label 外面：放进 flex column 会多出一行，把左侧导航撑高
  assert.match(html, /<span class="tab-label"><b>插件<\/b><i>市场与已装的扩展<\/i><\/span><em class="pending-badge" data-pending-badge/);
  assert.match(css, /\.pending-badge \{ position: absolute; top: 6px; right: 8px;/);
  assert.match(css, /data-side-rail='1'[\s\S]{0,120}\.pending-badge/);
  assert.match(pendingUi, /aria-label/, '徽标要有可读标签');
  assert.match(pendingUi, /loadPendingBanner/, '插件页顶部汇总条要复用全量待批');
  assert.match(pendingUi, /data-pending-jump/, '点徽标要能自动跳到第一条待批');
});

test('待批跳转：等待设置完成、只滚动匹配项，切换插件后迟到不滚', pluginDom, async t => {
  for (const switchDetail of [false, true]) {
    const gate = Promise.withResolvers();
    const pending = [{ pluginId: 'alpha', id: 'q', pluginName: 'Alpha', label: '测试', expiresAt: 1800000000000 }];
    const state = { plugins: ['alpha', 'beta'].map(id => ({
      id, installed: true, manifest: { approvals: [{ action: 'sample' }] }
    })) };
    const { window, $, click, settle, calls } = await pluginPage(t, {
      state, pending, api: path => {
        if (path === '/api/plugins/settings?id=alpha') return gate.promise;
        if (path === '/api/plugins/settings?id=beta') return { id: 'beta', pending: [{ ...pending[0], pluginId: 'beta' }] };
      }
    });
    const scrolled = [];
    window.HTMLElement.prototype.scrollIntoView = function (options) {
      scrolled.push([this, options.block, options.behavior]);
    };
    assert.equal($('#plugins-pending-banner').hidden, false);
    await click('#plugins-pending-banner [data-pending-jump]');
    assert.equal(calls.at(-1).path, '/api/plugins/settings?id=alpha');
    assert.equal(scrolled.length, 0);
    if (switchDetail) {
      await click('.plugin-related-item[data-plugin-open="beta"]');
      assert.ok($('[data-pd-settings="beta"] .pd-approval-row.is-pending'), '另一个插件也有待批项，能检出迟到误滚');
    }
    gate.resolve({ id: 'alpha', pending });
    await settle();
    if (switchDetail) assert.equal(scrolled.length, 0);
    else {
      const row = $('[data-pd-settings="alpha"] .pd-approval-row.is-pending');
      assert.ok(row);
      assert.equal(scrolled.length, 1);
      assert.equal(scrolled[0][0], row);
      assert.deepEqual(scrolled[0].slice(1), ['center', 'smooth']);
      await click('.plugin-related-item[data-plugin-open="beta"]');
      await click('.plugin-related-item[data-plugin-open="alpha"]');
      assert.equal(scrolled.length, 1);
    }
    assert.ok(calls.every(call => call.method === 'GET'));
  }
});

test('设置：分卡、单勾选行、筛选与搜索分区同名元素', settingsDom, t => {
  const { $, $$, field, render, window } = settingsPage(t);
  assert.ok(field('cfg-mt-images').closest('.settings-card .checkbox-row.switch-row'));
  assert.equal($$('#settings-form .settings-divider').length, 0);
  assert.equal($$('#settings-form .save-bar').length, 1);
  assert.ok($('#settings-form').lastElementChild.matches('.save-bar'));
  render('search');
  for (const id of ['cfg-searchprovider', 'search-chain-summary', 'cfg-search-test-query', 'cfg-search-test-btn', 'cfg-search-test-meme']) field(id);
  assert.match($('#settings-form').textContent, /梗查询自动补充/);
  assert.deepEqual($$('#settings-search').map(el => el.tagName), ['INPUT', 'H3']);
  const input = $('#settings-search');
  const filter = query => {
    input.value = query;
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    return $$('.settings-menu-item').filter(el => !el.hidden).map(el => el.dataset.section);
  };
  assert.deepEqual(filter('  wEbsOcKet  '), ['onebot']);
  assert.equal($('.settings-menu .side-pill').hidden, true);
  assert.deepEqual(filter('见闻'), ['life-feed']);
  for (const query of ['rss', 'life-feed']) {
    assert.deepEqual(filter(query), []);
    assert.equal($('#settings-search-empty').hidden, false);
  }
  assert.equal(filter('').length, 25);
  assert.equal($('#settings-search-empty').hidden, true);
});

test('设置：交接开关和预算通知各自进草稿，梗库入口可打开', settingsDom, async t => {
  const { field, render, patch, clickSection } = settingsPage(t);
  await clickSection('memes', '梗库');
  field('settings-memes');
  field('memes-add');
  field('memes-list');
  for (const [section, id, value] of [
    ['memory', 'cfg-mem-handoff', draft => draft.memory.handoffEnabled],
    ['api', 'cfg-budget-notify', draft => draft.api.budget.notify]
  ]) {
    render(section);
    const old = field(id).checked;
    field(id).click();
    assert.equal(value(patch()), !old);
  }
});
