// 会话（运行）记录：每次 agent 处理 = 一个会话，完整留档供 UI 查看。
// 文件：data/sessions/<id>.json（老归档压缩后为 <id>.json.gz）；索引落盘在
// data/sessions/.sessions-index.jsonl（追加式摘要日志），启动只读它，不再全量解析留档。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { todayUsage, recordExternalUsage } from './sessions-usage.js';
import { clampDays, clampMb, clampPersistMs } from './sessions-policy.js';
import { summary as summarize, triggerEntriesToText } from './sessions-summary.js';
import { SESSIONS_DIR, cleanupTmp, readStored, trySessionFiles } from './sessions-archive.js';
import { loadIndex, appendIndex, fileMeta } from './sessions-index.js';
import { enforceKeepFiles, pruneSessions } from './sessions-retention.js';
import { prepareCompression, commitCompression, storageStats } from './sessions-storage.js';
import { persist, persistThrottled, invalidateWrite, discardWrite } from './sessions-persistence.js';

// 留档文件枚举/读取口径单独成模块（见 core/session-files.js）：ops 与其他读盘方
// 也要用同一套 `.json` / `.json.gz` 规则，但不能为此 import 本模块（会连带 config 副作用）。
export { isSessionFileName, sessionIdOfFile, listSessionFiles, readSessionFile } from './session-files.js';
export { sessionFile } from './sessions-archive.js';
export { personaLabelOfPrompt } from './sessions-summary.js';

