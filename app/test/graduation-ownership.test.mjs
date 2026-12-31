import test from 'node:test';
import assert from 'node:assert/strict';
import { settingsDom, settingsPage } from './helpers/settings-behavior.mjs';

// Native experiments template only. The full console promotes two of these rows.
const admin = '72815';
const marker = 'FORBIDDEN_TEST_DETAIL';
const tick = () => new Promise(resolve => setImmediate(resolve));
const actions = {
  identity: ['launch-identity-feature', 'identityPilot', 'identity'],
  incidents: ['launch-incident-feature', 'incidentPilot', 'incidents'],
  launch: ['launch-living-memory-feature', 'livingMemory', 'living-memory'],
  cancel: ['lm-ungraduate', 'livingMemory', 'living-memory']
};
const minimal = {
  identity: { identityPilot: { enabled: true, graduated: true } },
  incidents: { incidentPilot: { enabled: true, graduated: true, ownerUin: admin } },
  launch: { livingMemory: { enabled: true, graduated: true, mode: 'shadow' } },
  cancel: { livingMemory: { enabled: false, graduated: false } }
};

function setup(t, action = 'launch', { mode = 'shadow', owner = admin, slow = false } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const page = settingsPage(t);
  const { $, $$, config, window: w, render, field } = page;
  const [id, key, nav] = actions[action];
  const initial = action === 'cancel';
  Object.assign(config, {
    allowAllWhenEmpty: false, allow: { groups: [], private: [admin] },
    identityPilot: { enabled: false, graduated: false, maxProfiles: 17 },
    incidentPilot: { enabled: false, graduated: false, ownerUin: owner, duplicateWindowMinutes: 18 },
    livingMemory: { enabled: initial, graduated: initial, mode, recallTimeoutMs: 333 },
    groupGame: { enabled: false, maxPlayers: 7 }
  });
  const posts = [], reads = [], extras = [], unexpected = [];
  let revision = 'version-1';
  const revise = () => { revision = 'version-2'; };
  w.configRevision = c => c === config ? revision : 'version-3';
  w.startListPoller = () => extras.push('poll');
  w.refreshStatus = async () => { extras.push('refresh'); };
  w.api = async (url, opts = {}) => {
    if (opts.method === 'POST' && url === '/api/config') {
      const gate = Promise.withResolvers();
      posts.push({ ...gate, body: JSON.parse(opts.body) });
      return gate.promise;
    }
    if ((!opts.method || opts.method === 'GET')
        && /^\/api\/(living-memory|identity-pilot|incident-pilot|slang-pilot)\/status$/.test(url)) {
      if (slow && url === '/api/living-memory/status') {
        const gate = Promise.withResolvers();
        reads.push(gate);
        return gate.promise;
      }
      return {};
    }
    unexpected.push('non-fixture request');
    throw new Error('unplanned request');
  };
  w.api.protection = 'scoped-v1';
  w.api.configRevision = w.configRevision;
  w.syncGraduatedFeatureNavigation(config);
  render('experiments');
  t.after(() => assert.deepEqual(unexpected, []));

  const button = () => field(id);
  const result = () => field('experiment-launch-result');
  const tabs = () => $('[data-feature-nav="' + nav + '"]').classList.contains('hidden');
  const game = () => field('cfg-game-enabled');
  const confirm = () => $$('.model-modal-overlay:not(.closing) [data-confirm-accept]');
  const send = async () => {
    const count = posts.length;
    button().click();
    await tick();
    assert.equal(confirm().length, 1);
    confirm()[0].click();
    await tick();
    assert.equal(posts.length, count + 1);
    return posts[count];
  };
  function receipt(post) {
    const fresh = structuredClone(config);
    for (const [part, patch] of Object.entries(post.body)) Object.assign(fresh[part], patch);
    return { ok: true, config: fresh };
  }
  function proceed() {
    $('#experiment-owner-uin').value = admin;
    $('[data-owner-confirm]').click();
  }
  function changeGame() {
    const checkbox = game();
    checkbox.checked = !checkbox.checked;
    checkbox.dispatchEvent(new w.Event('input', { bubbles: true }));
  }
  return { ...page, posts, extras, reads, revise, result, tabs, button, game, changeGame,
    confirm, send, receipt, proceed, key };
}

for (const action of Object.keys(actions)) {
  for (const mode of ['shadow', 'active'].slice(0, ['launch', 'cancel'].includes(action) ? 2 : 1)) {
    test('A / minimal patch / ' + action + ' / ' + mode, settingsDom, async t => {
      const p = setup(t, action, { mode });
      const before = structuredClone(p.config);
      const post = await p.send();
      assert.deepEqual(post.body, minimal[action]);
      assert.deepEqual(p.config, before);
      assert.equal(p.posts.length, 1);
    });
  }
}

