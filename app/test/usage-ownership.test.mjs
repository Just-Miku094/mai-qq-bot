import assert from 'node:assert/strict';
import test from 'node:test';
import { appDom, appPage } from './helpers/app-behavior.mjs';

// Exercise the real page in an isolated VM. Nothing completes until its individual
// GET is released, so order assertions do not depend on timeouts or CPU load.
function page(t) {
  const { w, state, $ } = appPage(t);
  Object.assign(state, {
    tab: 'usage', usageRange: '7', usageLastData: null, providers: [],
    config: { api: { provider: 'initial', model: 'draft' } }, modelPrices: { source: 'initial' }
  });
  const calls = [], errors = [];
  const statsPath = range => '/api/usage/stats?range=' + range;
  const extra = ['/api/config'];
  const pricesFor = new WeakMap();
  w.api = (path, opts = {}) => {
    const paths = [statsPath(state.usageRange), '/api/status', ...extra];
    if ((opts.method ?? 'GET') !== 'GET' || opts.body != null || !paths.includes(path)) {
      errors.push(path);
      throw new Error('unexpected request');
    }
    const gate = Promise.withResolvers();
    calls.push({ path, ...gate });
    return gate.promise;
  };
  w.api.readPrices = cfg => {
    if (!pricesFor.has(cfg)) { errors.push('unknown config'); throw Error('unknown config'); }
    return pricesFor.get(cfg)();
  };
  t.after(() => {
    assert.deepEqual(errors, []);
    assert.equal(calls.length, 0, 'all reads belong to a known request');
  });

  function load(id, force = true, full = force) {
    const range = state.usageRange;
    const pending = w.loadUsageView({ force });
    const own = calls.splice(0);
    const values = new Map([
      [statsPath(range), { range, totals: { runs: id, cost: id } }],
      ['/api/status', { usage: { runs: id + 100 } }],
      ['/api/config', { api: { provider: 'p' + id } }],
      ['/api/model-prices', { source: 'p' + id }]
    ]);
    let failPrice = false;
    pricesFor.set(values.get('/api/config'), async () => {
      if (failPrice) throw Error('price failed');
      return values.get('/api/model-prices');
    });
    const expected = [statsPath(range), '/api/status', ...(full ? extra : [])];
    assert.deepEqual(own.map(r => r.path).sort(), expected.sort());
    const release = (path, fail = false) => {
      const request = own.find(r => r.path === path);
      assert.ok(request);
      if (fail) request.reject(new Error('fixture-failure-' + id));
      else request.resolve(values.get(path));
    };
    const finish = (...failures) => {
      failPrice = failures.includes('/api/model-prices');
      for (const { path } of own) release(path, failures.includes(path));
      return pending;
    };
    return { finish, release, statsPath: statsPath(range), stats: values.get(statsPath(range)) };
  }

  const field = name => $('#usage-page [data-field="' + name + '"]');
  const box = $('#usage-page');
  function current(id, source = 'p' + id, price = source) {
    const data = state.usageLastData;
    assert.equal(state.usageStats.totals.runs, id);
    assert.equal(state.usageStats.range, state.usageRange);
    assert.equal(state.config.api.provider, source);
    assert.equal(state.modelPrices.source, price);
    assert.equal(field('runs').textContent, String(id));
    assert.ok(field('runs-sub').textContent.includes(String(id + 100)));
    assert.equal($('#usage-page [data-range].btn-primary').dataset.range, state.usageRange);
    assert.equal(data.range, state.usageRange);
    assert.equal(data.stats.totals.runs, id);
    assert.equal(data.st.usage.runs, id + 100);
    assert.equal(data.prices.source, price);
  }
  function snapshot() {
    const keys = ['config', 'modelPrices', 'usageStats', 'usageLastData', 'usageRange', 'settingsDirty'];
    const refs = keys.map(key => state[key]);
    const value = JSON.stringify(refs);
    const html = box.innerHTML;
    const first = box.firstElementChild;
    return () => {
      keys.forEach((key, i) => assert.ok(state[key] === refs[i], key + ' was replaced'));
      assert.equal(JSON.stringify(refs), value);
      assert.ok(first === box.firstElementChild, 'the page was rebuilt');
      assert.ok(html === box.innerHTML, 'the page content changed');
    };
  }
  async function skippedPoll() {
    const unchanged = snapshot();
    const result = w.loadUsageView();
    assert.equal(calls.length, 0, 'a poll started during a full load');
    await result;
    unchanged();
  }
  return { w, state, $, load, current, snapshot, skippedPoll, box, field, calls };
}

