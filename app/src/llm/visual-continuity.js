import { DATA_DIR } from '../core/paths.js';
import { isExcludedHistoryTime, readHistoryExclusions } from '../core/history-exclusions.js';
import { matchesBlacklistKeyword } from '../core/keyword-rules.js';
import { livingMemoryScopeAllowed } from '../living-memory/config.js';

const day = 86400000;
const markWords = /标志|标识|标记|标牌|标注|徽标|商标|签名|署名|水印|字母|字样|刻字|图标|贴花|印记|符号|的标|logo/i;
const personalMark = /(?:我(?:自己)?的|我个人的|我专属的|本人|个人|专属)(?:的|个人|专属|小|独有|特别|设计|专用){0,4}(?:标志|标识|标记|徽标|商标|签名|署名|水印|标牌|logo|标(?:$|[。！]))|(?:标志|标识|标记|签名|署名|水印|logo).{0,6}(?:是我的|代表我|我自己的)/i;
const correction = /不是|认错|搞错|不对|别记|忘掉|忘了吧|并非|没有|不要记|不再|作废|去掉|改掉|删掉|换掉|弄错|不属于/;
const commonWords = new Set(['AI', 'QQ', 'ID', 'UV', 'UI', 'PC', 'PS', 'HD', 'VR', 'IP', 'OK', 'HI', 'LOL', 'GPU', 'CPU', 'MMD', 'PNG', 'GIF', 'JPG', 'RGB', 'LOGO', 'HTTP', 'HTTPS', 'TEXT', 'USER']);
const topics = [
  ['配色', /配色|色调|颜色|撞色/], ['光影', /光影|打光|反光|高光|阴影|光照/],
  ['材质', /材质|质感|纹理|金属感|磨砂/], ['姿势', /姿势|动作|站姿|摆着|造型/],
  ['眼睛', /眼神|眼睛|眼珠|眼眸|眼瞳|瞳孔|[单双只对眨圆方大小长短左右猫蓝红绿金杏桃]眼(?!看|就|扫|望)/],
  ['神态', /表情|神态|笑容|嘴角/],
  ['服饰', /衣服|裙子|领口|袖口|披风|外套/],
  ['发型', /发型|发丝|头发|刘海/], ['构图', /构图|视角|镜头|角度/],
  ['帽子', /帽子|鸭舌帽|棒球帽|[礼红蓝绿黄黑白圆尖小]帽|帽檐|帽沿|头盔/], ['配饰', /配饰|饰品|耳环|挂件|项链|蝴蝶结/],
  ['底座和脚下的物件', /底座|地台|展台|支架|板子|滑板|踏板|脚下|脚底|踩着|脚踩/],
  ['按键', /按钮|按键|开关|旋钮/],
  ['天线', /天线|信号杆/], ['手部', /手指|手心|手掌|拳头|手套|小.{0,2}手|只手|左手|右手|双手|手臂|胳膊|爪子/],
  ['鞋子', /鞋子|鞋底|靴子|鞋带|小鞋|球鞋/], ['轮子', /轮胎|车轮|轮子|轮毂/],
  ['关节', /关节|铰链|可动性/], ['背部', /背包|背甲|后背|翅膀|机翼/],
  ['外形', /轮廓|线条|剪影|头身比|比例/], ['背景', /背景|布景|景深|虚化/],
  ['涂装', /涂装|喷涂|上色|旧化|渗线|掉漆/], ['灯光', /灯带|指示灯|发光|亮灯/]
];
const locations = new Map([
  ['手', '手部'], ['手腕', '手部'], ['胳膊', '手部'], ['肩膀', '肩部'], ['肩', '肩部'],
  ['头', '头部'], ['脑袋', '头部'], ['脸', '面部'], ['耳朵', '耳朵'], ['胸口', '胸前'],
  ['腰', '腰部'], ['腿', '腿部'], ['背', '背部'], ['脚', '底座和脚下的物件']
]);
const locationPattern = new RegExp('(' + [...locations.keys()].join('|') + ')(?:的)?(?:旁|边|侧|周围|附近|上|下|前|后|顶|外|里)', 'g');

function visualTopics(text) {
  const points = new Set();
  for (const [name, pattern] of topics) if (pattern.test(text)) points.add(name);
  for (const match of text.matchAll(locationPattern)) points.add(locations.get(match[1]));
  return points;
}

function picture(media) {
  return media?.kind === 'image' && !media.isSticker && !media.stickerId && !media.fromFile
    && !/表情/.test(media.summary || '') && !/\.gif$/i.test(media.file || '');
}

