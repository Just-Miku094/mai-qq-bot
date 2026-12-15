// 心声共鸣 · 02 自主情感语音与社交温度传感器（2026-12-10）：
//   1. 零额外 LLM 调用，仅在真实高共鸣社交瞬间（鼓励低谷/分享作品/熟人互怼/深夜哄睡/听不懂日语跟进）
//      给出一行轻盈的、非强制性的心绪直觉提示，平时 0 Token 零打扰；
//   2. 严格遵守「TTS 未启用时绝不提及 send_voice」与「单会话分场景冷却、技术排错不插语音」防刷屏守卫；
//   3. 统一清洗语音留档标签（剥离 S3-Pro 英文表演标签、完整保留原话并附中文大意），解决 40 字截断失忆。
import { stripFishActingTags } from '../llm/tts-fish.js';
import { authoredMessageText, replyTargetsSelf } from '../core/util.js';

const SPONTANEOUS_COOLDOWN_MS = 12 * 60 * 1000;
const EXCHANGE_COOLDOWN_MS = 4 * 60 * 1000;
const TEXT_PREFERENCE_MS = 15 * 60 * 1000;
const FOLLOWUP_WINDOW_MS = 20 * 60 * 1000;

const DID_NOT_UNDERSTAND_RE = /(?:听不懂|没听懂|说的啥|说的什么|啥意思|什么意思|日语听不懂|翻译一下)/;
const EXPLICIT_VOICE_ASK_RE = /(?:(?:发|来|留|回)(?:一?[个条段句])?(?:日语|中文|日文|汉语|普通话|短)?语音|说(?:两句|一句)听听|来两句.{0,10}听|(?:想听|听听)你(?:的?声音|说话|唱歌|用.{0,4}说|轻声说|叫我|喊我|念|读|哼|说(?:句|一句|晚安|早安))|唱(?:首歌|两句|一段|个)|哼(?:两句|一段|首歌)|(?:用|换成|改成)?(?:日语|中文)?语音(?:再)?(?:说|给|祝|回我|回复|念|读|聊|哄|版|发给我|来一句)|(?:读|念|说|唱|哼).{0,10}给我听|用(?:日语|中文|日文|汉语|普通话)(?:再)?(?:说|念|读).{0,12}听听)/;
const TEXT_ONLY_RE = /(?:别|不要|不用|不许|不准|不想|不能|不方便|没法|不需要|拒绝|不可以|不再|禁止|别再|不希望|先停).{0,10}(?:语音|听你|听声音|唱|哼|出声)|(?:只|还是|请|就|改|用).{0,4}(?:打字|文字|文本)(?!识别|转语音)|(?:打字|文字)(?:就好|就行|回我)|开会中|在开会|正在上课|在上课呢|室友睡了|(?:不方便|没法|不能)(?:开声音|外放|听)(?:了|[，。！,\s]|$)|(?:语音|唱歌).{0,4}(?:不要|不方便|别发|算了|先停)|(?:先别说|别打扰|不想聊|停止互动)|(?:别|不要|不用|无需)回(?:复)?(?:我|消息)?(?:[了吧呀啦哦啊，。！,!~～\s]|$)/;
const META_VOICE_RE = /(?:怎么|如何|为什么|为啥).{0,12}(?:发|用).{0,4}语音|语音.{0,8}(?:功能|失败|报错|设置|怎么用|出问题|没声音|无法播放|不能用)|(?:他|她|朋友|同事|群友|有人|刚才我|我刚)(?:给我|给你|在群里|也)?(?:发|回)(?:了|过)?(?:一?[个段条])?语音|我(?:用|发)语音(?:回|给)|(?:他说|她说|有人说|转述|引用)|(?:语音识别|语音通话|语音转文字|语音输入|文字转语音|语音包|语音条怎么)/;
const RELIEF_RE = /(?:我(?:回来了|到家啦|到家了|下班啦|放假啦)|好久不见|想你了|抱抱我|给我个抱抱|想要抱抱|给我加油|给我打打气|哄哄我|哄我睡|早上好|早安呀|おはよう|ただいま)/;
const GOOD_NEWS_RE = /(?:我.{0,8}(?:通过了|考过了|获奖了|拿到录取|被选上|成功了)|终于.{0,8}(?:过了|成功|做到了|完成了))/;
const TECH_TROUBLESHOOT_RE = /(?:报错|堆栈|代码|怎么配|节点|渲染器|参数|教程|安装包|价格|新闻|查一下|帮我查)/;
const COMFORT_NEED_RE = /(?:考砸|挂科|补考|诸事不顺|倒霉|搞不定|好难啊|太难了|崩溃|心累|累死|烦死|好烦|睡不着|失眠|难受|委屈|叹气|抽风了|白干了|废了)/;
const CREATION_SHARE_RE = /(?:blender|建模|渲染|画完|肝完|剪完|做完|我的作品|肿么样|怎么样呀|好看吗)/i;
const PLAYFUL_BANTER_RE = /(?:不许发|不准发|管不着|略略略|杂鱼|ざぁこ|你才(?:是)?ai|笨蛋|大笨蛋|吃醋|偏心|不服|有本事)/i;
const GOODNIGHT_RE = /(?:晚安|先睡了|去睡了|困死了|熬不住了|おやすみ)/;
const VOICE_GREETING_RE = /(?:发|来|留|回|想听)(?:一?[个条段句])?(?:短的?|日语|中文|日文|汉语|普通话)?(?:早安|晚安|生日祝福|祝福|加油|哄睡|问候|打气)的?语音(?!包|功能|设置|教程|怎么|转文字)/;

