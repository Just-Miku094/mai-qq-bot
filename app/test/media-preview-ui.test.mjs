import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appPage, appDom } from './helpers/app-behavior.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
const audio = { ok: true, audio: 'YQ==', format: 'mp3' };
const picture = { ok: true, image: 'data:image/jpeg;base64,/9j/4A==', bytes: 4 };

function setup(t) {
  const { w, state, $ } = appPage(t);
  const calls = [];
  const plays = [];
  const config = { asr: {}, tts: {}, imageGen: {} };
  const revision = randomUUID();
  Object.assign(state, { tab: 'settings', settingsSection: 'asr', settingsFormEpoch: 1, config });
  w.api = (url, options = {}) => {
    const operation = Promise.withResolvers();
    calls.push({ ...operation, options, url });
    return operation.promise;
  };
  w.api.deviceReady = (owned, area) => owned === config && area === 'preview';
  w.api.configRevision = owned => owned === config ? revision : '';
  w.bindImageGenPreset = w.bindTtsControls = () => {};
  function mount() {
    state.settingsFormEpoch++;
    state.credentialForm = { epoch: state.settingsFormEpoch, config, revision, section: 'asr' };
    const form = $('#settings-form');
    form.innerHTML = w.renderAsrSection(config);
    const player = $('#tts-test-player');
    player.pause = player.load = () => {};
    player.play = () => {
      const op = Promise.withResolvers();
      plays.push(op);
      return op.promise;
    };
    for (const button of [$('#tts-test-btn'), $('#img-test-btn')]) button.getClientRects = () => [{}];
    w.bindSettingsSaveAndSections();
  }
  mount();
  function edit(id, value, type = 'input') {
    const node = $(id);
    node.value = value;
    node.dispatchEvent(new w.Event(type, { bubbles: true }));
    state.settingsDirty = true;
    state.settingsEditEpoch++;
  }
  return { w, state, $, config, calls, plays, mount, edit };
}

for (const kind of ['tts','img']) {
  const voice = kind === 'tts';
  const button = '#' + kind + '-test-btn';
  const result = '#' + kind + '-test-result';
  const target = '#cfg-' + kind + '-baseurl';
  for (const reason of ['capability','revision','newer-read','other-form','missing-component']) {
    test('preview UI ' + kind + ' / incomplete form / ' + reason, appDom, t => {
      const { state, w, $, calls } = setup(t);
      if (reason === 'capability') w.api.deviceReady = () => false;
      if (reason === 'missing-component') delete w.api.deviceReady;
      if (reason === 'revision') state.credentialForm.revision = '';
      if (reason === 'newer-read') state.config = structuredClone(state.config);
      if (reason === 'other-form') state.credentialForm = { ...state.credentialForm };
      $(button).click();
      assert.equal(calls.length, 0);
      assert.match($(result).textContent, /刷新/);
    });
  }

  for (const action of ['ABA','remount','tab','pagehide','late-error','programmatic','saved','field']) {
    test('preview UI ' + kind + ' / stale callbacks / ' + action, appDom, async t => {
      const { w, state, $, edit, calls, plays, mount } = setup(t);
      $(button).click();
      assert.equal(calls.length, 1);
      if (action === 'ABA' || action === 'late-error') {
        const original = $(target).value;
        edit(target, 'edited');
        edit(target, original);
      }
      if (action === 'remount') mount();
      if (action === 'tab') state.tab = 'chats';
      if (action === 'pagehide') w.dispatchEvent(new w.Event('pagehide'));
      if (action === 'programmatic') $(target).value = 'changed';
      if (action === 'field') $(target).replaceWith($(target).cloneNode());
      if (action === 'saved') state.settingsSaveEpoch++;
      if (['ABA','late-error','remount','pagehide'].includes(action)) {
        $(button).click();
        assert.equal(calls.length, 2);
      }
      const hint = $(result).textContent;
      if (action === 'late-error') calls[0].reject(new Error());
      else calls[0].resolve(voice ? audio : picture);
      await tick();
      assert.equal(plays.length, 0);
      assert.ok(!$(result).querySelector('img'));
      if (calls[1]) {
        assert.equal($(result).textContent, hint);
        if (voice) assert.equal($(button).textContent, '取消试听');
        else assert.equal($(button).disabled, true);
        calls[1].reject({ status: 409 });
        await tick();
        assert.match($(result).textContent, /刷新/);
      }
    });
  }

  test('preview UI ' + kind + ' / saved configuration with a local draft', appDom, async t => {
    const { $, edit, config, calls, plays, state } = setup(t);
    if (voice) {
      edit('#tts-test-text', 'sample');
      edit('#tts-test-emotion', 'happy', 'change');
    } else edit(target, 'draft');
    $(button).click();
    assert.equal(calls.length, 1);
    const [{ options, url }] = calls;
    assert.equal(url, voice ? '/api/tts/test' : '/api/imagegen/test');
    assert.ok(options.configSnapshot === config);
    assert.deepEqual(JSON.parse(options.body), voice ? { text: 'sample', emotion: 'happy' } : {});
    calls[0].resolve(voice ? audio : picture);
    await tick();
    if (voice) {
      assert.equal(plays.length, 1);
      edit('#tts-test-emotion', 'soft', 'change');
      $(button).click();
      const hint = $(result).textContent;
      plays[0].reject(new Error());
      await tick();
      assert.equal($(result).textContent, hint);
      assert.equal($(button).textContent, '取消试听');
      assert.equal($('#tts-test-player').hidden, true);
      $(button).click();
      calls[1].resolve(audio);
      await tick();
      assert.equal(plays.length, 1);
    } else assert.ok($(result).querySelector('img'));
    assert.equal(state.settingsDirty, true);
    assert.ok(config === state.config);
  });
}

test('mixed cache / versionless caller and older capability never reach either POST', async t => {
  const { api } = await import('../ui/core/api.js');
  let enabled = false;
  let calls = 0;
  let revision;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === '/api/config') {
      revision = randomUUID();
      return Response.json({}, { headers: {
        'x-config-revision': revision,
        'x-config-protection': 'scoped-v1', 'x-config-device': enabled ? 'keys preview' : 'keys'
      } });
    }
    calls++;
    assert.ok(options.headers['x-config-revision'] === revision);
    return Response.json({ ok: true });
  });
  const legacy = await api('/api/config');
  enabled = true;
  const current = await api('/api/config');
  for (const url of ['/api/tts/test','/api/imagegen/test']) {
    const post = { method: 'POST', body: '{}' };
    await assert.rejects(api(url, post), { code: 'CONFIG_STALE' });
    await assert.rejects(api(url, { ...post, configSnapshot: legacy }), { code: 'CONFIG_STALE' });
    await api(url, { ...post, configSnapshot: current });
  }
  assert.equal(calls, 2);
});