export function quotedImageId(reply) {
  const value = String(reply?.messageId ?? reply?.id ?? '').trim();
  return /^-?\d+$/.test(value) ? value : '';
}

export function canReadQuotedImage(entry, chatKey, cfg, dataDir = DATA_DIR) {
  try {
    if (!entry || (entry.chatKey && entry.chatKey !== chatKey) || (entry.eventKind && entry.eventKind !== 'message')
      || /已撤回|合并转发/.test(entry.text) || matchesBlacklistKeyword(entry.text, cfg?.store?.blacklistKeywords)) return false;
    if (!entry.self && chatKey.startsWith('group:') && cfg?.blocklist?.[chatKey.slice(6)]?.map(String).includes(String(entry.senderId))) return false;
    const exclusions = readHistoryExclusions(dataDir);
    return !exclusions?.intervals.length || !isExcludedHistoryTime(exclusions, entry.ts);
  } catch {
    return false;
  }
}

export function stillPhotoKey(media) {
  return picture(media) ? fingerprint(media) : undefined;
}

function fingerprint(media) {
  return /^\{?([a-f0-9]{32})\}?(?:\.[a-z0-9]+)?$/i.exec(media.file || '')?.[1].toUpperCase();
}

function words(text) {
  let depth = 0;
  let body = '';
  for (const char of String(text || '').slice(0, 480)) {
    if (char === '[') {
      if (depth === 0) body += ' ';
      depth++;
    } else if (char === ']' && depth) depth--;
    else if (depth === 0) body += char;
  }
  return body.replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"|https?:\/\/\S+|@\S+/g, ' ').trim();
}

function tagsIn(text) {
  const tags = text.match(/(?<![A-Za-z0-9_])[A-Z]{2,5}(?![A-Za-z0-9_])/g) || [];
  return [...new Set(tags.filter(tag => !commonWords.has(tag)))];
}

function sourcePhotos(db, chatKey, sender, until, excluded, rules) {
  const photos = db.prepare(`SELECT id,ts,substr(text,1,480) AS text,media FROM messages
    WHERE chat_key=? AND sender_id=? AND self=0 AND state='acked' AND event_kind='message'
      AND ts>=? AND ts<? AND media LIKE '%"image"%'
    ORDER BY ts DESC,id DESC LIMIT ?`);
  const recent = photos.all(chatKey, sender, until - 30 * day, until, 32);
  const byId = new Map(recent.map(row => [row.id, row]));
  const mentions = db.prepare(`SELECT ts,text FROM (
      SELECT ts,substr(text,1,480) AS text FROM messages
      WHERE chat_key=? AND sender_id=? AND self=0 AND state='acked' AND event_kind='message'
        AND ts>=? AND ts<? ORDER BY ts DESC,id DESC LIMIT 1200
    ) WHERE text LIKE '%标%' OR text LIKE '%logo%' OR text LIKE '%签名%' OR text LIKE '%水印%' OR text LIKE '%署名%'
    ORDER BY ts DESC LIMIT 20`)
    .all(chatKey, sender, until - 180 * day, until);
  const deniedAt = new Map();
  for (const mention of mentions) {
    if (isExcludedHistoryTime(excluded, mention.ts) || matchesBlacklistKeyword(mention.text, rules)) continue;
    const text = words(mention.text);
    if (!markWords.test(text)) continue;
    if (correction.test(text)) {
      for (const tag of tagsIn(text)) if (!deniedAt.has(tag)) deniedAt.set(tag, mention.ts);
    }
    if (personalMark.test(text) || correction.test(text)) {
      const shot = photos.get(chatKey, sender, mention.ts - 180000, mention.ts + 1, 1);
      if (shot) byId.set(shot.id, shot);
    }
  }
  return { shots: [...byId.values()].sort((left, right) => right.ts - left.ts), deniedAt };
}

