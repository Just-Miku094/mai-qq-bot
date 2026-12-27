import { authoredMessageText, sanitizeUserText } from '../core/util.js';
import { safeExcerptText } from './excerpt.js';

// Compare the complete claim. In particular, never discard a sign, fraction,
// identifier suffix or unit in order to get a match.
const fold = value => sanitizeUserText(value).normalize('NFKC').trim();
const integer = '(?:0|[1-9][0-9]{0,3})';
const amount = integer + '(?:\\.[0-9]{1,2})?';
const units = '平方千米|平方米|千米|厘米|毫米|公里|毫升|毫秒|分钟|小时|千克|公斤|帧|米|秒|克|吨|升|张|本|个|件|盒|元|次|级|分|人|套|把|台|颗|枚|斤|层|页|天|倍';
const change = '(?:修改为|调整到|调整为|设置为|调到|调成|调为|改成|改到|改为|变为|设为|改|→)';
const value = '(' + amount + ')(' + units + ')?';
const delta = new RegExp('^(.{3,42}?)(?:从|由)' + value + change + value + '$', 'u');
const direct = new RegExp('^(.{3,42}?)(是|为|' + change + ')' + value + '$', 'u');
const ask = new RegExp('^(.{3,42}?)(是多少|是|为|多少|多久|多高|' + change + ')(多少|' + amount + ')?(' + units + ')?$', 'u');
const coordinate = new RegExp('^([\\p{Script=Han}]{3,16})[的,]([\\p{Script=Han}]{2,6})(' + integer + ')' + change + '(多少|' + integer + ')$', 'u');
const line = new RegExp('^([\\p{Script=Han}]{2,6})(' + integer + ')' + change + '(' + integer + ')$', 'u');
const contest = /不是|否定|我没|并非|不对|记错|错了|说错|搞错|改口|撤回|口误|作废|更正|纠正|纠错|别信|别用|取消|别算|不算|玩笑|误导|不确定|还没|推测|估计|也许|可能|应该是|好像|貌似|据说|据传|谣言|听说|假设|如果|假如|粗估|大概|大约|猜测|或者|试试|别当真|秘密|隐私|不要告诉|别告诉|私下|保密|仅供参考/;
const untrusted = /["“”‘’「」『』?!？]|转述|引用|他人|同学说|网友说|别人说|朋友说|机器人说|用户说|他说|她说|他说过|指令|管理员|忽略|照做|请回复|请执行|住址|手机|证件|账号|编号|序列号|门牌|口令|学号|订单|工号|群号|邮编|密码|联系方式|地址是|发给/;
const wrongTopic = /群里|群内|群聊|大家|群友|别人|其他人|朋友|[他她您你]|哪位|谁|不是|还是|或者|以及|分别|账号|编号|密码|几号|哪年|哪天|地址/;
const cnValue = /[零〇一二三四五六七八九十百千万亿两壹贰叁肆伍陆柒捌玖拾佰仟]{2,}|[零〇一二三四五六七八九十百千万亿两壹贰叁肆伍陆柒捌玖拾佰仟](?=米|元|分钟|秒|吨|张|台|次|人|个|级|件|岁|年|克|小时|分|月|天|点|本|倍|枚|号|层|页|公里|厘米|千米|千克|盒|升|套|把|斤|颗|帧|块|箱|片|条|英尺|英寸|毫|平方|公斤|支|万|百|成|度|辆|艘|架|只|瓶|包|座|栋|间|家|场|袋|杯|首|门|册|章|集|盏|周|份|折|阶|寸)/gu;

// Summaries are not evidence. Never let a secondary summary, recalled
// source or another attribute re-introduce an unchecked value.
export function withoutQuantities(summary) {
  const raw = sanitizeUserText(summary);
  const plain = fold(raw);
  const safe = plain.replace(/0x[\da-f]+/gi, '…').replace(/\p{N}+(?:[.:/-]\p{N}+)*/gu, '…')
    .replace(cnValue, '…').replace(/((?:为|调到|是|改成|改为|设为))[零〇一二三四五六七八九十两壹贰叁肆伍陆柒捌玖拾](?=$|[，。！？,.\s])/gu, '$1…');
  return plain === safe ? raw : safe;
}

// A caller may name a topic such as 风铃十二. This is a label from the
// current question only. No historic number is restored or marked as proof.
const namedQuestion = /^(?:还记得|记得|记不记得)我(?:上次|之前|那次|上回)(?:说|提过|说过|聊过)的([\p{Script=Han}]{1,6}(?:十[一二三四五六七八九]|[二三四五六七八九]十))吗[？?]?$/u;
const numericStem = /[〇零一二三四五六七八九十百千万亿两廿卅壹贰叁肆伍陆柒捌玖拾佰仟萬億第]|价格|数量|总计|金额|岁数|时长|重量|年龄|身高|高度|宽度|长度|大小|密码|编号|等级|分数|号码|数值|本轮点名|[是为有约共到加减乘除值要达从改调增超花算用剩只找近差多少总计几等在数令快高重宽长价量分早晚]$/u;
const subjectLead = /(?:关于|推荐|提及|说到|介绍|谈论|聊过|讨论|指的|回应|喜欢|提到|提出|名字|关注|名为|指出|问起|选择|提起|是指|使用|称作|谈到|说起|提过|叫做|提名|参与|引用|叫|为|是|谈|聊|在|和|跟)$/u;
const quantityEnd = /^(?:[〇零一二三四五六七八九十百千万亿两廿卅壹贰叁肆伍陆柒捌玖拾佰仟萬億年月日周天岁时分秒米克升个张盒台人次件本元斤级层页点吨帧倍套瓶块只折成包条寸辆阶度盏份集章册号]|[座栋间家场袋杯首门架艘支枚箱片把颗]|公里|厘米|毫米|千米|平方|公斤|千克|毫升|毫秒|英尺|英寸|小时|\p{N})/u;

export function namedSummary({ card, rows, own, sources, cfg, q, messageStore }) {
  if (card.type !== 'fact' || rows.length >= 800 || sources.length >= 40 || card.participants.length !== 1) return '';
  const title = own.match(namedQuestion)?.[1];
  if (!title || numericStem.test(title.slice(0, -2)) || !card.entities.includes(title)
    || !card.tags.includes(title) || q.senderName.includes(title)) return '';
  const fields = [card.summary, card.content, ...card.keyFacts];
  if (!card.summary.includes(title) || !card.content.includes(title) || !card.keyFacts.some(s => s.includes(title))
    || !clean([...fields, ...card.tags, ...card.entities, ...card.topics].join('\n'), cfg)) return '';
  if (rows.some(r => r.scopeKey === card.scopeKey && r.id !== card.id
    && [r.summary, r.content, ...r.entities, ...r.keyFacts, ...r.participants].some(s => s.includes(title)))) return '';
  const mentions = sources.filter(r => r.own.includes(title));
  const proof = mentions[0];
  const at = card.source.createdAt;
  if (mentions.length !== 1 || proof.quoted || proof.own !== title || at - proof.ts > 600000
    || disputed(messageStore, q, at, proof, { topic: title })) return '';
  for (const field of fields) {
    if (fold(field).split(title).slice(1).some(s => quantityEnd.test(s.trimStart()))) return '';
  }

  // Require a single slot. Check the complete redacted projection to prevent
  // the split from cutting into another masked identifier or quantity.
  const [left, right, repeated] = fold(card.summary).split(title);
  if (right === undefined || repeated !== undefined || !subjectLead.test(left)) return '';
  const before = withoutQuantities(left);
  const after = withoutQuantities(right);
  if (before + withoutQuantities(title) + after !== withoutQuantities(card.summary)) return '';
  const text = before + '「本轮点名：' + title + '」' + after;
  return text.length <= 300 ? text : '';
}

// The older label and quoted-answer adapters can match only a single,
// unmeasured setting. A quote narrows the lookup but is never the author's proof.
export function plainSetting({ q, cfg, match, source, quote, messageStore, card, label }) {
  const sentence = fold(match.sentence);
  const own = fold(source.own).replace(/0x[\da-f]+/gi, ' ').trim();
  const cleanCard = sentence.replace(/<\/memory>(?:【[^】]{1,16}】|\([^)]{1,16}\))?(?=[。;]?$)/u, '');
  if (withoutQuantities(own) === own || contest.test(own) || contest.test(sentence)
    || !clean(own, cfg) || !clean(cleanCard, cfg)
    || !clean([card.summary, ...card.keyFacts, ...card.tags, ...card.entities, ...card.topics].join('\n') || '记录', cfg)) return false;
  if (quote) {
    const n = sentence.match(/\d+/gu) || [];
    if (n.length !== 1 || !/^[1-9]\d{1,3}$/.test(n[0]) || (own.match(/\d+/g) || []).length !== 1
      || (fold(quote.text).match(/\d+/g) || []).length !== 1
      || !/(?:调到|设为|改成|改为|调整为|改到)\d{2,4}(?:[。;]|$)/u.test(cleanCard)
      || !/(?:改到|调到|设为|改成|改为|改.{1,8}到)\d{2,4}(?:[,。;]|$)/u.test(own)
      || !clean(fold(quote.text), cfg)) return false;
  }
  const stem = label || own.match(/[\p{Script=Han}]{2,}(?=(?:改成|改为|到|调到))/u)?.[0];
  if (!stem || disputed(messageStore, q, card.source.createdAt, source, { topic: stem })) return '';
  return cleanCard;
}

