import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { appDom, appPage } from './helpers/app-behavior.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
const first = 'https://model.invalid/v1';
const second = 'https://other.invalid/v1';
const paths = {
  chat: ['#test-provider-btn', '/api/providers/test-chat'],
  list: ['#fetch-current-models-btn', '/api/providers/fetch-models'],
  probe: ['#probe-thinking-btn', '/api/providers/probe-thinking'],
  add: ['#confirm-add-provider-btn', '/api/providers']
};

// Never retain a credential in the captured request list or compare it in a
// diagnostic assertion. A deferred fake transport may ignore request aborts.
function setup(t) {
  const { w, state, $, $$ } = appPage(t);
  const form = $('#settings-form');
  $('#view-settings').classList.add('active');
  Object.assign(state, {
    tab: 'settings', settingsSection: 'api', settingsDirty: false, settingsFormEpoch: 0,
    config: { api: { provider: 'selected', baseUrl: first, model: 'draft', thinking: 'on' } },
    providers: [{ id: 'selected', baseURL: first, models: ['draft'], hasKey: true }]
  });
  const requests = [], errors = [];
  const keys = [randomUUID(), randomUUID(), randomUUID()];
  t.after(() => {
    assert.deepEqual(errors, []);
    const publicState = JSON.stringify([state.config, state.lastProbeNote, state.lastProviderHint]);
    for (const key of keys) {
      assert.ok(!publicState.includes(key));
      assert.ok(!w.document.body.textContent.includes(key));
    }
  });
  const keyIndex = value => value ? keys.indexOf(value) : -2;
  w.api = (path, options = {}) => {
    if (path === '/api/providers/key?providerId=selected' && !options.method) {
      return Promise.resolve({ apiKey: keys[2] });
    }
    if (options.method !== 'POST' || (path !== '/api/providers/models'
        && !Object.values(paths).some(([, url]) => url === path))) {
      errors.push('unexpected request');
      return Promise.reject(new Error('unexpected request'));
    }
    const gate = Promise.withResolvers();
    const { baseUrl, apiKey, ...rest } = JSON.parse(options.body);
    assert.ok(!keys.some(k => JSON.stringify([rest, baseUrl, options.headers]).includes(k)));
    requests.push({
      ...gate, path, baseUrl, bound: options.configSnapshot === state.config, key: keyIndex(apiKey),
      keyBound: !!baseUrl && rest.keyTarget === baseUrl, hasExtra: rest.extraBody !== undefined,
      hasProvider: Boolean(rest.providerId)
    });
    return gate.promise;
  };
  w.configRevision = Object.assign(() => 'first', { protection: 'scoped-v1' });
  w.api.protection = 'scoped-v1';
  w.api.configRevision = w.configRevision;
  function edit(selector, value, event = 'input') {
    const node = $(selector);
    node.value = value;
    if (event) node.dispatchEvent(new w.Event(event, { bubbles: true }));
  }
  function mount() {
    state.settingsFormEpoch++;
    form.dataset.section = 'api';
    form.innerHTML = w.renderApiSection(state.config);
    w.bindSettingsModelsAndKeys(state.config);
    edit('.mr-id', 'new');
  }
  function start(action, count = 1) {
    const before = requests.length;
    const [button, url] = paths[action];
    $(button).click();
    assert.equal(requests.length, before + count, action);
    if (!count) return;
    const task = requests[before];
    assert.equal(task.path, url);
    return task;
  }
  mount();
  const key = $('#cfg-apikey');
  const use = index => edit('#cfg-apikey', keys[index]);
  const change = (url = second, event = 'input') => edit('#cfg-baseurl', url, event);
  const preset = () => edit('#new-service-preset', 'deepseek', 'change');
  return { w, state, $, $$, mount, requests, edit, key, use, change, preset, start, keyIndex };
}

// END_FIXTURE
const queries = ['chat', 'list', 'probe'];

