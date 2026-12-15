import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fishBudget, requestFishAudio } from '../src/llm/fish-request.js';

const begin = Date.UTC(2026, 10, 2);
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-budget-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = begin;
  const clock = () => now;
  return { dir, clock, at: (offset) => { now = begin + offset; }, gate: fishBudget(dir, clock) };
}

test('本机限额在不同进程间共享，读检查不扣次数，过期租约允许重新调用', t => {
  const { gate, dir, at } = fixture(t);
  assert.ok(gate.peek().ok);
  assert.deepEqual(fs.readdirSync(dir), []);
  const release = gate.start(20000);
  const mod = new URL('../src/llm/fish-request.js', import.meta.url).href;
  const probe = spawnSync(process.execPath, ['--input-type=module', '-e',
    'import {fishBudget} from ' + JSON.stringify(mod) + '; console.log(JSON.stringify(fishBudget(process.argv[1],()=>Number(process.argv[2])).peek()))',
    dir, String(begin)], { encoding: 'utf8' });
  assert.equal(probe.status, 0, probe.stderr);
  assert.deepEqual(JSON.parse(probe.stdout), { ok: false, retryAfterMs: 25000 });
  at(24999);
  assert.throws(() => gate.start(5000), { code: 'FISH_LIMIT' });
  at(25000);
  const releaseNext = gate.start(60000);
  release({ success: true });
  at(60000);
  assert.equal(gate.peek().retryAfterMs, 30000);
  releaseNext({ success: true });
  assert.ok(gate.peek().ok);
});

test('滚动一分钟两次，十分钟六次，失败也计入请求次数，窗口边界恢复', t => {
  const { gate, at, dir, clock } = fixture(t);
  for (const offset of [0, 40000, 60000, 100000, 120000, 160000]) {
    at(offset);
    const second = fishBudget(dir, clock);
    assert.ok(second.peek().ok);
    second.start(10000)({ success: false });
    if (offset === 40000) {
      assert.equal(gate.peek().retryAfterMs, 20000);
      assert.throws(() => gate.start(10000), { code: 'FISH_LIMIT' });
    }
  }
  at(599999);
  assert.equal(gate.peek().retryAfterMs, 1);
  at(600000);
  assert.ok(gate.peek().ok);
  gate.start(5000)({ success: true });
  assert.equal(gate.peek().retryAfterMs, 40000);
});

test('连续 429 从一分钟开始指数退避，尊重更长的秒数及 HTTP 日期，成功后清零', t => {
  const { gate, at } = fixture(t);
  const limit = retryAfter => gate.start(5000)({ throttled: true, retryAfter });
  assert.equal(limit(), 60000);
  at(59999);
  assert.throws(() => gate.start(5000), { code: 'FISH_LIMIT' });
  at(60000);
  assert.equal(limit('10'), 120000);
  at(180000);
  assert.equal(limit('300'), 300000);
  at(480000);
  assert.equal(limit(new Date(begin + 1000000).toUTCString()), 520000);
  at(1000000);
  assert.equal(limit('invalid'), 900000);
  at(1900000);
  gate.start(5000)({ success: true });
  at(1900001);
  assert.equal(limit(), 60000);
});

test('聊天与小屋同时合成只发一次，读完音频之前不释放，缓存里没有台词和密钥', async t => {
  const { dir } = fixture(t);
  let stream;
  let calls = 0;
  const send = () => requestFishAudio({
    dataDir: dir, url: 'https://example.invalid', key: 'secret-test-value', payload: { text: 'just-for-test', format: 'mp3' },
    fetchFn: async () => {
      calls++;
      return new Response(new ReadableStream({ start(c) { stream = c; } }));
    }
  });
  const first = send();
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(send(), { code: 'FISH_LIMIT' });
  assert.equal(calls, 1);
  stream.enqueue(Buffer.from('audio'));
  stream.close();
  assert.equal((await first).buffer.toString(), 'audio');
  assert.ok(fishBudget(dir).peek().ok);
  const bytes = fs.readFileSync(path.join(dir, 'fish-voice.sqlite'));
  assert.equal(bytes.includes('secret-test-value'), false);
  assert.equal(bytes.includes('just-for-test'), false);
});

test('限额存储不可读时保守停用合成，不向外请求', async t => {
  const { dir, gate } = fixture(t);
  fs.writeFileSync(path.join(dir, 'fish-voice.sqlite'), 'unreadable');
  assert.equal(gate.peek().ok, false);
  let called = false;
  await assert.rejects(requestFishAudio({ dataDir: dir, fetchFn: async () => { called = true; } }), { code: 'FISH_LIMIT' });
  assert.equal(called, false);
});
