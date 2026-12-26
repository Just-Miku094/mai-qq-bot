import { addUsage, chatCompletion, emptyUsage } from '../llm/llm.js';
import { isWithinActiveHours } from '../maibot/learners.js';
import { filterVerifiedImpressions } from '../maibot/person-fact-verifier.js';
import { vendorOfBaseUrl } from '../pricing/model-prices.js';
import { canRun } from './access.js';
import { filterBlockedHistory } from './blocklist.js';
import { budgetStatus } from './budget.js';
import { getConfig } from './config.js';
import { assertConsolidationActive } from './consolidation-jobs.js';
import { MAGPIE_PROVIDER_ID, normalizeMagpieConfig, resolveMagpieApiKey } from './magpie-provider.js';
import { memoryVisibilityOf, visibleImpressions } from './memory-visibility.js';
import { currentProviders } from './providers.js';
import { assertTimeAllowed } from './time-gate.js';
import { log } from './turn-policy.js';
import { ZONE_OFFSET_MS, safeSlice, sanitizeUserText, todayKey } from './util.js';

/**
 * 是否该跑一次自动记忆整理（纯函数，便于单测）。
 *
 * 触发规则：
 *   - 一条印象都没有时：**允许跑一次**。整理里的"发现新人"那条路
 *     （发言够多但零印象的人 → 新建印象）正是给这种情况准备的；如果这里也按
 *     "印象数 > 阈值"卡住，新装实例的自动整理就永远不会触发 ——
 *     印象数从 0 开始，永远够不到阈值，于是谁都没有人物记忆。
 *   - 已经有印象时：按阈值来（全群总数超过 minImpressions，或某人超过 maxPerMember）。
 */
export function shouldAutoConsolidate({
  impressionCount = 0,
  memberCounts = [],
  minImpressions = 4,
  maxPerMember = 5
} = {}) {
  const total = Number(impressionCount) || 0;
  if (total <= 0) return true;
  if (total > Math.max(1, Number(minImpressions) || 4)) return true;
  return memberCounts.some((count) => Number(count) > Math.max(2, Number(maxPerMember) || 5));
}

/**
 * 同一份记忆的两条记录合成一条时用（遗留条目反查出的 QQ 与本人记录指向同一个人）：
 * 按正文去重，保留先出现那条的时间戳与来源。
 */
function mergeImpressionLists(base = [], extra = []) {
  const out = [...(Array.isArray(base) ? base : [])];
  const seen = new Set(out.map((e) => String(e?.content ?? '')));
  for (const entry of Array.isArray(extra) ? extra : []) {
    const content = String(entry?.content ?? '');
    if (!content || seen.has(content)) continue;
    seen.add(content);
    out.push(entry);
  }
  return out;
}

/**
 * 记忆整理的结果能不能采纳（纯函数，便于单测）。
 *
 * 规则（整理模式只在"合并/删减/按事实改写"的范围内可信）：
 *   - 新建模式：条数不受限（本来就是从零提炼）；
 *   - 条数减少或持平：采纳；
 *   - 比原来多 1 条、且总字数没有明显变多（≤20% 或 80 字内）：采纳 —— 这是"把一条混着两件事的印象拆开"
 *     的正常改写。以前一律按"条数变多 = 疑似幻觉"拒绝，好改写会被旧文本顶回去
 *     （实测：模型想把"扬言改人设"那条改干净，拆成 4 条就被拦下）；
 *   - 条数多出 2 条以上、或总字数明显膨胀：拒绝（那才像在编内容）。
 *
 * @returns {string} 拒绝原因；可以采纳时返回空串。
 */
export function consolidationRejectionReason({ isNew = false, existing = [], next = [] } = {}) {
  // 形状护栏先于 isNew：新建模式同样不能收坏结构 —— 否则对象条目会被 String() 成
  // "[object Object]" 落进记忆（isNew 以前直接短路掉这两道检查，2026-10-10 审查 A1）。
  // 结果必须是数组：`{"result":[…]}` 这类坏结构以前会被就地当成 [] 处理，
  // 于是"模型答歪了"和"模型明说没有可保留的"长得一模一样 —— 前者会把印象全清空。
  if (!Array.isArray(next)) return '结果不是 impressions 数组（疑似坏结构）';
  // 非字符串条目（弱模型偶尔返回对象/数字）会把无意义的 `[object Object]` 写进记忆，
  // 而按 String() 计数的字数护栏又看不见它（对象只算 15 个字符），直接拒绝。
  if (next.some((item) => typeof item !== 'string')) return '结果里有非字符串条目（疑似坏结构）';
  if (isNew) return '';
  const prev = Array.isArray(existing) ? existing : [];
  const list = next;
  const prevChars = prev.reduce((n, e) => n + String(e?.content ?? '').length, 0);
  const nextChars = list.reduce((n, e) => n + String(e ?? '').length, 0);
  const grew = nextChars - prevChars;
  if (list.length <= prev.length) {
    // 条数没变多，但字数翻倍地涨 = 在往里塞新内容（每条上限 120 字、最多 5 条，
    // 正常改写不会涨这么多），也拒绝
    if (prevChars > 0 && nextChars > prevChars * 2 + 80) {
      return `结果字数暴涨（${prevChars}→${nextChars} 字），疑似幻觉`;
    }
    return '';
  }
  if (list.length === prev.length + 1 && grew <= Math.max(80, Math.round(prevChars * 0.2))) {
    return '';
  }
  return `结果变多（${prev.length}→${list.length} 条、${prevChars}→${nextChars} 字），疑似幻觉`;
}

/**
 * 聊天记录里可能出现的占位名（非真实昵称）。
 * 来源：历史版本的拍一拍事件把 senderName 硬编码成"（拍一拍事件）"。
 * 取名字时必须跳过，否则记忆里会出现"某人的名字叫（拍一拍事件）"。
 */
