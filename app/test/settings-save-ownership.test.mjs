import test from 'node:test';
import assert from 'node:assert/strict';
import { settingsDom, settingsPage } from './helpers/settings-behavior.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
const conflict = () => Object.assign(new Error('conflict'), { code: 'CONFIG_CONFLICT' });
function fixture(t, section = 'chat') {
  const p = settingsPage(t);
  const { window: w, config, render, field, input } = p;
  const posts = [], choices = [], extras = [];
  w.api = async (url, opts) => {
    if (!opts?.method || opts.method === 'GET') return {};
    const gate = Promise.withResolvers();
    posts.push({ url, ...gate });
    return gate.promise;
  };
  w.api.protection = 'scoped-v1';
  w.api.configRevision = w.configRevision;
  w.askConfigConflict = () => {
    const gate = Promise.withResolvers();
    choices.push(gate);
    return gate.promise;
  };
  w.refreshStatus = async () => { extras.push('refresh'); };
  w.startListPoller = () => extras.push('poll');
  w.askForConfirmation = async () => true;
  w.loadQzoneInteractionStatus = async () => { extras.push('space'); };
  w.loadExperimentalFeatureStatuses = () => {};
  render(section);
  extras.length = 0;
  const save = () => field('save-cfg-btn').click();
  const edit = v => input('cfg-maxpermin', v);
  const reply = { config: structuredClone(config) };
  return { ...p, edit, save, posts, choices, extras, reply };
}

for (const mode of ['edit', 'undo', 'silent', 'remount', 'aba', 'error', 'unknown', 'conflict', 'config', 'leave']) {
  test('普通保存迟到不碰新草稿 / ' + mode, settingsDom, async t => {
    const { edit, save, posts, choices, state, render, extras, reply, field, $ } = fixture(t);
    edit(83);
    save();
    assert.equal(posts.length, 1);
    if (mode === 'aba') render('api');
    if (mode === 'aba' || mode === 'remount') render('chat');
    if (mode === 'config') state.config = structuredClone(state.config);
    else if (mode === 'leave') state.tab = 'overview';
    else if (mode === 'silent') field('cfg-maxpermin').value = '99';
    else {
      edit(94);
      if (mode === 'undo') edit(83);
    }
    const before = state.config;
    const draft = state.platformPerGroupDraft = {};
    state.thinkingTouched = true;
    field('cfg-save-result').textContent = '新提示';
    if (mode === 'error') posts[0].reject(new Error('other'));
    else if (mode === 'unknown') posts[0].reject(new DOMException('unknown','AbortError'));
    else if (mode === 'conflict') posts[0].reject(conflict());
    else posts[0].resolve(reply);
    await tick();
    assert.equal(choices.length, 0);
    assert.equal(posts.length, 1);
    assert.equal(state.settingsDirty, true);
    assert.ok(before === state.config && state.platformPerGroupDraft === draft && state.thinkingTouched);
    assert.equal(field('cfg-save-result').textContent, '新提示');
    assert.deepEqual(extras, []);
    if (mode !== 'leave') assert.match($('#cfg-save-stale')?.textContent || '', /核对/);
  });
}

