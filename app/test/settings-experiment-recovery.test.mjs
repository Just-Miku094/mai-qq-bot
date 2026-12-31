import test from 'node:test';
import assert from 'node:assert/strict';
import { settingsDom, settingsPage } from './helpers/settings-behavior.mjs';

// The full console promotes identity and incidents off this page. These cases
// use the actual base renderer before extensions, keeping the legacy controls testable.
const ids = {
  identityPilot: 'cfg-identity-pilot-enabled',
  incidentPilot: 'cfg-incident-pilot-enabled',
  livingMemory: 'cfg-living-memory-enabled'
};
const admin = '72531';
const tick = () => new Promise(resolve => setImmediate(resolve));
const denied = () => Object.assign(new Error('fixture'), { status: 400 });
const conflict = () => Object.assign(new Error('fixture'), { status: 409, code: 'CONFIG_CONFLICT' });

function setup(t, { owner = admin, enabled = false, count = 1 } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const page = settingsPage(t);
  const { state, window: w, config, render, field, $, patch } = page;
  const posts = [], unexpected = [], reads = [];
  let revision = 'R1';
  const setRevision = value => { revision = value; };
  w.configRevision = c => c === config ? revision : 'R2';
  w.startListPoller = w.refreshStatus = async () => {};
  w.api = async (url, options) => {
    if ((!options?.method || options.method === 'GET') &&
        /^\/api\/(identity-pilot|incident-pilot|living-memory|slang-pilot)\/status$/.test(url)) {
      reads.push(url);
      return {};
    }
    if (url !== '/api/config' || options?.method !== 'POST') {
      unexpected.push('unexpected operation');
      throw new Error('unplanned');
    }
    const gate = Promise.withResolvers();
    posts.push({ ...gate, body: JSON.parse(options.body) });
    return gate.promise;
  };
  w.api.protection = 'scoped-v1';
  w.api.configRevision = w.configRevision;
  Object.assign(config, {
    allowAllWhenEmpty: false, allow: { private: [admin] },
    identityPilot: { enabled, graduated: false },
    incidentPilot: { enabled, graduated: false, ownerUin: owner },
    livingMemory: { enabled, graduated: false },
    groupGame: { enabled: false, maxPlayers: 8 }
  });
  const baseline = structuredClone(config);
  const references = Object.entries(ids).map(([key]) => [key, config[key]]);
  const pristine = () => {
    assert.ok(references.every(([key, ref]) => config[key] === ref), 'changed original nested object');
    assert.deepEqual(config, baseline, 'mutated original configuration');
  };
  render('experiments');
  assert.equal(reads.length, 4);
  t.after(() => {
    assert.equal(posts.length, count);
    assert.deepEqual(unexpected, []);
  });
  const toggle = key => field(ids[key]);
  const game = () => field('cfg-game-enabled');
  const note = () => field('experiment-launch-result');
  const dirty = expected => {
    assert.equal(state.settingsDirty, expected);
    assert.equal($('#settings-form .save-bar').dataset.dirty, expected ? '1' : '0');
    assert.equal(field('discard-cfg-btn').disabled, !expected);
  };
  const proceed = value => {
    $('#experiment-owner-uin').value = value;
    $('[data-owner-confirm]').click();
  };
  const success = (idx = 0) => {
    const fresh = { ...structuredClone(baseline), ...structuredClone(posts[idx].body) };
    posts[idx].resolve({ ok: true, config: fresh });
    return fresh;
  };
  return { ...page, posts, reads, toggle, game, dirty, proceed, pristine, note, success, setRevision, patch };
}

