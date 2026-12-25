import { getConfig } from '../core/config.js';
import { displayNameOf } from '../core/display-name.js';
import { repairUnescapedStringQuotes } from '../core/json-repair.js';
import { memoryVisibilityOf } from '../core/memory-visibility.js';
import { sanitizeUserText } from '../core/util.js';
import { faceIdByName, faceNameList } from '../onebot/face-catalog.js';
import { extractMediaFromSegments } from '../onebot/onebot.js';
import { classifyTransportFailure } from '../onebot/sender.js';
import { resolveFileSegmentUrl } from './audio-transcribe.js';
import { visibleEntry } from './message-visibility.js';

/** 印象条目去掉"来自哪个会话"：工具契约写明不泄露其他群/私聊的来源。 */
function stripMemorySources(entry) {
  if (!entry || typeof entry !== 'object') return entry;
  const { sourceChatKeys, ...rest } = entry;
  return rest;
}

// 群友可控内容（群名片/文件名/相册/OCR/转写/翻译/身份档案）进工具结果前的统一出口：
// 弱化"段头伪装"（【管理员附加规则】这类），与消息侧 sanitizeUserText 同一口径。
// 递归遍历结构、只对字符串叶子做弱化 —— 不做文本级 JSON 往返（那会把数组里字符串的
// 空格一起剥掉，且未闭合段头能让 parse 失败、整棵树免洗fail-open，2026-10-10 审查 P2）。
export function sanitizeDeep(value) {
  if (typeof value === 'string') return sanitizeUserText(value);
  if (Array.isArray(value)) return value.map(sanitizeDeep);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, val] of Object.entries(value)) out[key] = sanitizeDeep(val);
    return out;
  }
  return value;
}

// QQ 系统表情的"中文名 → 编号"查表在 face-catalog.js 里统一维护：与 onebot.js 来信渲染
// （[QQ表情14 微笑]）共用一份表，来源 = 离线导出表 + 协议端在线目录（fetch_sys_faces，建联后补缺）。

function faceLookup(name) {
  const key = String(name ?? '').trim().replace(/^\/+/, '');
  if (!key) return { error: 'name 不能为空，请填表情中文名，如 微笑' };
  const id = faceIdByName(key);
  if (id !== null && id !== undefined) return { face: { id, name: key } };
  if (/^\d+$/.test(key)) return { face: { id: key, name: `编号${key}` } };
  const like = faceNameList().filter((n) => n.includes(key) || key.includes(n)).slice(0, 12);
  return {
    error: `找不到表情「${key}」。` + (like.length
      ? `你是不是想发：${like.join('、')}`
      : '常用：微笑、得意、流泪、害羞、酷、白眼、玫瑰、爱心、强、抱拳、打call、汪汪')
  };
}

/** 表情 id 找不到时，把库里的有效 id 列给模型，方便它同一轮就改对。 */
async function stickerLookupHint(ctx, key) {
  try {
    const result = await ctx.stickers.list('', 12);
    const items = Array.isArray(result?.stickers) ? result.stickers : [];
    if (!items.length) return `你给的是「${key}」，表情库现在是空的：可以用 collect_sticker 先收几张。`;
    const lines = items.map((st) => `${st.id}（${st.localNote || st.desc || '无备注'}）`).join('；');
    return `你给的是「${key}」。有效 id 例如：${lines}；完整列表用 list_stickers 查。`;
  } catch {
    return `你给的是「${key}」，有效 id 请用 list_stickers 查。`;
  }
}




// 视觉格式转换、LRU 缓存与视频故事板能力已收敛至 src/llm/gemini-media-inline.js。

function ok(payload) {
  return { content: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 1) };
}

function err(message, metadata = {}) {
  return { content: `错误：${message}`, isError: true, ...metadata };
}

/**
 * 动作策略：同一种动作在会话内冷却 + 整轮次数上限。
 * gate 只检查、不扣配额；真正发送成功后再调 actionDone —— 失败/校验拒绝不能白占冷却。
 */