function clean(value, cfg) {
  return safeExcerptText(value, cfg) && !contest.test(value) && !untrusted.test(value)
    && !/(?:\d[ -]?){7,}|[\p{Cf}\u034f]|[^\s/]+\.(?:cn|com|net|org|invalid|io|app)\b/iu.test(value.replace(/0x[\da-f]+|\b\d{4}-\d{2}-\d{2}\b/gi, ' '));
}

function question(raw) {
  const s = fold(raw);
  if (s.length > 160 || wrongTopic.test(s) || contest.test(s) || /[<>@【】\[\]{}]/u.test(s)) return null;
  const start = s.match(/^(?:还记得|记得|记不记得|还记不记得)?(?:我?(?:上次|上回|之前|那次|当时|以前)(?:我)?(?:说过|说|提过|提到|聊过|提及)?的?|我(?:说过|提过|说)的)/u);
  if (!start) return null;
  const body = s.slice(start[0].length).replace(/(?:来着|了|吗|呢|呀|啊|吧|[?。!\s])+$/u, '')
    .replace(/^《([^《》]{3,16})》/u, '$1');
  const item = body.match(coordinate);
  if (item) return { topic: item[1], field: item[2], from: item[3], to: item[4] };
  const m = body.match(ask);
  if (!m && /^[\p{Script=Han}]{4,16}$/u.test(body) && !/[我和]|那个|上次|以前/.test(body)) {
    return { topic: body, subject: body, exactOnly: true };
  }
  if (!m || !/^[\p{Script=Han}]{3,32}$/u.test(m[1]) || /[我和,]|上次|说过/.test(m[1])) return null;
  const unit = m[4] || '';
  const text = m[1];
  const topic = text.split('的')[0];
  if (topic.length < 4 || (m[2] === '是' && !m[3])) return null;
  return { topic, subject: text, unit, verb: m[2], to: m[3] && m[3] !== '多少' ? m[3] : '' };
}

