import { readHistoryExclusions, isExcludedHistoryTime } from '../core/history-exclusions.js';
import { memoryVisibilityOf, impressionVisible } from '../core/memory-visibility.js';
import { memoryLimits } from './global-person-memory-store.js';
import { HubDecisions, projectImpressions } from './hub-decisions.js';
import { buildTimeline } from './hub-timeline.js';
import { rankMemories } from './hub-ranking.js';

const scopePattern = /^(?:private|group):\d{1,20}$/;
const uidOf = (value) => /^\d{1,20}$/.test(String(value)) ? String(value) : '';
const clean = (value, n = 600) => String(value || '').trim().slice(0, n);
function time(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}
function allowedTime(state, value) {
  return !state?.intervals.length || Boolean(time(value) && !isExcludedHistoryTime(state, time(value)));
}

export class HubError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

export class MemoryHub {
  constructor({ dataDir, memory, store, livingMemory, getIdentity, socialTopology, getConfig, now = Date.now }) {
    this.deps = { dataDir, memory, store, livingMemory, getIdentity, socialTopology, getConfig };
    this.choices = new HubDecisions(dataDir);
    this.now = now;
  }

  // 决策只适用于来源与版本完全匹配的可见印象。屏蔽和历史排除永远先于索引和计数。
  context(chatKey) {
    if (typeof chatKey !== 'string' || !scopePattern.test(chatKey)) throw new HubError('请选择有效会话');
    const cfg = this.deps.getConfig();
    const blocked = new Set(chatKey.startsWith('group:') ? (cfg.blocklist?.[chatKey.slice(6)] || []).map(String) : []);
    const history = readHistoryExclusions(this.deps.dataDir);
    const decisions = this.choices.read();
    const visibility = memoryVisibilityOf(cfg);
    const now = this.now();
    const cutoff = now - memoryLimits(cfg).days * 86400000;
    const allowed = (at) => allowedTime(history, at);
    function project(userId, entries) {
      if (!uidOf(userId) || blocked.has(String(userId))) return projectImpressions(chatKey, userId, [], decisions);
      const visible = entries.filter((e) => {
        const at = time(e.lastObservedAt) || time(e.createdAt);
        return impressionVisible(e, chatKey, visibility) && allowed(at)
          && (!e.createdAt || allowed(e.createdAt))
          && (e.origin === 'manual' || cutoff === now || !at || at >= cutoff);
      });
      return projectImpressions(chatKey, userId, visible, decisions);
    }
    return { chatKey, blocked, now, cutoff, allowed, decisions, project };
  }

  // 单次提示词只读取一次选择文件。损坏时关闭这部分注入，不回退到未裁剪的全局数据。
  forPrompt(chatKey) {
    try {
      const { project } = this.context(chatKey);
      return (userId, entries) => project(userId, entries).kept.map((item) => item.entry);
    } catch { return () => []; }
  }

