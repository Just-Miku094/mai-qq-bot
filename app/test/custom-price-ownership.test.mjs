import test from 'node:test';
import assert from 'node:assert/strict';
import { appDom, appPage } from './helpers/app-behavior.mjs';
import { deepMerge } from '../src/core/config-merge.js';
import { resolveModelPrice } from '../src/pricing/model-prices.js';

const turn = () => new Promise(resolve => setImmediate(resolve));
function pricing(t) {
  const { w, $, $$, state } = appPage(t);
  const calls = [];
  const revisions = new WeakMap(), owners = new WeakMap();
  let seq = 0;
  function issue(cfg) {
    revisions.set(cfg, ++seq);
    return cfg;
  }
  const prices = cfg => {
    const data = {
      prices: [], currentVendor: 'A',
      currentDetail: { ...resolveModelPrice('m', cfg, null, { vendor: 'A' }), model: 'm', vendor: 'A' }
    };
    owners.set(data, cfg);
    return data;
  };
  let disk = issue({ api: {
    model: 'm', modelPrices: {
      m: { in: 1, out: 2, cached: 0 },
      'A：m': { billing: 'flat', amount: 30, period: 'month', note: 'keep' },
      'B：m': { billing: 'none' }
    }
  } });
  Object.assign(state, { tab: 'settings', settingsSection: 'api', config: disk, modelPrices: prices(disk),
    providers: [{ id: 'demo', models: ['m'] }, { id: 'other', models: ['x'] }] });
  const save = async (cfg, patch) => {
    if (cfg !== disk) throw new Error('CONFIG_STALE');
    calls.push(structuredClone(patch));
    disk = issue(deepMerge(disk, patch));
    return disk;
  };
  w.api = async (path, opts) => {
    if (path === '/api/config' && opts?.method === 'POST') return { ok: true, config: await save(disk, JSON.parse(opts.body)) };
    throw Error('unexpected call');
  };
  Object.assign(w.api, {
    configRevision: cfg => revisions.get(cfg),
    deviceReady: (cfg, name) => revisions.has(cfg) && ['prices', 'feeds'].includes(name),
    pricesMatch: (cfg, data) => owners.get(data) === cfg && revisions.has(cfg),
    readPrices: async cfg => prices(cfg),
    saveScoped: (cfg, name, patch) => { assert.equal(name, 'prices'); return save(cfg, patch); }
  });
  const form = $('#settings-form');
  form.innerHTML = w.renderApiSection(state.config);
  w.bindSettingsModelsAndKeys(state.config);
  const input = (sel, value, event = 'input') => {
    $(sel).value = value;
    $(sel).dispatchEvent(new w.Event(event, { bubbles: true }));
  };
  const open = (vendor = 'A') => {
    $('#price-dialog').dispatchEvent(new w.Event('animationend'));
    w.openPriceDialog({ model: 'm', vendor });
  };
  return { w, $, $$, input, open, state, calls, disk: () => disk, prices, issue, save };
}

test('single price follows the selected key across fixed, token, local and delete', appDom, async t => {
  const { w, $, input, open, calls, disk } = pricing(t);
  const resolve = vendor => resolveModelPrice('m', disk(), null, { vendor });
  assert.equal(resolve('A').billing, 'flat');
  open();
  input('#price-dialog-billing', 'token', 'change');
  input('#price-dialog-in', '3');
  input('#price-dialog-out', '4');
  input('#price-dialog-cached', '0');
  await w.savePriceDialog();
  assert.equal(resolve('A').billing, 'token');
  assert.deepEqual(disk().api.modelPrices['A：m'], { in: 3, out: 4, cached: 0, note: 'keep' });
  assert.match($('#pc-effective').textContent, /输入 3.*输出 4/);
  open();
  input('#price-dialog-billing', 'none', 'change');
  await w.savePriceDialog();
  assert.equal(resolve('A').billing, 'none');
  assert.deepEqual(disk().api.modelPrices['A：m'], { billing: 'none', note: 'keep' });
  assert.match($('#pc-effective').textContent, /不计费/);
  open();
  input('#price-dialog-channel', '', 'change');
  assert.equal($('#price-dialog-in').value, '1');
  input('#price-dialog-channel', 'B', 'change');
  assert.equal($('#price-dialog-billing').value, 'none');
  input('#price-dialog-channel', 'A', 'change');
  await w.deletePriceDialog();
  assert.equal(resolve('A').source, 'custom');
  assert.equal(resolve('A').cached, 0);
  assert.equal(resolve('B').billing, 'none');
  assert.equal(calls.length, 3);
});