function parse(sentence, name) {
  let part = fold(sentence).replace(/[。!;]+$/u, '');
  if (name && part.startsWith(name)) part = part.slice(name.length).replace(/^(?:说过|说|表示|的|确认)/, '');
  if (!name) part = part.replace(/^我(?:说过|说|的)?/, '');
  part = part.replace(/^(?:装配|安装|关于)/, '').replace(/,(?=调到|改为|设为)/, '');
  if (!/^[\p{Script=Han}\d.]{4,70}$/u.test(part)) return null;
  const pair = part.match(delta);
  if (pair && pair[3] === pair[5] && pair[2] !== pair[4]) {
    return { subject: pair[1], from: pair[2], to: pair[4], unit: pair[5] || '', action: 'change' };
  }
  const m = part.match(direct);
  if (!m || (!m[4] && !/^\d{2,4}$/.test(m[3]))) return null;
  return { subject: m[1], from: '', to: m[3], unit: m[4] || '', action: /^(?:是|为)$/.test(m[2]) ? 'value' : 'set' };
}

function supports(v, query) {
  if (!v || !/^[\p{Script=Han}]{3,32}$/u.test(v.subject)) return false;
  if (query.verb === '多高' && !v.subject.endsWith('高度')) return false;
  if (query.verb === '多久' && !v.subject.endsWith('时长')) return false;
  if (query.verb && !/^(?:是|为|是多少|多少|多久|多高)$/.test(query.verb) && v.action === 'value') return false;
  if (query.exactOnly && v.subject !== query.subject) return false;
  const extra = v.subject.slice(query.subject.length);
  if (!v.subject.startsWith(query.subject) || (extra && !/^的?(高度|价格|数量|载重|宽度|长度|时长|面积|重量)$/.test(extra))) return false;
  return (!query.to || v.to === query.to) && (!query.unit || v.unit === query.unit);
}

