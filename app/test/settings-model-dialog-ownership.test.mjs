import assert from 'node:assert/strict';
import test from 'node:test';
import { appDom, appPage } from './helpers/app-behavior.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
const base = 'https://fixture.invalid/Tenant/v1';
const first = { id: 'left', baseURL: base, models: ['target', 'kept'] };
const second = { id: 'right', baseURL: base.toLowerCase(), models: ['other'] };
const accepted = op => op === 'pick'
  ? { ok: true, config: { api: { provider: first.id, baseUrl: base, model: 'target', apiFormat: 'openai' } } }
  : { ok: true, provider: { ...first, models: ['kept'] } };

function setup(t, op) {
  const { w, state, $, $$ } = appPage(t);
  const config = { api: { provider: first.id, baseUrl: base, model: 'kept' } };
  Object.assign(state, { tab: 'settings', settingsSection: 'api', settingsDirty: false,
    config, providers: structuredClone([first, second]) });
  $('#settings-form').dataset.section = 'api';
  $('#settings-form').innerHTML = w.renderApiSection(config) + '<button id="save-cfg-btn">check</button>';
  const events = { posts: [], reloads: 0, alerts: 0, asks: 0 };
  const confirm = Promise.withResolvers();
  const reply = Promise.withResolvers();
  const edit = $('#cfg-baseurl');
  let revision = 'first';
  w.configRevision = Object.assign(() => revision, { protection: 'scoped-v1' });
  w.alert = () => { events.alerts++; };
  w.api = (url, options) => {
    events.posts.push({ url, method: options.method, body: JSON.parse(options.body),
      bound: options.configSnapshot === config });
    return reply.promise;
  };
  w.api.protection = 'scoped-v1';
  w.api.configRevision = w.configRevision;
  w.bindKeyToggles();
  w.askForConfirmation = () => { events.asks++; return confirm.promise; };
  w.loadSettings = async () => { events.reloads++; };
  const open = () => op === 'pick' ? w.openModelPicker() : w.openModelDeleteModal();
  const prefix = op === 'pick' ? 'mm' : 'md';
  open();
  const overlay = $('.model-modal-overlay');
  const click = () => overlay.querySelector('#' + prefix + '-right ' + (op === 'pick' ? '.mm-model' : '.mm-del')).click();
  const cancel = () => overlay.querySelector('#' + prefix + '-cancel').click();
  const select = i => $$('#' + prefix + '-left .mm-prov')[i].click();
  const rotate = () => { revision = 'second'; };
  const accept = async () => { confirm.resolve(true); await tick(); };
  return { state, $, $$, edit, w, open, click, cancel, rotate, select, accept, events, reply, confirm, overlay };
}

const changes = {
  'tab change': f => { f.state.tab = 'chats'; },
  'remount': f => f.state.settingsFormEpoch++,
  'saved snapshot': f => { f.state.config = structuredClone(f.state.config); },
  'revision': f => f.rotate(),
  'edit and restore': f => { f.state.settingsEditEpoch += 2; },
  'save begins': f => f.state.settingsSaveEpoch++,
  'dirty': f => { f.state.settingsDirty = true; },
  'replacement draft': f => { f.state.modelReplacementDirty.chat = true; },
  'saving': f => { f.state.settingsSaving = () => true; },
  'graduation': f => { f.state.graduationPosting = () => true; },
  'review': f => f.$('#save-cfg-btn').setAttribute('aria-busy', 'true'),
  'recreated provider': f => { f.state.providers[0] = structuredClone(first); },
  'silent URL change': f => { f.edit.value = second.baseURL; },
  'changed provider path': f => { f.state.providers[0].baseURL = second.baseURL; },
  'closing and reopening': f => { f.cancel(); f.open(); },
  'provider round trip': f => { f.select(1); f.select(0); }
};

for (const [name, change] of Object.entries(changes)) {
  test('model deletion / stale confirmation / ' + name, appDom, async t => {
    const f = setup(t, 'delete');
    f.click();
    assert.equal(f.events.asks, 1);
    change(f);
    await f.accept();
    assert.equal(f.events.posts.length, 0);
  });
}