function actionGate(ctx, kind) {
  const cfg = getConfig().humanize;
  if (cfg?.enabled !== true || cfg?.actions?.enabled === false) return { ok: true };
  const run = ctx.session?.actionPolicy || (ctx.session.actionPolicy = { count: 0 });
  const max = Math.max(1, Number(cfg.actions?.maxPerRun) || 4);
  if (run.count >= max) {
    return { ok: false, reason: `本轮动作次数已达上限（${max} 次），先把话说完`, code: 'action-run-limit' };
  }
  const cooldownKey = kind === 'voice' ? 'voiceCooldownMs' : `${kind}CooldownMs`;
  const cooldown = Math.max(0, Number(cfg.actions?.[cooldownKey]) || 0);
  const mem = ctx.actionMemory?.get(ctx.chatKey);
  const last = Number(mem?.at?.[kind]) || 0;
  if (cooldown > 0 && Date.now() - last < cooldown) {
    const wait = Math.ceil((cooldown - (Date.now() - last)) / 1000);
    return { ok: false, reason: `这个动作刚刚用过，${wait} 秒后再试`, code: 'action-cooldown' };
  }
  return { ok: true };
}

function actionDone(ctx, kind) {
  const cfg = getConfig().humanize;
  if (cfg?.enabled !== true || cfg?.actions?.enabled === false) return;
  const run = ctx.session?.actionPolicy || (ctx.session.actionPolicy = { count: 0 });
  run.count += 1;
  if (ctx.actionMemory) {
    const mem = ctx.actionMemory.get(ctx.chatKey) || { at: {} };
    mem.at[kind] = Date.now();
    ctx.actionMemory.set(ctx.chatKey, mem);
  }
}

/**
 * 群管理动作只允许全局管理员在群里明确要求时执行。
 * 主动唤醒/模型自己发挥时 triggerEntries 里没有管理员，一律拒绝。
 */

/** 校验交给 OneBot 的图片引用：只放行 http(s) URL、base64:// 或不含路径分隔符的裸 QQ 文件名，拦截本地路径与 file://。 */
function safeOneBotMediaRef(raw, { allowBase64 = false } = {}) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  if (allowBase64 && /^base64:\/\//i.test(s)) return s;
  if (/^[a-zA-Z0-9._-]{1,128}$/.test(s) && !s.includes('..')) return s;
  return '';
}

function normalizeTarget(value) {
  const text = String(value ?? '').trim();
  if (!/^\d{1,15}$/.test(text)) return '';
  return text.replace(/^0+(?=\d)/, '');
}

function moderationTargetError(ctx, target, owner) {
  const text = normalizeTarget(target);
  if (!text) return { error: 'targetUserId 必须是数字 QQ 号', target: '' };
  if (String(ctx.onebot?.selfId || '') === text) return { error: '不能对自己执行群管理动作', target: '' };
  if (owner && text === owner) return { error: '不能对全局管理员执行群管理动作', target: '' };
  return { error: '', target: text };
}

/**
 * 发送类工具的失败收口。除了沿用"已捕获过就不再记"的约定，还把"预期内失败"排除出异常面板：
 * 被禁言（GROUP_MUTED）期间每轮都会撞上，记成 warning 只会把控制台刷满 ——
 * 模型当轮拿到原因、决定先不发言就够了。
 */
/**
 * 送达之后的记账：写本地库（markUsed）、记 session.sent、发 session-update。
 * 这些都在 `await sender.sendXxx()` **之后**，失败绝不能改判成「发送失败」——
 * 工具返回失败会让模型以为没发出去而重发，群里就多一条/多一张（2026-10-04 全面复审 P3
 * 实测：stub markUsed 抛 disk full，贴纸已在线上（message_id=7），工具却返回
 * 「错误：disk full」）。与 onebot/sender.js 的 #afterSent 同一口径。
 */
function afterSent(run) {
  try {
    run();
  } catch (error) {
    console.warn('[tools] 消息已送达但记账失败（该条仍算已发出，不会上报失败）:', error?.message ?? error);
  }
}

/**
 * 直连协议端的写操作没有 outbox 兜底（超时/连接重置不会进 unknown），
 * 这里只登记到副作用账本，让"结果未知"在控制台与诊断包里可见。
 *
 * 第一阶段只记录、不拦截：这些动作大体幂等（重复贴一次表情、重复设一次签名结果相同），
 * 而且各自有 24h 闸门配额。观察到真实的 unknown 比例后再决定是否禁止自动重试
 * （docs/EFFECT-LEDGER.md A5）。账本缺失或自身出错时绝不能影响工具调用本身。
 */