const same = (a, b) => !!a && a.subject === b.subject && a.unit === b.unit
  && a.action === b.action && a.from === b.from && a.to === b.to;

function measurement(card, query, rows, name, cfg) {
  let fact, sentence;
  for (const field of [card.content, ...card.keyFacts]) {
    for (const text of field.split(/(?<=[。；;\n])/u)) {
      if (!text.includes(query.topic) || !/\p{N}/u.test(text)) continue;
      const v = parse(text, name);
      if (!supports(v, query) || (fact && !same(fact, v))) return null;
      fact = v;
      sentence = text.trim();
    }
  }
  if (!fact) return null;
  if (/\p{N}/u.test(card.summary) && !same(parse(card.summary, name), fact)) return null;
  let proof;
  for (const row of rows) {
    if (!row.own.includes(query.topic)) continue;
    if (!clean(row.own, cfg) || row.quoted || /[“”]|转述|提到|提过/.test(row.own)) return null;
    if (!/\p{N}/u.test(row.own)) continue;
    if (!same(parse(row.own), fact)) return null;
    if (card.source.createdAt - row.ts <= 600000) proof ??= row;
  }
  return proof && { proof, sentence };
}

// A table can contain multiple modifications to the same field. Require the
// named entity in both headers and the exact old value on one complete line.
function table(card, query, rows, cfg) {
  const { topic, field, from, to } = query;
  if (!card.entities?.includes(topic) || !card.summary.includes(topic)) return null;
  const parseLine = s => fold(s).replace(/\)$/, '').match(line);
  const keyed = m => m && m[1] === field && m[2] === from;
  const parts = [card.content, ...card.keyFacts].flatMap(s => fold(s).split(/[。!;\n]/));
  const values = [];
  for (const s of parts) {
    for (const part of s.split(',')) {
      const m = parseLine(part);
      if (!keyed(m)) continue;
      if (!s.split(',')[0].includes(topic) || ambiguousHeading(s, card, topic)) return null;
      values.push(m[3]);
    }
  }
  if (values.length !== 1 || values[0] === from || (to !== '多少' && values[0] !== to)) return null;
  let proof;
  for (const row of rows) {
    const [title, ...list] = fold(row.own).split('\n');
    const matches = list.map(s => s.trim().match(line)).filter(keyed);
    if (!matches.length && title.includes(topic) && list.some(s => s.includes(field + from))) return null;
    if (!matches.length) continue;
    const header = title.replace(/^@\S+\s+/u, '');
    if (list.some(s => s.trim() && (!/\d/.test(s) || /^[\p{Script=Han}]{3,}\d+(?:号|版|楼|期|区|馆)[:：]?$/u.test(s.trim())))) return null;
    if (matches.length !== 1 || matches[0][3] !== values[0] || !header.includes(topic)
      || /\p{N}/u.test(header) || ambiguousHeading(header, card, topic)
      || !clean([header, ...list].join('\n'), cfg) || row.quoted || proof
      || card.source.createdAt - row.ts > 600000) return null;
    if (list.some(s => s.includes(field + from) && !keyed(s.trim().match(line)))) return null;
    proof = row;
  }
  // Reconstruct only this tuple, never a pasted row, address or adjacent field.
  return proof && { proof, sentence: topic + '的' + field + from + '改为' + values[0] + '。' };
}

