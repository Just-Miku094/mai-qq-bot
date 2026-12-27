import { groupMessageBursts } from '../core/message-burst.js';
import { authoredMessageText, isSelfSender, replyTargetsSelf } from '../core/util.js';

// 只把本轮明确的短答要求映射到固定提示，不复制昵称、引用或自由文本，不裁剪输出。
// 按完整短句匹配，不能单凭“四个字”“名字”“数字”之类的话题推断对方希望少说。
const shortUnits = '一两三四五六七八九十';
const explicit = /^(?:请|你|请你|能不能|这次|这回)?(?:只|只需|仅|就|只准|只用)(?:要|想知道|说|给|报|告诉|回|答|回答|回复|写|发|输出)(?:我(?:(?:最后|最终)?(?:选|定|取|起)的)?)?(?:那|这)?/u;
const value = /^(?:一?个)?(名字|名称|书名|歌名|片名|颜色|数字|数值|编号|结果|答案)$/u;
const lengthRequest = /^([一二两三四五六七八九十1-9]|10)个?字$/u;
const sentence = /^(?:请|你|能|能不能|请你|这次)?(?:就|只|只要)?(?:简单|简短|简要)(?:地)?(?:说|回|答|回答|回复|安慰我|鼓励我|哄我|概括|总结)?一句话?$/u;
const oneLineHint = '本轮回复：只回一句短短的家常话。把关心或答案放在这句话里就好，不另起解释、建议或追问。';

function clauseTarget(part) {
  const compact = part.replace(/\s+/gu, '').replace(/^我想?(?=(?:只|就)(?:想知道|要))/u, '');
  if (/^(?:我|只要|就要|只给).+吗$/u.test(compact)) return '';
  if (/^(?:请|你|可以|能不能)?(?:回|说|答|回复)?简短(?:一)?点[吧哦吗呀啊]?$/u.test(compact)) return '简短';
  if (/^(?:说|回|答|回复|回答)?一句话?(?:就行了?|就好|即可|就够了)[吧哦吗呀啊]?$|^(?:用)?一句话(?:概括|总结|说完|说清楚)[吧哦吗呀啊]?$/u.test(compact)) return '一句';
  const body = compact.replace(/(?:就好|就行了?|即可|够了|就够了|可以吗)?[吧哦吗呀啊]?$/u, '');
  if (sentence.test(body)) return '一句';
  const prefix = explicit.exec(body);
  if (!prefix) return '';
  const target = body.slice(prefix[0].length);
  if (/^一句话?$/u.test(target)) return '一句';
  const n = lengthRequest.exec(target)?.[1];
  if (n) return (shortUnits[Number(n) - 1] || n.replace('二', '两')) + '个字';
  return value.exec(target)?.[1] || '';
}

