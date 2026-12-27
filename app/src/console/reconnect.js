import { chatAllowed } from '../core/access.js';
import { catchupLogLine, catchupReplyWindowMs, isFreshForReply } from '../core/catchup-policy.js';
import { historyAllowsSourceTime, oneBotEventTimeMs } from '../core/history-exclusions.js';
import { idList } from '../core/list.js';

// No chat keys or exception strings belong in the per-round accumulator.
export const RECONNECT_REASONS = Object.freeze([
  'uid_unresolved', 'timeout', 'transport', 'protocol', 'invalid_response', 'ingest', 'other'
]);

const emptyResult = () => ({
  lastResult: null, succeededChats: 0, failedChats: 0,
  reasons: Object.fromEntries(RECONNECT_REASONS.map(key => [key, 0]))
});

function historyFailure(error, kind) {
  if (kind === 'private' && error?.code === 'ONEBOT_UID_UNRESOLVED') return 'uid_unresolved';
  for (const cause of [error, error?.cause]) {
    if (cause?.name === 'TimeoutError' || ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT',
      'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(cause?.code)) return 'timeout';
    if (['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND',
      'EAI_AGAIN', 'EPIPE', 'UND_ERR_SOCKET'].includes(cause?.code)) return 'transport';
  }
  if (error?.httpStatus === 408 || error?.httpStatus === 504) return 'timeout';
  if (error?.httpStatus >= 400 || error?.retcode != null) return 'protocol';
  if (error?.name === 'OneBotActionError' || error?.name === 'SyntaxError') return 'invalid_response';
  return 'other';
}

// 每次连接/登录号变更都创建新的令牌；即使断开后换回原账号，旧令牌仍然作废。
// 定时器负责合并抖动。正在执行时只留最后一轮，不能用 Promise.race 提前释放旧拉取的名额。
export function createReconnect({ onebot, pull, tasks, delayMs = 3000 }) {
  const counts = { started: 0, completed: 0, cancelled: 0, merged: 0, partialFailed: 0, failed: 0, duplicates: 0, stale: 0 };
  let last = emptyResult();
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
    const result = emptyResult();
    let interrupted = false;
    const round = {
      account: token.account,
      signal: token.signal,
      current: () => isCurrent(token),
      duplicate: () => { counts.duplicates++; },
      stale: () => { counts.stale++; },
      success() { result.succeededChats++; },
      fail(reason) {
        result.failedChats++;
        result.reasons[RECONNECT_REASONS.includes(reason) ? reason : 'other']++;
      }
    };
    const task = Promise.resolve().then(() => round.current() && pull(round))
      .catch(() => { interrupted = true; })
      .finally(() => {
        if (round.current()) {
          // Only publish complete snapshots. Cancellation leaves the previous result intact.
          // A setup error has no chat to count. An empty target list is a successful no-op.
          if (!interrupted && !result.failedChats) {
            result.lastResult = 'ok';
            counts.completed++;
          } else if (result.succeededChats) {
            result.lastResult = 'partial_failed';
            counts.partialFailed++;
          } else {
            result.lastResult = 'failed';
            counts.failed++;
          }
          last = result;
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
  const stats = () => ({
    running: Boolean(active), pending: Boolean(timer || queued), ...counts,
    ...last, reasons: { ...last.reasons }
  });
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
    // Never round or reinterpret an invalid account number. In particular there is no
    // nickname lookup, alternate contact, retry or mutation on a failed UID resolution.
    const peer = Number(id);
    if (!Number.isSafeInteger(peer) || peer <= 0 || String(peer) !== id) {
      round.fail('other');
      continue;
    }
    let received = false;
    let reason = null;
    // The ingress timeout guard may fire for several items on the same page.
    // Record one outcome per chat, even if multiple items failed.
    const chatRound = { ...round, fail: () => { reason ??= 'timeout'; } };
    try {
      const data = kind === 'group'
        ? await onebot.call('get_group_msg_history', { group_id: peer, count }, 20000, round.signal)
        : await onebot.call('get_friend_msg_history', { user_id: peer, count }, 20000, round.signal);
      if (!round.current()) { round.stale(); return; }
      received = true;
      if (!Array.isArray(data?.messages)) {
        round.fail('invalid_response');
        continue;
      }
      const seen = new Set();
      let added = 0, recordedOnly = 0;
      for (const item of data.messages) {
        if (!round.current()) return;
        const value = item?.message_id;
        if (!(typeof value === 'string' && value.trim()) && !Number.isSafeInteger(value)) {
          reason ??= 'invalid_response';
          continue;
        }
        const mid = String(value);
        if (!historyAllowsSourceTime(dataDir, item.time)) continue;
        if (!matchesSource(item, kind, id, round.account)) {
          round.stale();
          reason ??= 'invalid_response';
          continue;
        }
        if (seen.has(mid) || store.findByMid(chatKey, mid)) { round.duplicate(); continue; }
        seen.add(mid);
        const ts = oneBotEventTimeMs(item, 0);
        const fresh = ts > 0 && isFreshForReply(ts, Date.now(), windowMs);
        if (await ingestMessage(kind, id, item, !fresh, !fresh, chatRound)) {
          added++;
          if (!fresh) recordedOnly++;
        }
      }
      if (round.current() && added) log(catchupLogLine(kind, added, recordedOnly));
    } catch (error) {
      if (!round.current()) return;
      reason ??= received ? 'ingest' : historyFailure(error, kind);
    }
    if (!round.current()) return;
    if (reason) round.fail(reason);
    else round.success?.();
  }
}
