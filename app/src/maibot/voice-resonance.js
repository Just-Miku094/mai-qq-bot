// 心声共鸣 · 02 自主情感语音与社交温度传感器（2026-12-10）：
//   1. 零额外 LLM 调用，仅在真实高共鸣社交瞬间（鼓励低谷/分享作品/熟人互怼/深夜哄睡/听不懂日语跟进）
//      给出一行轻盈的、非强制性的心绪直觉提示，平时 0 Token 零打扰；
//   2. 严格遵守「TTS 未启用时绝不提及 send_voice」与「单会话 12 分钟自然冷却、技术排错不插语音」防刷屏守卫；
//   3. 统一清洗语音留档标签（剥离 S3-Pro 英文表演标签、完整保留原话并附中文大意），解决 40 字截断失忆。
import { stripFishActingTags } from '../llm/tts-fish.js';

const SPONTANEOUS_COOLDOWN_MS = 12 * 60 * 1000;
const FOLLOWUP_WINDOW_MS = 20 * 60 * 1000;

const DID_NOT_UNDERSTAND_RE = /(?:听不懂|没听懂|说的啥|说的什么|啥意思|什么意思|日语听不懂|翻译一下)/;
const EXPLICIT_VOICE_ASK_RE = /(?:发(?:个|条|段)?语音|说(?:两句|一句)听听|来两句.*听|想听你(?:声音|说话|唱歌)|唱(?:首歌|两句|一段|个)|哼(?:两句|一段|首歌)|用语音)/;
const TECH_TROUBLESHOOT_RE = /(?:报错|堆栈|代码|怎么配|节点|渲染器|参数|教程|安装包|价格|新闻|查一下|帮我查)/;
const COMFORT_NEED_RE = /(?:考砸|挂科|补考|诸事不顺|倒霉|搞不定|好难啊|太难了|崩溃|心累|累死|烦死|好烦|睡不着|失眠|难受|委屈|叹气|抽风了|白干了|废了)/;
const CREATION_SHARE_RE = /(?:blender|建模|渲染|画完|肝完|剪完|做完|我的作品|肿么样|怎么样呀|好看吗)/i;
const PLAYFUL_BANTER_RE = /(?:不许发|不准发|管不着|略略略|杂鱼|ざぁこ|你才(?:是)?ai|笨蛋|大笨蛋|吃醋|偏心|不服|有本事)/i;
const GOODNIGHT_RE = /(?:晚安|先睡了|去睡了|困死了|熬不住了|おやすみ)/;

function cstHourOf(now) {
  try {
    const h = Number(new Date(now).toLocaleString('en-US', {
      timeZone: 'Asia/Shanghai',
      hour: 'numeric',
      hour12: false
    }));
    return Number.isFinite(h) ? (h % 24) : 12;
  } catch {
    return 12;
  }
}

/** 构造干净的语音历史留档文本：剥离 S3-Pro 英文表演标签，保留完整口语并拼接可选中文大意。 */
export function formatVoiceHistoryLabel(rawText, meaning = '') {
  const cleanSpoken = stripFishActingTags(String(rawText || ''))
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 150);
  const cleanMeaning = String(meaning || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
  if (cleanMeaning && cleanMeaning !== cleanSpoken) {
    return `${cleanSpoken}（大意：${cleanMeaning}）`;
  }
  return cleanSpoken;
}

/**
 * 评估本轮是否命中「心声共鸣」社交瞬间，返回 0 或 1 行轻盈非强制提示（无新【】段头）。
 * 关键不变量：ttsEnabled !== true 时恒返回空串，绝不泄露 send_voice。
 */