test('same value after editing and reopening never adopt an earlier completion', appDom, async t => {
  const { w, $, open, input, state, disk, save } = pricing(t);
  const original = state.config;
  const gate = Promise.withResolvers();
  w.api.saveScoped = async (cfg, name, patch) => {
    await gate.promise;
    return save(cfg, patch);
  };
  open();
  input('#price-dialog-amount', '8');
  const pending = w.savePriceDialog();
  input('#price-dialog-amount', '6');
  input('#price-dialog-amount', '8');
  gate.resolve();
  await pending;
  assert.equal(disk().api.modelPrices['A：m'].amount, 8);
  assert.equal(state.config, original);
  assert.equal($('#price-dialog').dataset.closing, undefined);
  assert.match($('#price-dialog-result').textContent, /保留/);
  $('#price-dialog').close();
  const delayed = Promise.withResolvers();
  w.api.saveScoped = () => delayed.promise;
  open();
  const stale = w.deletePriceDialog();
  $('#price-dialog').close();
  open('B');
  delayed.reject(Error('late'));
  await stale;
  assert.equal($('#price-dialog-channel').value, 'B');
  assert.equal($('#price-dialog-save').disabled, false);
  assert.equal($('#price-dialog-result').textContent, '');
});

for (const fault of ['no capability', 'read mismatch', 'missing receipt', 'stale snapshot']) {
  test('no local success / ' + fault, appDom, async t => {
    const { w, $, open, state, calls, prices, issue } = pricing(t);
    if (fault === 'no capability') w.api.deviceReady = () => false;
    if (fault === 'missing receipt') w.api.saveScoped = async () => undefined;
    if (fault === 'read mismatch') w.api.saveScoped = async cfg => issue(structuredClone(cfg));
    open();
    if (fault === 'stale snapshot') {
      state.config = issue(structuredClone(state.config));
      state.modelPrices = prices(state.config);
    }
    const before = state.config;
    await w.deletePriceDialog();
    assert.equal(calls.length, 0);
    assert.equal(state.config, before);
    assert.equal($('#price-dialog').open, true);
    assert.match($('#price-dialog-result').textContent, /刷新/);
  });
}

test('batch captures sent prices while subsequent edits stay local', appDom, async t => {
  const { w, $, $$, input, calls, save, state, disk } = pricing(t);
  const original = state.config;
  const gate = Promise.withResolvers();
  w.api.saveScoped = async (cfg, name, patch) => {
    await gate.promise;
    return save(cfg, patch);
  };
  w.openBatchPriceModal();
  input('.bp-in', '8');
  $$('#bp-left .mm-prov')[1].click();
  input('.bp-out', '9');
  $$('#bp-left .mm-prov')[0].click();
  assert.equal($('.bp-in').value, '8');
  $('#bp-save').click();
  input('.bp-in', '77');
  gate.resolve();
  await turn();
  assert.equal(calls.length, 1);
  assert.equal(disk().api.modelPrices.m.in, 8);
  assert.equal(disk().api.modelPrices.x.out, 9);
  assert.equal(disk().api.modelPrices['B：m'].billing, 'none');
  assert.equal(state.config, original);
  assert.equal($('.bp-in').value, '77');
  assert.match($('#bp-hint').textContent, /保留/);
});