for (const op of ['pick', 'delete']) {
  for (const [name, change] of Object.entries(changes)) {
    for (const outcome of ['success', 'failure']) {
      test('model ' + op + ' / late ' + outcome + ' / ' + name, appDom, async t => {
        const f = setup(t, op);
        f.click();
        await f.accept();
        assert.equal(f.events.posts.length, 1);
        change(f);
        f.$('#provider-hint').textContent = 'next view';
        const count = f.$$('.model-modal-overlay:not(.closing)').length;
        if (outcome === 'success') f.reply.resolve(accepted(op));
        else f.reply.reject(Object.assign(new Error('never-render'), { status: 409 }));
        await tick();
        assert.equal(f.events.reloads, 0);
        assert.equal(f.events.alerts, 0);
        assert.equal(f.$('#provider-hint').textContent, 'next view');
        assert.equal(f.$$('.model-modal-overlay:not(.closing)').length, count);
        assert.equal(f.events.posts.length, 1);
      });
    }
  }
  for (const name of ['dirty', 'replacement draft', 'saving', 'review', 'graduation', 'revision']) {
    test('model ' + op + ' / blocked before click / ' + name, appDom, async t => {
      const f = setup(t, op);
      changes[name](f);
      f.click();
      await f.accept();
      assert.equal(f.events.posts.length, 0);
      assert.equal(f.events.asks, 0);
    });
  }
  test('model ' + op + ' / sends bound action only once and refreshes on exact acknowledgement', appDom, async t => {
    const f = setup(t, op);
    f.click();
    f.click();
    await f.accept();
    assert.equal(f.events.asks, Number(op === 'delete'));
    assert.equal(f.events.posts.length, 1);
    assert.deepEqual(f.events.posts[0], op === 'pick'
      ? { url: '/api/config', method: 'POST', body: accepted(op).config, bound: true }
      : { url: '/api/providers/models', method: 'DELETE',
        body: { providerId: first.id, baseUrl: base, modelId: 'target' }, bound: true });
    f.reply.resolve(accepted(op));
    await tick();
    assert.equal(f.events.reloads, 1);
    assert.equal(f.overlay.dataset.closing, '1');
  });
  for (const outcome of ['empty', 'wrong receipt', '409', 'lost response']) {
    test('model ' + op + ' / ' + outcome + ' never refreshes or leaks', appDom, async t => {
      const f = setup(t, op);
      f.click();
      await f.accept();
      if (outcome === 'empty') f.reply.resolve({});
      else if (outcome === 'wrong receipt') {
        const result = accepted(op);
        if (op === 'pick') result.config.api.baseUrl = second.baseURL;
        else result.provider.models = first.models;
        f.reply.resolve(result);
      } else f.reply.reject(Object.assign(new Error('never-render'), { status: outcome === '409' ? 409 : 0 }));
      await tick();
      assert.equal(f.events.reloads, 0);
      assert.equal(f.events.alerts, 0);
      assert.equal(f.events.posts.length, 1);
      assert.doesNotMatch(f.w.document.body.textContent, /never-render/);
      assert.match(f.overlay.textContent, /刷新|重新加载|核对/);
    });
  }
}

test('model delete / cancel and retry confirmation', appDom, async t => {
  const f = setup(t, 'delete');
  f.click();
  f.confirm.resolve(false);
  await tick();
  f.click();
  await tick();
  assert.equal(f.events.asks, 2);
  assert.equal(f.events.posts.length, 0);
});


for (const op of ['pick', 'delete']) {
  for (const [kind, change] of [
    ['transport', f => delete f.w.api.protection],
    ['revision', f => delete f.w.configRevision.protection],
    ['missing owner', f => delete f.$('#cfg-apikey').providerOwner],
    ['old owner', f => delete f.$('#cfg-apikey').providerOwner.snapshot],
    ['changed row', f => { f.overlay.querySelector('.mm-model').dataset.model = 'kept'; }],
    ['stale form at open', f => {
      f.cancel();
      f.state.config = structuredClone(f.state.config);
      f.open();
      const prefix = op === 'pick' ? 'mm' : 'md';
      f.click = () => f.$('.model-modal-overlay:not(.closing) #' + prefix + '-right '
        + (op === 'pick' ? '.mm-model' : '.mm-del')).click();
    }]
  ]) {
    test('model ' + op + ' / mixed assets and stale target / ' + kind, appDom, async t => {
      const f = setup(t, op);
      change(f);
      f.click();
      await f.accept();
      assert.equal(f.events.posts.length, 0);
      assert.equal(f.events.reloads, 0);
    });
  }
}