const PLACEHOLDER_NAMES = new Set([
  '（拍一拍事件）',
  '(拍一拍事件)',
  '未知',
  '某人'
]);

/**
 * 从模型输出里稳健提取 JSON 对象。
 *
 * 模型并不总会乖乖只吐 JSON，常见变体：
 *   1) ```json\n{...}\n```            —— Markdown 代码块
 *   2) "好的，这是整理结果：\n{...}"   —— 前后带解释文字
 *   3) '{"impressions":[...]}'        —— 用了单引号
 *   4) 结尾多了个逗号                  —— 尾随逗号
 * 原实现只会剥掉"整段被 ``` 包裹"这一种，其余全部解析失败 → 整理静默放弃。
 */
function extractJsonObject(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;

  // 1) 先尝试直接解析
  try { return JSON.parse(text); } catch { /* 继续尝试 */ }

  // 2) 剥掉 ``` 代码块（可能在中间任意位置）
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [];
  if (fence) candidates.push(fence[1].trim());

  // 3) 取第一个 { 到最后一个 } 之间的内容
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(text.slice(first, last + 1));

  for (const cand of candidates) {
    try { return JSON.parse(cand); } catch { /* 继续 */ }
    // 修正常见瑕疵后重试：尾随逗号、单引号
    try {
      const fixed = cand
        .replace(/,\s*([}\]])/g, '$1')          // 尾随逗号
        .replace(/'/g, '"');                     // 单引号 → 双引号
      const parsed = JSON.parse(fixed);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch { /* 继续 */ }
    // 兜底：只抽 impressions 数组
    const arrMatch = cand.match(/"impressions"\s*:\s*\[([\s\S]*?)\]\s*[,}]?/);
    if (arrMatch) {
      try {
        const items = JSON.parse('[' + arrMatch[1].replace(/,\s*$/, '') + ']');
        return { impressions: items };
      } catch { /* 继续 */ }
    }
  }
  return null;
}

function maybeConsolidateMemory(agent, chatKey) {
  try {
    const cfg = getConfig();
    if (!canRun(chatKey)) return;
    if (cfg.memory?.consolidateEnabled === false) return;
    if (agent.paused || agent.aborted) return;
    // 整理是后台付费模型调用，不是"回 @ 的那一句"；当日预算用尽后也要停，
    // 否则 block/degrade 只是挡住了聊天，整理仍会继续花钱（2026-10-20 审查）。
    const budget = budgetStatus(cfg, agent.sessions?.todayUsage?.(todayKey()) || {});
    if (budget.enabled && budget.exceeded) return;
    if (!cfg.api?.model || !cfg.api?.baseUrl) return;   // 没选模型就不整理
    if (agent.consolidating.has(chatKey)) return;
    const st = agent.memory.consolidationState(chatKey);
    // 阈值可配置；这里曾误写成裸标识符 T，导致自动整理彻底失效。
    const minImpressions = Math.max(1,
      Number(cfg.memory?.consolidateMinImpressions) || agent.constructor.MEMORY_THRESHOLDS.memberImpression);
    // 触发条件二选一：
    //   A. 全群印象总数超过阈值
    //   B. 任一成员的印象条数超过上限
    // 只看总数会在"人少"的群里彻底失灵 —— 比如 3 位成员各 1 条，
    // 总数 3 永远够不到阈值，自动整理形同虚设。
    const maxPerMember = Math.max(2, Number(cfg.memory?.maxImpressionsPerMember) || 5);
    if (!shouldAutoConsolidate({
      impressionCount: st.counts?.memberImpression,
      memberCounts: (st.members || []).map((m) => m.count),
      minImpressions,
      maxPerMember
    })) return;
    if (!isWithinActiveHours({ start: '09:30', end: '23:00' }).active) return;
    const minInterval = Math.max(30 * 60 * 1000, Number(cfg.memory?.consolidateMinIntervalMs) || 6 * 60 * 60 * 1000);
    if (Date.now() - (st.lastConsolidatedAt || 0) < minInterval) return;
    agent.consolidateMemoryForChat(chatKey).catch((error) => {
      if (!agent.aborted) log.error(`[memory] 整理 ${chatKey} 失败:`, error?.message ?? error);
    });
  } catch { /* 整理是锦上添花，绝不影响聊天主流程 */ }
}

