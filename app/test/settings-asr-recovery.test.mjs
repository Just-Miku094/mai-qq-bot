import test from 'node:test';
import assert from 'node:assert/strict';
import { appPage, appDom } from './helpers/app-behavior.mjs';
import { DEFAULT_CONFIG } from '../src/core/config-defaults.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const A = 'https://a.example.invalid/v1';
const B = 'https://api.groq.com/openai/v1';
const mask = '******';
const canary = 'fictional-input';
const isSame = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function page(t, kind, paused) {
  const gate = Promise.withResolvers();
  const { w, state, $ } = appPage(t);
  const config = structuredClone(DEFAULT_CONFIG);
  const keySlots = {};
  const stored = kind !== 'empty';
  if (stored) keySlots['openai|a.example.invalid'] = ['apiKey'];
  if (kind === 'stored') keySlots['openai|api.groq.com'] = ['apiKey'];
  if (kind === 'multi') keySlots.tencent = ['secretId'];
  config.asr = {
    enabled: true, provider: 'openai', model: 'demo-a', baseUrl: A,
    hasApiKey: stored, keyUsable: stored, keySlots, fixtureUnedited: true
  };
  config.tts = {};
  config.imageGen = {};
  const revisions = new WeakMap([[config, 'R1']]);
  w.configRevision = c => revisions.get(c) || '';
  const readback = Promise.withResolvers();
  const seen = { reads: 0, preview: [], commit: [] };
  const unexpected = [];
  const plan = { ok: true, revision: 'checked', changedSections: ['asr'], impacts: ['speech'] };
  w.api = async (url, opts = {}) => {
    if (!opts.method && url === '/api/config') return ++seen.reads === 1 ? config : readback.promise;
    if (!opts.method && ['/api/imagegen/presets', '/api/tts/presets'].includes(url)) {
      return { services: [{ id: 'custom', label: 'fixture', provider: 'openai', baseUrl: '', hosts: [] }] };
    }
    if (opts.method === 'POST' && url === '/api/config/preview') {
      seen.preview.push(JSON.parse(opts.body));
      if (paused === 'preview') await gate.promise;
      return plan;
    }
    if (opts.method === 'POST' && url === '/api/config/commit') {
      seen.commit.push(JSON.parse(opts.body));
      if (paused === 'commit') await gate.promise;
      return { ok: true, committed: true };
    }
    unexpected.push(url.split('?')[0]);
    throw new Error('unexpected request');
  };
  w.api.protection = 'scoped-v1';
  w.api.configRevision = w.configRevision;
  t.after(() => assert.deepEqual(unexpected, []));
  Object.assign(state, {
    tab: 'settings', settingsSection: 'asr', settingsDirty: false,
    config: await w.api('/api/config'), providers: []
  });
  // happy-dom loses the selected property when cardifySettings moves a select.
  // Reapply the selected markup before binding, independently checked below.
  const cards = w.cardifySettings;
  w.cardifySettings = box => {
    cards(box);
    for (const select of box.querySelectorAll('select')) {
      const selected = select.querySelector('option[selected]');
      if (selected) select.value = selected.value;
    }
  };
  w.renderSettingsImpl();
  await tick();
  const edit = (id, value, event = 'input') => {
    const node = $('#' + id);
    node.value = value;
    node.dispatchEvent(new w.Event(event, { bubbles: true }));
  };
  const choose = value => edit('cfg-asr-service', value, 'change');
  const click = async selector => { $(selector).click(); await tick(); };
  const resolve = patch => {
    const next = structuredClone(config);
    Object.assign(next.asr, patch);
    revisions.set(next, 'R2');
    readback.resolve(next);
    return next;
  };
  return { w, state, $, config, seen, choose, edit, click, resolve, stored, revisions, release: gate.resolve };
}

