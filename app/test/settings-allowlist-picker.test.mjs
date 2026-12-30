import assert from 'node:assert/strict';
import { test } from 'node:test';
import { settingsDom, settingsPage } from './helpers/settings-behavior.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));

function rosterPage(t) {
  const view = settingsPage(t, 'allow');
  const { $, field, window, config, state, render, patch } = view;
  config.allow = { groups: ['11', '22'], private: ['51', '52'] };
  config.allowAllWhenEmpty = true;
  config.deny = { groups: ['88'], private: ['89'] };
  render('allow');
  const calls = [];
  const events = [];
  $('#settings-form').addEventListener('input', event => events.push(event.target.id));
  $('#settings-form').addEventListener('change', event => events.push(event.target.id));
  window.api = (url, opts) => {
    const task = Promise.withResolvers();
    calls.push({ url, method: opts?.method || 'GET', ...task });
    return task.promise;
  };
  t.after(() => {
    assert.ok(calls.every(c => c.method === 'GET' && /^\/api\/onebot\/(groups|friends)$/.test(c.url)));
    assert.equal(patch().allowAllWhenEmpty, true);
    assert.deepEqual(patch().deny, config.deny);
  });
  const request = kind => {
    const index = calls.length;
    field('pick-' + kind + '-btn').click();
    assert.equal(calls.length, index + 1);
    const call = calls[index];
    assert.equal(call.url, '/api/onebot/' + kind);
    return {
      async reply(ids) {
        call.resolve({ [kind]: ids.map(id => ({ id, name: '示例' })) });
        await tick();
      },
      async fail() {
        call.reject(new Error('模拟失败'));
        await tick();
      }
    };
  };
  const choose = id => $('.pick-item input[value="' + id + '"]').click();
  const dirty = expected => {
    assert.equal(state.settingsDirty, expected);
    assert.equal($('#settings-form .save-bar').dataset.dirty, expected ? '1' : '0');
  };
  return { ...view, events, calls, request, choose, dirty };
}

for (const [kind, inputId, ids, key] of [
  ['groups', 'cfg-allowgroups', ['11', '22', '33'], 'groups'],
  ['friends', 'cfg-allowprivate', ['51', '52', '53'], 'private']
]) {
  test(kind + ' 选择后只派发一次冒泡输入，离开时可选择留下或丢弃', settingsDom, async t => {
    const { request, choose, events, dirty, field, $, window, patch, state } = rosterPage(t);
    await request(kind).reply(ids);
    choose(ids[2]);
    const apply = $('#pick-apply');
    apply.click();
    apply.click();
    assert.deepEqual(events, [inputId]);
    assert.deepEqual(patch().allow[key], ids);
    dirty(true);
    const replies = [false, true];
    window.askForConfirmation = async () => replies.shift();
    await window.selectSettingsSection('chat');
    assert.equal(state.settingsSection, 'allow');
    assert.equal(field(inputId).value, ids.join(','));
    dirty(true);
    window.renderSettings = () => {};
    await window.selectSettingsSection('chat');
    assert.deepEqual(replies, []);
    assert.equal(state.settingsSection, 'chat');
    assert.equal(state.settingsDirty, false);
    state.settingsSection = 'allow';
  });

  test(kind + ' 取消、点遮罩和无变更确认保留格式与原脏状态', settingsDom, async t => {
    const { request, choose, events, dirty, field, $, input } = rosterPage(t);
    const value = ids[1] + '， ' + ids[0] + ' ' + ids[1];
    field(inputId).value = value;
    for (const exit of ['#pick-cancel', '.modal-overlay', '#pick-apply']) {
      await request(kind).reply(ids);
      choose(ids[2]);
      if (exit === '#pick-apply') choose(ids[2]);
      $(exit).click();
      assert.ok(!$('#pick-apply'));
      assert.equal(field(inputId).value, value);
      assert.deepEqual(events, []);
      dirty(false);
    }
    input(inputId, value);
    await request(kind).reply(ids);
    $('#pick-apply').click();
    assert.deepEqual(events, [inputId]);
    dirty(true);
  });

  test(kind + ' 数字型条目与录入的文本编号指向同一个选项', settingsDom, async t => {
    const { request, $, events, dirty } = rosterPage(t);
    await request(kind).reply(ids.map(Number));
    assert.equal($('.pick-item input[value="' + ids[0] + '"]').checked, true);
    $('#pick-apply').click();
    assert.deepEqual(events, []);
    dirty(false);
  });

  test(kind + ' 部分名单保留未列出项、原序和重复项，只删除显式取消勾选的项', settingsDom, async t => {
    const { request, choose, events, dirty, field, $, patch } = rosterPage(t);
    field(inputId).value = [ids[1], '77', ids[0], ids[1]].join(',');
    await request(kind).reply([ids[2], ids[0]]);
    assert.equal($('.pick-item input[value="' + ids[0] + '"]').checked, true);
    choose(ids[0]);
    choose(ids[2]);
    $('#pick-apply').click();
    assert.deepEqual(patch().allow[key], [ids[1], '77', ids[1], ids[2]]);
    await request(kind).reply([ids[2], ids[1], '77']);
    for (const id of ['77', ids[1], ids[2]]) choose(id);
    $('#pick-apply').click();
    assert.deepEqual(patch().allow[key], []);
    assert.deepEqual(events, [inputId, inputId]);
    dirty(true);
  });
}