for (const [name, switchTo] of [
  ['切预设', f => f.preset()],
  ['手填地址', f => f.change()],
  ['同域不同路径', f => f.change(first + '/team')],
  ['路径区分大小写', f => f.change(first.replace('v1', 'V1'))],
  ['仅改端口', f => f.change(first.replace('invalid', 'invalid:9443'))],
  ['仅改协议', f => f.change(first.replace('https', 'http'), 'change')],
  ['静默改地址', f => f.change(second, '')]
]) {
  test('模型密钥仅随目标使用 / ' + name, appDom, t => {
    const f = setup(t);
    f.use(0);
    switchTo(f);
    const target = f.$('#cfg-baseurl').value;
    assert.notEqual(target, first);
    // No event means the first possible check is the action itself.
    if (name !== '静默改地址') assert.equal(f.key.value.length, 0);
    for (const action of queries) {
      const r = f.start(action);
      assert.equal(r.baseUrl, target);
      assert.equal(r.key, -2);
    }
    assert.equal(f.key.value.length, 0);
    f.start('add', 0);
    assert.match(f.$('#provider-action-hint').textContent, /密钥|Key/i);
    f.use(1);
    for (const action of [...queries, 'add']) {
      const r = f.start(action);
      assert.equal(r.baseUrl, target);
      assert.equal(r.key, 1);
      assert.equal(r.keyBound, true);
      assert.equal(r.hasProvider, false);
    }
  });
}

test('模型密钥退回原地址也不能复活上轮输入，末尾斜线仍属于原服务', appDom, t => {
  const f = setup(t);
  f.use(0);
  f.change();
  f.change(first);
  assert.equal(f.key.value.length, 0);
  f.use(1);
  f.change(first + '/');
  for (const action of [...queries, 'add']) assert.equal(f.start(action).key, 1);
});

test('模型密钥已存值仅供显示，切换服务后不再回读上一家', appDom, async t => {
  const f = setup(t);
  assert.equal(f.key.value === '******', true);
  f.$('#cfg-apikey-toggle').click();
  await tick();
  assert.equal(f.keyIndex(f.key.value), 2);
  assert.equal(f.start('list').key, -2);
  f.change();
  assert.equal(f.key.type, 'password');
  assert.equal(f.key.value.length, 0);
  f.$('#cfg-apikey-toggle').click();
  await tick();
  assert.equal(f.key.value.length, 0);
  f.use(1);
  assert.equal(f.start('chat').key, 1);
});

test('显示中的手填值随地址切换清空，重新隐藏不能恢复旧值', appDom, async t => {
  const f = setup(t);
  f.use(0);
  f.$('#cfg-apikey-toggle').click();
  await tick();
  assert.equal(f.key.type, 'text');
  f.preset();
  assert.equal(f.key.type, 'password');
  assert.equal(f.key.value.length, 0);
  assert.equal(f.start('chat').key, -2);
});

function reply(tag) {
  return { models: [tag], result: { ok: true, latencyMs: 12, note: tag, canDisable: true } };
}

function observations(f) {
  const { state, $, $$ } = f;
  return [
    $('#provider-test-result').textContent, $('#provider-action-hint').textContent, $('#probe-thinking-result').textContent,
    state.lastProviderHint, state.lastProbeNote, state.config.api.thinkingProbe?.note,
    ...$$('.ma-check').map(m => m.value)
  ].join(' ');
}

for (const action of queries) {
  const button = paths[action][0];
  for (const [name, alter] of [
    ['换基址', f => f.change()],
    ['原址改密钥', f => f.use(1)],
    ['换回原址', f => { f.change(); f.change(first); }],
    ['改回原密钥', f => { f.use(1); f.use(0); }],
    ['静默换址', f => f.change(second, '')],
    ['换配置', f => { f.state.config = structuredClone(f.state.config); }],
    ['重挂表单', f => f.mount()]
  ]) {
    test('模型请求 ' + action + ' / ' + name + ' 不采纳旧结果', appDom, async t => {
      const f = setup(t);
      f.use(0);
      const old = f.start(action);
      alter(f);
      old.resolve(reply('superseded'));
      await tick();
      assert.doesNotMatch(observations(f), /superseded/);
      assert.equal(f.$$('.model-modal-overlay').length, 0);
      assert.equal(f.requests.length, 1);
    });
  }
  for (const before of [false, true]) {
    test('模型请求 ' + action + (before ? ' 旧失败早到不解锁' : ' 旧成功迟到不覆盖'), appDom, async t => {
      const f = setup(t);
      f.use(0);
      const old = f.start(action);
      f.use(1);
      const next = f.start(action);
      assert.equal(next.key, 1);
      if (before) {
        const pending = [f.$(button).textContent, f.$(button).disabled, observations(f)];
        old.reject(new Error('superseded'));
        await tick();
        assert.deepEqual([f.$(button).textContent, f.$(button).disabled, observations(f)], pending);
      }
      next.resolve(reply('adopted'));
      await tick();
      assert.equal(f.$(button).disabled, false);
      const accepted = observations(f);
      assert.match(accepted, /adopted/);
      if (!before) {
        old.resolve(reply('superseded'));
        await tick();
        assert.equal(observations(f), accepted);
      }
      assert.equal(f.$$('.model-modal-overlay').length, Number(action === 'list'));
      assert.equal(f.requests.length, 2);
    });
  }
}