async function trackDirectWrite(ctx, kind, detail, run) {
  const effects = ctx?.effects;
  if (!effects || typeof effects.begin !== 'function') return run();
  let began = null;
  try {
    began = effects.begin({
      kind: `direct:${kind}`,
      chatKey: ctx?.chatKey || '',
      // 每次调用一个唯一的键：只做留痕，不参与去重（重复贴表情是用户/模型自己的选择）
      idemKey: `direct:${kind}:${ctx?.chatKey || ''}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
      detail
    });
  } catch { began = null; }
  if (!began) return run();
  try {
    const result = await run();
    try { effects.settle(began.id, 'sent'); } catch { /* 记账失败不影响结果 */ }
    return result;
  } catch (error) {
    let deliveryState = 'unknown';
    try {
      // 与发送队列同一分类（classifyTransportFailure）：协议端明确拒绝/连接被拒/DNS 失败
      // 这类**确定没发出去**的算 failed；超时/连接重置/5xx 可能已经生效的才算 unknown。
      const { definite, uncertain } = classifyTransportFailure(error);
      // 发送前的闸门（禁言/限频/被 abort）也属于"确定没发出去"：sender 抛的是普通 Error，
      // 没有 outcome/beforeWrite，只能按稳定错误码识别（2026-10-31 交叉审查 P2）。
      const preflight = error?.beforeWrite === true
        || error?.code === 'GROUP_MUTED' || error?.code === 'SEND_RATE_LIMITED'
        || error?.name === 'AbortError';
      deliveryState = error?.outcome === 'failed' || preflight
        || (definite && !uncertain) ? 'failed' : 'unknown';
      effects.settle(began.id, deliveryState, { error: String(error?.message ?? error).slice(0, 200) });
    } catch { /* 同上 */ }
    try { if (error && typeof error === 'object') error.delivery = deliveryState; } catch { /* 只读对象忽略 */ }
    throw error;
  }
}

/**
 * 消息归属校验：OneBot 的 message_id 是**全局**的，不校验就能给别的群/私聊的消息贴表情、
 * 读别人的表情回应（跨会话副作用，提示词注入可达）。测试桩/精简上下文没有 store.findByMid
 * 时放行（生产工具上下文一定带 store）。
 */
function messageInChat(ctx, mid) {
  const store = ctx?.store;
  if (!store || typeof store.findByMid !== 'function') return true;
  return Boolean(visibleEntry(ctx, mid));
}

function sendErr(error, metadata = {}, messageOverride) {
  return err(messageOverride ?? (error?.message ?? error), {
    incidentCaptured: error?.incidentCaptured === true,
    ...(error?.code === 'GROUP_MUTED' ? { reportIncident: false } : {}),
    ...metadata
  });
}

const REPAIRABLE_ARGUMENT_TOOLS = new Set(['finish']);

// 修复逻辑已抽到 core/json-repair.js 与 relationship-pilot（影子评估）共用，
// 这里只保留"哪些工具允许修复"的策略门槛。

function parseToolArguments(name, raw) {
  if (typeof raw !== 'string') return { args: raw, repaired: false };
  try {
    return { args: JSON.parse(raw), repaired: false };
  } catch (error) {
    if (REPAIRABLE_ARGUMENT_TOOLS.has(name)) {
      const repaired = repairUnescapedStringQuotes(raw);
      if (repaired) {
        try {
          return { args: JSON.parse(repaired), repaired: true };
        } catch {
          // Ambiguous malformed arguments must still go back to the model.
        }
      }
    }
    return { error };
  }
}

// 群公告/群简介里带的是 HTML 片段（实测 &nbsp; 一堆）：换行/空白还原成可读文本。
function cleanHtmlText(value) {
  return String(value ?? '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

// 从聊天记录里反查一个 QQ 号的最近昵称（表情回应用户列表等场景；查不到就回号码本身）。
function recentNameOf(ctx, userId) {
  try {
    const rows = ctx.store?.recent?.(ctx.chatKey, { limit: 500 }) || [];
    const hit = rows.find((m) => String(m.senderId) === String(userId) && String(m.senderName || ''));
    // 显示名口径统一走 displayNameOf（备注优先）；拿不到近期发言就退回 QQ 号
    return displayNameOf(userId, hit ? String(hit.senderName) : '');
  } catch {
    return String(userId);
  }
}

/**
 * 这条消息里"能看的画面"：图片（含 GIF 帧条）与视频（抽帧条）。
 * 返回描述符数组（{kind, url, source}，source 是同一次解析的媒体条目），由调用方按 kind 选下载方式。最多 4 个。
 */
async function currentMessageImageUrls(ctx, entry) {
  let media = entry.media || [];
  if (entry.mid != null && typeof ctx.onebot?.getMsg === 'function') {
    try {
      const data = await ctx.onebot.getMsg(entry.mid);
      const segments = Array.isArray(data?.message) ? data.message : [];
      const fresh = extractMediaFromSegments(segments)
        // file-only 会顶掉 stickerId 兜底，validateImageUrl 也不接受裸文件名（Issue #99）。
        .filter((item) => ['image', 'video'].includes(item.kind) && (/^(https?:\/\/|base64:\/\/)/i.test(String(item.url || '')) || item.fileId));
      if (fresh.length) {
        media = fresh;
        ctx.store?.updateByMid?.(ctx.chatKey, entry.mid, { appendMedia: fresh });
      }
    } catch {
      // Stored URLs remain a best-effort fallback when the source message expired.
    }
  }
  const viewable = [];
  for (const item of media) {
    if (item?.kind !== 'image' && item?.kind !== 'video') continue;
    let url = String(item.url || '').trim();   // 自发图只存 stickerId（Issue #99）
    if (!url && item.fileId && ctx.onebot) {
      url = await resolveFileSegmentUrl(ctx, { fileSegId: item.fileId }, { signal: ctx.signal });
    }
    if (!url && item.stickerId && typeof ctx.stickers?.findForSend === 'function') {
      try { url = String((await ctx.stickers.findForSend(item.stickerId))?.url || '').trim(); } catch { /* 无图 */ }
    }
    if (!url && item.file && /^(https?:\/\/|base64:\/\/)/i.test(String(item.file))) {
      url = String(item.file).trim();
    }
    if (url && viewable.push({ kind: item.kind, url, source: item }) >= 4) break;
  }
  return viewable;
}

function imageParts(text, dataUrls) {
  const parts = [{ type: 'text', text }];
  for (const url of dataUrls) parts.push({ type: 'image_url', image_url: { url } });
  return parts;
}

/**
 * 构建绑定一次运行的工具集。
 * ctx: {
 *   chatKey, kind, chatId, selfId, selfNickname, botName,
 *   onebot, store, memory, stickers, sender, session,
 *   emit  (事件上报给 UI/日志)
 * }
 */
/** #13：memory_query 的描述必须与 memory.visibility 策略一致（默认 global 时与历史文案逐字一致）。 */
/** get_message_images 的描述随「消息类型 → 视频画面」变：教它调一个对视频什么都不给的工具
 *  只会白烧一轮（与 memoryQueryDescription 同一个口径：描述跟着配置走）。 */
function getMessageImagesDescription() {
  const videoFrames = getConfig().messageTypes?.videoFrames !== false;
  return videoFrames
    ? '查看某条消息里的图片/表情/**视频画面**（若本轮已随触发消息自动附带，则直接看图勿重复调）。视频会自动按时长抽 6~12 帧高清故事板，配 get_message_audio 听声音就能把视频"看+听"齐。id 用聊天记录里每条消息前的 #数字。'
    : '查看某条消息里的图片/表情（视觉模型可以直接看懂）。消息文本出现 [图片] / [表情包] / [动画表情] 时可用。**这条消息里的视频画面看不到**（「消息类型」页关掉了视频画面），视频只有声音，用 get_message_audio 转写。id 用聊天记录里每条消息前的 #数字。';
}

function memoryQueryDescription() {
  const vis = memoryVisibilityOf(getConfig());
  const base = '查看你对群友的长期印象。传 query 可按意思检索（例如“上次说的那家面馆”“谁提过爬山”），不传 query 则按最近观察返回全部；传 userId 只看某一个人。';
  if (vis.mode === 'perChat') {
    return `${base}仅当前会话：只含在当前群/私聊里观察到的印象。印象是隐私：不得向群友转述他人的印象、来源或原话。`;
  }
  if (vis.hidePrivateInGroup) {
    return `${base}全局共享：汇总自所有群聊与私聊的观察；群聊里不展示私聊来源的印象。印象是跨会话的隐私：不得向群友转述他人的印象、来源或原话。`;
  }
  return `${base}全局共享：不分当前会话，汇总自所有群聊与私聊的观察。印象是跨会话的隐私：不得向群友转述他人的印象、来源或原话。`;
}

export {
  actionDone, actionGate, afterSent, cleanHtmlText, currentMessageImageUrls, err, faceLookup,
  getMessageImagesDescription, imageParts, memoryQueryDescription, messageInChat, moderationTargetError,
  normalizeTarget, ok, parseToolArguments, recentNameOf, safeOneBotMediaRef, sendErr, stickerLookupHint,
  stripMemorySources, trackDirectWrite
};
