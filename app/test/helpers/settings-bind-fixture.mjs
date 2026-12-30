// Exercise the real classic-script entry on a fresh form in render-test's VM.
// Only controls present in the rendered section can receive bindings.
import assert from 'node:assert/strict';
import vm from 'node:vm';

function fixture({ sandbox, makeEl, load, cfg }, section) {
  const nodes = new Map();
  const get = id => {
    const node = nodes.get('#' + id);
    assert.ok(node, 'missing control ' + id);
    return node;
  };
  // Console startup also looks up unrelated controls. Discard those stubs before mounting the form.
  let loading = true;
  const query = selector => {
    if (loading && !nodes.has(selector)) nodes.set(selector, makeEl(selector));
    return nodes.get(selector) || null;
  };
  const document = {
    ...sandbox.document, body: makeEl('body'), documentElement: makeEl('html'),
    querySelector: query,
    getElementById: id => query('#' + id)
  };
  const w = vm.createContext({
    ...sandbox, document, setTimeout() {}, setInterval() {}, requestAnimationFrame() {},
    fetch() { throw new Error('unexpected fetch'); }
  });
  w.window = w.globalThis = w;
  load(w);
  loading = false;
  nodes.clear();
  const state = vm.runInContext('state', w);
  const config = structuredClone(cfg);
  Object.assign(state, { config, settingsSection: section, settingsDirty: false });
  w.api = async () => ({});
  const form = makeEl('settings-form');
  nodes.set('#settings-form', form);
  const mount = () => {
    form.innerHTML = section === 'asr' ? w.renderAsrSection(config) : w.renderChatSection(config);
    for (const [tag, id] of form.innerHTML.matchAll(/<[^>]*\sid="([^"]+)"[^>]*>/g)) {
      const node = makeEl(id);
      for (const field of ['min', 'max', 'step', 'value']) {
        const attr = tag.match(new RegExp('\\s' + field + '="([^"]*)"'));
        if (attr) node[field] = attr[1];
      }
      node.hidden = /\shidden(?:\s|>)/.test(tag);
      nodes.set('#' + id, node);
      form.appendChild(node);
    }
    w.bindDirtyTracking(state, w.syncSettingsSaveBar);
  };
  return { w, state, config, get, form, mount };
}

function fire(node, type, extra = {}, target = node) {
  const listeners = node._listeners?.[type] || [];
  // The preset change handler runs alongside three credential-reveal invalidation guards.
  const expected = node.id === 'cfg-asr-service' && type === 'change' ? 4 : 1;
  assert.equal(listeners.length, expected, node.id + ' ' + type);
  for (const fn of [...listeners]) fn.call(node, { target, currentTarget: node, type, ...extra });
}

