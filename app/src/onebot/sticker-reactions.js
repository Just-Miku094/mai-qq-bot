import { authoredMessageText, replyTargetsSelf } from '../core/util.js';

// 只匹配这轮本人说的话与图的公开备注，不把别的群聊记录（lastContext）带进来。
// 左侧是对方表达的情境，右侧是适合作为回应的标签，两者不必相同。
const replies = [
  [/晚安|睡觉了|先睡了|去睡了|おやすみ/, /晚安|睡觉|睡啦|好梦|盖被|おやすみ/],
  [/早安|早上好|おはよう/, /早安|早上好|起床|早呀|おはよう/],
  [/你好|我回来啦|我回来了|好久不见|在吗|初次见面/, /问候|你好|挥手|欢迎|打招呼|招手/],
  [/谢谢|多谢|感谢|辛苦你了|ありがとう/, /不客气|小事|不用谢|包在我身上|比心|敬礼|收到/],
  [/考砸|没考过|没通过|失败了|好累|委屈|难过|好烦|安慰我|不开心|失落|心累|呜呜|抱抱|贴贴|想你/, /安慰|抱抱|拥抱|摸头|贴贴|心疼|拍拍|鼓励|加油|陪伴/],
  [/考过了|通过了|成功了|终于.{0,5}完成了|获奖|做好了|搞定了|好消息|上岸了/, /庆祝|恭喜|鼓掌|撒花|好棒|点赞|欢呼|夸奖/],
  [/加油|打打气|明天.{0,6}考试|面试了/, /加油|鼓励|打气|握拳|必胜/],
  [/笑死|哈哈哈|绷不住|好好笑|乐死|太搞笑/, /大笑|笑哭|哈哈|捧腹|憋笑|偷笑|笑死/],
  [/真的假的|居然|没想到|震惊|什么情况|不会吧/, /震惊|惊讶|惊呆|吃惊|目瞪口呆|瞪大/],
  [/疑惑|问号|看不懂|没看懂|不理解|好奇/, /疑惑|困惑|歪头|问号|不解|好奇/],
  [/饿了|吃饭啦|吃饭了|干饭|开饭/, /干饭|吃饭|美食|流口水|馋|开吃/],
  [/害羞|脸红|可爱死了|你好可爱|好喜欢你/, /脸红|害羞|捂脸|比心|撒娇|害臊/],
  [/略略略|笨蛋|逗你|你猜|不服|好坏啊/, /坏笑|得意|偷笑|调侃|挑眉|吐舌|俏皮/]
];
const request = /(?:来|发|给|想看|找|要).{0,22}(?:表情|贴纸|动图|梗图)|(?:表情包|贴纸).{0,10}(?:来一|发一)/;
const subjects = ['猫猫', '猫咪', '小猫', '猫', '狗狗', '小狗', '狗', '熊猫', '兔子', '兔兔', '企鹅', '仓鼠', '狐狸', '小熊', '小鸟', '柴犬', '小黄鸭'];

export function reactionText({ chatKey, triggerEntries, selfId } = {}) {
  const group = String(chatKey).startsWith('group:');
  const peer = String(chatKey).startsWith('private:') ? String(chatKey).slice(8) : '';
  if (!group && !peer) return '';
  const incoming = (triggerEntries || []).filter(e => e && !e.self && (!e.chatKey || e.chatKey === chatKey)
    && (!e.eventKind || e.eventKind === 'message') && (!peer || !e.senderId || String(e.senderId) === peer));
  const directed = group ? incoming.filter(e => e.reply ? replyTargetsSelf(e.reply, selfId) : e.mentionsSelf) : [];
  const entries = directed.length ? directed : incoming;
  if (group && (new Set(entries.map(e => e.senderId)).size !== 1 || (!directed.length && entries.some(e => e.reply)))) return '';
  return authoredMessageText(entries.at(-1)).slice(-200);
}

export function relevantStickers(list, text, { limit, now, seed, hash }) {
  if (!text || /(?:别|不想|不要|不用|禁止|不准).{0,8}(?:表情|贴纸|动图|梗图)|只用文字|只打字|^["“「]|报错|堆栈|查资料|功能失败|怎么设置|排查|故障|不想笑|没有成功|没成功/.test(text)) return [];
  const asked = request.test(text);
  const topic = asked && subjects.find(x => text.includes(x) && !(x === '猫' && text.includes('熊猫')));
  const reaction = replies.find(([test]) => test.test(text))?.[1];
  if (!topic && !reaction && !asked) return [];
  const matches = [];
  for (const e of list) {
    if (now && e.lastUsedAt && now - e.lastUsedAt < 10 * 60000) continue;
    const label = [e.localNote, e.desc, e.usage, ...e.tags].join(' ');
    if (!label.trim()) continue;
    const subject = topic && (topic.includes('猫') && topic !== '熊猫' ? /猫/.test(label.replaceAll('熊猫', ''))
      : topic.includes('狗') ? /狗|柴犬|汪星人/.test(label) : label.includes(topic));
    const direct = asked && e.tags.some(tag => tag.length >= 2 && !['表情包', '表情', '贴纸', '动图'].includes(tag) && text.includes(tag));
    const emotion = reaction && reaction.test(label);
    const score = (direct ? 3 : 0) + (subject ? 2 : 0) + (emotion ? 2 : 0);
    if (!score || (topic && !subject)) continue;
    matches.push({ e, score, tie: hash(seed + '/' + e.id) });
  }
  // 先匹配用途。同等贴切时才考虑使用量；保留常用图和原有轮换的名额。
  matches.sort((a, b) => b.score - a.score || a.e.useCount - b.e.useCount
    || a.e.lastUsedAt - b.e.lastUsedAt || a.tie - b.tie);
  return matches.slice(0, Math.min(4, Math.ceil(limit / 2))).map(m => m.e);
}