for (const action of ['launch', 'cancel']) {
  for (const event of ['draft', 'readonly', 'disabled', 'disconnected', 'inactive', 'other saving']) {
    test('A / invalid start / ' + action + ' / ' + event, settingsDom, async t => {
      const p = setup(t, action);
      const { state, posts, button, confirm, $, field, window: w } = p;
      const el = button();
      if (event === 'draft') p.changeGame();
      if (event === 'readonly') $('#settings-form').dataset.settingsReadOnly = '1';
      if (event === 'disabled') el.disabled = true;
      if (event === 'disconnected') el.remove();
      if (event === 'inactive') state.tab = 'overview';
      if (event === 'other saving') field('save-cfg-btn').click();
      const prior = Number(event === 'other saving');
      assert.equal(posts.length, prior);
      el.dispatchEvent(new w.Event('click', { bubbles: true }));
      await tick();
      const dialogs = confirm();
      for (const dialog of dialogs) dialog.click();
      await tick();
      assert.equal(posts.length, prior, 'invalid action caused a write');
      assert.equal(dialogs.length, 0);
      assert.equal(state.settingsDirty, event === 'draft');
    });
  }
  for (const event of ['leave', 'remount', 'roundtrip', 'object', 'version', 'in place',
    'button', 'result', 'edit undo', 'silent edit', 'save']) {
    test('A / stale confirmation / ' + action + ' / ' + event, settingsDom, async t => {
      const p = setup(t, action);
      const { button, field, render, state, posts, config, result } = p;
      button().click();
      await tick();
      const [accept] = p.confirm();
      assert.ok(accept);
      if (event === 'leave') state.tab = 'overview';
      if (event === 'remount') render('experiments');
      if (event === 'roundtrip') {
        render('messageTypes');
        render('experiments');
      }
      if (event === 'object') state.config = structuredClone(config);
      if (event === 'version') p.revise();
      if (event === 'in place') config.livingMemory.mode = 'active';
      if (event === 'button') button().replaceWith(button().cloneNode(true));
      if (event === 'result') result().replaceWith(result().cloneNode(true));
      if (event === 'edit undo') {
        p.changeGame();
        p.changeGame();
        state.settingsDirty = false;
      }
      if (event === 'silent edit') p.game().checked = true;
      if (event === 'save') field('save-cfg-btn').click();
      const count = Number(event === 'save');
      assert.equal(posts.length, count);
      p.game().focus();
      const focused = p.doc.activeElement;
      result().textContent = 'latest';
      accept.click();
      t.mock.timers.tick(5000);
      await tick();
      assert.equal(posts.length, count);
      assert.equal(result().textContent, 'latest');
      assert.equal(p.doc.activeElement === focused, true);
    });
  }
}

for (const cancel of ['[data-confirm-cancel]', '.model-modal-close', '.model-modal-overlay']) {
  test('A / single confirmation and retry / ' + cancel, settingsDom, async t => {
    const p = setup(t);
    p.button().click();
    p.button().dispatchEvent(new p.window.Event('click', { bubbles: true }));
    p.field('launch-identity-feature').click();
    await tick();
    assert.equal(p.confirm().length, 1);
    p.$(cancel).click();
    await tick();
    assert.equal(p.posts.length, 0);
    assert.equal(p.button().disabled, false);
    const post = await p.send();
    assert.deepEqual(post.body, minimal.launch);
  });
}

for (const event of ['allow', 'owner', 'remount', 'edit', 'cancel', 'late list', 'ok']) {
  test('A / incident administrator / ' + event, settingsDom, async t => {
    const p = setup(t, 'incidents', { owner: '' });
    const { config, posts, button, confirm } = p;
    button().click();
    await tick();
    assert.ok(p.$('#experiment-owner-uin'));
    if (event === 'allow') config.allow.private = [];
    if (event === 'owner') config.incidentPilot.ownerUin = admin;
    if (event === 'remount') p.render('experiments');
    if (event === 'edit') p.changeGame();
    if (event === 'cancel') p.$('.model-modal-overlay').click();
    else p.proceed();
    await tick();
    if (event === 'late list') config.allow.private.pop();
    const dialogs = confirm();
    for (const dialog of dialogs) dialog.click();
    await tick();
    assert.equal(posts.length, Number(event === 'ok'));
    assert.equal(dialogs.length, Number(['ok', 'late list'].includes(event)));
    if (event !== 'owner') assert.equal(config.incidentPilot.ownerUin, '');
    if (event === 'ok') assert.deepEqual(posts[0].body, minimal.incidents);
    if (event === 'cancel') assert.equal(button().disabled, false);
  });
}

