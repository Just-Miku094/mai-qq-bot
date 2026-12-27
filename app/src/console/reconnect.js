import { chatAllowed } from '../core/access.js';
import { catchupLogLine, catchupReplyWindowMs, isFreshForReply } from '../core/catchup-policy.js';
import { historyAllowsSourceTime, oneBotEventTimeMs } from '../core/history-exclusions.js';
import { idList } from '../core/list.js';

// 每次连接/登录号变更都创建新的令牌；即使断开后换回原账号，旧令牌仍然作废。
// 定时器负责合并抖动。正在执行时只留最后一轮，不能用 Promise.race 提前释放旧拉取的名额。
export function createReconnect({ onebot, pull, tasks, delayMs = 3000 }) {
  const counts = { started: 0, completed: 0, cancelled: 0, merged: 0, failed: 0, duplicates: 0, stale: 0 };
  let epoch = null;
  let timer = null;
  let queued = false;
  let active = null;
  const isCurrent = token => token != null && token === epoch && !token.signal.aborted
    && onebot.connected && token.socket === onebot.socket && token.account === String(onebot.selfId || '');
  function clear() {
    clearTimeout(timer);
    timer = null;
    queued = false;
    const previous = epoch;
    epoch = null;
    if (active && active === previous) counts.cancelled++;
    previous?.controller.abort();
  }
  function start() {
    if (active || !queued || timer || !isCurrent(epoch)) return;
    const token = epoch;
    active = token;
    queued = false;
    counts.started++;
    let failed = false;
    const round = {
      account: token.account,
      signal: token.signal,
      current: () => isCurrent(token),
      duplicate: () => { counts.duplicates++; },
      stale: () => { counts.stale++; },
      fail: () => { failed = true; }
    };
    const task = Promise.resolve().then(() => round.current() && pull(round))
      .catch(() => { failed = true; })
      .finally(() => {
        if (round.current()) {
          if (failed) counts.failed++;
          else counts.completed++;
        } else if (!token.signal.aborted) counts.cancelled++;
        tasks.delete(task);
        active = null;
        start();
      });
    tasks.add(task);
  }
  function schedule(status) {
    const account = String(onebot.selfId || '');
    if (status?.connected === false || !onebot.connected || !account) {
      clear();
      return;
    }
    if (active || timer || queued) counts.merged++;
    if (!isCurrent(epoch)) {
      clear();
      const controller = new AbortController();
      epoch = { account, socket: onebot.socket, controller, signal: controller.signal };
    }
    if (timer || queued) return;
    timer = setTimeout(() => {
      timer = null;
      queued = true;
      start();
    }, delayMs);
    timer.unref?.();
  }
  const stats = () => ({ running: Boolean(active), pending: Boolean(timer || queued), ...counts });
  return { schedule, clear, stats, duplicate: () => { counts.duplicates++; } };
}

function targetsFor(cfg, store) {
  const chats = new Set();
  for (const g of idList(cfg.allow?.groups)) chats.add('group:' + g);
  for (const p of idList(cfg.allow?.private)) chats.add('private:' + p);
  if (cfg.allowAllWhenEmpty) {
    for (const key of store.listChats()) chats.add(key);
  }
  return [...chats].filter(key => /^(group|private):\d+$/.test(key) && chatAllowed(key, cfg));
}

// 请求按会话分开，编号只在会话内去重。适配器可省略来源字段，但不能接受显式冲突。
function matchesSource(item, kind, id, account) {
  if (item.self_id != null && String(item.self_id) !== account) return false;
  if (item.message_type && item.message_type !== kind) return false;
  if (kind === 'group') return item.group_id == null || String(item.group_id) === id;
  if (item.group_id != null) return false;
  const peers = [item.user_id, item.sender?.user_id, item.target_id].filter(x => x != null).map(String);
  return peers.every(peer => peer === account || peer === id);
}

export async function catchUpMissedMessages({ onebot, store, cfg, dataDir, ingestMessage, log = () => {} }, round) {
  const windowMs = catchupReplyWindowMs(cfg);
  const count = Math.max(1, Math.min(500, Number(cfg.onebot?.catchupHistoryCount) || 100));
  for (const chatKey of targetsFor(cfg, store)) {
    if (!round.current()) return;
    const [kind, id] = chatKey.split(':');
    try {
      const data = kind === 'group'
        ? await onebot.call('get_group_msg_history', { group_id: Number(id), count }, 20000, round.signal)
        : await onebot.call('get_friend_msg_history', { user_id: Number(id), count }, 20000, round.signal);
      if (!round.current()) { round.stale(); return; }
      const seen = new Set();
      let added = 0, recordedOnly = 0;
      for (const item of Array.isArray(data?.messages) ? data.messages : []) {
        if (!round.current()) return;
        const mid = String(item?.message_id ?? '');
        if (!mid || !historyAllowsSourceTime(dataDir, item.time)) continue;
        if (!matchesSource(item, kind, id, round.account)) { round.stale(); continue; }
        if (seen.has(mid) || store.findByMid(chatKey, mid)) { round.duplicate(); continue; }
        seen.add(mid);
        const ts = oneBotEventTimeMs(item, 0);
        const fresh = ts > 0 && isFreshForReply(ts, Date.now(), windowMs);
        if (await ingestMessage(kind, id, item, !fresh, !fresh, round)) {
          added++;
          if (!fresh) recordedOnly++;
        }
      }
      if (round.current() && added) log(catchupLogLine(kind, added, recordedOnly));
    } catch {
      if (!round.current()) return;
      // 仅记固定分类，不记录接口、会话号、异常原文，单会话失败仍继续其余会话。
      round.fail();
    }
  }
}
