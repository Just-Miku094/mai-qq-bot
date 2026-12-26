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
    // 转述、改口和复合请求留给正常对话，避免压掉用户想听的理由。
    if (/["'‘’“”「」『』《》\x60:【】\[\]]|(?:他|她|对方|大家|别人|有人|刚才|之前)(?:都|也|还)?(?:说|问|要求)|(?:说|问|要求)过?$/u.test(part)) return '';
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
export function briefReplyHint(ctx = {}) {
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
    if (entry.self || entry.chatKey !== chatKey || entry.eventKind !== 'message' || entry.recalled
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
  const target = requestOf(latest);
  // 仅当末条是纯格式补充时，前一条同人正文才能帮助区分鼓励和事实。
  const formatOnly = target.endsWith('个字') && clauseTarget(latest.normalize('NFKC').replace(/[。!?.]+$/u, '')) === target;
  return hintFor(target, formatOnly && previous ? previous : latest);
}