for (const action of Object.keys(actions)) {
  test('B / fresh receipt / ' + action, settingsDom, async t => {
    const p = setup(t, action, { mode: 'active' });
    const before = structuredClone(p.config);
    const post = await p.send();
    const accepted = p.receipt(post);
    assert.equal(p.tabs(), action !== 'cancel');
    post.resolve(accepted);
    await tick();
    assert.ok(p.state.config === accepted.config);
    assert.equal(p.tabs(), action === 'cancel');
    assert.equal(p.state.config[p.key].graduated, action !== 'cancel');
    if (p.key === 'livingMemory') assert.equal(p.state.config[p.key].mode, action === 'cancel' ? 'active' : 'shadow');
    assert.equal(p.state.settingsDirty, false);
    assert.deepEqual(before, p.config);
    assert.match(p.result().textContent, action === 'cancel' ? /已取消/ : /已固化|固化成功/);
    assert.equal(p.posts.length, 1);
  });
}

for (const action of ['launch', 'cancel']) {
  for (const event of ['edit', 'remount', 'leave', 'version', 'object', 'undo', 'late failure', 'old conflict']) {
    test('B / late receipt / ' + action + ' / ' + event, settingsDom, async t => {
      const p = setup(t, action);
      const post = await p.send();
      if (event === 'remount') p.render('experiments');
      if (event === 'leave') p.state.tab = 'overview';
      if (event === 'version') p.revise();
      if (event === 'object') p.state.config = structuredClone(p.config);
      if (['edit', 'undo', 'late failure', 'old conflict'].includes(event)) p.changeGame();
      if (event === 'undo') p.changeGame();
      const before = p.state.config;
      const current = p.button();
      const dirty = p.state.settingsDirty;
      const game = p.game().checked;
      p.result().textContent = 'latest';
      if (event === 'late failure') post.reject(new TypeError(marker));
      else if (event === 'old conflict') post.reject(Object.assign(new Error(marker), { status: 409 }));
      else post.resolve(p.receipt(post));
      await tick();
      assert.ok(p.state.config === before);
      assert.equal(p.state.settingsDirty, dirty);
      assert.equal(p.game().checked, game);
      assert.equal(p.tabs(), action !== 'cancel');
      assert.ok(p.button() === current);
      assert.equal(p.result().textContent, 'latest');
      assert.deepEqual(p.extras, []);
      assert.equal(p.posts.length, 1);
    });
  }

  for (const fault of ['missing', 'array', 'mismatch', 'disabled', 'negative', 'offline',
    400, 409, 500, 503, 'timeout', 'committed']) {
    test('B / uncertain or rejected / ' + action + ' / ' + fault, settingsDom, async t => {
      const p = setup(t, action);
      const post = await p.send();
      const accepted = p.receipt(post);
      if (fault === 'missing') post.resolve({ ok: true });
      else if (fault === 'array') post.resolve({ ok: true, config: [] });
      else if (fault === 'mismatch') post.resolve({ ok: true, config: structuredClone(p.config) });
      else if (fault === 'disabled') {
        accepted.config[p.key].enabled = action === 'cancel';
        post.resolve(accepted);
      } else if (fault === 'negative') post.resolve({ ...accepted, ok: false });
      else if (fault === 'offline') post.reject(new TypeError(marker));
      else if (fault === 'timeout') post.reject(Object.assign(new Error(marker), { name: 'TimeoutError' }));
      else if (fault === 'committed') post.reject(Object.assign(new Error(marker), { status: 400, data: { committed: true } }));
      else post.reject(Object.assign(new Error(marker), { status: fault, data: { config: accepted.config } }));
      await tick();
      t.mock.timers.tick(60000);
      await tick();
      assert.ok(p.state.config === p.config);
      assert.equal(p.tabs(), action !== 'cancel');
      assert.equal(p.button().disabled, false);
      assert.deepEqual(p.extras, []);
      const text = p.result().textContent;
      assert.ok(!text.includes(marker));
      assert.doesNotMatch(text, /已固化|已取消|已回滚/);
      assert.match(text, fault === 409 ? /冲突|版本/ : fault === 400 ? /拒绝|未提交|失败|未保存/ : /核对|检查|确认/);
      assert.equal(p.posts.length, 1);
    });
  }
}

for (const kind of ['saved', 'discarded', 'new request', 'editing', 'old response during POST']) {
  test('B / status read / ' + kind, settingsDom, async t => {
    const p = setup(t, 'launch', { slow: true });
    const badge = () => p.field('living-memory-badge').textContent;
    const detail = () => p.field('living-memory-state').textContent;
    const reply = (graduated, active) => ({ config: { enabled: true, mode: 'shadow', graduated },
      status: { ok: true, initialized: true, stats: { active } } });
    assert.equal(p.reads.length, 1);
    if (kind === 'saved') {
      const post = await p.send();
      post.resolve(p.receipt(post));
      await tick();
    }
    if (kind === 'discarded') p.render('experiments');
    if (kind === 'editing') p.changeGame();
    if (kind === 'old response during POST') await p.send();
    if (kind === 'new request') void p.window.loadExperimentalFeatureStatuses();
    if (['new request', 'saved', 'discarded'].includes(kind)) {
      assert.equal(p.reads.length, 2);
      p.reads[1].resolve(reply(kind === 'saved', 43));
      await tick();
      assert.match(detail(), /43/);
    }
    const latest = [badge(), detail()];
    p.reads[0].resolve(reply(kind !== 'saved', 97));
    await tick();
    assert.deepEqual([badge(), detail()], latest);
  });
}