for (const key of Object.keys(ids)) {
  for (const result of ['接受', '拒绝', '冲突', '未知', '换区迟成功', '同区重挂迟失败']) {
    test('开关主矩阵 / ' + key + ' / ' + result, settingsDom, async t => {
      const p = setup(t);
      const { posts, toggle, render, state, config, dirty, pristine, patch, note, $, field, success } = p;
      const initial = toggle(key);
      initial.click();
      await tick();
      assert.equal(posts.length, 1);
      assert.equal(posts[0].body[key].enabled, true);
      assert.equal(posts[0].body[key].graduated, false);
      assert.equal(initial.disabled, true);
      assert.equal(note().textContent, '保存中…');
      const originalKept = config[key].enabled === false;
      let expected = config;
      const late = result.includes('迟');
      if (late) {
        render(result === '换区迟成功' ? 'messageTypes' : 'experiments');
        field('cfg-save-result').textContent = '本页提示';
      }
      t.mock.timers.tick(1000);
      if (result === '接受') expected = success();
      else if (result === '换区迟成功') success();
      else posts[0].reject(result === '冲突' ? conflict() : result === '未知' ? new TypeError('offline') : denied());
      await tick();
      assert.equal(originalKept, true, 'wrote while waiting');
      pristine();
      assert.ok(state.config === expected);
      if (late) {
        assert.equal(field('cfg-save-result').textContent, '本页提示');
        assert.ok(!$('#cfg-save-stale'));
        dirty(false);
        return;
      }
      assert.equal(toggle(key).disabled, false);
      assert.equal(toggle(key).checked, result !== '拒绝');
      assert.equal(patch()[key].enabled, result !== '拒绝');
      dirty(result === '未知' || result === '冲突');
      if (result === '未知') assert.match(note().textContent, /核对|确认/);
      if (result === '冲突') assert.match(note().textContent, /冲突/);
      if (result === '接受' && key === 'livingMemory') assert.ok(toggle(key) === initial);
    });
  }
}

for (const result of ['取消', '非法后取消', '换区迟确认', '替换配置迟确认']) {
  test('管理员矩阵 / ' + result, settingsDom, async t => {
    const { $, field, state, render, toggle, proceed, dirty, pristine, config } = setup(t, { owner: '', count: 0 });
    toggle('incidentPilot').click();
    assert.ok($('#experiment-owner-uin'));
    if (result === '非法后取消') {
      proceed('99887');
      assert.match($('#experiment-owner-error').textContent, /白名单/);
    }
    if (result.includes('迟')) {
      if (result.startsWith('换区')) render('messageTypes');
      else state.config = structuredClone(config);
      field('cfg-save-result').textContent = '新草稿';
      proceed(admin);
      await tick();
      assert.equal(field('cfg-save-result').textContent, '新草稿');
    } else {
      $('[data-owner-cancel]').click();
      await tick();
      assert.equal(toggle('incidentPilot').checked, false);
      dirty(false);
    }
    pristine();
  });
}

for (const accepted of [true, false]) {
  test('管理员矩阵 / 确认后' + (accepted ? '成功' : '拒绝'), settingsDom, async t => {
    const { posts, toggle, proceed, config, state, dirty, pristine, patch, success } = setup(t, { owner: '' });
    toggle('incidentPilot').click();
    proceed(admin);
    await tick();
    assert.equal(posts[0].body.incidentPilot.ownerUin, admin);
    const cleanWhileWaiting = config.incidentPilot.ownerUin === '';
    if (accepted) success(); else posts[0].reject(denied());
    await tick();
    assert.ok(cleanWhileWaiting, 'premature administrator write');
    pristine();
    dirty(false);
    assert.equal(patch().incidentPilot.enabled, accepted);
    assert.equal(patch().incidentPilot.ownerUin, accepted ? admin : '');
    assert.equal(state.config.incidentPilot.ownerUin, accepted ? admin : '');
  });
}

for (const key of Object.keys(ids)) for (const late of [false, true]) {
  test('同页群游戏矩阵 / ' + key + (late ? ' / 新编辑后迟成功' : ' / 拒绝'), settingsDom, async t => {
    const { game, toggle, state, config, dirty, pristine, patch, posts, success, field } = setup(t);
    game().click();
    dirty(true);
    toggle(key).click();
    await tick();
    assert.equal(posts[0].body.groupGame.enabled, true);
    if (late) {
      game().click();
      field('cfg-save-result').textContent = '后续修改';
      success();
    } else posts[0].reject(denied());
    const edit = state.settingsEditEpoch;
    await tick();
    pristine();
    assert.equal(state.settingsEditEpoch, edit);
    assert.ok(state.config === config);
    assert.equal(patch().groupGame.enabled, !late);
    assert.equal(patch()[key].enabled, late);
    assert.equal(toggle(key).disabled, false);
    if (late) assert.equal(field('cfg-save-result').textContent, '后续修改');
    dirty(true);
  });
}

