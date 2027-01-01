// 模拟重启时重新实例化价表模块；每个测试独立写合成数据，所有上游由测试注入。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'price-restart-'));
process.env.QQ_AGENT_DATA_DIR = root;
after(() => fs.rmSync(root, { recursive: true, force: true }));
const { resolveModelPrice, resolveOfficialPrice } = await import('../src/pricing/model-prices.js');
const { getConfig, updateConfig } = await import('../src/core/config.js');
getConfig();

const channelCache = path.join(root, 'channel-prices.json');
const globalCache = path.join(root, 'price-feed-cache.json');
const a = 'https://a.invalid/v1', b = 'https://b.invalid/v1';
const table = n => ({ demo: { in: n, out: 4 } });
const reply = n => ({ ok: true, json: async () => ({ prices: table(n), aliases: { ['synthetic-key-' + n]: 'demo' } }) });
const fail = { ok: false, status: 500 };
const price = vendor => resolveModelPrice('demo', { api: { useOfficialPrice: true } }, null, { vendor }).in;
const day = 86400000;
const write = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
const read = file => JSON.parse(fs.readFileSync(file));
const entries = (...vendors) => vendors.map(vendor => ({ vendor, url: a }));

function pause() {
  const { promise, resolve } = Promise.withResolvers();
  const calls = [];
  return { calls, resolve, fetchImpl(url, { signal }) { calls.push({ url, signal }); return promise; } };
}

test('启动兼容可确认的旧来源，丢弃不匹配或来源不明的旧表，保留已标明来源的回退表', async () => {
  const module = await import('../src/pricing/channel-prices.js?restore');
  const row = { prices: table(1), url: a, ok: true, fetchedAt: Date.now() };
  write(channelCache, { version: 1, feeds: {
    matching: row,
    mismatched: { ...row, url: b },
    unknown: { ...row, ok: false },
    malformed: { ...row, prices: { demo: { in: 2, out: 4, billing: { toString: null } } } },
    fallback: { ...row, ok: false, sourceTarget: b, sourceUrl: b + '/api/pricing' },
    hit: { ...row, sourceTarget: a, sourceUrl: a + '/api/pricing' }
  } });
  const slow = pause();
  const cfg = entries('matching', 'mismatched', 'unknown', 'malformed', 'fallback', 'hit');
  module.initChannelPrices(cfg, slow);
  module.initChannelPrices(cfg);
  assert.equal(slow.calls.length, 4);
  assert.equal(price('hit'), 1);
  assert.equal(price('matching'), 1);
  assert.notEqual(price('mismatched'), 1);
  assert.notEqual(price('unknown'), 1);
  assert.notEqual(price('malformed'), 2);
  assert.equal(price('fallback'), 1);
  assert.equal(module.channelPriceStatus().find(row => row.vendor === 'fallback').sourceStale, true);
  slow.resolve(reply(3));
  await tick();
  assert.equal(price('fallback'), 3);
  assert.equal(price('unknown'), 3);
  assert.equal(price('malformed'), 3);
  assert.equal(price('mismatched'), 3);
  assert.equal(price('matching'), 1);
  assert.equal(price('hit'), 1);
});

test('普通配置移除、重启与同名重建，删除记录阻止自动探测，重建不继承老表', async () => {
  const vendor = 'deleted';
  const first = await import('../src/pricing/channel-prices.js?remove');
  write(channelCache, { version: 1, feeds: { [vendor]: { url: a, ok: true, fetchedAt: Date.now(), prices: table(3) } } });
  first.initChannelPrices(entries(vendor), { fetchImpl: async () => fail });
  assert.equal(price(vendor), 3);
  first.invalidateChannelPrices([]);
  assert.notEqual(price(vendor), 3);
  assert.ok(read(channelCache).removedAt[vendor]);
  assert.equal(read(channelCache).feeds[vendor], undefined);
  const next = await import('../src/pricing/channel-prices.js?readd');
  const slow = pause();
  next.initChannelPrices([], slow);
  const result = await next.maybeAutoProbeChannel({ vendor, baseUrl: a });
  assert.equal(result.reason, 'removed');
  assert.equal(slow.calls.length, 0);
  next.initChannelPrices(entries(vendor));
  assert.notEqual(price(vendor), 3);
  assert.equal(slow.calls.length, 1);
  slow.resolve(reply(4));
  await tick();
  assert.equal(price(vendor), 4);
  assert.equal(read(channelCache).removedAt[vendor], undefined);
});