test('batch keeps fixed fees with cache-only changes and protects another device’s new key', appDom, async t => {
  const { w, $, $$, input, state, disk, save, calls } = pricing(t);
  disk().api.modelPrices['A：m'].in = 4; // a previous merge left token fields under a plan
  w.openBatchPriceModal();
  $$('#bp-left .mm-prov')[2].click();
  input('[data-model="A：m"] .bp-cached', '1');
  $$('#bp-left .mm-prov')[0].click();
  input('.bp-in', '0');
  input('.bp-out', '0');
  $('#bp-save').click();
  await turn();
  assert.equal(state.config, disk());
  assert.equal(state.config.api.modelPrices.m.in, 0);
  assert.equal(resolveModelPrice('m', disk()).unpriced, false);
  assert.equal(disk().api.modelPrices['A：m'].billing, 'flat');
  assert.equal(disk().api.modelPrices['A：m'].in, 4);
  $('.model-modal-overlay').remove();
  w.openBatchPriceModal();
  await save(disk(), { api: { modelPrices: { extra: { in: 4 } } } });
  input('.bp-in', '66');
  $('#bp-save').click();
  await turn();
  assert.match($('#bp-hint').textContent, /STALE|刷新/);
  assert.equal(disk().api.modelPrices.extra.in, 4);
  assert.equal(calls.length, 2);
});

function mockProbe(t, lookup) {
  const fixture = pricing(t);
  const { w, disk } = fixture;
  const probe = { ok: true, modelCount: 800, vendor: 'A', prices: {
    m: { in: 5, out: 10, cached: 0 },
    free: { in: 0, out: 0 },
    sub: { in: 0, out: 0, billing: 'flat', amount: 4, period: 'day' },
    local: { in: 0, out: 0, billing: 'none' }
  } };
  const requests = [];
  w.api = Object.assign(async (path, opts) => {
    if (path === '/api/usage/stats?range=30') return lookup();
    if (path !== '/api/model-prices/probe') throw Error('unexpected call');
    requests.push({ action: opts.deviceAction, original: opts.configSnapshot === disk(), url: JSON.parse(opts.body).url });
    return probe;
  }, w.api);
  return { ...fixture, probe, requests };
}

for (const mode of ['used', 'all']) {
  test('probe writes only its own preview / ' + mode, appDom, async t => {
    const gate = Promise.withResolvers();
    const { w, $, state, probe, requests, disk, input } = mockProbe(t, () => gate.promise);
    state.settingsDirty = true;
    input('#cfg-temperature', '0.4');
    input('#probe-url', 'https://pricing.invalid');
    const pending = w.runChannelProbe();
    await turn();
    probe.prices.m.in = 99;
    if (mode === 'used') gate.reject(Error('no stats'));
    else gate.resolve({ models: [{ model: 'free', vendor: 'A' }] });
    await pending;
    assert.deepEqual(requests, [{ action: 'feeds', original: true, url: 'https://pricing.invalid' }]);
    assert.match($('#probe-status').textContent, /800.*返回可写 4/);
    if (mode === 'used') assert.match($('#probe-status').textContent, /统计读取失败.*当前模型/);
    else assert.match($('#probe-status').textContent, /在用 2/);
    $('#probe-apply-' + mode).click();
    await turn();
    const rows = disk().api.modelPrices;
    assert.deepEqual(rows['A：m'], { in: 5, out: 10, cached: 0, note: 'keep' });
    if (mode === 'used') assert.equal(rows['A：free'], undefined);
    else {
      assert.equal(rows['A：free'].in, 0);
      assert.equal(rows['A：sub'].billing, 'flat');
      assert.equal(rows['A：sub'].period, 'day');
      assert.equal(rows['A：local'].billing, 'none');
    }
    assert.equal($('#cfg-temperature').value, '0.4');
    assert.equal(state.settingsDirty, true);
    assert.equal(state.config, disk());
  });
}