async function performConsolidation(agent, chatKey, { userIds = null, force = false } = {}) {
  const cfg = getConfig();
  if (!cfg.api?.model || !cfg.api?.baseUrl) throw new Error('模型未配置，无法整理记忆');
  const notes = cfg.memberNotes || {};
  const only = Array.isArray(userIds) && userIds.length
    ? new Set(userIds.map((u) => String(u ?? '').trim()).filter(Boolean))
    : null;

  const stats = scanChatActivity(agent, chatKey);
  const vis = memoryVisibilityOf(cfg);
  // 只要这个人的任何一条印象在当前会话不可见（私聊来源/perChat），就跳过整理：
  // 整理模型看到的是全量印象、写回也会整份替换，混着整理会把不可见内容带进群或删掉。
  const invisibleMembers = [];
  const existing = agent.memory.members(chatKey).filter((member) => {
    const impressions = Array.isArray(member.impressions) ? member.impressions : [];
    if (visibleImpressions(impressions, chatKey, vis).length === impressions.length) return true;
    invisibleMembers.push(member);
    return false;
  });
  // 被可见性排除不等于没有记忆，不能在指定目标或发现新人时重新纳入。
  const invisibleUserIds = new Set(invisibleMembers.map((member) => String(member.userId || '')));
  // 反查名字后 uid 可能指向一个"不在 members(chatKey) 里"的人（只有私聊/其他群来源），
  // invisibleMembers 是在反查前算的，所以必须在 resolve 之后再按最终 impressions 查一次，
  // 否则隐藏来源的正文会被送给整理模型并写进当前群（2026-11-01 复审 P1）。
  const resolvedHasInvisible = (member) => {
    const list = Array.isArray(member?.impressions) ? member.impressions : [];
    return visibleImpressions(list, chatKey, vis).length !== list.length;
  };

  // ── 选出要整理的人 ──
  const targets = [];
  const skipped = invisibleMembers
    .filter((member) => !only || only.has(String(member.userId || '')))
    .map((member) => ({
      userId: member.userId,
      name: member.name,
      reason: '存在当前会话不可见的印象，跳过整理'
    }));
  const skippedUserIds = new Set(skipped.map((item) => String(item.userId || '')));
  // 名字反查可能把一条"可见的遗留名字记录"指到已经进 invisibleUserIds 的 QQ 号上：
  // 这种目标同样不能整理，否则 #resolveIdentity 会把该人的隐藏来源印象一并读出来。
  const skipInvisible = (member) => {
    const uid = String(member.userId || '');
    if (skippedUserIds.has(uid)) return;
    skippedUserIds.add(uid);
    skipped.push({ userId: member.userId, name: member.name, reason: '存在当前会话不可见的印象，跳过整理' });
  };

  // 指定群友但记忆里还没有 → 也要能"新建"印象（这是本功能的关键价值：
  // 聊了 200 条却零印象的人，可以手动让他被分析一次）
  if (only) {
    for (const uid of only) {
      if (invisibleUserIds.has(uid)) continue;
      const found = existing.find((m) => String(m.userId || '') === uid);
      if (found) {
        const resolved = resolveIdentity(agent, chatKey, found, stats, notes);
        if (invisibleUserIds.has(String(resolved.userId || '')) || resolvedHasInvisible(resolved)) {
          skipInvisible(resolved);
          continue;
        }
        targets.push({ ...resolved, isNew: false });
        continue;
      }
      // 记忆里没有这个人：用聊天记录里的名字兜底，允许新建
      const name = stats.uidToName.get(uid) || notes[uid] || '';
      if (!name && !stats.memberMsgCount.get(uid)) {
        skipped.push({ userId: uid, name: '', reason: '聊天记录里没有此人发言' });
        continue;
      }
      targets.push({
        userId: uid,
        name: name || `QQ ${uid}`,
        impressions: [],
        isNew: true
      });
    }
  } else {
    // 先整理记忆里已有的人
    const knownUserIds = new Set(invisibleUserIds);
    // 反查之后，同一个人的两条记录（"只有名字的遗留条目" + 本人的记录）会指向同一个 QQ 号：
    // 必须并成一条再送给模型 —— 分开整理的话，后写回的那条会把前一条的并集结果覆盖掉。
    const targetByUid = new Map();
    for (const mem of existing) {
      const resolved = resolveIdentity(agent, chatKey, mem, stats, notes);
      const uid = String(resolved.userId || '');
      if ((uid && invisibleUserIds.has(uid)) || resolvedHasInvisible(resolved)) {
        // 记进 knownUserIds：否则后面的“发现活跃成员”会把这个刚被跳过的人当新人再整理一次。
        if (uid) knownUserIds.add(uid);
        skipInvisible(resolved);
        continue;
      }
      if (uid) knownUserIds.add(uid);
      if (shouldSkip(agent, resolved, force)) {
        skipped.push({
          userId: resolved.userId,
          name: resolved.name,
          reason: skipReason(agent, resolved)
        });
        continue;
      }
      const dup = uid ? targetByUid.get(uid) : null;
      if (dup) {
        dup.impressions = mergeImpressionLists(dup.impressions, resolved.impressions);
        if (!dup.name && resolved.name) dup.name = resolved.name;
        continue;
      }
      const target = { ...resolved, isNew: false };
      if (uid) targetByUid.set(uid, target);
      targets.push(target);
    }

    // 再"发现"聊天记录里的活跃群友：他们发言很多却没有任何印象。
    // 没有这一步，记忆为空的群（如刚启用记忆的群）点整理只会得到
    // "没有可整理的群友"，功能形同虚设。
    // 两端都夹：只夹下界的话，手输 9999 会存进配置并让"发现新人"事实上永久失效
    const discoverMin = Math.min(500, Math.max(1,
      Number(cfg.memory?.discoverMinMessages) || agent.constructor.DISCOVER_MIN_MESSAGES));
    const discoverMax = Math.min(20, Math.max(1,
      Number(cfg.memory?.discoverMaxMembers) || agent.constructor.DISCOVER_MAX_MEMBERS));
    const discovered = [...stats.memberMsgCount.entries()]
      .filter(([uid, n]) => n >= discoverMin && !knownUserIds.has(uid))
      .sort((a, b) => b[1] - a[1])
      .slice(0, discoverMax);
    for (const [uid, n] of discovered) {
      targets.push({
        userId: uid,
        name: stats.uidToName.get(uid) || notes[uid] || `QQ ${uid}`,
        impressions: [],
        isNew: true,
        discoveredFrom: n
      });
    }
  }

  const skippedNote = skipped.length
    ? `（跳过 ${skipped.length} 位：${skipped.slice(0, 3).map((s) => `${s.name || s.userId} ${s.reason}`).join('；')}${skipped.length > 3 ? ' 等' : ''}）`
    : '';

  if (!targets.length) {
    // 没对象也要记一次时间戳，否则零印象的会话每次运行都会重扫一遍聊天记录
    try { agent.memory.markConsolidated?.(chatKey); } catch { /* 锦上添花 */ }
    return {
      ok: true,
      note: `没有可整理的群友${skippedNote || (only ? '（未指定有效群友）' : '（该群还没有任何群友印象，且聊天记录里没有发言足够多的活跃成员）')}`,
      changed: 0,
      results: [],
      skipped,
      failed: []
    };
  }

  // ── 逐个整理 ──
  const results = [];
  const failed = [];
  let changed = 0;

  for (const mem of targets) {
    assertConsolidationActive(agent);
    assertTimeAllowed();
    const before = mem.impressions.map((e) => e.content);
    try {
      const next = await consolidateOneMember(agent, chatKey, mem, { force, stats });
      if (!next) { failed.push({ userId: mem.userId, name: mem.name, reason: '模型返回无法解析' }); continue; }
      const after = next.impressions.map((e) => e.content);
      const isChanged = after.length !== before.length || after.some((c, i) => c !== before[i]);
      if (isChanged) changed += 1;
      results.push({
        userId: mem.userId,
        name: mem.name,
        before: before.length,
        after: after.length,
        changed: isChanged,
        isNew: !!mem.isNew
      });
    } catch (error) {
      // 停机和时间窗关闭中断整轮，不能把未处理的成员也记上冷却。
      assertConsolidationActive(agent);
      if (error?.code === 'TIME_CONTROL_INACTIVE') throw error;
      failed.push({ userId: mem.userId, name: mem.name, reason: String(error?.message ?? error) });
    }
  }

  assertConsolidationActive(agent);
  assertTimeAllowed();
  const discoveredCount = targets.filter((t) => t.isNew).length;
  const note = buildConsolidateNote({
    total: targets.length, changed, failed, skipped, only, discoveredCount
  });
  // 会话即使全部失败也要冷却，避免每条消息都重试；跨会话共享的成员只标成功者。
  markConsolidated(agent, chatKey, results.map((t) => t.userId).filter(Boolean));
  return { ok: true, note, changed, results, skipped, failed };
}