export function newSessionId() {
  return `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

export class SessionRegistry {
  #writes = new Set();

  // finish() fixes the final state synchronously, but the discarded temporary
  // file may still be in flight. Re-snapshot after each generation of writes.
  pendingWrites() { return [...this.#writes]; }

  async drainWrites() {
    while (this.#writes.size) await Promise.allSettled(this.pendingWrites());
  }

  /**
   * @param {number} keepFiles 保留最近多少个会话记录文件；**0 = 不限制**。
   *   注意：不能用 `x || 300` 兜底 —— 0 是 falsy 会被误当成"未设置"变回 300，
   *   用户想"取消上限"就永远改不掉。也不能 Math.max(20,…) 强制下限。
   * @param {{persistIntervalMs?: number, compressAfterDays?: number, maxTotalMb?: number}} [options]
   *   persistIntervalMs：运行中会话的落盘间隔（默认 10 秒）
   *   compressAfterDays：多少天前的已结束留档压成 .gz（0 = 不压缩，默认 30）
   *   maxTotalMb：留档目录总大小上限（MB，0 = 不限制，默认 1024）
   */
  constructor(keepFiles = 0, { persistIntervalMs = 10000, compressAfterDays = 30, maxTotalMb = 1024 } = {}) {
    this.keepFiles = Math.max(0, Number.isFinite(Number(keepFiles)) ? Math.round(Number(keepFiles)) : 0);
    this.persistIntervalMs = clampPersistMs(persistIntervalMs);
    this.compressAfterDays = clampDays(compressAfterDays, 30);
    this.maxTotalBytes = clampMb(maxTotalMb, 1024) * 1024 * 1024;
    this.index = [];   // [{ id, chatKey, startedAt, endedAt, status, outcome, usage, trigger, model, promptChars }]
    this._indexRecords = new Map();   // id -> { s: 摘要, f: {size,mtimeMs}|null }（压实/追加共用）
    this.current = new Map(); // id -> session object（运行中的在内存里）
    // 落盘世代号：同一会话的异步写与 finish 的同步写并发时，旧的异步写必须作废，
    // 否则它会在 finish 之后把带 status='running' 的旧快照 rename 回最终文件（丢状态、丢结束时间）。
    this._writeStates = new Map(); // id -> { gen, busy, dirty, dead }
    this._statsCache = null;
    fs.mkdirSync(SESSIONS_DIR, { recursive: true, mode: 0o700 });
    cleanupTmp();
    loadIndex(this);
    this.pruneSessions();   // 与运行台账同款：构造时清一次（常驻期间每日调度再跑）
  }

  /** 控制台保存后即时生效，不必重启。 */
  setPersistIntervalMs(ms) { this.persistIntervalMs = clampPersistMs(ms); }

  /** 存储策略随配置热更新（压缩天数 / 总量预算）；不重建索引。 */
  setStoragePolicy({ compressAfterDays, maxTotalMb } = {}) {
    if (compressAfterDays !== undefined) this.compressAfterDays = clampDays(compressAfterDays, this.compressAfterDays);
    if (maxTotalMb !== undefined) this.maxTotalBytes = clampMb(maxTotalMb, this.maxTotalBytes / (1024 * 1024)) * 1024 * 1024;
    this._statsCache = null;
  }

  create({ chatKey, trigger, triggerSummary, status = 'running', waitUntil = null }) {
    const session = {
      id: newSessionId(),
      chatKey,
      startedAt: Date.now(),
      endedAt: null,
      status,
      waitUntil,
      trigger,                                 // 'message' | 'proactive'
      triggerSummary: String(triggerSummary ?? '').slice(0, 120),
      triggerText: String(triggerEntriesToText(trigger) ?? ''),
      triggerKind: '',
      triggerReason: '',
      systemPrompt: '',
      userPrompt: '',
      promptChars: 0,
      injectedMessages: [],
      injectedMessageChars: 0,
      inputMessages: [],
      inputTools: [],
      inputRequestOptions: {},
      inputRound: 0,
      inputPayloadChars: 0,
      inputHasOmittedImages: false,
      model: '',
      rounds: 0,
      messages: [],                            // OpenAI 消息序列（含工具调用与结果）
      sent: [],                                // 实际发出的每一条
      feedbacks: [],
      finishReason: null,
      error: null,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, calls: 0 }
    };
    this.current.set(session.id, session);
    const persisted = persist(session);
    const summary = summarize(session);
    this.index.unshift(summary);
    // 不在这里按 keepFiles 截断内存索引：截断会让压实丢掉更老条目的摘要，
    // 下次启动把它们当"索引里没有的文件"重新解析（等于白改）。磁盘侧由 finish() 驱逐。
    // 写盘没成功就不写元信息：下次启动看到"无元信息"会重读文件，不会把内存摘要当成事实
    appendIndex(this, summary, persisted ? fileMeta(session.id) : null);
    return session;
  }

  get(id) {
    if (this.current.has(id)) {
      const s = this.current.get(id);
      return structuredClone(s);
    }
    return readStored(id);
  }

  /**
   * 不克隆的读取：**只用于"读出来马上序列化"的热路径**（如 SSE 广播）。
   * 运行中的会话每次 session-update 都要走一次，get() 的 structuredClone
   * 会把整个会话（含每轮 raw 响应）全量复制一遍 —— 纯序列化用不到这份拷贝。
   * ⚠️ 返回的是活对象，调用方绝对不能改它；要改请用 get()。
   */
  peek(id) {
    if (this.current.has(id)) return this.current.get(id);
    return readStored(id);
  }

  update(id) {
    const s = this.current.get(id);
    if (s) {
      persistThrottled(this, this.#writes, s);
      const idx = this.index.findIndex((e) => e.id === id);
      if (idx >= 0) this.index[idx] = summarize(s);
    }
    return s ?? null;
  }

  /** 设置运行中的活动状态（思考/调用工具）并广播。 */
  setActivity(id, activity) {
    const s = this.current.get(id);
    if (!s) return null;
    s.activity = String(activity ?? '');
    this.update(id);
    return s;
  }

  finish(id, status) {
    const s = this.current.get(id);
    if (!s) return null;
    s.status = status;
    s.endedAt = Date.now();
    this.current.delete(id);
    this._lastPersistAt?.delete(id);   // 节流时间戳随会话结束清理，防止 map 无限增长
    // 作废在途的异步写：否则它可能在本函数同步落盘之后把旧的 running 快照 rename 回来
    invalidateWrite(this, id);
    const persisted = persist(s);
    const summary = summarize(s);
    const idx = this.index.findIndex((e) => e.id === id);
    if (idx >= 0) this.index[idx] = summary;
    else this.index.unshift(summary);
    appendIndex(this, summary, persisted ? fileMeta(id) : null);
    // 清理超出保留数的旧文件：与 pruneSessions 同一保护口径 —— 正在跑/等待中的会话不删
    //（长线程会话可能是最"旧"的文件，运行到一半被删会让本轮记录与用量消失），
    // 删掉的同步从内存索引收缩，避免"列表里点开却是空文件"（2026-10-12 审查）。
    enforceKeepFiles(this);
    return s;
  }

  /**
   * 会话留档保留期（2026-10-10 审查）：默认 90 天（与运行台账 pruneRuns 同口径）。
   * 之前只有 keepFiles>0 才会清、默认 0 = 永不清理 —— 连跑数月就是无界增长（磁盘 +
   * 启动时全量读进内存的 index）。构造时清一次，常驻期间由每日保留期调度
   * （retentionPruneTargets）复用同一方法。正在跑/等待中的会话不删。
   * @returns {{ removed: number, kept: number }}
   */
  pruneSessions(retentionDays = 90) {
    return pruneSessions(this, retentionDays);
  }

  /**
   * 把 N 天前结束的留档压成 .gz（默认 30 天，0 = 关闭）。返回 { compressed, bytesBefore, bytesAfter }。
   *
   * 只在每日保留期调度里跑（启动不压：1312 个文件 gzip 要 1–2 秒，会拖慢启动）。
   * 每次最多处理 maxFiles 个，避免一次占满事件循环；没压完的下一轮继续。
   * 顺序是"写 .gz → rename → 删明文"：任何一步崩溃都至少留一份完整文件，
   * 下次启动按 id 去重时优先明文，压缩会在下一轮重试。
   */
  async compressSessions(olderThanDays = this.compressAfterDays, { maxFiles = 100 } = {}) {
    const days = clampDays(olderThanDays, 0);
    if (!(days > 0)) return { compressed: 0, bytesBefore: 0, bytesAfter: 0 };
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    const totals = { compressed: 0, bytesBefore: 0, bytesAfter: 0 };
    const files = trySessionFiles();
    if (!files) return totals;
    for (const entry of files) {
      if (totals.compressed >= maxFiles) break;
      if (entry.compressed) continue;
      try {
        const pending = prepareCompression(this, entry, cutoff, totals);
        if (pending) commitCompression(this, entry, pending, await pending.job, totals);
      } catch { /* 单个文件失败不影响其余 */ }
    }
    if (totals.compressed) this._statsCache = null;
    return totals;
  }

  storageStats({ fresh = false } = {}) {
    return storageStats(this, fresh);
  }

  /**
   * 彻底丢弃一个会话：从内存索引移除 + 删掉磁盘文件，**不留"中止"记录**。
   *
   * 用途：档位判定"这次不响应"时，连"等待中"会话都不该出现在会话页
   * （否则用户会看到一堆等半天最后变"中止"的条目，还以为出错了）。
   * 与 finish(id,'aborted') 的区别：finish 是"开始了但没成"，会留下痕迹；
   * 这个是"压根没开始"，干净消失。
   *
   * ⚠️ 只用于从未真正运行过的会话（status='waiting'）。
   *    已经跑过并消耗了 token 的会话要走 finish，别用这个抹掉用量记录。
   */
  discard(id) {
    if (!id) return false;
    const s = this.current.get(id);
    // 已运行过的不允许丢弃（会抹掉用量/成本记录，导致对不上账）
    if (s && s.status !== 'waiting') return false;
    this.current.delete(id);
    // 与 finish() 同款：节流时间戳要随会话一起清（2026-10-04 全面复审 P3）。
    // 丢弃不写文件、也不进 index，_lastPersistAt 就成了唯一没人回收的按会话键 ——
    // 反复丢弃 waiting 会话（预算降级、时间窗、block 都会走这条路）就只涨不消
    //（实测 50 次丢弃后 Map size = 50，无界）。
    this._lastPersistAt?.delete(id);
    // 作废在途异步写并标记 dead：否则它可能在删除之后把文件重新 rename 出来
    discardWrite(this, id);
    this._indexRecords?.delete(String(id));
    const before = this.index.length;
    this.index = this.index.filter((e) => e.id !== id);
    for (const suffix of ['.json', '.json.gz']) {
      try {
        const f = path.join(SESSIONS_DIR, `${id}${suffix}`);
        if (fs.existsSync(f)) fs.unlinkSync(f);
      } catch { /* ignore */ }
    }
    this._statsCache = null;
    return this.index.length < before;
  }

  listSummaries(limit = 100) {
    return this.index.slice(0, limit);
  }

  /** 今日 token 统计（含运行中的）。 */
  todayUsage(dayKey) {
    return todayUsage(this, dayKey);
  }

  /**
   * 非会话类模型调用（记忆整理、群日报等）计入今日台账：这些调用照样花钱，此前完全没有账
   * —— 控制台"今日花费"与预算判定都偏乐观（2026-10-07 复审 P3）。
   * 与 bumpTodayUsage 共用同一份文件与估价口径，但不计 runs（不是一次会话运行）。
   */
  recordExternalUsage(usage, { model = '', vendor = '', feature = 'external' } = {}) {
    return recordExternalUsage(usage, { model, vendor, feature });
  }
}