for (const mode of ['url', 'new probe', 'vendor', 'missing vendor']) {
  test('obsolete probe cannot write / ' + mode, appDom, async t => {
    const gate = Promise.withResolvers();
    let count = 0;
    const { w, $, state, probe, calls, input } = mockProbe(t, () => ++count === 1 ? gate.promise : { models: [] });
    if (mode === 'missing vendor') probe.vendor = '';
    const first = w.runChannelProbe();
    await turn();
    if (mode === 'url') {
      const old = $('#probe-url').value;
      input('#probe-url', 'other');
      input('#probe-url', old);
    }
    if (mode === 'new probe') {
      probe.prices = { fresh: { in: 7, out: 0 } };
      await w.runChannelProbe();
    }
    if (mode === 'vendor') state.modelPrices.currentVendor = 'B';
    gate.resolve({ models: [{ model: 'free', vendor: 'A' }] });
    await first;
    if (mode === 'new probe') {
      assert.match($('#probe-result').textContent, /fresh/);
      assert.doesNotMatch($('#probe-result').textContent, /free/);
    } else {
      $('#probe-apply-all')?.click();
      if (mode === 'missing vendor') assert.equal($('#probe-apply-all').disabled, true);
    }
    await turn();
    assert.equal(calls.length, 0);
  });
}

for (const mode of ['later', 'multiplier', 'subscription']) {
  test('cost guide only saves the requested fields / ' + mode, appDom, async t => {
    const { w, $, state, input, calls, disk } = pricing(t);
    state.tab = 'usage';
    w.api = Object.assign(async path => {
      if (path === '/api/config') return disk();
      if (path === '/api/status') return {};
      if (path.startsWith('/api/usage/stats?')) return { totals: {} };
      throw Error('unexpected call');
    }, w.api);
    await w.loadUsageView({ force: true });
    const patch = { costGuideDismissed: true };
    if (mode !== 'later') {
      $('input[name="guide-mode"][value="' + mode + '"]').click();
      patch.costMode = mode;
      if (mode === 'multiplier') {
        input('#guide-multiplier', '0');
        patch.costMultiplier = 0;
      } else {
        input('#guide-monthly', '72');
        patch.costMonthlyFee = 72;
      }
    }
    $(mode === 'later' ? '#cost-guide-later' : '#cost-guide-save').click();
    await turn();
    assert.deepEqual(calls, [{ api: patch }]);
    assert.equal(state.config, disk());
    assert.ok($('[data-block="cost-guide"]').classList.contains('hidden'));
  });
}

test('formal model review keeps untouched fallback, free and channel prices, including a zero cache price', appDom, t => {
  const { w, $, state, input } = pricing(t);
  const cfg = state.config.api;
  cfg.priceInputPerM = 12;
  cfg.priceOutputPerM = 34;
  cfg.useOfficialPrice = false;
  $('#cfg-useofficialprice').checked = false;
  const patch = () => structuredClone(w.collectConfigDraft().patch.api);
  w.refreshModelPriceCard();
  assert.equal($('#cfg-price-in').disabled, true);
  assert.equal(patch().modelPrices, undefined);
  assert.equal(patch().priceInputPerM, 12);
  delete cfg.modelPrices['A：m'];
  cfg.modelPrices.m = { in: 0, out: 0, cached: 0, note: 'keep' };
  w.refreshModelPriceCard();
  assert.equal($('#cfg-price-in').disabled, false);
  assert.equal(patch().modelPrices, undefined);
  assert.equal(patch().priceOutputPerM, 34);
  input('#cfg-price-in', '0.00');
  assert.equal(patch().modelPrices, undefined);
  input('#cfg-price-in', '7');
  const next = patch().modelPrices.__replace__;
  assert.deepEqual(next.m, { in: 7, out: 0, cached: 0, note: 'keep' });
  assert.equal(next['B：m'].billing, 'none');
  state.modelPrices = { ...state.modelPrices };
  assert.throws(patch, /刷新/);
});

test('a different device version on the same config object cannot adopt an old editor', appDom, async t => {
  const { w, $, state, open, issue, calls } = pricing(t);
  open();
  issue(state.config);
  await w.deletePriceDialog();
  assert.equal(calls.length, 0);
  assert.equal($('#price-dialog-delete').disabled, true);
});