function requestOf(text) {
  const parts = text.normalize('NFKC').split(/[,。!?;、\n]+/u).map(s => s.trim()).filter(Boolean);
  const requests = [];
  for (const part of parts) {
    if (/^(?:不必|不要|不用|无需|别|不需要)(?:再)?(?:解释|展开|补充|加标点|说原因|说理由|加说明|追问)$/u.test(part)) continue;
    // “我之前说的地点在哪？只回名字”里的第一句问旧事，没有转述格式要求。
    const clause = part.replace(/^(?:你?还记得)?我(?:之前|刚才)说的(?=.{1,40}(?:在哪|叫|哪|什么|多少|几点|谁))/u, '');
    // 转述、改口和复合请求留给正常对话，避免压掉用户想听的理由。
    if (/["'‘’“”「」『』《》\x60:【】\[\]]|(?:他|她|对方|大家|别人|有人|刚才|之前)(?:都|也|还)?(?:说|问|要求)|(?:说|问|要求)过?$/u.test(clause)) return '';
    if (/(?:别|不|没)(?:要|用|是|让|想|能)?(?:就|只|仅|简短|简单)|为什么|理由|原因|解释|分析|展开|详细|说说看|说清|举例|讲讲|算了|改成|还是要|不用回|别回|不要回|别说话|发语音|用语音/u.test(part)) return '';
    const target = clauseTarget(part);
    if (target) requests.push(target);
  }
  return requests.length === 1 ? requests[0] : '';
}

function hintFor(target, text) {
  if (!target) return '';
  if (target === '一句') return oneLineHint;
  if (target === '简短') return '本轮回复：用平时的语气简短接住这句话，说到点上就好，不另加客套或追问。';
  if (target.endsWith('个字')) {
    // “打气”也可能是物品名的一部分。先区分要找的原话和此刻要听的心意。
    const recall = /翻翻|帮我翻|查查|帮我查|还记得|之前|上次|当时|最[后终]定|叫什么|原话|哪[个家]|名字/u;
    if (!recall.test(text) && /安慰|鼓励|打(?:个)?气(?!筒|泵)|加油(?!站|口|卡|机|费)|哄我|祝福|打招呼|夸我|抱抱|道晚安/u.test(text)) {
      return '本轮回复：用' + target + '把心意说出来，像平时那样亲近。整条可见回复只写' + target + '，不加称呼、标点、解释或额外动作。';
    }
    return '本轮回复：对方只要' + target + '。查实后整条可见回复只写要找的' + target + '，不加称呼、引号、标点、解释、旁人的答案或额外动作。没查实就简短说明，别凑字数。';
  }
  const extra = target === '数字' || target === '数值' ? '必要的正负号和小数点保留，不附单位。' : '';
  return '本轮回复：对方只要' + target + '。有把握就只回' + target + '本身，不加前后缀、解释、旁人的答案或额外动作。' + extra + '证据不足就简短说明，别猜。';
}

function addressPrefix(text, entry, { selfId, selfNickname, botName }) {
  const prefix = /^(@?)([^\s，,。!?！？、：:]+)[\s，,。!?！？、：:]+/u.exec(text);
  if (!prefix) return '';
  const matched = [selfNickname, botName, prefix[1] ? selfId : '']
    .some(name => name && String(name).toLowerCase() === prefix[2].toLowerCase());
  return matched || (prefix[1] && entry.mentionsSelf === true) ? prefix[0] : '';
}

// 只在同一人连续补发时沿用点名，最后一条必须仍有要求。多人同时提问不共用格式偏好。
function directed(ctx) {
  const { triggerEntries = [], chatKey, selfId, proactive, paced, manual } = ctx;
  if (proactive || paced || manual || !Array.isArray(triggerEntries) || !triggerEntries.length) return '';
  const chat = /^(group|private):(\d+)$/u.exec(String(chatKey || ''));
  const burst = groupMessageBursts(triggerEntries).at(-1);
  if (!chat || !burst?.senderId || burst.senderId === 'self' || isSelfSender(burst.senderId, selfId)) return '';
  const privateChat = chat[1] === 'private';
  if (privateChat && chat[2] !== burst.senderId) return '';
  if (!privateChat && triggerEntries.some(e => e && String(e.senderId) !== burst.senderId
    && (e.mentionsSelf || replyTargetsSelf(e.reply, selfId) || addressPrefix(authoredMessageText(e), e, ctx)))) return '';
  let addressed = privateChat;
  let previous = '', latest = '';
  for (const entry of burst.entries) {
    if (entry.self || entry.chatKey !== chatKey || entry.eventKind !== 'message' || entry.recalled || entry.revoked || entry.blocked
      || typeof entry.text !== 'string' || entry.text.length > 320) return '';
    const replyMe = replyTargetsSelf(entry.reply, selfId);
    if (entry.reply && !replyMe) return '';
    const body = authoredMessageText(entry);
    if (!body || /^\[(?:合并转发|卡片聊天记录)/u.test(body)) return '';
    const prefix = addressPrefix(body, entry, ctx);
    previous = latest;
    latest = body.slice(prefix.length);
    if (latest.includes('@')) return '';
    if (prefix || replyMe || entry.mentionsSelf === true) addressed = true;
  }
  if (!addressed) return '';
  return { latest, previous };
}

function brief({ latest, previous }) {
  const target = requestOf(latest);
  // 仅当末条是纯格式补充时，前一条同人正文才能帮助区分鼓励和事实。
  const formatOnly = target.endsWith('个字') && clauseTarget(latest.normalize('NFKC').replace(/[。!?.]+$/u, '')) === target;
  return hintFor(target, formatOnly && previous ? previous : latest);
}

export function briefReplyHint(ctx = {}) {
  const question = directed(ctx);
  return question ? brief(question) : '';
}

// A question is not a failed lookup. Give conditional advice, never an example
// to parrot. Keep the user's wording, names and the answer out of this cue.
const memoryAsk = /^(?:你)?(?:还记得|能记得|记不记得|还记不记得|有印象|能想起|还想得起)|^(?:你)?记得(?:我|咱们|我们|当时|之前|上次|那)/u;
const personal = /^(?:(?:我|咱们|我们)(?:上回|上次|之前|当时|以前|前面|刚才|那次)|(?:上回|上次|之前|当时|以前|前面|刚才|那次)(?:我|咱们|我们)?)(?:说|聊|提|讲|选|定|发|约|问|改|告诉)|^我(?:说|聊|提|讲|发|告诉你)过/u;
const otherTask = /(?:别|不要|不用)(?:再)?(?:回|答)|["“”「」『』:【】\[\]]|别说话|翻译|造句|改写|复读|模仿|原样|台词|作诗|写首|接龙|接着写|给我讲|解释一下|你觉得|给我推荐/u;

// Only compare self-authored answers from the existing session window. Match
// repeated scaffolding, not the subject or names. Pass no snippets back.
function recentReplies(units) {
  return units.slice(-3).map(({ parts }) => parts
    .map(text => text.replace(/\[[^\]]*\]|「[^」]*」|『[^』]*』|《[^》]*》|“[^”]*”|‘[^’]*’|"[^"]*"|'[^']*'/gu, ' '))
    .flatMap(text => text.split(/[。！？!?；;\n]/u)));
}

// Only the last reply can prime the next one. Return fixed style cues, never
// the previous speaker, topic, state of the search, or an example answer.
const recollection = /记不(?:太|大)?(?:清|起|住|得)|没(?:有)?记(?:清|住|牢|准|下|得)|想不起|没(?:有)?想起|忘(?:了|记|掉)|没(?:有)?(?:什么|啥|太多)?印象/u;
const confidence = /不(?:太|大)?(?:确定|清楚|敢肯定|敢说|知道)|没(?:有)?(?:太大|什么|多少)?(?:把握|底)|(?:说|拿)不(?:太|大)?准/u;
const reported = /[你他她它](?!的)|大家|别人|朋友|同学|听说|据说|(?:说|问|道|表示|回答|回复)[:：,，]|说(?=我|记不|没记|想不起|忘了|他|她)/u;
const negated = /(?:别|不会|没|没有|不曾|不是|并非|不能|不要|如果|假如|要是|万一)(?:把|我|再|也|都|真的|说|会){0,3}$/u;

function adjacentHint(last = [], warm) {
  for (const line of last) {
    // Don't infer a lapse from someone else's or a hypothetical remark.
    const gap = recollection.exec(line) || confidence.exec(line);
    if (!gap) continue;
    const lead = line.slice(0, gap.index);
    if (reported.test(lead + gap[0]) || negated.test(lead)) continue;
    const angle = recollection.test(gap[0])
      ? '改说把握程度，不用记、想、忘或印象来解释。'
      : '换成自己回想的口吻，不沿用上一句表示把握程度的说法。';
    const emphasis = warm
      ? '先接住此刻的心情，缺的细节只轻轻带过一次。'
      : '不复述整道问题，只把缺的部分带过一次。';
    return '仅当这次也缺依据，' + emphasis + angle;
  }
  return '';
}

function staleWording(replies) {
  const gap = /记不|没记|想不起|不(?:太|大)?(?:确定|清楚)|没(?:翻|查|找)到/u;
  const ask = /再.{0,5}(?:告诉|提醒|说)/u;
  // "I forget, tell me again" spans clauses. Don't join separate sentences.
  if (replies.filter(turn => turn.some(text => gap.test(text) && ask.test(text))).length >= 2) return true;
  const gaps = replies.map(turn => turn.flatMap(text => text.split(/[，,]/u)).filter(text => gap.test(text)));
  return [/我这(?:边|里)/u, /记不(?:太|大)?清/u, /没记/u, /想不起/u, /不(?:太)?确定/u]
    .some(pattern => gaps.filter(turn => turn.some(text => pattern.test(text))).length >= 2);
}

// Require a present-tense disclosure after the question. A dream, a title,
// a quoted feeling or a friend's reaction is not a mood report by the asker.
const feeling = /^(?:但(?:是)?|其实|不过)?(?:我(?:今天|现在|这会儿)?|(?:现在|这会儿)我?)?(?:真的?|有点儿?|有些|很|挺|好|特别|稍微|有一点|还是|又){0,2}(?:想(?:它|她|他|家)|想念(?:它|他|她|家)|紧张|难过|伤心|失落|不太开心|不开心|开心|高兴|舍不得|委屈|期待)(?:了|的|呀|啊|呢|啦|哦|哎|[~～…])*$/u;
const otherSpeaker = /朋友|同学|亲戚|同事|同桌|家人|哥哥|弟弟|姐姐|妹妹|别人|听说|转述|(?:说|表示|写道|觉得|喊|回我)\s*[,。!:]|(?:^|[,。!?\s])(?:其实|但|可|不过)?[他她你]/u;
const declined = /(?:别|不用|不要|不需要|无需|不想听)(?:你)?(?:再)?(?:安慰|哄|劝|开导)|只(?:想|是|要)(?:查|核对|确认)|好多了|没事了|现在没事|不想再提|过去了/u;
function currentFeeling(text) {
  const end = text.search(/[?。!]|(?<=吗|来着),/u);
  if (end < 0 || declined.test(text)) return '';
  const tail = text.slice(end + 1);
  if (otherSpeaker.test(tail) || /[「」《》‘’]|(?:以前|之前|那天|那时|当时|上次|昨天)|[你他她](?:今天|现在|也|又|很|在|有点|真|好|说|想)/u.test(tail)) return '';
  return tail.split(/[,。!;\n]/u).map(part => part.trim()).find(part => feeling.test(part)) || '';
}

export function replyStyleHint(ctx = {}, units = []) {
  const question = directed(ctx);
  if (!question) return '';
  const format = brief(question);
  if (format || ctx.triggerEntries.at(-1).media?.length) return format;
  const text = question.latest.normalize('NFKC').replace(/^(?:那[, ]+|对了[, ]*|所以|请问)/u, '');
  if (otherTask.test(text) || (!memoryAsk.test(text) && !personal.test(text))
      || !/[?？]|吗|来着|多少|几点|什么|哪|谁|怎么|记得不/u.test(text)) return '';
  const stop = /(?:不用|别|不要|无需)(?:再)?(?:问|追问)/u.test(text);
  const replies = recentReplies(units);
  const sharedReaction = replies.some(turn => turn.some(part => /我.{0,5}(?:也(?:有点|挺|很)?|都)跟着/u.test(part)));
  const mood = currentFeeling(text);
  const warm = Boolean(mood);
  const focus = warm
    ? '对方在说心情。只接明说的那一点，亲近感来自你自己的反应。别替人解释内心、加重感受、编原因或预言结局。'
    : '像朋友日常说话，不推断心情或主动安慰。';
  // A repeated frame already has a stronger cue. Stacking both can revive
  // the old filler. A new shared reaction can still affect the tone separately.
  const stale = staleWording(replies);
  const adjacent = stale ? '' : adjacentHint(replies.at(-1), warm);
  const steady = adjacent && mood.includes('紧张')
    ? '对方有些紧张时，用平稳的语气陪着就好，不渲染氛围、不描述自己的担忧。' : '';
  const variety = warm && sharedReaction
    ? '刚用过共感的句式，这次把话留给对方，别重复说自己也有同样感受。'
    : stale ? '前几轮说法雷同，换个句式。' : '';
  const boundary = stop ? '对方不想再被问，说完就好，不劝人休息或结束聊天。' : '';
  return '回想旧事时，能确认的直接答。若缺依据，就着没把握的那一项轻声说一次，别猜。'
    + '省掉客服式方位前缀、感叹和道歉。不让人重述，不揣测对方说没说过或记录是否可见，没查别说查过。'
    + focus + boundary + variety + adjacent + steady;
}
