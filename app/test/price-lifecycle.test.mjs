// 只在独占数据目录里用可暂停的假上游，故意让旧请求忽略取消并晚到。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'price-cycles-'));
process.env.QQ_AGENT_DATA_DIR = root;
after(() => fs.rmSync(root, { recursive: true, force: true }));
const feed = await import('../src/pricing/price-feed.js');
const channel = await import('../src/pricing/channel-prices.js');
const { probeChannelPrices } = await import('../src/pricing/price-probe.js');
const { resolveModelPrice, resolveOfficialPrice } = await import('../src/pricing/model-prices.js');
const { getConfig, updateConfig } = await import('../src/core/config.js');
getConfig();
const a = 'https://one.invalid/v1', b = 'https://two.invalid/v1';
const cache = path.join(root, 'price-feed-cache.json');
const channels = path.join(root, 'channel-prices.json');
const table = n => ({ prices: { demo: { in: n, out: 3 } }, aliases: { ['alias-' + n]: 'demo' } });
const response = data => ({ ok: true, json: async () => data });
const good = n => async () => response(table(n));
const fail = async () => ({ ok: false, status: 503 });
const price = vendor => resolveModelPrice('demo', { api: { useOfficialPrice: true } }, null, { vendor }).in;

function delay() {
  const { promise, resolve, reject } = Promise.withResolvers();
  const calls = [];
  function fetchImpl(url, { signal }) {
    calls.push({ url, signal });
    return promise;
  }
  return { calls, fetchImpl, resolve, reject };
}

function replacements(t, file) {
  let count = 0;
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (src, dest) => {
    rename(src, dest);
    if (dest === file) count++;
  });
  return () => count;
}

for (const late of ['success', 'failure', 'timeout']) {
  test('同址刷新逆序完成，旧响应不改状态、不写缓存、不续发 ' + late, async t => {
    const writes = replacements(t, channels);
    const vendor = 'same-' + late;
    const slow = delay();
    const old = channel.refreshChannelFeed(vendor, a, { ...slow, receipt: true });
    await channel.refreshChannelFeed(vendor, a, { fetchImpl: good(7) });
    const before = channel.channelPriceStatus();
    if (late === 'timeout') slow.reject(new DOMException('timeout', 'TimeoutError'));
    else slow.resolve(late === 'success' ? response(table(2)) : await fail());
    const stale = await old;
    assert.equal(slow.calls.length, 1);
    assert.equal(writes(), 1);
    assert.deepEqual(channel.channelPriceStatus(), before);
    assert.equal(price(vendor), 7);
    assert.equal(stale.superseded, true);
    assert.equal(stale.cacheWritten, null);
    assert.equal(slow.calls[0].signal.aborted, true);
  });
}

test('同名同址删后重建，旧任务不能覆盖新价或清除后续墓碑', async t => {
  const vendor = 'rebuilt';
  const install = items => updateConfig({ api: { channelPriceFeeds: items } });
  const entry = [{ vendor, url: a }];
  install(entry);
  const writes = replacements(t, channels);
  const slow = delay();
  const old = channel.refreshChannelFeed(vendor, a, slow);
  install([]);
  channel.removeChannelFeed(vendor);
  install(entry);
  await channel.refreshChannelFeed(vendor, a, { fetchImpl: good(4) });
  slow.resolve(response(table(9)));
  await old;
  assert.equal(price(vendor), 4);
  assert.equal(writes(), 2);
  const last = delay();
  const pending = channel.refreshChannelFeed(vendor, a, last);
  install([]);
  const receipt = channel.removeChannelFeed(vendor, { receipt: true });
  last.resolve(response(table(10)));
  await pending;
  assert.equal(receipt.cacheWritten, true);
  assert.ok(JSON.parse(fs.readFileSync(channels)).removedAt[vendor]);
  assert.equal(writes(), 3);
});

test('换址再换回只撤销本渠道，独立渠道继续生效', async () => {
  const vendor = 'changed';
  const other = 'independent';
  const entries = url => [{ vendor, url }, { vendor: other, url: b }];
  const install = url => channel.invalidateChannelPrices?.(entries(url));
  install(a);
  const slow = delay(), parallel = delay();
  const old = channel.refreshChannelFeed(vendor, a, slow);
  const valid = channel.refreshChannelFeed(other, b, parallel);
  install(b);
  install(a);
  parallel.resolve(response(table(17)));
  await valid;
  slow.resolve(response(table(10)));
  await old;
  assert.equal(price(other), 17);
  assert.notEqual(price(vendor), 10);
  assert.equal(slow.calls[0].signal.aborted, true);
  assert.equal(parallel.calls[0].signal.aborted, false);
});

