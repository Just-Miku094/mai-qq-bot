import fs from 'node:fs';
import { sessionFile, SESSIONS_DIR } from './sessions-archive.js';
import { terminalJob, attemptTerminal } from './sessions-settlement.js';
import { liveTerminals } from './sessions-archive-lock.js';
import { deferTerminal } from './sessions-retry.js';
import { settlementDelta } from './sessions-usage.js';

// Only the registry which created a live object may publish its progress.
// A second registry can contain a copy of the same id, even after a retry
// reservation is gone. Its temporary writes must never become authoritative.
const writers = new WeakMap();
let temporarySerial = 0;

/**
 * 运行中会话的落盘节流：每个会话在配置的节流间隔内最多排一次写入。
 *
 * 曾经 update() 每次都 persist —— activity 翻转（每轮 2 次）、每个工具调用
 * 都会同步 writeFileSync 整个会话 JSON（含提示词与所有消息，越跑越大）。
 * 同步写盘阻塞 event loop，排在后面的 SSE 广播/HTTP 响应全被拖慢。
 *
 * 可靠性：finish() 同步尝试写入固定的终态快照；
 * 代价是进程崩溃时可能丢失尚未提交的运行中进度（索引摘要不受影响，在内存里）。
 */
export function persistThrottled(registry, writes, s) {
  const now = Date.now();
  registry._lastPersistAt ||= new Map();
  const last = registry._lastPersistAt.get(s.id) || 0;
  if (now - last < registry.persistIntervalMs) return;
  registry._lastPersistAt.set(s.id, now);
  persistAsync(registry, writes, s);
}

/** 让某会话在途的异步写作废（finish 的同步写之前调用）。 */
export function invalidateWrite(registry, id) {
  const state = registry._writeStates.get(id);
  if (!state) return;
  state.gen += 1;
  state.dirty = false;
  // 没有在途写时不会有人再调用 settle，这条世代状态必须当场回收（否则每次运行漏一条）
  if (!state.busy) registry._writeStates.delete(id);
}

/**
 * 异步合并落盘（2026-10-30）：节流命中后不再同步 writeFileSync 整份会话。
 * 同一会话同时只有一个写在飞，期间的新状态只置脏位，写完再用最新快照补一次。
 * finish() 仍同步落最终态，并通过世代号让在途的旧快照作废 ——
 * 不会出现"最终文件被 running 旧快照覆盖"。崩溃最多丢一个节流间隔的运行中进度。
 */
function persistAsync(registry, writes, s) {
  let state = registry._writeStates.get(s.id);
  if (!state) {
    state = { gen: 0, busy: false, dirty: false, dead: false };
    registry._writeStates.set(s.id, state);
  }
  state.gen += 1;
  if (state.busy) { state.dirty = true; return; }
  flushAsync(registry, writes, s, state);
}

function flushAsync(registry, writes, s, state) {
  state.busy = true;
  const gen = state.gen;
  let payload;
  try {
    payload = JSON.stringify(s);
  } catch {
    state.busy = false;
    console.error('[sessions] 会话序列化失败');
    return;
  }
  const id = s.id;
  const file = sessionFile(id);
  const tmp = `${file}.${process.pid}.${++temporarySerial}.tmp`;
  const owns = () => writers.get(s)?.registry === registry && writers.get(s).id === id
    && s.id === id && registry.current.get(id) === s && registry._writeStates.get(id) === state;
  const settle = () => {
    state.busy = false;
    if (state.dead || !owns()) {
      if (registry._writeStates.get(id) === state) registry._writeStates.delete(id);
      return;
    }
    if (state.dirty) { state.dirty = false; flushAsync(registry, writes, s, state); }
  };
  const task = (async () => {
    try {
      await fs.promises.mkdir(SESSIONS_DIR, { recursive: true, mode: 0o700 });
      await fs.promises.writeFile(tmp, payload, { encoding: 'utf8', mode: 0o600 });
      // rename 前再判一次：finish/discard 已经同步写过或删过文件，这份旧快照必须作废
      if (state.gen !== gen || state.dead || !owns() || liveTerminals.has(id)) {
        await fs.promises.rm(tmp, { force: true });
        return;
      }
      // 必须是**同步** rename：检查与替换之间不能有 await。异步 rename 已提交到线程池后，
      // 主线程仍会插进 finish() 的同步写；线程池里的旧 rename 晚一步完成，就把 running
      // 旧快照盖回最终文件（2026-10-30 交叉审查 P1）。寄存器检查 + renameSync 之间
      // 没有事件循环机会，才真正排除这个窗口。
      fs.renameSync(tmp, file);
      if (state.dead) {
        // discard 与 rename 抢跑：删掉刚写出来的僵尸文件
        fs.rmSync(file, { force: true });
        return;
      }
      fs.chmodSync(file, 0o600);
    } catch {
      try { await fs.promises.rm(tmp, { force: true }); } catch { /* ignore */ }
      console.error('[sessions] 异步落盘失败');
    } finally {
      settle();
    }
  })();
  writes.add(task);
  const release = () => writes.delete(task);
  task.then(release, release);
}

export function finishArchive(s, registry, writes) {
  try {
    const job = terminalJob(s, settlementDelta(s));
    if (!attemptTerminal(job)) deferTerminal(registry, writes, job);
    return !!job.terminal.published;
  } catch {
    deferTerminal(registry, writes, null);
    return false;
  }
}

export function persist(s, registry) {
  if (registry) writers.set(s, { registry, id: s.id });
  try {
    if (s.status !== 'running' && s.status !== 'waiting') return finishArchive(s);
    // 会话 JSON 含完整聊天记录、系统提示词与逐轮模型输入输出：目录 0700 / 文件 0600，
    // 与 config.json 的口径一致（原来不带 mode，权限正确性全靠 data/ 恰好是 0700）。
    // rename 后显式 chmod：btrfs 上 writeFileSync 的 mode 会丢失（Issue #11）。
    fs.mkdirSync(SESSIONS_DIR, { recursive: true, mode: 0o700 });
    const tmp = `${sessionFile(s.id)}.${process.pid}.tmp`;
    try { fs.rmSync(tmp, { force: true }); } catch { /* 不存在就算了 */ }
    // 紧凑 JSON：运行中每 10 秒整份重写，缩进会白白多写三成字节（Issue #45）。
    // 文件仍可被 JSON.parse / 人眼查看，只是不再逐行缩进。
    fs.writeFileSync(tmp, JSON.stringify(s), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, sessionFile(s.id));
    fs.chmodSync(sessionFile(s.id), 0o600);
    return true;
  } catch {
    console.error('[sessions] 持久化失败');
    return false;
  }
}

// Retire any in-flight snapshot before removing the waiting session's files.
export function discardWrite(registry, id) {
  const state = registry._writeStates.get(id);
  if (state) {
    state.gen += 1;
    state.dead = true;
    state.dirty = false;
    if (!state.busy) registry._writeStates.delete(id);   // 没有在途写就不会再有 settle
  }
}