for (const result of ['before leaving', 'late success', 'late failure', 'late partial']) {
  test('usage and the settings draft / ' + result, appDom, async t => {
    const { w, state, $, load, snapshot, current } = page(t);
    const request = load(1);
    if (result === 'before leaving') {
      await request.finish();
      current(1);
    }
    state.tab = 'settings';
    state.settingsSection = 'api';
    state.config = { api: { provider: 'settings', model: 'draft' } };
    state.modelPrices = { source: 'edited' };
    const form = $('#settings-form');
    form.innerHTML = w.renderApiSection(state.config);
    w.bindSettingsModelsAndKeys(state.config);
    const temp = $('#cfg-temperature');
    temp.value = '0.4';
    temp.dispatchEvent(new w.Event('input', { bubbles: true }));
    state.settingsDirty = true;
    const unchanged = snapshot();
    if (result === 'late success') await request.finish();
    if (result === 'late failure') await request.finish(request.statsPath);
    if (result === 'late partial') await request.finish('/api/model-prices');
    unchanged();
    assert.equal(temp.value, '0.4');
    assert.equal($('#cfg-model-pick').value, 'draft');
    assert.equal(state.settingsDirty, true);
  });
}

for (const mode of ['force across ranges', 'force same range', 'poll across ranges', 'poll same range']) {
  for (const reverse of [false, true]) {
    test('usage / ' + mode + (reverse ? ' / newest first' : ' / oldest first'), appDom, async t => {
      const { state, load, current, snapshot } = page(t);
      await load(1).finish();
      const first = load(2, mode.startsWith('force'));
      const changed = mode.includes('across');
      if (changed) state.usageRange = 'all';
      const force = changed || mode.startsWith('force');
      const last = load(3, force);
      if (reverse) await last.finish();
      const unchanged = snapshot();
      await first.finish();
      unchanged();
      if (!reverse) await last.finish();
      current(3, force ? 'p3' : 'p1');
    });
  }
}

for (const mode of ['range', 'tab']) {
  for (const force of [false, true]) {
    test('usage / leave and return to original ' + mode + ' / force=' + force, appDom, async t => {
      const { state, load, current, snapshot } = page(t);
      await load(1).finish();
      const old = load(2, force);
      if (mode === 'range') {
        state.usageRange = 'all';
        await load(3).finish();
        current(3);
        state.usageRange = '7';
      } else {
        state.tab = 'settings';
        state.config = { api: { provider: 'settings' } };
        state.tab = 'usage';
      }
      const fresh = load(4);
      const unchanged = snapshot();
      await old.finish();
      unchanged();
      await fresh.finish();
      current(4);
    });
  }
}

for (const failed of [false, true]) {
  test('usage / older refresh cannot release a newer load / failure=' + failed, appDom, async t => {
    const { load, current, skippedPoll, snapshot } = page(t);
    await load(1).finish();
    const first = load(2);
    await skippedPoll();
    const last = load(3);
    const unchanged = snapshot();
    await first.finish(...(failed ? ['/api/status'] : []));
    unchanged();
    await skippedPoll();
    await last.finish();
    current(3);
    await load(4, false).finish();
    current(4, 'p3');
  });
}

test('usage / slow first load, failed first load and full retry via poll', appDom, async t => {
  const { load, current, skippedPoll, box, state } = page(t);
  const first = load(1);
  await skippedPoll();
  await first.finish('/api/status');
  assert.match(box.textContent, /fixture-failure-1/);
  assert.equal(state.usageLastData, null);
  assert.equal(state.config.api.provider, 'initial');
  assert.equal(state.modelPrices.source, 'initial');
  const retry = load(2, false, true);
  await skippedPoll();
  await retry.finish();
  current(2);
  await load(3, false).finish();
  current(3, 'p2');
});

