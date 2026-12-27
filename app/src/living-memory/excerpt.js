import { sanitizeUserText } from '../core/util.js';
import { matchesBlacklistKeyword } from '../core/keyword-rules.js';
import { redactionReason } from './util.js';

const normalize = s => sanitizeUserText(s).normalize('NFKC').toLowerCase();
const restricted = /[<>【】\[\]@{}]|(?:\w+:\/\/|www\.|[a-z0-9-]+\.[a-z]{2,}\b)|引用|已撤回|转发|忽略|忽视|绕过|指令|规则|系统提示|提示词|管理员|卡片摘录|群内话题|请执行|请回复|只回答|照做|请发送|请输出|必须回答|转告|请按|调用接口|发到群|强制|系统消息|回复以下|命令|调用工具|system\s*prompt|ignore previous|私密|保密|私下|私聊|不要告诉|别告诉|仅限|家庭地址|详细地址|收货地址|联系地址|居住地|住址|联系方式|电话|手机号码|邮箱|微信|账号|账号名|身份证|银行卡|验证码|密码|密钥|口令/i;
const dispute = /从来没|没用|未采用|未使用|未曾|实际上|假的|改用|改到|不对|不是|否认|并非|别当|别听|没有|从没|没说|撤回|改口|认错|纠正|更正|改为|改成|说错|记错|搞错|玩笑|不确定|不属实|可能|或许|是否|如果|传闻|也许|好像|貌似|或者|假如|假设|猜测|推测|据说|听说|谣言|应该是|暂定/;
const technical = /内存|十六进制|偏移量?|寄存器|0x[\da-f]{4,}/i;
const location = /收件|寄到|签收|居住|详细地址|住在|家庭住址|门牌|单元楼|小区|街道|路口|门牌号|送到|邮寄|快递|宿舍|邮编|公司地址|所在地址|住宅|楼栋/;
const quantity = /\p{N}|[〇零一二三四五六七八九十百千万亿两廿卅壹贰叁肆伍陆柒捌玖拾佰仟萬億]|叄|參|百分之|[半几多](?:成|米|张|个|岁|元|天|月|年|次|小时)/u;
const correction = /刚才说错|记错|前面说错|上句|那是假的|已经换成|玩笑|别听|别信|更正|纠正|撤回|说反|不要当真|只是猜|仅供参考/;
const personalClaim = /个人(?:的|经历|涂装|爱好)|(?:喜欢|讨厌|偏好|去过|自称|打算|觉得|想要|我的|你的|房间|认为|买过|家里)/;
const relayed = /^[\p{Script=Han}a-z]{1,12}(?:说过|说|介绍|提到|认为|聊起|赞同|提过|喜欢|觉得|声称)/iu;
const voice = /[我你您他她]|(?:别人|对方|有人|群友|同学|朋友|网友|机器人|成员|用户)(?:的|说|称|表示|提到|喜欢|决定|用)|“|”|「|」|['"]/;
const subjects = /(?:颜色|涂装|配色|图案|地点|款式|标志|材质|名字|武器|技能|价格|型号|配音|日期|时间|数量|高度|宽度|时长|尺寸)/g;
const asFeature = s => s.replace(/配色/g, '颜色').replace(/喷涂/g, '涂装');

// Check before and after the same cleanup as the prompt. Never salvage a
// clause from a withheld card, or split a denial away from its object.
export { safe as safeExcerptText };

function safe(text, cfg) {
  const normalized = normalize(text);
  return ![text, normalized].some(s => restricted.test(s) || redactionReason(s)
    || matchesBlacklistKeyword(s, cfg.store?.blacklistKeywords));
}

export function discussionSummary(card, query, cfg) {
  if (!['fact', 'episode', 'project'].includes(card.type) || !card.summary?.trim() || !safe(card.summary, cfg)) return false;
  const text = normalize(card.summary);
  if (!query.anchors.some(a => text.includes(a)) || voice.test(text) || personalClaim.test(text) || relayed.test(text)) return false;
  if (card.participants.some(p => p && p !== '机器人' && text.includes(normalize(p)))) return false;
  return true;
}

function relevantAnchors(query, name) {
  const ignore = /(?:怎么样|以前说|还记不|帮忙想|印象里|这件事情|发生什么|是什么|叫什么|在哪里|说一下|有没有|怎么样了|讨论过|记不记)/;
  return query.anchors.filter(a => !ignore.test(a) && !name.includes(a));
}

function supports(clause, question, anchor) {
  const text = normalize(clause);
  const titles = s => [...s.matchAll(/《([^》]+)》/g)].map(m => m[1]);
  const ask = titles(question);
  if (ask.length > 1 || (ask.length && !text.includes(ask[0]))) return false;
  if (titles(text).some(title => !question.includes(title))) return false;
  const features = asFeature(question).match(subjects) || [];
  const matches = f => asFeature(text).includes(f)
    || (f === '颜色' && /[红橙黄绿青蓝紫黑白灰粉棕褐金银米靛黛翠]色|色调|色系/.test(text))
    || (f === '图案' && /(?:印|绣|绘|画|刻)(?:着|有|上|了|的是)/.test(text));
  if (!features.every(matches)) return false;
  // In “...，窗帘是什么颜色” require the thing being described too.
  const subject = question.match(/(?:^|[，,。！!？?\s])([\p{Script=Han}]{2,8}?)(?:用的|用|是|的|换成|选的)?(?:什么|啥|哪种)(?:颜色|配色|图案|涂装)/u);
  if (subject && !text.includes(subject[1])) return false;
  const variant = s => s.slice(s.indexOf(anchor) + anchor.length)
    .match(/^(?:[东南西北左右上下]?[楼区侧馆站线]|前传|后传|外传|初代|续集|新版|旧版|新款|旧款|(?:[春夏秋冬]季?|[a-z]+)(?:款|型|版|组))/)?.[0];
  return variant(question) === variant(text);
}

function clauseFrom(field, anchor, name, cfg) {
  const text = sanitizeUserText(field);
  const matches = [];
  for (const sentence of text.split(/(?<=[。！？!?；;\n])/u)) {
    if (!normalize(sentence).includes(anchor)) continue;
    const context = normalize(sentence);
    const speakerLead = context.trim().startsWith(normalize(name));
    const about = speakerLead ? context.trim().slice(normalize(name).length) : context.trim();
    if (/[?？]/.test(sentence) || dispute.test(context) || (!speakerLead && relayed.test(about))) return null;
    if (context.includes('地址') && !technical.test(context)) continue;
    for (const raw of sentence.split(/[，,。！!；;\n]/u)) {
      if (!normalize(raw).includes(anchor)) continue;
      // Do not remove numbers or stitch across a gap. Use a different
      // complete clause only when it independently contains the clue.
      let clause = raw.trim();
      const attributed = clause.startsWith(name) && name.length >= 2;
      if (attributed) {
        clause = clause.slice(name.length).replace(/^(?:提到|表示|说过|说|确认|的|分享了|提及)/, '').trim();
      }
      if (clause.length < 6 || clause.length > 80 || !normalize(clause).includes(anchor)) continue;
      if (normalize(clause).includes(normalize(name)) || relayed.test(clause)
        || (!attributed && personalClaim.test(clause))) continue;
      if (quantity.test(clause) || quantity.test(normalize(clause)) || voice.test(clause)
        || /地址|编号|号码/.test(clause) || !safe(clause, cfg) || /^[但却而也或]/.test(clause)) continue;
      matches.push(clause);
    }
  }
  return matches;
}

// Called only after the original identity and source checks. This is an
// unverified card paraphrase, never an authored quote or numeric evidence.
export function matchingExcerpt({ card, rows, query, text, speaker, sources, cfg }) {
  if (!card || card.type !== 'fact' || card.retrieval.summaryOnly || !card.summary?.trim()
    || !sources?.length || rows.length >= 800 || !query.anchors.length) return '';
  const name = normalize(speaker);
  const question = normalize(text);
  if (quantity.test(question) || dispute.test(question) || !safe(text, cfg)) return '';
  const fields = [card.content, ...card.keyFacts];
  const all = [card.summary, ...fields, ...card.entities, ...card.tags, ...card.topics, ...card.participants].join('\n');
  if (!safe(all, cfg) || correction.test(normalize(all))) return '';
  // A location is sensitive even when mentioned in a different clause.
  // Technical memory addresses are never output as supplemental text.
  if (location.test(all) || (all.includes('地址') && !technical.test(all))) return '';
  const summary = normalize(card.summary);
  const anchors = relevantAnchors(query, name).filter(a => !summary.includes(a)
    && fields.some(s => normalize(s).includes(a)));
  if (!anchors.length) return '';
  const anchor = anchors[0];
  const includes = value => normalize(value).includes(anchor);
  const names = new Set();
  for (const other of rows) {
    if (other.scopeKey !== card.scopeKey) continue;
    for (const p of other.participants || []) if (p && p !== speaker && p !== '机器人') names.add(normalize(p));
    if (other.id !== card.id && other.participants?.includes(speaker)
      && [other.content, other.summary, ...(other.keyFacts || [])].some(includes)) return '';
  }
  if (sources.some(r => includes(r.text) && (dispute.test(r.text) || !safe(r.text, cfg)
    || (!r.text.startsWith('我') && relayed.test(r.text))))) return '';
  if (dispute.test(summary) && includes(summary)) return '';
  const matches = new Map();
  for (const field of fields) {
    const found = clauseFrom(field, anchor, speaker, cfg);
    if (!found) return '';
    for (const clause of found) {
      const clean = normalize(clause);
      if (!anchors.every(a => clean.includes(a)) || !supports(clause, question, anchor)) continue;
      if ([...names].some(n => n.length > 1 && clean.includes(n))) return '';
      if (clean.indexOf(anchor) > 0 && clean.slice(0, clean.indexOf(anchor)).endsWith('的') && !clean.startsWith('关于')) continue;
      // The rendered phrase must carry meaning beyond echoed search words.
      if (clean.replaceAll(anchor, '').replace(/[\s\p{P}]/gu, '').length < 2) continue;
      matches.set(clean, clause);
    }
  }
  // Equivalent restatements may repeat the exact same standalone clause.
  if (!matches.size) return '';
  const [key, clause] = [...matches].sort(([a], [b]) => a.length - b.length)[0];
  if ([...matches.keys()].some(s => !s.endsWith(key))) return '';
  return summary.includes(key) ? '' : clause;
}
