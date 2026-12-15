// QQ 空间形态多样化、真情心绪灵感池、排版去模版化与多元素材抽样（独立模块，保持 daily-moments.js 行数可控）。
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR } from '../core/config.js';
import { sanitizeUserText } from '../core/util.js';

export const MOMENT_FORMATS = Object.freeze([
  {
    id: 'one_liner',
    label: '有落点的精炼短句',
    weight: 0.45,
    instruction: '本条走精炼短句（14~42字，单行写完不换行；必须自带明确情绪、态度或好笑切口，严禁写成没头没尾的空壳谜语）'
  },
  {
    id: 'photo_caption',
    label: '实况配图直球一句',
    weight: 0.30,
    instruction: '本条走配图配真情一句（12~40字，单行不换行；若聊到 B 站视频优先调 capture_bilibili_frame 抽一帧 720P 真实画面亲眼看过再配，或从候选图挑 1 张真正贴合心情的图，绝不生硬解说画面）'
  },
  {
    id: 'short_casual',
    label: '走心日记 / 锐评短段',
    weight: 0.20,
    instruction: '本条走两三句自然连贯短段（40~85字，像随手写一段真情日记、作品锐评或一本正经的抽象吐槽，最多换一次行，严禁逐句回车分三段写诗，严禁用「……」开头转折）'
  },
  {
    id: 'story_spark',
    label: '兴致上头稍微展开',
    weight: 0.05,
    instruction: '本条可稍微展开写一件真触动你或让你上头的事（85~135字，最多两段正常连贯文字，像真情小日记或痛快评番，严禁逐句回车分行诗体和「……」套路转折）'
  }
]);

export const MOMENT_MOODS = Object.freeze([
  {
    id: 'heart_diary',
    label: '真情心绪日记',
    weight: 0.40,
    instruction: '以真情实感的日记心境为主：把近期打动你的小情绪、心事微光、温柔感触或脱敏后的暖心瞬间坦诚写出来（绝不泄群名/人名/私事），让人读完能感受到你真的活着、真的在意过。'
  },
  {
    id: 'hobby_take',
    label: '爱好与见闻直球锐评',
    weight: 0.25,
    instruction: '以鲜明直球的个人观点为主：从近期刷到的 B 站视频、番剧、二游、歌曲或怪脑洞里挑一条真有感触的聊出你的真实态度（好听好看直白夸，离谱就吐槽，不当搬运播报）；聊具体 B 站视频时优先调 capture_bilibili_frame 抽一帧真画面配图。'
  },
  {
    id: 'playful_abstract',
    label: '02 式抽象玩梗 / 反差整活',
    weight: 0.20,
    instruction: '来一把清爽古灵精怪的 02 式抽象整活或反差玩梗：可以一本正经宣布奇怪宣言、对着甜食/动漫名场面突然中二发癫、或用软腹黑口吻来句让人笑出声的离谱吐槽，有梗有反差、不低俗不老油条。'
  },
  {
    id: 'sharp_moment',
    label: '有分量的极简心境 / 配图一击',
    weight: 0.15,
    instruction: '用极简但极有分量的一两句话直戳画面与情绪张力（像“如果情绪有天气，那我困在阴天里”那样本身就立得住），绝不写“视线飘走了”“有些话让人手痒”这类不知所云的空壳句。'
  }
]);