  collect(ctx, { userId = '', forModel = false, timeline = false } = {}) {
    const { chatKey, now, blocked, allowed, project } = ctx;
    const { memory, livingMemory, store, getIdentity, socialTopology } = this.deps;
    const documents = [];
    const conflicts = [];
    const counts = { people: 0, living: 0, identity: 0, messages: 0, social: 0 };
    const unavailable = [];
    const limited = [];
    const affinity = new Map();
    let duplicates = 0;
    const accepts = (uid) => (!userId || String(uid) === userId) && !blocked.has(String(uid));
    const add = (source, id, body, at, fields = {}) => {
      const uid = uidOf(id);
      const content = clean(body);
      if (!content || !accepts(uid) || !allowed(at)) return;
      documents.push({ source, userId: uid, content, at: time(at), target: '', interactions: affinity.get(uid) || 0, ...fields });
      counts[source] += 1;
    };
    // globalMembers 是只读快照。members() 还会触发日常过期清理，体检不应触发它。
    for (const member of memory.globalMembers()) {
      const uid = uidOf(member.userId);
      if (!uid || !accepts(uid)) continue;
      const result = project(uid, member.impressions || []);
      if (!result.kept.length) continue;
      const target = clean(member.name || uid, 64);
      affinity.set(uid, Math.max(0, Number(member.relationship?.interactions) || 0));
      duplicates += result.duplicates;
      for (const c of result.conflicts) conflicts.push({ ...c, target });
      for (const item of result.kept) {
        const sources = item.entry.sourceChatKeys;
        // 时间线只展示本会话独立产生的观察。跨会话聚合的时间不能当成这里的活动记录。
        if (timeline && (!Array.isArray(sources) || !sources.length || sources.some((source) => source !== chatKey))) continue;
        const firstAt = time(item.entry.createdAt);
        add('people', uid, item.entry.content, item.at, {
          target, copies: item.copies,
          ...(timeline && (item.entry.origin === 'manual' || ctx.cutoff === now || firstAt >= ctx.cutoff) ? { firstAt } : {})
        });
      }
    }

    function optional(source, read) {
      try { read(); } catch { unavailable.push(source); }
    }
    // 原始聊天、关系台账、空间内容仅供控制台核对，不扩展模型的历史读取权限。
    if (!forModel) {
      optional('messages', () => {
        const rows = store.recent(chatKey, { readOnly: true, includeSelf: false, scope: 'chat', limit: 501 });
        if (rows.length > 500) limited.push('messages');
        for (const m of rows.slice(-500)) {
          if (m.chatKey !== chatKey || m.self || !m.read || m.eventKind !== 'message' || !uidOf(m.senderId)) continue;
          add('messages', m.senderId, m.text, m.ts, { target: clean(m.senderName, 64) });
        }
      });
      optional('identity', () => {
        const identity = getIdentity?.();
        if (!identity) { unavailable.push('identity'); return; }
        const rows = identity.hubImpressions(chatKey);
        if (rows.length > 500) limited.push('identity');
        for (const row of rows.slice(0, 500)) {
          if (row.chatKey === chatKey && uidOf(row.userId)) add('identity', row.userId, row.content, row.observedAt);
        }
      });
      optional('social', () => {
        const state = socialTopology?.state;
        if (!state?.settings?.memoryBridgeEnabled || !chatKey.startsWith('private:')) return;
        const uid = chatKey.slice(8);
        for (const row of [...state.feedPulses, ...state.commentThreads]) {
          if (String(row.uin) !== uid || !time(row.ts) || row.ts < now - 48 * 3600000 || row.ts > now) continue;
          add('social', uid, row.content || row.theirComment, row.ts, { mood: clean(row.mood, 32) });
        }
      });
    }
    // memory_query 原契约只返回人物印象。长期卡仍由既有的 active / shadow 机制决定是否注入。
    if (!forModel) optional('living', () => {
      if (!livingMemory?.applies(chatKey)) return;
      const scopes = livingMemory.scopesFor(chatKey).filter((s) => s === chatKey || (!timeline && s === 'owner-global' && livingMemory.applies(s)));
      const { entries, total } = livingMemory.list({ scopeKeys: scopes, status: 'active', limit: 200 });
      if (total > entries.length) limited.push('living');
      for (const card of entries) {
        if (card.status !== 'active' || !scopes.includes(card.scopeKey) || (card.expiresAt && card.expiresAt <= now)) continue;
        const participants = (card.participants || []).map(String);
        if (participants.some((id) => blocked.has(id)) || !allowed(card.createdAt)
            || (card.source?.createdAt && !allowed(card.source.createdAt))) continue;
        const uid = participants.length === 1 ? uidOf(participants[0]) : '';
        const body = [...new Set([card.summary, card.content].filter(Boolean))].join(' · ');
        add('living', uid, body, card.updatedAt || card.createdAt, {
          keywords: clean([...(card.tags || []), ...(card.entities || [])].join(' '), 200), mood: clean(card.sentiment, 32)
        });
      }
    });
    return { documents, counts, duplicates, conflicts, unavailable, limited };
  }

  health(chatKey) {
    const snapshot = this.collect(this.context(chatKey));
    const { documents, ...report } = snapshot;
    return { ...report, total: documents.length };
  }

  search(chatKey, query, { userId = '', limit = 8, forModel = false } = {}) {
    const text = clean(query, 120);
    if (!text) throw new HubError('请输入关键词');
    if (userId && !uidOf(userId)) throw new HubError('人物编号格式无效');
    const ctx = this.context(chatKey);
    const { documents, unavailable, limited } = this.collect(ctx, { userId: String(userId), forModel });
    return { ...rankMemories(documents, text, { now: ctx.now, limit }), unavailable, limited };
  }

  timeline(chatKey, { query = '', userId = '', limit = 8, offset = 0, forModel = true, changesOnly = false } = {}) {
    if (typeof query !== 'string' || query.length > 120) throw new HubError('时间线关键词最多 120 字');
    if (userId !== '' && (typeof userId !== 'string' || !uidOf(userId))) throw new HubError('人物编号格式无效');
    if (!Number.isInteger(limit) || limit < 1 || limit > 20 || !Number.isSafeInteger(offset) || offset < 0) {
      throw new HubError('时间线分页参数无效');
    }
    const ctx = this.context(chatKey);
    const { documents, unavailable, limited } = this.collect(ctx, { userId, forModel, timeline: true });
    const page = buildTimeline(documents, { query, offset, limit, changesOnly, now: ctx.now });
    return { ...page, unavailable, limited };
  }

  choose(chatKey, { id, selected, previous, confirm }) {
    if (confirm !== true) throw new HubError('请先确认本次合并或撤销');
    const ctx = this.context(chatKey);
    const conflict = this.collect(ctx, { forModel: true }).conflicts.find((item) => item.id === id);
    if (!conflict || previous !== conflict.selected) throw new HubError('记忆已变化，请重新体检', 409);
    if (selected !== '' && !conflict.variants.some((item) => item.id === selected)) throw new HubError('选项不属于本次体检');
    if (selected) ctx.decisions[id] = selected;
    else delete ctx.decisions[id];
    this.choices.save(ctx.decisions);
    return { id, selected };
  }
}
