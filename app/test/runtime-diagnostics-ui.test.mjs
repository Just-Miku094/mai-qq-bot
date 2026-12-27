import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderRuntimeDiagnostics } from '../ui/pages/runtime-diagnostics.js';

function runtimeFixture() {
  return {
    uptimeMs: 120000,
    databases: { checked: 7, ok: 6, stale: true, ageMs: 1200000,
      items: [{ key: 'fish', state: 'invalid', ms: 1 }, { key: 'search', state: 'ok', ms: 4 }] },
    models: {
      chat: { channel: 'api', model: 'hydrogen', thinking: 'low' },
      daily: { channel: 'acp', model: 'helium', thinking: 'medium', mode: 'fixed', enabled: false }
    },
    media: {
      boundsMs: [1, 250, 1000], limits: { slots: 2, queue: 32, waitMs: 8000 },
      failures: { timeout: 2, queue_full: 1, capacity: 3 },
      stages: {
        queue: { count: 20, buckets: [1, 18, 0, 1], totalMs: 5000, p95Ms: 250 },
        download: { count: 20, buckets: [1, 17, 0, 2], p95Ms: null, overflow: true },
        transcode: { count: 0, buckets: [0, 0, 0, 0], p95Ms: null, overflow: false }
      }
    },
    reconnect: { running: true, pending: true, connected: true, duplicates: 5, stale: 2 },
    memory: { searches: 10, selected: 7, candidates: 14, excerpts: 5, verified: 2 }
  };
}

test('diagnostic panel distinguishes open-ended P95, finite percentiles, and an empty histogram', () => {
  const html = renderRuntimeDiagnostics(runtimeFixture());
  assert.match(html, /排队 · P95 <b>≤ 250 ms/);
  assert.match(html, /下载 · P95 <b>&gt; 1 秒/);
  assert.match(html, /转码 · P95 <b>—/);
  assert.equal((html.match(/<progress/g) || []).length, 8);
  assert.match(html, /超时 \/ 拒绝[\s\S]{1,60}2 \/ 4/);
  assert.match(html, /6 \/ 7 通过/);
  assert.match(html, /Fish 语音[\s\S]{1,60}检查失败/);
  assert.match(html, /已过期/);
  assert.match(html, /补拉中 · 有待合并任务/);
  assert.match(html, /数字证据轮数/);
  assert.match(html, /API · Hydrogen Low/);
  assert.match(html, /ACP · Helium Medium/);
  assert.match(html, /独立配置 · 未启用/);
});

test('diagnostic panel rejects raw identifiers, malformed fields, and incomplete timing data', () => {
  const data = runtimeFixture();
  const bad = '<svg onload="privateCanary()">';
  data.models.chat = { model: bad, channel: bad, thinking: bad };
  data.models.daily.mode = bad;
  data.memory.searches = bad;
  data.media.stages.queue.count++;
  data.media.stages.download.maxMs = bad;
  data.media.failures[bad] = 6;
  data.databases = { ageMs: null, items: [{ key: 'fish', state: bad, ms: bad }, { key: bad, state: 'ok' }] };
  const html = renderRuntimeDiagnostics(data);
  assert.doesNotMatch(html, /privateCanary|<svg/);
  assert.match(html, /排队 · P95 <b>—/);
  assert.match(html, /等候后台首次巡检/);
  assert.doesNotMatch(html, /0 \/ 0 通过/);
  assert.throws(() => renderRuntimeDiagnostics({}));
});

test('a completed check with no nonempty databases does not show a passing ratio', () => {
  const data = runtimeFixture();
  data.databases = { checked: 0, ok: 0, ageMs: 0, stale: false, items: [{ key: 'fish', state: 'empty' }] };
  const html = renderRuntimeDiagnostics(data);
  assert.match(html, /无可检库/);
  assert.match(html, /空文件/);
  assert.doesNotMatch(html, /0 \/ 0 通过/);
});

test('runtime panel separates connection, latest round, cumulative failures and retained workspaces', () => {
  const data = runtimeFixture();
  for (const [result, label] of [['ok', '全部成功'], ['partial_failed', '部分成功'], ['failed', '补拉失败'], ['<canary>', '暂无结果']]) {
    data.reconnect = { connected: true, lastResult: result, succeededChats: 2, failedChats: 1,
      reasons: { uid_unresolved: 1, '<canary>': 5, protocol: '<canary>' } };
    data.workspace = { active: true, scanned: 5, removed: 2, unknown: '<canary>', path: '<canary>' };
    const html = renderRuntimeDiagnostics(data);
    assert.ok(html.includes('上轮' + label));
    assert.match(html, /已连接/);
    assert.match(html, /私聊身份未解析 <b>1/);
    assert.match(html, /已清理 2/);
    assert.doesNotMatch(html, /canary/);
  }
});

test('streaming disk counters omit arbitrary strings and include capacity refusals', () => {
  const data = runtimeFixture();
  data.media.spool = { active: 2, streamed: 7, streamedBytes: 1048576, lowSpace: 2,
    writtenBytes: 2097152, failed: 'private-sentinel', path: 'private-sentinel', reservedBytes: -1 };
  data.media.failures = { disk_space: 2, queue_full: 1, capacity: 1, timeout: 3 };
  const html = renderRuntimeDiagnostics(data);
  for (const label of ['磁盘保护拒绝', '流式落盘', '7 件', '1.0 MiB 已完成', '2.0 MiB', '3 / 4']) assert.ok(html.includes(label));
  assert.doesNotMatch(html, /private-sentinel/);
});