/** 统计会话里各成员的出现次数与名字（用于身份识别与"新建印象"）。 */
function scanChatActivity(agent, chatKey) {
  const memberMsgCount = new Map();
  const nameMsgCount = new Map();
  const nameToUserId = new Map();
  const nameToUids = new Map();   // 名字 → 出现过的 QQ 号集合：nameToUserId 是"先见到先赢"，看不出重名
  const uidToName = new Map();
  // 同一口径过滤；这份 2000 条快照复用于新建/整理 prompt，避免每个成员再查库。
  const recent = filterBlockedHistory(agent.store.recent(chatKey, { limit: 2000 }), chatKey);
  for (const m of recent) {
    if (m.self || !m.senderId) continue;
    const uid = String(m.senderId);
    memberMsgCount.set(uid, (memberMsgCount.get(uid) || 0) + 1);
    const nm = String(m.senderName || '').trim();
    // 跳过占位名（历史脏数据：拍一拍事件曾把 senderName 写成"（拍一拍事件）"）
    if (nm && !PLACEHOLDER_NAMES.has(nm)) {
      nameMsgCount.set(nm, (nameMsgCount.get(nm) || 0) + 1);
      if (!nameToUserId.has(nm)) nameToUserId.set(nm, uid);
      if (!nameToUids.has(nm)) nameToUids.set(nm, new Set());
      nameToUids.get(nm).add(uid);
      if (!uidToName.has(uid)) uidToName.set(uid, nm);
    }
  }
  return { memberMsgCount, nameMsgCount, nameToUserId, nameToUids, uidToName, recent };
}

/** 确定一个记忆条目的 QQ 号（必要时反查名字并回写记忆文件）。 */
function resolveIdentity(agent, chatKey, mem, stats, notes) {
  const own = String(mem.userId || '').trim();
  let userId = own;
  let impressions = mem.impressions || [];
  let msgCount = userId ? (stats.memberMsgCount.get(userId) || 0) : 0;

  // 只有"自己没带 QQ 号的遗留条目"才按名字反查：条目已经带了号码就以它为准 ——
  // 名字映射是"先见到先赢"的启发式，把一个号码改写成同名另一个人的之后，
  // 这轮整理的结果会写到别人头上（重名时尤其危险）。
  if (!/^\d{1,15}$/.test(userId) && msgCount < agent.constructor.MEMBER_MIN_MESSAGES) {
    for (const name of [notes[userId], mem.name, userId].filter(Boolean)) {
      const uids = stats.nameToUids.get(name);
      // 同名多个号：不敢猜，宁可这条不整理，也不能把印象挂错人
      if (!uids || uids.size !== 1) continue;
      const byName = stats.nameMsgCount.get(name) || 0;
      if (byName < agent.constructor.MEMBER_MIN_MESSAGES) continue;
      const matched = [...uids][0];
      if (matched) {
        userId = matched;
        msgCount = byName;
        try {
          // 合并写入，不能整份替换：这个人名下可能已经有印象（他也在这个群里说过话），
          // replace 会拿这条遗留记录的内容把人家原有的印象全部覆盖掉。
          agent.memory.adoptImpressions(chatKey, userId, mem.name, impressions);
          // 送模型整理的必须是**合并后**的全量印象：否则模型看不到本人原有的印象，
          // 写回时（replace 是整份替换）那些印象会连同这次整理一起消失。
          const merged = agent.memory.getMember(chatKey, userId);
          if (merged?.impressions?.length) impressions = merged.impressions;
        } catch { /* 回写失败不阻塞整理 */ }
      }
      break;
    }
  }
  return { ...mem, userId, impressions, name: mem.name || stats.uidToName.get(userId) || '', msgCount };
}