for (const kind of ['ordinary', 'quiet']) {
  for (const late of ['success', 'error']) {
    test('AB / newer save takes ownership / ' + kind + ' / ' + late, settingsDom, async t => {
      const p = setup(t);
      const old = await p.send();
      if (kind === 'ordinary') {
        p.changeGame();
        p.field('save-cfg-btn').click();
      } else p.field('cfg-living-memory-enabled').click();
      await tick();
      assert.equal(p.posts.length, 2);
      const fresh = p.receipt(p.posts[1]);
      p.posts[1].resolve(fresh);
      await tick();
      assert.ok(p.state.config === fresh.config);
      assert.equal(p.state.settingsDirty, false);
      p.result().textContent = 'latest';
      const previous = p.extras.slice();
      if (late === 'success') old.resolve(p.receipt(old));
      else old.reject(new Error(marker));
      await tick();
      assert.ok(p.state.config === fresh.config);
      assert.equal(p.tabs(), true);
      assert.equal(p.posts.length, 2);
      assert.equal(p.result().textContent, 'latest');
      assert.deepEqual(p.extras, previous);
      assert.equal(p.button().disabled, false);
    });
  }
}

for (const fault of ['wrong owner', 'wrong mode', 'changed cancel mode', 'partial config',
  'replaced button', 'replaced notice', 'unannounced edit', 'new hint']) {
  test('B / exact receipt / ' + fault, settingsDom, async t => {
    const action = fault === 'wrong owner' ? 'incidents' : fault === 'changed cancel mode' ? 'cancel' : 'launch';
    const p = setup(t, action, { mode: 'active' });
    const post = await p.send();
    const receipt = p.receipt(post);
    const previous = p.tabs();
    if (fault === 'wrong owner') receipt.config.incidentPilot.ownerUin = '';
    if (fault === 'wrong mode') receipt.config.livingMemory.mode = 'active';
    if (fault === 'changed cancel mode') receipt.config.livingMemory.mode = 'shadow';
    if (fault === 'partial config') delete receipt.config.api;
    if (fault === 'replaced button') p.button().replaceWith(p.button().cloneNode(true));
    if (fault === 'replaced notice') p.result().replaceWith(p.result().cloneNode(true));
    if (fault === 'unannounced edit') p.game().checked = true;
    if (fault === 'new hint') p.result().textContent = 'latest';
    post.resolve(receipt);
    await tick();
    assert.ok(p.state.config === p.config);
    assert.equal(p.tabs(), previous);
    assert.deepEqual(p.extras, []);
    assert.equal(p.posts.length, 1);
    if (fault === 'new hint') assert.equal(p.result().textContent, 'latest');
    if (fault === 'unannounced edit') assert.equal(p.game().checked, true);
  });
}

for (const action of ['launch', 'cancel']) {
  for (const kind of ['ordinary', 'quiet']) {
    test('AB / committed before reply / ' + action + ' / ' + kind, settingsDom, async t => {
      const p = setup(t, action, { mode: 'active' });
      const first = await p.send();
      const server = structuredClone(p.config);
      const apply = post => {
        for (const [name, fields] of Object.entries(post.body)) Object.assign(server[name], fields);
        return { ok: true, config: structuredClone(server) };
      };
      const delayed = apply(first);
      if (kind === 'ordinary') {
        p.changeGame();
        p.field('save-cfg-btn').click();
      } else p.field('cfg-living-memory-enabled').click();
      await tick();
      assert.equal(p.posts.length, 2);
      const second = p.posts[1];
      if (kind === 'ordinary') assert.ok(!Object.hasOwn(second.body, 'livingMemory'));
      else assert.deepEqual(second.body.livingMemory, { enabled: action === 'launch' });
      const current = apply(second);
      second.resolve(current);
      await tick();
      first.resolve(delayed);
      await tick();
      assert.equal(p.posts.length, 2);
      assert.equal(server.groupGame.enabled, kind === 'ordinary');
      assert.deepEqual(server.livingMemory, {
        enabled: action === 'launch', graduated: action === 'launch',
        mode: action === 'launch' ? 'shadow' : 'active', recallTimeoutMs: 333
      });
      assert.ok(p.state.config === current.config);
      assert.deepEqual(p.state.config.livingMemory, server.livingMemory);
    });
  }
}