for (const choice of ['overwrite', 'reload']) {
  test('冲突选择迟到不触发 ' + choice, settingsDom, async t => {
    const { edit, save, posts, choices } = fixture(t);
    edit(80); save(); posts[0].reject(conflict()); await tick();
    edit(82); choices[0].resolve(choice); await tick();
    assert.equal(posts.length, 1);
  });
}
test('双击去重，当前冲突显式覆盖一次且仅回填一次', settingsDom, async t => {
  const { edit, save, posts, choices, reply, state, field, extras } = fixture(t);
  edit(80); save(); save(); await tick();
  assert.equal(posts.length, 1);
  posts[0].reject(conflict()); await tick();
  choices[0].resolve('overwrite'); await tick();
  assert.deepEqual(posts.map(r => r.url), ['/api/config','/api/config?force=1']);
  posts[1].resolve(reply); await tick();
  assert.equal(state.settingsDirty, false);
  assert.equal(field('cfg-save-result').textContent, '已保存 ✓');
  assert.deepEqual(extras, ['refresh','poll']);
});
test('新提交先完成，旧提交最后成功也不换掉配置', settingsDom, async t => {
  const { edit, save, posts, reply, state, extras } = fixture(t);
  edit(80); save(); edit(81); save();
  assert.equal(posts.length, 2);
  posts[1].resolve(reply); await tick();
  posts[0].resolve(structuredClone(reply)); await tick();
  assert.ok(state.config === reply.config);
  assert.deepEqual(extras, ['refresh','poll']);
});
test('过期静默回执必须中止调用链', settingsDom, async t => {
  const { window: w, posts, reply, edit } = fixture(t);
  edit(81); const outcome = w.saveConfig({ quiet: true });
  edit(83); posts[0].resolve(reply);
  await assert.rejects(outcome, { code: 'SETTINGS_SUPERSEDED' });
});
test('空间操作确认后静默回执过期不执行也不再拉状态', settingsDom, async t => {
  const { field, extras, posts, reply, render } = fixture(t, 'qzone-interactions');
  field('qzi-run-feed-btn').click(); await tick();
  assert.equal(posts.length, 1);
  render('chat'); posts[0].resolve(reply); await tick();
  assert.deepEqual(posts.map(r=>r.url), ['/api/config']);
  assert.deepEqual(extras, []);
});
test('实验开关旧失败不反转当前输入', settingsDom, async t => {
  const { field, posts, window: w } = fixture(t, 'experiments');
  const a = field('cfg-identity-pilot-enabled');
  a.checked = true; a.dispatchEvent(new w.Event('change', { bubbles: true }));
  field('cfg-slang-pilot-enabled').dispatchEvent(new w.Event('input', { bubbles: true }));
  posts[0].reject(new Error('old')); await tick();
  assert.equal(a.checked, true);
  assert.equal(a.disabled, false);
});
test('省 Token 后台刷新迟到不重挂新输入', settingsDom, async t => {
  const { save, render, posts, reply, field, window: w, state } = fixture(t);
  const status = Promise.withResolvers();
  w.refreshStatus = () => status.promise;
  render('token-saver'); save(); posts[0].resolve(reply); await tick();
  const node = field('save-cfg-btn');
  node.dispatchEvent(new w.Event('input', { bubbles:true }));
  status.resolve(); await tick();
  assert.ok(field('save-cfg-btn') === node && state.settingsDirty);
});

test('旧重读配置晚到，不覆盖已经开始的新编辑', settingsDom, async t => {
  const { field, posts, edit, state, reply, config } = fixture(t);
  const button = field('reload-cfg-btn');
  button.click(); edit(79);
  assert.equal(posts[0].url, '/api/config/reload');
  posts[0].resolve(reply); await tick();
  assert.equal(field('cfg-maxpermin').value, '79');
  assert.ok(state.config === config && state.settingsDirty && !button.disabled);
});
test('旧配置整包晚到不覆盖同一分区重新挂载', settingsDom, async t => {
  const { window:w, field, edit, render, state, config, reply } = fixture(t);
  const bundle = Promise.withResolvers();
  w.readSettingsBundle = () => bundle.promise;
  const running = w.loadSettings();
  render('chat'); edit(72);
  bundle.resolve([reply.config, {}, {}, {}, {}]); await running;
  assert.equal(field('cfg-maxpermin').value, '72');
  assert.ok(state.config === config && state.settingsDirty);
});
test('四处独立编辑区不误判为配置编辑', settingsDom, async t => {
  const { doc, window:w, field, edit, save, state, posts, reply } = fixture(t);
  edit(77); save();
  for (const id of ['model-replacement-editor','maibot-patchbay','cfg-poursound','cfg-pourvolume']) {
    const el = doc.createElement('input');
    el.id = id; doc.querySelector('#settings-form').append(el);
    for (const type of ['input','change']) el.dispatchEvent(new w.Event(type, { bubbles:true }));
  }
  posts[0].resolve(reply); await tick();
  assert.equal(field('cfg-save-result').textContent, '已保存 ✓');
  assert.equal(state.settingsDirty, false);
});
test('同一实验开关 change 触发的即时保存可以正常签收', settingsDom, async t => {
  const { window:w, field, state, posts, reply } = fixture(t, 'experiments');
  const el = field('cfg-living-memory-enabled');
  el.checked = true; el.dispatchEvent(new w.Event('change', { bubbles:true }));
  posts[0].resolve(reply); await tick();
  assert.ok(!state.settingsDirty && !el.disabled);
  assert.equal(field('experiment-launch-result').textContent, '已保存');
});
for (const [section, id] of [['api','price-feed-refresh-btn'], ['moments','daily-moments-preview-btn'],
  ['moments','daily-moments-run-btn'], ['moments','moment-publish-draft']]) {
  test('干净预检区静默等待后切走，停止下一动作 / ' + id, settingsDom, async t => {
    const { window:w, render, posts, field } = fixture(t);
    const gate = Promise.withResolvers();
    const api = w.api;
    const save = w.saveConfig;
    let calls = 0;
    w.api = (url, opts) => url === '/api/daily-moments/status' ? Promise.resolve({
      latest:{id:'fixture', content:'fixture', status:'preview', decision:'publish'}, records:[], running:false
    }) : api(url, opts);
    w.saveConfig = async options => {
      calls++; assert.equal(options.quiet, true);
      const result = await save(options);
      await gate.promise;
      return result;
    };
    render(section); await tick();
    field(id).click(); await tick();
    assert.equal(calls, 1);
    render('chat'); gate.resolve(); await tick();
    assert.deepEqual(posts.map(p=>p.url), []);
  });
}
test('时间控件无事件改写时不再捕获或签收', settingsDom, async t => {
  const { window:w, field, save, posts, reply, config, state, $ } = fixture(t,'time-control');
  const capture = w.captureTimeControlRule;
  let captures = 0;
  w.captureTimeControlRule = () => { captures++; capture(); };
  save();
  field('tc-mode').selectedIndex = -1;
  posts[0].resolve(reply); await tick();
  assert.ok(config === state.config && $('#cfg-save-stale'));
  assert.equal(captures, 1);
});

