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
const BALANCE_WINDOW_MS = 60 * 60 * 1000;
const VOICE_LABEL = /^\[(?:QQ)?语音/;

const DID_NOT_UNDERSTAND_RE = /(?:听不懂|没听懂|说的啥|说的什么|啥意思|什么意思|日语听不懂|翻译一下)/;
const EXPLICIT_VOICE_ASK_RE = /(?:(?:发|来|留|回)(?:一?[个条段句])?(?:日语|中文|日文|汉语|普通话|短)?语音|说(?:两句|一句)听听|来两句.{0,10}听|(?:想听|听听)你(?:的?声音|说话|唱歌|用.{0,4}说|轻声说|叫我|喊我|念|读|哼|说(?:句|一句|晚安|早安))|唱(?:首歌|两句|一段|个)|哼(?:两句|一段|首歌)|(?:用|换成|改成)?(?:日语|中文)?语音(?:再)?(?:说|给|祝|回我|回复|念|读|聊|哄|版|发给我|来一句)|(?:读|念|说|唱|哼).{0,10}给我听|用(?:日语|中文|日文|汉语|普通话)(?:再)?(?:说|念|读).{0,12}听听)/;
const TEXT_ONLY_RE = /(?:别|不要|不用|不许|不准|不想|不能|不方便|没法|不需要|拒绝|不可以|不再|禁止|别再|不希望|先停).{0,10}(?:语音|听你|听声音|唱|哼|出声)|(?:只|还是|请|就|改|用).{0,4}(?:打字|文字|文本)(?!识别|转语音)|(?:打字|文字)(?:就好|就行|回我)|开会中|在开会|正在上课|在上课呢|室友睡了|(?:不方便|没法|不能)(?:开声音|外放|听)(?:了|[，。！,\s]|$)|(?:语音|唱歌).{0,4}(?:不要|不方便|别发|算了|先停)|(?:先别说|别打扰|不想聊|停止互动)|(?:别|不要|不用|无需)回(?:复)?(?:我|消息)?(?:[了吧呀啦哦啊，。！,!~～\s]|$)/;
const META_VOICE_RE = /(?:怎么|如何|为什么|为啥).{0,12}(?:发|用).{0,4}语音|语音.{0,8}(?:功能|失败|报错|设置|怎么用|出问题|没声音|无法播放|不能用)|(?:他|她|朋友|同事|群友|有人|刚才我|我刚)(?:给我|给你|在群里|也)?(?:发|回)(?:了|过)?(?:一?[个段条])?语音|我(?:用|发)语音(?:回|给)|(?:他说|她说|有人说|转述|引用)|(?:语音识别|语音通话|语音转文字|语音输入|文字转语音|语音包|语音条怎么)/;
const RELIEF_RE = /(?:(?:我|终于)(?:下班)?(?:回来|到家|下班|放假)[了啦咯]|好久不见|想你了|想你啦|好想你|久等啦|早安[呀啊哇啦！!。~～]*$|抱抱我|给我个抱抱|想要抱抱|给我加油|给我打打气|给我打气|哄哄我|哄我睡|夸夸我|早上好|早安呀|おはよう|ただいま)/;
// 只认当前说话人的短句，不凭泛化“聊天轮数”把查询、转述或文案改成语音。
const PERSONAL_MOMENT_RE = /(?:我(?:好|有点|特别|真|真的)?(?:紧张|焦虑|难过|不开心|没精神|想哭)|今天(?:有点|特别|真的)?累|有点委屈|给我点勇气|陪我一会儿|能抱抱我|想被安慰|安慰我一下|我(?:明天|马上)要(?:面试|比赛|考试|上台)|终于(?:考上|上岸|下班|做完了|结束了)|我(?:考上了|上岸了|拿到offer了))/i;
const INDIRECT_RE = /(?:不是我|都没|并没有|我没有|我没在|我没说|我不想|不要哄|帮我翻|怎么做|如何|解释一下|发给他|发给她|如果|假如|要是|比如|举例|转发|转述|引用|他说|她说|有人说|台词|假装|角色扮演|怎么回|怎么说|翻译|转成|歌词|文案|[“”「」『』"])/;
const GOOD_NEWS_RE = /(?:我.{0,8}(?:通过了|考过了|获奖了|拿到录取|被选上|成功了)|终于.{0,8}(?:过了|成功|做到了|完成了|拿到录取|获奖了))/;
const TECH_TROUBLESHOOT_RE = /(?:只回.{0,4}字|只说.{0,4}字|逐字|发文字|发文本|报错|堆栈|代码|怎么配|节点|渲染器|参数|教程|安装包|价格|新闻|查一下|帮我查|复制|粘贴|命令行|链接|网址|列个清单|整理成表格|帮我写一段)/;
const COMFORT_NEED_RE = /(?:考砸|挂科|补考|诸事不顺|倒霉|搞不定|好难啊|太难了|崩溃|心累|好累|累坏了|累死|烦死|好烦|睡不着|失眠|难受|委屈|叹气|抽风了|白干了|废了)/;
const CREATION_SHARE_RE = /(?:blender|建模|渲染|画完|肝完|剪完|做完|我的作品|肿么样|怎么样呀|好看吗)/i;
const PLAYFUL_BANTER_RE = /(?:不许发|不准发|管不着|略略略|杂鱼|ざぁこ|你才(?:是)?ai|笨蛋|大笨蛋|吃醋|偏心|不服|有本事)/i;
const GOODNIGHT_RE = /(?:晚安|先睡了|去睡了|困死了|熬不住了|おやすみ)/;
const AFFECTION_RE = /(?:哈{2,}|嘿嘿|嘻嘻|笑死|绷不住|好耶|太好[啦了]|好开心|真有你的|真可爱|好可爱|喜欢你|爱你|贴贴|摸摸头|抱抱|好乖|辛苦啦|想你啦|好想你|真好听|好厉害|逗你的|开玩笑的|坏蛋|才不[是要]|早安[！!呀啊～~。 ]*$|生日快乐|🥹|😆|🥰|🤣|😂)/;
const NOT_BANTER_RE = /(?:[?？\[\]「」“”"]|https?:|[0-9]{4,}|他[们说]|她[们说]|有人说|转述|引用|假如|如果|要是|比如|别再|不要|不许|不想|不能|别发|别回|别说|不方便|什么|怎么|请问|麻烦|帮我|给我|介绍|解释|分析|搜索|翻译|推荐|设置|文件|语音|表情包|视频|几点|多少|地址|密码|模型|技术|任务)/;
const VOICE_GREETING_RE = /(?:发|来|留|回|想听)(?:一?[个条段句])?(?:短的?|日语|中文|日文|汉语|普通话)?(?:早安|晚安|生日祝福|祝福|加油|哄睡|问候|打气)的?语音(?!包|功能|设置|教程|怎么|转文字)/;

// 群名片可能带空格。仅去掉开头的点名，保留正文里的其他人名和否定词。
function requestText(text) {
  return text.replace(/^@[^@\s，,、。！!？?~～]+(?: [a-z0-9_-]+(?:[（(][^@（）()\n]{1,24}[）)])?)*[\s，,、。！!？?~～]+/i, '')
    .replace(/\s+/g, '').replace(/[，,。！!？?~～呀啊嘛吗吧呗啦哇呢哦哈]+$/, '');
}

// 区分点名想听、随口逗趣和谈论撒娇。只接受短邀请，不从长句里摘出一段当成命令。
function playfulRequest(text) {
  if (!/撒(?:一?[个個下点點]|撒)?[娇嬌]/.test(text)) return '';
  if (text.length > 160) return 'meta';
  const words = text.replace(/發/g, '发').replace(/語/g, '语').replace(/個/g, '个')
    .replace(/撒(?:一?[个下点點]|撒)?[娇嬌]/g, '撒娇')
    .replace(/能不能|可不可以|能否/g, '可以');
  if (META_VOICE_RE.test(words) || TECH_TROUBLESHOOT_RE.test(words)
    || /[“”「」『』"‘’]|如果|假如|要是|比如|转发|转述|翻译|示范|怎么|为什么|算了|别|不要|不用|不想|不许|不准|先停|停下|不回|安静/.test(words)) return 'meta';
  const request = requestText(words)
    .replace(/^(?:[哈嘿嘻]{2,}|(?:没听懂|听不懂)(?:那段|刚才那句|日语)?|下课了|现在可以听[啦了]|我?(?:正在|在)(?:上课|开会)|用文字就好)[，,。！!？?]/, '')
    .replace(/[，,]?(?:好不好|好不|可以|行不行|就好|就行|好|行)$/, '')
    .replace(/^(?:[哈嘿嘻]{2,})?(?:那|再|请|麻烦)?你?(?:能|可以|来|试着)?[再先]?/, '')
    .replace(/日语|中文|普通话|汉语|日文|一?[个段条句]|版的?|(?<=撒娇)(?:一下|的)/g, '');
  const core = request.replace(/^(?:我)?好?想听听?你?/, '').replace(/(?:给我听听?|听听|看看|试试)$/, '');
  if (/^(?:给我)?(?:来|发|留|回|录)?撒娇(?:晚安|早安)?(?:语音|声音)$/.test(core)
    || /^(?:给我)?(?:用|来|发|回)?语音(?:给我|跟我)?撒娇$/.test(core)
    || /^撒娇语音(?:来|发给我)$/.test(core)) return 'voice';
  if (/^(?:给我|自己)?撒娇$/.test(core)) return request.includes('听') ? 'voice' : 'play';
  if (/^用?(?:打字|文字)(?:给我)?撒娇$/.test(core)) return 'play';
  return 'meta';
}

// 只读本人的话，不把歌词、引述或功能咨询当成语音偏好。
function voiceIntent(text) {
  const raw = String(text || '').trim();
  const words = raw.replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/g, '')
    .replace(/能不能|可不可以|能否/g, '可以')
    .replace(/(?:不用|别|不要)(?:再)?(?:打字|文字回复)/g, '');
  if (/^(?:他说|她说|有人说|转述|引用|[“「『"])/.test(raw)) return 'meta';
  if (TEXT_ONLY_RE.test(words) || /(?:我|还)在上课|不方便听|没带耳机/.test(words)) return 'text';
  if (META_VOICE_RE.test(words)) return 'meta';
  const request = playfulRequest(raw);
  if (request === 'play' && /打字|文字/.test(words)) return 'text';
  if (request) return request;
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

function familiarWith(memory, chatKey, senderId) {
  if (chatKey.startsWith('private:')) return true;
  if (!senderId || !memory) return false;
  try {
    const person = typeof memory.getMember === 'function'
      ? memory.getMember(chatKey, String(senderId)) : memory.getPerson?.(String(senderId));
    return Number(person?.relationship?.warmth) >= 22 || Number(person?.relationship?.interactions) >= 15;
  } catch {
    return false;
  }
}

function calledName(words, names) {
  return names.find(name => {
    if (!name || !words.startsWith(name)) return false;
    const rest = words.slice(name.length);
    if (/^[\s,，、~～！!？?。]/.test(rest)) return true;
    // 中文连写只认完整名字后紧跟的本人邀约，不能靠相似昵称或转述提升权限。
    return name.length >= 2 && rest.length <= 36 && !INDIRECT_RE.test(rest) && !/[@“”「」『』"他她]|帮我转|给别人|如果|假如/.test(rest)
      && /^(?:给我(?:发|来|留)|能不能给我发|我想听你)/.test(rest) && voiceIntent(rest) === 'voice';
  });
}

// 仅在同一人和自己来回聊的短窗口内延续点名。遇到新发言人、其他引用或 @ 他人即中断。
function voiceAudience(context) {
  const { chatKey = '', triggerEntries, recentEntries = [], selfId, now = Date.now(), names = [] } = context;
  if (!chatKey.startsWith('group:') || !triggerEntries?.length) return context;
  const sender = triggerEntries[0]?.senderId;
  if (!sender || triggerEntries.some(e => !sameChatMessage(e, chatKey) || e.senderId !== sender)) return context;
  const isDirect = e => {
    if (e.reply || e.mentionsSelf) return directlyAddressed(e, selfId);
    const words = authoredMessageText(e).replace(/^@/, '');
    return Boolean(calledName(words, names));
  };
  const first = triggerEntries[0];
  let addressed = false;
  let answered = false;
  let anchoredAt = 0;
  const prior = recentEntries.map(e => {
    if (!e || (e.chatKey && e.chatKey !== chatKey) || e.ts < now - TEXT_PREFERENCE_MS
      || !(e.ts < (first.ts || now)) || (e.eventKind && e.eventKind !== 'message')) return e;
    if (e.ts - anchoredAt > 120000) addressed = answered = false;
    if (e.self) {
      if (addressed) answered = true;
    } else if (e.senderId !== sender) {
      addressed = answered = false;
    } else if (isDirect(e)) {
      addressed = true;
      anchoredAt = e.ts;
      return e.mentionsSelf ? e : { ...e, mentionsSelf: true };
    } else if (e.reply || /@|\[引用/.test(e.text)) {
      addressed = answered = false;
    } else if (answered) {
      return { ...e, mentionsSelf: true };
    }
    return e;
  });
  let active = answered && now - anchoredAt <= 120000;
  const entries = triggerEntries.map(e => {
    const direct = isDirect(e);
    if (direct) active = true;
    else if (e.reply || /@|\[引用/.test(e.text)) active = false;
    // 只在本轮规划副本去掉文字点名，原消息和引用不变。
    if (direct && !e.reply) {
      const words = authoredMessageText(e);
      const name = calledName(words, names);
      if (name) return { ...e, mentionsSelf: true, text: words.slice(name.length).replace(/^[\s,，、~～！!？?。]+/, '') };
    }
    return active && !e.mentionsSelf ? { ...e, mentionsSelf: true } : e;
  });
  return { ...context, triggerEntries: entries, recentEntries: prior };
}

function directMessages({ chatKey = '', triggerEntries = [], selfId = '' }) {
  const entries = (Array.isArray(triggerEntries) ? triggerEntries : []).filter(e => sameChatMessage(e, chatKey));
  if (chatKey.startsWith('private:')) {
    return entries.every(e => !e.senderId || String(e.senderId) === chatKey.slice(8)) ? entries : [];
  }
  const sender = entries[0]?.senderId;
  return chatKey.startsWith('group:') && sender
    && entries.every(e => e.senderId === sender && directlyAddressed(e, selfId)) ? entries : [];
}

function playfulHint(voice) {
  const channel = voice
    ? '对方点名想听，优先用 send_voice 发一条短语音，emotion 选 playful 或 shy。默认说日语，填中文 meaning，不另配字幕。只有明确指定中文才用中文说。'
    : '这次用一句简短中文文字接住玩笑。';
  return '（' + channel + '这是个轻松的玩笑。直接用你自己的口气撒娇，软软地讨一件小事，或带笑耍一点小赖。顺着刚聊的细节，没前文就接对方逗你的语气，别光看钟点就聊睡觉或要人陪。省去预告和点评，别让对方先示范或给回报。不编往事，不重复刚用过的梗，不加专属称呼，不认领关系。）';
}

export function voiceTurnPlan(context) {
  const current = voiceAudience(context);
  const constraints = voiceReplyConstraints(current);
  const request = playfulRequest(authoredMessageText(directMessages(current).at(-1)));
  // 通道受限时，直接把打字当成这次撒娇。避免把技术限制演成自己不愿意。
  if (request === 'voice' && (constraints.textOnly || !current.ttsEnabled)) {
    return {
      ...constraints,
      hint: '（用一句简短中文文字接住玩笑。这句话本身就是撒娇，甜一点点就够了。只写一个你想向对方讨的具体小愿望，顺着刚才的话软软地开口。避开刚用过的梗。不谈语音、听不听、肯不肯或补发，不解释原因，不加专属称呼，不认领关系。）'
    };
  }
  if (request === 'play') {
    return { ...constraints, hint: [constraints.hint, playfulHint(false)].filter(Boolean).join('') };
  }
  if (constraints.textOnly && !constraints.balance) return constraints;
  const { hint, preferred, casual } = voiceOpportunity(current);
  // 只有明确邀请和适合开口的短交流可提前结束文字间隔。选通道不改变本轮是否发言。
  if (!preferred || current.proactive || (casual && constraints.balance)) {
    return constraints.balance ? constraints : { ...constraints, hint };
  }
  return {
    ...constraints, textOnly: false, preferred: true,
    hint: hint + '（本轮若要回应，首选 send_voice，默认一句短日语，指定语言照办。填中文 meaning 和 done:true 就完成，无需再调 send_message。要讲细节就打字，平时仍以文字为主。）'
  };
}

// 闲聊的短接话才适合偶尔开口。问答、代述、操作请求和不方便外放的场合不升级。
const CASUAL_EXCLUDE_RE = /(?:[不没别未否‘’『』@#<>]|禁止|无需|算了|上课|开会|耳机|外放|室友|安静|咋|为啥|几|多[少长久远大]|哪|谁|吗|呢|(?<![这那])么|可否|能否|是嘛|如何|是否|何时|啥|www\.|\w+\.[a-z]{2,}|[0-9]{3,}|[他她]|转发|示例|举例|别人|同学|舍友|查|帮|整理|安装|配置|故障|角色|台词|软件|功能|操作|游戏|电脑|账号|显卡|版本|命令|数据|服务器|请|告诉|试试|试一下|示范|建议|看看|找找|原因|处理|修理|写一|记住|提醒|截图|工具|图片|记录|系统|渠道|项目|访问|推送|网络|联网|接口|请求|测试|提交|更新|编辑)/i;

function casualMoment(text, sender, chatKey, recentEntries, now, elapsed, incoming) {
  const words = text.replace(/^@\S+\s+/, '').trim();
  if (!words || words.length > 30 || NOT_BANTER_RE.test(words)) return noOpportunity;
  const fallback = AFFECTION_RE.test(words)
    ? optional('（心声直觉：如果这句是在跟你亲昵或逗趣，试着用 send_voice 带点笑意回一句，不复述原话。没这个气氛就打字。）')
    : noOpportunity;
  if (!sender || elapsed < FOLLOWUP_WINDOW_MS || [...words].length < 3) return fallback;
  // 一人连续多气泡、助手的多个回包都只算一次。跨会话记录和本轮触发不计入。
  const since = now - FOLLOWUP_WINDOW_MS;
  let mine = false;
  let exchanges = 0;
  for (const e of recentEntries || []) {
    if (!e || e.ts < since || !(e.ts < now) || (e.chatKey && e.chatKey !== chatKey)
      || (e.eventKind && e.eventKind !== 'message')) continue;
    if (!e.self) mine = String(e.senderId) === sender;
    else if (mine && e.text && !/^\[/.test(e.text)) {
      exchanges++;
      mine = false;
    }
  }
  if (exchanges < 3) return fallback;
  const current = incoming[0];
  if (incoming.length === 1 && current?.senderId && !current.reply && !current.media?.length
    && !/\[引用/.test(current.text) && (current.mentionsSelf || !/@/.test(text))
    && [...words].length <= 24 && !CASUAL_EXCLUDE_RE.test(words)) {
    return { casual: true, ...preferVoice('（你们已经用文字聊了几轮。这次若只是轻松接话，试试用 send_voice 顺着刚才的话短短回一句。要回答问题、补充信息或对方刚改了主意，就打字。）') };
  }
  return fallback.hint ? fallback : optional('（心声直觉：你们已经用文字聊了几轮。如果正聊得起劲，笑一声或软软接一句比打字更传神，可以用 send_voice 代替这一句。普通叙述、追问和讲细节继续打字。）');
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
    && /语音|听|打字|文字|文本|外放|在开会|开会中|上课|室友睡了|声音|唱|哼|耳机/.test(e.text)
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
    if (e?.self && (!e.chatKey || e.chatKey === chatKey) && VOICE_LABEL.test(String(e.text || ''))
      && e.ts > last && e.ts <= now) last = Number(e.ts);
  }
  return last > 0 ? Math.max(0, now - last) : Infinity;
}

// 一条回复拆成多个气泡仍算一轮。只从本会话里实际发出的文字判断，表情、附言与系统事件不凑数。
function needsTextTurns({ recentEntries = [], chatKey, now }, elapsed) {
  if (elapsed >= BALANCE_WINDOW_MS) return false;
  const after = now - elapsed;
  let pending = false;
  let remaining = chatKey.startsWith('group:') ? 6 : 4;
  const messages = recentEntries.filter(e => e && (!e.chatKey || e.chatKey === chatKey)
    && (!e.eventKind || e.eventKind === 'message') && e.ts > after && e.ts <= now);
  for (const e of messages.sort((a, b) => a.ts - b.ts)) {
    if (!e.self) {
      pending = true;
    } else if (pending && String(e.text || '').trim() && !/^\[(?:图片|动画表情|表情|视频|文件|(?:QQ)?语音)/.test(e.text)) {
      pending = false;
      if (--remaining === 0) return false;
    }
  }
  return true;
}

// 一句「翻译」只接自己被引用的语音，或紧邻的上一条语音。不能把要翻译的其他内容也套进来。
function asksVoiceMeaning(context, latest, body, elapsed) {
  if (!latest || body.length > 160 || !/翻译|听不懂|没听懂|意思|听不明白/.test(body)) return false;
  const question = requestText(body).replace(/^(?:刚才|刚刚)?(?:那句|这句|那条语音|语音)?/, '');
  const followup = question.replace(/^(?:听不懂|没听懂|听不明白)(?:日语)?[，,。]?/, '');
  if (!question || (followup && !/^(?:(?:请|帮我|AI)?翻译(?:一下|下)?|啥意思|什么意思)$/i.test(followup))) return false;
  if (directMessages(context).at(-1) !== latest) return false;
  if (latest.reply) return replyTargetsSelf(latest.reply, context.selfId) && VOICE_LABEL.test(latest.reply.text);
  if (elapsed > FOLLOWUP_WINDOW_MS) return false;
  const previous = context.recentEntries?.findLast(e => e?.self && (!e.chatKey || e.chatKey === context.chatKey)
    && e.ts <= (latest.ts || context.now || Date.now()));
  return VOICE_LABEL.test(previous?.text);
}

export function voiceReplyConstraints(context = {}) {
  const { chatKey = '', triggerEntries = [], selfId, voiceCooldownMs = 0 } = context;
  const textPreferred = prefersTextReply(context);
  const now = context.now ?? Date.now();
  const elapsed = timeSinceVoice({ ...context, now });
  const coolingDown = elapsed < voiceCooldownMs;
  const incoming = triggerEntries.filter(entry => sameChatMessage(entry, chatKey)
    && (!chatKey.startsWith('private:') || !entry.senderId || String(entry.senderId) === chatKey.slice(8)));
  const directed = chatKey.startsWith('group:') ? incoming.filter(entry => directlyAddressed(entry, selfId)) : [];
  const latest = (directed.length ? directed : incoming).at(-1);
  const body = authoredMessageText(latest);
  const intent = voiceIntent(body);
  const translate = !intent && asksVoiceMeaning(context, latest, body, elapsed);
  const discussion = intent === 'meta' && /语音|声音|听你|给我听|唱歌|哼两句/.test(body);
  const limited = context.quotaLimited === true;
  const writing = context.ttsEnabled === true && (translate || TECH_TROUBLESHOOT_RE.test(body)
    || (chatKey.startsWith('group:') && (!directed.length || new Set(directed.map(e => e.senderId)).size > 1
      || (intent !== 'voice' && !familiarWith(context.memory, chatKey, latest?.senderId)))));
  // 硬性限制与文字间隔互斥，后者才允许由当前社交时机覆盖。
  const balance = context.ttsEnabled === true && intent !== 'voice' && !translate && !textPreferred
    && !discussion && !coolingDown && !limited && !writing
    && (elapsed < EXCHANGE_COOLDOWN_MS || needsTextTurns({ ...context, now }, elapsed));
  const hint = translate ? '（对方想听懂你说的那一句。优先对照被引用的语音，否则看紧挨着的上一条语音。按原话或留档大意，用简短中文文字直接解释，别再发语音，也别笑对方听不懂。找不到原话就问清，不猜。）'
    : textPreferred ? '（对方现在不方便听语音，本轮如需回应请用文字。若对方要求暂停，保持安静。）'
    : discussion ? '（本轮是转述、引用或讨论语音，并非本人邀请。只用文字接当前的话题，不用对着被提到的人说话。）'
    : coolingDown ? '（这轮只打字，不用解释原因。对方没听懂时用中文简短说明上一句的意思，找不到原话就先问清，别猜。）'
    : limited || writing || balance ? '（这轮如果要回，直接用文字接话。别提工具、限额或选择文字的原因，也别承诺稍后补发。）'
    : '';
  return { textPreferred, coolingDown, discussion, limited, writing, balance, textOnly: Boolean(hint), hint };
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
export function buildVoiceResonanceHint(context = {}) {
  return voiceOpportunity(context).hint;
}

const noOpportunity = Object.freeze({ hint: '', preferred: false });
const optional = hint => ({ hint, preferred: false });
const preferVoice = hint => ({ hint, preferred: true });

function voiceOpportunity({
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
  if (ttsEnabled !== true) return noOpportunity;

  const isPrivate = String(chatKey).startsWith('private:');
  // 不把群友各自说的话拼成一个语音请求。群里只对明确点名或引用自己的消息给提示。
  const nonSelfTriggers = directMessages({ chatKey, triggerEntries, selfId });
  if (!nonSelfTriggers.length && (!isPrivate || triggerEntries?.length)) return noOpportunity;
  const statements = nonSelfTriggers.map(authoredMessageText).filter(Boolean);
  const combined = statements.join(' ');

  const intent = voiceIntent(statements.at(-1)) || voiceIntent(combined);
  if (intent === 'meta' || intent === 'text' || prefersTextReply({ chatKey, triggerEntries: nonSelfTriggers, recentEntries: Array.isArray(recentEntries) ? recentEntries : [], selfId, now })) return noOpportunity;
  const recentVoiceAgoMs = timeSinceVoice({ chatKey, recentEntries, now, lastVoiceAt });
  if (intent === 'play') return noOpportunity;
  if (intent === 'voice' && playfulRequest(statements.at(-1) || '') === 'voice') {
    return recentVoiceAgoMs < voiceCooldownMs || TECH_TROUBLESHOOT_RE.test(combined) ? noOpportunity : preferVoice(playfulHint(true));
  }

  // 1. 刚发过日语语音后朋友说「没听懂/好听但听不懂」：即便在语音冷却内也要帮她自然接住这份互动
  if (recentVoiceAgoMs <= FOLLOWUP_WINDOW_MS && DID_NOT_UNDERSTAND_RE.test(combined)
    && !TECH_TROUBLESHOOT_RE.test(combined)
    && (/(?:听不懂|没听懂|刚才|日语|语音|你说的|翻译一下)/.test(combined) || /^(?:啥意思|什么意思|说的啥|说的什么)[呀啊呢?？ ]*$/.test(combined))) {
    if (recentVoiceAgoMs < voiceCooldownMs) return optional('（心声跟进：对方可能没听懂上一条语音。用简短中文文字解释，不重复发语音。）');
    if (intent === 'voice' && /中文|汉语|普通话/.test(combined)) {
      return preferVoice('（心声跟进：这次明确想听中文，优先用 send_voice 把上一条语音的意思用一句中文说清。找不到原话时先问清，不编造。）');
    }
    return optional('（心声跟进：对方刚听了你的语音但没太听懂；翻看【过去状态】里你那条 [语音…] 记录的原话与大意，带点俏皮或温柔把刚才那句心意用中文讲给他听吧，别冷淡甩一句“听不懂就算了”；若对方明确想听中文语音，也可换中文说一句短的。）');
  }

  if (recentVoiceAgoMs < voiceCooldownMs) return noOpportunity;

  // 2. 空间 → 私聊跨界关心唤醒
  if (isPrivate && proactive && /空间近况回响/.test(String(wakeNote || ''))) {
    if (recentVoiceAgoMs < SPONTANEOUS_COOLDOWN_MS) return noOpportunity;
    return optional('（心声直觉：这是你刷到好友动态后主动去私聊关心 TA；除了简短打字，如果你觉得亲口说一句温柔鼓励或调侃更能传达心意，也可以自主用 send_voice 发一条短语音。）');
  }

  if (!combined) return noOpportunity;

  // 3. 防刷屏冷却 + 技术排错/查资料场景退避（正经解题打字更清晰）
  if (TECH_TROUBLESHOOT_RE.test(combined)) return noOpportunity;
  if (intent === 'voice') {
    if (/唱|哼/.test(combined)) return preferVoice('（心声直觉：对方邀请你唱或哼两句，优先用 send_voice 轻哼一小段，emotion="humming"。不用文字扮演音效，不承诺完整演唱。）');
    return preferVoice('（心声直觉：仅本轮，如果对方确实想听你说话，优先用 send_voice 说一两句，遵循对方的语言偏好。等工具确认成功，不重复发同一句文字；失败时别声称已发出。）');
  }
  if (recentVoiceAgoMs < EXCHANGE_COOLDOWN_MS || INDIRECT_RE.test(combined)) return noOpportunity;
  // 切勿把否定、代述或求助长文当作要亲口安慰的信号。
  if (combined.length > 80 || /(?:几点|多久|多少|开服|攻略|请问|推荐|故障|电脑|设备|软件|应用崩溃|这道题|这个角色|怎么(?:办|解决|处理)|帮我(?:分析|查|找|解释)|他[们也说]|她[们也说]|我(?:的)?朋友|同学说|同事说|别安慰|不用安慰|不需要安慰|别哄|不想听|不想你|一点也不累)/.test(combined)) return noOpportunity;

  // 4. 结合人物关系温度，避免对完全陌生冷淡的群友突兀发语音
  const primarySenderId = String(
    nonSelfTriggers[nonSelfTriggers.length - 1]?.senderId || ''
  ).trim();
  if (!familiarWith(memory, chatKey, primarySenderId)) return noOpportunity;

  const audioReply = nonSelfTriggers.some(e => Array.isArray(e.media)
    && e.media.some(m => m?.kind === 'audio' && !m.fromFile)
    && !e.media.some(m => m?.kind === 'video'));
  const closeMoment = RELIEF_RE.test(combined) && !/(?:不想你|别抱|不要抱|别夸|不用夸|比如|假如|如果|他说|她说)/.test(combined);
  const personal = combined.length <= 52 && PERSONAL_MOMENT_RE.test(combined)
    && !/(?:别|不要|不用|不想被|不需要|没考上|差点|希望|他|她|朋友|同学|别人|[?？]|https?:)/.test(combined);
  const goodNews = GOOD_NEWS_RE.test(combined) && !/[没未不否假?？]|要是|如果|差点|希望/.test(combined);
  const hour = cstHourOf(now);
  const bedtime = (hour >= 22 || hour <= 2) && GOODNIGHT_RE.test(combined);
  if (recentVoiceAgoMs < SPONTANEOUS_COOLDOWN_MS && !audioReply && !closeMoment
    && !personal && !goodNews && !bedtime) return noOpportunity;
  if (audioReply && !COMFORT_NEED_RE.test(combined)) {
    return preferVoice('（心声直觉：对方用语音找你。听清内容且适合闲聊时，试着用 send_voice 顺着话题接一句。听不清就打字确认，不猜内容。）');
  }

  if (COMFORT_NEED_RE.test(combined)) {
    const comfort = personal || closeMoment || /(?:考砸|挂科|心累|好累|累坏了|累死|睡不着|失眠|难受|委屈)/.test(combined);
    const suggest = comfort ? preferVoice : optional;
    return suggest('（心声直觉：如果对方正在找你倾诉，试着用 send_voice 轻声接住最让人难受的那一点，别急着讲道理。用 encouraging 或 soft，说一句就好，不再发一遍文字。需要讨论具体办法就打字。）');
  }

  if (goodNews) {
    return preferVoice('（心声直觉：这份好消息值得让对方听见你的开心。想祝贺时，优先用 send_voice 笑着说一句，点到对方刚做成的事就好，不编经历，不再配字幕。）');
  }

  if (personal) {
    return preferVoice('（对方在说自己的近况。需要的是鼓励、安慰或一起高兴时，用 send_voice 回应刚才那件事。遇到实质问题先文字回答。）');
  }

  if (closeMoment) {
    return preferVoice('（心声直觉：若要回应熟人的问候、撒娇或打气，这回试试 send_voice，让对方听出你在笑或认真陪着。只说一句贴着眼前的话，不叠文字或表情。）');
  }

  if (CREATION_SHARE_RE.test(combined)) {
    return optional('（心声直觉：熟人正拿自己琢磨的作品或进度给你看呢；先认真回应具体细节，若兴致来了也可自主用 send_voice 亲口夸一句或打打气（可用 followText 顺手跟一句中文细节反馈），只打字也完全可以。）');
  }

  if (PLAYFUL_BANTER_RE.test(combined)) {
    return optional('（心声直觉：这会儿正好在熟人互怼开玩笑；如果你兴致来了，也可以自主选 send_voice（emotion="teasing" 或 "playful"，填上 meaning）带声轻笑亲口回敬/调侃一句，比纯文字更有灵气，用不用随你心情。）');
  }

  if (bedtime) {
    return preferVoice('（心声直觉：对方真要休息了，适合用 send_voice 轻轻道句晚安，emotion="whisper"。用一句短的收尾，不追问、不叠文字，不主动唱歌。）');
  }

  return casualMoment(combined, primarySenderId, chatKey, recentEntries, now, recentVoiceAgoMs, nonSelfTriggers);
}
