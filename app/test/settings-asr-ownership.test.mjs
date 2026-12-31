import test from 'node:test';
import assert from 'node:assert/strict';
import { appDom, appPage } from './helpers/app-behavior.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
const example = 'https://asr.example.invalid/v1';
const reply = (model = 'current') => ({
  models: [model], speechOnly: true, total: 2, speechCount: 1, ttsCount: 1, ttsSample: ['other']
});

// Simulate an upstream that still completes even when the browser has cancelled.
// The fixture runs the real service, credential and fetch-list bindings together.
function setup(t) {
  const { w, state, $ } = appPage(t);
  const requests = [], unexpected = [];
  t.after(() => assert.deepEqual(unexpected, []));
  const form = $('#settings-form');
  const view = $('#view-settings');
  view.classList.add('active');
  Object.assign(state, {
    tab: 'settings', settingsSection: 'asr', settingsDirty: false, settingsFormEpoch: 1,
    config: { asr: { provider: 'openai', baseUrl: example, enabled: true, model: 'draft' } }
  });
  w.api = (path, options = {}) => {
    if (path !== '/api/asr/models' || options.method !== 'POST') {
      unexpected.push('unexpected request');
      return Promise.reject(new Error('unexpected request'));
    }
    const gate = Promise.withResolvers();
    requests.push({ ...gate, signal: options.signal, body: JSON.parse(options.body) });
    return gate.promise;
  };
  w.api.protection = 'scoped-v1';
  w.api.configRevision = w.configRevision;
  w.bindImageGenPreset = w.bindTtsControls = w.bindVoicePreview = () => {};
  function mount() {
    form.innerHTML = w.renderAsrSection(state.config);
    w.bindSettingsSaveAndSections();
    w.bindKeyToggles();
    const button = $('#asr-fetch-models-btn'), list = $('#cfg-asr-model-pick');
    const model = $('#cfg-asr-model'), hint = $('#asr-models-hint');
    const start = () => {
      const n = requests.length;
      button.click();
      assert.equal(requests.length, n + 1);
      assert.equal(button.disabled, true);
      return requests[n];
    };
    return { button, list, model, hint, start };
  }
  function edit(name, value, event = 'change') {
    const el = $('#cfg-asr-' + name);
    el.value = value;
    el.dispatchEvent(new w.Event(event, { bubbles: true }));
  }
  return { w, state, $, requests, form, view, edit, mount, ...mount() };
}

function empty({ button, list, hint }) {
  assert.equal(list.hidden, true);
  assert.equal(list.options.length, 0);
  assert.equal(list.onchange, null);
  assert.equal(hint.hidden, true);
  assert.equal(button.disabled, false);
}

for (const back of [false, true]) {
  test('ASR 切换服务' + (back ? '再切回原服务' : '') + '后不再接受旧列表', appDom, async t => {
    const f = setup(t);
    const old = f.start();
    f.edit('service', 'siliconflow');
    if (back) {
      f.edit('service', 'custom');
      f.edit('baseurl', example, 'input');
    }
    old.resolve(reply('outdated'));
    await tick();
    empty(f);
    assert.equal(old.signal.aborted, true);
    assert.equal(f.model.value, '');
    assert.equal(f.requests.length, 1);
  });
}

for (const [name, value, event] of [
  ['mode', 'local', 'change'], ['baseurl', example + '/x', 'input'],
  ['key', 'typed', 'input'], ['key', 'changed', 'change'],
  ['secretid', 'changed', 'input'], ['secretkey', 'changed', 'change'], ['appid', 'changed', 'input']
]) {
  test('ASR 查询在 ' + name + ' ' + event + ' 后立即失效，同值恢复也不能复活', appDom, async t => {
    const f = setup(t);
    const previous = f.$('#cfg-asr-' + name).value;
    const old = f.start();
    f.edit(name, value, event);
    f.edit(name, previous, event);
    empty(f);
    old.resolve(reply('outdated'));
    await tick();
    empty(f);
    assert.equal(old.signal.aborted, true);
    assert.equal(f.model.value, 'draft');
  });
}

for (const lateFailure of [true, false]) {
  for (const oldFirst of [true, false]) {
    test('ASR 两轮乱序，旧' + (lateFailure ? '失败' : '成功') + (oldFirst ? '先到' : '后到'), appDom, async t => {
      const f = setup(t);
      const a = f.start();
      f.edit('key', 'new', 'input');
      const b = f.start();
      const finishOld = () => lateFailure ? a.reject(new Error('403 obsolete')) : a.resolve(reply('old'));
      if (oldFirst) {
        const pending = f.hint.textContent;
        finishOld();
        await tick();
        assert.equal(f.button.disabled, true);
        assert.equal(f.list.hidden, true);
        assert.equal(f.hint.textContent, pending);
      }
      b.resolve(reply());
      await tick();
      if (!oldFirst) {
        finishOld();
        await tick();
      }
      assert.equal(f.button.disabled, false);
      assert.deepEqual([...f.list.options].map(el => el.value), ['', 'current']);
      assert.match(f.hint.textContent, /current/);
      assert.match(f.hint.textContent, /已排除/);
      f.edit('model-pick', 'current');
      assert.equal(f.model.value, 'current');
      assert.equal(f.requests.length, 2);
    });
  }
}