async function openList(f) {
  const job = f.start('list');
  job.resolve(reply('new-model'));
  await tick();
  f.$('.ma-check').click();
  return f.$('#ma-apply');
}

for (const [name, change] of [
  ['切换地址', f => f.change(first)],
  ['切换地址又改回', f => { f.change(first); f.change(); }],
  ['更换密钥', f => f.use(1)],
  ['密钥改回原值', f => { f.use(1); f.use(0); }],
  ['静默改密钥', f => { f.key.value = 'other-input'; }],
  ['重绘表单', f => f.mount()],
  ['关闭动画中', f => f.$('#ma-cancel').click()]
]) {
  test('模型弹窗失效 / ' + name + ' 不提交', appDom, async t => {
    const f = setup(t);
    f.change();
    f.use(0);
    const button = await openList(f);
    change(f);
    button.click();
    await tick();
    assert.equal(f.requests.length, 1);
  });
}

for (const registered of [true, false]) {
  test('模型弹窗 / ' + (registered ? '已登记服务不带密钥' : '新服务连同完整地址提交') + '且仅提交一次', appDom, async t => {
    const f = setup(t);
    if (!registered) f.change();
    f.use(1);
    const button = await openList(f);
    button.click();
    button.click();
    assert.equal(f.requests.length, 2);
    const r = f.requests[1];
    assert.equal(r.path, registered ? '/api/providers/models' : '/api/providers');
    assert.equal(r.key, registered ? -2 : 1);
    assert.equal(r.baseUrl, registered ? first : second);
    assert.equal(r.hasProvider, registered);
    if (!registered) assert.equal(r.keyBound, true);
    assert.equal(r.bound, true);
    r.resolve({ ok: true, provider: {
      id: registered ? 'selected' : 'new', baseURL: registered ? first : second, models: ['new-model']
    } });
    await tick();
    assert.match(f.$('#provider-action-hint').textContent, /已加入/);
    assert.equal(f.keyIndex(f.$('#cfg-apikey').value), 1);
    assert.equal(f.$('.mr-id').value, 'new');
  });
}

test('匿名列表可看，新增服务须重新填密钥', appDom, async t => {
  const f = setup(t);
  f.change();
  const button = await openList(f);
  button.click();
  assert.equal(f.requests.length, 1);
  assert.match(f.$('#ma-count').textContent, /密钥/);
});

test('模型探测 / 更换服务后不带上家的请求参数或 ID，临时结论不进配置', appDom, async t => {
  const f = setup(t);
  f.edit('#cfg-extra-body', '{"trial":true}');
  const a = f.start('probe');
  assert.ok(a.hasExtra && a.hasProvider);
  f.change(first + '/beta');
  const b = f.start('probe');
  assert.ok(!b.hasExtra && !b.hasProvider);
  b.resolve({ ...reply('draft-only'), persisted: false });
  await tick();
  assert.equal(f.state.config.api.thinkingProbe, undefined);
  assert.equal(f.state.lastProbeNote, '');
  assert.match(f.$('#probe-thinking-result').textContent, /draft-only/);
});