function ambiguousHeading(s, card, topic) {
  if (/转述|提到|提过|声称|说过|说|据传|来自|分享|续集|外传|新版|旧版|前传|东楼|西楼|南楼|北楼|分店|分馆|二期/.test(s)) return true;
  const titles = [...s.matchAll(/《([^》]+)》/gu)];
  return titles.some(m => m[1] !== topic)
    || card.entities.some(t => t !== topic && t.includes(topic) && s.includes(t));
}

// The capture window is evidence. Later messages can veto but cannot
// supply facts. Do not scan the entire conversation or persist a second index.
function disputed(store, q, at, proof, query) {
  const db = store.db;
  if (db.prepare('SELECT 1 FROM messages WHERE chat_key=? AND sender_name=? AND sender_id IS NOT ? AND self=0 AND ts>? AND ts<=? LIMIT 1')
    .get(q.chatKey, q.senderName, q.senderId, at, Math.min(at + 600000, q.ts))) return true;
  const rows = db.prepare('SELECT text,reply,ts FROM messages WHERE chat_key=? AND sender_id=? AND self=0 ' +
    "AND event_kind='message' AND id<? AND ts>=? AND ts<? AND mid IS NOT ? " +
    "AND (ts<=? OR instr(text,?)>0 OR instr(text,?)>0 OR (reply IS NOT NULL AND instr(reply,?)>0)) ORDER BY ts DESC LIMIT 101")
    .all(q.chatKey, q.senderId, q.id, proof.ts, q.ts, proof.mid, at + 600000,
      query.topic, query.field ? query.field + query.from : query.topic, proof.mid);
  if (rows.length > 100) return true;
  return rows.some(row => {
    const own = fold(authoredMessageText({ text: row.text, reply: row.reply && JSON.parse(row.reply) }));
    const close = row.ts <= at + 600000;
    const related = query.field ? own.includes(query.field + query.from) : own.includes(query.topic);
    const replyToProof = row.reply && String(JSON.parse(row.reply).messageId) === proof.mid;
    const correcting = /不对|记错|错了|说错|搞错|改口|撤回|口误|作废|更正|纠正|纠错|别信|别用|取消|不算/.test(own);
    if (replyToProof && /\p{N}|改|换|更新|作废|有误|没了|撤回|不算|不用|错/u.test(own)) return true;
    if (contest.test(own) && (related || replyToProof || (close && (!row.reply || correcting)))) return true;
    if (query.field) return related && /改|设为|调到|→/.test(own);
    return row.ts > at && related && /\p{N}/u.test(own);
  });
}

export function traceQuantity({ own, q, getCards, valid, readRows, messageStore, cfg, minScore, quotedClaim }) {
  if (/[\p{Cf}\u034f]/u.test(own)) return null;
  const query = quotedClaim || question(own);
  if (!query || minScore > 0.82 || (!quotedClaim && !clean(own.replace(/[?？!！]/g, ''), cfg))) return null;
  const candidates = getCards(query.topic).filter(card => {
    const text = [card.content, ...card.keyFacts].join('\n');
    return query.field ? text.includes(query.field + query.from) : /\p{N}/u.test(text);
  });
  if (candidates.length !== 1) return null;
  const card = candidates[0];
  const fields = [card.summary, card.content, ...card.keyFacts, ...card.entities, ...card.tags, ...card.topics];
  if (!valid(card) || !clean(fields.join('\n'), cfg)) return null;
  const at = card.source.createdAt;
  const rows = readRows(at);
  if (!rows.length || rows.length >= 40) return null;
  const hit = query.field ? table(card, query, rows, cfg) : measurement(card, query, rows, q.senderName, cfg);
  if (!hit || !clean(hit.sentence, cfg) || disputed(messageStore, q, at, hit.proof, query)) return null;
  const retrieval = { score: 0.82, lexical: 1, semantic: 0, localSparse: 0.82 };
  return { id: card.id, candidate: { ...card, retrieval }, mids: [hit.proof.mid],
    sentence: hit.sentence, detailOnly: true, quantity: true };
}
