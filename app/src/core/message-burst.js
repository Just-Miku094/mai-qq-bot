// 同一发送者连续消息的分组与直接互动合并窗口。
// 只做纯函数，避免把逻辑塞进已经到行数上限的 orchestrator/store。
const MAX_DIRECT_WAIT_MS = 5000;

function senderOf(entry) {
  return String(entry?.senderId || '').trim();
}

/**
 * 按发送者把**连续**消息分组；中间有人插话就断开。
 * 同一发送者的相邻两条时间差超过 maxGapMs 也断开（默认 60 秒，覆盖一个批次内的连发）。
 */
export function groupMessageBursts(entries = [], { maxGapMs = 60_000 } = {}) {
  const groups = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry) continue;
    const senderId = senderOf(entry);
    const ts = Number(entry.ts) || 0;
    const last = groups[groups.length - 1];
    const prev = last?.entries[last.entries.length - 1];
    const prevTs = Number(prev?.ts) || 0;
    const gap = ts && prevTs ? ts - prevTs : 0;
    const same = Boolean(last && senderId && senderId === last.senderId
      && gap >= 0 && gap <= Math.max(0, Number(maxGapMs) || 0));
    if (same) last.entries.push(entry);
    else groups.push({ senderId, entries: [entry] });
  }
  return groups;
}

/** 这批里有没有同一发送者的连续消息。 */
export function hasBurst(entries = []) {
  return groupMessageBursts(entries).some((group) => group.entries.length >= 2);
}

/** 给会话/决策解释用的轻量摘要，不携带正文。 */
export function burstMeta(entries = []) {
  const groups = groupMessageBursts(entries).filter((group) => group.entries.length >= 2);
  return {
    burstGroups: groups.length,
    burstMessages: groups.reduce((total, group) => total + group.entries.length, 0),
    burstSenders: groups.map((group) => group.senderId).filter(Boolean).slice(0, 8)
  };
}

/**
 * 直接互动（@/引用/拍一拍/私聊）的合并窗口。
 * 群聊在 300ms 内连发很容易被拆成两轮，因此单独给 1200ms；私聊保持原来的快速首响。
 */
export function directWakeDelayFor(chatKey, cfg = {}) {
  const group = String(chatKey || '').startsWith('group:');
  const burstEnabled = cfg?.conversation?.burstMergeEnabled !== false;
  const key = group && burstEnabled ? 'burstMergeDelayMs' : 'directWakeDelayMs';
  const fallback = group && burstEnabled ? 1200 : 300;
  const value = Number(cfg?.[key]);
  return Math.max(0, Math.min(MAX_DIRECT_WAIT_MS, Number.isFinite(value) ? value : fallback));
}
export function isPureVisualMessage(msg) {
  if (!msg || typeof msg !== 'object' || msg.self) return false;
  const text = String(msg.text || '').trim();
  const hasVisualSeg = Array.isArray(msg.segments)
    && msg.segments.some((s) => s?.type === 'image' || s?.type === 'mface' || s?.type === 'bface');
  const hasVisualMedia = Array.isArray(msg.media)
    && msg.media.some((m) => m?.kind === 'image' || m?.kind === 'sticker');
  const hasVisualPlaceholder = /\[(图片|表情包|动画表情)\]/.test(text);
  if (!hasVisualSeg && !hasVisualMedia && !hasVisualPlaceholder) return false;
  const stripped = text
    .replace(/\[(图片|表情包|动画表情|回复[^\]]*|at[^\]]*)\]/gi, ' ')
    .replace(/@\S+/g, ' ')
    .trim();
  return stripped.length === 0;
}

/**
 * 纯图/纯表情连发宽限窗口：
 * 群友常先发图，1~3 秒后再补一句“这是谁/看看这个”。仅当队列末尾是纯视觉消息且未关闭开关时延长到 3.8s；
 * 一旦随后文字消息到来（末尾不再是纯图），scheduleWake 会用正常 directDelay（0.3s/1.2s）覆盖缩短。
 */
export function imageBurstGraceDelayFor(chatKey, cfg = {}, pendingEntries = []) {
  if (cfg?.conversation?.imageBurstGraceEnabled === false) return null;
  const list = Array.isArray(pendingEntries) ? pendingEntries.filter((m) => m && !m.self) : [];
  if (!list.length) return null;
  if (!isPureVisualMessage(list[list.length - 1])) return null;
  const raw = Number(cfg?.conversation?.imageBurstGraceMs);
  const grace = Math.max(1200, Math.min(8000, Number.isFinite(raw) ? raw : 3800));
  return Math.max(directWakeDelayFor(chatKey, cfg), grace);
}