for (const sequence of ['boot-first', 'form-first', 'boot-first-error', 'edit-before-boot']) {
  test('启动读取与设置首挂交错 / ' + sequence, settingsDom, async t => {
    const { window:w, state, doc, field, config, input } = settingsPage(t, 'chat');
    state.config = null;
    state.settingsFormEpoch = 0;
    state.tab = 'overview';
    for (const id of ['settings-sidebar','settings-form']) doc.getElementById(id).replaceChildren();
    const boot = Promise.withResolvers(), form = Promise.withResolvers();
    const initial = structuredClone(config);
    let reads = 0;
    w.api = async url => {
      if (url !== '/api/config') return {};
      reads++;
      return boot.promise;
    };
    for (const name of ['initStyleValues','initSelectMenus','initGlassRefract','initSideNav','startListPoller',
      'connectSSE','initSessionScrollLoader','refreshStatus','refreshPendingBadge','setInterval','revealLoadingIfSlow']) {
      w[name] = () => {};
    }
    w.checkUpdateNotice = async () => {};
    w.bootLoop = async () => true;
    w.readSettingsBundle = () => form.promise;
    const init = w.init();
    await tick();
    assert.equal(reads, 1);
    state.tab = 'settings';
    const loading = w.loadSettings();
    if (sequence.startsWith('boot-first')) {
      boot.resolve(initial);
      await init;
    }
    if (sequence.endsWith('error')) {
      form.reject(new Error('fixture'));
      await loading;
      assert.match(doc.getElementById('settings-form').textContent, /读取配置失败/);
      return;
    }
    form.resolve([config, {}, {}, {}, {}]);
    await loading;
    if (sequence === 'edit-before-boot') input('cfg-maxpermin', 73);
    boot.resolve(initial);
    await init;
    assert.ok(state.config === config, '启动读取不得挤掉设置页带版本的配置');
    assert.ok(doc.querySelector('#settings-sidebar .settings-menu-item'));
    assert.equal(reads, 1);
    assert.ok(field('save-cfg-btn'));
    if (sequence === 'edit-before-boot') {
      assert.equal(field('cfg-maxpermin').value, '73');
      assert.equal(state.settingsDirty, true);
    }
  });
}

test('跨版加载的两头分别拦截提交和静默动作，保留编辑与刷新提示', settingsDom, async t => {
  for (const install of ['protectLegacySettingsEntry', 'protectLegacySettingsState']) {
    const { window:w, edit, save, field, render, posts, state } = fixture(t);
    w[install]();
    w[install]();
    edit(83);
    save();
    await tick();
    assert.equal(field('cfg-maxpermin').value, '83');
    assert.equal(state.settingsDirty, true);
    assert.match(field('cfg-save-result').textContent, /刷新/);
    render('api');
    field('price-feed-refresh-btn').click();
    await tick();
    assert.match(field('cfg-save-result').textContent, /刷新/);
    assert.equal(posts.length, 0);
  }
});