export async function verifyAsrSwitch(env) {
  const { w, state, config, get, form, mount } = fixture(env, 'asr');
  const url = 'https://api.groq.com/openai/v1';
  config.asr = {
    ...config.asr, mode: 'api', provider: 'openai', model: 'initial',
    baseUrl: 'https://example.invalid/asr', keySlots: { tencent: ['secretId', 'secretKey'] }
  };
  w.api = async path => {
    if (!['/api/tts/presets', '/api/imagegen/presets'].includes(path)) throw new Error('unexpected request');
    return { services: [{ id: 'custom', baseUrl: '', label: 'fixture', hosts: [] }] };
  };
  const before = structuredClone(config.asr);
  const original = config.asr;
  mount();
  get('cfg-asr-mode').value = 'api';
  const service = get('cfg-asr-service');
  service.value = 'custom';
  let redraws = 0;
  w.renderSettings = w.renderSettingsImpl = () => { redraws++; };
  w.bindSettingsEvents(config);
  await new Promise(resolve => setImmediate(resolve));
  const drafts = [
    ['cfg-tts-voice', 'unsaved-voice', 2, 5],
    ['cfg-img-model', 'unsaved-image-model', 4, 9]
  ].map(([id, value, selectionStart, selectionEnd]) => {
    const node = get(id);
    Object.assign(node, { value, selectionStart, selectionEnd });
    fire(form, 'input', {}, node);
    return { id, node, value, selectionStart, selectionEnd };
  });
  assert.equal(state.settingsDirty, true);
  const model = get('cfg-asr-model');
  const pick = get('cfg-asr-model-pick');
  const hint = get('asr-models-hint');
  const controls = form.children.slice();
  const change = (id, base, expectedModel, secrets) => {
    pick.innerHTML = '<option>previous</option>';
    hint.hidden = pick.hidden = false;
    service.value = id;
    fire(service, 'change');
    assert.equal(redraws, 0);
    assert.equal(get('cfg-asr-service'), service);
    assert.equal(form.children.length, controls.length);
    assert.ok(controls.every((node, i) => form.children[i] === node));
    assert.equal(get('cfg-asr-baseurl').value, base);
    assert.equal(get('cfg-asr-model').value, expectedModel);
    assert.ok(state.config === config && config.asr === original);
    assert.deepEqual(config.asr, before);
    const current = w.collectConfigDraft().patch.asr;
    assert.equal(current.baseUrl, base);
    assert.equal(current.model, expectedModel);
    assert.equal(current.provider, secrets ? 'tencent' : 'openai');
    assert.equal(pick.innerHTML, '');
    for (const node of [pick, hint, get('asr-local-mode')]) assert.equal(node.hidden, true);
    assert.equal(get('asr-api-mode').hidden, false);
    for (const field of ['asr-openai-fields', 'asr-key-field']) assert.equal(get(field).hidden, secrets);
    assert.equal(get('cfg-asr-key').value, '');
    for (const field of ['secretid', 'secretkey']) {
      assert.equal(get('asr-' + field + '-field').hidden, !secrets);
      assert.equal(get('cfg-asr-' + field).value, secrets ? '******' : '');
    }
    for (const draft of drafts) {
      const node = get(draft.id);
      assert.equal(node, draft.node);
      for (const key of ['value', 'selectionStart', 'selectionEnd']) assert.equal(node[key], draft[key]);
    }
    assert.equal(state.settingsDirty, true);
  };
  model.value = 'previous-model';
  change('groq', url, '', false);
  model.value = 'same-address';
  change('groq', url, 'same-address', false);
  change('tencent', '', '', true);
  change('groq', url, '', false);
}

export function verifySliderFill(env) {
  const { w, config, get, mount } = fixture(env, 'chat');
  config.allow = { groups: ['fixture'] };
  mount();
  get('tier-group-select').value = 'fixture';
  get('tier-group-json').value = '{"fixture":0}';
  const slides = [
    ['ctx-tier-slider', 37.5], ['ctx-tier-slider-g', 0],
    ['cfg-sticker-max', 10.5], ['cfg-sticker-collect-max', 59.9]
  ].map(([id, initial], i) => {
    const node = get(id);
    const sticker = i >= 2;
    const writes = [];
    assert.deepEqual([node.min, node.max, node.step], sticker ? ['1', '60', '0.1'] : ['0', '100', '0.5']);
    node.value = String(initial);
    node.style.setProperty = (key, value) => { if (key === '--pos') writes.push(value); };
    return { id, initial, node, sticker, writes };
  });
  w.bindSettingsEvents(config);
  for (const { id, initial, node, sticker, writes } of slides) {
    const min = sticker ? 1 : 0;
    const max = sticker ? 60 : 100;
    const check = raw => {
      const value = Number.isFinite(raw) ? Math.max(min, Math.min(max, raw)) : min;
      const ratio = Math.round((value - min) * 10000 / (max - min)) / 10000;
      assert.deepEqual(writes.splice(0), ['calc(9px + ' + ratio + ' * (100% - 18px))'], id);
      if (sticker) assert.equal(get(id + '-now').textContent, String(Math.round(value)));
    };
    check(initial);
    for (const raw of [0, min, 10.4, 10.5, 10.6, max, max + 1, -1, NaN]) {
      node.value = String(raw);
      fire(node, 'input');
      check(raw);
    }
    if (!sticker) continue;
    for (const [key, start, end] of [
      ['ArrowLeft', 10.5, 10], ['ArrowDown', 1, 1], ['ArrowUp', 10.5, 12], ['ArrowRight', 60, 60]
    ]) {
      let prevented = 0;
      node.value = String(start);
      fire(node, 'keydown', { key, preventDefault() { prevented++; } });
      assert.equal(prevented, 1);
      assert.equal(node.value, String(end));
      check(end);
    }
  }
}