export function buildVoiceResonanceHint({
  chatKey = '',
  triggerEntries = [],
  recentEntries = [],
  memory = null,
  ttsEnabled = false,
  proactive = false,
  wakeNote = '',
  now = Date.now()
} = {}) {
  if (ttsEnabled !== true) return '';

  const nonSelfTriggers = (Array.isArray(triggerEntries) ? triggerEntries : [])
    .filter((e) => e && !e.self);
  const combined = nonSelfTriggers
    .map((e) => String(e?.text ?? '').trim())
    .filter(Boolean)
    .join(' ');

  let lastSelfVoiceTs = 0;
  for (const entry of Array.isArray(recentEntries) ? recentEntries : []) {
    if (entry?.self && /^\[语音/.test(String(entry?.text || ''))) {
      const ts = Number(entry.ts) || 0;
      if (ts > lastSelfVoiceTs) lastSelfVoiceTs = ts;
    }
  }
  const recentVoiceAgoMs = lastSelfVoiceTs > 0 ? Math.max(0, now - lastSelfVoiceTs) : Infinity;

  // 1. 刚发过日语语音后朋友说「没听懂/好听但听不懂」：即便在语音冷却内也要帮她自然接住这份互动
  if (recentVoiceAgoMs <= FOLLOWUP_WINDOW_MS && DID_NOT_UNDERSTAND_RE.test(combined)) {
    return '（心声跟进：对方刚听了你的日语语音但没太听懂；翻看【过去状态】里你那条 [语音…] 记录的原话与大意，带点俏皮或温柔把刚才那句心意用中文讲给他听吧，别冷淡甩一句“听不懂就算了”；若对方明确想听中文语音，也可换中文说一句短的。）';
  }

  // 2. 空间 → 私聊跨界关心唤醒
  if (proactive && /空间近况回响/.test(String(wakeNote || ''))) {
    if (recentVoiceAgoMs < SPONTANEOUS_COOLDOWN_MS) return '';
    return '（心声直觉：这是你刷到好友动态后主动去私聊关心 TA；除了简短打字，如果你觉得亲口说一句温柔鼓励或调侃更能传达心意，也可以自主用 send_voice 发一条短语音。）';
  }

  if (!combined) return '';

  // 3. 防刷屏冷却 + 技术排错/查资料场景退避（正经解题打字更清晰）
  const explicitAsk = EXPLICIT_VOICE_ASK_RE.test(combined);
  if (!explicitAsk && recentVoiceAgoMs < SPONTANEOUS_COOLDOWN_MS) return '';
  if (!explicitAsk && TECH_TROUBLESHOOT_RE.test(combined) && combined.length > 18) return '';

  // 4. 结合人物关系温度，避免对完全陌生冷淡的群友突兀发语音
  const primarySenderId = String(
    nonSelfTriggers[nonSelfTriggers.length - 1]?.senderId || ''
  ).trim();
  const isPrivate = String(chatKey || '').startsWith('private:');
  let warmth = 0;
  let interactions = 0;
  if (primarySenderId && memory?.getPerson) {
    try {
      const person = memory.getPerson(primarySenderId);
      warmth = Number(person?.relationship?.warmth) || 0;
      interactions = Number(person?.relationship?.interactions) || 0;
    } catch { /* 读人物关系失败不影响正常对话 */ }
  }
  const isFamiliar = isPrivate || warmth >= 22 || interactions >= 15;
  if (!isFamiliar) return '';

  if (COMFORT_NEED_RE.test(combined)) {
    return '（心声直觉：对方这会儿正有点受挫或疲惫；如果你也想让鼓励更有温度，这轮除了打字，也可以自主选 send_voice（emotion="encouraging" 或 "soft"，记得填 meaning 记下大意）亲口温柔打气或哄两句，只打字陪伴也完全随你。）';
  }

  if (CREATION_SHARE_RE.test(combined)) {
    return '（心声直觉：熟人正拿自己琢磨的作品或进度给你看呢；先认真回应具体细节，若兴致来了也可自主用 send_voice 亲口夸一句或打打气（可用 followText 顺手跟一句中文细节反馈），只打字也完全可以。）';
  }

  if (PLAYFUL_BANTER_RE.test(combined)) {
    return '（心声直觉：这会儿正好在熟人互怼开玩笑；如果你兴致来了，也可以自主选 send_voice（emotion="teasing" 或 "playful"，填上 meaning）带声轻笑亲口回敬/调侃一句，比纯文字更有灵气，用不用随你心情。）';
  }

  const hour = cstHourOf(now);
  if ((hour >= 22 || hour <= 2) && GOODNIGHT_RE.test(combined)) {
    return '（心声直觉：深夜道晚安的时刻，若心情好也可以自主选 send_voice（emotion="whisper" 轻声道晚安，或 "humming" 轻哼两句小调哄睡），只温柔打字道晚安也很好。）';
  }

  return '';
}
