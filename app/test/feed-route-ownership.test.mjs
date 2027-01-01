import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setup, disk, file, getConfig, updateConfig } from './helpers/pricing-device.mjs';

const web = { origin: 'https://fixture.invalid', 'x-config-device-client': 'mounted-v1', 'x-config-operation': 'feeds' };
const existing = { vendor: 'unit', url: 'https://unit.invalid/pricing' };
const channel = '/api/channel-prices';
const refresh = channel + '/refresh';
const remove = channel + '/remove';
const global = '/api/model-prices/refresh';
const probe = '/api/model-prices/probe';
const tick = () => new Promise(resolve => setImmediate(resolve));
const mark = h => JSON.stringify(h.mark());
function fixture(wait = Promise.resolve(), fault = {}) {
  const calls = [];
  const result = async (target, options) => {
    calls.push({ target, options });
    await wait;
    return { ok: true, feeds: [], cacheWritten: true, superseded: false, ...fault };
  };
  const h = setup({ priceDriver: {
    refreshChannelFeed: (vendor, url, opts) => result(url, opts),
    refreshPriceFeed: result, probeChannelPrices: opts => result(opts.url, opts),
    removeChannelFeed: vendor => { calls.push({ vendor }); return { ok: true, feeds: [], cacheWritten: false }; },
    invalidateChannelPrices: () => {}
  } });
  return { ...h, calls, post: (token, path, body, headers = web, capture) =>
    h.call(token, 'POST', path, body, headers, capture) };
}
const operations = [[channel, existing], [remove, existing], [refresh, existing], [global, {}], [probe, { url: '' }]];
for (const [path, body] of operations) {
  test('feed route / incomplete or stale owner before dispatch / ' + path, async () => {
    const h = fixture();
    const a = await h.read();
    const before = mark(h);
    assert.equal((await h.post(undefined, path, body)).status, 409);
    assert.equal((await h.post(a, path, body, { ...web, 'x-config-operation': 'prices' })).status, 409);
    assert.equal(mark(h) === before, true);
    const upload = Promise.withResolvers();
    const pending = h.post(a, path, upload.promise);
    updateConfig({ ui: { refreshMs: 4200 } });
    const next = mark(h);
    upload.resolve(body);
    assert.equal((await pending).status, 409);
    assert.equal(mark(h) === next, true);
    assert.equal(h.calls.length, 0);
  });
  test('feed route / queue ownership and shutdown / ' + path, async () => {
    const h = fixture();
    const a = await h.read();
    const gate = Promise.withResolvers();
    const blocker = h.guard.serialize(() => gate.promise)();
    const pending = h.post(a, path, body);
    await tick();
    updateConfig({ ui: { refreshMs: 4300 } });
    const before = mark(h);
    gate.resolve();
    await blocker;
    assert.equal((await pending).status, 409);
    const b = await h.read();
    h.controller.abort();
    assert.equal((await h.post(b, path, body)).status, 503);
    assert.equal(mark(h) === before, true);
    assert.equal(h.calls.length, 0);
  });
}
for (const [path, body] of operations.filter(([path]) => path !== remove)) {
  for (const event of ['close', 'stop', 'changed']) {
    test('feed route / after dispatch / ' + event + ' / ' + path, async () => {
      const gate = Promise.withResolvers();
      const h = fixture(gate.promise);
      let res;
      const pending = h.post(await h.read(), path, body, web, (_, r) => { res = r; });
      await tick();
      assert.equal(h.calls.length, 1);
      const job = h.calls[0].options;
      assert.ok(job.current());
      if (event === 'stop') h.controller.abort();
      if (event === 'close') res.emit('close');
      if (event === 'changed') {
        const b = await h.read();
        const next = await h.post(b, '/api/config', { ui: { refreshMs: 4400 } });
        assert.equal(next.status, 200);
      }
      assert.equal(job.current(), false);
      const before = mark(h);
      gate.resolve();
      const reply = await pending;
      assert.equal(reply.status, event === 'changed' ? 409 : 503);
      if (event === 'changed') assert.equal(reply.body.committed, path === channel);
      assert.equal(mark(h) === before, true);
      assert.equal(res.listenerCount('close'), 0);
    });
  }
}
test('feed route / saved but pull failed, receipt, removal without source overwrite', async () => {
  const h = fixture(undefined, { ok: false, cacheWritten: null });
  const a = await h.read();
  const extra = { vendor: 'next', url: 'https://new.invalid/fixture' };
  const reply = await h.post(a, channel, extra);
  assert.equal(reply.status, 200);
  assert.equal(reply.body.committed, true);
  assert.equal(reply.body.refreshed, false);
  assert.equal(reply.body.cacheWritten, null);
  assert.ok(reply.revision && reply.revision !== a);
  assert.equal((await h.call(reply.revision, 'GET', '/api/config')).status, 200);
  assert.deepEqual(disk().api.channelPriceFeeds, [existing, extra]);
  assert.equal((await h.post(reply.revision, refresh, { ...extra, url: existing.url })).status, 409);
  assert.equal((await h.post(a, remove, extra)).status, 409);
  const result = await h.post(reply.revision, remove, extra);
  assert.equal(result.body.cacheWritten, false);
  assert.equal(result.body.committed, true);
  assert.deepEqual(disk().api.channelPriceFeeds, [existing]);
  assert.equal(h.calls.length, 2);
});
test('feed route / fallback target and cap, explicit probe does not register a channel', async () => {
  const h = fixture(undefined, { modelCount: 600, prices: Object.fromEntries(
    Array.from({ length: 600 }, (_, i) => [String(i), { in: i, out: 2 }])) });
  const before = mark(h);
  for (const url of ['', 'https://test.invalid/p']) {
    const r = await h.post(await h.read(), probe, { url });
    assert.equal(r.status, 200);
    assert.equal(h.calls.at(-1).target, url || getConfig().api.baseUrl);
    assert.equal(Object.keys(r.body.prices).length, 500);
    assert.equal(r.body.modelCount, 600);
  }
  assert.equal(mark(h) === before, true);
});
test('feed route / external change between fsync and rename, no side effects', async t => {
  const h = fixture();
  const token = await h.read();
  const text = fs.readFileSync(file, 'utf8') + '\n';
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (name, ...args) => {
    write(name, ...args);
    if (String(name).startsWith(file + '.')) write(file, text);
  });
  try {
    const reply = await h.post(token, channel, existing);
    assert.equal(reply.status, 409);
    assert.ok(fs.readFileSync(file, 'utf8') === text);
    assert.equal(h.calls.length, 0);
    assert.equal(h.audits.length, 0);
  } finally { write(file, text.slice(0, -1)); }
});
for (const patch of [{ api: { channelPriceFeeds: [existing, existing] } },
  { api: { priceRemoteUrl: [] } }, { api: { channelPriceFeeds: 1 } }]) {
  test('feed route / reject malformed or duplicate registration / ' + JSON.stringify(patch), async () => {
    const h = fixture();
    const before = mark(h);
    assert.equal((await h.post(await h.read(), '/api/config', patch)).status, 400);
    assert.equal(mark(h) === before, true);
  });
}

