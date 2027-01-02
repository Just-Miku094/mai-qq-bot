import fs from 'node:fs';
import path from 'node:path';
import { createChatReads, chatMeta } from './store-chat-reads.js';
import { maintainSqlite } from './sqlite-maintenance.js';
import { openDatabase } from './sqlite.js';
import { DATA_DIR } from './paths.js';
import { entry } from './store-message.js';
import * as history from './store-history.js';
import * as members from './store-members.js';
import * as inbox from './store-inbox.js';
import * as backlog from './store-backlog.js';
import * as writes from './store-writes.js';
import * as deferred from './store-deferred.js';
import * as leases from './store-leases.js';
import * as outbox from './store-outbox.js';
import * as threads from './store-threads.js';
import * as transcript from './store-transcript.js';
import * as schema from './store-schema.js';

// The store owns the connection and its prepared reads. Pass the receiving store
// only when an operation needs transactions, mutable settings or other methods.
export class ChatStore {
  #reads;

  constructor(maxPerChat = 0, { dataDir = DATA_DIR, filename, synchronous = 'FULL' } = {}) {
    this.maxPerChat = Math.max(0, Number(maxPerChat) || 0);
    this.transactionDepth = 0;
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    // filename 只用于测试隔离：给相对名时按 dataDir 解析，避免落到进程 CWD（2026-09-28 踩过：
    // 相对名把测试库建进了仓库根目录，残留文件让后续运行读到旧行、排查绕了一大圈）。
    this.db = openDatabase(
      filename
        ? (path.isAbsolute(filename) ? filename : path.join(dataDir, filename))
        : path.join(dataDir, 'messages.sqlite')
    );
    schema.initializeSchema(this, synchronous);
    // Keep startup pruning and legacy imports before compiling the read queries.
    this.pruneRuns();
    this.pruneOutbox();
    writes.importJson(this, dataDir);
    this.#reads = createChatReads(this.db);
  }

  appendIncoming(chatKey, message, { recordOnly = false, deferred = false } = {}) {
    return writes.appendIncoming(this, chatKey, message, { recordOnly, deferred });
  }
  appendSelf(chatKey, message) { return writes.appendSelf(this, chatKey, message); }

  getMessage(chatKey, id) { return history.getMessage(this.db, chatKey, id); }

  updateDeferredMessage(chatKey, id, { text, reply = null, media = [] } = {}) {
    return deferred.updateDeferredMessage(this.db, chatKey, id, { text, reply, media });
  }
  touchDeferred(chatKey, id) { return deferred.touchDeferred(this.db, chatKey, id); }
  finalizeDeferred(chatKey, id, { state = '' } = {}) { return deferred.finalizeDeferred(this, chatKey, id, { state }); }
  dropDeferredMessage(chatKey, id) { return deferred.dropDeferredMessage(this, chatKey, id); }
  releaseStaleDeferred({ olderThanMs = 0 } = {}) { return deferred.releaseStaleDeferred(this, { olderThanMs }); }

  setMaxPerChat(cap) { this.maxPerChat = Math.max(0, Number(cap) || 0); }

  /** 控制台保存后即时生效；正在进行的写入不受影响（PRAGMA 对后续事务生效）。 */
  setSynchronous(mode) {
    this.db.exec(`PRAGMA synchronous=${schema.normalizeSynchronous(mode)}`);
  }

  listChats() { return inbox.listChats(this.db); }

  outboxStats() { return outbox.outboxStats(this.db); }

  queueStats() { return inbox.queueStats(this.db); }

  backlogScope(action) { return backlog.backlogScope(this.db, action); }
  commitBacklog(action, expected, install) { return backlog.commitBacklog(this, action, expected, install); }

  close() { this.db.close(); }

  getChatMeta(chatKey) {
    const row = this.#reads.overview(chatKey);
    // 保留线程到期处理及在途保护，不能直接投影未检查的旧线程。
    return chatMeta(chatKey, row, this.getConversationThread(chatKey));
  }