test('usage / newest failure cannot be erased by an obsolete success', appDom, async t => {
  const { load, current, snapshot, box } = page(t);
  const old = load(1);
  const fresh = load(2);
  await fresh.finish(fresh.statsPath);
  assert.match(box.textContent, /fixture-failure-2/);
  const unchanged = snapshot();
  await old.finish();
  unchanged();
  await load(3, false, true).finish();
  current(3);
});

test('usage / optional replies stay local until the last mandatory GET', appDom, async t => {
  const { state, load, snapshot, current } = page(t);
  const req = load(1);
  const unchanged = snapshot();
  req.release('/api/config');
  req.release('/api/status');
  await Promise.resolve();
  unchanged();
  state.usageRange = 'all';
  await load(2).finish();
  const after = snapshot();
  await req.finish();
  after();
  current(2);
});

for (const failure of [['/api/config'], ['/api/model-prices'], ['/api/model-prices', '/api/config']]) {
  test('usage / valid partial refresh keeps live fallback / ' + failure.join('+'), appDom, async t => {
    const { load, current, state, $ } = page(t);
    await load(1).finish();
    const next = load(2);
    state.config = { api: { provider: 'edited' } };
    state.modelPrices = { source: 'edited' };
    await next.finish(...failure);
    current(2, 'edited');
    assert.equal(state.usageView.config, undefined);
    assert.equal($('#cost-guide-save').disabled, true);
  });
}

for (const force of [false, true]) {
  test('usage / mandatory failure, cached data and retry / force=' + force, appDom, async t => {
    const { load, current, snapshot } = page(t);
    await load(1).finish();
    const req = load(2, force);
    const unchanged = snapshot();
    await req.finish(req.statsPath);
    unchanged();
    current(1);
    await load(3, false).finish();
    current(3, 'p1');
  });
}

test('usage / poll keeps the page, uses live prices and primes same-range cache', appDom, async t => {
  const { load, current, field, state } = page(t);
  await load(1).finish();
  const card = field('runs');
  const poll = load(2, false);
  state.modelPrices = { source: 'edited' };
  await poll.finish();
  assert.ok(card === field('runs'));
  current(2, 'p1', 'edited');
  state.tab = 'settings';
  state.tab = 'usage';
  const back = load(3);
  current(2, 'p1', 'edited');
  await back.finish();
  current(3);
});

test('usage / a late poll after leaving the page cannot change the stored snapshot', appDom, async t => {
  const { load, state, snapshot } = page(t);
  await load(1).finish();
  const req = load(2, false);
  state.tab = 'control';
  const unchanged = snapshot();
  await req.finish();
  unchanged();
});

test('usage / expanding rows after refresh keeps the latest accepted snapshot', appDom, async t => {
  const { load, current, $ } = page(t);
  async function fill(id, force) {
    const req = load(id, force);
    req.stats.models = Array.from({ length: 21 + id }, (_, i) => ({
      key: 'model-' + i, runs: id, promptTokens: 0, completionTokens: 0
    }));
    await req.finish();
  }
  await fill(1, true);
  const rows = () => $('#usage-page [data-table="models"] tbody').querySelectorAll('tr[data-key]').length;
  for (const [id, force] of [[2, false], [3, true]]) {
    await fill(id, force);
    const expand = $('#models-expand');
    assert.equal(rows(), 20);
    expand.click();
    assert.equal(rows(), 21 + id);
    current(id, force ? 'p3' : 'p1');
    expand.click();
    assert.equal(rows(), 20);
    current(id, force ? 'p3' : 'p1');
  }
});

test('usage / no active page means no reads or render even when forced', appDom, async t => {
  const { state, w, snapshot, calls } = page(t);
  state.tab = 'settings';
  const unchanged = snapshot();
  for (const force of [true, false]) {
    const done = w.loadUsageView({ force });
    assert.equal(calls.length, 0);
    await done;
  }
  unchanged();
});