const ends = ['discard', 'leave-return', 'stay', 'cancel', 'silent-edit', 'accept'];
for (const kind of ['stored', 'empty', 'multi', 'custom']) {
  for (const end of ends) test('ASR recovery ' + kind + ' ' + end, appDom, async t => {
    const { w, state, $, config, seen, choose, edit, click, resolve, stored } = await page(t, kind);
    const original = config.asr;
    const frozen = structuredClone(config);
    const refs = () => config.asr === original && isSame(config, frozen) && w.configRevision(config) === 'R1';
    const clean = (base, model, apiKey, secrets = false) => {
      assert.equal($('#cfg-asr-baseurl').value, base);
      assert.equal($('#cfg-asr-model').value, model);
      assert.ok($('#cfg-asr-key').value === (apiKey ? mask : ''));
      for (const id of ['secretid', 'secretkey']) {
        assert.ok($('#cfg-asr-' + id).value === (secrets ? mask : ''));
      }
      assert.equal(state.settingsDirty, false);
    };
    clean(A, 'demo-a', stored);
    assert.equal($('#cfg-asr-service').value, 'custom');
    const peers = ['cfg-tts-voice', 'cfg-img-model'].map(id => {
      edit(id, 'draft-' + id);
      const node = $('#' + id);
      node.setSelectionRange(1, 3);
      return { id, node };
    });
    const multi = kind === 'multi';
    const custom = kind === 'custom';
    choose(multi ? 'tencent' : 'groq');
    const snapshotIntact = refs() && state.config === config;
    assert.equal($('#cfg-asr-baseurl').value, multi ? '' : B);
    assert.equal($('#cfg-asr-model').value, '');
    assert.equal($('#asr-openai-fields').hidden, multi);
    assert.ok($('#cfg-asr-key').value === (kind === 'stored' ? mask : ''));
    assert.ok($('#cfg-asr-secretid').value === (multi ? mask : ''));
    assert.equal($('#cfg-asr-secretkey').value, '');
    if (custom) {
      edit('cfg-asr-model', 'demo-b');
      choose('custom');
      edit('cfg-asr-baseurl', A);
      assert.ok($('#cfg-asr-key').value === mask);
      assert.equal($('#cfg-asr-model').value, '');
    }
    if (!multi) edit('cfg-asr-model', 'demo-next');
    if (kind === 'empty') edit('cfg-asr-key', canary);
    if (multi) edit('cfg-asr-secretkey', canary);
    const checkPeers = () => {
      for (const { id, node } of peers) {
        assert.ok($('#' + id) === node);
        assert.equal(node.value, 'draft-' + id);
        assert.deepEqual([node.selectionStart, node.selectionEnd], [1, 3]);
      }
    };
    checkPeers();
    assert.equal(state.settingsDirty, true);
    const saved = w.collectConfigDraft().patch.asr;
    assert.equal(saved.fixtureUnedited, true);
    assert.equal(saved.provider, multi ? 'tencent' : 'openai');
    assert.equal(saved.baseUrl, multi ? '' : custom ? A : B);
    assert.equal(saved.model, multi ? '' : 'demo-next');
    assert.ok(saved.apiKey === (kind === 'empty' ? canary : undefined));
    assert.ok(saved.secretId === undefined && saved.secretKey === (multi ? canary : undefined));
    if (kind === 'empty') {
      assert.equal(saved.apiKeyProvider, 'openai');
      assert.equal(saved.apiKeyHost, 'api.groq.com');
    }
    if (multi) assert.equal(saved.secretKeyProvider, 'tencent');
    const preview = ['cancel', 'silent-edit', 'accept'].includes(end);
    if (end === 'discard') await click('#discard-cfg-btn');
    else if (!preview) {
      let prompts = 0;
      w.askForConfirmation = async () => { prompts++; return end === 'leave-return'; };
      await w.selectSettingsSection('messageTypes');
      assert.equal(prompts, 1);
      if (end === 'leave-return') {
        assert.equal(state.settingsSection, 'messageTypes');
        await w.selectSettingsSection('asr');
        await tick();
      }
    } else {
      await click('#save-cfg-btn');
      assert.equal(seen.preview[0]?.revision, 'R1');
      assert.ok(isSame(seen.preview[0].patch.asr, saved));
      assert.ok(!$('#cfg-review').textContent.includes(canary));
      if (end === 'silent-edit') $('#cfg-asr-lang').value = 'new-language';
      await click(end === 'cancel' ? '#cfg-review-cancel' : '#cfg-review-confirm');
      if (end === 'silent-edit') {
        assert.match($('#cfg-save-result').textContent, /重新检查/);
        assert.equal($('#cfg-asr-lang').value, 'new-language');
      }
    }
    assert.equal(state.settingsSection, 'asr');
    assert.ok(state.config === config && w.configRevision(config) === 'R1');
    assert.deepEqual([seen.preview.length, seen.commit.length, seen.reads],
      [Number(preview), Number(end === 'accept'), end === 'accept' ? 2 : 1]);
    if (end === 'accept') {
      assert.equal(seen.commit[0].revision, 'checked');
      assert.ok(isSame(seen.commit[0].patch, seen.preview[0].patch));
      const next = resolve({
        provider: saved.provider, baseUrl: saved.baseUrl, model: saved.model,
        hasApiKey: !multi, keyUsable: !multi, hasSecretId: multi, hasSecretKey: multi,
        secretIdUsable: multi, secretKeyUsable: multi
      });
      await tick();
      assert.ok(state.config === next && w.configRevision(next) === 'R2');
      choose('openai');
      await click('#discard-cfg-btn');
      clean(saved.baseUrl, saved.model, !multi, multi);
    } else if (['discard', 'leave-return'].includes(end)) {
      clean(A, 'demo-a', stored);
      assert.equal($('#cfg-asr-service').value, 'custom');
      const resetDraft = w.collectConfigDraft().patch.asr;
      assert.equal(resetDraft.baseUrl, A);
      assert.equal(resetDraft.model, 'demo-a');
      assert.ok(!JSON.stringify(resetDraft).includes(canary));
    } else {
      checkPeers();
      assert.equal(state.settingsDirty, true);
      assert.equal($('#cfg-asr-baseurl').value, saved.baseUrl);
      assert.equal($('#cfg-asr-model').value, saved.model);
    }
    assert.ok(snapshotIntact && refs(), 'service changes must leave the R1 snapshot intact');
  });
}

