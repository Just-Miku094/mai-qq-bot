import assert from 'node:assert/strict';
import dns from 'node:dns';
import { getEventListeners, once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { setImmediate as nextTick } from 'node:timers/promises';
import { closeServer, rmDirBestEffort } from './helpers/cleanup.mjs';

const dir = mkdtempSync(join(tmpdir(), 'media-fetch-'));
process.env.QQ_AGENT_DATA_DIR = dir;
after(() => rmDirBestEffort(dir));

// safe-fetch 在模块加载时保留 lookup。所有域名均由本地桩解析，无需外部 DNS。
const local = [{ address: '127.0.0.1', family: 4 }];
const original = dns.promises.lookup;
let lookup;
dns.promises.lookup = (...args) => lookup(...args);
const { safeFetchBinary, validateImageUrl } = await import('../src/llm/safe-fetch.js')
  .finally(() => { dns.promises.lookup = original; });
const url = new URL('http://127.0.0.1/image');
url.hostname = 'media.test';

async function serve(t, handle) {
  const server = http.createServer(handle);
  t.after(() => closeServer(server));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

test('已取消的图片校验和二进制下载都不进入解析', async t => {
  const reason = new Error('recalled');
  const signal = AbortSignal.abort(reason);
  lookup = t.mock.fn(async () => local);
  await assert.rejects(validateImageUrl(url, { signal }), e => e === reason);
  await assert.rejects(safeFetchBinary(url, 50, signal), e => e === reason);
  assert.equal(lookup.mock.callCount(), 0);
});

for (const stage of ['校验', '下载', '跳转']) {
  test(stage + '等待解析时取消应立即结束，迟到的结果不能继续发请求', { timeout: 4000 }, async t => {
    const ctrl = new AbortController();
    const { signal } = ctrl;
    const reason = new Error('withdrawn');
    const started = Promise.withResolvers();
    const late = Promise.withResolvers();
    lookup = t.mock.fn(() => {
      started.resolve();
      return late.promise;
    });
    let requests = 0;
    const base = await serve(t, (req, res) => {
      requests++;
      if (req.url === '/redirect') res.writeHead(302, { location: String(target) });
      res.end('1');
    });
    const target = new URL('/image', base);
    target.hostname = url.hostname;
    const source = stage === '跳转' ? base + '/redirect' : target;
    const run = stage === '校验'
      ? validateImageUrl(target, { signal })
      : safeFetchBinary(source, 50, signal, { allowPrivate: true });
    let seen;
    const observed = run.then(() => { seen = 'completed'; }, error => { seen = error; });
    await started.promise;
    ctrl.abort(reason);
    await nextTick();
    const early = seen;
    late.resolve(local);
    await observed;
    await nextTick();
    assert.equal(early, reason);
    assert.equal(lookup.mock.callCount(), 1);
    assert.equal(requests, stage === '跳转' ? 1 : 0);
    assert.equal(getEventListeners(signal, 'abort').length, 0);
  });
}

test('读取媒体中途取消会关闭连接，保留调用方给出的取消原因', { timeout: 4000 }, async t => {
  const ctrl = new AbortController();
  const reason = new Error('stop reading');
  const closed = Promise.withResolvers();
  const base = await serve(t, (_, res) => {
    res.once('close', closed.resolve);
    res.write('partial', () => setImmediate(() => ctrl.abort(reason)));
  });
  await assert.rejects(safeFetchBinary(base, 50, ctrl.signal, { allowPrivate: true }), e => e === reason);
  await closed.promise;
  assert.equal(getEventListeners(ctrl.signal, 'abort').length, 0);
});

test('同一个信号正常下载和解析失败后均不残留监听器', async t => {
  const { signal } = new AbortController();
  const base = await serve(t, (_, res) => res.end('ok'));
  const target = new URL(base);
  target.hostname = url.hostname;
  lookup = async () => local;
  const result = await safeFetchBinary(target, 2, signal, { allowPrivate: true });
  assert.equal(result.buffer.toString(), 'ok');
  await nextTick();
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  lookup = async () => { throw new Error('offline'); };
  await assert.rejects(validateImageUrl(target, { signal }), /域名解析失败.*offline/);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
});