/** 批量整理时是否跳过某人（指定群友 / 强制模式不跳过）。 */
function shouldSkip(agent, resolved, force) {
  // 没有数字 QQ 号的条目（旧数据里"按名字存"的遗留）无法写回：replaceMember 只接受数字 uid。
  // 必须在**调模型之前**跳过，否则每轮整理都白烧一次调用、再在写回时抛错记成 failed。
  // 这个检查不能放在 force 之后：控制台手动整理默认 force=true，否则每次点都白烧一次。
  if (!/^\d{1,15}$/.test(String(resolved.userId || '').trim())) return true;
  if (force) return false;
  if (resolved.msgCount < agent.constructor.MEMBER_MIN_MESSAGES && !String(resolved.name || '').trim()) return true;
  if (resolved.msgCount < agent.constructor.MEMBER_MIN_MESSAGES && !resolved.impressions.length) return true;
  if (resolved.impressions.length < agent.constructor.MEMBER_MIN_IMPRESSIONS) return true;
  return false;
}

function skipReason(agent, resolved) {
  if (!/^\d{1,15}$/.test(String(resolved.userId || '').trim())) {
    return '这条历史印象只有名字、没有 QQ 号，无法合并（不消耗模型调用）';
  }
  if (resolved.impressions.length < agent.constructor.MEMBER_MIN_IMPRESSIONS) return '没有印象';
  if (resolved.msgCount < agent.constructor.MEMBER_MIN_MESSAGES) return '聊天记录出现不足 3 条';
  return '无法确认身份';
}

/** 生成人话总结：区分"整理过但没变化"与"真的失败了"。 */
function buildConsolidateNote({ total, changed, failed, skipped, only, discoveredCount = 0 }) {
  const skippedNote = skipped.length
    ? `（跳过 ${skipped.length} 位：${skipped.slice(0, 3).map((s) => `${s.name || s.userId} ${s.reason}`).join('；')}${skipped.length > 3 ? ' 等' : ''}）`
    : '';
  const head = only ? '已整理指定群友' : '已整理';
  const discoverNote = discoveredCount > 0 ? `（其中 ${discoveredCount} 位是新建印象）` : '';
  const body = changed > 0
    ? `${head} ${total} 位${discoverNote}，其中 ${changed} 位印象有更新`
    : `${head} ${total} 位${discoverNote}，内容无需改动（印象已足够精简）`;
  const failNote = failed.length
    ? `；${failed.length} 位失败（已保留原印象）`
    : '';
  return body + failNote + skippedNote;
}

/** 记录整理时间，供冷却判断使用。 */
function markConsolidated(agent, chatKey, userIds) {
  const now = Date.now();
  try {
    agent.memory.markConsolidated(chatKey, now, userIds);
  } catch (error) {
    log.warn('[memory] 记录整理时间失败:', error?.message ?? error);
  }
}

/**
 * 整理单个群友的印象。
 *
 * 两种模式：
 *   - 整理模式（已有印象）：合并重复、删过时，只减不增，绝不发明新事实
 *   - 新建模式（isNew，针对零印象的活跃群友）：读他最近的发言，提炼长期印象
 *
 * 新建模式是本功能的关键补充：实测有群友聊了 200+ 条却零印象，
 * 而模型日常几乎不主动调 memory_append —— 没有这个入口就永远补不上。
 */