for (const persisted of [false, true]) {
  test('模型探测 / 同地址持久化确认 ' + persisted, appDom, async t => {
    const f = setup(t);
    const a = f.start('probe');
    a.resolve({ ...reply('probe-result'), persisted });
    await tick();
    assert.equal(f.state.config.api.thinkingProbe?.note, persisted ? 'probe-result' : undefined);
    assert.match(f.$('#probe-thinking-result').textContent, /probe-result/);
  });
}

for (const action of [...queries, 'add']) {
  test('模型请求 ' + action + ' / 409 只显示固定刷新提示，不清草稿', appDom, async t => {
    const f = setup(t);
    f.use(1);
    const req = f.start(action);
    req.reject(Object.assign(new Error('untrusted-message'), { status: 409 }));
    await tick();
    assert.match(observations(f), /刷新/);
    assert.doesNotMatch(observations(f), /untrusted-message/);
    assert.equal(f.keyIndex(f.key.value), 1);
  });
  test('模型请求 ' + action + ' / 混载旧密钥控件时不提交', appDom, t => {
    const f = setup(t);
    f.use(1);
    delete f.key.providerOwner;
    f.start(action, 0);
    assert.match(observations(f), /刷新/);
  });
  test('模型请求 ' + action + ' / 混载旧按钮绑定时不提交', appDom, t => {
    const f = setup(t);
    f.use(1);
    delete f.$(paths[action][0]).providerGuard;
    f.start(action, 0);
    assert.match(observations(f), /刷新/);
  });
}

test('手动确认迟到不改写新表单或清空编辑', appDom, async t => {
  const f = setup(t);
  f.use(0);
  const r = f.start('add');
  f.use(1);
  f.edit('.mr-id', 'pending');
  r.resolve({ created: true });
  await tick();
  assert.equal(f.$('.mr-id').value, 'pending');
  assert.equal(f.keyIndex(f.key.value), 1);
  assert.doesNotMatch(observations(f), /已添加|已保存/);
});


for (const registered of [true, false]) {
  for (const cause of ['empty', 'wrong provider', 'wrong target', 'missing model', '409', 'lost reply']) {
    test('模型弹窗不认领缺失或过期回执 / ' + cause + ' / ' + registered, appDom, async t => {
      const f = setup(t);
      if (!registered) f.change();
      f.use(1);
      const button = await openList(f);
      button.click();
      assert.equal(f.requests.length, 2);
      const provider = {
        id: registered ? 'selected' : 'new', baseURL: registered ? first : second, models: ['new-model']
      };
      if (cause === 'wrong provider') provider.id = registered ? 'other' : '';
      if (cause === 'wrong target') provider.baseURL = registered ? second : first;
      if (cause === 'missing model') provider.models = ['different'];
      const r = f.requests[1];
      if (cause === '409' || cause === 'lost reply') r.reject(Object.assign(new Error('untrusted-message'),
        { status: cause === '409' ? 409 : 0 }));
      else r.resolve(cause === 'empty' ? {} : { ok: true, provider });
      await tick();
      assert.doesNotMatch(f.w.document.body.textContent, /untrusted-message/);
      assert.match(f.$('#ma-count').textContent, /刷新/);
      assert.equal(f.keyIndex(f.key.value), 1);
      button.click();
      assert.equal(f.requests.length, 2);
    });
  }
}

for (const change of ['trigger save', 'edit', 'switch tab', 'owner replaced', 'close']) {
  test('加入列表不认领迟到回执 / ' + change, appDom, async t => {
    const f = setup(t);
    f.use(0);
    const button = await openList(f);
    button.click();
    assert.equal(f.requests.length, 2);
    if (change === 'trigger save') f.state.settingsSaveEpoch++;
    if (change === 'edit') f.use(1);
    if (change === 'switch tab') f.state.tab = 'control';
    if (change === 'owner replaced') f.state.providers[0] = structuredClone(f.state.providers[0]);
    if (change === 'close') f.$('#ma-cancel').click();
    f.$('#provider-action-hint').textContent = 'new-view';
    f.requests[1].resolve({ ok: true, provider: { id: 'selected', baseURL: first, models: ['new-model'] } });
    await tick();
    assert.equal(f.$('#provider-action-hint').textContent, 'new-view');
    assert.equal(f.requests.length, 2);
  });
}
