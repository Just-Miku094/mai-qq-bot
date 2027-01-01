import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { appDom, appPage } from './helpers/app-behavior.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
const key = 'fixture|||one';
const prior = { providerId: 'fixture', model: 'one', verdict: 'vision', source: 'probe' };
const verdict = { ...prior, verdict: 'no-vision' };
const address = 'https://fixture.invalid/v1';

function fixture(t) {
  const { w, state, $ } = appPage(t);
  const form = $('#settings-form');
  const confirms = [], calls = [], timers = [];
  const id = randomUUID();
  let revision = 'first', accepted = 0;
  const ok = { ok: true, taskId: id, total: 1, status: 'done', scanning: false, results: { [key]: verdict } };
  $('#view-settings').classList.add('active');
  Object.assign(state, {
    tab: 'settings', settingsSection: 'api', settingsDirty: false,
    config: { api: { provider: 'fixture', baseUrl: address, model: 'one' } },
    providers: [{ id: 'fixture', baseURL: address, models: ['one'], hasKey: true }],
    visionResults: { [key]: prior }
  });
  w.askForConfirmation = message => {
    const gate = Promise.withResolvers();
    confirms.push({ ...gate, message });
    return gate.promise;
  };
  w.setTimeout = (fn, ms) => { if (ms === 1500) timers.push(fn); return 1; };
  w.api = (path, options = {}) => {
    const gate = Promise.withResolvers();
    calls.push({ ...gate, path, options });
    return gate.promise;
  };
  w.api.protection = 'scoped-v1';
  w.api.configRevision = () => revision;
  w.api.deviceReady = (c, area) => area === 'vision' && c === state.config;
  w.api.visionTask = 1;
  w.api.acceptProbe = (c, receipt) => {
    if (c !== state.config || receipt !== ok) return false;
    accepted++;
    revision = 'second';
    return true;
  };
  function mount() {
    state.settingsFormEpoch++;
    state.credentialForm = { config: state.config, epoch: state.settingsFormEpoch, revision, section: 'api' };
    form.dataset.section = 'api';
    form.innerHTML = w.renderApiSection(state.config);
    w.bindDirtyTracking(state, () => {}, 'recoverable');
    w.bindSettingsModelsAndKeys(state.config);
  }
  mount();
  const note = () => $('#vision-scan-result');
  const button = () => $('#vision-scan-btn');
  const open = () => button().click();
  async function confirm() {
    open();
    assert.equal(confirms.length, 1);
    confirms[0].resolve(true);
    await tick();
  }
  async function poll() {
    await confirm();
    const post = calls[0];
    post.resolve({ ok: true, started: true, taskId: id, total: 1 });
    await tick();
    timers.shift()();
    await tick();
    return calls[1];
  }
  return { w, state, $, calls, timers, confirms, open, note, button, confirm, poll, mount, id, ok,
    accepted: () => accepted, replace: () => { revision = 'another'; } };
}

test('vision consent / cancel has no side effects', appDom, async t => {
  const f = fixture(t);
  f.open();
  f.confirms[0].resolve(false);
  await tick();
  assert.equal(f.calls.length, 0);
  assert.equal(f.button().disabled, false);
});

test('vision consent / one confirmed scope, authenticated poll and receipt, same mount can scan again', appDom, async t => {
  const f = fixture(t);
  const request = await f.poll();
  const post = f.calls[0];
  assert.match(f.confirms[0].message, /fixture.*one.*1 次/);
  assert.equal(post.options.configSnapshot === f.state.config, true);
  assert.deepEqual(JSON.parse(post.options.body), { providerIds: ['fixture'], models: ['one'] });
  assert.equal(request.path === '/api/vision/results?taskId=' + f.id, true);
  assert.equal(request.options.configSnapshot === f.state.config, true);
  request.resolve({ ...f.ok, scanning: true, status: 'running', results: {} });
  await tick();
  assert.equal(f.state.visionResults[key], prior);
  f.timers.shift()();
  await tick();
  f.calls[2].resolve(f.ok);
  await tick();
  assert.equal(f.note().textContent, '扫描完成。');
  assert.equal(f.accepted(), 1);
  assert.equal(f.state.visionResults[key], verdict);
  assert.equal(f.state.config.modelVision[key], verdict);
  assert.equal(f.state.credentialForm.revision, 'second');
  f.open();
  assert.equal(f.confirms.length, 2);
  f.confirms[1].resolve(false);
  await tick();
});