for (const path of [remove, channel, '/api/config', '/api/config/commit']) {
  test('feed route / retirement failure keeps configuration unchanged / ' + path, async t => {
    const h = fixture();
    const cache = file.replace(/config\.json$/, 'channel-prices.json');
    const data = { version: 1, feeds: {
      unit: { url: existing.url, ok: true, prices: { demo: { in: 7, out: 8 } } }
    } };
    fs.writeFileSync(cache, JSON.stringify(data));
    const revision = await h.read(), before = mark(h);
    const rename = fs.renameSync;
    let count = 0;
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === cache) { count++; throw new Error('fixture failure'); }
      return rename(from, to);
    });
    const patch = { api: { channelPriceFeeds: [] } };
    let body = path === channel ? { ...existing, url: 'https://other.invalid/table' }
      : path === remove ? existing : patch;
    if (path.endsWith('/commit')) {
      const draft = { section: 'api', revision, patch };
      const preview = await h.post(revision, '/api/config/preview', draft);
      assert.equal(preview.status, 200);
      assert.equal(count, 0);
      body = { ...draft, revision: preview.body.revision };
    }
    const result = await h.post(revision, path, body);
    assert.equal(result.status, 500);
    assert.equal(result.body.committed === true, false);
    assert.equal(mark(h) === before, true);
    assert.equal(h.calls.length, 0);
    assert.equal(count, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(cache, 'utf8')), data);
  });
}

test('feed route / disk edit during cache revocation cancels config replace', async t => {
  const h = fixture();
  const token = await h.read();
  const cache = file.replace(/config\.json$/, 'channel-prices.json');
  fs.writeFileSync(cache, JSON.stringify({ version: 1, feeds: {} }));
  const old = fs.readFileSync(file, 'utf8');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (to === cache) fs.writeFileSync(file, old + '\n');
  });
  try {
    assert.equal((await h.post(token, remove, existing)).status, 409);
    assert.equal(h.calls.length, 0);
    assert.equal(h.audits.length, 0);
    assert.equal(fs.readFileSync(file, 'utf8') === old + '\n', true);
    assert.deepEqual(getConfig().api.channelPriceFeeds, [existing]);
  } finally { fs.writeFileSync(file, old); }
});