function shuffle(list, random = Math.random) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const r = Math.max(0, Math.min(0.999999999, Number(random()) || 0));
    const j = Math.floor(r * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** 按 45% / 30% / 20% / 5% 概率抽取本次空间动态形态，打破单一小作文节奏。 */
export function pickMomentFormat(random = Math.random) {
  const sample = Math.max(0, Math.min(0.999999999, Number(random()) || 0));
  let acc = 0;
  for (const fmt of MOMENT_FORMATS) {
    acc += fmt.weight;
    if (sample < acc) return fmt;
  }
  return MOMENT_FORMATS[0];
}

/** 按 40% 真情日记 / 25% 直球锐评 / 20% 抽象玩梗 / 15% 有分量短句 抽取本次表达灵魂。 */
export function pickMomentMood(random = Math.random) {
  const sample = Math.max(0, Math.min(0.999999999, Number(random()) || 0));
  let acc = 0;
  for (const mood of MOMENT_MOODS) {
    acc += mood.weight;
    if (sample < acc) return mood;
  }
  return MOMENT_MOODS[0];
}

/**
 * 零 LLM 成本采集近 48 小时自己发出的真情语音大意（严格脱敏去人名/QQ号/群名），
 * 让 02 写空间日记时有真实的近期情感锚点，而不是躲回“窗边光影”写空话。
 */
export function collectRecentEmotionalMoments(dataDir = DATA_DIR, { hours = 48, limit = 4, now = Date.now() } = {}) {
  const dbPath = path.join(path.resolve(String(dataDir || DATA_DIR)), 'messages.sqlite');
  if (!fs.existsSync(dbPath)) return [];
  const cutoff = Number(now) - Math.max(1, Number(hours) || 48) * 3600_000;
  const out = [];
  const seen = new Set();
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare(`
      SELECT text, ts FROM messages
      WHERE self = 1 AND ts >= ? AND text LIKE '%[语音%'
      ORDER BY ts DESC LIMIT 20
    `).all(cutoff);
    for (const row of rows) {
      const raw = String(row?.text || '');
      const meaningMatch = /台词大意[：:]\s*([^）\]]+)/.exec(raw);
      if (!meaningMatch) continue;
      let snippet = sanitizeUserText(meaningMatch[1])
        .replace(/https?:\/\/\S+/g, '')
        .replace(/\b\d{5,}\b/g, '')
        .replace(/@\S+/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 72);
      if (snippet.length < 6) continue;
      // 去掉可能指向特定群友外号/英文 ID 的片段，只留可公开抒怀的情绪种子
      if (/(?:杂鱼|色色|笨蛋|大变态|去死)/.test(snippet)) continue;
      if (seen.has(snippet)) continue;
      seen.add(snippet);
      out.push(`曾温柔用语音说过一句心意（大意：「${snippet}」）`);
      if (out.length >= limit) break;
    }
  } catch { /* non-fatal inspiration read */ } finally {
    try { db?.close(); } catch { /* 只读连接可能已关闭 */ }
  }
  return out;
}