for (const action of ['remount', 'pagehide', 'tab', 'epoch', 'url', 'field']) {
  test('ASR 页面或控件变化后拒绝旧结果 · ' + action, appDom, async t => {
    const f = setup(t);
    const old = f.start();
    if (action === 'remount') f.mount();
    if (action === 'pagehide') f.w.dispatchEvent(new f.w.Event('pagehide'));
    if (action === 'tab') { f.state.tab = 'chats'; f.view.classList.remove('active'); }
    if (action === 'epoch') f.state.settingsFormEpoch++;
    if (action === 'url') f.$('#cfg-asr-baseurl').value = example + '/new';
    if (action === 'field') f.model.replaceWith(f.model.cloneNode(true));
    old.resolve(reply('outdated'));
    await tick();
    assert.equal(f.list.hidden, true);
    assert.equal(f.list.options.length, 0);
    assert.equal(f.$('#cfg-asr-model-pick').hidden, true);
    assert.equal(f.$('#cfg-asr-model').value, 'draft');
    if (action !== 'remount') assert.equal(f.button.disabled, false);
  });
}

test('ASR 已加载后重拉先清空，旧 onchange 不得污染重新绘制的表单或更新的列表', appDom, async t => {
  const f = setup(t);
  f.start().resolve(reply('old'));
  await tick();
  const old = f.list.onchange;
  assert.equal(typeof old, 'function');
  const next = f.start();
  assert.equal(f.list.hidden, true);
  assert.equal(f.list.options.length, 0);
  next.resolve(reply('new'));
  await tick();
  f.list.value = 'new';
  old();
  assert.equal(f.model.value, 'draft');
  const current = f.list.onchange;
  assert.equal(typeof current, 'function');
  const other = f.mount();
  current();
  assert.equal(other.model.value, 'draft');
  assert.equal(f.requests.length, 2);
});

for (const status of [401, 403, 500]) {
  test('ASR 当前失败仅显示固定提示并允许重试 · ' + status, appDom, async t => {
    const f = setup(t);
    const marker = 'synthetic-detail';
    f.start().reject(Object.assign(new Error(marker), { status }));
    await tick();
    assert.equal(f.hint.hidden, false);
    assert.equal(f.hint.textContent.includes(marker), false);
    assert.match(f.hint.textContent, status === 500 ? /失败/ : /拒绝/);
    assert.equal(f.button.disabled, false);
    f.start().resolve({ models: [] });
    await tick();
    assert.match(f.hint.textContent, /空/);
    assert.equal(f.list.hidden, true);
    f.start().resolve(reply());
    await tick();
    assert.equal(f.list.hidden, false);
  });
}

test('ASR 无地址时不发送，掩码不外传，单次点击只产生一个查询', appDom, async t => {
  const f = setup(t);
  f.edit('baseurl', '', 'input');
  f.button.click();
  assert.equal(f.requests.length, 0);
  assert.equal(f.hint.hidden, false);
  f.edit('baseurl', example, 'input');
  f.edit('key', '******', 'input');
  const req = f.start();
  f.button.click();
  assert.equal(f.requests.length, 1);
  assert.deepEqual(req.body, { baseUrl: example, apiKey: '' });
  req.resolve(reply('one<two'));
  await tick();
  assert.equal(f.list.options.length, 2);
  assert.equal(f.list.options[1].value, 'one<two');
  f.edit('model-pick', 'one<two');
  assert.equal(f.model.value, 'one<two');
  f.edit('key', 'edited', 'input');
  empty(f);
});

for (const failed of [true, false]) {
  test('ASR 凭据无事件更改后不接受迟到' + (failed ? '失败' : '结果'), appDom, async t => {
    const f = setup(t);
    const old = f.start();
    f.$('#cfg-asr-key').value = 'replaced';
    if (failed) old.reject(new Error('403 denied'));
    else old.resolve(reply('obsolete'));
    await tick();
    empty(f);
    assert.equal(f.model.value, 'draft');
  });
}

for (const [before, after] of [['', 'typed'], ['typed', 'other'], ['typed', '']]) {
  test('ASR 列表载入后凭据无事件' + (!before ? '新增' : after ? '等长改写' : '删除') + '，旧选项失效且可重新查询', appDom, async t => {
    const f = setup(t);
    const key = f.$('#cfg-asr-key');
    key.value = before;
    f.start().resolve(reply('obsolete'));
    await tick();
    assert.equal(f.list.hidden, false);
    key.value = after;
    f.edit('model-pick', 'obsolete');
    assert.equal(f.model.value, 'draft');
    empty(f);
    assert.equal(f.requests.length, 1);
    f.start().resolve(reply());
    await tick();
    f.edit('model-pick', 'current');
    assert.equal(f.model.value, 'current');
    assert.equal(f.requests.length, 2);
  });
}

test('ASR 掩码与空串均未提交新凭据，列表仍可使用', appDom, async t => {
  const f = setup(t);
  const key = f.$('#cfg-asr-key');
  key.value = '******';
  f.start().resolve(reply());
  await tick();
  key.value = '';
  f.edit('model-pick', 'current');
  assert.equal(f.model.value, 'current');
  assert.equal(f.requests.length, 1);
});