// 补充边界不计入 30 个主矩阵。凭据与后端错误不得通过状态提示暴露。
for (const action of ['遮罩', '关闭', '遮罩及其他字段', '改版本后确认', '同区重挂后确认']) {
  test('管理员补充 / ' + action, settingsDom, async t => {
    const { $, field, toggle, game, patch, dirty, pristine, proceed, render, setRevision } = setup(t, { owner: '', count: 0 });
    const other = action.includes('其他');
    if (other) game().click();
    toggle('incidentPilot').click();
    const modal = $('#experiment-owner-uin').closest('.model-modal-overlay');
    modal.querySelector('.model-modal-body').click();
    assert.notEqual(modal.dataset.closing, '1');
    field('cfg-save-result').textContent = '原提示';
    if (action.includes('确认')) {
      if (action.startsWith('改')) setRevision('R3');
      else render('experiments');
      field('cfg-save-result').textContent = '新提示';
      proceed(admin);
    } else if (action === '关闭') modal.querySelector('.model-modal-close').click();
    else modal.click();
    await tick();
    assert.equal(modal.dataset.closing, '1');
    pristine();
    if (action.includes('确认')) {
      assert.equal(field('cfg-save-result').textContent, '新提示');
      return;
    }
    assert.equal(toggle('incidentPilot').checked, false);
    assert.equal(patch().incidentPilot.ownerUin, '');
    assert.equal(game().checked, other);
    dirty(other);
  });
}

for (const outcome of ['拒绝', '冲突', '断线', '无有效回读', '空配置', '不完整配置', '提交后故障', '未提交']) {
  test('仅剩长期记忆控件 / ' + outcome, settingsDom, async t => {
    const { toggle, note, game, posts, field, pristine, dirty, patch, config, state } = setup(t);
    for (const key of ['identityPilot', 'incidentPilot']) toggle(key).closest('.control-key-row').remove();
    for (const id of ['cfg-auto-friend-enabled', 'cfg-slang-pilot-enabled']) {
      const node = field(id);
      assert.equal(node.disabled, true);
      node.closest('.control-key-row').remove();
    }
    game().closest('.control-key-row').remove();
    note().remove();
    toggle('livingMemory').click();
    await tick();
    assert.deepEqual(Object.keys(posts[0].body), ['livingMemory']);
    assert.equal(field('cfg-save-result').textContent, '保存中…');
    const sentinel = 'NO_PRINT_fixture_unavailable';
    if (outcome === '无有效回读') posts[0].resolve({ ok: true });
    else if (outcome === '空配置') posts[0].resolve({ ok: true, config: {} });
    else if (outcome === '不完整配置') posts[0].resolve({ ok: true, config: { livingMemory: {} } });
    else posts[0].reject(Object.assign(new Error(sentinel), {
      status: ({ 拒绝: 403, 冲突: 409, 提交后故障: 400, 未提交: 500 })[outcome],
      data: { committed: ({ 提交后故障: true, 未提交: false })[outcome] }
    }));
    await tick();
    const rejected = ['拒绝', '未提交'].includes(outcome);
    const feedback = field('cfg-save-result');
    assert.equal(feedback.title, feedback.textContent);
    assert.ok(!feedback.textContent.includes(sentinel));
    assert.match(feedback.textContent, rejected ? /恢复/ : outcome === '冲突' ? /冲突/ : /未知.*核对/);
    dirty(!rejected);
    assert.equal(patch().livingMemory.enabled, !rejected);
    assert.ok(config === state.config);
    pristine();
  });
}