test('自动登记写配置只替换一次且保留其他渠道，写入后读取相同的实际命中地址', async t => {
  const module = await import('../src/pricing/channel-prices.js?auto');
  const vendor = 'a.invalid';
  const original = [{ vendor: 'keep', url: b }];
  updateConfig({ api: { baseUrl: a, provider: 'none', channelPriceFeeds: original } });
  const renamed = t.mock.method(fs, 'renameSync');
  let queued = 0;
  const options = {
    getConfig, updateConfig, current: () => true, fetchImpl: async () => reply(6),
    serialize: fn => () => { queued++; return fn(); }
  };
  const result = await module.maybeAutoProbeChannel({ vendor, baseUrl: a, options });
  assert.equal(result.ok, true);
  assert.equal(result.cacheWritten, true);
  assert.equal(queued, 1);
  assert.equal(price(vendor), 6);
  assert.equal(renamed.mock.calls.filter(c => path.basename(c.arguments[1]) === 'config.json').length, 1);
  assert.deepEqual(getConfig().api.channelPriceFeeds, [...original, { vendor, url: 'https://a.invalid/api/pricing', auto: true }]);
  assert.equal(read(channelCache).feeds[vendor].sourceUrl, getConfig().api.channelPriceFeeds[1].url);
  updateConfig({ api: { channelPriceFeeds: [] } });
});

test('合法探测失败仍跨重启限频 24 小时，入口已失效的探测不记时间', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 3, 1) });
  const vendor = 'b.invalid';
  const run = (mod, valid) => mod.maybeAutoProbeChannel({
    vendor, baseUrl: b,
    options: {
      current: () => valid, getConfig: () => ({ api: { baseUrl: b, channelPriceFeeds: [] } }),
      updateConfig: () => { throw new Error('synthetic failure'); }, fetchImpl: async () => reply(9)
    }
  });
  write(channelCache, { version: 1, feeds: {} });
  const first = await import('../src/pricing/channel-prices.js?clock1');
  first.initChannelPrices([]);
  assert.equal((await run(first, false)).probed, false);
  assert.equal(read(channelCache).autoProbeAt, undefined);
  assert.equal((await run(first, true)).ok, false);
  assert.equal(read(channelCache).autoProbeAt[vendor], Date.now());
  const next = await import('../src/pricing/channel-prices.js?clock2');
  next.initChannelPrices([]);
  t.mock.timers.tick(day - 1);
  assert.equal((await run(next, true)).reason, 'recent');
  t.mock.timers.tick(1);
  assert.equal((await run(next, true)).probed, true);
  assert.equal(read(channelCache).autoProbeAt[vendor], Date.now());
  assert.notEqual(price(vendor), 9);
});

test('缓存替换失败分别报告，继续使用内存新表，重载不恢复删除前的旧表', async t => {
  const channels = await import('../src/pricing/channel-prices.js?disk');
  const feed = await import('../src/pricing/price-feed.js?disk');
  const vendor = 'disk';
  const cfg = entries(vendor);
  write(channelCache, { version: 1, feeds: { [vendor]: { url: a, ok: true, fetchedAt: Date.now(), prices: table(2) } } });
  channels.initChannelPrices(cfg, { fetchImpl: async () => fail });
  assert.equal((await feed.refreshPriceFeed(a, { fetchImpl: async () => reply(2) })).cacheWritten, true);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (src, dest) => {
    if (dest === channelCache || dest === globalCache) throw new Error('mock read-only cache');
    return rename(src, dest);
  });
  const options = { fetchImpl: async () => reply(5), receipt: true };
  const result = await channels.refreshChannelFeed(vendor, a, options);
  const global = await feed.refreshPriceFeed(a, options);
  for (const receipt of [result, global]) {
    assert.equal(receipt.ok, true);
    assert.equal(receipt.cacheWritten, false);
    assert.equal(receipt.superseded, false);
  }
  channels.initChannelPrices(cfg);
  assert.equal(price(vendor), 5);
  assert.equal(resolveOfficialPrice('demo').in, 5);
  assert.equal(read(channelCache).feeds[vendor].prices.demo.in, 2);
  assert.equal(read(globalCache).prices.demo.in, 2);
  assert.equal(channels.removeChannelFeed(vendor, { receipt: true }).cacheWritten, false);
  channels.initChannelPrices(cfg);
  assert.notEqual(price(vendor), 2);
  await tick();
  assert.notEqual(price(vendor), 2);
  assert.equal(fs.readdirSync(root).some(name => name.endsWith('.tmp')), false);
  feed.initPriceFeed('off');
});