  /** 供恢复循环与入站闸门单独读取，不查正文、不触发线程过期扫描。 */
  heldCount(chatKey) { return this.#reads.held(chatKey); }

  unreadCount(chatKey) { return this.#reads.ready(chatKey, Date.now()); }

  peekUnread(chatKey, limit = 3, fromId = 0) {
    const take = Math.max(1, Number(limit) || 3);
    return this.#reads.peek(chatKey, Date.now(), Number(fromId), take).map(entry);
  }

  /**
   * 逐条扫未读，matcher.test 命中即停。给 degrade 闸门用：只看最旧一批（peekUnread）时，
   * 积压超过扫描窗的 @ 会被判成"没被 @"，整段未读就此永远不处理（当天对 @ 完全无反应）。
   * 只取判定需要的列，keyset 分页（id 递增），避免 OFFSET 越翻越慢。
   */
  somePending(chatKey, matcher) {
    return Boolean(this.findPending(chatKey, matcher));
  }

  findPending(chatKey, matcher) {
    return inbox.findPending(this.#reads, chatKey, matcher);
  }

  markRead(chatKey, ids) { return inbox.markRead(this, chatKey, ids); }
  markAllRead(chatKey, { includeDeferred = false } = {}) { return inbox.markAllRead(this, chatKey, { includeDeferred }); }
  keepLatestPending(chatKey, { limit = 100, maxChars = 32000 } = {}) {
    return inbox.keepLatestPending(this, chatKey, { limit, maxChars });
  }
  drainUnread(chatKey) { return inbox.drainUnread(this, chatKey); }

  hasLeasedRun(chatKey) { return leases.hasLeasedRun(this.db, chatKey); }
  claimUnread(chatKey, opts = {}) { return leases.claimUnread(this, chatKey, opts); }
  absorbPendingIntoLease(chatKey, leaseId, opts = {}) {
    return leases.absorbPendingIntoLease(this, chatKey, leaseId, opts);
  }
  ackLease(id) { return leases.ackLease(this, id); }

  completeRun(id) { return outbox.completeRun(this.db, id); }
  hasEffects(id) { return outbox.hasEffects(this.db, id); }
  hasUncertainEffects(id) { return outbox.hasUncertainEffects(this.db, id); }

  failLease(id, error, { retryable = true, delayMs = 5000, maxAttempts = 3, retire = [] } = {}) {
    return leases.failLease(this, id, error, { retryable, delayMs, maxAttempts, retire });
  }
  recoverExpired(now = Date.now(), { live = null } = {}) { return leases.recoverExpired(this, now, { live }); }
  failLeasedRunsAtStartup() { return leases.failLeasedRunsAtStartup(this); }
  pruneRuns(retentionDays = 90) { return leases.pruneRuns(this.db, retentionDays); }

  pruneOutbox({ keep = 2000 } = {}) { return outbox.pruneOutbox(this.db, { keep }); }

  /**
   * 每日低峰维护：把 WAL 截断回主库，并让 SQLite 更新查询计划统计。
   * 长期只增不减的库如果从不 checkpoint，WAL 会一直占着磁盘；`optimize` 则避免
   * 新增索引后老查询计划越走越偏。失败不抛：维护任务不能拖垮保留期调度。
   * @returns {{checkpointed: boolean, optimized: boolean}}
   */
  maintain() { return maintainSqlite(this.db); }

  retryFailed(chatKey) { return leases.retryFailed(this.db, chatKey); }

  resolveHeld(chatKey) { return outbox.resolveHeld(this, chatKey); }
  autoReleaseResolvedHeld() { return outbox.autoReleaseResolvedHeld(this); }
  listUnknownOperations(chatKey, limit = 100, options = {}) {
    return outbox.listUnknownOperations(this.db, chatKey, limit, options);
  }
  unknownSummary(chatKey) { return outbox.unknownSummary(this.db, chatKey); }
  reconcileUnknownOperation(operationId, result, chatKey = '') {
    return outbox.reconcileUnknownOperation(this, operationId, result, chatKey);
  }
  reconcileUnknownRows(options) { return outbox.reconcileUnknownRows(this, options); }
  autoReleaseStaleUnknown(days, now) { return outbox.autoReleaseStaleUnknown(this, days, now); }
  unknownSummaryAll() { return outbox.unknownSummaryAll(this.db); }
  beginSend(chatKey, runId, payload) { return outbox.beginSend(this.db, chatKey, runId, payload); }
  finishSend(id, { messageId, error, outcome } = {}) {
    return outbox.finishSend(this.db, id, { messageId, error, outcome });
  }
  markStaleSendingUnknown() { return outbox.markStaleSendingUnknown(this.db); }
  ageStaleSending(maxAgeMs = 5 * 60_000) { return outbox.ageStaleSending(this.db, maxAgeMs); }

  expireConversationThreads(now = Date.now(), chatKey = '') {
    return threads.expireConversationThreads(this, this.#reads, now, chatKey);
  }
  getConversationThread(chatKey, now = Date.now()) {
    return threads.getConversationThread(this, this.#reads, chatKey, now);
  }
  upsertConversationThread(chatKey, {
    participantIds = [],
    topic = '',
    lastMessageId = 0,
    lastHumanAt = 0,
    lastAgentAt = Date.now(),
    continuationWindowMs = 180000,
    ttlMs = 1800000
  } = {}) {
    return threads.upsertConversationThread(this, chatKey, {
      participantIds, topic, lastMessageId, lastHumanAt, lastAgentAt, continuationWindowMs,
      ttlMs
    });
  }
  updateLifecycleThread(chatKey, {
    disposition = 'listening',
    participantIds = [],
    topic = '',
    lastMessageId = 0,
    lastHumanAt = 0,
    lastAgentAt = 0,
    promptHash = '',
    promptTokens = null,
    silentIdleMs = 300000,
    activeIdleMs = 1200000,
    hardLifetimeMs = 1800000,
    rolloverArmedMs = 600000,
    acceptedAt = null,
    now = Date.now()
  } = {}) {
    return threads.updateLifecycleThread(this, chatKey, {
      disposition, participantIds, topic, lastMessageId, lastHumanAt, lastAgentAt,
      promptHash, promptTokens, silentIdleMs, activeIdleMs, hardLifetimeMs,
      rolloverArmedMs, acceptedAt, now
    });
  }
  armLifecycleRollover(chatKey, reason = 'context-budget', armedMs = 600000) {
    return threads.armLifecycleRollover(this, chatKey, reason, armedMs);
  }
  closeConversationThread(chatKey, reason = 'closed') { return threads.closeConversationThread(this, chatKey, reason); }

  appendThreadTurns(chatKey, threadId, runId, messages = []) {
    return transcript.appendThreadTurns(this, chatKey, threadId, runId, messages);
  }
  getThreadTurns(threadId) { return transcript.getThreadTurns(this.db, threadId); }
  commitLifecycleRun({
    chatKey,
    leaseId = '',
    runId = '',
    persistThread = true,
    closeReason = '',
    threadOptions = {},
    checkpointState = {},
    sourceMessageIds = [],
    messages = [],
    maxTranscriptChars = 240000,
    forceRollover = '',
    rolloverArmedMs = 600000
  } = {}) {
    return transcript.commitLifecycleRun(this, {
      chatKey, leaseId, runId, persistThread, closeReason, threadOptions,
      checkpointState, sourceMessageIds, messages, maxTranscriptChars,
      forceRollover, rolloverArmedMs
    });
  }
  appendThreadCheckpoint(chatKey, threadId, runId, state, sourceMessageIds = []) {
    return transcript.appendThreadCheckpoint(this.db, chatKey, threadId, runId, state, sourceMessageIds);
  }
  latestThreadCheckpoint(chatKey) { return transcript.latestThreadCheckpoint(this.db, chatKey); }

  lastSelfMessageAt(chatKey) { return history.lastSelfMessageAt(this.db, chatKey); }
  recent(chatKey, { limit = 80, offset = 0, includeSelf = true, readOnly = false, afterId = 0, beforeId = 0, fromId = null, scope = 'chat' } = {}) {
    return history.recent(this.db, chatKey, {
      limit, offset, includeSelf, readOnly, afterId, beforeId, fromId,
      scope
    });
  }
  recentBySender(chatKey, userId, limit = 30) { return history.recentBySender(this.db, chatKey, userId, limit); }
  firstMessageId(chatKey) { return history.firstMessageId(this.db, chatKey); }
  hasSelfSince(chatKey, ts) { return history.hasSelfSince(this.db, chatKey, ts); }
  deliverySource(chatKey, value, byMid = false) { return history.deliverySource(this.db, chatKey, value, byMid); }
  findByMid(chatKey, mid) { return history.findByMid(this.db, chatKey, mid); }
  findByLocalId(chatKey, localId) { return history.findByLocalId(this.db, chatKey, localId); }

  updateByMid(chatKey, mid, { text, appendMedia = [], refreshVisuals = false } = {}) {
    return writes.updateByMid(this, chatKey, mid, { text, appendMedia, refreshVisuals });
  }

  activeMembers(chatKey, limit = 10) { return members.activeMembers(this.db, chatKey, limit); }
  memberNames(chatKey, { limit = 5000 } = {}) { return members.memberNames(this.db, chatKey, { limit }); }
  memberNameHistory(chatKey, { limit = 20000 } = {}) { return members.memberNameHistory(this.db, chatKey, { limit }); }
  memberByName(chatKey, name) { return members.memberByName(this, chatKey, name); }
  personChatIndex(userIds = []) { return members.personChatIndex(this.db, userIds); }
  hasParticipant(chatKey, userId) { return members.hasParticipant(this.db, chatKey, userId); }

  ensureIdentityLookupIndex() { return schema.ensureIdentityLookupIndex(this.db); }

  friendEligibilityMetrics(chatKey, userId, {
    since = 0,
    until = Date.now(),
    exchangeWindowMs = 300000,
    selfId = ''
  } = {}) {
    return members.friendEligibilityMetrics(this.db, chatKey, userId, { since, until, exchangeWindowMs, selfId });
  }
  friendReviewHistory(chatKey, userId, {
    since = 0,
    until = Date.now(),
    maxCandidate = 24,
    maxAgent = 24,
    maxChars = 12000
  } = {}) {
    return members.friendReviewHistory(this.db, chatKey, userId, { since, until, maxCandidate, maxAgent, maxChars });
  }
  identityActivityRows() { return members.identityActivityRows(this.db); }
}
