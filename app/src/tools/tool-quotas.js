import { DATA_DIR, getConfig } from '../core/config.js';
import { fishBudget } from '../llm/fish-request.js';
import { ttsServiceOf } from '../llm/tts-presets.js';
import { platformQuotaLimit } from '../core/platform-gates.js';
import { createQuota } from '../core/quota.js';

// 生图闸门（按张计费，全局；#9 那套双闸在这里只用全局侧 —— 一张图的钱与"哪个群要的"无关，
// 但额度按会话记账便于排查，且 perChat 不设限）
const imageQuota = createQuota({ windowMs: 3600_000 });
/** 仅供测试：清空生图闸门的记录（与 audio-transcribe 导出 consumeAsrQuota 同一用意）。 */
export function resetImageQuotaForTest() {
  imageQuota.reset();
}

// 平台互动类动作的闸门：贴表情 / 改签名·在线状态 / 改备注都是"账号侧可见"的写入，
// 且都不经过发送队列的限频（没有 outbox、没有每分钟上限），所以在这里单独封顶，
// 防模型抽风把这些动作刷成噪音（群友会在 QQ 通知里看到资料变动）。
const reactionQuota = createQuota({ windowMs: 3600_000 });      // 贴表情：每小时封顶
const profileQuota = createQuota({ windowMs: 24 * 3600_000 });  // 签名/在线状态：每天封顶
const remarkQuota = createQuota({ windowMs: 24 * 3600_000 });   // 备注：每天封顶
const avatarQuota = createQuota({ windowMs: 7 * 24 * 3600_000 }); // 换头像：**每周**封顶（窗口 7 天 —— 真人按周/月换头像，
// "每天 1 次"一周也能换 7 次，挡不住"太勤"）
// 相册互动（点赞/评论）：与贴表情同档的"轻互动"，但评论是**所有人都看得到的公开内容**，
// 所以卡得更紧（2026-10-07 独立审计发现：点赞/评论此前既不走发送队列也没有任何闸门 ——
// 模型一轮里连刷 N 次会全部落到 QQ）。
const albumWriteQuota = createQuota({ windowMs: 3600_000 });
// 私聊文本文件：文件比消息显眼，且内容可能很大；默认每天 10 个。
const privateFileQuota = createQuota({ windowMs: 24 * 3600_000 });
// TTS 按字符/按次计费，且合成发生在发送限频之前；和 ASR/生图一样必须有独立闸门。
// 默认每会话 6 条/小时、全局 30 条/小时，可用 tts.maxPerHour / tts.maxPerHourPerChat 覆盖。
const voiceQuota = createQuota({ windowMs: 3600_000 });

// 提示词阶段只看额度。生成完台词后再检查，Fish 的跨进程额度在实际请求前原子占用。
export function checkVoiceQuota(tts, chatKey, consume = false, now = Date.now()) {
  const max = (n, fallback) => Number.isFinite(Number(n)) && Number(n) >= 1 ? Math.floor(Number(n)) : fallback;
  voiceQuota.configure({ globalMax: max(tts?.maxPerHour, 30), perChatMax: max(tts?.maxPerHourPerChat, 6) });
  const hourly = voiceQuota.peek(chatKey, now);
  if (!hourly.ok) return hourly;
  if (ttsServiceOf(tts)?.provider === 'fish') {
    const window = fishBudget(DATA_DIR).peek();
    if (!window.ok) return window;
  }
  return consume ? voiceQuota.tryConsume(chatKey, now) : hourly;
}

// ctx 只属于本轮工具循环；新一轮即使复用 session，也不合并独立的提醒请求。
const recurringRemindersByContext = new WeakMap();
const reminderSnapshot = (item) => JSON.stringify([
  item.chatKey, item.text, item.createdBy, item.targetName, item.repeat, item.quiet
]);
// "每群每天一次"类动作的去重表（群签到：重复签没有意义；群待办：同一条消息重复设也没意义）。
// dayKey 是上海自然日，跨日自然失效，不需要定时器。resetPlatformQuotasForTest 会一起清。
const signedDayByChat = new Map();     // chatKey -> 'YYYY-MM-DD'
const todoDayByChat = new Map();       // chatKey -> { day, mids:Set<string>, count }
const TODO_PER_GROUP_PER_DAY = 3;

/** 仅供测试：清空平台互动闸门与去重表。 */
export function resetPlatformQuotasForTest() {
  reactionQuota.reset();
  profileQuota.reset();
  remarkQuota.reset();
  avatarQuota.reset();
  albumWriteQuota.reset();
  privateFileQuota.reset();
  voiceQuota.reset();
  signedDayByChat.clear();
  todoDayByChat.clear();
}

// 平台能力开关（控制台「平台能力」页）：映射表、默认取向、按群覆盖、配额上限都在
// core/platform-gates.js（零依赖，prompt/orchestrator/控制台共用一份，防两边各写一遍漂掉）。
// 这里重导出，保持既有 `from '../tools/tools-core.js'` 的引用路径不变。

/** 平台写入闸门的当前用量（控制台「平台能力」页展示；滑动窗口内计数）。 */
export function platformQuotaUsage(now = Date.now()) {
  const cfg = getConfig();
  const pack = (quota, key) => {
    const snap = quota.snapshot(now);
    return {
      key,
      windowMs: snap.windowMs,
      // 上限按**配置**报（不是闸门内部值）：闸门要等第一次调用才 configure，
      // 之前内部是 Infinity（JSON 里会变成 null），控制台就会显示"上限 -"。
      limit: platformQuotaLimit(cfg, key),
      used: snap.globalUsed,
      // 各会话分账：控制台展示前三个（排查"是哪个群在刷"）
      chats: Object.entries(snap.chats)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([chatKey, count]) => ({ chatKey, count }))
    };
  };
  return {
    reactions: pack(reactionQuota, 'reactionsPerHour'),
    profile: pack(profileQuota, 'profilePerDay'),
    remarks: pack(remarkQuota, 'remarksPerDay'),
    avatars: pack(avatarQuota, 'avatarsPerWeek'),
    albumWrites: pack(albumWriteQuota, 'albumWritesPerHour'),
    privateFiles: pack(privateFileQuota, 'privateFilesPerDay')
  };
}

export {
  TODO_PER_GROUP_PER_DAY, albumWriteQuota, avatarQuota, imageQuota, privateFileQuota, profileQuota, reactionQuota,
  recurringRemindersByContext, remarkQuota, reminderSnapshot, signedDayByChat, todoDayByChat, voiceQuota
};