test('全局换址再换回不复用已作废任务，只有末次响应可以写缓存和别名', async t => {
  const feed = await import('../src/pricing/price-feed.js?aba');
  const first = pause(), skipped = pause(), final = pause();
  const writes = t.mock.method(fs, 'renameSync');
  const old = feed.refreshPriceFeed(a, first);
  const middle = feed.refreshPriceFeed(b, skipped);
  const latest = feed.refreshPriceFeed(a, final);
  const duplicate = feed.refreshPriceFeed(a, final);
  first.resolve(reply(2));
  skipped.resolve(reply(3));
  final.resolve(reply(4));
  const [before, between, last, shared] = await Promise.all([old, middle, latest, duplicate]);
  assert.equal(first.calls[0].signal.aborted, true);
  assert.equal(skipped.calls.length, 0);
  assert.equal(final.calls.length, 1);
  assert.equal(before.superseded, true);
  assert.equal(between.superseded, true);
  assert.equal(last.cacheWritten, true);
  assert.deepEqual(last, shared);
  assert.equal(writes.mock.callCount(), 1);
  assert.equal(resolveOfficialPrice('synthetic-key-2'), null);
  assert.equal(resolveOfficialPrice('synthetic-key-3'), null);
  assert.equal(resolveOfficialPrice('synthetic-key-4').in, 4);
  for (const value of ['none', 'off', false, 'false', 0, '0', 'disabled', ' OFF ']) {
    feed.initPriceFeed(value);
    assert.equal(feed.priceFeedStatus().enabled, false);
    assert.equal(resolveOfficialPrice('synthetic-key-4'), null);
    assert.equal(read(globalCache).prices.demo.in, 4);
  }
  feed.initPriceFeed(b, { fetchImpl: async () => fail });
  assert.equal(resolveOfficialPrice('synthetic-key-4'), null);
  await tick();
  assert.equal(feed.priceFeedStatus().source, 'builtin');
  feed.initPriceFeed('none');
});

test('启动信号和网络策略覆盖在途与重载后的任务，停机后不再发起定时刷新', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.UTC(2026, 4, 1) });
  const feed = await import('../src/pricing/price-feed.js?stop');
  const channels = await import('../src/pricing/channel-prices.js?stop');
  const vendor = 'stopping';
  const cfg = entries(vendor);
  const stop = new AbortController();
  const slow = pause();
  write(channelCache, { version: 1, feeds: {} });
  const startup = { ...slow, signal: stop.signal, allowPrivate: true };
  feed.initPriceFeed(a, startup);
  channels.initChannelPrices(cfg, startup);
  assert.equal(slow.calls.length, 2);
  feed.invalidatePriceFeed(a, { allowPrivate: false });
  channels.invalidateChannelPrices(cfg, { allowPrivate: false });
  assert.ok(slow.calls.every(c => c.signal.aborted));
  feed.initPriceFeed(a);
  channels.initChannelPrices(cfg);
  slow.resolve(reply(11));
  await tick();
  assert.equal(slow.calls.length, 4);
  assert.equal(price(vendor), 11);
  assert.equal(resolveOfficialPrice('synthetic-key-11').in, 11);
  t.mock.timers.tick(day);
  await tick();
  assert.equal(slow.calls.length, 5);
  const pending = pause();
  const readback = feed.refreshPriceFeed(a, pending);
  const fresh = channels.refreshChannelFeed(vendor, a, { ...pending, receipt: true });
  const snapshot = feed.priceFeedStatus();
  const writes = t.mock.method(fs, 'renameSync');
  stop.abort();
  pending.resolve(reply(12));
  assert.equal((await readback).superseded, true);
  assert.equal((await fresh).superseded, true);
  assert.ok(pending.calls.every(c => c.signal.aborted));
  t.mock.timers.tick(2 * day);
  await tick();
  assert.equal(writes.mock.callCount(), 0);
  assert.equal(slow.calls.length, 5);
  assert.deepEqual(feed.priceFeedStatus(), snapshot);
  assert.equal(price(vendor), 11);
});

test('配置读失败临时回退空渠道，不丢盘上有效价，不在恢复前注入', async () => {
  const module = await import('../src/pricing/channel-prices.js?empty-start');
  const vendor = 'empty-start';
  const original = { version: 1, feeds: {
    [vendor]: { url: a, ok: true, fetchedAt: Date.now(), prices: table(13) }
  } };
  write(channelCache, original);
  const slow = pause();
  module.initChannelPrices([], slow);
  assert.notEqual(price(vendor), 13);
  assert.deepEqual(read(channelCache), original);
  module.initChannelPrices(entries(vendor));
  assert.equal(price(vendor), 13);
  assert.equal(slow.calls.length, 0);
  assert.deepEqual(read(channelCache), original);
});