async function consolidateOneMember(agent, chatKey, mem, { force = false, stats = null } = {}) {
  const existing = mem.impressions || [];
  const isNew = !!mem.isNew || (!existing.length && !!force);

  const { system, user } = isNew
    ? buildNewImpressionPrompt(agent, chatKey, mem, stats)
    : buildConsolidatePrompt(agent, mem, chatKey, stats);

  const res = await memoryChat(agent, [
    { role: 'system', content: system },
    { role: 'user', content: user }
  ], agent.memoryAbort.signal);
  assertConsolidationActive(agent);
  assertTimeAllowed();

  const parsed = extractJsonObject(String(res?.message?.content ?? ''));
  if (!parsed) {
    log.warn(`[memory] ${isNew ? '新建' : '整理'} ${chatKey}/${mem.userId || mem.name} 结果无法解析为 JSON，本轮放弃`);
    if (process.env.QQ_AGENT_DEBUG_MEMORY) {
      log.warn('[memory][debug] 原始返回 =', JSON.stringify(String(res?.message?.content ?? '')).slice(0, 1500));
    }
    return null;
  }

  // 兜底：模型仍可能把【对象信息】抄进输出。只过滤精确的元信息前缀，
  // 不误删正常印象；过滤在护栏之前做，避免多出的元信息行把"结果变多"护栏触发。
  const META_PREFIXES = ['群友 QQ：', '当前名字：', '今天：', '身份：这是机器人管理员本人'];
  const isMetaImpression = (value) => typeof value === 'string'
    && META_PREFIXES.some((prefix) => value.trim().startsWith(prefix));
  const hadMetaLines = Array.isArray(parsed.impressions) && parsed.impressions.some(isMetaImpression);
  const parsedImpressions = Array.isArray(parsed.impressions)
    ? parsed.impressions.filter((item) => !isMetaImpression(item))
    : parsed.impressions;
  // 只抄回元信息、没有任何有效条目：这是模型答歪了，不是"用户没有可保留的印象"。
  // 继续写回会把现有印象整份清空（2026-11-01 issue #27）。
  if (hadMetaLines && Array.isArray(parsedImpressions) && parsedImpressions.length === 0) {
    log.warn(`[memory] 整理 ${chatKey}/${mem.userId} 放弃：模型只返回了对象信息，保留原印象`);
    return null;
  }
  const raw = Array.isArray(parsedImpressions) ? parsedImpressions : [];
  const maxKeep = Number(getConfig().memory?.maxImpressionsPerMember) || 5;

  const rejection = consolidationRejectionReason({ isNew, existing, next: parsedImpressions });
  if (rejection) {
    log.warn(`[memory] 整理 ${chatKey}/${mem.userId} 放弃：${rejection}`);
    return null;
  }

  // 整理期间控制台可能改了记忆：写回前必须重读当前值，不能拿 await 之前的快照写回。
  // 这样"整理中途删掉/改掉手工条目"不会被旧快照复活（复审 P2）。
  const snapshotTexts = new Set(existing.map((e) => String(e?.content ?? '').trim()));
  const currentRow = (agent.memory.members(chatKey) || [])
    .find((m) => String(m?.userId || '') === String(mem.userId || ''));
  if (!isNew && !currentRow) {
    // 整理期间管理员把这个人的记忆删了：不能拿 await 前的 existing 旧快照复活它。
    log.warn(`[memory] 整理 ${chatKey}/${mem.userId} 放弃：整理期间记忆已被删除`);
    return null;
  }
  if (!isNew && !(Array.isArray(currentRow?.sourceChatKeys) ? currentRow.sourceChatKeys : [])
    .includes(String(chatKey || '').trim())) {
    log.warn(`[memory] 整理 ${chatKey}/${mem.userId} 放弃：记忆来源已不含当前会话`);
    return null;
  }
  const currentImpressions = currentRow?.impressions || existing;
  // 控制台手写的（origin=manual）条目是用户的明确输入，模型无权改写/删除。
  // 不依赖模型"听话"：写回前强制把**当前**手工条目并进结果，且不占模型输出的配额。
  // replace 对正文逐字相同的条目会沿用旧 origin，所以 manual 来源不会丢（issue #55）。
  const manualContents = [...new Set(currentImpressions
    .filter((e) => String(e?.origin || '') === 'manual')
    .map((e) => String(e?.content ?? '').trim())
    .filter(Boolean))];
  // 存储层单次 replace 上限跟 memory.maxImpressionsPerPerson（默认 50）走；
  // 手工条目已经占满时无法再塞自动条目，宁可跳过本轮整理，也不能让 replace 把用户写的尾部静默截掉（复审 P2）。
  const manualLimit = Math.max(5, Math.min(200, Math.round(Number(getConfig().memory?.maxImpressionsPerPerson) || 50)));
  if (manualContents.length >= manualLimit) {
    log.warn(`[memory] 整理 ${chatKey}/${mem.userId} 跳过：手工印象已有 ${manualContents.length} 条（存储上限 ${manualLimit}），先人工清理再整理`);
    return null;
  }
  // 模型有时会把整理前看到的 "（记于 …）" 尾注一起抄回来；不归一化就会在手工条目旁边
  // 多出一条"内容相同但来源是 consolidated"的副本（issue #55 的第 4 条）。
  const impressionKey = (text) => String(text ?? '')
    .replace(/（记于[^）]*）\s*$/, '')
    .replace(/\(记于[^)]*\)\s*$/, '')
    .trim();
  const manualKeys = new Set(manualContents.map(impressionKey));
  // 整理期间被删/改掉的手工条目：模型可能把旧正文抄回来，按旧 key 一并挡掉，避免复活。
  const staleManualKeys = new Set(existing
    .filter((e) => String(e?.origin || '') === 'manual')
    .map((e) => impressionKey(String(e?.content ?? '').trim()))
    .filter((key) => key && !manualKeys.has(key)));
  const blockedManualKeys = new Set([...manualKeys, ...staleManualKeys]);
  const preClean = raw
    .map((s) => String(s ?? '').trim())
    .filter(Boolean)
    .filter((content) => !blockedManualKeys.has(impressionKey(content)))
    .map((content) => safeSlice(content, 120));
  const verifiedConsolidation = filterVerifiedImpressions(preClean, {
    existingImpressions: currentImpressions,
    userId: mem.userId,
    enabled: getConfig().maibot?.factVerifier?.enabled !== false
  });
  let clean = verifiedConsolidation.kept.slice(0, maxKeep);
  if (preClean.length > 0 && clean.length === 0) {
    // 整理产出全部被核验器拦下时，保留原自动印象而非整表清空（防止误拦截导致记忆蒸发）。
    log.warn(`[memory] ${chatKey} ${mem.userId} 整理结果 ${preClean.length} 条均未通过事实核验，保留原有自动印象`);
    clean = currentImpressions
      .filter((e) => e?.origin !== 'manual' && !blockedManualKeys.has(impressionKey(String(e?.content ?? '').trim())))
      .map((e) => String(e?.content ?? '').trim())
      .filter(Boolean)
      .slice(0, maxKeep);
  }

  // ⚠️ 整理期间的 `memory_append` 不能被这次写回整表覆盖（2026-10-04 全面复审 P2 实测：
  // 快照是上面 await 之前取的，模型跑完这一分钟里新写进去的印象会被 replaceMember 静默抹掉）。
  // 写回前重读一次当前值，把「快照里没有、现在有」的条目并回去；模型对已有条目的
  // 增删改照旧生效（那正是整理要做的事），只补它看不见的那部分。
  const appendedDuring = currentImpressions
    .map((e) => String(e?.content ?? '').trim())
    .filter((t) => t && !snapshotTexts.has(t) && !blockedManualKeys.has(impressionKey(t)));
  // 配额顺序：手工条目 > 整理期间新增 > 模型输出。手工条目超过 maxKeep 时也全保留
  // （用户明确写下的内容比"每人最多 5 条"的软上限优先；存储层上限见 memory.maxImpressionsPerPerson）。
  const fixed = [...manualContents];
  let mergedCount = 0;
  for (const text of appendedDuring) {
    if (fixed.length >= maxKeep) break;
    if (fixed.includes(text)) continue;
    fixed.push(safeSlice(text, 120));
    mergedCount += 1;
  }
  const room = Math.max(0, maxKeep - fixed.length);
  const merged = [...fixed, ...clean.slice(0, room)];
  if (mergedCount) {
    log.info(`[memory] 整理 ${chatKey}/${mem.userId}：并回整理期间新增的 ${mergedCount} 条印象`);
  }
  if (manualContents.length) {
    log.info(`[memory] 整理 ${chatKey}/${mem.userId}：保留 ${manualContents.length} 条手工印象`);
  }

  return agent.memory.replaceMember(chatKey, mem.userId, mem.name, merged);
}

