// QQ 空间形态多样化、排版去模版化与多元素材抽样（独立模块，保持 daily-moments.js 行数可控）。

export const MOMENT_FORMATS = Object.freeze([
  {
    id: 'one_liner',
    label: '极短随手碎碎念',
    weight: 0.45,
    instruction: '本条走极短随手碎碎念（8~32字，单行写完不换行、不空行，想到啥丢一句就停，严禁扩写成多段小作文）'
  },
  {
    id: 'photo_caption',
    label: '配图带半句话',
    weight: 0.30,
    instruction: '本条走配图带半句话（6~28字，单行不换行；有贴切候选图就先看图再选 1 张配一句直觉反应，没合适图就纯发一句极短文字，不解说画面）'
  },
  {
    id: 'short_casual',
    label: '自然连贯短段',
    weight: 0.20,
    instruction: '本条走随口两三句自然短段（35~75字，连贯写成一段、最多换一次行，严禁逐句回车分三段写诗，严禁用「……」开头转折）'
  },
  {
    id: 'story_spark',
    label: '偶尔展开',
    weight: 0.05,
    instruction: '本条可稍微展开讲一件真戳中兴致的事（80~120字，最多两段正常连贯文字，严禁逐句回车分行诗体和「……」套路转折）'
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
    '好听或离谱的翻唱与音乐',
    '刷到的新番、游戏名场面或奇怪脑洞',
    '甜咸奇怪吃法与突然想吃的零食',
    '晴雨天色、傍晚发呆时一闪而过的念头',
    '打游戏时的胜负欲或手残小吐槽'
  ],
  stances: [
    '想到一句就随手发一句，不硬凑长文',
    '好玩好看直白夸，无聊就直接划过',
    '只写此刻真实想法、感受或刷到的见闻，绝不编造线下出门经历'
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