test('一次缓存读错后仍须读回删除和限频记录，禁止以空表自动登记', async t => {
  const module = await import('../src/pricing/channel-prices.js?EIO');
  const vendor = 'b.invalid';
  const original = { version: 1, feeds: {}, removedAt: { [vendor]: Date.now() }, autoProbeAt: { other: Date.now() } };
  write(channelCache, original);
  const readFile = fs.readFileSync;
  let failed = false;
  t.mock.method(fs, 'readFileSync', (name, ...args) => {
    if (!failed && name === channelCache) {
      failed = true;
      throw Object.assign(new Error('offline'), { code: 'EIO' });
    }
    return readFile(name, ...args);
  });
  module.initChannelPrices([]);
  let sent = 0;
  const result = await module.maybeAutoProbeChannel({ vendor, baseUrl: b, options: {
    getConfig: () => ({ api: { baseUrl: b, channelPriceFeeds: [] } }),
    fetchImpl: async () => { sent++; return reply(17); },
    updateConfig: () => { throw new Error('unexpected update'); }
  } });
  assert.equal(failed, true);
  assert.equal(result.reason, 'removed');
  assert.equal(sent, 0);
  assert.deepEqual(read(channelCache), original);
});

test('损坏缓存不能当空缓存，修复后可重试', async () => {
  const module = await import('../src/pricing/channel-prices.js?unreadable');
  const vendor = 'broken-cache';
  let sent = 0;
  const options = { receipt: true, fetchImpl: async () => { sent++; return reply(17); } };
  for (const text of ['{', '{"version":2,"feeds":{}}', '{"version":1,"feeds":{},"removedAt":[]}']) {
    fs.writeFileSync(channelCache, text);
    module.initChannelPrices(entries(vendor), options);
    const receipt = await module.refreshChannelFeed(vendor, a, options);
    assert.equal(receipt.cacheWritten, false);
    assert.equal(sent, 0);
    assert.equal(fs.readFileSync(channelCache, 'utf8'), text);
  }
  write(channelCache, { version: 1, feeds: {} });
  module.initChannelPrices(entries(vendor), options);
  await tick();
  assert.equal(sent, 1);
  assert.equal(price(vendor), 17);
});

test('先撤销盘上旧价再删除配置，缓存替换失败则保护配置，重建后首拉未完成冷启不吃旧价', async t => {
  const vendor = 'recreated-channel';
  const cfg = entries(vendor);
  const save = rows => updateConfig({ api: { channelPriceFeeds: rows } }, { protectedWrite: true });
  save(cfg);
  const original = { version: 1, feeds: {
    [vendor]: { url: a, ok: true, prices: table(18), fetchedAt: Date.now() }
  } };
  write(channelCache, original);
  const first = await import('../src/pricing/channel-prices.js?before-retirement');
  first.initChannelPrices(cfg, { fetchImpl: async () => fail });
  assert.equal(price(vendor), 18);
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === channelCache) throw new Error('synthetic cache write failed');
    return rename(from, to);
  });
  const config = path.join(root, 'config.json');
  const before = read(config);
  assert.throws(() => save([]), /synthetic cache write failed/);
  assert.deepEqual(read(config), before);
  assert.deepEqual(read(channelCache), original);
  assert.equal(price(vendor), 18);
  mock.mock.restore();
  save([]);
  assert.ok(read(channelCache).removedAt[vendor]);
  assert.equal(read(channelCache).feeds[vendor], undefined);
  first.removeChannelFeed(vendor);
  save(cfg);
  const slow = pause();
  first.initChannelPrices(cfg, slow);
  assert.equal(slow.calls.length, 1);
  const boot = await import('../src/pricing/channel-prices.js?after-retirement');
  const fresh = pause();
  boot.initChannelPrices(getConfig().api.channelPriceFeeds, fresh);
  assert.equal(fresh.calls.length, 1);
  assert.notEqual(price(vendor), 18);
  fresh.resolve(reply(19));
  await tick();
  assert.equal(price(vendor), 19);
  assert.equal(read(channelCache).feeds[vendor].prices.demo.in, 19);
  assert.equal(read(channelCache).removedAt[vendor], undefined);
  save([]);
});