/** 整理模式：合并/删减已有印象。 */
function buildConsolidatePrompt(agent, mem, chatKey, stats = null) {
  // 与"今天"同口径（上海）：原来用 UTC，凌晨产生的印象在模型眼里会算成前一天。
  // 坏时间戳（负数/纳秒级/超范围）必须先夹住：toISOString 碰到 Invalid Date 会抛 RangeError，
  // 这条人物会因此永远整理不了（异常被记成 failed，坏值本身没人清理）。
  // 上界要扣掉时区偏移：格式化时会再加 ZONE_OFFSET_MS，贴着 8.64e15 的值加完就溢出成 Invalid Date
  const clampTs = (t) => {
    const raw = Number(t) || 0;
    return Number.isFinite(raw) && raw > 0 && raw <= 8.64e15 - ZONE_OFFSET_MS ? raw : 0;
  };
  const fmtTs = (t) => {
    const at = clampTs(t);
    return at ? new Date(at + ZONE_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' ') : '日期未知';
  };
  const cfg = getConfig();
  // 整理这次调用是"另一个进程"：它看不到角色卡，也不知道谁是管理员。
  // 不点明身份的话，"他改人设、问人设"就容易被写成性格缺陷（"扬言改人设提示词"就是这么来的）。
  const ownerUin = String(cfg?.admin?.ownerUin || '').trim();
  // 必须挡住"两边都是空串"：没配管理员时 '' === '' 会把匿名遗留条目当成管理员本人
  const isOwner = Boolean(ownerUin) && ownerUin === String(mem.userId || '').trim();
  // 要算"90 天前"就得知道今天，整理这次调用看不到别的时间来源
  const today = todayKey();
  // 已有印象的人也要能看到最近的发言：否则整理只能合并/删除，结构上无法变丰富
  // （2026-11-01 插件仓库 issue #25）。只取该成员最近 30 条、每条 200 字，作为补充证据。
  const rows = Array.isArray(stats?.recent) ? stats.recent : filterBlockedHistory(agent.store.recentBySender(chatKey, String(mem.userId || ''), 30), chatKey);
  const sample = chatKey ? rows.filter((m) => String(m?.senderId || '') === String(mem.userId || '')).slice(-30).map((m) => safeSlice(String(m.text || ''), 200)).filter(Boolean) : [];
  // 元信息和印象条目必须分开：0.9.12/0.9.13 加了子标题后，元信息成了"子标题前的
  // 孤立段落"，模型会把它们当印象抄回库里（2026-11-01 插件仓库 issue #27 实测）。
  const metaLines = [`群友 QQ：${sanitizeUserText(String(mem.userId || ''))}`, `当前名字：${sanitizeUserText(String(mem.name || ''))}`, `今天：${today}（Asia/Shanghai）`];
  if (isOwner) metaLines.push('身份：这是机器人管理员本人（设置角色卡、管这台机器人的人）');
  const entryLines = [];
  const manual = (mem.impressions || []).filter((e) => String(e?.origin || '') === 'manual');
  const automatic = (mem.impressions || []).filter((e) => String(e?.origin || '') !== 'manual');
  const pushEntry = (e) => {
    const created = clampTs(e.createdAt);
    const observed = clampTs(e.lastObservedAt);
    entryLines.push(`- ${sanitizeUserText(e.content)}（记于 ${fmtTs(created)}${observed && observed !== created ? `，最近观察到 ${fmtTs(observed)}` : ''}）`);
  };
  if (manual.length) {
    entryLines.push('', '【手工印象：用户亲自写的，必须原样逐字保留，不得改写、合并或删除】');
    manual.forEach(pushEntry);
  }
  if (automatic.length) {
    entryLines.push('', '【自动积累的印象：可以按下面的规则合并、改写或删除】');
    automatic.forEach(pushEntry);
  }
  const maxKeep = Number(cfg.memory?.maxImpressionsPerMember) || 5;
  return {
    system: '你是聊天机器人的记忆整理模块，负责整理对某一位群友的长期印象。你只做合并、改写与删除，或依据【最近的发言】做有原文依据的补充；绝不发明任何新事实。输出必须是严格的 JSON 对象，不要 Markdown 代码块，不要任何解释文字。格式：{"impressions":["…"]}',
    user: [
      '下面是机器人对一位群友的全部印象，请整理：',
      '1. 把同义/重复的印象合并成一条。冲突时以**最近观察到的**为准；拿不准就保留较新的一条，别自己裁量。',
      '2. 明显过时、矛盾、或一次性事件（不会再次影响相处）的印象删除。',
      '3. 只有被反复观察到、或对方明确说出来的，才算稳定特征；只出现过一次的拌嘴、玩笑、临时要求，不要升级成"他是什么人"。',
      '4. 很久没再被观察到（记于/观察到都在 90 天前）、近期也没新证据提到的，直接删掉。',
      `5. 最多保留 ${maxKeep} 条，每条不超过 120 字。`,
      '6. 只写可观察的事实与偏好（爱聊什么、什么口气、玩什么梗、有哪些雷点），不写评价、不揣测动机：',
      '   写"会反复问人设、爱逗人表演"，不要写"想掌控设定""扬言改人设""喜欢试探规则"这类带立场的说法。',
      '7. 如果写的是管理员本人：他改人设、问人设、逗你玩都是本职，不是"试探"或"施压"，照事实记就行。',
      '8. 【手工印象】段里的每一条都必须原样逐字出现在输出里：不得改写、合并、删除，也不受第 1-7 条约束；输出时只写正文，不要带段标题。',
      ...(sample.length ? [
        '9. 可以依据【最近的发言】补充稳定特征，但每条必须有原文依据；不要逐条复述、不要记流水账。'
          + '已有印象已满时，用有近期证据的稳定特征替换过时/重复条目，不要为凑数新增。'
      ] : []),
      '原则：所有信息只能来自原文，语义不变，宁少勿错；没有可保留的时输出空数组。',
      '',
      '【对象信息】（只用于判断身份与时间，不是印象条目；不要写进输出）',
      ...metaLines,
      '',
      '【需要整理的印象】（下面以「- 」开头的才是印象条目）',
      ...entryLines,
      ...(sample.length ? [
        '',
        '【最近的发言】（只作补充证据，不要逐条复述）',
        ...sample
      ] : []),
    ].join('\n')
  };
}

