import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { openDatabase } from '../src/core/sqlite.js';
import { fishRequestStats, requestFishAudio } from '../src/llm/fish-request.js';

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-cancel-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const attempts = [];
  const now = Date.UTC(2026, 11, 1);
  t.mock.method(Date, 'now', () => now);
  function request(fetchFn, options = {}) {
    return requestFishAudio({
      dataDir, url: '/fixture-path', key: 'fixture-key', payload: { text: 'fixture-text', format: 'mp3' },
      fetchFn: async (url, init) => {
        attempts.push(init);
        return fetchFn ? fetchFn(init) : new Response('ok');
      }, ...options
    });
  }
  function read() {
    const db = openDatabase(path.join(dataDir, 'fish-voice.sqlite'), { readOnly: true });
    try { return JSON.parse(db.prepare('SELECT state FROM budget WHERE id=1').get().state); }
    finally { db.close(); }
  }
  return { dataDir, request, attempts, now, read };
}

test('出站前已撤销、已超时、序列化失败或序列化时撤销都不占票', async t => {
  const { dataDir, request, attempts, now } = fixture(t);
  const c = new AbortController();
  const reason = Object.freeze(new Error('fixture-cancel'));
  await assert.rejects(request(null, { deadlineAt: now }), { name: 'TimeoutError' });
  await assert.rejects(request(null, { payload: { invalid: 1n } }), { code: 'FISH_INVALID', requested: false });
  await assert.rejects(request(null, {
    signal: c.signal, payload: { toJSON() { c.abort(reason); return {}; } }
  }), error => error === reason);
  await assert.rejects(request(null, { signal: c.signal }), error => error === reason);
  assert.equal(attempts.length, 0);
  assert.deepEqual(fs.readdirSync(dataDir), []);
});

test('提交后至出站前最后一次检查仍可原票撤销', async t => {
  const { request, attempts, read } = fixture(t);
  const db = openDatabase(':memory:');
  const proto = Object.getPrototypeOf(db);
  db.close();
  const original = proto.exec;
  const ctl = new AbortController();
  t.mock.method(proto, 'exec', function(sql) {
    const result = original.call(this, sql);
    if (sql === 'COMMIT') ctl.abort();
    return result;
  });
  await assert.rejects(request(null, { signal: ctl.signal }), { name: 'AbortError' });
  assert.equal(attempts.length, 0);
  assert.equal(read().lease, 0);
  assert.deepEqual(read().times, []);
});

test('取消正在读的流，释放租约但保留出站记录，窗口内不能发第三次', async t => {
  const { request, attempts, read, now } = fixture(t);
  let cancelled = 0;
  const ctl = new AbortController();
  const pending = request(() => new Response(new ReadableStream({
    start(controller) { controller.enqueue(Uint8Array.of(1)); },
    cancel() { cancelled++; }
  })), { signal: ctl.signal });
  await nextTurn();
  ctl.abort();
  await assert.rejects(pending, e => e === ctl.signal.reason);
  await nextTurn();
  assert.equal(cancelled, 1);
  assert.equal(read().lease, 0);
  assert.deepEqual(read().times, [now]);
  await request();
  await assert.rejects(request(), { code: 'FISH_LIMIT', requested: false, fishReason: 'window' });
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].signal.aborted, true);
  assert.ok(attempts.every(init => init.redirect === 'error'));
});

test('总截止先到时即返回，未确认取消的适配器保留单票，迟到音频丢弃', async t => {
  const { request, attempts, read, now } = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let ack, cancelled = 0;
  const pending = request(() => new Promise(resolve => { ack = resolve; }), { deadlineAt: now + 17 });
  t.mock.timers.tick(17);
  await assert.rejects(pending, { name: 'TimeoutError' });
  assert.equal(attempts[0].signal.aborted, true);
  await assert.rejects(request(), { code: 'FISH_LIMIT', fishReason: 'busy' });
  assert.equal(attempts.length, 1);
  ack(new Response(new ReadableStream({ cancel() { cancelled++; } })));
  await nextTurn();
  assert.equal(cancelled, 1);
  assert.equal(read().lease, 0);
  assert.deepEqual(read().times, [now]);
});

test('即使上层要求更大的包也只能读 4 MiB，声明超限和实读超限均拦截', async t => {
  const { request, attempts } = fixture(t);
  const bytes = 4 * 1024 * 1024 + 1;
  for (const fake of [
    () => new Response('audio', { headers: { 'content-length': String(bytes) } }),
    () => new Response(new Uint8Array(bytes))
  ]) {
    await assert.rejects(request(fake, { maxBytes: Infinity }), { code: 'BODY_TOO_LARGE', requested: true });
  }
  assert.equal(attempts.length, 2);
});

test('上游 429 区别于本地退避，错误与诊断不带供应商响应、地址、台词或密钥', async t => {
  const { request, attempts } = fixture(t);
  const body = 'fixture-upstream';
  await assert.rejects(request(() => new Response(body, { status: 403 })), e =>
    e.code === 'FISH_HTTP' && !e.modelRequest && !String(e).includes(body));
  await assert.rejects(request(() => new Response(body, {
    status: 429, headers: { 'retry-after': '300' }
  })), { code: 'FISH_LIMIT', requested: true, fishReason: 'upstream429', retryAfterMs: 300000 });
  await assert.rejects(request(), { code: 'FISH_LIMIT', requested: false, fishReason: 'backoff' });
  assert.equal(attempts.length, 2);
  const metrics = fishRequestStats();
  const sum = (a, b) => a + b;
  assert.equal(metrics.active, 0);
  assert.equal(metrics.count, metrics.success + Object.values(metrics.failures).reduce(sum, 0));
  assert.equal(metrics.latency.buckets.length, metrics.boundsMs.length + 1);
  assert.equal(metrics.latency.buckets.reduce(sum, 0), metrics.count);
  assert.doesNotMatch(JSON.stringify(metrics), /fixture-/);
  metrics.failures.upstream429 = -1;
  assert.ok(fishRequestStats().failures.upstream429 > 0);
});