test('billing preview limit and fixed fees are independent of the displayed twelve rows', appDom, async t => {
  const { w, $, probe, disk } = mockProbe(t, async () => ({ models: [] }));
  probe.prices = Object.fromEntries(Array.from({ length: 500 }, (_, i) => ['k' + i, { in: 1, out: 2 }]));
  probe.prices.k499 = { in: 0, out: 0, billing: 'none' };
  await w.runChannelProbe();
  assert.equal($('#probe-result tbody').children.length, 12);
  assert.match($('#probe-status').textContent, /800.*500.*在用 0/);
  $('#probe-apply-all').click();
  await turn();
  assert.equal(disk().api.modelPrices['A：k499'].billing, 'none');
  assert.equal(Object.keys(disk().api.modelPrices).length, 503);
});

test('used probe matches both vendor and model, ignoring unidentified and other-channel usage', appDom, async t => {
  const { w, $, disk, calls } = mockProbe(t, async () => ({ models: [
    { vendor: 'B', model: 'sub' }, { model: 'local' }, { vendor: 'A', model: 'free' }
  ] }));
  await w.runChannelProbe();
  assert.match($('#probe-status').textContent, /在用 2/);
  $('#probe-apply-used').click();
  await turn();
  assert.equal(calls.length, 1);
  assert.deepEqual(Object.keys(calls[0].api.modelPrices).sort(), ['A：free', 'A：m']);
  assert.equal(disk().api.modelPrices['A：free'].in, 0);
  assert.equal(disk().api.modelPrices['A：sub'], undefined);
  assert.equal(disk().api.modelPrices['A：local'], undefined);
});

for (const vendor of ['', 'A', 'B']) {
  test('a card draft must not overwrite a later plan / ' + (vendor || 'all'), appDom, async t => {
    const { w, $, state, open, input, disk, calls, issue } = pricing(t);
    const initial = state.config;
    delete initial.api.modelPrices['A：m'];
    initial.api.useOfficialPrice = false;
    $('#cfg-useofficialprice').checked = false;
    w.refreshModelPriceCard();
    input('#cfg-price-in', '7');
    input('#cfg-temperature', '0.4');
    // The mounted form keeps its config object. Adopt the verified price map
    // and revision in place, just as api.adoptPriceEdit does in a real page.
    w.api.adoptPriceEdit = (origin, cfg) => {
      assert.equal(origin, initial);
      origin.api.modelPrices = cfg.api.modelPrices;
      issue(origin);
      return true;
    };
    w.api.readPrices = async cfg => {
      const result = { currentVendor: 'A', prices: [], currentDetail: resolveModelPrice('m', cfg, null, { vendor: 'A' }) };
      w.api.pricesMatch = (snapshot, data) => data === result && (snapshot === cfg || snapshot === initial);
      return result;
    };
    open();
    input('#price-dialog-channel', vendor, 'change');
    input('#price-dialog-billing', 'flat', 'change');
    input('#price-dialog-amount', '18');
    await w.savePriceDialog();
    const key = vendor ? vendor + '：m' : 'm';
    assert.equal(calls.length, 1);
    assert.equal(disk().api.modelPrices[key].billing, 'flat');
    assert.equal(state.config, initial);
    assert.equal(initial.api.modelPrices[key].amount, 18);
    assert.equal($('#cfg-price-in').value, '7');
    assert.equal($('#cfg-temperature').value, '0.4');
    const collect = () => w.collectConfigDraft().patch.api;
    if (vendor === 'B') {
      const next = collect().modelPrices.__replace__;
      assert.equal(next.m.in, 7);
      assert.equal(next['B：m'].amount, 18);
    } else {
      assert.match($('#pc-input-note').textContent, /草稿.*刷新/);
      assert.throws(collect, /单价草稿.*刷新/);
      w.refreshModelPriceCard({ preserveDraft: true });
      assert.throws(collect, /单价草稿.*刷新/);
      assert.equal($('#cfg-price-in').value, '7');
    }
  });
}