/** 新建模式：从聊天记录里提炼对某人的长期印象。 */
function buildNewImpressionPrompt(agent, chatKey, mem, stats = null) {
  const maxKeep = Number(getConfig().memory?.maxImpressionsPerMember) || 5;
  const uid = String(mem.userId || '');
  const safeName = sanitizeUserText(safeSlice(String(mem.name || ''), 60));
  const recent = Array.isArray(stats?.recent) ? stats.recent : filterBlockedHistory(agent.store.recent(chatKey, { limit: 2000 }), chatKey);
  const sample = recent.filter((m) => !m.self && String(m.senderId) === uid).slice(-40).map((m) => safeSlice(String(m.text || ''), 200)).filter(Boolean);

  return {
    system: '你是聊天机器人的记忆模块，负责从聊天记录里提炼对某一位群友的长期印象。只提炼"以后跟这个人打交道用得上"的稳定特征，严格依据给定的发言，不要编造。输出必须是严格的 JSON 对象，不要 Markdown 代码块，不要任何解释文字。格式：{"impressions":["…"]}',
    user: [
      `下面是群友（QQ ${uid}${(safeName && `，名字 ${safeName}`) || ''}${(uid && String(getConfig()?.admin?.ownerUin || '').trim() === uid) ? '，**这是机器人管理员本人**（设置角色卡、管这台机器人的人）' : ''}）最近的部分发言，请提炼对他的长期印象：`,
      '1. 只保留稳定特征：说话风格、爱玩的梗、常聊话题、雷点、身份关系。',
      '2. 不要记一次性事件、临时话题，也不要记录流水账。',
      `3. 最多 ${maxKeep} 条，每条不超过 120 字，用第一人称视角（"他/她…"）。`,
      '4. 只写可观察的事实与偏好，不写评价、不揣测动机：写"爱反复问人设、爱逗人表演"，',
      '   不要写"想掌控设定""扬言改人设""喜欢试探规则"这类带立场的说法。',
      '5. 宁少勿错：信息不足就少写，不要脑补。',
      '6. 若实在提炼不出任何稳定特征，输出空数组。',
      '',
      sample.length ? sample.join('\n') : '（没有抓到该群友的发言）'
    ].join('\n')
  };
}

/**
 * 记忆整理专用模型调用。
 * useChatModel=true 时跟随聊天模型（cfg.api.*）；
 * false 时使用 cfg.memory.provider/model 指向的目录模型（端点/密钥取自 providers）。
 */
async function memoryChat(agent, messages, signal = null) {
  const cfg = getConfig();
  const mem = cfg.memory || {};
  if (mem.useChatModel !== false) {
    // 记忆整理 = 判断/总结类任务（与聊天、写作可各自设思考档位）。
    const response = await chatCompletion({ messages, temperature: 0.2, purpose: 'judge', signal });
    recordExternalUsage(agent, response);
    return response;
  }
  const p = mem.provider === MAGPIE_PROVIDER_ID
    ? { baseURL: normalizeMagpieConfig(cfg.magpie).baseUrl, apiKey: resolveMagpieApiKey(cfg) }
    : currentProviders().find((x) => x.id === mem.provider);
  if (!p?.baseURL || !p?.apiKey || !mem.model) {
    throw new Error('记忆整理专用模型未配置：请在设置 → 记忆里选择提供商与模型');
  }
  const response = await chatCompletion({
    messages,
    temperature: 0.2,
    purpose: 'judge',
    signal,
    overrides: { baseUrl: p.baseURL, apiKey: p.apiKey, model: mem.model, timeoutMs: 180000 }
  });
  recordExternalUsage(agent, response, mem.model);
  return response;
}

/** 非会话模型调用（记忆整理）计入今日台账：此前整条链路对用量完全透明（2026-10-07 复审 P3）。 */
function recordExternalUsage(agent, response, model = '') {
  try {
    const usage = emptyUsage();
    addUsage(usage, response?.usage);
    usage.calls = 1;
    const vendor = response?.originBaseUrl
      ? vendorOfBaseUrl(getConfig(), response.originBaseUrl) : '';
    agent.sessions?.recordExternalUsage?.(usage, { model: model || response?.model || '', vendor, feature: 'memory-consolidation' });
  } catch { /* 记账失败不影响主流程 */ }
}

export {
  maybeConsolidateMemory, performConsolidation
};