function historyFor(db, { chatKey, sender, until, excluded, currentFiles, selfId, rules }) {
  const { shots, deniedAt } = sourcePhotos(db, chatKey, sender, until, excluded, rules);
  const nearby = db.prepare(`SELECT mid,ts,sender_id,target_user_id,self,reply,substr(text,1,480) AS text,event_kind,state,
      media LIKE '%"image"%' AS photo FROM messages
    WHERE chat_key=? AND ts>=? AND ts<=? AND id>? ORDER BY ts,id LIMIT 14`);
  const marks = new Map();
  const recentTopics = new Map();
  const repeatedTopics = new Map();
  let recentPhotos = 0;
  let repeated = false;
  photos: for (const shot of shots) {
    if (isExcludedHistoryTime(excluded, shot.ts) || /已撤回|合并转发|动画表情|表情包/.test(shot.text)
      || matchesBlacklistKeyword(shot.text, rules)) continue;
    const pictures = JSON.parse(shot.media).filter(picture);
    if (!pictures.length) continue;
    const same = pictures.some(item => currentFiles.has(fingerprint(item)));
    const replies = new Set();
    const responseIds = new Set();
    const tags = new Set();
    let responded = false;
    let mentioned = false;
    let explained = false;
    let denied = false;
    for (const row of [shot, ...nearby.all(chatKey, shot.ts, Math.min(until - 1, shot.ts + 180000), shot.id)]) {
      if (row !== shot) {
        if (row.photo || row.state !== 'acked' || row.event_kind !== 'message' || isExcludedHistoryTime(excluded, row.ts)) break;
        if (row.self ? row.target_user_id && String(row.target_user_id) !== sender : String(row.sender_id) !== sender) break;
        if (matchesBlacklistKeyword(row.text, rules)) continue photos;
        if (row.reply) {
          const reply = JSON.parse(row.reply);
          const target = String(reply?.senderId || '');
          const repliesToBot = reply?.self === true || target === 'self' || (selfId && target === selfId) || responseIds.has(quotedImageId(reply));
          if (target !== sender && (row.self || !repliesToBot)) break;
        }
      }
      const text = words(row.text);
      if (/已撤回|合并转发/.test(row.text)) break;
      if (!text) continue;
      const mark = markWords.test(text);
      if (row.self) {
        responded = true;
        if (row.mid != null) responseIds.add(String(row.mid));
        for (const point of visualTopics(text)) replies.add(point);
      }
      if (row.self || mark) {
        for (const tag of tagsIn(text)) tags.add(tag);
        if (mark) mentioned = true;
      }
      if (!row.self && !mark && tags.size === 1 && /不是我的|认错了|别记了|记错了|弄错了/.test(text)) denied = true;
      if (!row.self && mark) {
        if (correction.test(text)) denied = true;
        else if (personalMark.test(text) && !/[?？]|他|她|别人|听说|转述|可能|大概|如果|假如|不是|不确定|朋友的|作者的|猜|似乎/.test(text)) explained = true;
      }
    }
    if (same && responded) repeated = true;
    if (same || until - shot.ts <= 7 * day) {
      for (const point of replies) repeatedTopics.set(point, (repeatedTopics.get(point) || 0) + 1);
      if (same || recentPhotos < 5) {
        for (const point of replies) {
          if (same || !recentTopics.has(point)) recentTopics.set(point, same ? 0 : until - shot.ts);
        }
      }
      if (responded) recentPhotos++;
    }
    if (tags.size !== 1) continue;
    const [tag] = tags;
    if (deniedAt.get(tag) >= shot.ts) continue;
    const record = marks.get(tag) || { times: 0, mentioned: false, explained: false, denied: false };
    if (!record.times || record.last - shot.ts > 180000) record.times++;
    record.last = shot.ts;
    record.mentioned ||= mentioned;
    if (!record.explained && !record.denied) {
      record.denied = denied;
      record.explained = explained && !denied;
    }
    marks.set(tag, record);
  }
  const known = [...marks].filter(([, value]) => !value.denied && value.mentioned)
    .sort(([, left], [, right]) => Number(right.explained) - Number(left.explained) || right.times - left.times);
  const frequent = [...repeatedTopics].filter(([, count]) => count >= 2)
    .sort(([, left], [, right]) => right - left).map(([point]) => point);
  const recent = [...recentTopics].filter(([, age]) => age <= (known.length ? 7 : 3) * day)
    .sort(([, left], [, right]) => left - right).map(([point]) => point);
  const familiar = [...new Set([...recent, ...frequent])].slice(0, 6);
  return { known, repeated, familiar };
}

