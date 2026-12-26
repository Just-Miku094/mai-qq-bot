import assert from 'node:assert/strict';
import { test } from 'node:test';
import childProcess from 'node:child_process';
import { EventEmitter, getEventListeners } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-convert-test-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

const bytes = Buffer.from('sample');
const reason = new Error('cancel media');

async function fixture(t, pause, name = pause) {
  const calls = [];
  const ready = Promise.withResolvers();
  const stub = t.mock.method(childProcess, 'spawn', (tool, args) => {
    const kind = args.includes('-version') ? 'version'
      : tool.includes('ffprobe') ? 'probe' : args.includes('-map') ? 'count' : 'encode';
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.input = kind === 'version' ? null : kind === 'probe' ? args.at(-1) : args[args.indexOf('-i') + 1];
    child.kill = signal => {
      if (child.closed) return false;
      child.killedBy = signal;
      child.finish(null);
      return true;
    };
    child.finish = code => setImmediate(() => {
      if (child.closed) return;
      child.closed = true;
      if (kind === 'encode') child.stdout.emit('data', bytes);
      child.emit('exit', code);
      child.emit('close', code);
    });
    calls.push(kind);
    if (kind === pause && calls.filter(name => name === pause).length === 1) ready.resolve(child);
    else child.finish(0);
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { stub.mock.restore(); syncBuiltinESMExports(); });
  const api = await import('../src/tools/image-downsample.js?case=' + name);
  return { api, calls, ready: ready.promise };
}

test('已撤回的图片、动图、视频和超大图不会触发首次可用性探测', async t => {
  const { api, calls } = await fixture(t, 'pre');
  const signal = AbortSignal.abort(reason);
  for (const fn of [api.convertStillImageToJpeg, api.convertGifToStillStrip, api.convertVideoToStoryboard]) {
    await assert.rejects(fn(bytes, signal), e => e === reason);
  }
  await assert.rejects(api.fetchOversizedImageAsJpeg('', new Error('响应体超过 12 字节限制'), signal), e => e === reason);
  assert.deepEqual(calls, []);
});

test('冷启动探测尚未完成时，取消一个等待者不影响其他媒体，也不缓存未安装', async t => {
  const { api, calls, ready } = await fixture(t, 'version');
  const controller = new AbortController();
  const first = api.resolveFfmpeg(controller.signal);
  const second = api.resolveFfmpeg();
  const child = await ready;
  controller.abort(reason);
  child.finish(0);
  const results = await Promise.allSettled([first, second]);
  assert.equal(results[0].reason, reason);
  assert.equal(results[1].value, 'ffmpeg');
  assert.equal(await api.resolveFfmpeg(), 'ffmpeg');
  assert.deepEqual(calls, ['version']);
  assert.equal(child.killedBy, undefined);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('最后一个等待者撤回时终止探测，下次可重新探测', async t => {
  const { api, calls, ready } = await fixture(t, 'version', 'last');
  const controller = new AbortController();
  const pending = api.resolveFfmpeg(controller.signal);
  const child = await ready;
  controller.abort(reason);
  await assert.rejects(pending, e => e === reason);
  assert.equal(child.closed, true);
  assert.equal(child.killedBy, 'SIGKILL');
  assert.equal(await api.resolveFfmpeg(), 'ffmpeg');
  assert.deepEqual(calls, ['version', 'version']);
});

test('视频元数据正常缺失时按原规则降级，取消则直接交还原因', async t => {
  const { api, ready } = await fixture(t, 'probe', 'meta');
  const controller = new AbortController();
  const pending = api.probeVideoMeta('ffmpeg', bytes, controller.signal);
  const child = await ready;
  controller.abort(reason);
  await assert.rejects(pending, e => e === reason);
  assert.equal(child.closed, true);
  assert.deepEqual(await api.probeVideoMeta('ffmpeg', bytes), { durationSec: 0, width: 0, height: 0, hasAudio: false });
});

for (const [phase, fn, expected] of [
  ['probe', 'convertVideoToStoryboard', ['version', 'probe']],
  ['count', 'convertGifToStillStrip', ['version', 'count']],
  ['encode', 'convertStillImageToJpeg', ['version', 'encode']]
]) {
  test(phase + ' 期间撤回会终止子进程，关闭句柄后清理文件，不追加转换', async t => {
    const { api, calls, ready } = await fixture(t, phase);
    const controller = new AbortController();
    const pending = api[fn](bytes, controller.signal);
    const child = await ready;
    assert.ok(fs.existsSync(child.input));
    controller.abort(reason);
    await assert.rejects(pending, e => e === reason);
    assert.equal(child.killedBy, 'SIGKILL');
    assert.equal(child.closed, true);
    assert.equal(fs.existsSync(path.dirname(child.input)), false);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    assert.deepEqual(calls, expected);
  });
}

test('转换超时会终止进程并清理临时输入，迟到的输出不算成功', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { api, ready } = await fixture(t, 'encode', 'timeout');
  const controller = new AbortController();
  const pending = api.convertStillImageToJpeg(bytes, controller.signal);
  const child = await ready;
  t.mock.timers.tick(30000);
  await assert.rejects(pending, /超时/);
  assert.equal(child.killedBy, 'SIGKILL');
  assert.equal(child.closed, true);
  assert.equal(fs.existsSync(child.input), false);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});