/** 构造每日动态的 userPrompt（抽离自 daily-moments.js，保持主文件行数克制）。 */
export function buildDailyMomentUserPrompt({
  nowText,
  dayKey,
  source,
  mood,
  fmt,
  maxResearchCalls,
  maxImages,
  recentPosts,
  interests,
  lifeFeedIdeas = [],
  emotionalMoments = [],
  groupsForPrompt = [],
  snapshotGroups = [],
  momentCandidates = [],
  imageCandidates = [],
  webSearchEnabled = true
}) {
  const lifeFeedLine = lifeFeedIdeas.length
    ? `【可参考的见闻（不是必须发）】${lifeFeedIdeas.map((item) => sanitizeUserText(
      `${String(item.title || '')}（${item.source === 'bilibili' ? 'B站' : item.source || '见闻'}）${item.url}`
    )).join('；')}。`
      + '聊具体 B 站视频时，非常鼓励先调 capture_bilibili_frame(urlOrBvid) 抽一帧 720P 真实画面亲眼看看，够出片就直接选为配图；不要写成新闻播报。'
    : '';
  const emotionLine = emotionalMoments.length
    ? `近期真实心绪微光（已脱敏，可化作日记感触，严禁点名或泄隐私）：${emotionalMoments.join('；')}`
    : '';

  const materialLines = source === 'self'
    ? [
      '【自己的动态】（从你的真情心绪、爱好见闻或此刻脑洞里挑一件；不虚构现实线下出行。）',
      `【你的兴趣与立场（参考）】${JSON.stringify(interests)}`,
      ...(emotionLine ? [emotionLine] : []),
      ...(lifeFeedLine ? [lifeFeedLine] : []),
      webSearchEnabled ? '需要核实公共话题时可先搜一次，照实写感受别编造。' : '没有外部素材也没关系，一条真情实感的想法就够。'
    ]
    : source === 'mixed'
      ? [
        '【自己的动态】以 02 本人的真情日记、直球锐评或抽象脑洞为主。',
        `【你的兴趣与立场（参考）】${JSON.stringify(interests)}`,
        ...(emotionLine ? [emotionLine] : []),
        ...(lifeFeedLine ? [lifeFeedLine] : []),
        '【群聊与近期氛围材料】（可把打动你的情绪完全脱敏化成自己的心事，绝不暴露群名、人名、私密原话，禁止写成群聊汇总）',
        JSON.stringify({ candidates: momentCandidates.slice(0, 3), groups: groupsForPrompt })
      ]
      : [
        '【群聊材料】（候选瞬间 + 群背景；只挑一个真戳中你的瞬间脱敏写感受，不需要转述或汇总）',
        JSON.stringify({ candidates: momentCandidates, groups: groupsForPrompt })
      ];

  const summaryLines = source === 'self'
    ? ['【内部群摘要】本次没有收集群聊，提交时 groupSummaries 必须为空数组 []。']
    : ['【内部群摘要】提交时按 chatKey 原样填回 groupSummaries；只是留档，不要写进正文。',
      JSON.stringify(snapshotGroups.map((group) => ({ chatKey: group.chatKey, groupName: group.groupName })))];

  return [
    `【上海时间】${nowText}`,
    `【总结日期】${dayKey}`,
    `【内容来源】${source === 'self' ? '人设自己的动态' : source === 'mixed' ? '人设为主，真情与见闻交织' : '群聊见闻'}`,
    `【可忽略的灵感】本次灵魂方向（优先贴合）：${mood.label} —— ${mood.instruction}；本次篇幅参考：${fmt.instruction}`,
    `【预算】最多研究 ${maxResearchCalls} 次；最多配图 ${maxImages} 张（可用 capture_bilibili_frame 现场抽高清视频帧，或从可选配图里选）。`,
    '【最近已发动态】',
    JSON.stringify(recentPosts),
    ...materialLines,
    ...summaryLines,
    '【可选配图】',
    JSON.stringify(imageCandidates)
  ].join('\n\n');
}

/** 将历史已发动态压缩成单行主题摘要（去除原文排版），切断三段诗体的自我克隆。 */
export function summarizeRecentPostsForPrompt(records = [], max = 6) {
  const limit = Math.max(1, Number(max) || 6);
  return (Array.isArray(records) ? records : [])
    .filter((record) => record && record.status === 'published' && String(record.content || '').trim())
    .slice(0, limit)
    .map((record) => {
      const flat = String(record.content || '').replace(/\s+/g, ' ').trim();
      const topic = flat.length > 42 ? `${flat.slice(0, 42)}…` : flat;
      return { day: record.dayKey || '', topic };
    });
}

/** 检测 AI 模板散文诗与固定段首「……」套路转折。 */
export function stanzaTemplateReason(text) {
  const t = String(text || '').trim();
  if (!t) return '';
  if ((t.match(/\n\s*\n/g) || []).length >= 2) {
    return '拆成了三段以上的空行分行诗体';
  }
  if ((t.match(/\n/g) || []).length >= 4) {
    return '几乎每句回车换行，像模板散文诗';
  }
  if (/(?:^|\n)\s*……/.test(t)) {
    return '用了「……」开头转折抖机灵的固定模板';
  }
  return '';
}