export function visualContinuityHint({ chatKey, triggerEntries, store, cfg, selfId, attachedMids = [], now = Date.now(), dataDir = DATA_DIR }) {
  try {
    const memory = cfg?.livingMemory;
    if (!store?.db?.prepare || memory?.mode !== 'active' || !livingMemoryScopeAllowed(memory, chatKey)
      || cfg.messageTypes?.images === false || cfg.api?.vision === false) return '';
    const batch = triggerEntries.filter(row => !row.self);
    const sender = String(batch.at(-1)?.senderId || '');
    if (!/^\d+$/.test(sender) || batch.some(row => row.chatKey !== chatKey || row.eventKind !== 'message'
      || String(row.senderId) !== sender || /已撤回|合并转发/.test(row.text))) return '';
    if (chatKey.startsWith('private:') && sender !== chatKey.slice(8)) return '';
    if (chatKey.startsWith('group:') && cfg.blocklist?.[chatKey.slice(6)]?.map(String).includes(sender)) return '';
    const rules = cfg.store?.blacklistKeywords;
    if (batch.some(row => matchesBlacklistKeyword(row.text, rules))) return '';
    const text = batch.map(row => words(row.text)).join(' ');
    const explicit = tagsIn(text);
    const asksMark = (markWords.test(text) || explicit.length === 1) && /[?？]|还记得|什么|是啥|是谁|哪个|念|读|告诉我|解释/.test(text);
    if (correction.test(text) && markWords.test(text)) return '';
    const photos = batch.filter(row => row.media?.some(picture));
    if (!attachedMids.length) {
      if (!asksMark || (!explicit.length && !/我(?:的|之前|发|上次|那个|做)|模型|作品|图上|刚才|上次/.test(text))) return '';
      for (const row of batch) {
        if (row.media?.length) return '';
        if (!row.reply) continue;
        const mid = quotedImageId(row.reply);
        const source = mid && store.findByMid(chatKey, mid);
        if (!source?.self || !source.read || source.media?.length || !canReadQuotedImage(source, chatKey, cfg, dataDir)
          || (source.targetUserId && source.targetUserId !== sender)) return '';
      }
    }
    const excluded = readHistoryExclusions(dataDir);
    if (batch.some(row => !Number.isSafeInteger(row.ts) || row.ts <= 0 || isExcludedHistoryTime(excluded, row.ts))) return '';
    const shown = [];
    for (const mid of attachedMids) {
      const direct = photos.find(row => String(row.mid ?? row.id) === mid);
      if (direct) { shown.push(direct); continue; }
      if (!batch.some(row => quotedImageId(row.reply) === mid)) return '';
      const source = store.findByMid(chatKey, mid);
      if (!source?.read || source.self || source.chatKey !== chatKey || source.eventKind !== 'message'
        || String(source.senderId) !== sender || !source.media?.some(picture)
        || isExcludedHistoryTime(excluded, source.ts) || /已撤回|合并转发/.test(source.text)) return '';
      shown.push(source);
    }
    if (photos.some(row => !shown.includes(row))) return '';
    const images = shown.flatMap(row => row.media.filter(picture));
    const files = new Set(images.length === 1 ? images.map(fingerprint).filter(Boolean) : []);
    const until = Math.min(now, ...batch.map(row => row.ts));
    const { known, repeated, familiar } = historyFor(store.db, {
      chatKey, sender, until, excluded, currentFiles: files, selfId: String(selfId || cfg.onebot?.selfId || ''), rules
    });
    const choices = known.filter(([tag]) => !explicit.length || explicit.includes(tag));
    const notes = [];
    if (repeated) notes.push('同一人发过这张原图，你已经回应过。');
    if (shown.length && !asksMark && familiar.length && !/别|不用|不要|不想|不聊|不提|除了|除开|换个|少说/.test(text)) {
      const named = visualTopics(text);
      const requested = familiar.filter(point => named.has(point));
      if (requested.length) {
        notes.push('对方主动提起之前聊过的' + requested.join('、') + '。先接对方的问题，围绕这一点回应，不用转去点评别处。以当前图片和对方的说明为准。');
        return '【同一发图人的看图前情】' + notes.join('');
      }
    }
    if (choices.length === 1) {
      const [tag, record] = choices[0];
      if (record.explained) notes.push('这位发图人曾解释过，之前作品上的「' + tag + '」是个人标识。');
      else notes.push(asksMark ? '之前提到过「' + tag + '」字样，含义未确认。' : '你已经聊过这位发图人作品上的字母标记，含义未确认。');
    } else if (choices.length > 1) {
      notes.push('此前聊过多个标识，不确定是哪一个。');
    }
    if (asksMark && notes.length) {
      notes.push('问以前作品的标识时，直接接上已有的说明。问当前图片时以本图为准。别猜全称、型号或归属。');
    } else if (shown.length && (notes.length || familiar.length)) {
      if (familiar.length) notes.push('之前已聊过' + familiar.join('、') + '。');
      notes.push('只作去重参考，不代表这张图也有。先接对方的问题，没被问到就不复读旧细节'
        + (choices.length ? '、不再问标识含义' : '')
        + '。顺着对方的心情或眼前真吸引你的一处自然回应就好，不用刻意找新细节凑话。别换个说法再夸或再问同一处。看不清别猜用途，没看到对照图别断言哪里改过。');
    } else return '';
    return '【同一发图人的看图前情】' + notes.join('');
  } catch {
    return '';
  }
}
