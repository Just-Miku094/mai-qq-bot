// 价目类 URL 的 SSRF 防线（2026-10-31 复审 P2）：
// 生产路径默认走 safe-fetch，127.0.0.1/RFC1918 一律拒绝；管理员显式
// security.allowPrivatePriceHosts=true（或调用参数 allowPrivate）才放行内网 one-api。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import dns from 'node:dns';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-pricing-ssrf-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.on('exit', () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 忽略 */ } });

// safe-fetch 在模块加载时就固定了解析器。假解析只在本进程有效，绝不访问外部 DNS。
let onLookup = () => {};
const savedLookup = dns.promises.lookup;
dns.promises.lookup = async hostname => {
  assert.equal(hostname, 'probe.invalid');
  onLookup();
  return [{ address: '127.0.0.1', family: 4 }];
};
const { probeChannelPrices } = await import('../src/pricing/price-probe.js');
dns.promises.lookup = savedLookup;
const { refreshChannelFeed } = await import('../src/pricing/channel-prices.js');
const { refreshPriceFeed } = await import('../src/pricing/price-feed.js');
const { updateConfig, getConfig } = await import('../src/core/config.js');

function startServer(payload) {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      server,
      url: `http://127.0.0.1:${server.address().port}`
    }));
  });
}

const TABLE = { prices: { 'ssrf-model': { in: 1.5, out: 2.5, cached: 0.1 } } };

test('价格探测默认拒绝内网地址；显式 allowPrivate 才放行', async (t) => {
  const { server, url } = await startServer(TABLE);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const denied = await probeChannelPrices({ url });
  assert.equal(denied.ok, false);
  assert.match(String(denied.error), /禁止访问内网|内网\/本机/);
  assert.ok(denied.tried.length > 0, '失败也要如实记录试过的地址');

  const allowed = await probeChannelPrices({ url, allowPrivate: true });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.prices['ssrf-model']?.in, 1.5);
});

test('渠道价目表默认拒绝内网；allowPrivate 才加载', async (t) => {
  const { server, url } = await startServer(TABLE);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const denied = (await refreshChannelFeed('内网渠道', url)).find((row) => row.vendor === '内网渠道');
  assert.equal(denied.ok, false);
  assert.match(String(denied.error), /禁止访问内网|内网\/本机/);

  const allowed = (await refreshChannelFeed('内网渠道', url, { allowPrivate: true }))
    .find((row) => row.vendor === '内网渠道');
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
});

test('远程价格表默认拒绝内网；allowPrivate 才拉取', async (t) => {
  const { server, url } = await startServer(TABLE);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const denied = await refreshPriceFeed(url);
  assert.equal(denied.ok, false);
  assert.match(String(denied.error), /禁止访问内网|内网\/本机/);

  const allowed = await refreshPriceFeed(url, { allowPrivate: true });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
});


test('security.allowPrivatePriceHosts 配置键真的接线（不是只有 options 参数）', async (t) => {
  const { server, url } = await startServer(TABLE);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const cfg = getConfig();
  updateConfig({ security: { ...cfg.security, allowPrivatePriceHosts: true } });
  try {
    const allowed = await probeChannelPrices({ url });
    assert.equal(allowed.ok, true, JSON.stringify(allowed));
  } finally {
    updateConfig({ security: { ...getConfig().security, allowPrivatePriceHosts: false } });
  }
  const denied = await probeChannelPrices({ url });
  assert.equal(denied.ok, false);
  assert.match(String(denied.error), /禁止访问内网|内网\/本机/);
});

test('价目抓取在首跳 DNS 前、解析后与重定向前均核对原版', async t => {
  let current = false, lookups = 0;
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    if (req.url === '/api/pricing') {
      current = false;
      res.writeHead(302, { location: '/late' }).end();
    } else res.end(JSON.stringify(TABLE));
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const run = () => probeChannelPrices({
    url: 'http://probe.invalid:' + server.address().port,
    allowPrivate: true, current: () => current
  });
  onLookup = () => { if (++lookups === 1) current = false; };
  t.after(() => { onLookup = () => {}; });
  assert.equal((await run()).superseded, true);
  assert.equal(lookups, 0);
  current = true;
  assert.equal((await run()).superseded, true);
  assert.deepEqual(hits, []);
  current = true;
  assert.equal((await run()).superseded, true);
  assert.deepEqual(hits, ['/api/pricing']);
  assert.equal(lookups, 2);
});

test('HTTP/2 不可用后先复核任务，再决定是否允许 HTTP/1 续发', async t => {
  const { default: http2 } = await import('node:http2');
  const { default: https } = await import('node:https');
  let current = true;
  const h2 = t.mock.method(http2, 'connect', () => {
    current = false;
    throw new Error('synthetic transport failure');
  });
  const h1 = t.mock.method(https, 'request', () => { throw new Error('unexpected retry'); });
  const result = await probeChannelPrices({
    url: 'https://127.0.0.1', allowPrivate: true, current: () => current
  });
  assert.equal(h2.mock.callCount(), 1);
  assert.equal(h1.mock.callCount(), 0);
  assert.equal(result.superseded, true);
});

test('停机信号中断未读完的响应体，不再试其他候选地址', { timeout: 5000 }, async t => {
  const ac = new AbortController();
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"prices":', () => ac.abort());
    const timer = setTimeout(() => res.end('{}}'), 100);
    res.on('close', () => clearTimeout(timer));
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const result = await probeChannelPrices({
    url: 'http://127.0.0.1:' + server.address().port, allowPrivate: true, signal: ac.signal
  });
  assert.equal(hits, 1);
  assert.equal(result.superseded, true);
});

test('外层取消信号不取代每个请求的大小上限和超时', async t => {
  const { fetchJsonSafe } = await import('../src/pricing/safe-fetch-json.js');
  const { signal } = new AbortController();
  const { server, url } = await startServer(TABLE);
  t.after(() => new Promise(resolve => server.close(resolve)));
  await assert.rejects(fetchJsonSafe(url, { signal, allowPrivate: true, maxBytes: 8 }), { code: 'BODY_TOO_LARGE' });
  const fetchImpl = async () => {
    await new Promise(resolve => setTimeout(resolve, 30));
    return { ok: true, json: async () => TABLE };
  };
  await assert.rejects(fetchJsonSafe(url, { signal, timeoutMs: 5, fetchImpl }), { name: 'TimeoutError' });
  assert.equal(signal.aborted, false);
});