test('ASR credentials follow exact targets including path, port, host and protocol', appDom, async t => {
  const { w, $, edit, choose, config, click, seen } = await page(t, 'stored');
  const key = $('#cfg-asr-key');
  const draft = () => w.collectConfigDraft().patch.asr;
  const clear = () => assert.ok(!draft().apiKey && !draft().apiKeyHost && !draft().apiKeyProvider);
  clear();
  edit('cfg-asr-key', canary);
  edit('cfg-asr-baseurl', A + '/');
  assert.ok(draft().apiKey === canary && draft().apiKeyHost === 'a.example.invalid');
  for (const address of [A + '/path', A.replace('v1', 'V1'), A.replace('a.', 'b.'), A.replace('/v1', ':8443/v1'), A.replace('https:', 'http:')]) {
    edit('cfg-asr-baseurl', address);
    assert.ok(key.value === '');
    clear();
    edit('cfg-asr-key', canary);
    edit('cfg-asr-baseurl', A, 'change');
    assert.ok(key.value === mask);
    clear();
    edit('cfg-asr-key', canary);
  }
  $('#cfg-asr-baseurl').value = B;
  assert.throws(draft, /核对凭据/);
  await click('#asr-fetch-models-btn');
  assert.match($('#asr-models-hint').textContent, /核对凭据/);
  await click('#save-cfg-btn');
  assert.match($('#cfg-save-result').textContent, /核对凭据/);
  assert.deepEqual([seen.preview.length, seen.commit.length], [0, 0]);
  choose('groq');
  assert.ok(key.value === mask);
  clear();
  edit('cfg-asr-key', canary);
  $('#asr-key-field').hidden = true;
  clear();
  $('#asr-key-field').hidden = false;
  edit('cfg-asr-mode', 'local', 'change');
  clear();
  assert.equal(config.asr.baseUrl, A);
});

test('ASR revealed value stays display-only and a late reveal cannot repopulate a new origin', appDom, async t => {
  const { w, $, choose, click } = await page(t, 'stored');
  const request = w.api;
  const gate = Promise.withResolvers();
  let reads = 0;
  w.api = async (path, opts) => {
    if (!path.startsWith('/api/asr-key?')) return request(path, opts);
    assert.match(path, /slot=openai%7Ca\.example\.invalid/);
    return ++reads === 1 ? { apiKey: canary } : gate.promise;
  };
  w.api.protection = 'scoped-v1';
  w.api.configRevision = w.configRevision;
  await click('#cfg-asr-key-toggle');
  assert.ok($('#cfg-asr-key').value === canary);
  assert.ok(!w.collectConfigDraft().patch.asr.apiKey);
  await click('#cfg-asr-key-toggle');
  await click('#cfg-asr-key-toggle');
  choose('groq');
  gate.resolve({ apiKey: canary });
  await tick();
  assert.equal(reads, 2);
  assert.ok($('#cfg-asr-key').value === mask);
  assert.ok(!w.collectConfigDraft().patch.asr.apiKey);
});

for (const stage of ['preview', 'commit', 'readback']) {
  for (const drift of ['remount', 'revision', 'silent', 'undo']) {
    test('ASR delayed ' + stage + ' after ' + drift + ' cannot rebase the current draft', appDom, async t => {
      const { w, state, $, config, seen, choose, edit, click, resolve, revisions, release } = await page(t, 'stored', stage);
      choose('groq');
      edit('cfg-asr-model', 'draft-b');
      await click('#save-cfg-btn');
      if (stage !== 'preview') await click('#cfg-review-confirm');
      const commits = Number(stage !== 'preview');
      assert.deepEqual([seen.preview.length, seen.commit.length, seen.reads], [1, commits, stage === 'readback' ? 2 : 1]);
      const previous = $('#cfg-asr-model');
      if (drift === 'remount') {
        w.renderSettingsImpl();
        await tick();
        assert.ok($('#cfg-asr-model') !== previous);
        edit('cfg-asr-model', 'draft-c');
      } else if (drift === 'revision') {
        revisions.set(config, 'R3');
      } else if (drift === 'silent') {
        previous.value = 'draft-c';
      } else {
        edit('cfg-asr-model', 'draft-c');
        edit('cfg-asr-model', 'draft-b');
      }
      const current = $('#cfg-asr-model');
      const value = current.value;
      const other = ['remount', 'revision'].includes(drift);
      if (other) $('#cfg-save-result').textContent = 'new status';
      release();
      resolve({ model: 'obsolete' });
      await tick();
      assert.ok(state.config === config);
      assert.equal(w.configRevision(config), drift === 'revision' ? 'R3' : 'R1');
      assert.ok($('#cfg-asr-model') === current);
      assert.equal(current.value, value);
      assert.equal(state.settingsDirty, true);
      assert.ok(!$('#cfg-review'));
      if (other) assert.equal($('#cfg-save-result').textContent, 'new status');
      assert.deepEqual([seen.preview.length, seen.commit.length, seen.reads],
        [1, commits, stage === 'readback' || (stage === 'commit' && !other) ? 2 : 1]);
    });
  }
}