test('群和好友请求倒序返回，早期成功或失败不干扰后开的名单', settingsDom, async t => {
  const { request, $, $$, events, dirty } = rosterPage(t);
  for (const fail of [true, false]) {
    const first = request('groups');
    await request('friends').reply(['51', '52']);
    const label = $('#pick-result').textContent;
    if (fail) await first.fail();
    else await first.reply(['11', '22']);
    assert.equal($('#pick-result').textContent, label);
    assert.equal($$('#pick-apply').length, 1);
    assert.deepEqual($$('.pick-item input').map(el => el.value), ['51', '52']);
    $('#pick-cancel').click();
    assert.equal($('#pick-result').textContent, '');
  }
  assert.deepEqual(events, []);
  dirty(false);
});

test('名单取回前改值、离开、同区重挂及换区返回均不挂旧弹窗', settingsDom, async t => {
  const { request, $, events, render, state, input } = rosterPage(t);
  for (const invalidate of [
    () => input('cfg-allowgroups', '33'),
    () => { state.tab = 'control'; },
    () => render('allow'),
    () => { render('messageTypes'); render('allow'); }
  ]) {
    const pending = request('groups');
    invalidate();
    await pending.reply(['11', '22']);
    assert.ok(!$('#pick-apply'));
    state.tab = 'settings';
    render('allow');
  }
  assert.deepEqual(events, ['cfg-allowgroups']);
});

test('弹窗期间手改值、重新挂载或替换配置，旧确认均不回写', settingsDom, async t => {
  const { request, choose, $, field, input, events, render, state } = rosterPage(t);
  const id = 'cfg-allowprivate';
  for (const invalidate of [
    () => { field(id).value = '77'; },
    () => input(id, '78'),
    () => { input(id, '79'); input(id, '51,52'); },
    () => render('allow'),
    () => { state.config = structuredClone(state.config); }
  ]) {
    render('allow');
    await request('friends').reply(['51', '52', '53']);
    choose('53');
    const apply = $('#pick-apply');
    invalidate();
    const before = [field(id).value, state.settingsDirty, events.length];
    apply.click();
    assert.deepEqual([field(id).value, state.settingsDirty, events.length], before);
    assert.ok(!$('#pick-apply'));
  }
});

test('名单为空或获取失败时保留手填值，原按钮仍能重试', settingsDom, async t => {
  const { request, $, field, events, dirty } = rosterPage(t);
  await request('friends').reply([]);
  assert.match($('#pick-result').textContent, /没拉到/);
  await request('friends').fail();
  assert.match($('#pick-result').textContent, /失败/);
  assert.ok(!$('#pick-apply'));
  await request('friends').reply(['51', '52']);
  $('#pick-cancel').click();
  assert.equal(field('cfg-allowprivate').value, '51,52');
  assert.deepEqual(events, []);
  dirty(false);
});

test('新入口遇到旧弹窗实现时安全退出，不让旧确定按钮修改草稿', settingsDom, async t => {
  const { request, $, doc, window, field, events, dirty } = rosterPage(t);
  const current = window.mountWhitelistPicker;
  window.mountWhitelistPicker = ({ resultEl, prevLabel }) => {
    assert.equal(resultEl, $('#pick-result'));
    assert.equal(prevLabel, '');
    const overlay = doc.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.innerHTML = '<button id="pick-apply">确认</button>';
    doc.body.appendChild(overlay);
  };
  await request('groups').reply(['11', '22', '33']);
  assert.ok(!$('#pick-apply'));
  assert.match($('#pick-result').textContent, /刷新/);
  assert.equal(field('cfg-allowgroups').value, '11,22');
  assert.deepEqual(events, []);
  dirty(false);
  window.mountWhitelistPicker = current;
  await request('groups').reply(['11', '22']);
  $('#pick-cancel').click();
});

test('旧入口传入原始参数，确认、取消和控件重挂仍保护草稿', settingsDom, async t => {
  const { $, render, window, field, events, dirty, choose } = rosterPage(t);
  const open = () => {
    const resultEl = $('#pick-result');
    resultEl.textContent = '拉取中…';
    window.mountWhitelistPicker({
      isGroups: true, list: [{ id: '33', name: '示例' }], resultEl, prevLabel: '', parseList: window.parseList
    });
  };
  open();
  choose('33');
  $('#pick-cancel').click();
  assert.equal($('#pick-result').textContent, '');
  dirty(false);
  open();
  choose('33');
  const apply = $('#pick-apply');
  render('allow');
  apply.click();
  assert.equal(field('cfg-allowgroups').value, '11,22');
  dirty(false);
  open();
  choose('33');
  $('#pick-apply').click();
  assert.equal(field('cfg-allowgroups').value, '11,22,33');
  dirty(true);
  assert.deepEqual(events, ['cfg-allowgroups']);
});
