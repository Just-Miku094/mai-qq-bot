import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setup, disk, updateConfig } from './helpers/pricing-device.mjs';
const api = (await import('../ui/core/api.js')).api;
const web = { origin: 'https://local.invalid', 'x-config-device-client': 'mounted-v1' };
const headers = { ...web, 'x-config-operation': 'prices' };
const change = { modelPrices: { fixture: { __replace__: { in: 0, out: 0 } } } };
for (const [i, patch] of [
  change, { modelPrices: { __replace__: {} } }, { modelPrices: null }, { costMode: 'subscription' },
  { costGuideDismissed: true }, { costMultiplier: 0 }, { costMonthlyFee: 1 },
  { priceCachedPerM: 1 }, { priceInputPerM: 0 }, { priceOutputPerM: 1 }, { fallbackToCurrentModel: false },
  { useOfficialPrice: true }, { __replace__: change }, null
].entries()) {
  test('tariffs / old clients cannot submit ' + i, async () => {
    const h = setup();
    const token = await h.read();
    const mark = h.mark();
    for (const [rev, hdr] of [[undefined, {}], [token, web]]) {
      const result = await h.call(rev, 'POST', '/api/config?force=1', { api: patch, ui: { enabled: true } }, hdr);
      assert.equal(result.status, 409);
      assert.equal(result.body.code, 'CONFIG_STALE');
      assert.ok(JSON.stringify(mark) === JSON.stringify(h.mark()));
    }
  });
}
for (const map of [1, [], null, { __replace__: null }, { bad: null }, { bad: { in: -1 } }, { bad: { __replace__: [] } }]) {
  test('tariffs / malformed map ' + JSON.stringify(map), async () => {
    const h = setup();
    const before = h.mark();
    const result = await h.call(await h.read(), 'POST', '/api/config', { api: { modelPrices: map } }, headers);
    assert.equal(result.status, 400);
    assert.ok(JSON.stringify(before) === JSON.stringify(h.mark()));
  });
}
test('tariffs / queue ownership, edit during upload and conditional reads', async () => {
  const h = setup();
  const a = await h.read(), b = await h.read();
  const send = patch => h.call(a, 'POST', '/api/config', patch, headers);
  const payload = Promise.withResolvers();
  const late = send(payload.promise);
  const receipt = await h.call(b, 'POST', '/api/config', { api: change }, headers);
  assert.equal(receipt.status, 200);
  assert.ok(receipt.revision);
  const mark = h.mark();
  payload.resolve({ api: { costMultiplier: 1 } });
  assert.equal((await late).status, 409);
  for (const route of ['/api/model-prices', '/api/channel-prices']) {
    assert.equal((await h.call(a, 'GET', route)).status, 409);
    assert.ok((await h.call(receipt.revision, 'GET', route)).revision);
    assert.equal((await h.call(undefined, 'GET', route)).status, 200);
  }
  assert.ok(JSON.stringify(mark) === JSON.stringify(h.mark()));
  assert.deepEqual(disk().api.modelPrices.fixture, { in: 0, out: 0 });
});

for (const mode of ['normal', 'late', 'malformed', 'unsigned', 'missing', 'changed', 'network']) {
  test('tariffs / signed receipt and independent price read / ' + mode, async t => {
    const h = setup();
    let writes = 0, reads = 0;
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      const write = options.method === 'POST';
      if (write) writes++;
      else if (url === '/api/config') reads++;
      const reply = await h.call(options.headers['x-config-revision'], options.method || 'GET', url,
        write ? JSON.parse(options.body) : undefined, { ...web, ...options.headers });
      if (write) {
        if (mode === 'late') updateConfig({ api: { costMultiplier: 2 } });
        if (mode === 'malformed') reply.body.ok = false;
        if (mode === 'missing') delete reply.body.config;
        if (mode === 'unsigned') delete reply.revision;
        if (mode === 'changed') reply.body.config.api.costMultiplier = 42;
        if (mode === 'network') throw new Error('offline');
      }
      return Response.json(reply.body, { status: reply.status, headers: {
        'x-config-protection': 'scoped-v1', 'x-config-device': reply.device || '',
        'x-config-revision': reply.revision || ''
      } });
    });
    const first = await api('/api/config');
    const saving = api.saveScoped(first, 'prices', { api: change });
    if (mode === 'normal') {
      const next = await saving;
      const data = await api.readPrices(next);
      assert.ok(api.pricesMatch(next, data));
      assert.ok(!api.pricesMatch(first, data));
      await assert.rejects(api.readPrices(first), { status: 409 });
    } else await assert.rejects(saving);
    assert.equal(writes, 1);
    assert.equal(reads, 2);
  });
}
