import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../core/config.js';
import { normalizeState, defaultState } from './qzone-interactions-records.js';
import { HOUR_MS } from './qzone-interactions-policy.js';

const MAX_STATE_ITEMS = 2000;

// 连续失败到第 3 次才上报异常通知：一次限流不值得顶一条"错误"给管理员。
const FAILURE_NOTIFY_STREAK = 3;

export const STATE_FILE = path.join(DATA_DIR, 'qzone-interactions.json');

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    // 同 daily-moments：状态文件坏掉先留档 .broken-<时间戳>（丢失的 'unknown' 标记会让
    // 未确认结果被当成没做过、可能重复互动 —— 留证据便于人工核对；2026-10-12 审查）。
    if (error?.code !== 'ENOENT') {
      console.error(`[qzone] 读取 ${file} 失败，按默认状态处理，原文件已备份为 .broken-<时间戳>：`, error?.message ?? error);
      try { fs.renameSync(file, `${file}.broken-${Date.now()}`); } catch { /* 备份失败就留在原处 */ }
    }
    return fallback;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

export function loadState(file) {
  return normalizeState(readJson(file, defaultState()));
}

function prune(manager) {
  const cutoff = manager.now() - 30 * 24 * HOUR_MS;
  // 未处理的（unread）与待人工核对的（unknown）永远保留，只对已结束的旧项做上限截断。
  // 此前是过滤后直接 slice：一旦超过上限，最老的 unread/unknown 会被静默丢掉——既不记日志
  // 也不改状态，等于那批动态再也不会被处理。
  const trim = (items) => {
    const kept = items.filter((item) => item.status === 'unread' || item.status === 'unknown'
      || Number(item.updatedAt || item.discoveredAt) >= cutoff);
    const active = kept.filter((item) => item.status === 'unread' || item.status === 'unknown');
    const settled = kept.filter((item) => item.status !== 'unread' && item.status !== 'unknown')
      .sort((a, b) => Number(b.discoveredAt) - Number(a.discoveredAt));
    const room = Math.max(0, MAX_STATE_ITEMS - active.length);
    const keep = new Set([...active, ...settled.slice(0, room)]);
    return kept.filter((item) => keep.has(item))
      .sort((a, b) => Number(b.discoveredAt) - Number(a.discoveredAt));
  };
  manager.state.feeds = trim(manager.state.feeds);
  manager.state.comments = trim(manager.state.comments);
  manager.state.watchedPosts = manager.state.watchedPosts
    .filter((post) => Number(post.updatedAt) >= cutoff)
    .sort((a, b) => Number(b.updatedAt) - Number(a.updatedAt))
    .slice(0, 100);
  manager.state.runs = manager.state.runs.slice(0, 90);
}

export function save(manager) {
  prune(manager);
  writeJson(manager.stateFile, manager.state);
  manager.emit('qzone-interactions-status', manager.status());
}

/**
 * 记一次失败：累加连续失败计数（供退避使用），并决定要不要上报异常通知。
 * 腾讯侧偶发繁忙很常见，前两次只写日志；连到第 3 次仍失败才当故障通知，之后安静退避重试。
 */
export function recordFailure(manager, message) {
  const streak = Math.min(6, (Number(manager.state.failStreak) || 0) + 1);
  manager.state.failStreak = streak;
  save(manager);
  // 传 Error 实例而不是字符串：moduleLog 只对带 Error 的调用进异常面板（2026-10-07 复审）
  if (streak === FAILURE_NOTIFY_STREAK) manager.log('[qzone-interactions] run failed:', new Error(String(message)));
  else console.log(`[qzone-interactions] run failed（连续 ${streak} 次，退避重试中）:`, message);
}

export function recoverInterrupted(manager) {
  let recovered = false;
  for (const list of [manager.state.feeds, manager.state.comments]) {
    for (const item of list) {
      if (item.status !== 'acting') continue;
      item.status = 'unknown';
      item.error = '外部写入期间服务中断，结果不明，不会自动重试';
      item.updatedAt = manager.now();
      recovered = true;
    }
  }
  for (const run of manager.state.runs) {
    if (run.status !== 'running') continue;
    run.status = 'interrupted';
    run.error = '任务执行期间服务中断';
    run.endedAt = manager.now();
    recovered = true;
  }
  return recovered;
}