test('登记地址、实际命中地址、生效来源分别保留，换址失败保留旧表', async () => {
  const vendor = 'fallback';
  const fetchImpl = url => url.endsWith('/api/pricing') ? good(8)() : fail();
  await channel.refreshChannelFeed(vendor, a, { fetchImpl });
  const current = () => channel.channelPriceStatus().find(row => row.vendor === vendor);
  assert.equal(current().url, a);
  assert.equal(current().sourceUrl, 'https://one.invalid/api/pricing');
  assert.equal(current().sourceStale, false);
  const failed = await channel.refreshChannelFeed(vendor, b, { fetchImpl: fail, receipt: true });
  assert.equal(failed.ok, false);
  assert.equal(failed.cacheWritten, true);
  assert.equal(current().url, b);
  assert.equal(current().sourceTarget, a);
  assert.equal(current().sourceStale, true);
  assert.equal(price(vendor), 8);
});

for (const mode of ['manual', 'failed-write', 'policy', 'base', 'vendor', 'stop', 'queued']) {
  test('自动探测不覆盖手工登记，登记失败或依据失效不启用 ' + mode, async t => {
    const writes = replacements(t, channels);
    const vendor = 'auto-' + mode;
    const cfg = { api: { baseUrl: a, provider: 'x', channelPriceFeeds: [] },
      providers: [{ id: 'x', displayName: vendor }], security: {} };
    const slow = delay();
    const stop = new AbortController();
    let attempts = 0, current = true;
    const options = { ...slow, getConfig: () => cfg, current: () => current, signal: stop.signal,
      serialize: fn => () => { if (mode === 'queued') current = false; return fn(); },
      updateConfig: () => { attempts++; throw new Error('synthetic'); } };
    const run = () => channel.maybeAutoProbeChannel({ vendor, baseUrl: a, options });
    const old = run();
    assert.equal(slow.calls.length, 1);
    if (mode === 'manual') cfg.api.channelPriceFeeds.push({ vendor, url: b });
    if (mode === 'base') cfg.api.baseUrl = b;
    if (mode === 'policy') cfg.security.allowPrivatePriceHosts = true;
    if (mode === 'vendor') cfg.providers[0].displayName = 'another';
    if (mode === 'stop') stop.abort();
    slow.resolve(response(table(8)));
    const result = await old;
    assert.notEqual(price(vendor), 8);
    assert.equal(result.ok, false);
    assert.equal(attempts, mode === 'failed-write' ? 1 : 0);
    assert.equal(writes(), 1, '只保留合法启动时的限频记录');
    if (mode === 'failed-write') assert.equal((await run()).reason, 'recent');
  });
}

for (const payload of [null, { data: [{ model_name: 'demo', model_ratio: 2 }] }, table(7)]) {
  test('探测过期不续发候选地址或汇率请求，也不返回可写行 ' + JSON.stringify(Object.keys(payload || {})), async () => {
    let current = true;
    const slow = delay();
    const old = probeChannelPrices({ url: a, ...slow, current: () => current });
    current = false;
    slow.resolve(payload ? response(payload) : await fail());
    const result = await old;
    assert.equal(slow.calls.length, 1);
    assert.equal(result.ok, false);
    assert.deepEqual(result.prices, {});
    assert.equal(result.superseded, true);
  });
}

test('全局关闭后旧成功不能恢复别名或覆盖旧缓存，重开同址只使用匹配缓存', async t => {
  await feed.refreshPriceFeed(a, { fetchImpl: good(2) });
  const writes = replacements(t, cache);
  const slow = delay();
  const old = feed.refreshPriceFeed(a, slow);
  feed.initPriceFeed('off');
  const before = feed.priceFeedStatus();
  slow.resolve(response(table(6)));
  const receipt = await old;
  assert.deepEqual(feed.priceFeedStatus(), before);
  assert.equal(resolveOfficialPrice('alias-6'), null);
  assert.equal(resolveOfficialPrice('demo'), null);
  assert.equal(writes(), 0);
  assert.equal(receipt.superseded, true);
  assert.equal(receipt.cacheWritten, null);
  assert.equal(before.aliasCount, 0);
  assert.equal(before.count, 0);
  const fresh = delay();
  feed.initPriceFeed(a, fresh);
  assert.equal(resolveOfficialPrice('alias-2').in, 2);
  const again = feed.refreshPriceFeed(a, fresh);
  fresh.resolve(response(table(4)));
  await again;
  assert.equal(fresh.calls.length, 1);
  assert.equal(resolveOfficialPrice('alias-4').in, 4);
  assert.equal(writes(), 1);
  feed.initPriceFeed('none');
});

test('全局关闭作废在途和排队项，失败后不访问默认备用地址', async t => {
  const writes = replacements(t, cache);
  const slow = delay();
  const pending = feed.refreshPriceFeed('', slow);
  const queued = delay();
  const next = feed.refreshPriceFeed(a, queued);
  feed.initPriceFeed('0');
  queued.resolve(response(table(6)));
  slow.resolve(await fail());
  const results = await Promise.all([pending, next]);
  assert.equal(slow.calls.length, 1);
  assert.equal(queued.calls.length, 0);
  assert.equal(writes(), 0);
  assert.ok(results.every(r => r.superseded));
  assert.equal(feed.priceFeedStatus().enabled, false);
});