// 只读本人的话，不把歌词、引述或功能咨询当成语音偏好。
function voiceIntent(text) {
  const raw = String(text || '').trim();
  const words = raw.replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/g, '')
    .replace(/能不能|可不可以|能否/g, '可以')
    .replace(/(?:不用|别|不要)(?:再)?(?:打字|文字回复)/g, '');
  if (/^(?:他说|她说|有人说|转述|引用|[“「『"])/.test(raw)) return 'meta';
  if (TEXT_ONLY_RE.test(words)) return 'text';
  if (META_VOICE_RE.test(words)) return 'meta';
  if (/^(?:现在)?(?:可以(?:听|发)语音了|方便听了|能听语音了)[呀啦哦。！!，, ]*$/.test(words)) return 'resume';
  if (EXPLICIT_VOICE_ASK_RE.test(words) || VOICE_GREETING_RE.test(words)) return 'voice';
  return '';
}

function directlyAddressed(e, selfId) {
  return e.reply ? replyTargetsSelf(e.reply, selfId) : e.mentionsSelf === true;
}

function sameChatMessage(e, chatKey) {
  return e && !e.self && (!e.chatKey || e.chatKey === chatKey) && (!e.eventKind || e.eventKind === 'message');
}

// 和声线工具共用。只延续同一会话、同一说话人的短期文字偏好，允许下一句明确改口。
export function prefersTextReply({ chatKey = '', triggerEntries = [], recentEntries = [], selfId = '', now = Date.now() } = {}) {
  const group = chatKey.startsWith('group:');
  const peer = chatKey.startsWith('private:') ? chatKey.slice(8) : '';
  if (!group && !peer) return false;
  const relevant = e => sameChatMessage(e, chatKey)
    && (group ? directlyAddressed(e, selfId) : !e.senderId || String(e.senderId) === peer);
  const current = triggerEntries.filter(relevant);
  const sender = String(current.at(-1)?.senderId || peer);
  if (!sender || current.some(e => String(e.senderId || peer) !== sender)) return false;
  const past = recentEntries.filter(e => relevant(e) && String(e.senderId || peer) === sender
    && /语音|听|打字|文字|文本|外放|在开会|开会中|上课|室友睡了|声音|唱|哼/.test(e.text)
    && e.ts > 0 && e.ts <= now && now - e.ts < TEXT_PREFERENCE_MS)
    .sort((a, b) => a.ts - b.ts);
  for (const e of [...past, ...current].reverse()) {
    const intent = voiceIntent(authoredMessageText(e));
    if (intent === 'text') return true;
    if (intent === 'voice' || intent === 'resume') return false;
  }
  return false;
}

export function timeSinceVoice({ chatKey, recentEntries, now, lastVoiceAt }) {
  let last = Number(lastVoiceAt) || 0;
  for (const e of Array.isArray(recentEntries) ? recentEntries : []) {
    if (e?.self && (!e.chatKey || e.chatKey === chatKey) && /^\[(?:QQ)?语音/.test(String(e.text || ''))
      && e.ts > last && e.ts <= now) last = Number(e.ts);
  }
  return last > 0 ? Math.max(0, now - last) : Infinity;
}

export function voiceReplyConstraints(context = {}) {
  const { chatKey = '', triggerEntries = [], selfId, voiceCooldownMs = 0 } = context;
  const textPreferred = prefersTextReply(context);
  const coolingDown = timeSinceVoice(context) < voiceCooldownMs;
  const incoming = triggerEntries.filter(entry => sameChatMessage(entry, chatKey)
    && (!chatKey.startsWith('private:') || !entry.senderId || String(entry.senderId) === chatKey.slice(8)));
  const directed = chatKey.startsWith('group:') ? incoming.filter(entry => directlyAddressed(entry, selfId)) : [];
  const latest = (directed.length ? directed : incoming).at(-1);
  const body = authoredMessageText(latest);
  const discussion = voiceIntent(body) === 'meta' && /语音|声音|听你|给我听|唱歌|哼两句/.test(body);
  const hint = textPreferred ? '（对方现在不方便听语音，本轮如需回应请用文字。若对方要求暂停，保持安静。）'
    : discussion ? '（本轮是转述、引用或讨论语音，并非本人邀请。只用文字接当前的话题，不用对着被提到的人说话。）'
    : coolingDown ? '（这轮只打字，不用解释原因。对方没听懂时用中文简短说明上一句的意思，找不到原话就先问清，别猜。）'
    : '';
  return { textPreferred, coolingDown, discussion, textOnly: Boolean(hint), hint };
}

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
  selfId = '',
  voiceCooldownMs = 0,
  lastVoiceAt = 0,
  recentEntries = [],
  memory = null,
  ttsEnabled = false,
  proactive = false,
  wakeNote = '',
  now = Date.now()
} = {}) {
  if (ttsEnabled !== true) return '';

  const isPrivate = String(chatKey).startsWith('private:');
  const isGroup = String(chatKey).startsWith('group:');
  if (!isPrivate && !isGroup) return '';
  const nonSelfTriggers = (Array.isArray(triggerEntries) ? triggerEntries : [])
    .filter(e => sameChatMessage(e, chatKey));
  // 不把群友各自说的话拼成一个语音请求。群里只对明确点名或引用自己的消息给提示。
  if (isPrivate && nonSelfTriggers.some((e) => e.senderId && String(e.senderId) !== chatKey.slice(8))) return '';
  if (isGroup) {
    if (!nonSelfTriggers[0]?.senderId || new Set(nonSelfTriggers.map((e) => e.senderId)).size !== 1) return '';
    if (!nonSelfTriggers.every(e => directlyAddressed(e, selfId))) return '';
  }
  const statements = nonSelfTriggers.map(authoredMessageText).filter(Boolean);
  const combined = statements.join(' ');

  const intent = voiceIntent(statements.at(-1)) || voiceIntent(combined);
  if (intent === 'meta' || intent === 'text' || prefersTextReply({ chatKey, triggerEntries: nonSelfTriggers, recentEntries: Array.isArray(recentEntries) ? recentEntries : [], selfId, now })) return '';
  const recentVoiceAgoMs = timeSinceVoice({ chatKey, recentEntries, now, lastVoiceAt });

  // 1. 刚发过日语语音后朋友说「没听懂/好听但听不懂」：即便在语音冷却内也要帮她自然接住这份互动
  if (recentVoiceAgoMs <= FOLLOWUP_WINDOW_MS && DID_NOT_UNDERSTAND_RE.test(combined)
    && !TECH_TROUBLESHOOT_RE.test(combined)
    && (/(?:听不懂|没听懂|刚才|日语|语音|你说的|翻译一下)/.test(combined) || /^(?:啥意思|什么意思|说的啥|说的什么)[呀啊呢?？ ]*$/.test(combined))) {
    if (recentVoiceAgoMs < voiceCooldownMs) return '（心声跟进：对方可能没听懂上一条语音。用简短中文文字解释，不重复发语音。）';
    if (intent === 'voice' && /中文|汉语|普通话/.test(combined)) {
      return '（心声跟进：这次明确想听中文，优先用 send_voice 把上一条语音的意思用一句中文说清。找不到原话时先问清，不编造。）';
    }
    return '（心声跟进：对方刚听了你的语音但没太听懂；翻看【过去状态】里你那条 [语音…] 记录的原话与大意，带点俏皮或温柔把刚才那句心意用中文讲给他听吧，别冷淡甩一句“听不懂就算了”；若对方明确想听中文语音，也可换中文说一句短的。）';
  }

  if (recentVoiceAgoMs < voiceCooldownMs) return '';

  // 2. 空间 → 私聊跨界关心唤醒
  if (isPrivate && proactive && /空间近况回响/.test(String(wakeNote || ''))) {
    if (recentVoiceAgoMs < SPONTANEOUS_COOLDOWN_MS) return '';
    return '（心声直觉：这是你刷到好友动态后主动去私聊关心 TA；除了简短打字，如果你觉得亲口说一句温柔鼓励或调侃更能传达心意，也可以自主用 send_voice 发一条短语音。）';
  }

  if (!combined) return '';

  // 3. 防刷屏冷却 + 技术排错/查资料场景退避（正经解题打字更清晰）
  if (TECH_TROUBLESHOOT_RE.test(combined)) return '';
  if (intent === 'voice') {
    if (/唱|哼/.test(combined)) return '（心声直觉：对方邀请你唱或哼两句，优先用 send_voice 轻哼一小段，emotion="humming"。不用文字扮演音效，不承诺完整演唱。）';
    return '（心声直觉：仅本轮，如果对方确实想听你说话，优先用 send_voice 说一两句，遵循对方的语言偏好。等工具确认成功，不重复发同一句文字；失败时别声称已发出。）';
  }
  if (recentVoiceAgoMs < EXCHANGE_COOLDOWN_MS) return '';

  // 4. 结合人物关系温度，避免对完全陌生冷淡的群友突兀发语音
  const primarySenderId = String(
    nonSelfTriggers[nonSelfTriggers.length - 1]?.senderId || ''
  ).trim();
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

  const audioReply = nonSelfTriggers.some(e => Array.isArray(e.media)
    && e.media.some(m => m?.kind === 'audio' && !m.fromFile)
    && !e.media.some(m => m?.kind === 'video'));
  const closeMoment = RELIEF_RE.test(combined) && !/(?:不想你|别抱|不要抱|比如|假如|如果|他说|她说)/.test(combined);
  if (recentVoiceAgoMs < SPONTANEOUS_COOLDOWN_MS && !audioReply && !closeMoment) return '';
  if (audioReply && !COMFORT_NEED_RE.test(combined)) {
    return '（心声直觉：对方用语音找你。听清内容且适合闲聊时，可以用 send_voice 顺着话题回一句短的。听不清就打字确认，不猜内容。）';
  }

  if (COMFORT_NEED_RE.test(combined)) {
    return '（心声直觉：对方这会儿正有点受挫或疲惫；如果你也想让鼓励更有温度，这轮除了打字，也可以自主选 send_voice（emotion="encouraging" 或 "soft"，记得填 meaning 记下大意）亲口温柔打气或哄两句，只打字陪伴也完全随你。）';
  }

  if (GOOD_NEWS_RE.test(combined) && !/[没未不否假?？]|要是|如果|差点|希望/.test(combined)) {
    return '（心声直觉：如果对方在分享好消息，可以用 send_voice 简短祝贺，接住对方说的具体事情，不猜测经历或结果。）';
  }

  if (closeMoment) {
    return '（心声直觉：熟悉的人正在和你打招呼或寻求一点陪伴，可以用 send_voice 轻快或温柔地接一句。回应眼前这件事，别再叠一份文字或表情。）';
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