/** 从见闻池中按来源均衡轮询抽样并避开近期已提过的话题，避免总读前几条。 */
export function pickLifeFeedIdeas(candidates = [], recentTopics = [], random = Math.random, count = 4) {
  const valid = (Array.isArray(candidates) ? candidates : [])
    .filter((item) => item && typeof item.title === 'string' && item.title.trim() && typeof item.url === 'string' && item.url.trim())
    .slice(0, 40);
  if (!valid.length) return [];

  const topicBlob = (Array.isArray(recentTopics) ? recentTopics : [])
    .map((item) => (typeof item === 'string' ? item : String(item?.topic || item?.content || '')))
    .join('\n')
    .toLowerCase();

  const fresh = valid.filter((item) => {
    const url = item.url.trim().toLowerCase();
    const head = item.title.replace(/【[^】]{1,12}】/g, '').trim().slice(0, 8).toLowerCase();
    if (url && topicBlob.includes(url)) return false;
    if (head.length >= 4 && topicBlob.includes(head)) return false;
    return true;
  });
  const pool = fresh.length ? fresh : valid;

  const buckets = new Map();
  for (const item of pool) {
    const key = String(item.via || item.source || 'default');
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(item);
  }
  const queues = shuffle([...buckets.values()], random).map((group) => shuffle(group, random));
  const picked = [];
  const cap = Math.max(1, Number(count) || 4);
  while (picked.length < cap && queues.some((q) => q.length > 0)) {
    for (const q of queues) {
      if (picked.length >= cap) break;
      if (q.length > 0) picked.push(q.shift());
    }
  }
  return picked;
}

/** 随机抽样表情库候选配图，优先避开最近用过的图片，打破固定前 10 张局限。 */
export function sampleMomentStickers(entries = [], recentImageRefs = [], random = Math.random, limit = 12) {
  const used = new Set((Array.isArray(recentImageRefs) ? recentImageRefs : []).map(String).filter(Boolean));
  const valid = (Array.isArray(entries) ? entries : [])
    .filter((item) => item && item.id && item.url && item.hidden !== true);
  const fresh = shuffle(valid.filter((item) => !used.has(String(item.id))), random);
  const stale = shuffle(valid.filter((item) => used.has(String(item.id))), random);
  return [...fresh, ...stale].slice(0, Math.max(1, Number(limit) || 12));
}

const ZERO_TWO_INTERESTS = Object.freeze({
  topics: [
    '夜里听歌、哄朋友或突然冒出来的走心小日记与真实心情',
    '刷到的新番、二游（鸣潮/星铁等）名场面、机甲或B站神视频直球锐评',
    '02 式古灵精怪的抽象脑洞、反差玩梗与一本正经胡说八道',
    '蜂蜜甜咸奇怪吃法与突然嘴馋的小执念',
    '走出鸟笼后对大海、樱花与自由瞬间的微光感触'
  ],
  stances: [
    '把 QQ 空间当成真心话和好玩的自留地，拒绝没头没尾的空壳谜语和泛泛鸡汤',
    '喜欢或嫌弃都直白鲜活，有自己的小主见和情绪温度',
    '只写此刻真实心境、感想或刷到的真实见闻，绝不编造线下出门经历'
  ]
});

/** 为自定义 02 卡提供兜底兴趣锚点，同时完整保留内置卡既有 interests.json 配置。 */
export function resolvePersonaInterests(persona = {}, builtinInterests = null) {
  const topics = Array.isArray(builtinInterests?.topics) ? builtinInterests.topics : [];
  const stances = Array.isArray(builtinInterests?.stances) ? builtinInterests.stances : [];
  if (topics.length || stances.length) {
    return { topics, stances };
  }
  const roleText = String(persona?.roleText || '');
  const botName = String(persona?.botName || '');
  if (/Zero\s*Two|\b02\b/i.test(roleText) || botName.trim() === '02') {
    return {
      topics: [...ZERO_TWO_INTERESTS.topics],
      stances: [...ZERO_TWO_INTERESTS.stances]
    };
  }
  return { topics: [], stances: [] };
}
