import { minuteOfDayInZone, sanitizeUserText } from '../core/util.js';

export const HOUR_MS = 60 * 60 * 1000;

export function cleanText(value, max = 1000) {
  // 双保险：数据源头（qzone-feed.js 的 compact）已过 sanitizeUserText，
  // 拼进互动决策提示词前再过一次 —— 昵称等字段可能绕过 compact 直达这里。
  return sanitizeUserText(String(value ?? '').replace(/\0/g, '').replace(/[ \t]+/g, ' ').trim()).slice(0, max);
}

export function interactionError(code, message, httpStatus = 409) {
  return Object.assign(new Error(message), { code, httpStatus });
}

// ── 活跃时段（本功能专用）：窗口外不阅览动态，也不影响聊天回复 ──

function activeHoursMinute(value) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value ?? ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** 解析 {start:'08:00', end:'23:00'}；缺省或非法 = 全天可用。 */
function normalizeActiveHours(raw) {
  const start = activeHoursMinute(raw?.start);
  const end = activeHoursMinute(raw?.end);
  if (start == null || end == null || start === end) return null;
  return { start, end };
}

/** 当前是否在活跃时段内；不在时给出下一次进入窗口的时间。 */
export function activeHoursState(hours, now) {
  if (!hours) return { active: true, nextActiveAt: 0 };
  const minute = minuteOfDayInZone(now);
  const wrap = hours.start > hours.end;
  const active = wrap
    ? minute >= hours.start || minute < hours.end
    : minute >= hours.start && minute < hours.end;
  if (active) return { active: true, nextActiveAt: 0 };
  const delta = minute < hours.start ? hours.start - minute : 1440 - minute + hours.start;
  return { active: false, nextActiveAt: now + delta * 60000 };
}

export function normalizeOptions(raw) {
  return {
    enabled: raw.enabled === true,
    startupCatchup: raw.startupCatchup === true,
    activeHours: normalizeActiveHours(raw.activeHours),
    feedIntervalMinutes: Math.min(1440, Math.max(5, Number(raw.feedIntervalMinutes) || 60)),
    feedIntervalMinMinutes: raw.feedIntervalMinMinutes != null && Number.isFinite(Number(raw.feedIntervalMinMinutes))
      ? Math.min(1440, Math.max(5, Number(raw.feedIntervalMinMinutes)))
      : null,
    feedIntervalMaxMinutes: raw.feedIntervalMaxMinutes != null && Number.isFinite(Number(raw.feedIntervalMaxMinutes))
      ? Math.min(1440, Math.max(5, Number(raw.feedIntervalMaxMinutes)))
      : null,
    replyIntervalMinutes: Math.min(1440, Math.max(1, Number(raw.replyIntervalMinutes) || 5)),
    replyIntervalMinMinutes: raw.replyIntervalMinMinutes != null && Number.isFinite(Number(raw.replyIntervalMinMinutes))
      ? Math.min(1440, Math.max(1, Number(raw.replyIntervalMinMinutes)))
      : null,
    replyIntervalMaxMinutes: raw.replyIntervalMaxMinutes != null && Number.isFinite(Number(raw.replyIntervalMaxMinutes))
      ? Math.min(1440, Math.max(1, Number(raw.replyIntervalMaxMinutes)))
      : null,
    skipProbability: Math.min(0.9, Math.max(0, Number(raw.skipProbability) || 0)),
    feedFetchCount: Math.min(50, Math.max(1, Number(raw.feedFetchCount) || 30)),
    ownPostCount: Math.min(30, Math.max(1, Number(raw.ownPostCount) || 10)),
    maxAgeHours: Math.min(24 * 30, Math.max(1, Number(raw.maxAgeHours) || 72)),
    maxBatchItems: Math.min(50, Math.max(1, Number(raw.maxBatchItems) || 20)),
    maxLikesPerRun: Math.min(20, Math.max(0, Number(raw.maxLikesPerRun) || 0)),
    maxCommentsPerRun: Math.min(10, Math.max(0, Number(raw.maxCommentsPerRun) || 0)),
    maxRepliesPerRun: Math.min(20, Math.max(0, Number(raw.maxRepliesPerRun) || 0)),
    commentMaxChars: Math.min(200, Math.max(5, Number(raw.commentMaxChars) || 60)),
    replyMaxChars: Math.min(200, Math.max(5, Number(raw.replyMaxChars) || 60)),
    allowLikes: raw.allowLikes !== false,
    allowComments: raw.allowComments !== false,
    allowReplies: raw.allowReplies !== false,
    actionDelayMinMs: Math.min(10000, Math.max(0, Number(raw.actionDelayMinMs) || 0)),
    actionDelayMaxMs: Math.min(15000, Math.max(0, Number(raw.actionDelayMaxMs) || 0)),
    maxDecisionRounds: Math.min(5, Math.max(1, Number(raw.maxDecisionRounds) || 3))
  };
}

export function detailIntervalMs(ageMs, cfg) {
  return ageMs < 6 * HOUR_MS
    ? cfg.replyIntervalMinutes * 60000
    : (ageMs < 24 * HOUR_MS ? 30 * 60000 : 2 * HOUR_MS);
}

export function pollDue(state, cfg, now, hasFeedRange, hasReplyRange) {
  const feedDue = hasFeedRange && state.nextFeedPollAt
    ? now >= state.nextFeedPollAt
    : (!state.lastFeedPollAt || now - state.lastFeedPollAt >= cfg.feedIntervalMinutes * 60000);
  const replyDue = hasReplyRange && state.nextReplyPollAt
    ? now >= state.nextReplyPollAt
    : (!state.lastReplyPollAt || now - state.lastReplyPollAt >= cfg.replyIntervalMinutes * 60000);
  return { feedDue, replyDue };
}

export function nextDelayMs(state, cfg, finishedAt, hasFeedRange, hasReplyRange) {
  const nextFeed = hasFeedRange && state.nextFeedPollAt
    ? state.nextFeedPollAt
    : state.lastFeedPollAt + cfg.feedIntervalMinutes * 60000;
  const nextReply = hasReplyRange && state.nextReplyPollAt
    ? state.nextReplyPollAt
    : state.lastReplyPollAt + cfg.replyIntervalMinutes * 60000;
  const dueDelay = Math.max(1000, Math.min(nextFeed, nextReply) - finishedAt);
  // 连续失败退避：1→2 分钟、2→4 分钟…最多 30 分钟；成功一次即清零
  const streak = Math.min(6, Number(state.failStreak) || 0);
  const backoff = streak ? Math.min(30, 2 ** streak) * 60000 : 0;
  return Math.max(dueDelay, backoff);
}