for (const action of ['无事件改本项', '改回本项', '无事件改其他', '修改其他', '改回其他', '换版本', '同区替换目标', '换区再返回']) {
  test('迟拒绝按字段恢复 / ' + action, settingsDom, async t => {
    const { field, render, toggle, game, window: w, note, pristine, dirty, posts, setRevision } = setup(t);
    const el = toggle('livingMemory');
    el.click();
    await tick();
    if (action === '换版本') setRevision('R9');
    if (action === '同区替换目标') el.replaceWith(el.cloneNode(true));
    if (action === '换区再返回') { render('messageTypes'); render('experiments'); }
    if (action === '无事件改本项') el.checked = false;
    if (action === '改回本项') {
      for (const value of [false, true]) {
        el.checked = value;
        el.dispatchEvent(new w.Event('input', { bubbles: true }));
      }
    }
    if (action === '无事件改其他') game().checked = true;
    if (action === '修改其他') game().click();
    if (action === '改回其他') { game().click(); game().click(); }
    const current = toggle('livingMemory').checked;
    field('cfg-save-result').textContent = note().textContent = '新提示';
    posts[0].reject(denied());
    await tick();
    assert.equal(toggle('livingMemory').checked, action.endsWith('其他') ? false : current);
    assert.equal(game().checked, ['无事件改其他', '修改其他'].includes(action));
    assert.equal(note().textContent, '新提示');
    assert.equal(field('cfg-save-result').textContent, '新提示');
    dirty(action !== '换区再返回');
    pristine();
  });
}

for (const result of ['拒绝', '冲突', '未知']) {
  test('管理员暂存限当前草稿 / ' + result + '后手动提交', settingsDom, async t => {
    const { field, game, proceed, toggle, posts, pristine, dirty, success, state, patch } = setup(t, { owner: '', count: 2 });
    game().click();
    toggle('incidentPilot').click();
    proceed(admin);
    await tick();
    assert.equal(posts[0].body.incidentPilot.ownerUin, admin);
    posts[0].reject(result === '拒绝' ? denied() : result === '冲突' ? conflict() : new Error('offline'));
    await tick();
    pristine();
    dirty(true);
    assert.equal(posts.length, 1);
    const expected = result === '拒绝' ? '' : admin;
    assert.equal(patch().incidentPilot.ownerUin, expected);
    field('save-cfg-btn').click();
    await tick();
    assert.equal(posts[1].body.incidentPilot.ownerUin, expected);
    assert.equal(posts[1].body.incidentPilot.enabled, result !== '拒绝');
    assert.equal(posts[1].body.groupGame.enabled, true);
    const saved = success(1);
    await tick();
    dirty(false);
    assert.ok(saved === state.config);
    pristine();
  });
}

test('退役功能禁用，保存其他开关不覆写其控制位', settingsDom, async t => {
  const { toggle, field, posts, pristine, dirty } = setup(t);
  for (const id of ['cfg-auto-friend-enabled', 'cfg-slang-pilot-enabled']) {
    const control = field(id);
    assert.equal(control.disabled, true);
    control.click();
  }
  assert.equal(posts.length, 0);
  toggle('livingMemory').click();
  await tick();
  assert.deepEqual(posts[0].body.identityPilot, { enabled: false, graduated: false });
  assert.ok(!('slangPilot' in posts[0].body));
  posts[0].reject(denied());
  await tick();
  dirty(false);
  pristine();
});

test('另一个开关已提交时，过期回执只释放原开关', settingsDom, async t => {
  const { toggle, posts, note, pristine, dirty, success, state } = setup(t, { count: 2 });
  const first = toggle('identityPilot');
  first.click();
  toggle('livingMemory').click();
  await tick();
  assert.equal(posts[1].body.identityPilot.enabled, true);
  assert.equal(posts[1].body.livingMemory.enabled, true);
  const saved = success(1);
  await tick();
  assert.equal(note().textContent, '已保存');
  posts[0].reject(denied());
  await tick();
  assert.equal(first.checked, true);
  assert.equal(first.disabled, false);
  assert.equal(note().textContent, '已保存');
  assert.ok(saved === state.config);
  dirty(false);
  pristine();
});