const transitions = {
  tab(f) { f.state.tab = 'overview'; },
  render(f) { f.mount(); },
  snapshot(f) { f.state.config = structuredClone(f.state.config); },
  form(f) { f.state.credentialForm = { ...f.state.credentialForm }; },
  version(f) { f.replace(); },
  editBack(f) {
    for (const value of ['two', 'one']) {
      const el = f.$('#cfg-model');
      el.value = value;
      el.dispatchEvent(new f.w.Event('input', { bubbles: true }));
    }
    f.state.settingsDirty = false;
  },
  selection(f) { f.$('#cfg-model').value = 'two'; },
  target(f) { f.state.providers[0].baseURL += '/other'; },
  directory(f) { f.state.providers = structuredClone(f.state.providers); },
  key(f) { f.$('#cfg-apikey').value = randomUUID(); },
  saving(f) { f.state.settingsSaveEpoch++; },
  disabled(f) { f.w.api.deviceReady = () => false; }
};

for (const [reason, change] of Object.entries(transitions)) {
  test('vision consent / stale confirmation / ' + reason, appDom, async t => {
    const f = fixture(t);
    f.open();
    change(f);
    f.note().textContent = 'new';
    f.confirms[0].resolve(true);
    await tick();
    assert.equal(f.calls.length, 0);
    assert.equal(f.note().textContent, 'new');
  });
  test('vision consent / late receipt / ' + reason, appDom, async t => {
    const f = fixture(t);
    const request = await f.poll();
    change(f);
    f.note().textContent = 'new';
    request.resolve(f.ok);
    await tick();
    assert.equal(f.state.visionResults[key], prior);
    assert.equal(f.note().textContent, 'new');
    assert.equal(f.accepted(), 0);
  });
}

for (const reason of ['failed', 'unknown', 'foreign', 'wrong model', 'extra', 'missing header', 'stale', 'exception']) {
  test('vision consent / no historic or ambiguous success / ' + reason, appDom, async t => {
    const f = fixture(t);
    const request = await f.poll();
    const reply = structuredClone(f.ok);
    if (reason === 'failed') { reply.status = 'failed'; reply.results = { [key]: prior }; }
    if (reason === 'foreign') reply.taskId = randomUUID();
    if (reason === 'unknown') reply.results[key].verdict = 'unknown';
    if (reason === 'wrong model') reply.results[key].model = 'two';
    if (reason === 'extra') reply.results.extra = prior;
    if (reason === 'stale' || reason === 'exception') {
      request.reject(Object.assign(new Error('private-detail'), { status: reason === 'stale' ? 409 : 500 }));
    } else request.resolve(reply);
    await tick();
    assert.equal(f.state.visionResults[key], prior);
    assert.equal(f.accepted(), 0);
    assert.match(f.note().textContent, /刷新/);
    assert.doesNotMatch(f.note().textContent, /private-detail|扫描完成/);
    assert.equal(f.button().disabled, false);
  });
}

test('vision consent / second click before confirm, changed 202 and slow rejection', appDom, async t => {
  const f = fixture(t);
  f.open();
  f.open();
  assert.equal(f.confirms.length, 1);
  f.confirms[0].resolve(true);
  await tick();
  f.calls[0].resolve({ ok: true, started: true, total: 2, taskId: f.id });
  await tick();
  assert.equal(f.timers.length, 0);
  assert.match(f.note().textContent, /刷新/);
  f.open();
  f.confirms[1].resolve(true);
  await tick();
  f.mount();
  f.note().textContent = 'new';
  f.calls[1].reject(new Error('private-detail'));
  await tick();
  assert.equal(f.note().textContent, 'new');
});

test('vision consent / a successful thinking probe can precede a scan on the same saved form', appDom, async t => {
  const f = fixture(t);
  const owner = f.$('#cfg-apikey').providerOwner;
  const action = owner.begin(f.$('#probe-thinking-btn'));
  action.acceptProbe(f.ok);
  action.finish();
  assert.equal(f.state.credentialForm.revision, 'second');
  await f.confirm();
  assert.equal(f.calls.length, 1);
  f.calls[0].reject(new Error('stop'));
  await tick();
});

test('vision consent / a retired poll cannot clear the next scan on a reused control', appDom, async t => {
  const f = fixture(t);
  const old = await f.poll();
  const field = f.$('#cfg-apikey');
  field.dispatchEvent(new f.w.Event('input', { bubbles: true }));
  f.state.settingsDirty = false;
  f.open();
  f.confirms[1].resolve(true);
  await tick();
  assert.equal(f.calls.length, 3);
  old.resolve(f.ok);
  await tick();
  assert.equal(f.note().textContent, '正在扫描…');
  assert.equal(f.button().disabled, true);
  f.calls[2].reject(new Error('stop'));
  await tick();
  assert.equal(f.button().disabled, false);
});
